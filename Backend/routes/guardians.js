// 🛡️ Guardian onboarding routes — role, phone verification, availability
// (SafeLife 2.0 Day 19, plan §6 D19, plan §3 F2).
//
// Guard matrix (explicit, in one place): every route is API-key gated
// + tracking-limited (registration is not an SOS — it sends nothing
// to anyone except the verification SMS — so it rides the tracking
// bucket, not the SOS one), except request-code, which rides the
// tighter codeLimiter (D23 — each request can cost a real SMS). The verification code is the one secret
// in this flow: it is issued by the service, handed to the SMS
// adapter, and NEVER appears in any response, log line, or audit
// event — a read of one's own record must not leak the material a
// brute-force needs.
//
// Dedupe rule: one guardian per phone. A re-register of the same
// phone returns the existing record (name/role updated while pending,
// verified status never downgraded). A re-register with a DIFFERENT
// userId is 409 — one app user cannot claim another user's guardian
// record by re-registering its phone.
//
// SMS honesty (standing httpSMS blocker): while the SMS adapter is
// unconfigured, request-code answers 503 `verification-unavailable`
// and issues NO code — the guardian stays pending. The flow ships,
// live verification waits on the httpSMS key, same as D7/D9/D10.
const express = require("express");
const { requireUser, owns } = require("../middleware/requireUser");
const { trackingLimiter, codeLimiter, phoneCodeLimiter } = require("../middleware/rateLimit");
const { sanitizeText, isValidLatitude, isValidLongitude, toNumber } = require("../lib/validate");
const { normalizePhone, smsStatus, sendSms } = require("../services/sms");
const {
  GUARDIAN_ROLES,
  createGuardian,
  issueCode,
  verifyCode,
  setAvailable,
  toPublic,
} = require("../services/guardian");
const guardianStore = require("../services/guardianStore");
const { verifyTurnstile } = require("../services/turnstile");
const { recordStrike } = require("../services/strikes");
const alertStore = require("../services/alertStore");
const { guardianAlertSummary } = require("../services/guardianAlert");
const {
  DEFAULT_RADIUS_KM,
  MIN_RADIUS_KM,
  MAX_RADIUS_KM,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  recordGuardianLocation,
  findNearbyGuardians,
} = require("../services/guardianMatch");
const { audit } = require("../services/audit");

const router = express.Router();

const loadGuardian = async (req, res) => {
  const guardian = await guardianStore.get(req.params.id);
  if (!guardian) {
    res.status(404).json({ success: false, error: "Guardian not found" });
    return null;
  }
  // Run-3 fix round 2 (3.1): owns() now denies null-owner rows and
  // any caller without a matching JWT user — no compat path remains.
  if (!owns(req, guardian.userId)) {
    res.status(403).json({ success: false, error: "Forbidden" });
    return null;
  }
  return guardian;
};

// Query-param clamp: a non-numeric value falls back to the default,
// a numeric one is clamped into [min, max] (integers when `integer`).
const clampNumber = (v, fallback, min, max, integer = false) => {
  let n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  if (integer) n = Math.floor(n);
  return Math.max(min, Math.min(max, n));
};

