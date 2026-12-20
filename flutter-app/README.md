# SafeLife — Flutter App

SafeLife is a personal-safety app: one tap on SOS alerts the user's
guardians with a live location, and the map shows the nearest safe
place to run to, with a route, in seconds.

This is a full Flutter rebuild of the SafeLife Expo app, with full
feature parity against the same live backend (Supabase +
`safelife-backend` on Vercel). Local build only — no deploy happens
from this repo except the APK built by CI (see below).

## What problem it solves

Someone in trouble should not have to type, search, or navigate
menus. SafeLife reduces "I need help" to a single SOS press:
guardians get the location by Telegram (SMS is blocked — no
gateway phone is linked, so no SMS is sent), and the app
immediately shows the nearest police station, hospital, or crowded
safe place — and how to walk there. Guardians can also watch a
journey live and get an alert if the traveller goes overdue,
deviates, or stops.

## How it works

```
Flutter app (this repo)
  ├─ Auth: phone + password → synthetic <digits>@phone.safelife.app
  │   Supabase Auth identity; sign-up completes via the backend
  │   POST /auth/signup/complete (direct signUp is rejected by a
  │   server-side pre-user-creation hook)
  ├─ SOS: POST /alert → Telegram to guardians, with location
  │   (SMS blocked, recording is a stub — no audio); then the map
  │   opens on the nearest safe place
  ├─ Map: flutter_map + free CARTO Dark Matter raster tiles
  │   (OSIRIS HUD look, OSM fallback) — no paid Google Maps JS
  │   API. Safe places from GET /safe-places (Overpass) and
  │   GET /safe-places/predict (Google Places model)
  ├─ Routes: GET /route (OSRM). The route card is frozen per
  │   destination (<30 min old, origin moved <500 m) because the
  │   backend races two OSRM hosts that disagree on the same trip;
  │   walk time is floored at 80 m/min so a 3.8 km walk can never
  │   show as "4 min"
  └─ Journeys: POST /journeys starts a watched trip; the backend
      watches for overdue / deviation / stopped and alerts guardians
```

### Project layout

| Path | What lives there |
| --- | --- |
| `lib/main.dart` | App shell: auth gate, onboarding gate, 4 tabs |
| `lib/screens/` | One file per screen: onboarding, login, register, forgot-password, home, map, guardians, profile |
| `lib/services/` | Supabase auth, API client, SOS, places, journeys, location, recording (stub — records nothing), guardians, route-card cache |
| `lib/models/` | `SafePlace`, `Journey` |
| `lib/utils/format.dart` | Pure geo math + formatting (haversine, decimation, durations) |
| `lib/widgets/` | SOS dialog, journey card, Turnstile widget |
| `test/` | Unit + widget tests (`flutter test`) |
| `../.github/workflows/flutter-build.yml` | CI: analyze → test → release APK → GitHub Release |

## Setup

Prerequisites: Flutter 3.50.2 (see `~/workspace/flutter-sdk` on the
dev VM, or install from flutter.dev).

```sh
flutter pub get
```

Run against the live backend (the default — no flag needed for the
URL). The Supabase anon key and the Turnstile site key are injected
at build/run time and must never be committed:

```sh
flutter run \
  --dart-define=SUPABASE_ANON_KEY=… \
  --dart-define=TURNSTILE_SITE_KEY=…
```

Keys come from the owner's secure flow. Without
`SUPABASE_ANON_KEY` the app fails fast on startup with a clear
message instead of signing in against a stale key. `BACKEND_URL`
defaults to the live backend
(`https://safelife-backend-rish0000-dots-projects.vercel.app`) and
only needs overriding for local backend work.

### Checks

```sh
flutter analyze        # 0 errors, 0 warnings (see note below)
flutter test           # 63 tests, no keys or network needed
```

### APK

