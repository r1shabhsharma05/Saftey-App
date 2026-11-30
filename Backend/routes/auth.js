// 🔐 Signup / login phone verification + account deletion.
//
// POST /auth/signup/request-code {phone} → SMS a 6-digit code.
// POST /auth/signup/verify-code {phone, code} → mints a short-lived
//   single-use proof token binding the verified phone (R1c).
// POST /auth/signup/complete {proof, email, password, name, phone}
//   → verifies the proof and creates the account server-side. `email`
//   is the CONTACT email only — the auth identity is the derived
//   <digits>@phone.safelife.app computed server-side from the verified
//   phone (C1), never a client claim.
// POST /auth/login/precheck {email} → READ-ONLY budget check (M2:
// no longer counts; strikes come only from /auth/login/failed).
// POST /auth/login/failed {email, turnstileToken} → records one
// failed login attempt (M2, Turnstile-gated).
// POST /auth/login/legacy {phone, password} → verifies the password
// against a pre-derived-email account and migrates it (H2).
// POST /auth/login/request-code {phone} → SMS a 6-digit login code.
// POST /auth/login/verify-code {phone, code} → returns {email} ONLY
//   after a verified code (R1h — the old /auth/login/resolve oracle
//   is DELETED; there is no phone→email lookup for unauthenticated
//   callers, and no last-10-digit suffix fallback anywhere).
// POST /auth/forgot-password {phone} → identical generic success
//   whether or not an account exists (2.3).
// DELETE /auth/account → deletes the auth user + all their rows and
//   avatar (12.3, JWT only).
//
// Run-2 oracles, all closed the same way: every verify failure is
// ONE status (400) + ONE generic message ("Invalid or expired code",
// R1i); a per-phone rate-limited request-code answers an
// indistinguishable {success:true, sent:true} (R1b); forgot-password
// never leaks existence (2.3); signup-complete never leaks "already
// registered". Abuse is bounded by codeLimiter (10/hr per IP),
// phoneCodeLimiter (5/min per normalized phone, 2.4), the per-phone
// 3/hr ledger inside issueCode, and the 5-attempt code kill (which
// also records a code-brute-force strike).
//
// SMS honesty (same as the guardian flow): while the SMS adapter is
// unconfigured, request-code answers 503 `channel-not-configured`
// and issues NO code — a code nobody can receive must not exist.
// The code itself never leaves the server except inside the SMS.
const express = require("express");
const { codeLimiter, trackingLimiter, phoneCodeLimiter, resetLimiter } = require("../middleware/rateLimit");
const { requireUser } = require("../middleware/requireUser");
const { normalizePhone, smsStatus, sendSms } = require("../services/sms");
const { issueSignupCode, verifySignupCode } = require("../services/signupCode");
const { issueLoginCode, verifyLoginCode } = require("../services/loginCode");
const signupCodeStore = require("../services/signupCodeStore");
const { verifySignupProof } = require("../services/signupProof");
const { verifyTurnstile } = require("../services/turnstile");
const { dbStatus, dbSelectBy, dbSelectOne, dbSelectBySuffix, dbDelete, dbUpsert } = require("../services/supabaseDb");
const {
  adminCreateUser,
  adminUpdateUser,
  adminUpdateUserEmail,
  signInWithPassword,
  adminDeleteUser,
  generateRecoveryLink,
  recoverPassword,
  deleteAvatarObject,
  authConfigured,
} = require("../services/supabaseAuth");
const { ageYearsFromDob } = require("../services/ageFromDob"); // H15: strict ISO / real-date / UTC age >= 13 — shared with requireUser's server-side gate, so the two can never disagree.
const { recordStrike } = require("../services/strikes");
const { audit } = require("../services/audit");
const { sendPasswordResetLink } = require("../services/mailer");
const { checkLoginPrecheck, recordFailedLogin } = require("../services/loginPrecheck");
const alertStore = require("../services/alertStore");
const journeyStore = require("../services/journeyStore");
const guardianStore = require("../services/guardianStore");
const loginCodeStore = require("../services/loginCodeStore");

const router = express.Router();

// One generic message for every verify failure (R1i) — a caller
// must not learn whether a code was never issued, expired, killed,
// or merely mistyped.
const VERIFY_FAILED = "Invalid or expired code";

// C1: the auth identity is the derived email
// `<digits>@phone.safelife.app`, computed server-side from the
// verified phone — never a client claim. Must match
// Backend/services/supabaseAuth.js and the client
// (mobile-app/utils/phoneAuthEmail.ts).
const phoneToAuthEmail = (phone) => {
  const digits = String(phone || "").replace(/\D/g, "");
  return digits ? `${digits}@phone.safelife.app` : "";
};