// 📝 REGISTER — become a guardian (or re-register the same phone).
// Validates name/phone/role; the service normalizes the phone and
// enforces the role allowlist. A verified record keeps its verified
// status and availability on re-register — only name/role move.
router.post("/guardians", trackingLimiter, requireUser, async (req, res) => {
  // Run-3 fix round 2 (3.1): the owner id comes ONLY from the
  // verified JWT. A body userId is never trusted (and is now ignored
  // entirely — requireUser guarantees req.user).
  const userId = req.user.id;
  const name = sanitizeText(req.body.name, 100);
  const phone = normalizePhone(req.body.phone);
  const role = typeof req.body.role === "string" ? req.body.role : "";
  if (!userId || userId.length > 128) {
    return res.status(400).json({ success: false, error: "Invalid guardian user" });
  }
  if (!name) {
    return res.status(400).json({ success: false, error: "Invalid guardian name" });
  }
  if (!phone) {
    return res.status(400).json({ success: false, error: "Invalid phone number" });
  }
  if (!GUARDIAN_ROLES.includes(role)) {
    return res.status(400).json({ success: false, error: "Invalid guardian role" });
  }
  // One guardian per phone: an existing record for this phone is the
  // answer, not a duplicate. A different userId claiming the phone
  // is a generic 400 — L-04: the old 409 "already registered to
  // another guardian" was a phone-registration oracle (409 vs 200
  // told anyone whether a number is a registered guardian). The
  // message and status now match the other validation failures in
  // this route, so a probe learns nothing beyond "not registered".
  // Residual (honest): a valid request still answers differently
  // for a registered vs an unregistered number (200 vs 400). Fully
  // closing that needs the code-step-before-reveal flow — register,
  // send the code to the number, reveal the guardian only after
  // the code verifies — which touches guardian.tsx and the verify
  // flow, so it is a guardian-workstream decision, not this line.
  const existing = await guardianStore.getByPhone(phone);
  if (existing) {
    if (existing.userId !== userId) {
      audit("guardian.register_denied", { actorKey: req.header("x-api-key"), ip: req.ip, meta: { guardianId: existing.id } });
      return res.status(400).json({ success: false, error: "Could not register this guardian — please check the details and try again" });
    }
    existing.name = name;
    existing.role = role;
    existing.updatedAt = new Date().toISOString();
    guardianStore.save(existing);
    audit("guardian.registered", { actorKey: req.header("x-api-key"), ip: req.ip, meta: { guardianId: existing.id, deduped: true } });
    return res.json({ success: true, guardian: toPublic(existing) });
  }
  let guardian;
  try {
    guardian = createGuardian({ userId, name, phone, role });
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }
  if (guardianStore.save(guardian) === false) {
    return res.status(503).json({ success: false, error: "Guardian store is full of verified guardians — please try again shortly" });
  }
  audit("guardian.registered", { actorKey: req.header("x-api-key"), ip: req.ip, meta: { guardianId: guardian.id } });
  res.json({ success: true, guardian: toPublic(guardian) });
});

