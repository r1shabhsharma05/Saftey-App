# SafeLife Backend (Rust)

Rust rewrite of the SafeLife backend API. It is a drop-in replacement for the
Node/Express backend in [`../Backend/`](../Backend/): same paths, methods,
request/response JSON shapes, status codes, and client-visible error
messages, so the Flutter app needs zero changes. The Node backend stays live
until cutover; this crate is not deployed yet.

## Why

- One static binary instead of a Node runtime: smaller memory footprint,
  predictable latency, no cold-start dependency tree.
- Compile-time checking over a 60-endpoint API surface that handles SOS
  alerts, location data, and auth — the places where a runtime typo is a
  safety bug, not a cosmetic one.
- Same external contracts everywhere: Supabase (PostgREST + Auth API),
  Telegram, httpSMS, WhatsApp, FCM, Brevo, QStash, Upstash Redis, Google
  Places, OSRM, Overpass, Gnani voice. No new vendors, no schema changes.

## How it works

```text
Flutter app ──HTTPS──▶ Axum router (this crate)
                         ├─ middleware: security headers/CSP, 32kb body cap,
                         │  CORS allowlist, rate-limit tiers, Supabase JWT auth
                         ├─ routes: auth, alerts/SOS, safe-places, route,
                         │  police, risk, journeys, guardians, evidence,
                         │  voice, admin, system
                         └─ services ──▶ Supabase REST (PostgREST + Auth)
                                       ├─ Telegram / httpSMS / WhatsApp / FCM
                                       ├─ Brevo (password-reset mail)
                                       ├─ QStash (delayed escalation + purge cron)
                                       ├─ Upstash Redis (cache, GEO, rate limits)
                                       └─ Google Places / OSRM / Overpass / Gnani
```

- **Stack:** Axum + tokio + reqwest (rustls) + serde. One crate, no ORM —
  Supabase is reached over REST exactly like the Node code.
- **Auth:** Supabase JWT verified via the Auth API (`GET /auth/v1/user`);
  derived email `<digits>@phone.safelife.app`; signup is two-stage
  OTP-proof → admin-create (direct signUp bypass stays closed); Turnstile
  fails open with a warning when its secret is unset.
- **SOS:** recipients come from stored contacts only, never from the
  request; per-contact delivery receipts; ACKs stop escalation at 2;
  QStash delayed callbacks re-fire failed channels at +30s/+60s and record
  the +120s voice step as skipped (no telephony leg exists).
- **Safe places:** Google Places (New) prediction — police 20 km,
  hospital/fire/pharmacy 10 km radii, haversine ranking with open-now then
  rating tiebreaks, cap 20, grid cache, daily budget cap.
- **Retention:** purge rounds stale closed-alert locations to a ~1.1 km
  cell and deletes finished journeys, in memory and in Postgres, driven by
  the QStash schedule (`POST /callbacks/purge-retention`, signature
  verified) or an admin call.
- **Parity details** that are easy to break and therefore pinned by tests:
  helmet CSP header verbatim (with the two HTML view-page exceptions),
  CORS deny = no headers (never a 500), draft-7 `RateLimit` headers on the
  same tiers Node exposes them on, scrypt code hashes in Node's exact
  format (`scrypt$saltHex$hashHex`, N=16384 r=8 p=1) so stored hashes
  verify across implementations, JS number/rounding semantics where they
  are observable in responses.

## Endpoints (60, identical to Node)

| Area | Endpoints |
|---|---|
| System | `GET /`, `GET /health`, `GET /version`, `POST /system/purge-retention`, `POST /callbacks/purge-retention` |
| Auth | `POST /auth/signup/{request-code,verify-code,complete}`, `POST /auth/profile/dob`, `POST /auth/login/{precheck,failed,legacy,request-code,verify-code}`, `POST /auth/forgot-password`, `DELETE /auth/account` |
| Alerts/SOS | `POST /alert`, `POST /battery-alert`, `GET /alert/:id`, `POST /alert/:id/{ack,close,message}`, `POST /alert/:id/guardian/:guardianId/{accept,decline,location}`, `POST /escalate`, `GET /alert/:id/view`, `GET /alert/:id/location`, `POST /delivery-retry`, `POST /location-update`, `POST /test-alert` |
| Places | `GET /safe-places`, `GET /safe-places/predict`, `GET /route`, `GET /police/nearest`, `POST /risk-score` |
| Journeys | `POST /journeys`, `GET /journey/:id`, `POST /journey/:id/{location,arrived,cancel,checkin}`, `POST /journey-escalate`, `GET /journey/:id/view`, `GET /journey/:id/location` |
| Guardians | `POST /guardians`, `POST /guardians/:id/{request-code,verify,availability,location}`, `GET /guardians/nearby`, `GET /guardians/:id/alerts`, `GET /guardian/:id` |
| Evidence | `POST/GET /alert/:id/evidence/chunks`, `GET /alert/:id/evidence/vault`, `GET /alert/:id/evidence/vault/export` |
| Voice | `POST /voice/synthesize`, `POST /voice/transcribe` |
| Admin | `GET /admin/audit` |