const isValidEmail = (email) =>
  typeof email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim());

// L6: one name rule, client and server alike — Unicode letters and
// marks (non-Latin names), hyphen, apostrophe, spaces. The old
// /^[a-zA-Z\s]+$/ rejected hyphenated, apostrophised and non-Latin
// names. Same pattern lives in mobile-app/app/register.tsx.
const NAME_RE = /^[\p{L}\p{M}'’\- ]+$/u;
const isValidName = (name) =>
  typeof name === "string" && name.trim().length > 0 && name.trim().length <= 100 && NAME_RE.test(name.trim());

// Turnstile (6.3): when TURNSTILE_SECRET_KEY is set, a missing or
// invalid token is a hard 400 before any code is issued. When unset
// the check is skipped with a server warning (fail-open, temporary).
const checkTurnstile = async (req, res) => {
  const { ok } = await verifyTurnstile(req.body?.turnstileToken);
  if (ok) return true;
  audit("turnstile.denied", { ip: req.ip });
  res.status(400).json({ success: false, error: "Human verification failed — please try again" });
  return false;
};

// Shared request-code body: issue the code, SMS it, answer honestly.
// `issue` is issueSignupCode or issueLoginCode; `action` names the
// audit event. A per-phone ledger refusal (R1b) answers the SAME
// success as a fresh send — the caller cannot tell the phone was
// recently coded. A mirror-save failure (R1j) is a 502 and NO SMS.
const requestCode = async (req, res, { issue, action, smsText }) => {
  const phone = normalizePhone(req.body.phone);
  if (!phone) {
    return res.status(400).json({ success: false, error: "Invalid phone number" });
  }
  if (!smsStatus().configured) {
    audit(`${action}.code_denied`, { ip: req.ip, meta: { reason: "channel-not-configured" } });
    return res.status(503).json({
      success: false,
      sent: false,
      reason: "channel-not-configured",
      error: "SMS verification is not configured yet — the code cannot be sent",
    });
  }
  if (!(await checkTurnstile(req, res))) return;
  let code;
  try {
    ({ code } = await issue(phone));
  } catch (err) {
    const msg = err.message;
    if (/Too many verification codes/.test(msg)) {
      // R1b: indistinguishable from a fresh send — no 429, no error
      // text. The ledger refusal is audit-logged server-side only.
      audit(`${action}.code_denied`, { ip: req.ip, meta: { reason: "per-phone-cap" } });
      return res.json({ success: true, sent: true });
    }
    if (/could-not-persist-code/.test(msg)) {
      return res.status(502).json({
        success: false,
        sent: false,
        error: "The verification code could not be saved — please try again",
      });
    }
    return res.status(400).json({ success: false, sent: false, error: msg });
  }
  // The code stays issued even if the SMS fails — a re-request
  // overwrites it — but the response says so honestly (sent:false),
  // so the app never shows "code sent" for a code that never left.
  const sent = await sendSms({ to: phone, content: smsText(code) });
  audit(`${action}.code_requested`, { ip: req.ip, meta: { sent: sent.sent } });
  if (sent.sent === 0) {
    return res.status(502).json({ success: false, sent: false, reason: sent.reason || "sms-failed", error: "The verification code could not be sent — please try again" });
  }
  res.json({ success: true, sent: true });
};

// 📲 SIGNUP REQUEST CODE — SMS the 6-digit code to the signing-up phone.
router.post(
  "/auth/signup/request-code",
  phoneCodeLimiter,
  codeLimiter,
  (req, res) =>
    requestCode(req, res, {
      issue: issueSignupCode,
      action: "signup",
      smsText: (code) =>
        `SafeLife verification code: ${code}. It expires in 10 minutes. If you did not ask for this, ignore it.`,
    })
);

// ✅ SIGNUP VERIFY CODE — the verdict comes from the server only.
// Wrong guesses count (5 kills the code). Every failure is 400 +
// VERIFY_FAILED (R1i). On success the response carries the proof
// token (R1c) the complete step must present — the code proves phone
// ownership only; account creation still needs the proof.
router.post("/auth/signup/verify-code", phoneCodeLimiter, trackingLimiter, async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  const code = req.body.code;
  if (!phone) {
    return res.status(400).json({ success: false, error: "Invalid phone number" });
  }
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) {
    return res.status(400).json({ success: false, error: "Invalid verification code" });
  }
  let proof;
  try {
    ({ proof } = await verifySignupCode(phone, code));
  } catch (err) {
    const msg = err.message;
    // A killed code is the brute-force signal — 5 wrong guesses from
    // one IP is a strike. A single typo is not abuse, so other verify
    // errors do not strike (same rule as the guardian verify).
    if (/Too many attempts/.test(msg)) recordStrike(`ip:${req.ip}`, "code-brute-force");
    audit("signup.verify_denied", { ip: req.ip });
    return res.status(400).json({ success: false, error: VERIFY_FAILED });
  }
  audit("signup.verified", { ip: req.ip });
  res.json({ success: true, verified: true, proof });
});

