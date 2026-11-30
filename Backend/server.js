// SafeLife AI — Emergency Backend (Express).
//
// Thin assembly: middleware + route mounting only. Business logic lives in
// services/ (telegram, sos, safePlaces, audit); request handling in routes/.
// (D1 services-architecture restructure — previously everything was inline
// in this file.)
const express = require("express");
const corsMiddleware = require("./middleware/cors");
const helmet = require("helmet");

const systemRoutes = require("./routes/system");
const alertRoutes = require("./routes/alerts");
const safePlacesRoutes = require("./routes/safePlaces");
const policeRoutes = require("./routes/police");
const routeRoutes = require("./routes/route");
const journeyRoutes = require("./routes/journeys");
const guardianRoutes = require("./routes/guardians");
const authRoutes = require("./routes/auth");
const adminRoutes = require("./routes/admin");
const voiceRoutes = require("./routes/voice");
const evidenceRoutes = require("./routes/evidence");
const riskRoutes = require("./routes/risk");

const app = express();

// 🔒 Security headers. CSP is API-ONLY — never global (10.1, recorded
// here, not silently enabled): this is a JSON API, and the only HTML
// it serves is the two contacts-side pages (GET /alert/:id/view and
// GET /journey/:id/view), which set their own restrictive CSP headers
// per response (M-17). A global CSP would send TWO CSP headers on
// those pages and the browser would enforce the intersection —
// silently breaking the alert confirm form, whose CSP needs
// form-action 'self' (D10). So helmet's CSP applies to every route
// EXCEPT the two view pages, which keep their own single header.
// helmet still sets X-Content-Type-Options, X-Frame-Options and
// Referrer-Policy, and Permissions-Policy is set explicitly below
// (helmet has no default for it). Backend/vercel.json mirrors the
// same four headers with the SAME values as a second layer — helmet
// is the authoritative layer; the values are identical, so there is
// no conflict. CSP is NOT mirrored in vercel.json: its source
// patterns cannot exclude the view pages.
app.use(helmet({ contentSecurityPolicy: false }));
// Strict CSP for JSON API responses only: nothing may load or frame
// from here (default-src 'none'), and no page may embed these
// responses (frame-ancestors 'none'). The view pages are skipped —
// they set their own CSP per response (M-17); see the comment above.
const apiCsp = helmet.contentSecurityPolicy({
  directives: {
    defaultSrc: ["'none'"],
    frameAncestors: ["'none'"],
    baseUri: ["'none'"],
  },
});
app.use((req, res, next) => {
  if (/^\/(alert|journey)\/[^/]+\/view$/.test(req.path)) return next();
  return apiCsp(req, res, next);
});
app.use((req, res, next) => {
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  next();
});
// 🛡️ Cap body size — SOS payloads are tiny; oversized bodies are abuse.
app.use(express.json({ limit: "32kb" }));
// D10: the contacts-side alert page is a no-JavaScript HTML form, so
// its ACK post arrives urlencoded, not JSON. Same cap, no extended
// parsing — one flat `contact` field is all the form sends.
app.use(express.urlencoded({ extended: false, limit: "32kb" }));

// 🌐 Trust the first proxy hop (Vercel's edge / local reverse proxies) so
// req.ip — and therefore rate limiting — sees the real client IP. Without
// this, every user shares one rate-limit bucket.
// (NV3, verified 2026-11-08) `trust proxy 1` is safe against XFF
// spoofing here for two independent reasons: (1) Vercel OVERWRITES the
// X-Forwarded-For header and does not forward external IPs
// (vercel.com/docs/headers/request-headers — "to prevent IP spoofing"),
// so the function only ever sees a single-entry XFF holding the real
// client IP; (2) Express's proxy-addr counts from the RIGHT, so even
// if the edge appended instead, trust proxy 1 would still return the
// rightmost (edge-written) entry — proven by a local probe
// (spoofed,real -> real; three entries -> rightmost). Do NOT raise
// this number without re-checking both halves.
app.set("trust proxy", 1);

// 🔒 CORS — allowlisted origins only (see middleware/cors.js). With
// CORS_ALLOWED_ORIGINS unset this emits no CORS headers at all (fail
// closed): cross-site browser calls are blocked, the native app — which
// sends no Origin — is unaffected.
app.use(corsMiddleware);

// Routes (guard matrix is declared inside each route file).
app.use(systemRoutes);
app.use(alertRoutes);
app.use(safePlacesRoutes);
app.use(policeRoutes);
app.use(routeRoutes);
app.use(journeyRoutes);
app.use(guardianRoutes);
app.use(authRoutes);
app.use(adminRoutes);
app.use(voiceRoutes);
app.use(evidenceRoutes);
app.use(riskRoutes);

// 🚫 404 — every response from this API is JSON. Express's default 404
// is an HTML page ("Cannot POST /…"), which leaks framework details
// and breaks API clients expecting JSON.
app.use((req, res) => {
  res.status(404).json({ success: false, error: "Not found" });
});

// 💥 Error handler — the catch-all for anything the routes didn't handle
// (malformed JSON from the body parser, oversized bodies, unexpected
// throws). Responses stay generic on purpose: err.message and stack
// traces can leak file paths and library internals, so details go to
// the server log ONLY. Client-caused errors keep their 4xx status
// (400 bad JSON, 413 body too large); everything else is a plain 500.
// (Express requires the 4-argument signature to treat this as an
// error handler — `next` is unused.)
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status =
    Number.isInteger(err?.status) && err.status >= 400 && err.status < 500
      ? err.status
      : 500;
  if (status === 500) {
    console.error("❌ Unhandled error:", err?.stack || err);
  } else {
    console.log(`⚠️ Rejected request (${status}):`, err?.type || err?.message);
  }
  return res.status(status).json({
    success: false,
    error: status === 500 ? "Internal server error" : "Invalid request",
  });
});

// 🚀 START SERVER (local dev only — Vercel uses api/index.js instead)
const PORT = process.env.PORT || 5000;
if (require.main === module) {
  app.listen(PORT, "0.0.0.0", () => {
    console.log("🚀 Server running on port " + PORT);
  });
}

module.exports = app;