// 📲 REQUEST VERIFICATION CODE — SMS the 6-digit code to the
// guardian's phone. Unconfigured SMS (the standing httpSMS blocker)
// is a 503 with NO code issued: a code nobody can receive must not
// exist. A verified guardian needs no code (409). The per-hour cap
// is a 429. The code itself never leaves the server except inside
// the SMS body.
// Run-3 fix round 3 (6.1): phoneCodeLimiter joins codeLimiter —
// codeLimiter is per-IP per-hour (one IP burning codes across many
// guardians); phoneCodeLimiter keys guardian:<id> here (no phone in
// the body, and one guardian IS one phone), 5/min per guardian, the
// same bucket the verify route already uses. Neither is redundant.
router.post("/guardians/:id/request-code", phoneCodeLimiter, codeLimiter, requireUser, async (req, res) => {
  const guardian = await loadGuardian(req, res);
  if (!guardian) return;
  if (guardian.state === "verified") {
    return res.status(409).json({ success: false, error: "Guardian is already verified" });
  }
  if (!smsStatus().configured) {
    audit("guardian.code_denied", { actorKey: req.header("x-api-key"), ip: req.ip, meta: { guardianId: guardian.id, reason: "channel-not-configured" } });
    return res.status(503).json({
      success: false,
      sent: false,
      reason: "channel-not-configured",
      error: "SMS verification is not configured yet — the code cannot be sent",
    });
  }
  // 6.3: Turnstile before any code is issued (skipped with a server
  // warning while TURNSTILE_SECRET_KEY is unset).
  if (!(await verifyTurnstile(req.body?.turnstileToken)).ok) {
    audit("guardian.code_denied", { actorKey: req.header("x-api-key"), ip: req.ip, meta: { guardianId: guardian.id, reason: "turnstile" } });
    return res.status(400).json({ success: false, error: "Human verification failed — please try again" });
  }
  let code;
  try {
    ({ code } = issueCode(guardian));
  } catch (err) {
    // R1b: a per-phone ledger refusal answers the SAME success as a
    // fresh send — no 429, no error text.
    audit("guardian.code_denied", { actorKey: req.header("x-api-key"), ip: req.ip, meta: { guardianId: guardian.id, reason: "per-phone-cap" } });
    return res.json({ success: true, sent: true });
  }
  // R1j: the code must be durable BEFORE the SMS leaves. A failed
  // mirror save (DB configured) is a 502 with no SMS; a full store
  // is a 503; unconfigured (memory-only) proceeds as before.
  const saved = await guardianStore.save(guardian);
  if (saved === false) {
    return res.status(503).json({ success: false, sent: false, error: "Guardian store is full — please try again shortly" });
  }
  if (saved && saved.ok === false && saved.reason !== "not_configured") {
    console.log(`❌ guardian code mirror save failed (${saved.reason}) — code NOT sent`);
    return res.status(502).json({ success: false, sent: false, error: "The verification code could not be saved — please try again" });
  }
  // The code stays issued even if the SMS fails — a re-request
  // overwrites it — but the response says so honestly (sent:false),
  // so the app never shows "code sent" for a code that never left.
  const sent = await sendSms({
    to: guardian.phone,
    content: `SafeLife verification code: ${code}. It expires in 10 minutes. If you did not ask for this, ignore it.`,
  });
  audit("guardian.code_requested", { actorKey: req.header("x-api-key"), ip: req.ip, meta: { guardianId: guardian.id, sent: sent.sent } });
  if (sent.sent === 0) {
    return res.status(502).json({ success: false, sent: false, reason: sent.reason || "sms-failed", error: "The verification code could not be sent — please try again" });
  }
  res.json({ success: true, sent: true });
});

// ✅ VERIFY — the guardian enters the code. Wrong guesses count
// (5 kills the code); expired / already-answered codes are 409, not
// 400 — the state, not the input, is wrong. Attempts are persisted
// (store.save) on every path, so a brute-force cannot reset its
// counter by hitting a fresh instance.
router.post("/guardians/:id/verify", phoneCodeLimiter, trackingLimiter, requireUser, async (req, res) => {
  const guardian = await loadGuardian(req, res);
  if (!guardian) return;
  const code = req.body.code;
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) {
    return res.status(400).json({ success: false, error: "Invalid verification code" });
  }
  // R1i: every verify failure is ONE status (400) + ONE generic
  // message — the caller must not learn whether a code was never
  // issued, expired, killed, or merely mistyped.
  const VERIFY_FAILED = "Invalid or expired code";
  const old = guardian.verification ? { ...guardian.verification } : null;
  const oldState = guardian.state;
  const oldVerifiedAt = guardian.verifiedAt;
  try {
    verifyCode(guardian, code);
  } catch (err) {
    guardianStore.save(guardian);
    const msg = err.message;
    // D23: a killed code is the brute-force signal — 5 wrong guesses
    // from one IP is a strike. A single typo is not abuse, so other
    // verify errors do not strike.
    if (/Too many attempts/.test(msg)) recordStrike(`ip:${req.ip}`, "code-brute-force");
    audit("guardian.verify_denied", { actorKey: req.header("x-api-key"), ip: req.ip, meta: { guardianId: guardian.id } });
    return res.status(400).json({ success: false, error: VERIFY_FAILED });
  }
  // R1e: atomic cross-instance consume. Zero matched rows means
  // another instance already consumed this code — restore the
  // in-memory record (never save: the winner owns the row) and fail
  // generic.
  if (old?.hash) {
    const consumed = await guardianStore.consumeCode(guardian.id, old.hash, old.attempts ?? 0);
    if (consumed.ok && !consumed.consumed) {
      guardian.verification = old;
      guardian.state = oldState;
      guardian.verifiedAt = oldVerifiedAt;
      audit("guardian.verify_denied", { actorKey: req.header("x-api-key"), ip: req.ip, meta: { guardianId: guardian.id } });
      return res.status(400).json({ success: false, error: VERIFY_FAILED });
    }
    if (!consumed.ok && consumed.reason !== "not_configured") {
      console.log(`❌ guardian code atomic consume failed (${consumed.reason}) — continuing with mirror save`);
    }
  }
  // R1j: persist the verified state; retry the mirror save once on
  // failure and log a mirror-timeout distinctly from a confirmed
  // failure. The atomic consume above already nulled the code hash
  // in Postgres, so a failed save cannot revive the code.
  const saved = await guardianStore.save(guardian);
  if (saved && saved.ok === false && saved.reason !== "not_configured") {
    console.log(`❌ guardian mirror save failed (${saved.reason}) — retrying once`);
    const retry = await guardianStore.save(guardian);
    if (retry && retry.ok === false && retry.reason !== "not_configured") {
      console.log(`❌ guardian mirror save failed again (${retry.reason}) — verified state is memory-only on this instance`);
    }
  }
  audit("guardian.verified", { actorKey: req.header("x-api-key"), ip: req.ip, meta: { guardianId: guardian.id } });
  res.json({ success: true, guardian: toPublic(guardian) });
});