// ✅ SIGNUP COMPLETE — create the account server-side (R1c). The
// proof binds (phone, expiry), is single-use (consumed here), and
// is verified against the signup_codes row — a caller who never
// verified the phone cannot create an account under any email, and
// a verified phone cannot be used to squat an arbitrary email
// without the proof. The account is created via the Supabase Admin
// API with email_confirm true (the phone was already proven).
// H15: dateOfBirth (ISO YYYY-MM-DD) is required and age must be
// >= 13 — checked BEFORE the proof is consumed, so a rejected
// signup does not burn a valid proof. The DOB is stored in
// user_metadata (see adminCreateUser).
router.post("/auth/signup/complete", trackingLimiter, async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  const proof = typeof req.body.proof === "string" ? req.body.proof : "";
  // C1: `email` is the CONTACT email only — the auth identity is the
  // derived address computed below from the verified phone. A caller
  // who never verified the phone cannot choose the auth identity.
  const contactEmail = typeof req.body.email === "string" ? req.body.email.trim() : "";
  const password = typeof req.body.password === "string" ? req.body.password : "";
  const name = typeof req.body.name === "string" ? req.body.name.trim() : "";
  // L6: the client may send first/last separately — validate each
  // with the same rule when present. The combined `name` is checked
  // the same way; it is what lands in user_metadata + profiles.
  const firstName = typeof req.body.firstName === "string" ? req.body.firstName.trim() : "";
  const lastName = typeof req.body.lastName === "string" ? req.body.lastName.trim() : "";
  const dateOfBirth = typeof req.body.dateOfBirth === "string" ? req.body.dateOfBirth : "";
  // H3: server minimum is 8, matching the client — the old 6 let a
  // direct caller use a password the app itself would refuse.
  if (!phone || !proof || !isValidEmail(contactEmail) || password.length < 8 || !isValidName(name)) {
    return res.status(400).json({ success: false, error: "Invalid signup details" });
  }
  if ((firstName && !isValidName(firstName)) || (lastName && !isValidName(lastName))) {
    return res.status(400).json({ success: false, error: "Invalid signup details" });
  }
  const age = ageYearsFromDob(dateOfBirth);
  if (age === null) {
    return res.status(400).json({ success: false, error: "A valid date of birth (YYYY-MM-DD) is required" });
  }
  if (age < 13) {
    return res.status(400).json({ success: false, error: "You must be at least 13 years old to use SafeLife" });
  }
  const rec = await signupCodeStore.load(phone);
  if (!rec || !verifySignupProof(phone, proof, rec)) {
    audit("signup.complete_denied", { ip: req.ip });
    return res.status(400).json({ success: false, error: "Invalid or expired proof — please verify your phone again" });
  }
  // Single-use: consume the proof BEFORE creating the account, so a
  // replayed proof fails even if creation itself errors.
  rec.proof = null;
  rec.updatedAt = new Date().toISOString();
  await signupCodeStore.save(rec);
  // M-16: duplicate-phone pre-check. The derived-email collision in
  // adminCreateUser is the backstop, not the check — a profiles row
  // can exist without a matching auth user (legacy / partial
  // signup), so look the phone up first. Suffix match: profiles
  // were written with the phone as typed, so the last 10 digits are
  // the stable identity. Only a positive hit blocks; a DB miss or
  // error fails OPEN to the Admin create, which still enforces the
  // collision. The error is the generic create-failure wording —
  // identical to any other create failure, no oracle.
  const digits = phone.replace(/\D/g, "").slice(-10);
  if (digits.length === 10) {
    const existing = await dbSelectBySuffix("profiles", "phone", digits);
    if (existing.ok) {
      return res.status(400).json({ success: false, error: "Could not create account — please try again" });
    }
  }
  // C1: the account is created under the derived email, never the
  // caller-supplied one — the proof binds the phone, and the phone
  // alone decides the auth identity.
  const authEmail = phoneToAuthEmail(phone);
  const created = await adminCreateUser({ email: authEmail, password, name, phone, dateOfBirth, contactEmail });
  if (!created.ok) {
    if (created.reason === "not_configured") {
      return res.status(503).json({ success: false, error: "Account creation is not configured yet" });
    }
    // Generic on purpose — an already-registered email must read
    // exactly like any other create failure (2.3).
    console.log("❌ signup complete failed:", created.reason);
    return res.status(400).json({ success: false, error: "Could not create account — please try again" });
  }
  audit("signup.completed", { ip: req.ip });
  // M1: record the DOB in the server-owned profiles column (the
  // gate requireUser reads). Best-effort: the profiles row is also
  // created by the app's ensureProfile on first login, and a failed
  // write here must not fail a signup that already succeeded. The
  // row is upserted with the signup's own values so it is complete
  // even if ensureProfile never runs.
  if (created.user && typeof created.user.id === "string") {
    const saved = await dbUpsert("profiles", {
      id: created.user.id,
      first_name: name,
      last_name: "",
      email: contactEmail,
      phone,
      date_of_birth: dateOfBirth,
    });
    if (!saved.ok) console.log("❌ signup complete: profiles DOB write failed:", saved.reason);
  }
  res.json({ success: true });
});

