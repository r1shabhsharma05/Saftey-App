// 📨 Delivery engine — SafeLife 2.0 Day 4 (plan §6 D4, amended A2).
//
// v1 said BullMQ workers; production is Vercel serverless, so the shape
// is: fan-out stays request-scoped parallel sends (this module), and
// retries ride QStash delayed callbacks (D2 wiring) to POST
// /delivery-retry. No in-process timers — a frozen serverless instance
// cannot retry anything after the response is sent.
//
// Receipt granularity is per CHANNEL, not per contact: Telegram sends
// to fixed bot chat IDs. D7/D8/D9 add the exception: SMS, WhatsApp
// and push send per contact (phone / phone / device token), so their
// receipts' sent/failed counts ARE per-contact counts
// (services/sms.js, services/whatsapp.js, services/push.js). The
// per-contact confirmation tracking D4 deferred lands with D10's
// ACKs (services/alertLifecycle.js recordAck) + escalation ladder
// (services/escalation.js), not as receipt rows here.
//
// Retry policy: 3 attempts, backoff 30s → 120s → 300s, only on TOTAL
// failure (sent === 0). A partial delivery (Telegram accepted, other
// channels failed) is a delivered alert; retrying its failed channels
// is the D10 escalation ladder's job, not D4's.
//
// Callback auth: QStash cannot carry our x-api-key header, so the
// retry job body carries an HMAC token over (alertId, attempt, expiry)
// keyed by API_SECRET, verified with a timing-safe compare in the
// route. The token expires 1 h after minting (retry delays top out
// at 300 s) and each attempt is single-use (the route marks it
// consumed before fanning out), so a leaked or replayed token cannot
// re-fire an SOS. Without API_SECRET there is no signing key, so no
// retry is scheduled — an unsigned callback must never be able to
// re-fire an SOS.
const crypto = require("crypto");
const { dispatchSos } = require("./sos");
const { sendSmsAlert, normalizePhone } = require("./sms");
const { sendWhatsAppAlert } = require("./whatsapp");
const { sendPushAlert } = require("./push");
const { publishDelayed } = require("./qstash");
const { dbStatus, dbSelectMany } = require("./supabaseDb");

const CHANNELS = ["telegram", "sms", "whatsapp", "push"];
const RETRY_DELAYS = [30, 120, 300];
const MAX_RETRIES = RETRY_DELAYS.length;

// Seconds to wait before retry attempt N (1-based); null past the last.
const nextRetryDelay = (attempt) => RETRY_DELAYS[attempt - 1] ?? null;

const defaultSenders = {
  telegram: ({ message }) => dispatchSos(message),
  sms: ({ message, contacts }) => sendSmsAlert({ message, contacts }),
  whatsapp: ({ contacts }) => sendWhatsAppAlert({ contacts }),
  push: ({ message, contacts }) => sendPushAlert({ message, contacts }),
};

// Parallel fan-out over every channel. Never throws: a throwing adapter
// becomes a failed receipt, so one broken channel cannot kill the rest.
// Contacts flow through so per-contact channels (SMS, from D7) can
// address them; channel senders that ignore contacts (Telegram) are
// unaffected by the extra argument. D10: `channels` narrows the fan-out
// (the escalation ladder re-fires only failed/partial channels —
// re-sending a delivered channel would duplicate every contact's
// message); omitted means all four, as before.
const deliverAlert = async ({ message, contacts = [], senders = defaultSenders, channels = CHANNELS } = {}) => {
  const wanted = CHANNELS.filter((c) => channels.includes(c));
  const receipts = await Promise.all(
    wanted.map(async (channel) => {
      try {
        const r = await senders[channel]({ message, contacts });
        const sent = r.sent || 0;
        const failed = r.failed || 0;
        return {
          channel,
          state: sent > 0 ? (failed > 0 ? "partial" : "delivered") : "failed",
          sent,
          failed,
          attempts: 1,
          ...(r.reason ? { reason: r.reason } : {}),
        };
      } catch {
        return { channel, state: "failed", sent: 0, failed: 1, attempts: 1, reason: "transport-error" };
      }
    })
  );
  return receipts;
};

const receiptsSummary = (receipts) => ({
  sent: receipts.reduce((n, r) => n + r.sent, 0),
  failed: receipts.reduce((n, r) => n + r.failed, 0),
});

