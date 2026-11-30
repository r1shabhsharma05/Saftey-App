// 🔐 Per-user session auth — Supabase JWT verified server-side (2.1).
//
// requireUser: the app sends `Authorization: Bearer <Supabase access
// token>` on every backend call; this verifies it against Supabase
// Auth (GET /auth/v1/user) and sets req.user = { id, email }. No
// client claim is trusted — userId/userName/ownerId always come from
// this, never from the request body (3.1). A missing/invalid token
// is a plain 401; an unconfigured backend cannot verify anyone, so
// it 401s too (fail closed).
//
// Run-3 fix round 2 (1.1/2.1/3.1): the shared-key fallback is GONE.
// requireUserOrKey and middleware/requireApiKey.js are deleted —
// every private route is JWT-only now. Old APKs (≤ #12) that cannot
// send a JWT can no longer call the backend at all; they must update
// to the Day-30 re-ship. The embedded API_SECRET in those APKs is
// retired by rotating API_SECRET at Day-30 activation (his step).
// QStash server-to-server callbacks never used the fallback — they
// carry their own HMAC job tokens (services/escalation.js,
// services/delivery.js, services/journeyEscalation.js) and are
// untouched by this change.
const { verifyUserToken } = require("../services/supabaseAuth");
const { dbSelectOne } = require("../services/supabaseDb");
const { ageYearsFromDob } = require("../services/ageFromDob");

const bearerToken = (req) => {
  const h = req.header("authorization") || "";
  const m = /^Bearer\s+(.+)$/.exec(h);
  return m ? m[1].trim() : "";
};

const requireUser = (reqOrOptions, res, next) => {
  // M-18: the age gate splits by route. Called as plain middleware
  // (requireUser) it keeps the old SOS behaviour — fail OPEN on a
  // NULL DOB or a DB error, so a missing column or a DB outage never
  // locks anyone out of SOS. Called as requireUser({ dobGate:
  // 'strict' }) it FAILS CLOSED instead: a NULL DOB or a DB error
  // is a 401. Strict is for account creation / non-emergency routes
  // (DELETE /auth/account); the SOS/alert creation path stays
  // fail-open on purpose. Detection: Express calls middleware with
  // (req, res, next) — a req never carries a dobGate key.
  if (
    reqOrOptions &&
    typeof reqOrOptions === "object" &&
    typeof reqOrOptions.dobGate === "string"
  ) {
    return dobGateMiddleware(reqOrOptions.dobGate);
  }
  return dobGateMiddleware("sos")(reqOrOptions, res, next);
};

const dobGateMiddleware = (dobGate) => async (req, res, next) => {
  const token = bearerToken(req);
  if (!token) {
    return res.status(401).json({ success: false, error: "Unauthorized" });
  }
  const { ok, user, phone, dateOfBirth, lastSignInAt, tokenIat } = await verifyUserToken(token);
  if (!ok) {
    return res.status(401).json({ success: false, error: "Unauthorized" });
  }
  req.user = user;
  // Session-freshness signals for re-auth-gated actions (DELETE
  // /auth/account, 12.3). req.user stays exactly { id, email }.
  // phone is the signup phone from user_metadata (F-12.3R fallback
  // when no profiles row exists) — never a client claim.
  // dateOfBirth is the H15 age-gate value from user_metadata, when
  // set — POST /auth/profile/dob reads it to enforce immutability.
  req.authSession = { lastSignInAt: lastSignInAt || null, tokenIat: tokenIat || null, phone: phone || null, dateOfBirth: dateOfBirth || null };
  // M1: server-side age gate. The DOB lives in the server-owned
  // profiles.date_of_birth column — the user_metadata copy is
  // user-writable via updateUser, so it is NOT a gate. Reject when
  // the column is SET and the age is < 13. NULL (not yet recorded)
  // and any DB error FAIL OPEN under 'sos' — a missing column or a
  // DB outage must not lock legitimate users out of SOS — and FAIL
  // CLOSED under 'strict': without a recorded 13+ DOB the request
  // is not provably an adult account, so non-emergency routes
  // refuse it.
  const profile = await dbSelectOne("profiles", user.id);
  if (!profile.ok) {
    if (dobGate === "strict") {
      return res.status(401).json({ success: false, error: "Unauthorized" });
    }
    return next();
  }
  if (typeof profile.row?.date_of_birth === "string") {
    const age = ageYearsFromDob(profile.row.date_of_birth);
    if (age !== null && age < 13) {
      return res.status(401).json({ success: false, error: "Unauthorized" });
    }
    return next();
  }
  // No DOB on the profiles row.
  if (dobGate === "strict") {
    return res.status(401).json({ success: false, error: "Unauthorized" });
  }
  return next();
};

// Ownership helper (3.1): a JWT user may touch a record only when
// the record's owner matches. A missing/null ownerId now DENIES —
// legacy ownerless rows are inaccessible to everyone (they predate
// ownership and cannot be attributed to any user), instead of being
// open to any caller as before. There is no longer a shared-key-only
// caller to exempt: requireUser guarantees req.user is set.
const owns = (req, ownerId) =>
  Boolean(req?.user?.id) && typeof ownerId === "string" && ownerId.length > 0 && req.user.id === ownerId;

module.exports = { requireUser, owns };
