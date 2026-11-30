// 🚨 Alert routes — SOS dispatch, live tracking, and the debug test alert.
//
// Guard matrix (explicit, in one place): every mutating route here is
// JWT-gated (requireUser) + rate-limited, with two deliberate exceptions:
// POST /alert/:id/ack also accepts the per-alert view token (contacts
// have no app session — D10), and POST /escalate / /delivery-retry are
// QStash callbacks authenticated by HMAC job tokens (D4/D10), since
// QStash cannot carry a user JWT. The shared x-api-key fallback was
// removed in run-3 fix round 2 (1.1/2.1/3.1).
const express = require("express");
const { requireUser, owns } = require("../middleware/requireUser");
const { sosLimiter, sosUserLimiter, callbackLimiter, trackingLimiter, testLimiter } = require("../middleware/rateLimit");
const {
  isValidLatitude,
  isValidLongitude,
  isFiniteNumber,
  toNumber,
  sanitizeText,
} = require("../lib/validate");
const { buildSosMessage } = require("../services/sos");
const { normalizePhone } = require("../services/sms");
const { buildBatteryMessage, isBatteryLevelInBand } = require("../services/battery");
const { isBlocked, recordStrike, checkDailyCap, DAILY_SOS_CAP, DAILY_BATTERY_CAP } = require("../services/strikes");
const {
  deliverAlert,
  receiptsSummary,
  applyRetryReceipts,
  verifyRetryToken,
  scheduleRetry,
  publicBaseUrl,
  filterStoredContacts,
  MAX_RETRIES,
} = require("../services/delivery");
const { verifyQstashSignature } = require("../services/qstash");
const { sendTelegramMessage } = require("../services/telegram");
const {
  ACK_THRESHOLD,
  ESCALATION_STEPS,
  verifyEscalationToken,
  shouldEscalate,
  failedChannels,
  unackedContacts,
  scheduleEscalation,
} = require("../services/escalation");
const { audit } = require("../services/audit");
const { logFeatureEvent } = require("../services/featureLog");
const { createAlert, transition, setAlertLocation, recordAck, countingAcks, ackKeyFor } = require("../services/alertLifecycle");
const { viewToken, verifyViewToken } = require("../services/alertView");
const alertStore = require("../services/alertStore");
const guardianStore = require("../services/guardianStore");
const { haversineKm } = require("../services/guardianMatch");
const {
  guardianAlertSummary,
  acceptResponse,
  declineResponse,
  recordGuardianAlertLocation,
  addMessage,
  notifyGuardiansForAlert,
} = require("../services/guardianAlert");

const router = express.Router();

// 🛡️ Guardian notify (D21 — plan §6 D21, plan §3 F2). Runs on both
// SOS outcomes (delivered + failed): guardians are an independent
// rescue path, and a failed contact delivery must not silently skip
// them. Must never turn a delivered SOS into a 500: a throwing
// matcher is recorded as a notify-error, not a dispatch failure.
// Idempotent per alert (services/guardianAlert.js) — a retry-
// delivered alert does not re-notify.
const safeNotifyGuardians = async (alert, lat, lng) => {
  try {
    return await notifyGuardiansForAlert({ alert, lat, lng });
  } catch {
    return { notified: 0, failed: 0, reason: "notify-error" };
  }
};

