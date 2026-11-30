// Retention purge — SafeLife 2026-11-30 owner-steps round (N-05).
// Memory seams (alertStore.roundStaleClosed,
// journeyStore.deleteStaleFinished), the Postgres+memory purge in
// retention.js, and the QStash scheduled callback
// POST /callbacks/purge-retention. Route-level tests use the real
// Express app over HTTP; Supabase stays unconfigured.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");

process.env.API_SECRET = "test-api-secret";
process.env.PUBLIC_BASE_URL = "https://example.invalid";
for (const v of [
  "TELEGRAM_BOT_TOKEN",
  "TELEGRAM_CHAT_IDS",
  "HTTPSMS_API_KEY",
  "HTTPSMS_FROM",
  "WHATSAPP_ACCESS_TOKEN",
  "WHATSAPP_PHONE_NUMBER_ID",
  "WHATSAPP_TEMPLATE_NAME",
  "FCM_PROJECT_ID",
  "FCM_CLIENT_EMAIL",
  "FCM_PRIVATE_KEY",
  "BOLNA_API_KEY",
  "BOLNA_AGENT_ID",
  "QSTASH_TOKEN",
  "UPSTASH_REDIS_REST_URL",
  "UPSTASH_REDIS_REST_TOKEN",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "VERCEL_URL",
  "QSTASH_CURRENT_SIGNING_KEY",
  "QSTASH_NEXT_SIGNING_KEY",
]) {
  delete process.env[v];
}

const app = require("../server");
const { setupJwtAuth, teardownJwtAuth, bearer } = require("./jwtAuth");
setupJwtAuth({
  "test-token": { id: "test-user", email: "test@example.com" },
});
const alertStore = require("../services/alertStore");
const journeyStore = require("../services/journeyStore");
const { purgeOldLocationData } = require("../services/retention");

let server;
let base;
before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  teardownJwtAuth();
});

const post = (path, body, headers = {}) =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

const daysAgo = (n) => new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString();

// --- Memory seams ---

test("alertStore.roundStaleClosed: only closed/failed + old alerts are rounded", () => {
  alertStore._clearMemory();
  try {
    alertStore.save({ id: "old-closed", state: "closed", lat: 28.61391, lng: 77.20901, createdAt: daysAgo(100) });
    alertStore.save({ id: "recent-closed", state: "closed", lat: 28.61391, lng: 77.20901, createdAt: daysAgo(1) });
    alertStore.save({ id: "old-live", state: "created", lat: 28.61391, lng: 77.20901, createdAt: daysAgo(100) });
    alertStore.save({ id: "old-failed-rounded", state: "failed", lat: 28.61, lng: 77.21, createdAt: daysAgo(100) });
    assert.equal(alertStore.roundStaleClosed(90), 1);
    // The one rounded row now sits on the 2 dp cell.
    assert.equal(alertStore._has("old-closed"), true);
    // Re-running is a no-op: nothing left to round.
    assert.equal(alertStore.roundStaleClosed(90), 0);
  } finally {
    alertStore._clearMemory();
  }
});

test("journeyStore.deleteStaleFinished: only finished + old journeys are dropped", () => {
  journeyStore._clearMemory();
  try {
    journeyStore.save({ id: "old-arrived", state: "arrived", createdAt: daysAgo(40) });
    journeyStore.save({ id: "old-cancelled", state: "cancelled", createdAt: daysAgo(40) });
    journeyStore.save({ id: "old-active", state: "active", createdAt: daysAgo(40) });
    journeyStore.save({ id: "recent-arrived", state: "arrived", createdAt: daysAgo(1) });
    assert.equal(journeyStore.deleteStaleFinished(30), 2);
    assert.equal(journeyStore._has("old-arrived"), false);
    assert.equal(journeyStore._has("old-cancelled"), false);
    assert.equal(journeyStore._has("old-active"), true);
    assert.equal(journeyStore._has("recent-arrived"), true);
  } finally {
    journeyStore._clearMemory();
  }
});

test("purgeOldLocationData: memory purge runs even with Postgres unconfigured", async () => {
  alertStore._clearMemory();
  journeyStore._clearMemory();
  try {
    alertStore.save({ id: "purge-closed", state: "closed", lat: 28.61391, lng: 77.20901, createdAt: daysAgo(100) });
    journeyStore.save({ id: "purge-arrived", state: "arrived", createdAt: daysAgo(40) });
    const result = await purgeOldLocationData({ alertDays: 90, journeyDays: 30 });
    assert.equal(result.alertsRounded, 0, "no Postgres configured");
    assert.equal(result.journeysDeleted, 0, "no Postgres configured");
    assert.equal(result.memoryAlertsRounded, 1);
    assert.equal(result.memoryJourneysDeleted, 1);
    assert.equal(journeyStore._has("purge-arrived"), false);
  } finally {
    alertStore._clearMemory();
    journeyStore._clearMemory();
  }
});

// --- QStash callback route ---

test("purge callback: signing keys unset → skipped, 200 with counts", async () => {
  const res = await post("/callbacks/purge-retention", {});
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.alertDays, 90);
  assert.equal(res.body.journeyDays, 90, "route default is 90/90, same as the manual route");
  assert.equal(res.body.alertsRounded, 0);
  assert.equal(res.body.memoryAlertsRounded, 0);
});

test("purge callback: keys set + missing signature → 401; bad days → 400", async () => {
  process.env.QSTASH_CURRENT_SIGNING_KEY = "test-current-key";
  try {
    const noSig = await post("/callbacks/purge-retention", {});
    assert.equal(noSig.status, 401);
    const badSig = await post("/callbacks/purge-retention", {}, { "Upstash-Signature": "bad.bad.bad" });
    assert.equal(badSig.status, 401);
  } finally {
    delete process.env.QSTASH_CURRENT_SIGNING_KEY;
  }
  const badDays = await post("/callbacks/purge-retention", { alertDays: 0 });
  assert.equal(badDays.status, 400);
});

// Minimal Upstash-Signature JWT builder (test-only): HS256 over
// header.payload, body claim = base64url(sha256(raw body)).
const b64url = (buf) =>
  Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const signQstash = (key, bodyObj) => {
  const body = JSON.stringify(bodyObj);
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(
    JSON.stringify({
      iss: "Upstash",
      sub: "https://example.invalid/callbacks/purge-retention",
      exp: now + 300,
      nbf: now - 10,
      iat: now,
      body: b64url(crypto.createHash("sha256").update(body, "utf8").digest()),
    })
  );
  const sig = b64url(crypto.createHmac("sha256", key).update(`${header}.${payload}`).digest());
  return `${header}.${payload}.${sig}`;
};

test("purge callback: keys set + valid signature → 200", async () => {
  process.env.QSTASH_CURRENT_SIGNING_KEY = "test-current-key";
  try {
    const jwt = signQstash("test-current-key", {});
    const res = await post("/callbacks/purge-retention", {}, { "Upstash-Signature": jwt });
    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
  } finally {
    delete process.env.QSTASH_CURRENT_SIGNING_KEY;
  }
});