// 📅 PROFILE DOB — POST /auth/profile/dob { dateOfBirth } (JWT only).
// Closes the Google-signup age-gate bypass (H15): Google OAuth
// creates the Supabase account directly, so signup/complete's DOB
// check never runs for those users. The app prompts for the DOB
// right after Google sign-up and posts it here BEFORE creating the
// profile row. A DOB already on record is immutable: an identical
// re-post is a 200 (idempotent), a different value is a 400 — the
// DOB is never changed post-signup. Same strict ISO / real-date /
// UTC age >= 13 validation as signup/complete (ageYearsFromDob).
router.post("/auth/profile/dob", trackingLimiter, requireUser, async (req, res) => {
  const dateOfBirth = typeof req.body?.dateOfBirth === "string" ? req.body.dateOfBirth : "";
  const age = ageYearsFromDob(dateOfBirth);
  if (age === null) {
    return res.status(400).json({ success: false, error: "A valid date of birth (YYYY-MM-DD) is required" });
  }
  if (age < 13) {
    return res.status(400).json({ success: false, error: "You must be at least 13 years old to use SafeLife" });
  }
  // N-06: immutability reads the SERVER-OWNED profiles column, not
  // user_metadata. The metadata copy is user-writable via updateUser,
  // so a user could clear/change it and re-call this endpoint to
  // overwrite the frozen DOB. The metadata copy is consulted only
  // when no profiles row exists yet (a Google signup before
  // ensureProfile ever ran) — the column wins whenever it is set.
  let existing = null;
  const profile = await dbSelectOne("profiles", req.user.id);
  if (profile.ok && typeof profile.row?.date_of_birth === "string" && profile.row.date_of_birth) {
    existing = profile.row.date_of_birth;
  } else {
    // No server-owned value on record (no row, a NULL column, or a
    // DB error): fall back to the metadata copy rather than treating
    // "unknown" as "unset". The column wins whenever it is set, so
    // clearing metadata can no longer reopen a frozen DOB.
    existing =
      req.authSession && typeof req.authSession.dateOfBirth === "string"
        ? req.authSession.dateOfBirth
        : null;
  }
  if (existing) {
    if (existing === dateOfBirth) return res.json({ ok: true });
    return res.status(400).json({ success: false, error: "Date of birth is already set and cannot be changed" });
  }
  const updated = await adminUpdateUser(req.user.id, { date_of_birth: dateOfBirth });
  if (!updated.ok) {
    if (updated.reason === "not_configured") {
      return res.status(503).json({ success: false, error: "Date of birth cannot be saved yet — please try again" });
    }
    console.log("❌ profile dob update failed:", updated.reason);
    return res.status(502).json({ success: false, error: "Could not save your date of birth — please try again" });
  }
  // M1: record the DOB in the server-owned profiles column too
  // (the gate requireUser reads). Best-effort and non-fatal: the
  // app's ensureProfile records it on first login as well, and a
  // failed write here must not fail a DOB save that already
  // succeeded server-side (metadata).
  const saved = await dbUpsert("profiles", { id: req.user.id, date_of_birth: dateOfBirth });
  if (!saved.ok) console.log("❌ profile dob: profiles DOB write failed:", saved.reason);
  audit("profile.dob_set", { ip: req.ip });
  res.json({ ok: true });
});