// 🟢 AVAILABILITY — the on/off-duty toggle. Verified-only: an
// unverified guardian must never receive a D20/D21 alert, so the
// toggle refuses while pending (409).
router.post("/guardians/:id/availability", trackingLimiter, requireUser, async (req, res) => {
  const guardian = await loadGuardian(req, res);
  if (!guardian) return;
  const available = req.body.available;
  if (typeof available !== "boolean") {
    return res.status(400).json({ success: false, error: "Invalid availability value" });
  }
  try {
    setAvailable(guardian, available);
  } catch (err) {
    return res.status(409).json({ success: false, error: err.message });
  }
  guardianStore.save(guardian);
  audit("guardian.availability", { actorKey: req.header("x-api-key"), ip: req.ip, meta: { guardianId: guardian.id, available } });
  res.json({ success: true, guardian: toPublic(guardian) });
});

// 📍 GUARDIAN LOCATION — the guardian's current pin (D20 GEO
// matching). Verified-only, same gate as availability: a pending
// guardian's pin is useless for matching and collecting it would be
// data without purpose. Verified-but-off-duty may still post — the
// pin is fresh when they toggle on later. The pin NEVER comes back
// in any response: the app knows its own location; other callers get
// distanceKm only (see GET /guardians/nearby). Audit carries the
// guardianId only — never coordinates.
router.post("/guardians/:id/location", trackingLimiter, requireUser, async (req, res) => {
  const guardian = await loadGuardian(req, res);
  if (!guardian) return;
  const { lat, lng } = req.body;
  if (!isValidLatitude(lat) || !isValidLongitude(lng)) {
    return res.status(400).json({ success: false, error: "Invalid location data" });
  }
  if (guardian.state !== "verified") {
    return res.status(409).json({ success: false, error: "Guardian must be verified before sharing location" });
  }
  const pin = await recordGuardianLocation(guardian.id, toNumber(lat), toNumber(lng));
  audit("guardian.location", { actorKey: req.header("x-api-key"), ip: req.ip, meta: { guardianId: guardian.id } });
  res.json({ success: true, guardian: toPublic(guardian), locationUpdatedAt: pin.updatedAt });
});