// 🚨 SOS ALERT
// Rate-limited (30/15min per IP — see middleware/rateLimit.js for why
// the ceiling is generous: carrier NAT shares IPs and emergencies get
// repeat presses) + a per-USER limiter after requireUser (M-06: an
// account behind rotating IPs must not fan out without bound) + a
// daily per-user cap (N-02, 10/day — services/strikes.js). Coordinates
// are strictly validated; free-text fields are sanitized before they
// reach Telegram and logs.
router.post("/alert", sosLimiter, requireUser, sosUserLimiter, async (req, res) => {
  const { lat, lng } = req.body;

  // Reject garbage coordinates (non-numeric, out of range). The app blocks
  // SOS before a GPS fix client-side; this is the server-side backstop —
  // a maps link with "Loading..." or 9999 in it helps nobody.
  if (!isValidLatitude(lat) || !isValidLongitude(lng)) {
    return res.status(400).json({ success: false, error: "Invalid location data" });
  }
  const latNum = toNumber(lat);
  const lngNum = toNumber(lng);

  const name = sanitizeText(req.body.name, 100) || "Unknown User";
  const phone = sanitizeText(req.body.phone, 30) || "Not Provided";
  const battery = sanitizeText(req.body.battery, 10) || "Unknown";
  const status = sanitizeText(req.body.status, 50) || "Stationary";
  const nearestStation = sanitizeText(req.body.nearestStation, 200) || "Searching nearest station...";

  // 👥 Optional emergency contacts picked by the user in the app's
  // Contacts tab and sent with the SOS. Capped at 10 and sanitized like
  // every other field; listed in the message so the Telegram receiver
  // can see who else the user chose to alert. D9: a contact may also
  // carry a pushToken (the app will send it once token collection
  // lands); it is sanitized like any field and never logged.
  // Run-2 5.1: every SOS contact phone runs through normalizePhone —
  // an unparseable number is dropped (""), never stored as typed.
  // N-02: `let`, not `const` — filterStoredContacts below replaces
  // this list with the stored-contacts subset.
  let contacts = (Array.isArray(req.body.contacts) ? req.body.contacts : [])
    .slice(0, 10)
    .map((c) => ({
      name: sanitizeText(c?.name, 60),
      phone: normalizePhone(c?.phone),
      pushToken: sanitizeText(c?.pushToken, 1024),
    }))
    .filter((c) => c.name || c.phone || c.pushToken);

  // D25/D28 trigger source: which input fired this SOS — button,
  // voice ("help help"), shake, or duress PIN. Allowlisted, never
  // trusted blindly: an unknown value defaults to button, never 400s
  // an SOS. Recorded on the alert + audit meta (D29 ML feature
  // logging reads it); a bad label must never block a real emergency.
  const TRIGGER_SOURCES = new Set(["button", "voice", "shake", "duress"]);
  const triggerSource = TRIGGER_SOURCES.has(req.body.triggerSource) ? req.body.triggerSource : "button";

  // M-11 idempotency: the app sends one clientAlertId per SOS
  // attempt-set (a UUID string). A retry/replay with the same id
  // returns the original alert instead of creating a second SOS —
  // a shaky network must not double-alert the family. A non-UUID
  // value is ignored silently (never 400 an SOS). Dedup runs
  // BEFORE the daily cap, so a retry never spends the cap.
  const clientAlertId =
    typeof req.body.clientAlertId === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.body.clientAlertId)
      ? req.body.clientAlertId
      : null;
  if (clientAlertId) {
    const existing = await alertStore.findByClientAlertId(req.user.id, clientAlertId);
    if (existing) {
      return res.json({ success: true, duplicate: true, alertId: existing.id, state: existing.state, delivery: existing.delivery || null });
    }
  }

  // N-02: only the user's SERVER-STORED emergency contacts may
  // receive this SOS. A body-supplied number that is not in the
  // emergency_contacts table is dropped silently (never 400 the
  // whole SOS — the SOS must still fire to the stored contacts).
  // PushToken-only contacts have no phone to match, so they drop
  // too. When the DB was actually consulted and contacts were
  // dropped, that is an abuse signal (M-04): one strike.
  const stored = await filterStoredContacts(req.user.id, contacts);
  if (stored.dropped > 0 && stored.verified) {
    recordStrike(`user:${req.user.id}`, "non-stored-contacts");
  }
  contacts = stored.contacts;

  // N-02 daily cap (50 SOS/day/user, services/strikes.js — the WHY
  // is there): a runaway client or a stolen token must not fan out
  // forever. A cap hit is an abuse signal (M-04): one strike, no
  // alert record, 429.
  if (!checkDailyCap(`user:${req.user.id}`, DAILY_SOS_CAP).allowed) {
    recordStrike(`user:${req.user.id}`, "sos-cap");
    audit("alert.blocked_by_cap", { userId: req.user.id, ip: req.ip, meta: { cap: DAILY_SOS_CAP } });
    return res.status(429).json({ success: false, error: "Daily SOS limit reached. Try again tomorrow." });
  }

  // D23 strikes: an IP with 3 abuse strikes in 24 h is blocked from
  // new SOS for 1 h — refused loudly (403 + audit line), never
  // silently dropped. No alert record is created for a blocked
  // attempt: creating one would count a fake alert that never happened.
  if (isBlocked(`ip:${req.ip}`)) {
    audit("alert.blocked_by_strikes", { userId: req.user.id, ip: req.ip });
    return res.status(403).json({
      success: false,
      error: "SOS temporarily blocked — too many abuse strikes. Try again later.",
    });
  }

  // D29 ML v1: anonymised feature row for this SOS (plan F7).
  // Fire-and-forget, never awaited, carries no user/alert id — a
  // logging failure must never delay or fail an emergency.
  logFeatureEvent({
    kind: "sos",
    lat: latNum,
    lng: lngNum,
    input: { localHour: req.body.localHour, tz: req.body.tz },
    extra: { triggerSource, contactsCount: contacts.length },
  });

  // Declared outside try so the catch path can mark the alert failed
  // instead of leaving it stuck in "dispatching" when dispatch throws.
  let alert = null;
  try {
    // D3 lifecycle: every SOS is an alert record now, not just a Telegram
    // send. created → dispatching → delivered/failed, with the audit
    // trail carrying the alert id (no PII in audit lines, as before).
    // D9: the record is created BEFORE the message is built, carrying
    // the trigger position, so the message can embed the contacts-side
    // alert-view link for this exact alert.
    // Run-3 fix round 2 (3.1): owner always from the verified JWT —
    // requireUser guarantees req.user, so ownerId is never null.
    alert = createAlert({ contactsCount: contacts.length, lat: latNum, lng: lngNum, ownerId: req.user.id, clientAlertId });
    // D25/D28: which input fired this SOS (see the allowlist above).
    alert.triggerSource = triggerSource;
    // H3: bind ACKs to the contacts this SOS actually went to — only
    // their identifiers count toward the 2-ack stop. One-way hashes
    // of the sanitized phones/tokens (the same values the message
    // carries); the raw identifiers are never stored on the alert.
    alert.contactKeys = contacts.map((c) => ackKeyFor({ phone: c.phone, pushToken: c.pushToken }));
    audit("alert.created", {
      userId: req.user.id,
      ip: req.ip,
      meta: { alertId: alert.id, contacts: contacts.length, trigger: triggerSource },
    });
    transition(alert, "dispatching", "telegram fan-out started");
    alertStore.save(alert);

    // D9 alert-view link: only when both halves exist — a public base
    // URL to point at, and a signing secret to mint the per-alert
    // token with. Without either, no link is emitted (a link that
    // 401s for every contact would be worse than none: it would look
    // like the system is broken rather than unconfigured).
    const viewBase = publicBaseUrl();
    const token = viewToken(alert.id);
    const viewUrl =
      viewBase && token ? `${viewBase}/alert/${alert.id}/view?token=${token}` : null;

    const message = buildSosMessage({
      name,
      phone,
      battery,
      status,
      nearestStation,
      lat: latNum,
      lng: lngNum,
      contacts,
      viewUrl: viewUrl || "",
    });
    // L5: the exact message + contacts this SOS went out with, so a
    // later /delivery-retry or /escalate callback re-sends the stored
    // original instead of trusting body-supplied text. Saved with the
    // alert below (both the delivered and the failed branches save).
    alert.sosMessage = message;
    alert.sosContacts = contacts;

    // AWAIT delivery before answering. On Vercel serverless the function
    // can freeze as soon as the response is sent, so the old
    // fire-and-forget call often died before Telegram received anything —
    // while the app still showed "Alert Sent". D4: fan-out runs through
    // the delivery engine (all channels in parallel, per-channel
    // receipts); success means at least one channel actually accepted
    // the message. On TOTAL failure a QStash retry is scheduled (D4
    // policy: partial delivery is delivered — retrying its failed
    // channels is D10's escalation ladder, not this route's job).
    const receipts = await deliverAlert({ message, contacts });
    const { sent, failed } = receiptsSummary(receipts);
    alert.delivery = receipts;
    alert.sent = sent;
    alert.failed = failed;
    // M-15: the log line carries the alert id + delivery counts
    // only — never the victim's name or exact GPS (both are in the
    // message itself, which is never logged).
    console.log(`📨 SOS alert ${alert.id}: delivery sent=${sent} failed=${failed}`);
    if (sent === 0) {
      transition(alert, "failed", "all channels failed");
      // D21: guardians are notified even when every contact channel
      // failed — they may be the only rescue path left.
      const guardianNotify = await safeNotifyGuardians(alert, latNum, lngNum);
      alert.retry = await scheduleRetry({ alertId: alert.id, attempt: 1, message, contacts });
      alertStore.save(alert);
      audit("alert.failed", {
        userId: req.user.id,
        ip: req.ip,
        meta: { alertId: alert.id, sent, failed, contacts: contacts.length, retryQueued: alert.retry.queued, guardiansNotified: guardianNotify.notified },
      });
      return res
        .status(502)
        .json({ success: false, error: "Alert could not be delivered. Please try again.", alertId: alert.id, state: alert.state, delivery: receipts, retry: alert.retry, viewUrl, guardians: guardianNotify });
    }
    transition(alert, "delivered", "channel accepted");
    // D10: the escalation ladder is scheduled now, for this alert, and
    // each QStash callback re-checks the ACK stop condition before
    // sending anything. A failed schedule is recorded on the alert
    // (queued:false + reason) — never silently dropped, and never a
    // reason to fail an SOS that already delivered.
    alert.escalation = {
      scheduled: (await scheduleEscalation({ alertId: alert.id, message, contacts })).steps,
      runs: [],
    };
    // D21: nearby guardians are notified now that the SOS is out.
    const guardianNotify = await safeNotifyGuardians(alert, latNum, lngNum);
    alertStore.save(alert);
    // Audit: counts + contact count only — no PII (names, phones,
    // coordinates, message text) ever lands in an audit line.
    audit("alert.delivered", {
      userId: req.user.id,
      ip: req.ip,
      meta: { alertId: alert.id, sent, failed, contacts: contacts.length, guardiansNotified: guardianNotify.notified },
    });
    res.json({ success: true, message: "Alert delivered successfully", alertId: alert.id, state: alert.state, delivery: receipts, viewUrl, escalation: alert.escalation, guardians: guardianNotify });
  } catch (err) {
    console.log("❌ ERROR:", err.message);
    // A thrown dispatch must not leave the alert in "dispatching": mark
    // it failed (legal from dispatching only — hence the guard) so the
    // record and the audit trail agree the SOS did not go out.
    if (alert && alert.state === "dispatching") {
      try {
        transition(alert, "failed", "dispatch threw");
        alertStore.save(alert);
        audit("alert.failed", {
          userId: req.user.id,
          ip: req.ip,
          meta: { alertId: alert.id },
        });
      } catch {
        // The failure response below matters more than the bookkeeping.
      }
    }
    // Generic message — err.message can leak internals (Telegram API
    // errors, stack fragments). Details stay in the server logs.
    res.status(500).json({ success: false, error: "Failed to send alert" });
  }
});

