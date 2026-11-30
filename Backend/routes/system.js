// 🏠 System routes — status page + health check. No auth: these answer
// "is the service up" and carry no sensitive data. Rate-limited
// (generous): unauthenticated, so they must not be a free flood target.
const express = require("express");
const { systemLimiter, callbackLimiter } = require("../middleware/rateLimit");
const { requireUser } = require("../middleware/requireUser");
const { audit } = require("../services/audit");
const { verifyQstashSignature } = require("../services/qstash");
const { publicBaseUrl } = require("../services/delivery");

const router = express.Router();

// Admin gate, same pattern as routes/admin.js: JWT + ADMIN_USER_IDS
// env allowlist. Unset allowlist = nobody is admin (403). The ids
// live in the hosting dashboard, never in a client claim.
const adminIds = () =>
  (process.env.ADMIN_USER_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

// Retention day windows (both purge routes): integers 1–3650,
// default 90; anything else is null (the caller answers 400).
const parseDays = (v, fallback) => {
  if (v === undefined || v === null || v === "") return fallback;
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 3650 ? n : null;
};

// 🧹 RETENTION PURGE — POST /system/purge-retention
// (this router mounts at root, so the full path is spelled out here).
// Deletes/rounds location data older than the given retention
// windows, via services/retention.js (another workstream writes
// that module). Contract (exact):
//   purgeOldLocationData({ alertDays, journeyDays })
//     -> { alertsRounded, journeysDeleted }
// The module is required LAZILY inside the handler: it does not
// exist yet, and a top-level require would crash server startup.
// While it is absent this route answers 503 (honest "not ready",
// not a fake success). Body days are integers 1–3650, default
// 90/90; anything else is a 400. Every purge is audited.
router.post("/system/purge-retention", systemLimiter, requireUser, async (req, res) => {
  if (!adminIds().includes(req.user.id)) {
    audit("system.purge_denied", { userId: req.user.id, ip: req.ip });
    return res.status(403).json({ success: false, error: "Forbidden" });
  }
  const alertDays = parseDays(req.body?.alertDays, 90);
  const journeyDays = parseDays(req.body?.journeyDays, 90);
  if (alertDays === null || journeyDays === null) {
    return res.status(400).json({ success: false, error: "alertDays/journeyDays must be integers 1–3650" });
  }
  let retention;
  try {
    retention = require("../services/retention");
  } catch {
    return res.status(503).json({ success: false, error: "Retention module not installed yet" });
  }
  if (typeof retention.purgeOldLocationData !== "function") {
    return res.status(503).json({ success: false, error: "Retention module has no purgeOldLocationData" });
  }
  try {
    const result = await retention.purgeOldLocationData({ alertDays, journeyDays });
    audit("system.purge", {
      userId: req.user.id,
      ip: req.ip,
      meta: { alertDays, journeyDays, alertsRounded: result?.alertsRounded ?? null, journeysDeleted: result?.journeysDeleted ?? null },
    });
    res.json({ success: true, alertDays, journeyDays, ...result });
  } catch (err) {
    console.log("❌ Retention purge failed:", err.message);
    res.status(502).json({ success: false, error: "Retention purge failed" });
  }
});

// 🧹 RETENTION PURGE — QStash scheduled callback (N-05).
// POST /callbacks/purge-retention — the daily schedule (Upstash
// console → QStash → Schedules, cron `0 3 * * *`, POST, body {})
// calls this; it runs the same purgeOldLocationData as the manual
// admin route, with the same 90/30 defaults. Auth is the
// Upstash-Signature (M-08, same pattern as /escalate: a
// missing/invalid signature with keys configured is a 401; with
// keys absent the call proceeds with a loud warning, PARTIAL until
// the owner sets the keys) — QStash cannot carry a user JWT, so
// the ADMIN_USER_IDS gate of the manual route does not apply here.
// No HMAC body token exists for this job (nothing minted it), so
// the signature is the only auth — the route takes no ids, no
// contacts, and no coordinates from the body, so a forged call can
// at worst trigger an early purge of already-old rows.
router.post("/callbacks/purge-retention", callbackLimiter, async (req, res) => {
  const sig = await verifyQstashSignature(req, { path: "/callbacks/purge-retention", base: publicBaseUrl() });
  if (!sig.ok && !sig.skipped) {
    audit("system.purge_denied", { ip: req.ip, meta: { reason: sig.reason } });
    return res.status(401).json({ success: false, error: "Invalid QStash signature" });
  }
  const alertDays = parseDays(req.body?.alertDays, 90);
  const journeyDays = parseDays(req.body?.journeyDays, 90);
  if (alertDays === null || journeyDays === null) {
    return res.status(400).json({ success: false, error: "alertDays/journeyDays must be integers 1–3650" });
  }
  let retention;
  try {
    retention = require("../services/retention");
  } catch {
    return res.status(503).json({ success: false, error: "Retention module not installed yet" });
  }
  if (typeof retention.purgeOldLocationData !== "function") {
    return res.status(503).json({ success: false, error: "Retention module has no purgeOldLocationData" });
  }
  try {
    const result = await retention.purgeOldLocationData({ alertDays, journeyDays });
    audit("system.purge", {
      ip: req.ip,
      meta: { via: "qstash-schedule", alertDays, journeyDays, alertsRounded: result?.alertsRounded ?? null, journeysDeleted: result?.journeysDeleted ?? null, memoryAlertsRounded: result?.memoryAlertsRounded ?? null, memoryJourneysDeleted: result?.memoryJourneysDeleted ?? null },
    });
    res.json({ success: true, alertDays, journeyDays, ...result });
  } catch (err) {
    console.log("❌ Retention purge failed:", err.message);
    res.status(502).json({ success: false, error: "Retention purge failed" });
  }
});

// 🏠 ROOT — friendly status page (so the URL doesn't look broken).
// No endpoint map here: listing every route (incl. the debug one) is
// free reconnaissance.
router.get("/", systemLimiter, (req, res) => {
  res.json({
    service: "SafeLife AI — Emergency Backend",
    status: "online",
    time: new Date().toISOString(),
  });
});

// ❤️ HEALTH CHECK — "is the service up", nothing more. It used to
// report the channel/config state (L1): that told anyone probing
// which integrations are wired, whether API-key enforcement is on,
// and whether the database is configured — free reconnaissance and a
// config oracle. Uptime monitors only need up/down; anything deeper
// lives behind the API key.
router.get("/health", systemLimiter, (req, res) => {
  res.json({
    status: "OK",
    time: new Date().toISOString(),
  });
});

// 📱 APP VERSION (H18, force-update contract) — public, NO auth:
// the app checks this on launch to decide whether to force an
// update. Exact shape, nothing else:
//   { "minSupportedVersion": "<MIN_SUPPORTED_APP_VERSION or 1.0.0>",
//     "latestVersion": "<LATEST_APP_VERSION or = min>" }
// Env is read per request so a redeploy picks new values up with
// no code change. No auth, no user data, no config oracle —
// version numbers are public by design.
router.get("/version", systemLimiter, (req, res) => {
  const min = process.env.MIN_SUPPORTED_APP_VERSION || "1.0.0";
  res.json({
    minSupportedVersion: min,
    latestVersion: process.env.LATEST_APP_VERSION || min,
  });
});

module.exports = router;
