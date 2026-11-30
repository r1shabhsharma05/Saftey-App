// ⏱️ QStash — serverless delayed-job wiring (D2).
//
// Why QStash: Vercel serverless has no long-running worker, so delivery
// retries and the escalation ladder (D4/D10) cannot live in-process.
// QStash delivers them as delayed HTTPS callbacks to our own API.
// Amendment A2 scope for D2 is the wiring + primitive only — no
// consumer route lands here; D4/D10 add the callback endpoints.
//
// Honest return shape, never a throw for the expected cases: without
// config the job is NOT queued ({ queued: false, reason:
// "not-configured" }) — a caller that ignores that shape would silently
// drop an escalation, so D4/D10 must treat queued:false as a failure
// to surface, not as success. Transport errors report the same way.
//
// SECURITY: url must be one of OUR OWN endpoints. publishDelayed makes
// Upstash POST to that URL — never pass user input as url, or an
// attacker could aim delayed POSTs at arbitrary hosts (SSRF-by-proxy).
// M-08: the destination is allowlisted to the publicBaseUrl() origin
// (PUBLIC_BASE_URL, else https://VERCEL_URL) — anything else is
// refused before it reaches Upstash, even from a future caller.
//
// CALLBACK AUTH (M-08): QStash signs every delivery with a JWT in
// the `Upstash-Signature` header (HMAC-SHA256 over the JWT, keyed by
// the current or next signing key; claims: iss=Upstash,
// sub=endpoint URL, exp/iat/nbf, body=base64url(sha256(raw body))).
// verifyQstashSignature checks that JWT by hand — @upstash/qstash
// is NOT installed, and adding it would be a new dependency for one
// function. No new dep, Node stdlib only (crypto).
// The signing keys live in QSTASH_CURRENT_SIGNING_KEY /
// QSTASH_NEXT_SIGNING_KEY (Upstash console → QStash → signing keys;
// .env.example). Until they are set, verification is SKIPPED with a
// loud one-time warning and the callbacks fall back to the HMAC body
// token alone — failing closed with no keys configured would break
// escalation on a deploy that never set them. That is PARTIAL by
// design: set the keys (owner step) for the full check.
//
// RAW-BODY CAVEAT, read before "fixing" the verify: the JWT's body
// claim covers the EXACT bytes QStash received. This server parses
// JSON globally (server.js), so the callback routes only ever see
// the parsed object — verify re-serializes it with JSON.stringify.
// That reproduces the bytes exactly for bodies OUR publisher sent
// (axios JSON-stringifies the same object, compact, insertion
// order; QStash forwards the body verbatim), but it is an
// assumption, not a proof: if a live QStash delivery ever fails
// the body-claim check, capture the raw bytes (express.raw() on
// the callback routes) instead of re-serializing. Live-verify
// with one real delayed job before trusting this (owner step).
const crypto = require("crypto");
const axios = require("axios");

const getConfig = () => ({ token: process.env.QSTASH_TOKEN || "" });

const qstashStatus = () => ({ configured: Boolean(getConfig().token) });

// Production transport: POST https://qstash.upstash.io/v2/publish/<url>
// with the delay as a duration header (e.g. "60s").
let transport = async ({ url, body, delaySeconds, deduplicationId }) => {
  const headers = {
    Authorization: `Bearer ${getConfig().token}`,
    "Upstash-Delay": `${delaySeconds}s`,
    "Content-Type": "application/json",
  };
  if (deduplicationId) headers["Upstash-Deduplication-Id"] = deduplicationId;
  const resp = await axios.post(`https://qstash.upstash.io/v2/publish/${url}`, body, {
    headers,
    timeout: 10000,
  });
  return resp.data;
};

