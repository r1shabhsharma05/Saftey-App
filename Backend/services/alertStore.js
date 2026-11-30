// 🗄️ Alert store — in-memory alerts with Postgres persistence (D3).
//
// Serverless reality: one Vercel instance's memory is not shared, so the
// Map is the fast path and Postgres (when configured) is the shared
// truth. save() always writes memory and, when configured, upserts the
// row fire-and-forget — the SOS response must never wait on the DB.
// get() tries memory first, then Postgres; a Postgres row carries no
// transition history (that lives in audit_events via services/audit.js),
// so a DB-backed read returns history: [] — stated here, not hidden.
//
// Row shape (see supabase/migrations/20261026080000_sos_alerts_audit.sql):
// id, state, sent, failed, contacts_count, created_at, updated_at.
const { dbStatus, dbUpsert, dbSelectOne, dbSelectBy } = require("./supabaseDb");
const { guardianAlertSummary } = require("./guardianAlert");
const { countingAcks } = require("./alertLifecycle");

const MAX_ALERTS = 500;

const memory = new Map();

const toRow = (alert) => ({
  id: alert.id,
  state: alert.state,
  // Run-2 3.1: the owner's Supabase user id, set from req.user.id at
  // create. Null for legacy rows and shared-key-only creates.
  owner_id: alert.ownerId ?? null,
  sent: alert.sent,
  failed: alert.failed,
  contacts_count: alert.contacts,
  created_at: alert.createdAt,
  updated_at: alert.updatedAt,
  delivery: alert.delivery || [],
  retry: alert.retry || null,
  // D10 ACKs + escalation runs (migration 20261102080000_alert_escalation.sql).
  // acks are {key, at} hashes only — never raw phones/tokens.
  acks: alert.acks || [],
  escalation: alert.escalation || null,
  // D9 live position (migration 20261101080000_alert_location.sql).
  // Null when the alert predates D9 or carried no fix — the mirror
  // must never invent a position.
  lat: alert.lat ?? null,
  lng: alert.lng ?? null,
  location_at: alert.locationAt ?? null,
  // H3 ACK binding (migration 20261108090000_sos_alerts_ack_binding.sql):
  // one-way hashes of the contacts this SOS went to. Empty for legacy
  // alerts — the lifecycle treats an empty set as unbound.
  contact_keys: alert.contactKeys || [],
  // L5 retry binding (same migration): the exact message + contacts
  // the SOS first went out with, and the retry attempts already used.
  // Null/empty for legacy alerts — the retry/escalate routes fall back
  // to the callback body's copy for those, and only those.
  sos_message: alert.sosMessage ?? null,
  sos_contacts: alert.sosContacts || [],
  retry_consumed: alert.retryConsumed || [],
  // M-11 idempotency key: one UUID per SOS attempt-set, supplied
  // by the client. A retry landing on another instance finds the
  // same alert through the Postgres mirror (unique index on
  // (owner_id, client_alert_id), migration 20261130120000).
  client_alert_id: alert.clientAlertId ?? null,
  // responses + live pins + preset messages, one blob. Null for
  // alerts that predate D21 or never matched a guardian.
  guardians: alert.guardians ?? null,
});

const fromRow = (row) => ({
  id: row.id,
  state: row.state,
  ownerId: row.owner_id ?? null,
  sent: row.sent,
  failed: row.failed,
  contacts: row.contacts_count,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  history: [],
  delivery: row.delivery || [],
  retry: row.retry || null,
  acks: row.acks || [],
  escalation: row.escalation || null,
  lat: row.lat ?? null,
  lng: row.lng ?? null,
  locationAt: row.location_at ?? null,
  contactKeys: row.contact_keys || [],
  sosMessage: row.sos_message ?? null,
  sosContacts: row.sos_contacts || [],
  retryConsumed: row.retry_consumed || [],
  clientAlertId: row.client_alert_id ?? null,
  guardians: row.guardians ?? null,
});