// 🛰️ NEARBY GUARDIANS — the D20 matching engine over HTTP, anchored
// to the caller's own ACTIVE SOS alert (?alertId=). M-05 route half:
// the anchor is NEVER a client-supplied coordinate — a free lat/lng
// lets any authenticated caller trilaterate a guardian's pin from
// the returned distanceKm (W2 coarsened it to 0.5 km steps; the
// oracle remains, only slower). The only anchor is server-owned:
// an SOS alert the caller owns, still active, whose pin the server
// recorded at SOS time. Client lat/lng params are ignored entirely.
// Radius defaults to the plan's 2 km (clamped 0.5–10), limit
// defaults to 10 (clamped 1–50). Response items carry distanceKm +
// score — NEVER coordinates.
router.get("/guardians/nearby", trackingLimiter, requireUser, async (req, res) => {
  const alertId = typeof req.query.alertId === "string" ? req.query.alertId.trim() : "";
  if (!alertId) {
    return res.status(400).json({ success: false, error: "An active SOS alert is required — pass alertId" });
  }
  const alert = await alertStore.get(alertId);
  // One generic 404: unknown alert, another user's alert, a closed
  // alert, and an alert without a usable pin all read the same —
  // the existence, owner, and state of someone else's SOS never
  // leak. A "failed" alert is still active (its contacts never got
  // the SOS — its guardians may be the only rescue path); only a
  // closed alert is over.
  if (
    !alert ||
    alert.ownerId !== req.user.id ||
    alert.state === "closed" ||
    !isValidLatitude(alert.lat) ||
    !isValidLongitude(alert.lng)
  ) {
    return res.status(404).json({ success: false, error: "Alert not found or not active" });
  }
  const radiusKm = clampNumber(req.query.radiusKm, DEFAULT_RADIUS_KM, MIN_RADIUS_KM, MAX_RADIUS_KM);
  const limit = clampNumber(req.query.limit, DEFAULT_LIMIT, 1, MAX_LIMIT, true);
  const guardians = await findNearbyGuardians({ lat: toNumber(alert.lat), lng: toNumber(alert.lng), radiusKm, limit });
  res.json({ success: true, guardians, radiusKm, limit, count: guardians.length });
});

// 🚨 MY ALERTS — the live SOS alerts this guardian was notified
// about (D21). Polled by the guardian home screen while on duty.
// Carries the VICTIM's pin — that is the point of accepting — plus
// this guardian's response state and the preset messages so far.
// Same-instance caveat as GET /alert/:id until the Supabase mirror
// is live; a closed alert leaves the list (its emergency is over).
router.get("/guardians/:id/alerts", trackingLimiter, requireUser, async (req, res) => {
  const guardian = await guardianStore.get(req.params.id);
  if (!guardian) {
    return res.status(404).json({ success: false, error: "Guardian not found" });
  }
  // Run-3 fix round 2 (3.1): owns() denies null-owner rows too — a
  // guardian record with no owner is unreadable, not open.
  if (!owns(req, guardian.userId)) {
    return res.status(403).json({ success: false, error: "Forbidden" });
  }
  // Run-2 6.4: ?limit=, default 20, max 50.
  const limit = clampNumber(req.query.limit, 20, 1, 50, true);
  const alerts = alertStore.findAlertsForGuardian(guardian.id).slice(0, limit).map((alert) => {
    const response = alert.guardians.responses[guardian.id];
    const summary = guardianAlertSummary(alert.guardians, { lat: alert.lat, lng: alert.lng });
    return {
      alertId: alert.id,
      state: alert.state,
      lat: alert.lat ?? null,
      lng: alert.lng ?? null,
      locationAt: alert.locationAt ?? null,
      responseState: response.state,
      distanceKm: response.distanceKm,
      score: response.score,
      notifiedAt: response.notifiedAt,
      respondedAt: response.respondedAt,
      messages: summary.messages,
    };
  });
  res.json({ success: true, guardianId: guardian.id, alerts, limit });
});

// 🔍 GUARDIAN READ (owner read — what the app polls for the
// guardian home screen). API-key gated + tracking limiter. Same
// serverless caveat as GET /journey/:id: a record created on
// another instance is only visible here once Supabase is
// configured; unconfigured, only same-instance memory answers.
router.get("/guardian/:id", trackingLimiter, requireUser, async (req, res) => {
  const guardian = await loadGuardian(req, res);
  if (!guardian) return;
  res.json({ success: true, guardian: toPublic(guardian) });
});

module.exports = router;
