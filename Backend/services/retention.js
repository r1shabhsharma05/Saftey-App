// 🧹 Location retention purge — SafeLife hunt N-05 (High).
//
// WHY: precise SOS/journey coordinates were stored indefinitely
// (sos_alerts.lat/lng, journeys origin/dest/last + full OSRM route
// polyline), while the privacy story said location lives only as a
// ~1.1 km cell. The cell is real but applies only to the anonymised
// feature_events log (services/featureLog.js). This module is the
// retention half of the fix: old precise coords are coarsened or
// deleted on a schedule. It is wired by another workstream to
// POST /system/purge-retention against this exact signature.
//
// Rules (deliberate, not accidental):
// - Alerts: only state closed/failed AND older than alertDays are
//   rounded to the 2 dp cell (Math.round(x*100)/100, same maths as
//   featureLog.js). Live states (created/dispatching/delivered/
//   acked) are NEVER rounded — rounding a live SOS would break
//   rescue. sos_alerts carries no route polyline (that lives on
//   journeys), so there is nothing else to drop per alert.
// - Journeys: only finished trips (arrived/cancelled) older than
//   journeyDays are deleted, row + route polyline together. An
//   'active' journey is never deleted by retention — it may be a
//   trip planned weeks ahead, and journeyStore.js already forbids
//   evicting a live journey (M7). It ages out once it finishes.
// - Never throws, never blocks an SOS (same degradation rule as
//   supabaseDb.js): unconfigured DB → honest zero counts; a failed
//   call logs and the purge returns what it managed.
// - Only rows whose rounded value actually changes are PATCHed and
//   counted, so re-running the purge is a no-op, not churn.
// - In-memory copies ARE purged here too, first: alertStore
//   .roundStaleClosed / journeyStore.deleteStaleFinished (same
//   rules as the Postgres pass) run before any Postgres work, so a
//   stale in-memory alert re-saved after the purge cannot
//   re-upsert precise coords. This runs even when Postgres is
//   unconfigured — the instance's own memory is always local.
const axios = require("axios");

const DEFAULT_ALERT_DAYS = 90;
const DEFAULT_JOURNEY_DAYS = 30;
const PAGE_SIZE = 1000;
const TIMEOUT_MS = 5000;

// Same 2 dp cell as featureLog.js coarseCell (~1.1 km grid).
const roundToCell = (value) => {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.round(value * 100) / 100;
};

const getConfig = () => ({
  url: (process.env.SUPABASE_URL || "").replace(/\/$/, ""),
  key: process.env.SUPABASE_SERVICE_ROLE_KEY || "",
});

const headers = (key) => ({
  apikey: key,
  Authorization: `Bearer ${key}`,
  "Content-Type": "application/json",
});

const cutoffIso = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

// Days must be a positive finite number; anything else falls back
// to the default instead of purging on a nonsense window.
const validDays = (value, fallback) =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;

const purgeOldAlerts = async (url, key, alertDays) => {
  const cutoff = cutoffIso(alertDays);
  let rounded = 0;
  let offset = 0;
  for (;;) {
    let rows;
    try {
      const { data } = await axios({
        method: "GET",
        url:
          `${url}/rest/v1/sos_alerts` +
          `?select=id,lat,lng&state=in.(closed,failed)` +
          `&created_at=lt.${encodeURIComponent(cutoff)}` +
          `&order=created_at.asc&limit=${PAGE_SIZE}&offset=${offset}`,
        headers: headers(key),
        timeout: TIMEOUT_MS,
      });
      rows = Array.isArray(data) ? data : [];
    } catch (err) {
      console.log(`❌ Retention alert scan failed:`, err.message);
      return rounded;
    }
    for (const row of rows) {
      const lat = roundToCell(row.lat);
      const lng = roundToCell(row.lng);
      if (lat === null || lng === null) continue;
      if (lat === row.lat && lng === row.lng) continue;
      try {
        await axios({
          method: "PATCH",
          url: `${url}/rest/v1/sos_alerts?id=eq.${encodeURIComponent(row.id)}`,
          headers: { ...headers(key), Prefer: "return=minimal" },
          data: { lat, lng },
          timeout: TIMEOUT_MS,
        });
        rounded += 1;
      } catch (err) {
        console.log(`❌ Retention alert round ${row.id} failed:`, err.message);
      }
    }
    if (rows.length < PAGE_SIZE) break;
    offset += rows.length;
  }
  return rounded;
};

const purgeOldJourneys = async (url, key, journeyDays) => {
  const cutoff = cutoffIso(journeyDays);
  try {
    const { data } = await axios({
      method: "DELETE",
      url:
        `${url}/rest/v1/journeys` +
        `?state=in.(arrived,cancelled)` +
        `&created_at=lt.${encodeURIComponent(cutoff)}`,
      headers: { ...headers(key), Prefer: "return=representation" },
      timeout: TIMEOUT_MS,
    });
    return Array.isArray(data) ? data.length : 0;
  } catch (err) {
    console.log(`❌ Retention journey purge failed:`, err.message);
    return 0;
  }
};

const purgeOldLocationData = async ({ alertDays, journeyDays } = {}) => {
  // Memory first, always: the instance's own Map is purged even
  // when Postgres is unconfigured, and before any Postgres work —
  // a stale in-memory alert re-saved after the purge must never
  // re-upsert precise coords (N-05). Lazy requires: the stores
  // never require this module, so there is no cycle.
  let memoryAlertsRounded = 0;
  let memoryJourneysDeleted = 0;
  try {
    const alertStore = require("./alertStore");
    if (typeof alertStore.roundStaleClosed === "function") {
      memoryAlertsRounded = alertStore.roundStaleClosed(validDays(alertDays, DEFAULT_ALERT_DAYS));
    }
  } catch (err) {
    console.log(`❌ Retention memory alert purge failed:`, err.message);
  }
  try {
    const journeyStore = require("./journeyStore");
    if (typeof journeyStore.deleteStaleFinished === "function") {
      memoryJourneysDeleted = journeyStore.deleteStaleFinished(validDays(journeyDays, DEFAULT_JOURNEY_DAYS));
    }
  } catch (err) {
    console.log(`❌ Retention memory journey purge failed:`, err.message);
  }
  const { url, key } = getConfig();
  if (!url || !key) return { alertsRounded: 0, journeysDeleted: 0, memoryAlertsRounded, memoryJourneysDeleted };
  const alertsRounded = await purgeOldAlerts(url, key, validDays(alertDays, DEFAULT_ALERT_DAYS));
  const journeysDeleted = await purgeOldJourneys(url, key, validDays(journeyDays, DEFAULT_JOURNEY_DAYS));
  return { alertsRounded, journeysDeleted, memoryAlertsRounded, memoryJourneysDeleted };
};

module.exports = {
  purgeOldLocationData,
  // Test seams only.
  _roundToCell: roundToCell,
  _validDays: validDays,
};