// 🔑 LOGIN PRECHECK (2.4) — per-email attempt limiter in front of
// password login. READ-ONLY since the M2 fix: it answers whether
// the email's failed-attempt budget (10 / 15 min) is spent, without
// counting the call — an unauthenticated caller can no longer burn
// a victim's budget, and legitimate logins no longer spend one
// either. Strikes are recorded only by POST /auth/login/failed,
// which the client calls after a signInWithPassword actually
// failed (Turnstile-gated there). No Turnstile here: a read costs
// nothing, so there is nothing to gate. It NEVER reveals whether
// the email exists: no user lookup happens here, so the answer is
// identical for registered and unregistered emails. Honest
// limitation: an attacker calling Supabase Auth directly bypasses
// this entirely — the real backstop is Supabase's own server-side
// login limits (dashboard, CAN'T VERIFY from code).
router.post("/auth/login/precheck", trackingLimiter, async (req, res) => {
  const email = typeof req.body?.email === "string" ? req.body.email.trim() : "";
  if (!isValidEmail(email)) {
    return res.status(400).json({ success: false, error: "Invalid email" });
  }
  const { allowed, retryAfterSeconds } = await checkLoginPrecheck(email);
  if (!allowed) {
    res.set("Retry-After", String(retryAfterSeconds));
    return res.status(429).json({ allowed: false, retryAfterSeconds });
  }
  return res.json({ allowed: true });
});

// 🔑 LOGIN FAILED (M2) — records ONE failed login attempt for the
// email. Called by the client ONLY after signInWithPassword failed.
// Turnstile-gated (checkTurnstile, hard 400 once the secret is set)
// so a solved challenge is the price of spending someone else's
// budget; without it this endpoint would be the M2 hole again in a
// new shape. The response never reveals whether the email exists.
router.post("/auth/login/failed", trackingLimiter, async (req, res) => {
  const email = typeof req.body?.email === "string" ? req.body.email.trim() : "";
  if (!isValidEmail(email)) {
    return res.status(400).json({ success: false, error: "Invalid email" });
  }
  if (!(await checkTurnstile(req, res))) return;
  const { allowed, retryAfterSeconds } = await recordFailedLogin(email);
  if (!allowed) {
    res.set("Retry-After", String(retryAfterSeconds));
    return res.status(429).json({ success: false, allowed: false, retryAfterSeconds });
  }
  return res.json({ success: true, allowed: true });
});

// 🔑 LOGIN LEGACY (H2) — one-time migration login for accounts
// created before the derived-email flow, under a real email. The
// client tries the derived sign-in first; only on
// invalid-credentials does it call here with the same phone +
// password. The server looks the phone up in profiles, verifies
// the password against the LEGACY auth email via GoTrue's token
// endpoint, and on success migrates the auth user to the derived
// email (password untouched) and returns a session. Every failure
// — no profile, no legacy email, wrong password, unconfigured
// backend — answers ONE generic 400, so the endpoint never leaks
// whether a legacy account exists for the phone. A derived-email
// account is never migrated (its email already matches); its
// failed derived sign-in stays a plain failure.
router.post("/auth/login/legacy", phoneCodeLimiter, trackingLimiter, async (req, res) => {
  const generic = { success: false, error: "Invalid phone number or password" };
  const phone = normalizePhone(req.body.phone);
  const password = typeof req.body.password === "string" ? req.body.password : "";
  if (!phone || !password) {
    return res.status(400).json(generic);
  }
  if (!dbStatus().configured) {
    return res.status(400).json(generic);
  }
  const found = await dbSelectBy("profiles", "phone", phone);
  if (!found.ok || typeof found.row?.email !== "string" || !found.row.email.includes("@")) {
    return res.status(400).json(generic);
  }
  const legacyEmail = found.row.email;
  const authEmail = phoneToAuthEmail(phone);
  // Already a derived-email account: there is nothing to migrate,
  // and the derived sign-in already failed — a plain failure.
  if (legacyEmail.toLowerCase() === authEmail.toLowerCase()) {
    return res.status(400).json(generic);
  }
  const checked = await signInWithPassword(legacyEmail, password);
  if (!checked.ok || !checked.user?.id) {
    audit("login.legacy_denied", { ip: req.ip });
    return res.status(400).json(generic);
  }
  const migrated = await adminUpdateUserEmail(checked.user.id, authEmail);
  if (!migrated.ok) {
    console.log("❌ legacy login: email migration failed:", migrated.reason);
    return res.status(502).json({ success: false, error: "Could not complete sign-in — please try again" });
  }
  audit("login.legacy_migrated", { ip: req.ip });
  res.json({
    success: true,
    accessToken: checked.accessToken,
    refreshToken: checked.refreshToken,
    user: checked.user,
  });
});