// 🔋 BATTERY ALERT (D11 — plan §6 D11, plan §2 S1).
//
// A dying phone warns contacts BEFORE it dies: `low` at 15%
// (last location, explicitly not an SOS) and `final` at 5% while
// an alert is active (final location burst). Same guards as SOS
// (JWT + SOS rate-limit bucket: each hit fans out to contacts),
// same fan-out and receipt honesty — but deliberately NOT an SOS:
// no alert record is created, no D10 escalation is scheduled, and
// no D4 retry is queued. A battery warning must never trigger
// voice calls, and a failed one is the app's to re-try, not the
// server's (the server owns nothing for it). The kind must match
// the reported level's band (services/battery.js), so a buggy or
// spoofed client cannot cry "phone may die" at 90%.
// A `final` burst naming a live (delivered/acked) alert also moves
// that alert's stored position and embeds its view link, so the
// contacts-side page shows the final pin. A final naming an unknown,
// closed or failed alert is 400 (M5) — it is not a standalone send;
// a `low` warning names no alert at all.
router.post("/battery-alert", sosLimiter, requireUser, sosUserLimiter, async (req, res) => {
  const { lat, lng } = req.body;
  if (!isValidLatitude(lat) || !isValidLongitude(lng)) {
    return res.status(400).json({ success: false, error: "Invalid location data" });
  }
  const latNum = toNumber(lat);
  const lngNum = toNumber(lng);

  const kind = req.body.kind;
  if (kind !== "low" && kind !== "final") {
    return res.status(400).json({ success: false, error: "Invalid battery alert kind" });
  }
  if (!isFiniteNumber(req.body.battery)) {
    return res.status(400).json({ success: false, error: "Invalid battery level" });
  }
  const batteryNum = toNumber(req.body.battery);
  if (batteryNum < 0 || batteryNum > 100 || !isBatteryLevelInBand(kind, batteryNum)) {
    return res.status(400).json({ success: false, error: "Battery level does not match alert kind" });
  }

  const name = sanitizeText(req.body.name, 100) || "Unknown User";
  const phone = sanitizeText(req.body.phone, 30) || "Not Provided";
  // Run-2 5.1: every battery-alert contact phone runs through
  // normalizePhone — an unparseable number is dropped, never stored.
  // N-02: `let` — filterStoredContacts below replaces this list
  // with the stored-contacts subset (same rule as SOS).
  let contacts = (Array.isArray(req.body.contacts) ? req.body.contacts : [])
    .slice(0, 10)
    .map((c) => ({
      name: sanitizeText(c?.name, 60),
      phone: normalizePhone(c?.phone),
      pushToken: sanitizeText(c?.pushToken, 1024),
    }))
    .filter((c) => c.name || c.phone || c.pushToken);
  const alertId = sanitizeText(req.body.alertId, 64);

  // M-04: /battery-alert never checked isBlocked — a strike-blocked
  // actor could fan out battery warnings without limit. Same
  // refusal as SOS (403, no record). And the daily per-user
  // battery cap (10/day, services/strikes.js) + its strike on hit.
  if (isBlocked(`ip:${req.ip}`) || isBlocked(`user:${req.user.id}`)) {
    audit("battery.blocked_by_strikes", { userId: req.user.id, ip: req.ip });
    return res.status(403).json({
      success: false,
      error: "Battery alerts temporarily blocked — too many abuse strikes. Try again later.",
    });
  }
  if (!checkDailyCap(`user:${req.user.id}`, DAILY_BATTERY_CAP).allowed) {
    recordStrike(`user:${req.user.id}`, "battery-cap");
    audit("battery.blocked_by_cap", { userId: req.user.id, ip: req.ip, meta: { cap: DAILY_BATTERY_CAP } });
    return res.status(429).json({ success: false, error: "Daily battery-alert limit reached. Try again tomorrow." });
  }
  // N-02 (same rule as SOS): only stored emergency contacts.
  const stored = await filterStoredContacts(req.user.id, contacts);
  if (stored.dropped > 0 && stored.verified) {
    recordStrike(`user:${req.user.id}`, "non-stored-contacts");
  }
  contacts = stored.contacts;

  // M5: kind must match the alert context. A "final" burst is the last
  // gasp of an alert that already went out, so it needs a live
  // (delivered/acked) alertId — a spoofed final must not move a dead
  // alert's pin or embed its view link. A "low" warning is standalone
  // and must not name an alert at all.
  let liveAlert = null;
  if (kind === "final") {
    if (!alertId) {
      return res.status(400).json({ success: false, error: "A final battery alert needs a live alertId" });
    }
    liveAlert = await alertStore.get(alertId);
    // Run-2 3.1: a foreign alert is treated exactly like an unknown
    // one — a final burst must not move another user's alert pin.
    if (!liveAlert || !owns(req, liveAlert.ownerId) || (liveAlert.state !== "delivered" && liveAlert.state !== "acked")) {
      return res.status(400).json({ success: false, error: "final battery alert needs a live (delivered/acked) alert" });
    }
  } else if (alertId) {
    return res.status(400).json({ success: false, error: "A low battery alert must not name an alert" });
  }

  try {
    let viewUrl = null;
    if (liveAlert) {
      try {
        setAlertLocation(liveAlert, latNum, lngNum);
        alertStore.save(liveAlert);
        const viewBase = publicBaseUrl();
        const token = viewToken(liveAlert.id);
        if (viewBase && token) {
          viewUrl = `${viewBase}/alert/${liveAlert.id}/view?token=${token}`;
        }
      } catch {
        // The fan-out below still runs.
      }
    }

    const message = buildBatteryMessage({
      kind,
      name,
      phone,
      battery: batteryNum,
      lat: latNum,
      lng: lngNum,
      contacts,
      viewUrl: viewUrl || "",
    });
    const receipts = await deliverAlert({ message, contacts });
    const { sent, failed } = receiptsSummary(receipts);
    audit("battery.alert", {
      userId: req.user.id,
      ip: req.ip,
      meta: { kind, alertId: alertId || null, sent, failed, contacts: contacts.length },
    });
    if (sent === 0) {
      return res
        .status(502)
        .json({ success: false, error: "Battery alert could not be delivered.", delivery: receipts, viewUrl });
    }
    res.json({ success: true, message: "Battery alert delivered", kind, alertId: alertId || null, delivery: receipts, viewUrl });
  } catch (err) {
    console.log("❌ ERROR:", err.message);
    res.status(500).json({ success: false, error: "Failed to send battery alert" });
  }
});

// 🔍 ALERT STATUS (D3 read path for the lifecycle)
// API-key gated + tracking limiter (a read, not an SOS — it must not eat
// the SOS budget). Returns the alert's current state and delivery
// counters, or 404. This is what D5's in-app delivery-status UI polls,
// and what the D6 phase test asserts against. Serverless caveat: an id
// created on another instance is only visible here once Supabase is
// configured (the shared store); unconfigured, only same-instance
// memory answers — a miss then is "not found here", reported as 404.
router.get("/alert/:id", trackingLimiter, requireUser, async (req, res) => {
  const alert = await alertStore.get(req.params.id);
  if (!alert) {
    return res.status(404).json({ success: false, error: "Alert not found" });
  }
  // Run-2 3.1: a JWT user reads only their own alert.
  if (!owns(req, alert.ownerId)) {
    return res.status(403).json({ success: false, error: "Forbidden" });
  }
  res.json({ success: true, alert: alertStore.toPublic(alert) });
});