// Allowed callback origins: the deployment's own public base URL.
// PUBLIC_BASE_URL wins when set; else the Vercel-assigned host.
// Empty = unknowable (local dev without a tunnel) — nothing is
// allowlisted then, and publishDelayed refuses rather than guessing.
const allowedOrigins = () => {
  const origins = [];
  const explicit = (process.env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
  if (explicit) origins.push(explicit);
  if (process.env.VERCEL_URL) origins.push(`https://${process.env.VERCEL_URL}`);
  return origins;
};

const publishDelayed = async ({ url, body, delaySeconds, deduplicationId } = {}) => {
  if (!qstashStatus().configured) return { queued: false, reason: "not-configured" };
  if (typeof url !== "string" || !/^https?:\/\//.test(url)) {
    throw new TypeError("publishDelayed: url must be an http(s) URL");
  }
  if (!Number.isInteger(delaySeconds) || delaySeconds <= 0) {
    throw new TypeError("publishDelayed: delaySeconds must be a positive integer");
  }
  // M-08 allowlist: the destination origin must be one of our own
  // public origins. A future caller passing a user-controlled URL
  // gets a refused job, not an SSRF-by-proxy.
  let origin;
  try {
    origin = new URL(url).origin;
  } catch {
    throw new TypeError("publishDelayed: url must be a valid http(s) URL");
  }
  if (!allowedOrigins().includes(origin)) {
    return { queued: false, reason: "destination-not-allowed" };
  }
  try {
    const data = await transport({ url, body, delaySeconds, deduplicationId });
    return { queued: true, messageId: data && data.messageId };
  } catch (err) {
    console.log("❌ QStash publish failed:", err.message);
    return { queued: false, reason: "transport-error" };
  }
};

// --- Upstash-Signature verification (M-08) ---

const signingKeys = () => ({
  current: process.env.QSTASH_CURRENT_SIGNING_KEY || "",
  next: process.env.QSTASH_NEXT_SIGNING_KEY || "",
});

const qstashSigningStatus = () => {
  const { current, next } = signingKeys();
  return { configured: Boolean(current && next), hasCurrent: Boolean(current), hasNext: Boolean(next) };
};

let warnedNoSigningKeys = false;
const warnNoSigningKeys = () => {
  if (warnedNoSigningKeys) return;
  warnedNoSigningKeys = true;
  console.log(
    "⚠️ QStash signing keys NOT configured (QSTASH_CURRENT_SIGNING_KEY / QSTASH_NEXT_SIGNING_KEY) — " +
      "callback signature verification is SKIPPED; callbacks authenticate by HMAC body token only. " +
      "Set the keys in the hosting dashboard for the full check."
  );
};

const b64urlDecode = (s) => Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64");
const b64urlEncode = (buf) =>
  Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// Verifies one JWT against one key: HS256 signature (timing-safe),
// then the claims. `body` is the re-serialized callback body (see
// the raw-body caveat above); `url` is the callback's own public
// URL, checked against the sub claim when it is known. Tolerance
// covers clock skew between Upstash and this host (JWTs live 5 min).
const verifyJwtWithKey = (signature, key, { body, url, nowSec = Math.floor(Date.now() / 1000) }) => {
  if (!key || typeof signature !== "string") return { ok: false, reason: "no-key-or-signature" };
  const parts = signature.split(".");
  if (parts.length !== 3) return { ok: false, reason: "malformed-signature" };
  const [headerB64, payloadB64, sigB64] = parts;
  let header;
  let payload;
  try {
    header = JSON.parse(b64urlDecode(headerB64).toString("utf8"));
    payload = JSON.parse(b64urlDecode(payloadB64).toString("utf8"));
  } catch {
    return { ok: false, reason: "malformed-signature" };
  }
  if (header.alg !== "HS256" || header.typ !== "JWT") return { ok: false, reason: "wrong-alg" };
  const expected = crypto
    .createHmac("sha256", key)
    .update(`${headerB64}.${payloadB64}`)
    .digest();
  const presented = b64urlDecode(sigB64);
  if (presented.length !== expected.length || !crypto.timingSafeEqual(presented, expected)) {
    return { ok: false, reason: "bad-signature" };
  }
  if (payload.iss !== "Upstash") return { ok: false, reason: "wrong-issuer" };
  if (url && payload.sub !== url) return { ok: false, reason: "wrong-subject" };
  const tolerance = 30;
  if (typeof payload.exp === "number" && nowSec > payload.exp + tolerance) {
    return { ok: false, reason: "expired" };
  }
  if (typeof payload.nbf === "number" && nowSec < payload.nbf - tolerance) {
    return { ok: false, reason: "not-yet-valid" };
  }
  if (typeof body === "string" && typeof payload.body === "string") {
    const bodyHash = b64urlEncode(crypto.createHash("sha256").update(body, "utf8").digest());
    if (bodyHash !== payload.body.replace(/=+$/, "")) {
      return { ok: false, reason: "body-mismatch" };
    }
  }
  return { ok: true };
};

// Verifies the Upstash-Signature on a callback request. `req` is
// the Express request; `path` is the callback's own path
// ("/escalate", "/delivery-retry", "/journey-escalate") and `base`
// is publicBaseUrl() — together they form the expected sub claim.
// Returns { ok, skipped, reason }: skipped=true when no signing
// keys are configured (warned once, HMAC token still applies);
// ok=false means the signature is present-but-invalid (or missing
// while keys are configured) — the route must 401.
const verifyQstashSignature = (req, { path, base } = {}) => {
  const { current, next } = signingKeys();
  if (!current && !next) {
    warnNoSigningKeys();
    return { ok: true, skipped: true, reason: "signing-keys-not-configured" };
  }
  const signature = req?.headers?.["upstash-signature"];
  if (typeof signature !== "string" || !signature) {
    return { ok: false, skipped: false, reason: "missing-signature" };
  }
  // Re-serialized body (see raw-body caveat): the parsed object
  // re-stringified in insertion order — the bytes axios sent.
  const body = req?.body === undefined ? "" : JSON.stringify(req.body);
  const url = base && path ? `${String(base).replace(/\/$/, "")}${path}` : null;
  const keys = [current, next].filter(Boolean);
  let lastReason = "bad-signature";
  for (const key of keys) {
    const res = verifyJwtWithKey(signature, key, { body, url });
    if (res.ok) return { ok: true, skipped: false, reason: null };
    lastReason = res.reason;
  }
  return { ok: false, skipped: false, reason: lastReason };
};

module.exports = {
  qstashStatus,
  publishDelayed,
  qstashSigningStatus,
  verifyQstashSignature,
  // Test seam only — lets tests drive publishing without network.
  _setQstashTransport: (fn) => {
    transport = fn;
  },
  // Test seam only — resets the one-time signing-key warning.
  _resetSigningWarning: () => {
    warnedNoSigningKeys = false;
  },
};