// N-02: an SOS may fan out ONLY to the user's server-stored
// emergency contacts (`emergency_contacts` table — the app's
// Contacts tab writes it; there is no `profiles.emergency_contacts`
// column). A caller-supplied phone that is not in that table is
// dropped, never messaged: without this, any authenticated account
// could SMS/WhatsApp/push any 10 numbers per call, paid by the
// owner's gateway. A contact with no phone (pushToken-only) cannot
// be matched to a stored row, so it is dropped too — the token
// rides with the phone, never alone. The SOS itself is never
// blocked by this: the caller still gets Telegram + guardians.
//
// Fail OPEN when the DB is unconfigured or unreadable: the stored
// list is then unknowable, and a DB outage must never silence an
// SOS (supabaseDb.js degradation rule). The gap is logged loudly
// and reported as verified:false so the route can say so in its
// audit line — a fail-open is only honest when it is visible.
// Returns { contacts, dropped, verified }.
const filterStoredContacts = async (userId, contacts) => {
  const list = Array.isArray(contacts) ? contacts : [];
  if (list.length === 0) return { contacts: [], dropped: 0, verified: true };
  if (typeof userId !== "string" || !userId || !dbStatus().configured) {
    console.log("⚠️ SOS contacts unverified — stored-contacts DB unavailable, passing contacts through");
    return { contacts: list, dropped: 0, verified: false };
  }
  let rows;
  try {
    const res = await dbSelectMany("emergency_contacts", "user_id", userId);
    if (!res.ok) {
      console.log("⚠️ SOS contacts unverified — emergency_contacts lookup failed, passing contacts through:", res.reason);
      return { contacts: list, dropped: 0, verified: false };
    }
    rows = res.rows;
  } catch (err) {
    console.log("⚠️ SOS contacts unverified — emergency_contacts lookup threw, passing contacts through:", err.message);
    return { contacts: list, dropped: 0, verified: false };
  }
  const stored = new Set(
    (Array.isArray(rows) ? rows : []).map((r) => normalizePhone(r?.phone)).filter(Boolean)
  );
  const kept = list.filter((c) => c?.phone && stored.has(normalizePhone(c.phone)));
  return { contacts: kept, dropped: list.length - kept.length, verified: true };
};

// A retry replaces each channel's receipt with its fresh result and
// bumps the attempt count, so GET /alert/:id always shows the latest
// state per channel plus how many times it was tried.
const applyRetryReceipts = (oldReceipts, freshReceipts) => {
  const oldByChannel = new Map((oldReceipts || []).map((r) => [r.channel, r]));
  return CHANNELS.map((channel) => {
    const fresh = freshReceipts.find((r) => r.channel === channel);
    if (!fresh) return oldByChannel.get(channel);
    const old = oldByChannel.get(channel);
    return { ...fresh, attempts: (old ? old.attempts : 0) + 1 };
  }).filter(Boolean);
};

// Retry tokens lapse 1 h after minting: the longest retry delay is
// 300 s, so an hour is generous and a leaked token still dies soon.
const RETRY_TOKEN_TTL_MS = 60 * 60 * 1000;

const retryToken = (alertId, attempt, expiresAtMs = Date.now() + RETRY_TOKEN_TTL_MS) => {
  const secret = process.env.API_SECRET || "";
  if (!secret || !Number.isFinite(expiresAtMs)) return null;
  const mac = crypto
    .createHmac("sha256", secret)
    .update(`delivery-retry:${alertId}:${attempt}:${expiresAtMs}`)
    .digest("hex");
  return `${expiresAtMs}.${mac}`;
};

const verifyRetryToken = (alertId, attempt, token) => {
  if (typeof token !== "string") return false;
  const dot = token.indexOf(".");
  if (dot <= 0) return false;
  const expiresAtMs = Number(token.slice(0, dot));
  if (!Number.isFinite(expiresAtMs) || Date.now() > expiresAtMs) return false;
  const expected = retryToken(alertId, attempt, expiresAtMs);
  if (!expected) return false;
  const a = Buffer.from(token);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// Where QStash must POST back to: explicit PUBLIC_BASE_URL wins, else
// Vercel's own VERCEL_URL. Empty string = unknowable (local dev without
// a tunnel), and scheduling without a callback URL would silently drop
// the retry — so the caller gets queued:false instead.
const publicBaseUrl = () => {
  const explicit = (process.env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
  if (explicit) return explicit;
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`;
  return "";
};

// Queues retry attempt N for an alert. The job body carries ONLY
// the alert id, attempt and HMAC token (L-07/M-08): the callback
// re-reads the stored SOS message + contacts from the alert record,
// so phones and push tokens never sit in a third-party job queue
// and a token holder cannot rewrite the message or recipients.
// `message` is still required — but only as a liveness proof that
// the caller holds the stored original; it never leaves this
// process. Returns { queued: true, ... } or { queued: false,
// reason } — callers must surface queued:false, never treat it as
// scheduled.
const scheduleRetry = async ({ alertId, attempt, message, contacts = [] }) => {
  const delay = nextRetryDelay(attempt);
  if (!delay) return { queued: false, reason: "no-more-retries" };
  const token = retryToken(alertId, attempt);
  if (!token) return { queued: false, reason: "no-signing-secret" };
  const base = publicBaseUrl();
  if (!base) return { queued: false, reason: "no-public-url" };
  if (typeof message !== "string" || message.length === 0) {
    return { queued: false, reason: "no-message" };
  }
  const res = await publishDelayed({
    url: `${base}/delivery-retry`,
    body: { alertId, attempt, token },
    delaySeconds: delay,
    deduplicationId: `delivery-retry:${alertId}:${attempt}`,
  });
  return res.queued
    ? { queued: true, attempt, delaySeconds: delay }
    : { queued: false, reason: res.reason || "publish-failed" };
};

module.exports = {
  CHANNELS,
  RETRY_DELAYS,
  MAX_RETRIES,
  nextRetryDelay,
  defaultSenders,
  deliverAlert,
  receiptsSummary,
  applyRetryReceipts,
  filterStoredContacts,
  retryToken,
  verifyRetryToken,
  RETRY_TOKEN_TTL_MS,
  publicBaseUrl,
  scheduleRetry,
};