// ✅ CONTACT ACKNOWLEDGEMENT (D10 — plan §6 D10 "ACK tracking").
//
// A contact saying "I got this" is what stops the escalation ladder
// (2 distinct acks — plan §6 F1). Auth is EITHER the per-alert view
// token (a contact with only the SOS link, no app, no session) OR
// the victim's JWT (the victim's app / a future guardian client). The
// contact's identifier (phone, or pushToken) is optional: with it,
// the ack dedupes per contact and the voice step can skip them; the
// stored record keeps only the one-way hash (services/
// alertLifecycle.js), never the raw number. An identifier that is
// not one of the contacts this SOS went to is rejected (400) —
// anyone with the link could otherwise fabricate confirmations and
// stop the escalation while nobody came. An ack with no identifier
// is recorded once (anonymous slot) but never counts toward the
// stop. A closed alert is 410 (its emergency is over — an ack then
// would restart nothing, and the view page is 410 too); any other
// non-live state is 409.
const ackAuth = (req, res, next) => {
  const token = typeof req.query.token === "string" ? req.query.token : "";
  if (verifyViewToken(req.params.id, token)) return next();
  return requireUser(req, res, next);
};

router.post("/alert/:id/ack", trackingLimiter, ackAuth, async (req, res) => {
  const alert = await alertStore.get(req.params.id);
  if (!alert) {
    return res.status(404).json({ success: false, error: "Alert not found" });
  }
  if (alert.state === "closed") {
    audit("alert.ack_denied", { ip: req.ip, meta: { alertId: alert.id } });
    return res.status(410).json({ success: false, error: "This alert is closed" });
  }
  if (alert.state !== "delivered" && alert.state !== "acked") {
    return res.status(409).json({ success: false, error: "Alert is not awaiting confirmation" });
  }
  // L-01: the JWT path (no view token) used to accept ANY valid
  // JWT — any signed-in user could fabricate acks and stop the
  // escalation while nobody came. The view-token path is unchanged
  // (the token IS the authorization). On the JWT path the caller
  // must be the alert's owner, or the ack's identifier must be one
  // of the contacts this SOS went to (their ack key is in
  // alert.contactKeys). Legacy alerts with no contactKeys bound
  // admit the owner only.
  const token = typeof req.query.token === "string" ? req.query.token : "";
  const viaViewToken = verifyViewToken(alert.id, token);
  const body = req.body || {};
  if (!viaViewToken) {
    const identKey = ackKeyFor({
      phone: sanitizeText(body.contact || body.phone, 20),
      pushToken: sanitizeText(body.pushToken, 1024),
    });
    const isContactAck =
      identKey && Array.isArray(alert.contactKeys) && alert.contactKeys.includes(identKey);
    if (!owns(req, alert.ownerId) && !isContactAck) {
      audit("alert.ack_denied", { userId: req.user.id, ip: req.ip, meta: { alertId: alert.id } });
      return res.status(403).json({ success: false, error: "Forbidden" });
    }
  }
  const { isNew, counts, rejected } = recordAck(alert, {
    phone: sanitizeText(body.contact || body.phone, 20),
    pushToken: sanitizeText(body.pushToken, 1024),
  });
  if (rejected) {
    return res.status(400).json({ success: false, error: "Unknown contact — only the contacts this SOS went to can acknowledge it" });
  }
  if (isNew && counts && alert.state === "delivered") {
    transition(alert, "acked", "contact acknowledged");
  }
  alertStore.save(alert);
  const ackCount = countingAcks(alert).length;
  audit("alert.ack", { ip: req.ip, meta: { alertId: alert.id, ackCount, isNew } });
  // The no-JavaScript view page posts this form: answer with a
  // redirect back to the page (token preserved) instead of JSON the
  // contact's browser would dump as raw text. The redirect is only
  // offered when the token that authorized this ack is a valid view
  // token — an API-key ack without one has no page to return to.
  // (token/viaViewToken were computed above for the L-01 check.)
  if (req.is("application/x-www-form-urlencoded") && viaViewToken) {
    return res.redirect(303, `/alert/${alert.id}/view?token=${encodeURIComponent(token)}`);
  }
  res.json({ success: true, alertId: alert.id, state: alert.state, ackCount, acked: isNew && counts });
});

// POST /alert/:id/close — end an alert from the responder side (JWT owner
// only). Only a delivered/acked alert can close; anything earlier is 409.
// Closing is what makes the 24 h view-token expiry real before its time:
// the view, location and ack routes all answer 410 for closed alerts, and
// the escalation callbacks ignore closed alerts. There is no re-open.
router.post("/alert/:id/close", trackingLimiter, requireUser, async (req, res) => {
  const alert = await alertStore.get(req.params.id);
  if (!alert) return res.status(404).json({ success: false, error: "Alert not found" });
  // Run-2 3.1: only the alert's owner closes it.
  if (!owns(req, alert.ownerId)) {
    return res.status(403).json({ success: false, error: "Forbidden" });
  }
  if (alert.state !== "delivered" && alert.state !== "acked") {
    return res
      .status(409)
      .json({ success: false, error: `Alert is ${alert.state}; only delivered/acked alerts can close` });
  }
  // D23: the close reason is the fake-alert signal. Only a
  // "false-alarm" close strikes the closer's IP; "resolved" and
  // "duplicate" are not abuse. Invalid reason → 400. The reason rides
  // the in-memory record + the audit line only (no Postgres column —
  // same as history[], which the mirror deliberately does not carry).
  const reason = typeof req.body.reason === "string" ? req.body.reason : "resolved";
  if (!["resolved", "false-alarm", "duplicate"].includes(reason)) {
    return res.status(400).json({ success: false, error: "Invalid close reason" });
  }
  transition(alert, "closed");
  alert.closeReason = reason;
  alertStore.save(alert);
  const strikes = reason === "false-alarm" ? recordStrike(`ip:${req.ip}`, "false-alarm") : 0;
  audit("alert.closed", { userId: req.user.id, ip: req.ip, meta: { alertId: alert.id, reason, strikes } });
  return res.json({ success: true, alertId: alert.id, state: "closed" });
});

// 🛡️ GUARDIAN RESPONSES (D21 — plan §6 D21, plan §3 F2).
//
// Shared loader + liveness guard for the alert-scoped guardian
// routes. Liveness: closed → 410 (the emergency is over);
// created/dispatching → 409 (the notify has not run yet);
// delivered/acked/failed → proceed — a failed alert's contacts
// never got the SOS, so its guardians may be the only rescue path.
// A guardian who was never notified for this alert is a 404, same
// as an unknown guardian: the response record is the authorization
// to act on this alert.
const loadAlertGuardian = async (req, res) => {
  const alert = await alertStore.get(req.params.id);
  if (!alert) {
    res.status(404).json({ success: false, error: "Alert not found" });
    return null;
  }
  const guardian = await guardianStore.get(req.params.guardianId);
  if (!guardian) {
    res.status(404).json({ success: false, error: "Guardian not found" });
    return null;
  }
  if (alert.state === "closed") {
    res.status(410).json({ success: false, error: "This alert is closed" });
    return null;
  }
  if (alert.state !== "delivered" && alert.state !== "acked" && alert.state !== "failed") {
    res.status(409).json({ success: false, error: `Alert is ${alert.state}; guardians cannot respond yet` });
    return null;
  }
  const response =
    alert.guardians && alert.guardians.responses && alert.guardians.responses[guardian.id];
  if (!response) {
    res.status(404).json({ success: false, error: "This guardian was not notified for this alert" });
    return null;
  }
  // M-09: ONLY the notified guardian themselves may respond.
  // The old owner branch let the alert's owner act AS any guardian
  // (accept/decline/post location in their name) — the victim is
  // not the responder, and a guardian's response must be theirs.
  // A legacy alert (ownerId null) is unchanged: only the notified
  // guardian may respond to it. There is no shared-key compat path.
  if (req.user.id !== guardian.userId) {
    res.status(403).json({ success: false, error: "Forbidden" });
    return null;
  }
  return { alert, guardian, response };
};

