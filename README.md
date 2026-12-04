# SafeLife — Personal Safety, One Tap Away

<div align="center">

![Expo SDK](https://img.shields.io/badge/Expo-SDK%2054-000020?style=for-the-badge&logo=expo&logoColor=white)
![React Native](https://img.shields.io/badge/React%20Native-0.81.5-61DAFB?style=for-the-badge&logo=react&logoColor=black)
![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![Node.js](https://img.shields.io/badge/Node-24.x-339933?style=for-the-badge&logo=node.js&logoColor=white)
![Express](https://img.shields.io/badge/Express-4.18-000000?style=for-the-badge&logo=express&logoColor=white)
![Supabase](https://img.shields.io/badge/Supabase-Postgres-3FCF8E?style=for-the-badge&logo=supabase&logoColor=white)
![Vercel](https://img.shields.io/badge/Deployed%20on-Vercel-000000?style=for-the-badge&logo=vercel&logoColor=white)
![Tests](https://img.shields.io/badge/Backend%20tests-162%2F162%20passing-brightgreen?style=for-the-badge)

**One tap sends an emergency alert — your live location, your name, and your emergency
contacts — to the people who protect you, in seconds. Even offline. Even on a dying phone.**

[🌐 Web App](https://safelife-ai.vercel.app) · [⚙️ Backend Health](https://safelife-backend-rish0000-dots-projects.vercel.app/health) · [🚀 Landing Page](https://landing-rosy-delta-55.vercel.app)

![Animated SOS flow — tap, queue, backend, Telegram](docs/sos-flow-animated.svg)

</div>

---

## About

SafeLife is a personal-safety app built by [Rishabh Sharma](https://github.com/r1shabhsharma05). One tap sends an emergency alert — your live location, your name, and your emergency contacts — to the people who protect you, in seconds. Even offline. Even on a dying phone. It runs on Android, iOS and Web from one TypeScript codebase, backed by a security-hardened Express API.

🚀 **Landing page:** https://landing-rosy-delta-55.vercel.app
🌐 **Live web app:** https://safelife-ai.vercel.app
⚙️ **Backend:** https://safelife-backend-rish0000-dots-projects.vercel.app

---

## 📖 Overview

Emergencies don't wait for you to unlock your phone, open a chat, type a message, and
share your location. **SafeLife removes every one of those steps.**

Tap **SOS** and SafeLife:

1. Locks onto your GPS location — last-known fix first, so the alert is never blocked
   waiting for a signal
2. Packages your name, live coordinates, a maps link, and your saved emergency contacts
3. Sends it through a hardened backend straight to your contacts on **Telegram** — in
   seconds, even on a weak connection
4. Keeps streaming your live location while the alert is active, so your contacts can
   follow you in real time

Around that core, SafeLife is a complete safety companion: Google sign-in, a contacts
manager that pulls straight from your phone book, a **Safe Hub** of genuinely safe places
near you from real OpenStreetMap data, and a **SafeRoute** walking route to the nearest
safe place — with ETA, drawn in the app. No mock data, anywhere.

The app runs on Android, iOS and Web from one TypeScript codebase, with a premium dark
UI (glass cards, glow accents, Manrope + Space Grotesk typography), backed by a
security-hardened Express API with rate limiting, API-key authentication, strict input
validation, and CORS locked to the app's own origins.

---

## ✅ Key Features — Verified Numbers Only

Every number below was verified live against this repo (see
[Current Status](#-current-status--whats-live-and-what-isnt) for the proof trail).

| | Feature | What it does |
|---|---|---|
| 🆘 | **One-Tap SOS** | A single tap sends an emergency alert with live GPS — never blocked waiting for a perfect fix. **Confirmed working by the user on 2026-10-23.** |
| 📴 | **Offline SOS Queue** | No signal? The alert is queued in the app outbox and sent automatically when connectivity returns — with backoff and a delivery-status UI. |
| 📍 | **Live Tracking** | While an alert is active, fresh coordinates keep streaming to the alert's live page, so contacts follow your movement. |
| 👥 | **Emergency Contacts** | Pick contacts from your phone book (`expo-contacts`); they're listed in every SOS alert. |
| 🗺️ | **Safe Hub** | Nearby police stations and safe places from **real OpenStreetMap/Overpass data** — police within 20 km, everything else within 10 km, 200-result cap. |
| 🚶 | **SafeRoute** | In-app walking route to the nearest-best safe place with distance + ETA. Live probe 2026-11-06: `200`, **1,629 m / 1,303 s / 69 polyline points**. 25 km abuse cap, 30/min limiter. |
| 🔋 | **Low-Battery Alerts** | **15%** pre-alert ("not an SOS") while discharging; **5%** final location burst while an alert is active; re-arms above 20%. Unknown readings never fire. |
| 🔐 | **Google Sign-In** | Native OAuth sign-in via Supabase Auth (PKCE exchange). |
| 👤 | **Profiles & Avatars** | Supabase Auth accounts with profile photos — Storage avatars bucket, owner-only row-level security. |
| 🧪 | **Tested Backend** | **162/162 backend tests passing, 0 fail** — verified live 2026-11-06 on `main` (`93db487`), Node 24. |
| 🔒 | **Secure by Default** | API-key auth, per-IP rate limits, Helmet headers, coordinate validation, control-character sanitisation, 32 KB body cap. |

---

## 🚀 SafeLife 2.0 — What Shipped (30-Day Program)

SafeLife is being rebuilt in a 30-day program (Day 1 = 2026-10-24, Day 30 = **2026-11-22** —
release APK + phone test). Days 1–29 are done and verified; Day 30's final verification
(full suite + live probes + security re-check) is done — the release APK, phone test and
API-secret activation are the owner's final steps. Every day ships one unit end-to-end with
tests, then pushes.

| Day | Date | What shipped | Commit |
|---|---|---|---|
| 1 | Oct 24 | Backend services/routes restructure, route guards, audit logging | `588fc31` |
| 2 | Oct 25 | Upstash Redis + QStash wiring, SOS limiter migration | `ea82733` |
| 3 | Oct 26 | SOS alert lifecycle + Postgres schema + audit log | `f48f1d4` |
| 4 | Oct 27 | Delivery engine — channel adapters, receipts, QStash retries | `31b8755` |
| 5 | Oct 28 | Offline outbox hardening — net-state flush, backoff, delivery-status UI | `a53ceec` |
| 6 | Oct 29 | Phase test — SOS simulation suite (offline, retry, server-kill, rate-limit) | `e85300e` |
| 7 | Oct 30 | SMS channel adapter (httpSMS) + per-contact fan-out | `7a2774c` |
| 8 | Oct 31 | WhatsApp Business Cloud API adapter + per-contact fan-out | `0682b78` |
| 9 | Nov 1 | FCM push channel + contacts-side live alert page | `1a42331` |
| 10 | Nov 2 | Escalation ladder + ACK tracking + Bolna voice step | `6e495ab` |
| 11 | Nov 3 | Low-battery pre-alert (15%) + final location burst (5%) — **133/133 tests** | `a4240d0` |
| 12 | Nov 4 | Phase 2 chaos test — all four channels end-to-end, one disabled | `97a87cc` |
| 13 | Nov 5 | Upstash safe-places cache tier + open-now filter + scoring annotations — **154/154 tests** | `32a183b` |
| 14 | Nov 6 | OSRM walking-route proxy + in-app route map to nearest-best safe place — **162/162 tests** | `93db487` |
| 28 | Nov 20 | Wake-word listener — `expo-speech-recognition` + config plugin, "help help" detector wired to SOS (runs in the release build; Expo Go reports unavailable honestly) | `cfd8e06` |
| 29 | Nov 21 | ML v1 risk scoring (`POST /risk-score`, rules-v1 over a fixed-order feature vector — model-ready, incident-density honestly unknown until a real source exists) + anonymised feature logging (SOS/journey/risk events, ~1.1 km cell only, no user/alert ids) + full security re-audit (85-check re-score, OSV dependency scan clean, local load test) — **526/526 tests** | `4ac76d7` |
| **30** | **Nov 22** | **Final verification — full suite 526/526, mobile `tsc` + expo export clean, live probes (health, `/risk-score`, `/alert` 401-no-auth), security re-check. Release APK + phone test + API-secret activation pending owner dispatch** | — |
| — | Nov 27 | H5 two-account test follow-up: account deletion fixed — Supabase Storage returns 400 (not 404) for a missing avatar object, so `DELETE /auth/account` answered 502 `delete-partial` for any user who never uploaded an avatar; 400 now counts as "already gone" — **527/527 tests** | — |

Days 15–29 shipped as planned (safety scoring, journey live-tracking, guardian network,
evidence vault, wake-word listener, ML v1). One final release APK — **no interim APKs**.

---

## 🛠️ Tech Stack

Verified from the repo's own `package.json` files — nothing listed here isn't in the code.

### 📱 Mobile App (`mobile-app/`)

| Package | Version | Purpose |
|---|---|---|
| `expo` | ~54.0.33 | Expo SDK 54 — app runtime & build toolchain |
| `react-native` | 0.81.5 | Cross-platform native UI |
| `react` | 19.1.0 | UI library |
| `typescript` | ~5.9.2 | Type safety across the whole app |
| `expo-router` | ~6.0.23 | File-based navigation (tabs, auth, onboarding) |
| `@supabase/supabase-js` | ^2.101.1 | Auth, Postgres data, Storage (avatars) |
| `expo-location` | ~19.0.8 | GPS — SOS coordinates & live tracking |
| `expo-contacts` | ~15.0.11 | Phone-book access for emergency contacts |
| `expo-battery` | ~10.0.8 | Battery awareness — 15% / 5% alerts |
| `expo-image-picker` | ~17.0.11 | Profile photo selection |
| `expo-image` | ~3.0.11 | Fast, cached image rendering |
| `expo-haptics` | ~15.0.8 | Tactile feedback on critical actions |
| `react-native-reanimated` | ~4.1.1 | Fluid UI animations |
| `react-native-gesture-handler` | ~2.28.0 | Gesture handling |
| `expo-blur` · `expo-linear-gradient` | ~15.0.8 | Glass UI & gradient surfaces |
| `@expo-google-fonts/manrope` · `@expo-google-fonts/space-grotesk` | ^0.4.x | Typography |
| `@react-native-async-storage/async-storage` | ^2.2.0 | Local persistence (outbox, cached coords, session) |

### ⚙️ Backend (`Backend/`)

| Package | Version | Purpose |
|---|---|---|
| `express` | ^4.18.2 | HTTP API framework |
| `helmet` | ^8.3.0 | Security response headers |
| `express-rate-limit` | ^8.7.1 | Per-IP rate limiting on every route |
| `cors` | ^2.8.6 | CORS locked to the app's origins |
| `axios` | ^1.14.0 | Telegram Bot API + Overpass/OSRM upstream calls |
| `node` | `24.x` | Runtime (`engines` field — Vercel runs 24.x) |

### ☁️ Platform & Services

| Service | Role | Status (live `/health`, 2026-11-06) |
|---|---|---|
| **Supabase** (ap-south-1, `xkfrsjtfbylhhrvibmxk`) | Postgres, Auth, Storage — owner-only RLS | ⚠️ Project paused 2026-11-01 — not configured |
| **Vercel** (region `bom1`) | Backend + web hosting, 30 s function cap | ✅ Serving |
| **Telegram Bot API** (`@safe_alret_bot`) | Instant alert delivery to guardians | ✅ Configured, 1 recipient |
| **Upstash Redis** | Shared SOS rate-limit bucket + safe-places cache | ⚠️ Vars unset — memory tier only |
| **QStash** | Delayed retries + escalation-ladder timers | ⚠️ Token unset — ladder not live |
| **Overpass / OpenStreetMap** | Real safe-place data | ⚠️ All 4 mirrors failing from Vercel (see below) |
| **OSRM** (project-osrm + FOSSGIS race) | Walking-route geometry | ✅ Live — probed 200 on 2026-11-06 |
| **httpSMS** | SMS channel adapter | ⚠️ Adapter shipped, API key pending |
| **WhatsApp Cloud API** | WhatsApp channel adapter | ⚠️ Adapter shipped, business verification pending |
| **Firebase FCM** | Push channel adapter | ⚠️ Adapter shipped, project setup pending |
| **Bolna** | Voice-call escalation step | ⚠️ Adapter shipped, agent + key pending |

---

## 🏗️ Architecture

```mermaid
flowchart TB
    App["📱 SafeLife App<br/>Expo · React Native · TypeScript"] -->|SOS · location · Bearer JWT| API["⚙️ Backend API<br/>Express · Vercel · Node 24"]
    App -->|Auth · profiles · contacts · RLS| DB[("Supabase Postgres<br/>ap-south-1 · Auth · Storage")]
    API -->|Bot API| TG["✈️ Telegram<br/>@safe_alret_bot → guardians"]
    API -->|SOS bucket · safe-places cache| UP[("Upstash Redis<br/>shared limits + cache")]
    API -->|Delayed retries · ladder timers| QS["QStash<br/>delivery retries · escalation"]
    API -->|Safe-places proxy| OSM["Overpass / OSM<br/>real place data"]
    API -->|Route proxy| OSRM["OSRM<br/>walking routes"]
    App -->|Direct fallback| OSM
    API -.->|Adapter shipped, not live| SMS["httpSMS · SMS"]
    API -.->|Adapter shipped, not live| WA["WhatsApp Cloud API"]
    API -.->|Adapter shipped, not live| FCM["Firebase FCM · Push"]
    API -.->|Adapter shipped, not live| BOL["Bolna · Voice calls"]

    classDef notlive stroke-dasharray: 5 5, color: #94A3B8;
    class SMS,WA,FCM,BOL notlive;
```

**Two halves, one repo:**

- **`mobile-app/`** — the Expo / React Native app (file-based routing with `expo-router`,
  Supabase for auth + data, native modules for location, contacts, camera/photos,
  battery and haptics). The offline outbox lives here: an SOS with no connectivity is
  queued and flushed on reconnect.
- **`Backend/`** — a small, hardened Express API whose only job is to receive an alert
  and fan it out reliably. One service per concern (`sos.js`, `delivery.js`,
  `escalation.js`, `safePlaces.js`, `route.js`, `battery.js`, `telegram.js`,
  `sms.js`, `whatsapp.js`, `push.js`, `voice.js`, `qstash.js`, `redis.js`,
  `supabaseDb.js`, `alertStore.js`, `alertLifecycle.js`, `audit.js`) behind thin
  routes — every service has tests.

---

## 🔄 How an SOS Works

```mermaid
sequenceDiagram
    participant U as 👤 User
    participant App as 📱 SafeLife App
    participant API as ⚙️ Backend API
    participant TG as ✈️ Telegram
    U->>App: Tap SOS
    App->>App: GPS lock — last-known fix first,<br/>fresh fix streams in after
    App->>App: Offline? Queue in outbox,<br/>flush on reconnect
    App->>API: POST /alert (Bearer JWT, coords, profile, contacts)
    API->>API: JWT check → 30/15min limit →<br/>coordinate validation → sanitise
    API->>TG: Formatted alert — name, live location,<br/>maps link, emergency contacts
    TG-->>U: ✅ Contacts notified in seconds
    loop While alert is active
        App->>API: POST /location-update (fresh coords)
        API->>TG: Updated live location
    end
```

**Step by step:**

1. **Tap** — The SOS button fires immediately. If GPS permission is missing or a fresh
   fix is slow, the app falls back to last-known / cached coordinates instead of failing
   silently — an alert with slightly old coordinates always beats no alert.
2. **Queue (if offline)** — With no connectivity, the alert is stored in the app outbox
   and sent automatically when the network returns, with backoff and a delivery-status UI.
3. **Package** — The app builds the payload: user name, latitude/longitude, accuracy,
   timestamp, and saved emergency contacts (up to 10 listed in the message).
4. **Authenticate & protect** — Every alert call carries an `Authorization: Bearer <Supabase JWT>` header. The
   backend verifies the JWT server-side (when Supabase is configured), enforces the SOS rate limit
   (30 alerts / 15 min / IP), validates coordinates strictly (range + type), and strips
   control characters from all strings.
5. **Deliver** — The backend formats and sends the alert to the configured Telegram chats
   via the Bot API. Delivery does not depend on the app staying open. SMS, WhatsApp,
   push and voice fan-out are wired behind the same delivery engine and activate as
   their credentials land.
6. **Track** — While the alert is live, the app keeps posting location updates, so the
   people who got your SOS can follow your movement. Two guardian ACKs stop the
   escalation ladder; un-ACKed alerts escalate on a timer (ladder live once QStash +
   Bolna are configured).
7. **Battery watch** — At 15% discharging, contacts get a plain "not an SOS" warning
   with the last location. At 5% during an active alert, they get one final pin.

**Safe-route flow:** Dashboard → nearest-best safe place (same ranking the RESCUE button
and SOS message use) → `GET /route` proxies two public OSRM hosts in a race → in-app
map draws the polyline with distance + walking ETA → "Open in Google Maps" escape hatch.
A failed fetch shows an honest error card — never a straight line pretending to be a route.

---

## 📡 API Reference

Base URL (production): `https://safelife-backend-rish0000-dots-projects.vercel.app`

| Method | Endpoint | Auth | Rate limit | Description |
|---|---|---|---|---|
| `GET` | `/` | — | — | Service status page |
| `GET` | `/health` | — | — | Health check — status, uptime, per-channel config |
| `POST` | `/alert` | `JWT (Bearer)` | 30 / 15 min / IP | Send an SOS alert with live location + contacts |
| `POST` | `/battery-alert` | `JWT (Bearer)` | 30 / 15 min / IP | Low-battery warning / final burst |
| `POST` | `/location-update` | `JWT (Bearer)` | 60 / min / IP | Stream fresh coordinates during an active alert |
| `GET` | `/alert/:id` | `JWT (Bearer)` | 60 / min / IP | Alert status for the live page |
| `POST` | `/alert/:id/ack` | signed token | 60 / min / IP | Guardian acknowledges — stops escalation |
| `POST` | `/escalate` | — | 60 / min / IP | Escalation-ladder step (QStash-driven) |
| `GET` | `/alert/:id/view` · `/alert/:id/location` | — | 60 / min / IP | Contacts-side live alert page + pin |
| `POST` | `/delivery-retry` | — | 60 / min / IP | QStash retry callback |
| `POST` | `/test-alert` | `JWT (Bearer)` | 10 / hour / IP | Send a test alert (default-deny unless `ENABLE_TEST_ALERT=1`) |
| `GET` | `/safe-places?lat&lng` | — | 30 / min / IP | Nearby safe places, ranked, with `distanceKm` + `openNow` |
| `GET` | `/route?fromLat&fromLng&toLat&toLng` | — | 30 / min / IP | Walking route — distance, duration, polyline (25 km cap) |

**Example — fire an SOS:**

```bash
curl -X POST https://safelife-backend-rish0000-dots-projects.vercel.app/alert \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <SUPABASE_ACCESS_TOKEN>" \
  -d '{
    "name": "Rishabh",
    "latitude": 28.5355,
    "longitude": 77.3910,
    "contacts": [{ "name": "Mom", "phone": "+91…" }]
  }'
```

Invalid coordinates are rejected with `400`; a missing/invalid API key with `401`;
breaching a rate limit with `429` (JSON + `Retry-After`); an unconfigured channel with
`502` — the API fails honestly instead of pretending a message was sent.

---

## 📁 Project Structure

```
Saftey-App/
├── Backend/                  # Express API (Vercel Root Directory)
│   ├── server.js             # API entry — mounts routes, trust proxy, 32 KB body cap
│   ├── api/index.js          # Vercel serverless entry
│   ├── lib/validate.js       # Coordinate validation & input sanitisation
│   ├── middleware/           # CORS policy · rate limiters · API-key auth
│   ├── routes/               # alerts · safePlaces · route · system
│   ├── services/             # sos · delivery · escalation · safePlaces · route
│   │                         # battery · telegram · sms · whatsapp · push · voice
│   │                         # qstash · redis · supabaseDb · alertStore · audit
│   ├── tests/                # 23 test files — 162 tests, `npm test`
│   ├── Dockerfile            # Container build for self-hosting
│   └── .env.example          # Backend environment template
│
├── mobile-app/               # Expo / React Native app
│   ├── app/                  # Screens (expo-router)
│   │   ├── (tabs)/           # Home (SOS) · Explore · Contacts
│   │   ├── login.tsx · register.tsx · verify-email.tsx · reset-password.tsx
│   │   └── onboarding.tsx · auth-callback.tsx
│   ├── components/           # UI kit — GlassCard, GlowButton, TiltCard,
│   │                         # SafeHubCard, RouteMap, AlertActiveView…
│   ├── constants/            # Theme & design tokens
│   ├── hooks/ · utils/       # Supabase client · backend URL · googleAuth ·
│   │                         # batteryAlerts · routeMath · outbox helpers
│   ├── eas.json              # EAS build profiles (preview = APK)
│   └── .env.example          # Mobile environment template
│
├── supabase/migrations/      # 6 SQL migrations (RLS, SOS alerts, delivery…)
├── docs/
│   └── sos-flow-animated.svg # Animated SOS flow (SMIL, no JavaScript)
├── .github/workflows/
│   └── build-apk.yml         # Cloud Android APK build → GitHub Release
├── DEPLOYMENT_CHECKLIST.md
├── PRODUCTION_UPGRADE_GUIDE.md
└── package.json              # Root scripts — run backend + app together
```

---

## 🚀 Getting Started

### Prerequisites

- **Node.js 24** and npm (backend `engines` is `24.x`)
- **Expo Go** on your phone (or an Android emulator) for development
- A free **Supabase** project (database + auth + storage)
- A **Telegram bot** (2 minutes with [@BotFather](https://t.me/BotFather)) for alert delivery

### 1 · Clone

```bash
git clone https://github.com/r1shabhsharma05/Saftey-App.git
cd Saftey-App
```

### 2 · Backend

```bash
cd Backend
cp .env.example .env        # fill in the values below
npm ci
npm test                    # 162 tests — must be green before any change ships
npm start                   # http://localhost:5000  →  GET /health
```

### 3 · Mobile app

```bash
cd mobile-app
cp .env.example .env        # fill in the values below
npm install
npx expo start              # scan the QR with Expo Go
```

> **Run both at once** from the repo root: `npm run dev` (uses `concurrently`).

### 🔑 Environment variables

**Backend (`Backend/.env`)** — see `.env.example` for the full list with setup notes:

| Variable | What it is |
|---|---|
| `TELEGRAM_BOT_TOKEN` · `TELEGRAM_CHAT_IDS` | Bot token + comma-separated recipient chat IDs |
| `API_SECRET` | Retired in the Day-30 re-ship — the shared-key fallback is removed; auth is JWT-only. Rotate it at Day-30 activation to retire the value embedded in already-shipped APKs (≤ #12) |
| `UPSTASH_REDIS_REST_URL` · `UPSTASH_REDIS_REST_TOKEN` | Shared rate-limit bucket + safe-places cache |
| `QSTASH_TOKEN` · `PUBLIC_BASE_URL` | Delayed retries + escalation timers |
| `SUPABASE_URL` · `SUPABASE_SERVICE_ROLE_KEY` | Postgres mirror + audit (server-side only) |
| `HTTPSMS_API_KEY` · `HTTPSMS_FROM` | SMS channel (server-side only) |
| `WHATSAPP_ACCESS_TOKEN` · `WHATSAPP_PHONE_NUMBER_ID` · `WHATSAPP_TEMPLATE_NAME` | WhatsApp channel |
| `FCM_PROJECT_ID` · `FCM_CLIENT_EMAIL` · `FCM_PRIVATE_KEY` | Push channel |
| `BOLNA_API_KEY` · `BOLNA_AGENT_ID` | Voice-call escalation step |
| `CORS_ALLOWED_ORIGINS` · `ENABLE_TEST_ALERT` · `PORT` | CORS allowlist · test-alert gate · local port (default `5000`) |

**Mobile (`mobile-app/.env`)**

| Variable | What it is |
|---|---|
| `EXPO_PUBLIC_SUPABASE_URL` | Your Supabase project URL |
| `EXPO_PUBLIC_SUPABASE_ANON_KEY` | Supabase anon (public) key |
| `EXPO_PUBLIC_BACKEND_URL` | Backend base URL — **https only** in production builds |
| `EXPO_PUBLIC_API_SECRET` | Retired — removed from the build; no longer used by any code path. Do not set it. |

Generate a strong secret with:
```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

---

## 🔒 Security

SafeLife handles the most sensitive data a phone has — where you are, and who protects you.
The backend is hardened accordingly:

- **JWT authentication** on every mutating endpoint (`requireUser` middleware —
  the token is verified against Supabase Auth server-side; the old shared
  `x-api-key` scheme was removed in run-3)
- **Rate limiting** per IP on all routes — SOS 30/15 min per IP plus a 50/day
  per-user cap, tracking 60/min, test 10/hour, safe-places + route 30/min
  each; 429s are JSON with `Retry-After`
- **Helmet** security headers on every response; **32 KB** body cap; strict **CSP** (`default-src 'none'`) on JSON API responses only — the two contacts-side view pages keep their own per-response CSP
- **Strict input validation** — coordinates are type- and range-checked; all strings
  sanitised (control characters stripped); route pairs over 25 km are rejected before
  any upstream call; no user-controlled hosts anywhere (no SSRF surface)
- **CORS locked down** to the app's own origins — unset allowlist means no CORS headers
  (fail closed)
- **Row-Level Security** on Supabase — users can only ever read/write their own profile,
  contacts and avatar (26 migrations in `supabase/migrations/`)
- **Location retention** — precise SOS/journey coordinates are stored while the alert or
  journey is live; the ~1.1 km cell applies only to the anonymised feature log, not to
  alerts/journeys. Closed alerts are rounded to that cell after 90 days and finished
  journeys deleted after 30 days (`Backend/services/retention.js`; the daily purge
  runs as a QStash schedule hitting `POST /callbacks/purge-retention` (created
  2026-11-30, daily 03:00 UTC)
- **Secret hygiene** — tokens and keys live only in environment variables; `.env` files
  are git-ignored, and `.env.example` templates ship with placeholders
- **Honest failures** — an unconfigured channel answers `502 channel-not-configured`,
  never a fake success

### Security fixes — 2026-11-30 audit round

A full-project security hunt (141 checks) found 52 new findings plus 18
partly-open items from the earlier authorization audit; all code-fixable items
were fixed in this round (details in
`~/workspace/goals/safelife-ai-app-deployment-premium-overhaul/hidden_files/security-fixes-report-2026-11-30.md`).
What changed, by control:

- **Signup proof is enforced server-side** — a pre-user-creation Auth hook
  (`supabase/functions/pre-user-creation`) rejects direct sign-ups under the
  derived phone-email domain, so the OTP proof, the 13+ age gate, Turnstile
  and the 8-character password rule can no longer be bypassed by calling
  Supabase Auth directly. Enabled in the Supabase dashboard and live-verified
  2026-11-30 — a direct sign-up under the derived phone-email domain now
  returns 400.
- **Password sign-in sends the Turnstile token** — Supabase CAPTCHA protection
  is on, so `signInWithPassword` passes `options.captchaToken` (login screen
  and the post-signup sign-in); without it Supabase rejects the request with
  `captcha_failed` before the password is checked. A captcha failure now
  shows "Please complete the human verification above, then try again."
- **SOS can only reach stored contacts** — `/alert`, `/battery-alert` and
  journey escalation accept only numbers from the user's server-stored
  emergency contacts; anything else is dropped, the SOS still fires. SOS
  retries carry one `clientAlertId` per attempt-set and the server dedups on
  it, so a lost response no longer creates a duplicate alert.
- **Places quota is bounded** — `/safe-places/predict` caches per ~100 m grid
  cell (5 min) and stops at a daily budget (default 100 requests/day, env
  `PLACES_DAILY_BUDGET`) with a 429 past it; the limiter fails closed when
  its backend is down.
- **Evidence and location have retention rules** — the `evidence` bucket is
  codified in a migration (private, owner-bound paths, size/MIME limits);
  closed alerts are rounded to the ~1.1 km cell after 90 days and finished
  journeys deleted after 30 days (`Backend/services/retention.js`).
- **Age gate at the database layer** — a trigger rejects any
  `profiles.date_of_birth` under 13; the DOB backfill from client-controlled
  metadata was removed.
- **Callbacks and vaults are bounded** — QStash callbacks verify the Upstash
  signature when keys are configured, job bodies carry IDs only, and the
  evidence vault caps chunks per call with a cached, truncated result.
- **Map page treats input as untrusted** — `?places=` data is schema-validated
  and labelled "unverified source", `postMessage` requires the same origin,
  the iframe is sandboxed, and the page only talks to the backend proxy (no
  direct Overpass/OSRM calls).
- **OTP/guardian codes use scrypt** (was salted SHA-256), the audit trail
  attributes actions to the signed-in user, and the hardcoded Telegram token
  was removed from the code (env only).

Owner steps done 2026-11-30 (B1–B7): Auth hook enabled, 4 migrations applied,
QStash signing keys set + purge schedule created, Turnstile keys set, Brevo key +
verified sender set, `CORS_ALLOWED_ORIGINS` set, backend redeployed. Still open:
GCP billing/budget (no billing account linked), httpSMS gateway phone + recharge,
and OTP signup end-to-end (blocked on httpSMS) — see the fixes report for the
exact steps.

---

## 📍 Current Status — What's Live and What Isn't

Checked live on **2026-11-06** (production `/health` + Vercel probes + `npm test` on `main`).
This section is deliberately honest — a safety app must not oversell itself.

**✅ Live right now**

- Backend serving on Vercel (`/health` → `status: OK`), web app returning 200
- Telegram delivery configured (1 recipient) — SOS confirmed working by the user, 2026-10-23
- `GET /route` live — probed 200 with real OSRM geometry (1,629 m / 1,303 s / 69 points)
- Backend test suite **587/587 passing** (this change, on `main` after push)
- Google sign-in, offline outbox, live tracking, battery alerts — shipped in code, tested

**⚠️ Shipped in code, NOT live yet**

- **Escalation ladder / ACK / Bolna voice** — needs QStash vars, Bolna agent + key, and the
  D10 migration. `/health` reports `qstash: false`, `voice: false`.
- **SMS / WhatsApp / push** — adapters shipped and test-covered; keys, business
  verification and Firebase setup are still pending. `/health` reports all three `false`.
- **Supabase Postgres mirror** — all migrations applied and verified 2026-11-19 (columns +
  RLS on 6 tables; `feature_events` applied 2026-11-21; 4 more applied 2026-11-30
  (DOB/phone-unique, code-hash scrypt, evidence bucket, avatar policy)). Vercel `SUPABASE_URL` /
  `SUPABASE_SERVICE_ROLE_KEY` presence still to be confirmed by the owner.
- **Upstash shared cache tier** — dormant until the Upstash vars land in Vercel; the
  in-memory cache tier is active.
- **API-key enforcement** — currently fail-open in production (`apiKeyEnforced: false`);
  activates on Day 30 with the coordinated app release.
- **Safe places, live** — `GET /safe-places` currently returns the honest
  `502 {"error": "Safe places lookup failed"}` from Vercel: all four Overpass mirrors
  are failing from Vercel (still failing on the 2026-11-22 probe, not a code regression — neither the query
  nor the mirrors changed). The app falls back to querying Overpass directly from the
  phone. The cache header (`X-SafePlaces-Cache`) and `distanceKm`/`openNow` annotations
  will be re-probed once the mirrors answer.
- **Low-battery alerts** — decision, send and queue logic are test-covered; no real-phone
  discharge test yet (that proof arrives unannounced, on a real discharge).
- **APK** — no interim APKs. One final release APK on **Day 30 (2026-11-22)**, phone-tested.

**🔧 Authentication fixes — pushed + deployed 30 Nov 2026 (this change)**

- Session survives reload on web (`sessionStorage`-backed auth storage); the same
  fix keeps the PKCE verifier alive for web Google sign-in. Trade-off: tokens are
  readable by any script on the origin — `sessionStorage` (dies on tab close) is
  the middle ground, `localStorage` would be worse.
- Forgot-password reworked for phone accounts: the server mints a recovery link
  for the derived auth email (`<digits>@phone.safelife.app`) via the Admin API
  with `redirect_to` to the app's reset screen, and emails it to the contact
  address via Brevo (`Backend/services/mailer.js`). Keys set on Vercel 2026-11-30
  (B5: `BREVO_API_KEY` + `BREVO_SENDER_EMAIL`); delivery goes live with this
  deploy. Before that the mint succeeded but nothing was delivered (loud warning
  in the logs, generic response).
- Server-side age gate (13+): `profiles.date_of_birth` column + immutability
  trigger + `requireUser` check; unique constraint on `profiles.phone`.
  Migration `20261130080000_profiles_dob_phone_unique.sql` — check for duplicate
  phones before applying.
- Signup is proof-gated again (C1, option A): details → 6-digit SMS code
  (OtpCubes) → server-verified proof → `signup/complete` creates the
  account under the derived auth email computed server-side from the
  verified phone; the caller's email is the contact email only
  (`user_metadata.contact_email` + profiles row). Login stays direct
  mobile+password. **End-to-end OTP signup is blocked on the SMS
  gateway — the httpSMS account has no gateway phone registered (verified
  2026-11-30; the API key itself is active), so no code can be delivered until
  the owner re-registers his Android phone in the httpSMS app and recharges it;
  the server answers 503 `channel-not-configured` honestly instead of faking delivery.**
- Login precheck now requires a Turnstile token before spending the victim's
  attempt budget; reset sends capped at 10/day per phone; account-deletion
  freshness comes from `lastSignInAt` only (the refresh-defeated `tokenIat`
  fallback is gone).
- Onboarding is a real 3-slide carousel now; login↔register has an error
  boundary instead of a blank white screen; auth cards are capped at 480 px.
- **Still open (owner steps):** legacy-account live check after this deploy;
  **httpSMS gateway phone + recharge — without it no signup code can be delivered.**
  Done 30 Nov (B1–B7): `CORS_ALLOWED_ORIGINS` + redeploy, Supabase Auth settings,
  `EXPO_PUBLIC_TURNSTILE_SITE_KEY`, Brevo/mail key + verified sender email.

**🔧 Frontend bug fixes — pushed + deployed 30 Nov 2026 (this change)**

- **B1** — SOS button asks first: confirmation dialog (`showAppDialog`) naming
  the emergency contacts that will be alerted, honest text when none are
  saved. Voice/shake triggers bypass the dialog and fire directly.
- **B2** — Queued SOS pill gains "Cancel SOS": drops `pendingSOS` so the
  auto-send on reconnect has nothing to send, with a success banner.
- **B4** — New `app/(tabs)/map.web.tsx`: the 3D map loads in a plain iframe
  on web (`?lat=&lng=&places=`); native `map.tsx` (WebView) untouched.
- **B6** — Quick actions work: Call checks `tel:112` first and says so on
  failure; Share uses the browser share sheet, else clipboard + banner
  (desktop browsers have no share sheet — `Share.share` used to reject
  silently); Map opens the in-app Map tab.
- **B7** — "Change photo" on web no longer awaits a permission prompt first
  (that broke Chrome's user-gesture chain and the picker never opened);
  the picker launches directly, native keeps the permission flow.
- **B9** — Battery shows "—" when the level is unknown instead of a fake
  red 0%; the SMS fallback text says "unknown" too.
- **B10** — The background GPS refine now hands its fresh fix to the screen
  instead of only caching it (cold start with no cached fix sat on
  'Loading…' until the watch's first fix).
- **B11** — Home scroll content clears the floating tab bar. Round 1
  (`paddingBottom: 120` for the 104 px it covers) only protected
  scroll-end; round 2 (2 Dec) insets every tab scene by the bar's full
  footprint instead (see Navigation round 2 below), and the 120 px is
  now 20 px of breathing room. Onboarding footer was
  already reachable via the E5 ScrollView at short viewports.
- **B12** — Profile is stale-while-revalidate: the last cached row renders
  instantly, the network refreshes behind it (was 4 sequential calls,
  10–15 s on revisit); a cached row from another account is dropped.
- **B5** — No change: GuardianCard → `/guardian` was already wired and the
  E1 error boundary covers the blank render that made the tap look dead.
- **Still open:** SOS recording works in code only — video/audio 5 s chunks mount
  on a live alert and queue for upload, but no real-device proof exists yet.
  (B8 backend/CORS is done — `CORS_ALLOWED_ORIGINS` set + backend redeployed 30 Nov.)

**🔮 Nearest-safe-place prediction — pushed + deployed 30 Nov 2026 (this change)**

- **Model:** new `Backend/services/placesPrediction.js` queries Google
  Places API (New) Nearby Search (police 20 km, hospital / fire station /
  pharmacy 10 km, one call per type in parallel) and ranks by distance
  (haversine), open-now then rating as tiebreaks; returns the ranked list
  + single nearest place with distance + walking ETA. Key comes from the
  `GOOGLE_PLACES_API_KEY` env var (server-side only, never in the app);
  unset key answers `places-not-configured`, API errors answer
  `places-unavailable` — never fake data.
- **Route:** `GET /safe-places/predict?lat=&lng=` in `Backend/routes/safePlaces.js`
  (same coordinate validation + rate limiter as `/safe-places`); the
  Overpass route is untouched as the fallback.
- **Map wiring:** `mobile-app/public/safe-map.html` tries `/safe-places/predict`
  first, then the Overpass chain; the status line says which source served
  the pins ("via Google Places" / "via OpenStreetMap"), and cached / `?places=`
  data shows no source claim. Empty/unconfigured prediction falls through,
  it never blanks the map. The page's logic lives in external
  `mobile-app/public/safe-map.js` (no inline script — the app CSP
  `script-src 'self'` blocks inline scripts, which used to leave the map
  stuck on its loading spinner). The CARTO vector tiles come from
  `tiles.basemaps.cartocdn.com`, so that host is in the CSP `connect-src` /
  `img-src` in all three rules — without it the basemap stays black. Inside the
  app's sandboxed MAP-tab iframe the page uses Esri raster tiles instead:
  Chrome blocks MapLibre's Blob-URL tile worker from an opaque origin, so
  vector tiles never parse there (the style JSON still loads — that is why
  attribution showed while the basemap stayed black). CARTO's raster tiles
  return an "API KEY REQUIRED" error tile with no key, so the embedded view
  uses Esri World Dark Gray Base (`server.arcgisonline.com`, keyless, in the
  CSP `img-src` / `connect-src` in all three rules). **Deploy lag (30 Nov):**
  Vercel's GitHub App webhook can lag badly — one push took ~15 min to
  start deploying, another 25+ min and counting — and the
  "manual-redeploy" Deploy Hook (Settings → Git) did NOT create a
  deployment when triggered twice, so don't rely on it. After a push,
  confirm the deployment exists in the Vercel dashboard and the live
  bundle carries a unique string from the change before retesting.
  The tab layout insets every scene by the bar's 104 px footprint, so
  the map iframe already ends at the bar's top edge and the web tab
  container carries no bottom padding. On web
  the parent (`app/(tabs)/map.web.tsx`) fetches `/safe-places/predict`
  itself when its cache is empty and rides the places in `?places=`, because
  the sandboxed iframe's opaque origin cannot pass the backend CORS
  allowlist. **Google-Maps-like feel (his order 30 Nov):** the page is
  smooth (static deck layers are cached — only the pulsing halo rebuilds,
  on a 100 ms tick, not 60×/s), the first view glides to fit the user +
  the 5 nearest options on screen, places stay ranked nearest-first with
  the route drawn to the nearest one, and the bottom card answers
  "kidhar bhaagna hai" with a compass arrow + direction ("↗ Run
  North-East — 191 m"). **Speed round (1 Dec):** the map tab no longer
  waits on a fresh GPS fix — it paints immediately from the cached
  last-known fix (`getFastFix`, age stamped as `fixAgeMs` and shown in
  the status line when over a minute old) and refines when the real fix
  lands; the self-hosted MapLibre worker (`setWorkerUrl`, f637311) was
  reverted the same day — MapLibre creates its tile workers
  synchronously inside `new Map()`, and an https worker URL throws
  SecurityError from the sandboxed iframe's opaque origin, killing
  init before the map existed (10 s watchdog, total failure). The
  embedded view is back on Esri raster directly, the top-level view
  keeps the vector style with Esri raster as a 12 s fallback; hashed chunks (`/_expo/static/`,
  `/assets/`) are `Cache-Control: immutable`; the map route and
  `RouteMap` load lazily; home/profile render from cache while the
  network refreshes behind; `/route` responses are cached per 100 m
  grid for 5 min like `/predict`. **Retest fixes (1 Dec):** home no longer waits on the
  permission prompt — the GPS watch starts first (permission raced against
  10 s, watch starts anyway) so taps respond 1–2 s after login; the
  standalone map's stock GeolocateControl is gone (it fitBounds to the
  fix's accuracy circle and fought the app's own flyTo — the 12 s white
  blank + Delhi→Mathura drift) — a plain locate button now only fetches
  coords, fixes coarser than 5 km are rejected with an honest status
  line, and the camera never yanks after the user pans; a failed map
  construction fails loudly with the real error + Try again instead of
  the silent 10 s watchdog; the map tabs drop a stale-location places
  cache (nearest pin >20 km from the centre proves it belongs elsewhere)
  and always refresh `/safe-places/predict` behind the first paint, and
  parent-fetched predict pins now carry their provenance
  (`placesSource=google-places`, allowlisted) so embedded and standalone
  agree on source and count. **Navigation round (1 Dec):** the dead tab
  bar was expo-router 58.0.31's placeholder routes — unvisited tabs have
  no live route, so a tap looks the tab up, finds nothing, and silently
  does nothing; `lazy: false` in the tab `screenOptions` preloads every
  tab on mount. The home "Route to safety" card no longer shows a dead
  Mapbox box (no token was ever configured, and the native SDK does not
  run on web) — it shows the route text (distance · duration, safety
  score) plus Open in Google Maps. Home scroll content already carried
  the map tab's `paddingBottom: 120` plus a 110 px spacer, so no padding
  change was needed there; the reported bottom-nav overlap is to be
  re-checked in the browser retest. **Navigation round 2 (2 Dec):** the
  retest (00:15–00:21 IST) showed the round-1 padding only protects
  scroll-end — at every other scroll position content slides under the
  translucent bar ("Arrive in" chips, "Start journey", "Police nearby"
  all half-covered; at scroll-end a large empty gap sat above the nav).
  The bar now occupies real layout space: the tab layout insets every
  scene by the bar's full footprint (`sceneStyle: { paddingBottom: 104 }`
  — bottom 26 + height 78), so each screen's scroll viewport ends at
  the bar's top edge and content can never sit under it at any scroll
  position. The per-screen 120 px padding + 110 px spacers (home,
  profile, map web, contacts save bar) were removed as redundant.
  Map place-name labels now use TextLayer `collisionEnabled` so dense-
  centre names no longer print over each other. **Navigation round 3
  (2 Dec):** the round-1 `lazy: false` did not fix the dead tabs, and
  diagnosis split the failure in two. (1) PROVEN — the Guardian card
  was navigate-then-bounce: the press fired and `router.push('/guardian')`
  succeeded, but the root layout's auth effect bounced any signed-in
  user back to `/(tabs)` because `/guardian` is a top-level route and
  only `reset-password` was exempt. `guardian` is now exempt alongside
  it. (2) UNPROVEN — MAP/PROFILE tab dispatch still drops the press
  after it reaches the button; best suspect is `lazy: false` in
  `screenOptions` not reaching the placeholder descriptors' options,
  so it is now set per-screen on MAP and PROFILE as well. React
  Compiler was ruled out (it runs on working auth screens too, and
  the tab button in node_modules is never compiled yet is dead), and
  no invisible overlay was found. Local only, not yet live-verified
  in the browser retest. **Navigation round 4 (2 Dec):** the retest
  showed the first tap after load is still swallowed (MAP ×2, PROFILE
  ×1, "Map" quick action ×1, back arrow ×1), then all work — root cause
  is the queued first navigation intent landing while the router is
  still working through deferred navigation (lazy layout chunks /
  session redirect); while `result.deferred` is set, new operations
  queue instead of applying. MAP/PROFILE now navigate synchronously
  from a `tabPress` listener (`dispatchSync`, the same sync path the
  top-tabs navigator already uses), and the "Map" quick action and
  guardian back arrow use `dispatchSync` too. Chip selection lagged
  one tap behind because every GPS fix re-sorted the chips and a
  tapped place dropping out of the top 5 silently re-selected rank #1
  (`?? options[0]`); the tapped place is now pinned first, the ranking
  is memoized on ~100 m rounded coords, and chip keys are
  collision-proof (`id@lat,lng` — OSM ids collide across node/way).
  Map label collisions were the deck.gl TextLayer, not the basemap:
  round 3's `collisionEnabled: true` is inert without the extension,
  so the TextLayer now carries `extensions: [new
  deck.CollisionFilterExtension()]` (vendored deck.gl 9.1.0). Direct
  /profile 404'd because the profile screen lives at /(tabs)/explore
  and the static export emits one HTML file per route; a new
  app/profile.tsx redirects to /explore, so the deep link and in-app
  pushes both work. **Navigation round 5 (2 Dec):** the round-4 retest
  showed NO home-screen tap working at all after a fresh sign-in —
  worse than the pre-fix first-tap drop. Diagnosis split it three ways.
  (1) PROVEN — the round-4 tabPress listeners called dispatchSync on
  the screen's own navigation, but lazy:false preloads every tab on
  mount and preloaded routes keep isPreloaded:true, whose per-screen
  dispatchSync silently drops the action in production (no error, no
  log); with preventDefault already called, every tab tap was dead.
  The listeners now dispatch on the parent navigator, whose
  dispatchSync is ungated (and resolves to the deepest focused
  navigator, i.e. the tabs router); if no parent dispatch exists,
  preventDefault is skipped so the default tab press runs. The "Map"
  quick action and guardian back arrow were verified correct as
  written (focused routes are never preloaded), so their deadness in
  the retest is attributed to the retest's lost-connection automation
  failure, not the app — the clean retest will discriminate. (2)
  PROVEN — /profile redirected to / instead of showing the profile
  screen: profile.tsx mounts and replace()s to /explore, but the root
  auth effect runs after it in the same commit and bounces any
  non-exempt top-level route to /(tabs); 'profile' is now exempt
  alongside 'reset-password' and 'guardian'. (3) GPS re-render churn
  was ruled out as a tap killer: the home screen does re-render on
  every fix (web ignores the watch intervals), but the tab bar lives
  in a separate component home never re-renders, and Enter/Space with
  a visible focus ring proves the node was alive — the total deadness
  matches the lost-connection automation failure, so no GPS change was
  made; the retest protocol is to re-query elements before each tap
  and let GPS settle first. **Navigation round 6 (2 Dec):** the clean
  retest (zero connection_lost) split the result: /profile, chips,
  quick action, back arrow and labels all PASS, but MAP/PROFILE tabs
  are still dead from every screen while GUARDIAN (default path) works
  first tap. Diagnosis, proven in vendored expo-router 58.0.31: the
  round-5 parent dispatch was UNTARGETED, and findActionHandler walks
  UP only from the origin (the Stack), which owns no 'map'/'explore'
  route, so the action died unhandled in production with no log — and
  preventDefault had already killed the working default path. The
  TopTabs precedent actually dispatches on the owning navigator, not
  the parent. The fix targets both actions at the Tabs navigator
  (`target: navigation.getState().key`): each tabPress now dispatches
  a synchronous PRELOAD (creates the route if it is still a
  placeholder cold — NAVIGATE-to-missing-route is a silent no-op)
  then a NAVIGATE, both via the parent's dispatchSync as transport,
  and preventDefault runs only after both land, so a throw falls back
  to the default tab press. Removing the listeners alone was rejected:
  the default path was the original cold-start failure (the queued
  PRELOAD can be parked/discarded behind the sign-in replace), so the
  sync PRELOAD in the press itself closes the cold window. Two items
  noted for the smooth-map work, not fixed here: returning home
  pre-selects DISPANSERY + "25 min" with no input, and one zoom level
  deeper the basemap tiles fail ("Map data not yet available") with
  very low-contrast labels. **Smooth map + home actions (4 Dec):** the
  two items noted in round 6 are fixed here. (1) Deep-zoom tiles: Esri
  Canvas/World_Dark_Gray_Base serves real tiles only to z16 — z17+ returns
  the service's identical 2,521-byte "Map data not yet available"
  placeholder (verified by hash, 4 Dec), so the embedded view is now
  vector-first: a self-hosted `public/vector-style.json` (CARTO
  dark-matter snapshot, fetched 4 Dec) with all 27 text-label layers
  repainted bright (roads #f4f6fb, halo #0b0b18) for contrast, used by
  both the embedded and top-level views, with the Esri raster as fallback
  (watchdog 8 s embedded / 12 s top-level) and `maxzoom: 16` on the raster
  source so deep zoom upscales instead of requesting the watermark. The
  old "vector never parses in the sandbox" note (30 Nov) was never
  isolated and predates the self-hosted vendor + current CSP
  (`worker-src 'self' blob:`), so the fallback — not a second raster
  path — is the safety net. (Superseded by round 8 below: the 4 Dec
  retest showed vector never paints in the sandbox — ~8 s black, then
  the raster fallback every time — so both views are raster-first now
  and `vector-style.json` is deleted.) (2) First paint: `/vendor/*` now serves
  `Cache-Control: max-age=86400` (1 day, not immutable — filenames carry
  no hash, so version bumps propagate within a day), and the map iframe /
  WebView loads `/safe-map` directly instead of `/safe-map.html`, skipping
  the cleanUrls 308 (measured ~1.2 s TTFB from the VM). The 30–45 s first
  paint from 30 Nov no longer reproduces (tiles ~1 s, vendor JS ~2 s from
  the VM). (3) Home actions: the four sections' card bodies had no press
  handler — only small inner buttons did — so tapping a section did nothing;
  RouteMap, PoliceStationCard and SafeHubCard are now tappable across the
  whole card (primary action: directions), the empty-police banner opens
  the map tab, and `startJourney` now catches failures visibly instead of
  a silent rejection. AppleButton itself is exonerated (GuardianCard's
  worked in the 4 Dec retest). (4) Map Navigate: the old
  `<a target="_blank">` never fired inside the sandboxed iframe
  (`sandbox="allow-scripts"` has no `allow-popups`); it is now a button
  that immediately shows the route to the selected safe place in-app and
  frames the whole route on screen (Google-Maps-directions behaviour),
  per the owner's 4 Dec clarification. Free routes only — no billing, no
  Google Maps JS API. **Round 8 (4 Dec):** the 4 Dec retest found the
  home card bodies, outbound buttons, Start journey, MAP tab from home,
  and map Navigate all failing, and diagnosed each. (1) Home cards: the
  press handlers existed, but `TouchableOpacity` renders a plain `<div>`
  on web — no clickable element in the DOM — and every outbound action
  went through `Linking.openURL` → `window.open`, which Chrome silently
  blocks without user activation. RouteMap, PoliceStationCard and
  SafeHubCard are now real `<a target="_blank" rel="noopener">` anchors
  on web (RNW renders an anchor when `href` is set), with `onPress`
  undefined on web so no second `window.open` fires; native keeps the
  `Linking` handler. The police Call button `preventDefault`s so its tap
  does not also follow the outer anchor. (2) JourneyCard: the whole idle
  card body now starts the journey, same flow as the Start button — a
  body tap creates a backend journey + escalation timers exactly like
  Start, so a confirm step, if wanted, is a follow-up. (3) Start journey:
  `createJourney` now returns the server's `error` string and the banner
  shows it (e.g. "refused the trip (Unauthorized)"), so the cause reads
  directly off the screen; the client sends the Supabase session token
  (`Authorization: Bearer`, `utils/apiAuth.ts`) — verified in code — so a
  401 means the backend cannot verify tokens, most likely unset
  `SUPABASE_URL`/`SUPABASE_ANON_KEY` on the backend Vercel project
  (owner step: dashboard → safelife-backend → Settings → Environment
  Variables → Production; the Vercel MCP is team-blocked with 403, so
  this could not be confirmed from the VM). (4) Tabs: the cold-start
  race — a first tap while the tab route is still a placeholder makes
  both sync dispatches silent no-ops while `preventDefault` kills the
  default press — gets one guarded 150 ms retry per listener, only when
  the route is absent from the live routes; the success path is
  untouched. (5) Map: Navigate always re-fetches the route for the
  selected place and reframes on the fresh geometry (the old
  `if (!state.route)` gate never fired), and a column tap pins the
  selection so background refreshes cannot clobber it. The route is now
  road-following in the embedded view: the sandboxed iframe's
  `Origin: null` gets no CORS allowlist from the backend, so the parent
  fetches `/route` with the app origin and postMessages the geometry
  back (straight-line fallback only if the parent fetch fails). Both
  views are raster-first — vector never painted in the sandbox, and the
  vector watchdog, fallback and 3D-buildings layer are deleted with
  `vector-style.json` itself; Esri's own labels are accepted, and
  `maxzoom: 16` still caps deep zoom. "Find my location" logs the
  geolocation error code, and the parent forwards its refined fix to the
  iframe (the sandbox cannot hold a geolocation grant). The cache-pin
  guard tightened from 20 km to ~5 km so foreign/stale cache pins no
  longer paint first and flip the nearest place on the predict reload.
- **Tests:** 11 new tests in `Backend/tests/placesPrediction.test.js`
  (mocked fetch only — no live Google call): ranking, tiebreaks, request
  shape, missing-key / API-error / invalid-coords reasons, route 200/400.
- **Still open:** the key (`GOOGLE_PLACES_API_KEY`) was set on the backend 30 Nov
  (Production) but no live Places call has been made yet — do not claim the model
  works end-to-end until a live test runs after this deploy.
- **Round 9 (4 Dec):** the retest on the round-8 build found NO in-app tap
  control responding at all on signed-in screens (14 taps, 7 controls dead;
  login buttons still worked, real anchors still worked). Diagnosis found no
  code mechanism in the `3a483c5..ca45d3e` window that explains it — every
  candidate (covering overlay, anchor over-expansion, tab listeners, mount
  exception, GPS remount, React Compiler, `vercel.json`) was disproved with
  file:line evidence; most likely a deploy/session artifact (the retest began
  under a minute after the new HTML published). No press code was touched on
  a hypothesis — the retest must re-run on a fresh profile with
  `elementFromPoint` / `el.click()` checks to discriminate. Map fixes in this
  round: 3D columns render with `depthTest: false` (elevated geometry was
  failing the depth test against the tile ground plane, so columns vanished
  once tiles painted); Navigate's route channel hardened (30 s timeout + one
  retry + request ids + `route-error` replies, and a refined GPS fix now
  re-seeds pins and re-routes instead of moving the dot alone — the map had
  been showing Delhi pins while home showed Mathura, because a direct-URL
  `/map` load wipes the memory-only fix cache); first paint no longer reloads
  the iframe — predict pins are postMessaged into the live page, and the
  vendor scripts are preloaded (full paint ~2–3 s warm estimated; 1–2 s full
  paint is not credibly reachable on this stack). Place data is now one
  source: `/safe-places/predict` (Google) for every home surface, Overpass
  only as fallback (it is down: backend proxy 502, direct 406); the cache is
  stamped `{lat, lng, ts}` with a 5-minute / 5-km freshness rule; distances
  are labelled (straight-line vs by road); unnamed OSM police nodes no longer
  become directions targets. Temporary `TEMP-DIAG round 9` console warnings
  log route-request ids and timings — remove them once the retest proves the
  route mechanism.
- **Round 10 (4 Dec):** the 11:53 retest on the round-9 build proved the
  press death is real (fresh deploy, ~25 in-app taps, zero fired) and
  found three map defects. The press diagnosis itself is a separate
  track: a visible tap probe in the tab layout (coordinator-owned) plus
  the narrow `3a483c5..87ebca0` regression window for the press path.
  Map fixes in this round: (1) the Delhi-vs-Mathura seed race — with no
  cached fix the setup waited up to 30 s for a real fix instead of
  painting the Delhi default, and with still no fix it paints the bare
  page URL so the iframe's own geolocation runs (Delhi survives only as
  a last-resort camera centre, never a seed); the bare `{lat, lng}`
  re-seed post is deleted, re-seeds send one atomic `{lat, lng, places,
  source, gen}` payload, and a monotonic places generation counter
  (parent + iframe) drops any payload older than the latest applied,
  invalidating in-flight place/route loads for the old centre; the
  "Safe places unavailable" status now fires only when no pins are on
  screen, with the fetch error's reason. (2) Distance freeze — the
  fetch-time `distanceKm`/`walkMinutes` ride through every map mapping
  into the page, which displays and ranks on the stored value instead of
  recomputing haversine from the live dot; cached places reused at a new
  fix are re-annotated from the settled fix (haversine, 0.01 km); the
  live-distance fallbacks in the hub card and police rows are deleted
  ('—' when unannotated); the 5 km cache guard is unchanged, so no extra
  predict quota is spent. (3) No straight-line fallback — a missing road
  route is `state.route = null` plus "Route unavailable — couldn't load
  the road route" with the Navigate button relabelled "Retry route"
  (it re-runs `loadRoute`); the parent pre-checks the 25 km cap before
  fetching and answers `route-error` with reason `too-far`, and the
  iframe retries only timeout/5xx, never a deterministic 400; route
  requests are gated on the places generation, and `fitToRoute` runs
  only on confirmed road geometry after `map.stop()` cancels any
  in-flight places fit. All `TEMP-DIAG round 9` console warnings are
  removed.
- **Round 11 (5 Dec):** the 00:08 retest on the round-10 build answered
  the press-death question — it is a ~2.5–3 min dead window right after
  sign-in (probe `seen:0` through eight pointer inputs, then taps start
  registering with no change made), not a permanent state; the seed race
  is fixed (no Delhi places anywhere) and first-tap tests after the
  window all pass. No in-app mechanism for the window was found (the
  probe is a window capture-phase listener, which fires regardless of
  covering elements — every overlay, gate and event-path candidate was
  disproved), so the probe was rebuilt at the root: it now covers every
  screen, counts pointerdown + click + touchstart separately, ticks a
  1 s heartbeat, counts mounts, and persists counts in sessionStorage —
  the retest reads it off the screen to name the mechanism (frozen
  heartbeat = blocked thread; climbing mounts = remount loop;
  clicks-only = synthetic taps; seen rising without nav = handler
  fault; all frozen + ticking heartbeat + focus = browser-level
  delivery). Map fixes in this round: (1) the route reply was silently
  discarded — the `'route'` branch nulled `pendingRoute` before
  `finish()`, which bails when `pendingRoute !== req`, so no route ever
  drew and no "Route unavailable" ever showed; `finish()` now owns
  clearing. (2) Columns were framed out, not missing — every re-seed
  payload ran `map.flyTo({center, zoom: 15})`, undoing the one-time
  `fitBounds`; the camera now reframes only on a real move (>500 m) or
  an explicit locate tap. Labels were doubly invisible: `getSize: 13`
  defaulted to `sizeUnits: 'meters'` (~3 px) and the
  `CollisionFilterExtension` hid every label — labels are now
  `sizeUnits: 'pixels'` with the extension removed. (3) "Find my
  location" failed because geolocation is denied inside the sandboxed
  iframe (opaque origin); embedded locate taps now ask the parent,
  which answers with a full places payload or an honest `locate-error`.
  Route-card freeze: the card shows by-road figures from a fresh
  `GET /route` per load, and the backend races two OSRM hosts that
  disagree (3.8 km / 214 s vs 6.5 km / 5199 s for the same trip) — the
  card is now frozen per destination in AsyncStorage (<30 min, <500 m),
  the pick is pinned by the same entry, and walk time is floored at
  80 m/min (a 4.0 km walk can never show 4 min). Start journey
  (Unauthorized) is a backend 401, not an app bug: the token is sent
  fresh on every call and the backend fails closed when
  `SUPABASE_URL` / `SUPABASE_ANON_KEY` are unset or belong to another
  project — the owner must confirm both on safelife-backend in Vercel
  (Production) and redeploy.

---

## 🗺️ Roadmap

- **Days 15–29** — Safety scoring v1, journey live-tracking, guardian network, evidence
  vault, wake-word listener, ML v1 — done
- **Day 30 (2026-11-22)** — Final verification done; release APK + phone test +
  `API_SECRET` activation pending owner dispatch
- After release — SMS key, WhatsApp verification, Firebase push, Bolna voice, Supabase
  unpause + migrations, in that order of owner action

---

## 📦 Building the Android APK

APKs are built **in the cloud on GitHub Actions** (no local Android SDK needed):

1. Push to the `apk-build` branch — **or** open the repo's **Actions** tab →
   **Build SafeLife APK** → **Run workflow**
2. The workflow installs dependencies, runs a Gradle release build, and publishes the APK
   to a **GitHub Release**
3. Download the `.apk` from the release and install it

An **EAS Build** fallback is also configured (`mobile-app/eas.json`, `preview` profile →
APK, package `com.rishabh.safelifeai`).

---

## 🤝 Contributing

Issues and PRs are welcome. If you're changing the alert flow, please test against
`POST /test-alert` first, run `npm test` in `Backend/` (587 tests — keep them green),
and never commit real secrets — use the `.env.example` templates.

---

## 📄 License

ISC — see `package.json`.

<div align="center">

### 👨‍💻 Built by Rishabh Sharma

[![GitHub](https://img.shields.io/badge/GitHub-r1shabhsharma05-181717?style=for-the-badge&logo=github&logoColor=white)](https://github.com/r1shabhsharma05)
[![LinkedIn](https://img.shields.io/badge/LinkedIn-Rishabh%20Sharma-0A66C2?style=for-the-badge&logo=linkedin&logoColor=white)](https://www.linkedin.com/in/rishabh-sharma-342575438/)

*Because in an emergency, every second — and every step — counts.*

</div>