## Setup

Requires a stable Rust toolchain (rustup). No database to provision —
Supabase is remote.

```bash
cd backend-rust
cargo build --release
PORT=5000 ./target/release/safelife-backend-rust
curl localhost:5000/health   # {"status":"OK","time":"..."}
```

With no env set the server still boots: `/health` and `/version` answer,
auth-guarded routes return Node's 401 shape, and provider-backed routes
return their not-configured shapes. Set env vars (names identical to the
Node backend) to enable each integration:

| Variable | Used for |
|---|---|
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | Auth verification + PostgREST |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_IDS` | SOS Telegram fan-out |
| `HTTPSMS_API_KEY`, `HTTPSMS_FROM` | SMS codes + SOS SMS |
| `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_TEMPLATE_NAME`, `WHATSAPP_TEMPLATE_LANGUAGE` | WhatsApp template alerts |
| `FCM_PROJECT_ID`, `FCM_CLIENT_EMAIL`, `FCM_PRIVATE_KEY` | Push notifications |
| `BREVO_API_KEY`, `BREVO_SENDER_EMAIL` | Password-reset mail |
| `TURNSTILE_SECRET_KEY` | Bot check (fail-open when unset) |
| `GOOGLE_PLACES_API_KEY`, `PLACES_DAILY_BUDGET` | Safe-place prediction |
| `QSTASH_TOKEN`, `QSTASH_CURRENT_SIGNING_KEY`, `QSTASH_NEXT_SIGNING_KEY` | Delayed escalation + purge schedule |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Cache, guardian GEO, shared rate limits |
| `GNANI_API_KEY` | Voice synthesize/transcribe |
| `CORS_ALLOWED_ORIGINS` | Browser CORS allowlist |
| `ADMIN_USER_IDS`, `API_SECRET`, `PROOF_SECRET` | Admin gate, internal tokens, signup proof |
| `APP_RESET_URL` | Reset link target (default `https://safelife-ai.vercel.app/reset-password`) |
| `PUBLIC_BASE_URL` | Absolute links in alerts/view pages |
| `LATEST_APP_VERSION`, `MIN_SUPPORTED_APP_VERSION` | `GET /version` |
| `ENABLE_TEST_ALERT` | `1` enables `POST /test-alert` |
| `PORT`, `NODE_ENV` | Listen port (default 5000), environment name |

Never commit secret values; inject them through the host's env settings.

## Tests

```bash
cargo test
```

97 tests: middleware/infra (CORS, CSP, body cap, rate tiers, auth gates),
per-area suites with Node-literal fixtures (haversine, prediction ranking,
risk/safety scores, retention rounding, scrypt hash generated by Node
verifying in Rust, QStash signature fixtures), and dummy-env endpoint
probes. No test calls a real external service.

## Deploy (not done yet)

`Dockerfile` builds a release binary into a slim Debian image with
ca-certificates + tzdata (timezone data is required for open-now checks),
running as a non-root user, listening on `PORT`. It is a build definition
for a later Render (or similar) deploy — cutover from the Node backend is a
separate, deliberate step: set the env vars above on the host, point the
app/backend URL at the new service, and keep Node running until the Rust
service is proven against real traffic.

## Known deltas vs Node

- Rate-limit store is per-instance in memory (Upstash-backed store is
  ported in `services/redis.rs` but not yet wired into middleware); same
  caveat Node documents for its in-memory fallback. The predict limiter's
  fail-closed-on-Upstash-outage behavior therefore does not apply yet.
- Places/route caches and the daily Places budget are memory-tier only
  until the Redis tier is wired; multi-instance spend can exceed the cap.
- Express weak `ETag` header is not reproduced.
- Config is read once at startup (Node reads a few vars per request);
  redeploy to change env.
- A few duplicated helper modules remain from the parallel port
  (`local_platform`, `local_channels`, `guardian_local`, `qstash_local`,
  `audit_local`, `validate`/`validate_system`) — behavior-identical,
  dedupe is future cleanup, not a parity risk.