// ✅ GUARDIAN ACCEPT — "I'm coming". Repeat accept is an idempotent
// 200 (a client retry must not error); accept after decline, or
// past the 15-min response window, is a 409.
router.post("/alert/:id/guardian/:guardianId/accept", trackingLimiter, requireUser, async (req, res) => {
  const loaded = await loadAlertGuardian(req, res);
  if (!loaded) return;
  const { alert, guardian } = loaded;
  let already;
  try {
    ({ already } = acceptResponse(alert.guardians, guardian.id));
  } catch (err) {
    audit("guardian.response_denied", { userId: req.user.id, ip: req.ip, meta: { alertId: alert.id, guardianId: guardian.id } });
    return res.status(409).json({ success: false, error: err.message });
  }
  alertStore.save(alert);
  audit("guardian.accepted", { userId: req.user.id, ip: req.ip, meta: { alertId: alert.id, guardianId: guardian.id, already } });
  res.json({ success: true, alertId: alert.id, guardianId: guardian.id, state: "accepted", already });
});

// ❌ GUARDIAN DECLINE — "I can't come". Same idempotency/terminal
// rules as accept, mirrored.
router.post("/alert/:id/guardian/:guardianId/decline", trackingLimiter, requireUser, async (req, res) => {
  const loaded = await loadAlertGuardian(req, res);
  if (!loaded) return;
  const { alert, guardian } = loaded;
  let already;
  try {
    ({ already } = declineResponse(alert.guardians, guardian.id));
  } catch (err) {
    audit("guardian.response_denied", { userId: req.user.id, ip: req.ip, meta: { alertId: alert.id, guardianId: guardian.id } });
    return res.status(409).json({ success: false, error: err.message });
  }
  alertStore.save(alert);
  audit("guardian.declined", { userId: req.user.id, ip: req.ip, meta: { alertId: alert.id, guardianId: guardian.id, already } });
  res.json({ success: true, alertId: alert.id, guardianId: guardian.id, state: "declined", already });
});

// 📍 GUARDIAN LIVE LOCATION — the accepted guardian's pin, so the
// victim can see "help is 400 m away". Accepted-only (a merely-
// notified guardian has not consented to share location yet);
// the pin NEVER comes back to anyone except the victim's API-key
// read (GET /alert/:id) — the contacts page gets distance only.
router.post("/alert/:id/guardian/:guardianId/location", trackingLimiter, requireUser, async (req, res) => {
  const loaded = await loadAlertGuardian(req, res);
  if (!loaded) return;
  const { alert, guardian } = loaded;
  const { lat, lng } = req.body;
  if (!isValidLatitude(lat) || !isValidLongitude(lng)) {
    return res.status(400).json({ success: false, error: "Invalid location data" });
  }
  let pin;
  try {
    pin = recordGuardianAlertLocation(alert.guardians, guardian.id, toNumber(lat), toNumber(lng));
  } catch (err) {
    return res.status(409).json({ success: false, error: err.message });
  }
  alertStore.save(alert);
  audit("guardian.location_update", { userId: req.user.id, ip: req.ip, meta: { alertId: alert.id, guardianId: guardian.id } });
  const distanceKm =
    Number.isFinite(alert.lat) && Number.isFinite(alert.lng)
      ? Math.round(haversineKm(alert.lat, alert.lng, pin.lat, pin.lng) * 10) / 10
      : null;
  res.json({ success: true, alertId: alert.id, guardianId: guardian.id, locationUpdatedAt: pin.updatedAt, distanceKm });
});

// 💬 PRESET MESSAGE (D21 chat-lite). Body: {sender: "victim" |
// "guardian", guardianId?, key}. Keys are role-bound and the text is
// server-rendered from the key (services/guardianAlert.js) — no free
// text ever reaches a screen. A guardian sender must be a known,
// accepted responder; an unknown key or sender is a 400.
router.post("/alert/:id/message", trackingLimiter, requireUser, async (req, res) => {
  const alert = await alertStore.get(req.params.id);
  if (!alert) return res.status(404).json({ success: false, error: "Alert not found" });
  if (alert.state === "closed") return res.status(410).json({ success: false, error: "This alert is closed" });
  if (alert.state !== "delivered" && alert.state !== "acked" && alert.state !== "failed") {
    return res.status(409).json({ success: false, error: `Alert is ${alert.state}; messages cannot be sent yet` });
  }
  const sender = req.body.sender;
  const key = req.body.key;
  const guardianId = typeof req.body.guardianId === "string" ? req.body.guardianId : "";
  if (sender !== "victim" && sender !== "guardian") {
    return res.status(400).json({ success: false, error: "Invalid message sender" });
  }
  if (typeof key !== "string" || !key) {
    return res.status(400).json({ success: false, error: "Invalid message" });
  }
  // Run-3 fix round 3 (F-3.1R): owns() denies null-owner rows — a
  // legacy ownerless alert / guardian record is inaccessible to
  // everyone, not open to any caller (same rule as loadGuardian).
  if (sender === "victim" && !owns(req, alert.ownerId)) {
    return res.status(403).json({ success: false, error: "Forbidden" });
  }
  if (sender === "guardian") {
    const guardian = await guardianStore.get(guardianId);
    if (!guardian) return res.status(404).json({ success: false, error: "Guardian not found" });
    if (!owns(req, guardian.userId)) {
      return res.status(403).json({ success: false, error: "Forbidden" });
    }
  }
  if (!alert.guardians) {
    return res.status(404).json({ success: false, error: "No guardians were notified for this alert" });
  }
  let message;
  try {
    message = addMessage(alert.guardians, { sender, guardianId, key });
  } catch (err) {
    const status = /Unknown message/.test(err.message) ? 400 : 409;
    return res.status(status).json({ success: false, error: err.message });
  }
  alertStore.save(alert);
  audit("guardian.message", { userId: req.user.id, ip: req.ip, meta: { alertId: alert.id, key } });
  res.json({ success: true, alertId: alert.id, message });
});