// Public shape for GET /alert/:id — no history, no internals. Delivery
// receipts ARE public to the key-holding caller: this is what D5's
// status UI polls, and hiding it would defeat the receipt feature.
// D9: the live position rides along (the key-holding caller is the
// victim's own app; the contacts-side page has its own token-gated
// read path and never sees this shape).
const toPublic = (alert) => ({
  id: alert.id,
  state: alert.state,
  // D25/D28: which input fired this SOS (button by default — alerts
  // created before this field existed carry no value).
  triggerSource: alert.triggerSource ?? "button",
  sent: alert.sent,
  failed: alert.failed,
  contacts: alert.contacts,
  createdAt: alert.createdAt,
  updatedAt: alert.updatedAt,
  delivery: alert.delivery || [],
  retry: alert.retry || null,
  // D10: escalation schedule/runs — what D5's status UI polls to
  // show confirmations and ladder progress. L-05: ack KEYS are
  // never returned (they are truncated SHA-256 of contact phones —
  // brute-forceable, and the owner already knows the contacts);
  // only the count of ACKs that stop the ladder is exposed.
  ackCount: countingAcks(alert).length,
  escalation: alert.escalation || null,
  lat: alert.lat ?? null,
  lng: alert.lng ?? null,
  locationAt: alert.locationAt ?? null,
  // D21: the victim's guardian summary (responses + accepted live
  // pins + messages) — null until a guardian is notified for this
  // alert. The key-holding caller is the victim's own app; the
  // contacts-side page has its own token-gated read path and never
  // sees this shape.
  guardians: alert.guardians ? guardianAlertSummary(alert.guardians, { lat: alert.lat, lng: alert.lng }) : null,
});

const evictIfNeeded = () => {
  // Bounded memory (M1): an unbounded Map on a serverless instance is
  // a memory DoS behind the SOS bucket. The oldest FINISHED alert goes
  // first — closed, or failed with no retry queued (its emergency is
  // over). Only when every alert is live does the oldest live one go:
  // an SOS must never be refused for capacity, so the cap holds even
  // at the cost of the oldest live alert's escalation/retry. An alert
  // evicted from one instance is still in Postgres (when configured)
  // for the next read.
  while (memory.size >= MAX_ALERTS) {
    let victim = null;
    for (const a of memory.values()) {
      if (a.state === "closed" || (a.state === "failed" && !(a.retry && a.retry.queued))) {
        victim = a;
        break;
      }
    }
    if (!victim) victim = memory.values().next().value;
    if (!victim) return;
    memory.delete(victim.id);
  }
};

const save = (alert) => {
  if (!memory.has(alert.id)) evictIfNeeded();
  memory.set(alert.id, alert);
  // Fire-and-forget by design: returns the promise so tests can await
  // it, but callers on the request path must not await it.
  if (dbStatus().configured) return dbUpsert("sos_alerts", toRow(alert));
  return undefined;
};

const get = async (id) => {
  if (memory.has(id)) return memory.get(id);
  if (!dbStatus().configured) return null;
  const res = await dbSelectOne("sos_alerts", id);
  return res.ok ? fromRow(res.row) : null;
};

// M-11: find the alert a clientAlertId already created for this
// owner, within the 24 h dedup window. Memory first (the alert is
// usually still on this instance), Postgres mirror second — a
// retry landing on another instance still dedups once the mirror
// migration is applied. A row the mirror cannot see (migration
// unapplied, DB down) simply misses, and the route creates a new
// alert: dedup is best-effort across instances, exact in-memory.
const CLIENT_ALERT_DEDUP_MS = 24 * 60 * 60 * 1000;