The APK comes from CI: push to `main` and
`.github/workflows/flutter-build.yml` (at the repo root) builds a release APK
(split per ABI) and publishes it as GitHub Release `apk-1`
(arm64 artifact kept 14 days).

**Local `flutter build apk` is broken on this VM** — the Gradle
daemon is blocked by the sandbox — so do not burn time on it here;
use CI.

### Note on `flutter analyze` info-level notes

`flutter analyze` reports 16 info-level `deprecated_member_use`
notes saying `package:flutter/material.dart` is deprecated in favour
of `package:material_ui/material_ui.dart`. That deprecation is real
upstream Flutter (3.47+ split Material into the standalone
`material_ui` package; the SDK checkout is stock, verified via
`git status`/`git log`) — not a tampered SDK. Migrating every import
to `material_ui` is a separate, deliberate change, not done here.
These are info-level only: 0 errors, 0 warnings.

## Screenshots

TODO — capture during the real-device test session (simulated
demo, never a real emergency): Home (SOS), Map, Guardians,
Profile, plus a short screen recording of the verified test flow.
Until then there are no device screenshots and none are faked.

## What is verified vs not verified

Verified in this repo (Flutter 3.50.2, Dart 3.14.2, on this VM):

- `flutter analyze` — 0 errors, 0 warnings (16 info-level
  `deprecated_member_use` notes on the stock SDK's `material.dart`
  imports — a separate migration decision, not fixed here).
- `flutter test` — 63/63 pass, no keys or network.
- `flutter build web` — succeeds (`build/web`, 7 Dec 2026). Web is
  not a delivery target; device features (GPS, secure storage)
  are unproven on web. Recording is a stub on every platform.
- Unit-covered behaviour: haversine distances, coordinate
  decimation, duration/distance formatting, `SafePlace` category
  mapping from both backends, the 80 m/min walk-time floor
  (3.8 km at 214 s floors to 47.5 min), phone → auth-email
  derivation, and the config-error screen.
- Backend contract parity is by port from the Expo app
  (`safelife-clone`); the API shapes are not re-proven here.

Parity fixes, 7 Dec 2026 (all six blockers from the parity check):

- Forgot-password now uses `POST /auth/forgot-password {phone}`
  with Turnstile, and never claims a link was sent unless the
  backend says so; `safelifeai://reset-password` deep links open
  the reset screen (PKCE code exchanged in-visit only).
- Guardians can accept/decline SOS alerts, share a live pin on
  accept, and send the three preset messages.
- Battery alerts: low (≤15%) + final burst (≤5% during an active
  alert) via `POST /battery-alert`, queued with retry when offline;
  level shows the real reading, "—" when unknown.
- Google sign-in via Supabase OAuth (`safelifeai://auth-callback`),
  with the DOB gate for Google-created accounts.
- Delete-account in Profile (Danger zone), password or fresh-Google
  re-auth, backend `DELETE /auth/account`, retry once on
  `REAUTH_REQUIRED`.
- SOS→map: the map tab now consumes `AppNav.pendingSosDestination`
  on open (selects the place, shows its card, draws the road route).

Not verified — needs a real device + the owner's steps:

- SOS end-to-end (Telegram delivery) — not device-proven from
  this Flutter build.
- SMS delivery is blocked: no SMS gateway phone is linked, so the
  backend sends no SMS (guardian/signup SMS codes cannot arrive
  either). Telegram is the only live alert channel. The in-app
  "Send via SMS" fallback opens the phone's own SMS app — that is
  the user's device sending, not SafeLife.
- SOS recording is not implemented: `StubRecordingService`
  records no audio and nothing is uploaded.
- "Safe places" are nearby public places from Google Places /
  OpenStreetMap data (the map HUD shows the source, and CACHED
  when the backend served a cached result). They can be closed,
  moved, or stale; the app does not guarantee any place is safe
  and the user chooses where to go.
- GPS, permissions, and background location on a phone.
- The CI-built APK installing and running (no device on this VM).
