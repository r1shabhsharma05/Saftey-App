// 🛡️ Per-route rate limiting for the SafeLife backend.
//
// Why express-rate-limit instead of hand-rolled: it already handles the
// sharp edges (IPv6 keying, trust-proxy validation, standard RateLimit-*
// headers, a correct Retry-After). Rolling our own would re-invent those.
//
// NOTE on Vercel: the default memory store is per serverless instance, so
// a flood spread across many cold starts is only partially throttled.
// Still a real improvement over no limiting, and fully correct for the
// single-instance local case. A shared store (e.g. Redis/Upstash) is the
// documented next step if abuse ever warrants it.
//
// D2: that next step is now wired for the SOS limiter (amendment A3 —
// only the cross-instance-critical SOS bucket migrates; tracking/test/
// safe-places buckets stay local, they don't spam contacts). When
// Upstash env is set, the SOS bucket is shared across all instances;
// without it, the memory store applies exactly as before.
//
// (NV1) Every bucket now uses the Upstash store when it is configured
// (SOS first in D2, the rest here): the per-instance memory store let
// a flood spread across cold starts dodge every limit. Each limiter
// gets its own namespace inside the shared backend — without that,
// express-rate-limit's shared req.ip key would merge the counters and
// one bucket's burst would spend another's budget. Without Upstash
// env, the memory store applies exactly as before.
//
// IMPORTANT: server.js sets `trust proxy` (1 hop) so req.ip is the real
// client IP behind Vercel's edge. Without it every request would share a
// single bucket and one bad actor could lock out all users.
const { rateLimit, ipKeyGenerator } = require("express-rate-limit");
const { redisStatus, createUpstashStore } = require("../services/redis");
const { normalizePhone } = require("../services/sms");

// The API speaks JSON everywhere, so 429s are JSON too (with Retry-After).
const jsonHandler = (req, res) => {
  const resetTime = req.rateLimit && req.rateLimit.resetTime;
  const retryAfter = resetTime
    ? Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000))
    : 60;
  res.set("Retry-After", String(retryAfter));
  res.status(429).json({
    success: false,
    error: "Too many requests — please try again shortly.",
  });
};

const baseOptions = {
  standardHeaders: "draft-7", // RateLimit-Limit/Remaining/Reset headers
  legacyHeaders: false, // no X-RateLimit-* legacy headers
  handler: jsonHandler,
};

// One line per limiter: Upstash-backed when configured, memory
// otherwise. The namespace keeps each bucket's counters separate in
// the shared backend (see createUpstashStore); the SOS bucket keeps
// the bare namespace, so its existing keys are unchanged.
// L-25: opts passes through to createUpstashStore —
// { failClosed: true } makes that limiter refuse (500) instead of
// passing through when the Upstash backend is down. Only for
// cost-bearing endpoints (the /predict limiter wires it; see the
// contract note on upstashStore below) — never for SOS, where a
// limiter outage must never block an emergency.
// L-11/L-24 (stacked-limiter headers): express-rate-limit sets the
// RateLimit-* headers per middleware, last-wins — so on a route
// with two limiters the response headers describe only the LAST
// one. The header below therefore reflects the FIRST limiter in
// each stack, and every limiter that is never first has
// standardHeaders: false:
//   SOS stack        sosLimiter (IP) -> sosUserLimiter (user): header = IP SOS bucket.
//   code stacks      phoneCodeLimiter -> codeLimiter -> trackingLimiter: header = phone bucket.
//   forgot-password  resetLimiter -> phoneCodeLimiter -> trackingLimiter: header = reset bucket.
//   guardian verify  phoneCodeLimiter -> trackingLimiter: header = phone bucket.
// trackingLimiter and codeLimiter are never first anywhere, so they
// emit no headers at all — a single-limiter tracking read carries
// no RateLimit headers (observability-only loss; enforcement is
// unchanged, and no client logic reads them).
const upstashStore = (namespace, opts) =>
  redisStatus().configured ? { store: createUpstashStore(namespace, opts) } : {};

// L-25 contract for the /predict limiter (another workstream owns
// routes/safePlaces.js): create its limiter as
//   rateLimit({ ...baseOptions, windowMs, limit,
//               ...upstashStore("predict", { failClosed: true }) })
// With failClosed, an Upstash outage answers 500 instead of
// burning paid Places quota unthrottled. The option lives here;
// the wiring lives there.

