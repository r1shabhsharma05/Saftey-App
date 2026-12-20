# SafeLife data inventory → store privacy labels (H17)

Source of truth for what the app collects. Every line below is
grounded in the code: `flutter-app/`, `Backend/`,
`landing/public/privacy.html`, `supabase/migrations/`.
Re-grounded to the Flutter app Dec 2026 (the Expo app was replaced;
its code is on branch `archive/expo-app`). Two honest gaps vs the
Expo build, both visible in the Flutter code: emergency contacts are
typed in by hand (no address-book picker plugin), and there is no
profile-photo picker and no voice recording — those rows say so below.
If a line changes, update this file in the same change — the store
answers must always match this inventory.

## 1. What the app collects

| Data | Where it comes from | Where it goes | Notes |
|---|---|---|---|
| Name (first + last) | Sign-up / Google sign-in, `profiles.first_name/last_name` | Supabase `profiles` | Shown on SOS alerts as the sender's name |
| Email | Sign-up / Google sign-in, `profiles.email` | Supabase `profiles`; Supabase Auth | Used for login, password reset, login-by-phone email lookup |
| Phone number | Sign-up / login, `profiles.phone` | Supabase `profiles` | E.164-normalised; login + forgot-password lookup key |
| Date of birth | Sign-up / sign-in DOB prompt, `profiles.date_of_birth` (server-owned) | Supabase `profiles` (+ mirrored in Auth `user_metadata`) | H15/H17: collected to enforce the 13+ age gate; not shared with anyone |
| Address | Not collected — nothing writes it; display removed; column dropped by migration `20261116020000_drop_profiles_address.sql` | — (column no longer exists) | **H6 CLOSED:** no address is collected |
| Profile photo | Not collected in the Flutter build — no photo picker; the `avatars` bucket exists server-side but the app never uploads to it | — | If a picker is added later, this row + the privacy page + the store forms must be updated first (§6) |
| Public user ID (`unique_id`, `SL-XXXXXXXX`) | Generated at profile creation | Supabase `profiles` | Display ID only; random since run-2 4.2 (CSPRNG, not `Math.random`) |
| Precise location | SOS alert + started journeys, incl. journey trail | Supabase `sos_alerts` / `journeys`; Telegram to chosen contacts (SMS is blocked — no gateway phone is linked, so no SMS is sent today); Google Places / Overpass / OSRM / CARTO to fetch place, route, and map data | Only during SOS or a journey the user starts. No background tracking. Precise coords ARE stored while live — the ~1.1 km cell applies only to the anonymised `feature_events` log (which has no owner column), not to alerts/journeys. Retention: closed/failed alerts are rounded to the ~1.1 km cell after 90 days, finished journeys deleted after 30 days (`Backend/services/retention.js`, run daily by the QStash schedule `0 3 * * *` → `POST /callbacks/purge-retention`, signature-verified, live since 30 Nov 2026). Live alerts/journeys are never rounded or deleted. Telegram messages already sent cannot be recalled |
| Emergency contacts (names + phones) | User types name + phone by hand, `emergency_contacts` | Supabase `emergency_contacts` | Only the contacts the user enters are saved. No address-book picker in this build (no contacts plugin) — the app never reads the device address book |
| Guardians (names + phones) | User adds, `guardians` | Supabase `guardians` | 6-digit SMS-code verification exists in code but cannot complete today: SMS is blocked (no gateway phone linked), so no code is sent |
| SOS alert details + status + battery level | SOS / battery-alert calls | Supabase `sos_alerts`; Telegram to chosen contacts (SMS blocked, not sent) | Battery level at alert time only |
| Voice audio (≤ 30 s per clip, ≤ 2 MB) + transcripts | Not collected in the Flutter build — recording is a stub that records nothing, and there is no voice-transcribe/synthesize screen | — | The backend `/voice/*` routes still exist, but the app never calls them. If voice features are built, this row + the privacy page + the store forms must be updated first (§6) |
| Evidence chunks (alert media registry) | Not collected in the Flutter build — recording is a stub, so the app registers no chunks | Backend evidence registry + storage exist (`Backend/routes/evidence.js`) but receive nothing from the current app | Known gap: account deletion does not yet wipe the evidence-chunk registry/objects. Harmless while the app sends none; must be closed before any recording feature ships (§6) |
| Turnstile token | Sign-up / login code requests | Cloudflare Turnstile verification (`challenges.cloudflare.com`) | Bot check only; the secret key is server-side |
| Gnani usage counters (caller key `user:<id>` or `ip:<ip>`, day, count) | Server-side, per voice call | Supabase `gnani_daily_usage` | Cost guard (50/day). Caller key only — no audio, no transcript stored here |
| Auth session | Supabase Auth (JWT in `flutter_secure_storage`) | Device secure storage + Supabase Auth | No cookies, no server session store |

