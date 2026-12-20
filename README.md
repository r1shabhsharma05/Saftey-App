# SafeLife — personal safety, one tap away

Built by Rishabh Sharma. One tap on SOS sends the user's live location
to their guardians on Telegram, and the app immediately shows the
nearest safe place to run to, with a road route to get there.
Guardians can also watch a journey live and get alerted if the
traveller goes overdue, deviates, or stops.

**What works now**

- Backend live: <https://safelife-backend-rish0000-dots-projects.vercel.app>
  (Node.js + Express on Vercel — auth, SOS alerts, safe places, routes,
  journeys, guardians).
- Telegram SOS alerts are live. SMS is not available yet (below).
- Location retention purge runs daily (QStash schedule, since
  30 Nov 2026): closed/failed alerts are rounded to a ~1.1 km cell
  after 90 days and finished journeys are deleted after 30 days.
  Live alerts/journeys are never rounded or deleted, and Telegram
  messages already sent cannot be recalled.
- Flutter app (`flutter-app/`, rebuilt Dec 2026 replacing the Expo /
  React Native app, preserved on branch `archive/expo-app`), shipped
  as CI-built GitHub Release
  [`apk-1`](https://github.com/r1shabhsharma05/Saftey-App/releases/tag/apk-1)
  (19.2 MB). <https://safelife-ai.vercel.app> is the last Expo web build,
  not the Flutter app.

**Try it**

1. Download `apk-1` from the release above and install it on Android, or
2. Run from source: `cd flutter-app && flutter pub get && flutter run`
   with keys passed via `--dart-define` (see "Run the app" below —
   keys are never committed).

**Not proven yet — honest status**

- Phone install + Create Account captcha test are still pending
  (owner's step): the APK is CI-built, not yet verified on a real device.
- SMS is blocked: no SMS gateway phone is linked, so SMS delivery does
  not work yet. Telegram is the live alert path.
- SOS end-to-end from the Flutter build, GPS/permissions on a phone,
  and one live forgot-password round-trip are unverified (detail
  under "What is verified vs not verified" below).
- SOS recording is not implemented: the Flutter build's recording
  service is a stub and records no audio.

**What Rishabh built, and the evidence**

The Flutter rebuild, the Express backend, phone + password auth mapped
to a synthetic Supabase identity with a server-side sign-up hook, the
SOS → Telegram flow, nearest-safe-place prediction (Google Places,
quota-capped, with an OpenStreetMap/Overpass fallback) + OSRM
routing on free CARTO/OSM map tiles, and journey/guardian
alerts. Evidence in this repo: `flutter analyze` 0 errors / 0 warnings,
`flutter test` 63/63, backend `npm test` 593/593 — commands and dates
under "What is verified vs not verified" below.

## How it works

| Piece | What it does |
| --- | --- |
| `flutter-app/` | Flutter app (Android / iOS / web): SOS, map, journeys, guardians, profile |
| `Backend/` | Node.js + Express API on Vercel: auth, SOS alerts, safe places, routes, journeys, guardians |
| `supabase/` | Supabase Auth + Postgres: profiles, alerts, journeys, guardians; migrations are history, never rewritten |
| `landing/` | Vite landing site |

The SOS flow, in one line: tap SOS → `POST /alert` with GPS →
Telegram to guardians (SMS is blocked — no gateway phone is linked,
so no SMS is sent) → the map opens on the nearest safe place with a
route. "Safe places" are nearby public places (police, hospitals,
crowded hubs) from Google Places / OpenStreetMap data: they can be
closed, moved, or stale, and SafeLife does not guarantee any place
is safe — the user chooses where to go. The app records no audio:
SOS recording is a stub in the Flutter build. Auth is phone + password, mapped to a synthetic
`<digits>@phone.safelife.app` Supabase identity; sign-up completes via
the backend (`POST /auth/signup/complete`) — direct sign-up is rejected
by a server-side hook. The map uses free CARTO Dark Matter raster tiles
with an OSM fallback; place prediction calls the Google Places API
(quota-capped) with an Overpass fallback. Routes come from
`GET /route` (OSRM); the route card is frozen per destination
(< 30 min old, origin moved < 500 m) because the backend races two
OSRM hosts that disagree on the same trip.

## Run the app

Prerequisites: Flutter 3.50.2, Dart 3.14.2.

```sh
cd flutter-app
flutter pub get
flutter run \
  --dart-define=SUPABASE_ANON_KEY=… \
  --dart-define=TURNSTILE_SITE_KEY=…
```

Keys are injected at build/run time and must never be committed —
they come from the owner's secure flow. Without `SUPABASE_ANON_KEY`
the app fails fast on startup with a clear message.
`BACKEND_URL` defaults to the live backend and only needs overriding
for local backend work (`--dart-define=BACKEND_URL=http://<ip>:5000`).

Checks (no keys or network needed for the tests):

```sh
cd flutter-app
flutter analyze   # 0 errors, 0 warnings
flutter test      # 63 tests
```

## Run the backend

```sh
cd Backend
npm install
npm start         # node server.js
npm test          # node --test, tests/*.test.js
```

Local dev needs `Backend/.env` (Telegram bot token, API secret —
never committed). The live backend runs on Vercel; environment
variables live in the Vercel dashboard, not in this repo.

## Get the APK

The APK comes from CI: push to `main` and
`.github/workflows/flutter-build.yml` (at the repo root) runs
analyze → test → release APK (split per ABI) and publishes it as
GitHub Release `apk-1`. Local `flutter build apk` is broken on the
dev VM (Gradle daemon blocked by the sandbox) — use CI.

## Repo layout

```
├── flutter-app/    # Flutter app — lib/, test/, android/, ios/, web/, windows/, linux/, macos/
├── Backend/        # Express API — server.js, routes/, services/, tests/
├── supabase/       # Auth config + migrations
├── landing/        # Vite landing site
├── docs/           # Ops docs, incl. docs/PRIVACY_LABELS.md (store data-safety answers)
├── DEPLOYMENT_CHECKLIST.md
├── PRODUCTION_UPGRADE_GUIDE.md
└── package.json    # Root scripts only (backend + flutter-app); no server code lives here
```

## What is verified vs not verified

Verified on the dev VM (Flutter 3.50.2, Dec 2026):

- `flutter analyze` — 0 errors, 0 warnings (16 info-level
  `deprecated_member_use` notes on the stock SDK's `material.dart`
  imports — a separate migration decision, not fixed here).
- `flutter test` — 63/63 pass, no keys or network.
- Backend tests — 593/593 pass (verified locally 8 Dec 2026,
  `npm test` in `Backend/`).

Not verified — needs a real device + the owner's steps:

- SOS end-to-end (Telegram delivery) from the Flutter build,
  GPS/permissions on a phone, and the CI-built APK installing and
  running. SMS delivery is blocked (no gateway phone linked) and
  SOS recording is not implemented (stub — no audio is recorded),
  so neither is claimed.
- One live forgot-password round-trip (owner-side: `APP_RESET_URL`
  Vercel-dashboard check).

## Contributing

One persistent clone per contributor; verify before every push
(analyze + tests + live probe). Never commit a key, secret, or `.env`
file — secret-scan before every push. See `flutter-app/README.md`
for the app's own detail.