// 🚨 SOS alerts: each hit spams the user's Telegram contacts, so a cap
// must exist — but 5/15min was an emergency hazard: Indian carriers put
// many subscribers behind one NAT egress IP (trust proxy keys the bucket
// on that shared IP), and a panicking user re-presses SOS. 30/15min per
// IP still stops floods while never locking out a real emergency.
// Store: Upstash-backed when configured (shared across instances),
// otherwise the library's memory store (unchanged behavior).
const sosLimiter = rateLimit({
  ...baseOptions,
  windowMs: 15 * 60 * 1000,
  limit: 30,
  ...upstashStore(),
});

// 👤 Per-USER SOS limiter (M-06/N-02): the IP bucket above is
// NAT-shared and rotation-prone — one account behind rotating IPs
// can fan out without bound, and one abuser can eat a shared NAT
// IP's budget for everyone behind it. This second layer keys on
// the verified JWT user id, so it must run AFTER requireUser (it
// has no user to key on before then). Same 30/15min ceiling as the
// IP layer — the DAILY per-user cap (50/day, services/strikes.js,
// enforced in the route) is the tighter bound over a day; this one stops a
// 15-minute burst from one account. standardHeaders: false (L-11):
// it runs second in the SOS stack, so its headers would overwrite
// the IP bucket's — the response header reflects sosLimiter.
const sosUserLimiter = rateLimit({
  ...baseOptions,
  standardHeaders: false,
  windowMs: 15 * 60 * 1000,
  limit: 30,
  keyGenerator: (req) => `user:${req.user?.id || "unknown"}`,
  ...upstashStore("sos-user"),
});

// 📬 QStash callbacks (M-21): their OWN bucket, separate from the
// shared 60/min tracking bucket. A flood on any user tracking route
// must not starve the escalation/retry callbacks (or vice versa) —
// callbacks are sparse by construction (≤3 retries + 3 ladder
// steps per alert, plus one daily purge), so 60/min per IP is
// generous. Only the callback routes mount this; it is never
// stacked, so its headers stay on.
const callbackLimiter = rateLimit({
  ...baseOptions,
  windowMs: 60 * 1000,
  limit: 60,
  ...upstashStore("callbacks"),
});

// 📡 Live location updates: no client sends these yet, but live tracking
// legitimately updates every few seconds — 60/min (~1/sec average) is
// generous while still stopping floods.
// standardHeaders: false (L-11/L-24) — this limiter is never first
// in a stack (it always runs after phoneCodeLimiter/resetLimiter),
// so its headers would overwrite the first limiter's.
const trackingLimiter = rateLimit({
  ...baseOptions,
  standardHeaders: false,
  windowMs: 60 * 1000,
  limit: 60,
  ...upstashStore("tracking"),
});

// 🧪 Test alerts: debugging only — 10/hour is plenty.
const testLimiter = rateLimit({
  ...baseOptions,
  windowMs: 60 * 60 * 1000,
  limit: 10,
  ...upstashStore("test"),
});

// 📲 Verification codes (D23): each request can cost a real SMS, and
// the per-guardian hourly ledger bounds one guardian — but one IP
// could still burn codes across many guardians. 10/hour per IP is
// generous for legit re-requests and caps the SMS spend from one
// address.
// standardHeaders: false (L-11/L-24) — this limiter always runs
// after phoneCodeLimiter in its stacks, so its headers would
// overwrite the phone bucket's.
const codeLimiter = rateLimit({
  ...baseOptions,
  standardHeaders: false,
  windowMs: 60 * 60 * 1000,
  limit: 10,
  ...upstashStore("code"),
});

// 🛡️ Safe-places proxy: the only unauthenticated route that fans out to
// shared upstream services — every cache MISS fires up to 4 Overpass
// mirror requests in parallel. On the shared 60/min tracking bucket one IP
// could burn 240 upstream hits/min; Overpass throttles aggressive IPs,
// which would break Safe Hubs for everyone. The app's own client cooldown
// is 30s (2/min worst case), so 30/min keeps 15x headroom for legit use
// while halving the upstream-burn ceiling.
const safePlacesLimiter = rateLimit({
  ...baseOptions,
  windowMs: 60 * 1000,
  limit: 30,
  ...upstashStore("safe-places"),
});