## 2. What the app does NOT collect

- **Payments:** no payment flow, no card / billing data. Grep
  `stripe|razorpay|paypal|payment|checkout|billing` over
  `Backend/ flutter-app/ landing/src/` returns 1 hit — the comment
  "billing boundary" in `Backend/services/voice.js:94` (a cost-guard
  note, not a payment feature).
- **Advertising / tracking SDKs:** no analytics, no ad pixels, no
  session recording, no crash reporter. Grep
  `analytics|mixpanel|amplitude|posthog|sentry|logrocket|hotjar|
  fullstory|clarity|gtag|facebook.*pixel|admob|adsense|intercom|
  crashlytics|appcenter` over source returns 0 real hits (18
  `package-lock.json` hits are the substring `tostringtag`
  matching `gtag`). No such dependency in any `package.json`.
- **Device identifiers for advertising:** no advertising ID, no
  device-info plugin. The only device-side identifiers are the
  Supabase user id and the `SL-` display id.
- **Push tokens:** NOT collected yet. There is no notifications
  plugin in the app; `flutter-app/lib/services/battery_service.dart`
  confirms no `pushToken` is stored. FCM is server-side only and
  reports no-push-recipients until the app collects tokens.
- **Cookies:** none. The backend sets no cookies and keeps no
  server session (`cookie|req.session|express-session` grep: 0 hits).
- **Chat history / RAG:** none. `vector|embedding|rag|chat history`
  hits are "abuse vector" / "injection vector" comments only.
- **Contacts beyond the user's pick:** the app never reads the
  address book in this build — contacts are typed in by hand, and
  only what the user enters is saved.

## 3. Gnani Vachana — what is known, what is not (H10)

The Flutter app does not call any voice feature, so no audio is
sent to Gnani from the app today. The notes below describe the
backend service for when voice is built.

Researched 2026-11-16 from public sources; no Vachana-API-specific
retention period is published anywhere found.