// 🪜 ESCALATION CALLBACK (QStash — D10)
//
// Auth is TWO layers: the Upstash-Signature JWT over the exact
// request body (M-08 — services/qstash.js verifyQstashSignature;
// skipped with a loud warning only while the signing keys are
// unconfigured, PARTIAL until the owner sets them) AND the HMAC
// token over (alertId, step) keyed by API_SECRET
// (services/escalation.js), the same pattern as /delivery-retry:
// QStash cannot carry a user JWT. The message + contacts re-sent
// here are the STORED originals from SOS time (L5 twin) — the
// callback body carries NO message/contacts anymore (L-07/M-08):
// a token holder could otherwise rewrite the SOS text and its
// recipients. An alert with no stored message/contacts fails
// closed (400) instead of falling back to body text. Idempotent
// per step: a QStash redelivery of a step that already ran — or is
// still running (M6 reservation) — returns ignored:true instead of
// re-firing — re-sending an SOS because a queue redelivered would be
// a false alarm. The ladder stops early when 2 distinct contacts
// have ACKed, when the alert closed, or when it is not in a live
// state (a failed alert belongs to the D4 retry chain, not this
// ladder).
router.post("/escalate", callbackLimiter, async (req, res) => {
  const alertId = typeof req.body.alertId === "string" ? req.body.alertId : "";
  const step = req.body.step;
  if (!alertId || !Number.isInteger(step) || !ESCALATION_STEPS.some((s) => s.step === step)) {
    return res.status(400).json({ success: false, error: "Invalid escalation job" });
  }
  // M-08: Upstash-Signature first — the body HMAC below proves the
  // job was minted by us, the signature proves the CALL came from
  // QStash. A missing/invalid signature with keys configured is a
  // 401; with keys absent the call proceeds (loud warning, PARTIAL).
  const sig = await verifyQstashSignature(req, { path: "/escalate", base: publicBaseUrl() });
  if (!sig.ok && !sig.skipped) {
    audit("escalation.denied", { ip: req.ip, meta: { alertId, step, reason: sig.reason } });
    return res.status(401).json({ success: false, error: "Invalid QStash signature" });
  }
  if (!verifyEscalationToken(alertId, step, req.body.token)) {
    audit("escalation.denied", { ip: req.ip, meta: { alertId, step } });
    return res.status(401).json({ success: false, error: "Invalid escalation token" });
  }
  const alert = await alertStore.get(alertId);
  if (!alert) {
    return res.status(404).json({ success: false, error: "Alert not found" });
  }
  // L5 twin, fail-closed (M-08): re-send the STORED original
  // message/contacts only. No body fallback remains — an alert
  // without a stored message, or whose contacts were never stored
  // (not an array at all — created before the stored fields
  // existed), is a 400, not an invitation to supply replacements
  // in the body. An EMPTY stored list is legitimate, not missing:
  // a zero-contact SOS still fires Telegram, so its retry must too.
  const message = typeof alert.sosMessage === "string" ? alert.sosMessage : "";
  const escContacts = Array.isArray(alert.sosContacts) ? alert.sosContacts : null;
  if (!message || message.length > 4000 || !escContacts) {
    return res.status(400).json({ success: false, error: "Invalid escalation job" });
  }
  const ackCount = countingAcks(alert).length;
  // M6: reserve the step SYNCHRONOUSLY, before any await — a QStash
  // redelivery arriving while this callback is still fanning out must
  // see the step as in-progress and stand down, not fire a second
  // SOS. The reservation is replaced by the real run below, or
  // removed if the fan-out throws.
  if (!alert.escalation || typeof alert.escalation !== "object") alert.escalation = {};
  if (!Array.isArray(alert.escalation.runs)) alert.escalation.runs = [];
  const runs = alert.escalation.runs;
  if (runs.some((r) => r.step === step) || !shouldEscalate(alert)) {
    return res.json({ success: true, ignored: true, state: alert.state, ackCount });
  }
  const now = new Date().toISOString();
  const action = step === 3 ? "voice-call" : "refire-failed-channels";
  const reservation = { step, at: now, action, state: "in-progress" };
  runs.push(reservation);
  alertStore.save(alert);
  let run;
  try {
    if (step === 3) {
      // Run-2 11.3: the voice step is SKIPPED, not faked — Vachana
      // has no telephony leg, so no call is placed. The step is
      // recorded with its reason (SMS/Telegram already sent), never
      // as a counted failure or a success.
      const targets = unackedContacts(alert, escContacts);
      console.log(
        `⏭️ Escalation voice step skipped for alert ${alert.id}: voice-call not supported (${targets.length} unacked contacts already have SMS/Telegram)`
      );
      run = { step, at: now, action, sent: 0, failed: 0, note: "voice-call skipped (not supported — SMS/Telegram already sent)" };
    } else {
      const channels = failedChannels(alert.delivery);
      const fresh = channels.length
        ? await deliverAlert({ message, contacts: escContacts, channels })
        : [];
      const merged = applyRetryReceipts(alert.delivery, fresh);
      alert.delivery = merged;
      const totals = receiptsSummary(merged);
      alert.sent = totals.sent;
      alert.failed = totals.failed;
      const freshTotals = receiptsSummary(fresh);
      run = { step, at: now, action, channels, sent: freshTotals.sent, failed: freshTotals.failed };
    }
  } catch (err) {
    const idx = runs.indexOf(reservation);
    if (idx >= 0) runs.splice(idx, 1);
    alertStore.save(alert);
    console.log("❌ ERROR:", err.message);
    return res.status(500).json({ success: false, error: "Escalation step failed" });
  }
  const idx = runs.indexOf(reservation);
  if (idx >= 0) runs[idx] = run;
  else runs.push(run);
  alert.escalation = {
    scheduled: alert.escalation?.scheduled ?? alert.escalation?.steps ?? null,
    runs,
  };
  alertStore.save(alert);
  audit("escalation.run", {
    ip: req.ip,
    meta: { alertId: alert.id, step, sent: run.sent, failed: run.failed, state: alert.state, ackCount },
  });
  res.json({
    success: true,
    alertId: alert.id,
    state: alert.state,
    ackCount,
    delivery: alert.delivery,
    escalation: alert.escalation,
  });
});

// 📍 CONTACTS-SIDE ALERT PAGE (D9 — plan §6 D9, "contact ko app na
// ho to browser me live location").
//
// Auth is the per-alert view token (services/alertView.js), NOT a
// user session: contacts have no app and no session. The token is minted at
// SOS time and travels inside the SOS message to the victim's chosen
// contacts only. A missing/wrong token is 401, an unknown id 404, a
// closed alert 410 (its location is stale history, not a live
// emergency — serving it would mislead a contact into rushing to
// an old pin). Rate-limited on the tracking bucket: the token is
// 256-bit HMAC over a UUID, so guessing is infeasible, but an open
// browser endpoint still gets a bucket.
//
// The page reflects ONLY numbers (coordinates), an enum state and an
// ISO timestamp — no name, phone or message text — so there is
// nothing user-controlled left to escape. It carries
// Referrer-Policy: no-referrer plus rel="noreferrer" on every
// outbound link: the token lives in this page's URL query, and a
// normal link click would otherwise leak it to Google/OSM in the
// Referer header. Auto-refresh is a meta refresh (no JavaScript):
// the refreshed URL is this same URL, token included.
const escapeHtml = (s) =>
  String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const loadViewableAlert = async (req, res) => {
  const alertId = req.params.id;
  const token = typeof req.query.token === "string" ? req.query.token : "";
  if (!verifyViewToken(alertId, token)) {
    audit("alert.view_denied", { ip: req.ip, meta: { alertId } });
    res.status(401).json({ success: false, error: "Invalid or missing view token" });
    return null;
  }
  const alert = await alertStore.get(alertId);
  if (!alert) {
    res.status(404).json({ success: false, error: "Alert not found" });
    return null;
  }
  if (alert.state === "closed") {
    res.status(410).json({ success: false, error: "This alert is closed" });
    return null;
  }
  audit("alert.view", { ip: req.ip, meta: { alertId } });
  return alert;
};