const findByClientAlertId = async (ownerId, clientAlertId, { nowMs = Date.now() } = {}) => {
  if (typeof ownerId !== "string" || !ownerId || typeof clientAlertId !== "string" || !clientAlertId) {
    return null;
  }
  for (const alert of memory.values()) {
    if (alert.ownerId !== ownerId || alert.clientAlertId !== clientAlertId) continue;
    if (nowMs - Date.parse(alert.createdAt) > CLIENT_ALERT_DEDUP_MS) continue;
    return alert;
  }
  if (!dbStatus().configured) return null;
  const res = await dbSelectBy("sos_alerts", "client_alert_id", clientAlertId);
  if (!res.ok) return null;
  const alert = fromRow(res.row);
  if (alert.ownerId !== ownerId) return null;
  if (nowMs - Date.parse(alert.createdAt) > CLIENT_ALERT_DEDUP_MS) return null;
  return alert;
};

// Live alerts one guardian was notified about (D21 guardian poll).
// Memory scan over the ≤500 bounded alerts: same-instance only
// until the Supabase mirror is live (same caveat as get above), and
// self-cleaning — an evicted alert simply stops appearing. Live
// means delivered/acked OR failed: a failed alert's contacts never
// got the SOS, so its guardians may be the ONLY rescue path —
// hiding it from them would strand the victim. Only a closed alert
// leaves the list: its emergency is over, and a guardian polling it
// would rush to a dead pin.
const findAlertsForGuardian = (guardianId) => {
  if (typeof guardianId !== "string" || !guardianId) return [];
  const found = [];
  for (const alert of memory.values()) {
    if (alert.state !== "delivered" && alert.state !== "acked" && alert.state !== "failed") continue;
    if (!alert.guardians || !alert.guardians.responses || !alert.guardians.responses[guardianId]) continue;
    found.push(alert);
  }
  return found;
};

// Run-3 fix round 2 (12.3): account deletion wipes the in-memory
// rows too — Postgres rows alone are not enough, since get() reads
// memory first. Only rows owned by this user are dropped; returns
// the count removed. (DB rows are wiped separately by the route.)
const deleteByOwner = (ownerId) => {
  if (typeof ownerId !== "string" || !ownerId) return 0;
  let removed = 0;
  for (const a of [...memory.values()]) {
    if (a.ownerId === ownerId) {
      memory.delete(a.id);
      removed += 1;
    }
  }
  return removed;
};

// Retention purge (N-05, 2026-11-30): rounds the in-memory copy of
// closed/failed alerts older than alertDays to the 2 dp ~1.1 km
// cell — the same maths as retention.js _roundToCell. Postgres rows
// are rounded by retention.js; without this, a stale in-memory
// alert re-saved after the purge would re-upsert precise coords.
// Live states are never touched. Only rows whose rounded value
// actually changes are counted.
const roundStaleClosed = (alertDays, nowMs = Date.now()) => {
  const days = typeof alertDays === "number" && Number.isFinite(alertDays) && alertDays > 0 ? alertDays : 90;
  const cutoff = nowMs - days * 24 * 60 * 60 * 1000;
  let rounded = 0;
  for (const a of memory.values()) {
    if (a.state !== "closed" && a.state !== "failed") continue;
    const created = Date.parse(a.createdAt);
    if (Number.isNaN(created) || created >= cutoff) continue;
    const lat = typeof a.lat === "number" ? Math.round(a.lat * 100) / 100 : null;
    const lng = typeof a.lng === "number" ? Math.round(a.lng * 100) / 100 : null;
    if (lat === null || lng === null) continue;
    if (lat === a.lat && lng === a.lng) continue;
    a.lat = lat;
    a.lng = lng;
    rounded += 1;
  }
  return rounded;
};

module.exports = {
  save,
  get,
  toPublic,
  findAlertsForGuardian,
  findByClientAlertId,
  CLIENT_ALERT_DEDUP_MS,
  deleteByOwner,
  roundStaleClosed,
  MAX_ALERTS,
  // Test seams only.
  _clearMemory: () => memory.clear(),
  _size: () => memory.size,
  _has: (id) => memory.has(id),
};
