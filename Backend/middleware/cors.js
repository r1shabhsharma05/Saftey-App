// 🔒 CORS lockdown.
//
// The API is consumed by the native mobile app (which sends no `Origin`
// header, so CORS never applies to it) and optionally by the Expo web
// client. A wildcard `Access-Control-Allow-Origin: *` would let *any*
// website in a browser call the mutating POST routes — every /alert hit
// spams the user's Telegram emergency contacts, so this is a real abuse
// vector. There is no shared-key (x-api-key) fallback any more — it
// was removed in run-3 fix round 2 — so an unset API_SECRET changes
// nothing about CORS: cross-site browser calls stay blocked unless
// their origin is allowlisted.
//
// Set CORS_ALLOWED_ORIGINS to a comma-separated allowlist, e.g.
//   CORS_ALLOWED_ORIGINS=https://app.example.com,http://localhost:8081
// Unset (the default) = fail closed: no CORS headers are emitted at all,
// so cross-site browser calls are blocked while native/curl callers —
// which send no Origin — keep working untouched.
//
// Run-3 fix round 2: the shared x-api-key header is gone (1.1) —
// browsers only need Content-Type + Authorization preflighted now.
const cors = require("cors");

const allowedOrigins = (process.env.CORS_ALLOWED_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

module.exports = cors({
  // `false` disables CORS entirely — no Access-Control-* headers emitted.
  origin: allowedOrigins.length > 0 ? allowedOrigins : false,
  // H4/L3: DELETE is a real method on this API (DELETE
  // /auth/account) — without it the preflight fails and web account
  // deletion breaks even after the allowlist is set.
  methods: ["GET", "POST", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type", "Authorization"],
  maxAge: 600,
});