// 📲 LOGIN REQUEST CODE — SMS the 6-digit login code (R1h). The
// email is never returned here; only a verified code (below) earns it.
//
// L1 (retained, not deleted): the app no longer calls the login-OTP
// endpoints — phone login is direct mobile+password, and the client
// functions (requestLoginCode/verifyLoginCode) were deleted. These
// routes STAY because they are covered by Backend/tests/
// loginRoutes.test.js and the OTP login path is still a valid
// fallback if password login is ever disabled; deleting them would
// drop tested behaviour for no security gain (they are
// Turnstile-gated, rate-limited, and return nothing without a
// verified code). Revisit only with an explicit decision to drop
// OTP login entirely.
router.post(
  "/auth/login/request-code",
  phoneCodeLimiter,
  codeLimiter,
  (req, res) =>
    requestCode(req, res, {
      issue: issueLoginCode,
      action: "login",
      smsText: (code) =>
        `SafeLife login code: ${code}. It expires in 10 minutes. If you did not ask for this, ignore it.`,
    })
);

// ✅ LOGIN VERIFY CODE — returns {email} ONLY after a verified code
// (R1h). M3: the returned email is the DERIVED auth email
// (<digits>@phone.safelife.app) — the profiles row holds the contact
// email, which GoTrue cannot sign in with. Every failure is one
// generic 400 (R1i): wrong/expired code, no account for the phone,
// and lookup errors all read the same — the caller proved they own
// the phone, but nothing about whether an account exists may leak
// through the response shape. Lookup is by exact normalized phone
// only (no suffix fallback).
router.post("/auth/login/verify-code", phoneCodeLimiter, trackingLimiter, async (req, res) => {
  const phone = normalizePhone(req.body.phone);
  const code = req.body.code;
  if (!phone) {
    return res.status(400).json({ success: false, error: "Invalid phone number" });
  }
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) {
    return res.status(400).json({ success: false, error: "Invalid verification code" });
  }
  try {
    await verifyLoginCode(phone, code);
  } catch (err) {
    if (/Too many attempts/.test(err.message)) recordStrike(`ip:${req.ip}`, "code-brute-force");
    audit("login.verify_denied", { ip: req.ip });
    return res.status(400).json({ success: false, error: VERIFY_FAILED });
  }
  if (!dbStatus().configured) {
    return res.status(503).json({ success: false, error: "Login by phone is not configured yet" });
  }
  const found = await dbSelectBy("profiles", "phone", phone);
  if (!found.ok || typeof found.row?.email !== "string" || !found.row.email.includes("@")) {
    if (!found.ok && found.reason !== "not_found") {
      console.log("❌ login email lookup failed:", found.reason);
    }
    audit("login.verify_denied", { ip: req.ip });
    return res.status(400).json({ success: false, error: VERIFY_FAILED });
  }
  audit("login.verified", { ip: req.ip });
  // M3: the profiles row holds the CONTACT email, which is not the
  // auth identity — phone accounts sign in under the derived email
  // computed server-side from the verified phone.
  res.json({ success: true, email: phoneToAuthEmail(phone) });
});