const renderAlertPage = (alert, token) => {
  const lat = Number(alert.lat);
  const lng = Number(alert.lng);
  const hasFix = Number.isFinite(lat) && Number.isFinite(lng);
  const at = escapeHtml(alert.locationAt || alert.updatedAt || "");
  const state = escapeHtml(alert.state || "");
  const ackCount = countingAcks(alert).length;
  const canAck = alert.state === "delivered" || alert.state === "acked";
  // D21: counts + nearest accepted distance only — a guardian's exact
  // pin never reaches this token-authenticated page (the victim's
  // API-key read is the only place it appears).
  const g = alert.guardians ? guardianAlertSummary(alert.guardians, { lat: alert.lat, lng: alert.lng }) : null;
  const nearestAccepted = g
    ? g.locations.reduce(
        (min, l) => (typeof l.distanceKm === "number" && (min === null || l.distanceKm < min) ? l.distanceKm : min),
        null
      )
    : null;
  const guardianLine =
    g && g.notified > 0
      ? `<p>🛡️ Guardians: <strong>${g.notified} guardian${g.notified === 1 ? "" : "s"} notified</strong>${g.accepted > 0 ? ` — <strong>${g.accepted} on the way</strong>${nearestAccepted !== null ? ` (nearest ${nearestAccepted} km away)` : ""}` : " — none accepted yet"}.</p>`
      : "";
  const ackAction = `/alert/${escapeHtml(alert.id)}/ack?token=${encodeURIComponent(token || "")}`;
  const mapsUrl = hasFix
    ? `https://maps.google.com/?q=${encodeURIComponent(`${lat},${lng}`)}`
    : "";
  // OSM embed is progressive enhancement: if the embed host refuses
  // framing, the Maps link + coordinates above still carry the page.
  const embedUrl = hasFix
    ? `https://www.openstreetmap.org/export/embed.html?bbox=${encodeURIComponent(
        `${lng - 0.02},${lat - 0.02},${lng + 0.02},${lat + 0.02}`
      )}&layer=mapnik&marker=${encodeURIComponent(`${lat},${lng}`)}`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="refresh" content="30">
<title>SafeLife live alert</title>
<style>body{font-family:system-ui,sans-serif;max-width:640px;margin:2rem auto;padding:0 1rem;color:#111}h1{font-size:1.4rem}.pin{font-size:1.1rem}.muted{color:#555}iframe{width:100%;height:320px;border:1px solid #ccc}</style>
</head>
<body>
<h1>🚨 SafeLife live alert</h1>
<p>Status: <strong>${state}</strong></p>
<p>Confirmations received: <strong>${ackCount} of ${ACK_THRESHOLD} needed</strong> — when 2 contacts confirm, automatic escalation calls stop.</p>
${guardianLine}
<p class="muted">Last location update: ${at}</p>
${
  hasFix
    ? `<p class="pin">📍 ${lat}, ${lng}</p>
<p><a href="${mapsUrl}" rel="noreferrer" target="_blank">Open in Google Maps</a></p>
<iframe title="Live location map" src="${embedUrl}"></iframe>`
    : `<p>No location is available for this alert yet.</p>`
}
<p class="muted">This page refreshes every 30 seconds. If this is an emergency, call the person directly — do not rely on this page alone.</p>
${
  canAck
    ? `<form method="POST" action="${ackAction}">
<p><strong>Did you receive this alert?</strong> Confirming tells SafeLife help is on the way, and stops further escalation calls to you.</p>
<p><label>Your phone number (optional — lets SafeLife skip calling you again):<br>
<input type="tel" name="contact" autocomplete="tel" placeholder="+91..."></label></p>
<p><button type="submit">I received this alert</button></p>
<p class="muted">Your number is stored only as a one-way hash, never shown to anyone.</p>
</form>`
    : ``
}
</body>
</html>`;
};

router.get("/alert/:id/view", trackingLimiter, async (req, res) => {
  const alert = await loadViewableAlert(req, res);
  if (!alert) return;
  res.set("Referrer-Policy", "no-referrer");
  res.set(
    "Content-Security-Policy",
    // form-action 'self': the D10 confirm form posts back to this
    // same origin; without it default-src 'none' would block the
    // POST and the form would silently do nothing.
    "default-src 'none'; style-src 'unsafe-inline'; frame-src https://www.openstreetmap.org; form-action 'self'; base-uri 'none'"
  );
  res.type("html").send(renderAlertPage(alert, req.query.token));
});

// 📍 LIVE POSITION (JSON twin of the view page, same token auth).
// Lets a future client poll without scraping HTML; the page itself
// uses meta refresh and never calls this.
router.get("/alert/:id/location", trackingLimiter, async (req, res) => {
  const alert = await loadViewableAlert(req, res);
  if (!alert) return;
  res.json({
    success: true,
    alertId: alert.id,
    state: alert.state,
    lat: alert.lat ?? null,
    lng: alert.lng ?? null,
    locationAt: alert.locationAt ?? null,
  });
});

// 🔁 DELIVERY RETRY (QStash callback — D4)
// Auth is NOT requireUser: QStash cannot carry a user JWT, so the
// job body carries an HMAC token over (alertId, attempt) keyed by
// API_SECRET (services/delivery.js) AND the Upstash-Signature JWT
// (M-08 — services/qstash.js; skipped with a loud warning only
// while the signing keys are unconfigured, PARTIAL until the owner
// sets them). A bad token/signature is a 401 and an audit line; a
// missing/unknown alert is a 404. Rate-limited on its own callback
// bucket (M-21) — retries are sparse by construction (max 3 per
// alert). The retry re-sends the STORED original message/contacts
// (L5) — the body carries none anymore (L-07/M-08); an alert
// without them fails closed (400). Idempotent: only a "failed"
// alert retries. A duplicate QStash delivery (or a retry arriving
// after a later success) returns 200 with ignored:true instead of
// re-firing the alert — re-sending an SOS because a queue
// redelivered would be a false alarm to every contact.
router.post("/delivery-retry", callbackLimiter, async (req, res) => {
  const alertId = typeof req.body.alertId === "string" ? req.body.alertId : "";
  const attempt = req.body.attempt;
  if (!alertId || !Number.isInteger(attempt) || attempt < 1 || attempt > MAX_RETRIES) {
    return res.status(400).json({ success: false, error: "Invalid retry job" });
  }
  // M-08: Upstash-Signature first (see /escalate for the reasoning).
  const sig = await verifyQstashSignature(req, { path: "/delivery-retry", base: publicBaseUrl() });
  if (!sig.ok && !sig.skipped) {
    audit("delivery.retry_denied", { ip: req.ip, meta: { alertId, attempt, reason: sig.reason } });
    return res.status(401).json({ success: false, error: "Invalid QStash signature" });
  }
  if (!verifyRetryToken(alertId, attempt, req.body.token)) {
    audit("delivery.retry_denied", { ip: req.ip, meta: { alertId, attempt } });
    return res.status(401).json({ success: false, error: "Invalid retry token" });
  }
  const alert = await alertStore.get(alertId);
  if (!alert) {
    return res.status(404).json({ success: false, error: "Alert not found" });
  }
  if (alert.state !== "failed") {
    return res.json({ success: true, ignored: true, state: alert.state });
  }
  // L5, fail-closed (M-08): re-send the STORED original
  // message/contacts only — no body fallback remains. An alert
  // without a stored message, or whose contacts were never stored
  // (not an array at all), is a 400. An EMPTY stored list is
  // legitimate, not missing: a zero-contact SOS still fires
  // Telegram, so its retry must too.
  const resendMessage = typeof alert.sosMessage === "string" ? alert.sosMessage : "";
  const resendContacts = Array.isArray(alert.sosContacts) ? alert.sosContacts : null;
  if (!resendMessage || resendMessage.length > 4000 || !resendContacts) {
    return res.status(400).json({ success: false, error: "Invalid retry job" });
  }
  // L5 single-use: each attempt fires at most once. The check runs
  // before the transition so a replay never moves the alert, and the
  // mark lands before the fan-out so a concurrent replay sees it.
  alert.retryConsumed = Array.isArray(alert.retryConsumed) ? alert.retryConsumed : [];
  if (alert.retryConsumed.includes(attempt)) {
    return res.status(409).json({ success: false, error: "Retry attempt already used" });
  }
  try {
    transition(alert, "dispatching", `delivery retry attempt ${attempt}`);
  } catch {
    return res.json({ success: true, ignored: true, state: alert.state });
  }
  alert.retryConsumed.push(attempt);
  alertStore.save(alert);
  // The retry re-sends the ORIGINAL SOS message (stored at SOS time,
  // see above): the callback instance shares no memory with the
  // instance that took the SOS, and a location-less retry notice
  // would be a neutered alert. The message is only ever sent to our
  // own configured channels, never reflected or logged.
  const receipts = await deliverAlert({ message: resendMessage, contacts: resendContacts });
  const { sent, failed } = receiptsSummary(receipts);
  alert.delivery = applyRetryReceipts(alert.delivery, receipts);
  alert.sent = sent;
  alert.failed = failed;
  if (sent > 0) {
    transition(alert, "delivered", `retry attempt ${attempt} accepted`);
    alert.retry = { queued: false, reason: "delivered" };
    // D10: a retry-delivered alert gets the same ladder as a
    // first-try delivery — its contacts still need the ACK check.
    alert.escalation = {
      scheduled: (await scheduleEscalation({ alertId: alert.id, message: resendMessage, contacts: resendContacts })).steps,
      runs: [],
    };
  } else {
    transition(alert, "failed", `retry attempt ${attempt} failed`);
    alert.retry = await scheduleRetry({ alertId: alert.id, attempt: attempt + 1, message: resendMessage, contacts: resendContacts });
  }
  alertStore.save(alert);
  audit("delivery.retry", {
    ip: req.ip,
    meta: { alertId: alert.id, attempt, sent, failed, state: alert.state, retryQueued: alert.retry.queued },
  });
  res.json({ success: true, alertId: alert.id, state: alert.state, delivery: alert.delivery, retry: alert.retry });
});

// 📡 LIVE LOCATION UPDATE
// Rate-limited (60/min per IP — live tracking updates every few seconds)
// + API-key gated. Coordinates strictly validated like /alert.
router.post("/location-update", trackingLimiter, requireUser, async (req, res) => {
  const { lat, lng } = req.body;

  if (!isValidLatitude(lat) || !isValidLongitude(lng)) {
    return res.status(400).json({ success: false, error: "Invalid location data" });
  }
  const latNum = toNumber(lat);
  const lngNum = toNumber(lng);

  // D9: when the app names the alert this update belongs to, record
  // the live position on it so the contacts-side page moves. Best
  // effort and never fatal: an unknown/stale alertId, a closed alert,
  // or a store error must not break the Telegram leg below (the
  // update's original job). No state transition — location is
  // orthogonal to the lifecycle (services/alertLifecycle.js).
  //
  // Run-3 fix round 2 (3.1): the Telegram leg is gated on ownership
  // too, not just the pin move. When an alertId is named, the alert
  // must exist and belong to the caller — a foreign alertId is 403
  // and nothing is broadcast. With no alertId there is no record to
  // own, so the broadcast proceeds as before (the caller is still a
  // JWT-verified user).
  const alertId = sanitizeText(req.body.alertId, 64);
  if (alertId) {
    try {
      const alert = await alertStore.get(alertId);
      // A foreign alert's pin is never moved and its contacts never
      // broadcast to — the Telegram leg below must not run either.
      if (!alert || alert.state === "closed" || !owns(req, alert.ownerId)) {
        return res.status(alert && alert.state === "closed" ? 410 : 403).json({
          success: false,
          error: alert && alert.state === "closed" ? "This alert is closed" : "Forbidden",
        });
      }
      setAlertLocation(alert, latNum, lngNum);
      alertStore.save(alert);
    } catch {
      // Telegram leg below still runs.
    }
  }

  const message = `📡 LIVE TRACKING UPDATE
📍 https://maps.google.com/?q=${latNum},${lngNum}`;

  try {
    const { sent } = await sendTelegramMessage(message);
    if (sent === 0) {
      console.log("❌ Live location failed for all recipients");
      // Same contract as /alert: a delivery failure is a 502, not a
      // 200 — clients that check the HTTP status must not read a total
      // failure as delivered.
      return res
        .status(502)
        .json({ success: false, error: "Location update could not be delivered." });
    }

    console.log("📡 Live location sent");

    res.json({ success: true });
  } catch (err) {
    console.log("❌ ERROR:", err.message);
    res.status(502).json({ success: false, error: "Location update could not be delivered." });
  }
});

