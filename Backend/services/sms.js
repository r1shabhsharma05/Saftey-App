// 📱 SMS channel service — SafeLife 2.0 Day 7 (plan §6 D7, amended A6).
//
// httpSMS (httpsms.com): the user's own Android phone, running the
// httpSMS app, acts as the SMS gateway. This server POSTs to
// https://api.httpsms.com/v1/messages/send with an x-api-key header;
// the service pushes the job to the gateway phone, which sends it via
// carrier SMS. Consequences, stated plainly:
// - The RECIPIENT needs only cellular signal, not mobile data — that
//   is the data-off property this channel buys (plan scenario S2).
// - The GATEWAY phone itself needs data for the push delivery, and
//   the server needs internet to reach the API. "SMS works with no
//   data anywhere" would be a lie; the no-data-anywhere path on the
//   victim's phone stays the app's manual SEND VIA SMS button plus
//   the D5 offline outbox, not this adapter.
// - A 2xx from the API means httpSMS ACCEPTED the message for the
//   gateway phone, not that the carrier delivered it to the handset —
//   the same accepted-not-confirmed semantics as the Telegram adapter
//   (Telegram's ok:true). No delivery-receipt API is claimed.
//
// Config (server-side only, never in the app): HTTPSMS_API_KEY from the
// httpsms.com dashboard, HTTPSMS_FROM = the gateway phone's own number.
// Without both, every send honestly reports channel-not-configured —
// the same reason string D4's stub used, so the D6 simulation suite
// and the app's status copy keep meaning what they meant.
// Phones are validated, deduplicated, and never logged in full.
const HTTPSMS_URL = "https://api.httpsms.com/v1/messages/send";

// Strip spaces, dashes, parens; keep an optional leading +. A number
// is valid ONLY with an explicit country code: +E.164 passes through,
// and the 91-prefixed form (919876543210) is accepted as +91. Run-2
// R1a: a bare 10-digit number or a 0-trunk (09876543210) has NO
// explicit country code, so it is REJECTED (""), never silently
// assumed Indian — the old +91 default SMSed live codes to strangers.
// Valid = 10–15 digits with a leading + (or the 91 prefix).
const normalizePhone = (phone) => {
  if (typeof phone !== "string") return "";
  const cleaned = phone.replace(/[\s\-()]/g, "");
  if (!/^\+?\d{10,15}$/.test(cleaned)) return "";
  if (cleaned.startsWith("+")) return cleaned;
  if (/^91\d{10}$/.test(cleaned)) return `+${cleaned}`;
  return "";
};

const smsConfig = () => ({
  apiKey: process.env.HTTPSMS_API_KEY || "",
  from: (process.env.HTTPSMS_FROM || "").trim(),
});

// L-06: "configured" used to mean only "key + from are set" —
// while SMS was dead because no gateway phone was linked in the
// httpSMS dashboard. smsStatus() now reports the gateway liveness
// the probe last saw, cached ~5 min (a live probe on every call
// would add a round-trip to every SMS send):
//   { configured, gatewayPhone, checkedAt, probe }
//   gatewayPhone: true  = at least one phone is registered to the
//     account (SMS can work); false = the account has NO phone
//     (SMS cannot work — the actual live blocker); null = the
//     probe has never run or could not reach httpSMS (unknown,
//     never reported as healthy).
//   probe: "ok" | "no-gateway-phone" | "not-configured" |
//     "unreachable" | "invalid-key" | "unknown".
// The probe is a GET on the httpSMS phones list (the account's
// registered gateway phones) with a short timeout; it never logs
// the key. refreshSmsStatus() runs the probe (tests + the health
// surface call it); smsStatus() stays sync and returns the cache.
const HTTPSMS_PHONES_URL = "https://api.httpsms.com/v1/phones";
const SMS_STATUS_CACHE_MS = 5 * 60 * 1000;
let smsStatusCache = { at: 0, status: null };