// 📧 FORGOT PASSWORD — server-side reset (2.3). The server looks up
// the account and mints a recovery link for it. The response is
// ALWAYS the same generic success, hit or miss — existence must
// never leak. A DB outage or a failed link mint is logged
// server-side only, never reflected in the response.
// Run-3 fix round 3 (6.3): Turnstile runs BEFORE any phone lookup
// or reset send — same checkTurnstile helper as signup/login (hard
// 400 when configured, fail-open while TURNSTILE_SECRET_KEY unset).
// M7: resetLimiter caps resets at 10/day per phone (the link goes
// to a contact_email the server never verified). The destination is
// UNVERIFIED until a contact_email verification flow exists — that
// needs Brevo + a design decision (owner step), so no half
// verification flow is built here; the reset still goes to the
// stored address, and the gap stays visible rather than assumed away.
router.post("/auth/forgot-password", resetLimiter, phoneCodeLimiter, trackingLimiter, async (req, res) => {
  const generic = { success: true, message: "If an account exists for this number, a password reset link has been sent." };
  const phone = normalizePhone(req.body.phone);
  if (!phone) {
    return res.status(400).json({ success: false, error: "Invalid phone number" });
  }
  if (!(await checkTurnstile(req, res))) return;
  if (!dbStatus().configured) {
    console.log("❌ forgot-password: DB unconfigured, cannot look up email");
    return res.json(generic);
  }
  const found = await dbSelectBy("profiles", "phone", phone);
  if (!found.ok) {
    if (found.reason !== "not_found") {
      console.log("❌ forgot-password lookup failed:", found.reason);
    }
    return res.json(generic);
  }
  // H1: phone accounts exist in Auth ONLY under the derived email
  // `<digits>@phone.safelife.app` (computed server-side from the
  // normalized phone — never a client claim). GoTrue recovery on
  // the contact email matches nothing, so the old recoverPassword
  // call sent nothing. Mint a recovery link for the derived auth
  // user via the Admin API instead, with redirect_to = the app's
  // reset screen (without it the link lands on the Supabase Site
  // URL). The link itself is NEVER logged — it resets the password.
  // DELIVERY GAP (owner step): no mail service exists in the
  // backend, so the link cannot yet be emailed to the contact
  // address. Until a mail integration (Brevo key) is wired, the
  // user cannot receive the link — the mint succeeds, delivery does
  // not. The response stays the generic success either way.
  const minted = await generateRecoveryLink(phone);
  if (!minted.ok) {
    console.log("❌ forgot-password recovery link mint failed:", minted.reason);
    // H2 legacy accounts: no auth user exists under the derived
    // email (they registered with a real email before the phone
    // flow). Fall back to GoTrue recovery on the contact email —
    // GoTrue answers 200 without sending when no auth user holds
    // that address, so this leaks nothing and only ever sends to a
    // real legacy account.
    const contactEmail = found.row?.email;
    if (typeof contactEmail === "string" && contactEmail.includes("@")) {
      const sent = await recoverPassword(contactEmail);
      if (!sent.ok) {
        console.log("❌ forgot-password legacy reset send failed:", sent.reason);
      }
    }
  } else if (minted.link) {
    // H1: the link is minted — deliver it to the CONTACT email via
    // Brevo (services/mailer.js). Without a configured mailer the
    // link still cannot be delivered; warn loudly so the gap stays
    // visible in logs instead of silently dropping the reset. The
    // response stays the generic success either way; the link itself
    // is never logged.
    const sent = await sendPasswordResetLink({ to: found.row?.email, link: minted.link });
    if (!sent.ok) {
      console.warn(
        "⚠️  forgot-password: recovery link minted but not delivered to the contact email — " +
          `mail reason: ${sent.reason}. Set BREVO_API_KEY + BREVO_SENDER_EMAIL to close H1.`
      );
    }
  }
  audit("password.reset_requested", { ip: req.ip });
  res.json(generic);
});

// 🗑️ DELETE ACCOUNT (12.3) — JWT ONLY, no shared-key fallback.
// Wipes FIRST, deletes the auth user LAST (F-12.3R): every row the
// user owns is wiped (profiles, emergency_contacts, guardians,
// journeys, sos_alerts, signup_codes, login_codes, gnani_daily_usage)
// plus the avatar object AND the in-memory alert/journey/guardian
// rows (12.3/13.6 — memory-first reads made the DB-only wipe a
// leak), and only then is the auth user deleted via the Admin API.
// Deleting the auth user first left a window where a failed wipe
// orphaned rows for an account that no longer existed; now a failed
// wipe answers 502 delete-partial with the auth user INTACT, so the
// deletion can be retried. Third-party copies (Telegram/httpSMS
// messages already sent, Gnani audio) cannot be recalled — that
// residue is documented in the privacy policy.
//
// Schema note (checked, not assumed): login_codes and signup_codes
// are keyed by phone only (id = normalized E.164 phone, no user_id
// column), so they are wiped by phone; gnani_daily_usage carries
// user_key (`user:<id>`), so it is wiped by user id. The phone comes
// from the profiles row, falling back to the auth user's
// user_metadata phone (requireUser exposes it as
// req.authSession.phone) — so the code rows are wiped even when no
// profiles row exists, instead of orphaning. Audit rows are not
// wiped (they carry no user column) and — deliberately — NO
// post-delete audit row is written: the old audit("account.deleted",
// { meta: { userId } }) created a fresh row keyed to the deleted
// user at the moment of deletion.
//
// Honest failure: if ANY wipe fails, the answer is 502
// { success:false, error:"delete-partial", failed:[tables] }, NOT
// { success:true }, and the auth user is NOT deleted. If the wipes
// pass but the Admin delete itself fails, the answer is 502
// "Could not delete account" — the data is already gone, so that
// state is logged for support to finish by hand.
const SESSION_FRESH_MS = 15 * 60 * 1000;
const isSessionFresh = (req) => {
  const now = Date.now();
  const s = req.authSession || {};
  // M6: freshness comes from lastSignInAt only. The old tokenIat
  // fallback was defeated by token refresh — every refresh minted
  // a fresh iat, so a session was "fresh" forever and the re-auth
  // gate never fired.
  if (typeof s.lastSignInAt === "string") {
    const t = Date.parse(s.lastSignInAt);
    if (Number.isFinite(t) && now - t < SESSION_FRESH_MS) return true;
  }
  return false;
};