// 🧪 TEST ALERT (for debugging)
// Rate-limited (10/hour per IP — debugging only, no reason to hammer it).
// Debug endpoints stay OFF in production: every hit spams the user's
// Telegram emergency chats, so a forgotten test route is an abuse vector.
// Re-enable on a staging deploy with ENABLE_TEST_ALERT=1.
const testAlertGate = (req, res, next) => {
  // Default-deny: the route is OFF unless explicitly enabled, whatever
  // NODE_ENV says — a deploy where NODE_ENV is unset/different must not
  // silently re-expose a debug endpoint.
  if (process.env.ENABLE_TEST_ALERT !== "1") {
    // Audit the probe: someone is knocking on a debug endpoint.
    // actorKey stays here (L-02): this gate runs BEFORE requireUser,
    // so req.user does not exist yet — userId would throw.
    audit("test_alert.denied", { actorKey: req.header("x-api-key"), ip: req.ip });
    return res.status(404).json({ success: false, error: "Not found" });
  }
  next();
};
router.post("/test-alert", testAlertGate, testLimiter, requireUser, async (req, res) => {
  const testLat = "28.6139";
  const testLng = "77.2090";
  const message = `🧪 TEST ALERT!
📍 Location: https://maps.google.com/?q=${testLat},${testLng}
⏰ Time: ${new Date().toLocaleString()}
🔗 This is a test message from SafeLife AI`;

  try {
    const { sent, failed } = await sendTelegramMessage(message);
    if (sent === 0) {
      // All deliveries failed (bad token, bad chat IDs, Telegram down,
      // or Telegram not configured) — say so instead of reporting
      // success. Details stay in the server logs, never the response.
      console.log(`❌ TEST ALERT FAILED for all recipients (failed=${failed})`);
      audit("test_alert.failed", {
        userId: req.user.id,
        ip: req.ip,
        meta: { failed },
      });
      return res.status(500).json({ success: false, error: "Failed to send test alert" });
    }
    console.log("✅ TEST ALERT SENT");
    audit("test_alert.sent", {
      userId: req.user.id,
      ip: req.ip,
      meta: { sent },
    });
    res.json({ success: true, message: "Test alert sent successfully" });
  } catch (err) {
    console.log("❌ TEST ERROR:", err.message);
    // Generic message: err.message can carry Telegram/axios internals
    // (same policy as POST /alert's "Failed to send test alert").
    res.status(500).json({ success: false, error: "Failed to send test alert" });
  }
});

module.exports = router;