- **Training:** Gnani states "No customer voice data is used for
  model training without explicit agreement."
  (gnani.ai FAQ — https://www.gnani.ai/about-us). SafeLife has
  given no such agreement. There is no published self-serve
  opt-out toggle for the Vachana API; the protection is the
  no-training-without-agreement commitment itself.
- **Retention:** no fixed period is published for Vachana API
  audio/transcripts. Gnani's published privacy policy (Gnani
  Innovations Pvt. Ltd. — https://voicebiometrics.ai/privacy-policy/)
  states personal information "shall be retained till such time
  required for the Purpose or required under applicable law,
  whichever is later" and non-personal information "will be
  retained indefinitely". That is the honest answer: the period is
  not a number, it is purpose-or-law, whichever is later.
- **Deletion / withdrawal:** account deletion or a request to stop
  using personal information goes to `hello@gnani.ai`
  (same policy, "Mechanism to withdraw consent" section).
- **Residency / certifications:** Gnani states all training,
  deployment and hosting happen in India, with SOC 2 and ISO 27001
  certification and GDPR / HIPAA / PCI-DSS compliance (gnani.ai FAQ).
- The in-app privacy page (`landing/public/privacy.html`) states
  this plainly instead of inventing a number. If Gnani publishes a
  Vachana-specific retention period later, update the privacy page
  and this file together.

## 4. Play Store — Data safety answers

Fill the Data safety form from §1. The answers below are the ones
that follow from the inventory; Rishabh confirms them in the
Play Console (they are his submission, not Muse's).

| Question | Answer |
|---|---|
| Does the app collect or share user data? | Yes — collects (below); shares with the service providers in §5 only |
| Personal info — Name | Collected (account), not shared except with SOS recipients the user chose |
| Personal info — Email | Collected (account), not shared |
| Personal info — Phone number | Collected (account + login), shared with chosen SOS recipients via Telegram only (SMS is blocked and not sent today) |
| Personal info — Date of birth | Collected (account, age gate), not shared — stored in Supabase `profiles.date_of_birth` (server-owned), mirrored in Auth `user_metadata` |
| Personal info — Address | Not collected (column dropped by migration `20261116020000_drop_profiles_address.sql`; nothing ever wrote it) |
| Personal info — User IDs | Collected (Supabase user id + `SL-` display id), not shared |
| Photos | Not collected in the Flutter build — no photo picker in the app |
| Location — Precise location | Collected (SOS + journeys only), shared with chosen contacts/guardians and map providers to fetch map data |
| Contacts | Collected (user-typed emergency contacts + guardians), shared with those contacts themselves as SOS recipients |
| Audio — Voice / sound recordings | Not collected in the Flutter build — recording is a stub; the app sends no audio anywhere |
| App activity — App interactions | Not collected |
| Financial info | Not collected |
| Health / fitness | Not collected |
| Messages | Not collected (SOS alerts are the user's own emergency messages to chosen contacts — declare as such if the form asks) |
| Device / other IDs | Not collected for advertising; no advertising ID |
| Data encrypted in transit? | Yes — HTTPS everywhere; Supabase, Telegram, Google Places, Overpass, OSRM all over TLS (httpSMS/Gnani are not called by the current app) |
| Data deletable? | Yes — in-app **Profile → Delete account** (fresh-session re-auth required) wipes profile, emergency contacts, guardians, journeys, SOS alerts, phone code rows, usage counters, and the avatar object, then deletes the auth user; a partial wipe reports the failed tables and leaves the account retryable. Copies already sent (Telegram) cannot be recalled — stated in the privacy policy. Known gap: the backend evidence-chunk registry is not wiped yet (§1) |
| Data collected for advertising / tracking? | No — no ads, no analytics, no tracking SDKs (§2) |
| Children | 13 and over only — the age gate is enforced at sign-up and sign-in; under-13 accounts cannot be created or used. There is no parental-consent flow, because under-13s are not admitted at all — stated in the privacy policy |

## 5. App Store — privacy label answers

Apple's labels use the same inventory. Map each §1 row to Apple's
data types:

| Apple data type | Collected? | Linked to user? | Used for tracking? |
|---|---|---|---|
| Contact Info — Name | Yes | Yes | No |
| Contact Info — Email Address | Yes | Yes | No |
| Contact Info — Phone Number | Yes | Yes | No |
| Contact Info — Physical Address | No — not collected | No | No |
| User Content — Photos or Videos | No — no photo picker in the Flutter build | No | No |
| User Content — Audio Data | No — recording is a stub, no audio leaves the device | No | No |
| Location — Precise Location | Yes (SOS + journeys) | Yes | No |
| Contacts | Yes (user-typed) | Yes | No |
| Identifiers — User ID | Yes | Yes | No |
| Identifiers — Device ID | No | — | No |
| Purchases / Financial Info | No | — | No |
| Health & Fitness | No | — | No |
| Browsing / Search History | No | — | No |
| Usage Data / Diagnostics | No | — | No |
| Sensitive Info | No (voiceprints are not enrolled; no voice features in the app) | — | No |

Third-party sharing to declare: Supabase (hosting/auth/DB),
Telegram (SOS delivery), Google Places (safe-place prediction —
receives the query coordinates), Overpass / OSRM / CARTO
(fallback places, routes, map tiles), Google Maps (SOS link),
Cloudflare Turnstile (bot check), Firebase Cloud Messaging
(push — server-side only, no tokens collected yet).
httpSMS is NOT declared as active sharing: SMS is blocked (no
gateway phone linked) and it receives nothing today; declare it
only when SMS actually sends. Mapbox is not used by the current
app or backend and is not declared.
Gnani Vachana is NOT declared: the app sends it no audio today
(§3 — backend-only until a voice feature is built).

## 6. Maintenance rule

Any new data collection (new permission, new SDK, new third-party,
new field) must land in §1 + the privacy page + this file in the
same change, before the store forms are re-submitted. A store
answer that no longer matches the code is a policy violation
waiting to happen.