// M-18: this route stays on the default (SOS) age-gate mode, NOT
// strict — on purpose. Strict fails closed on a NULL DOB or a DB
// error, and the profiles.date_of_birth migration is still
// UNAPPLIED live, so the column is NULL/absent for most accounts:
// strict here would lock DOB-less users out of deleting their own
// account (a privacy trap, not a protection). Enable
// requireUser({ dobGate: 'strict' }) on the non-emergency routes
// only after the migration is applied and DOB backfill coverage is
// confirmed — the mechanism is implemented and tested in
// middleware/requireUser.js + tests/requireUser.test.js.
router.delete("/auth/account", trackingLimiter, requireUser, async (req, res) => {
  const userId = req.user.id;
  if (!isSessionFresh(req)) {
    return res.status(401).json({ success: false, error: "REAUTH_REQUIRED" });
  }
  const profile = await dbSelectOne("profiles", userId);
  // Phone-keyed code rows need a phone: profiles row first, auth
  // user_metadata fallback (F-12.3R) — never a client claim.
  const sessionPhone =
    req.authSession && typeof req.authSession.phone === "string" ? req.authSession.phone : null;
  const phone =
    (profile.ok && typeof profile.row?.phone === "string" ? profile.row.phone : null) ||
    sessionPhone;
  // Unconfigured auth cannot delete the user — say so BEFORE
  // wiping anything (the wipes now run first, F-12.3R).
  if (!authConfigured()) {
    return res.status(503).json({ success: false, error: "Account deletion is not configured yet" });
  }
  // WIPES FIRST (F-12.3R) — the auth user is deleted only after
  // every wipe succeeded, so a failed wipe leaves a retryable
  // account instead of orphaned rows for a deleted user.
  const wipes = [
    ["profiles", dbDelete("profiles", "id", userId)],
    ["emergency_contacts", dbDelete("emergency_contacts", "user_id", userId)],
    ["guardians", dbDelete("guardians", "user_id", userId)],
    ["journeys", dbDelete("journeys", "owner_id", userId)],
    ["sos_alerts", dbDelete("sos_alerts", "owner_id", userId)],
    ["gnani_daily_usage", dbDelete("gnani_daily_usage", "user_key", `user:${userId}`)],
    ...(phone
      ? [
          ["signup_codes", dbDelete("signup_codes", "phone", phone)],
          ["login_codes", dbDelete("login_codes", "phone", phone)],
        ]
      : []),
    ["avatar", deleteAvatarObject(userId)],
  ];
  const results = await Promise.all(wipes.map(([, p]) => p));
  const failed = wipes.filter((w, i) => !results[i].ok).map(([name]) => name);
  // In-memory rows: wiped regardless of the DB outcome — a failed
  // DB wipe must not leave readable rows behind on this instance.
  alertStore.deleteByOwner(userId);
  journeyStore.deleteByOwner(userId);
  guardianStore.deleteByOwner(userId);
  if (phone) {
    loginCodeStore.drop(phone);
    signupCodeStore.drop(phone);
  }
  if (failed.length > 0) {
    console.log("❌ account wipe partial — failed tables:", failed.join(", "));
    return res.status(502).json({ success: false, error: "delete-partial", failed });
  }
  const deleted = await adminDeleteUser(userId);
  if (!deleted.ok) {
    if (deleted.reason === "not_configured") {
      return res.status(503).json({ success: false, error: "Account deletion is not configured yet" });
    }
    console.log("❌ account delete failed after wipe:", deleted.reason);
    return res.status(502).json({ success: false, error: "Could not delete account — please try again" });
  }
  res.json({ success: true });
});

module.exports = router;