// 🔮 Places prediction (N-03 / L-25): its own bucket, separate from
// /safe-places and /police/nearest — one IP hammering /predict must not
// starve the emergency nearest-police lookup (M-21). failClosed: a
// Places call costs real money, so an Upstash outage answers 500
// instead of letting an unbounded flood through on per-instance memory.
const predictLimiter = rateLimit({
  ...baseOptions,
  windowMs: 60 * 1000,
  limit: 30,
  ...upstashStore("predict", { failClosed: true }),
});

// 🗺️ Walking-route proxy (D14): same class as /safe-places —
// unauthenticated, fans out to two public OSRM hosts raced in parallel
// (2 upstream hits per request). The app fetches at most once per
// destination or ~100 m of movement, so 30/min keeps the same headroom
// shape as the safe-places bucket.
const routeLimiter = rateLimit({
  ...baseOptions,
  windowMs: 60 * 1000,
  limit: 30,
  ...upstashStore("route"),
});

// 🏠 System pages (/ and /health): unauthenticated but trivially cheap
// (no upstream calls, no auth). 120/min per IP is generous for uptime
// monitors while still bounding a flood.
const systemLimiter = rateLimit({
  ...baseOptions,
  windowMs: 60 * 1000,
  limit: 120,
  ...upstashStore("system"),
});

// 📲 Per-phone code limiter (2.4): 5/min per NORMALIZED phone on the
// login/signup code paths. The per-IP codeLimiter above cannot see
// that one phone is being hammered from many IPs; this one can. An
// invalid/missing phone falls back to a per-IP bucket (via the
// library's ipKeyGenerator helper — a raw req.ip in a custom
// keyGenerator is rejected by express-rate-limit's IPv6 check).
//
// Run-3 fix round 2: the guardian verify route carries no phone in
// its body, so it falls back to the guardian id instead — one
// guardian IS one phone, so per-guardian-id is the per-phone bucket
// for that route (a shared per-IP bucket would collapse every
// guardian's guesses into one allowance and lock out unrelated
// guardians behind one NAT IP).
const phoneCodeLimiter = rateLimit({
  ...baseOptions,
  windowMs: 60 * 1000,
  limit: 5,
  keyGenerator: (req) => {
    const phone = normalizePhone(req.body?.phone);
    if (phone) return `phone:${phone}`;
    const guardianId = typeof req.params?.id === "string" ? req.params.id : "";
    if (guardianId) return `guardian:${guardianId}`;
    return `phone:invalid:${ipKeyGenerator(req)}`;
  },
  ...upstashStore("phone-code"),
});

// 🎙️ Voice routes get their OWN bucket (8.1): 10/min per IP, separate
// from the shared 60/min tracking bucket — a TTS/STT flood must not
// eat the live-location budget, and vice versa. The per-account daily
// Gnani counter lives in services/voice.js.
const voiceLimiter = rateLimit({
  ...baseOptions,
  windowMs: 60 * 1000,
  limit: 10,
  ...upstashStore("voice"),
});

// 🔁 Forgot-password sends (M7): the reset link goes to a
// contact_email the server never verified, so one phone's resets
// are capped at 10/day — an attacker spamming resets for a victim's
// number hits the cap instead of flooding their inbox. Per-phone
// keying (same pattern as phoneCodeLimiter); invalid/missing phone
// falls back to a per-IP bucket.
const resetLimiter = rateLimit({
  ...baseOptions,
  windowMs: 24 * 60 * 60 * 1000,
  limit: 10,
  keyGenerator: (req) => {
    const phone = normalizePhone(req.body?.phone);
    if (phone) return `phone:${phone}`;
    return `reset:invalid:${ipKeyGenerator(req)}`;
  },
  ...upstashStore("reset"),
});

module.exports = { sosLimiter, sosUserLimiter, callbackLimiter, trackingLimiter, testLimiter, codeLimiter, safePlacesLimiter, predictLimiter, routeLimiter, systemLimiter, phoneCodeLimiter, voiceLimiter, resetLimiter };