const refreshSmsStatus = async ({ fetchImpl = fetch } = {}) => {
  const { apiKey, from } = smsConfig();
  if (!apiKey || !from) {
    smsStatusCache = {
      at: Date.now(),
      status: { configured: false, gatewayPhone: null, checkedAt: null, probe: "not-configured" },
    };
    return smsStatusCache.status;
  }
  try {
    const res = await fetchImpl(HTTPSMS_PHONES_URL, {
      method: "GET",
      headers: { "x-api-key": apiKey },
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 401 || res.status === 403) {
      smsStatusCache = {
        at: Date.now(),
        status: { configured: false, gatewayPhone: null, checkedAt: new Date().toISOString(), probe: "invalid-key" },
      };
      return smsStatusCache.status;
    }
    if (!res.ok) {
      // Fail OPEN on a transient failure: an httpSMS outage must
      // not flip the send gate off (the send itself is the live
      // test). Only a positive "no phone" / "invalid key" closes it.
      smsStatusCache = {
        at: Date.now(),
        status: { configured: true, gatewayPhone: null, checkedAt: new Date().toISOString(), probe: "unreachable" },
      };
      return smsStatusCache.status;
    }
    const data = await res.json().catch(() => null);
    const phones = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data : null;
    if (!phones) {
      smsStatusCache = {
        at: Date.now(),
        status: { configured: true, gatewayPhone: null, checkedAt: new Date().toISOString(), probe: "unknown" },
      };
      return smsStatusCache.status;
    }
    const hasPhone = phones.length > 0;
    smsStatusCache = {
      at: Date.now(),
      status: {
        configured: hasPhone,
        gatewayPhone: hasPhone,
        checkedAt: new Date().toISOString(),
        probe: hasPhone ? "ok" : "no-gateway-phone",
      },
    };
    return smsStatusCache.status;
  } catch {
    smsStatusCache = {
      at: Date.now(),
      status: { configured: true, gatewayPhone: null, checkedAt: new Date().toISOString(), probe: "unreachable" },
    };
    return smsStatusCache.status;
  }
};

// Config-status — booleans only, never secret values. The shape
// is probe-aware (L-06): `configured` is false ONLY when SMS is
// positively known not to work (no key/from, no gateway phone on
// the account, invalid key). When liveness is merely unknown —
// probe never ran, or httpSMS unreachable — configured stays true
// (key + from set) and gatewayPhone is null: the send gate in
// sendSmsAlert / the code routes must fail OPEN on an unknown
// probe, or a transient httpSMS outage would block OTP sends.
// The first smsStatus() call with a key set kicks off a
// background probe (fire-and-forget, cached ~5 min), so the
// "unknown" window is one probe round-trip, not forever.
let smsProbeInFlight = false;
const smsStatus = () => {
  const { apiKey, from } = smsConfig();
  if (!apiKey || !from) {
    return { configured: false, gatewayPhone: null, checkedAt: null, probe: "not-configured" };
  }
  if (smsStatusCache.status && Date.now() - smsStatusCache.at < SMS_STATUS_CACHE_MS) {
    return smsStatusCache.status;
  }
  if (!smsProbeInFlight) {
    smsProbeInFlight = true;
    refreshSmsStatus()
      .catch(() => {})
      .finally(() => {
        smsProbeInFlight = false;
      });
  }
  if (smsStatusCache.status) return smsStatusCache.status;
  return { configured: true, gatewayPhone: null, checkedAt: null, probe: "unknown" };
};

// One SMS to one recipient. Never throws: every failure mode returns a
// counted failure with a reason, so one bad number cannot kill the
// rest of the fan-out (delivery.js enforces the same contract).
const sendSms = async ({ to, content, fetchImpl = fetch } = {}) => {
  const { apiKey, from } = smsConfig();
  if (!apiKey || !from) {
    return { sent: 0, failed: 1, reason: "channel-not-configured" };
  }
  const recipient = normalizePhone(to);
  if (!recipient) {
    return { sent: 0, failed: 1, reason: "invalid-phone" };
  }
  if (typeof content !== "string" || content.length === 0) {
    return { sent: 0, failed: 1, reason: "empty-content" };
  }
  try {
    const res = await fetchImpl(HTTPSMS_URL, {
      method: "POST",
      headers: { "x-api-key": apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to: recipient, content }),
      // The SOS request awaits fan-out; a stalled gateway API must fail
      // fast, not hang the alert until Vercel kills the function.
      signal: AbortSignal.timeout(6000),
    });
    if (res.ok) return { sent: 1, failed: 0 };
    console.log("❌ httpSMS rejected message: HTTP", res.status);
    return { sent: 0, failed: 1, reason: "sms-rejected" };
  } catch (err) {
    console.log("❌ httpSMS send failed:", err.name || "transport-error");
    return { sent: 0, failed: 1, reason: "sms-transport-error" };
  }
};

// Fan-out over the alert's emergency contacts: one SMS per distinct
// valid phone. Counts are per contact, which is what turns the
// channel receipt into the per-contact groundwork D4 deferred ("the
// first channel with per-contact addresses"). No full phone number
// ever leaves this module — logs carry counts only.
const sendSmsAlert = async ({ message, contacts = [], fetchImpl = fetch } = {}) => {
  if (!smsStatus().configured) {
    return { sent: 0, failed: 1, reason: "channel-not-configured" };
  }
  const phones = [...new Set(
    (Array.isArray(contacts) ? contacts : [])
      .slice(0, 10)
      .map((c) => normalizePhone(c?.phone))
      .filter(Boolean)
  )];
  if (phones.length === 0) {
    return { sent: 0, failed: 1, reason: "no-sms-recipients" };
  }
  const results = await Promise.all(
    phones.map((to) => sendSms({ to, content: message, fetchImpl }))
  );
  const sent = results.reduce((n, r) => n + r.sent, 0);
  const failed = results.reduce((n, r) => n + r.failed, 0);
  const out = { sent, failed };
  if (sent === 0) {
    // All failed: surface the dominant reason so the status UI and the
    // operator can tell "gateway down" from "bad numbers" at a glance.
    out.reason = results[0].reason || "sms-failed";
  }
  return out;
};

module.exports = { normalizePhone, smsStatus, refreshSmsStatus, sendSms, sendSmsAlert, _resetSmsStatusCache: () => { smsStatusCache = { at: 0, status: null }; } };
