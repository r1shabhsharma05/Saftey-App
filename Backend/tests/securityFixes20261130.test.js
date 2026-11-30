// Security-fix guards — SafeLife 2026-11-30 backend hunt
// (N-02, M-04, M-05, M-07, M-08, M-09, M-11, L-01, L-05, L-06, M-20).
// Service-level tests run first (no HTTP); route-level tests use the
// real Express app over HTTP with fake JWTs, all channels unconfigured.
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
]) {
  delete process.env[v];
}

// --- M-20: scrypt code hashes ---

test("codeHash: scrypt round-trip; wrong code fails; legacy SHA-256 verifies once", () => {
  const { hashCode, verifyCodeHash } = require("../services/codeHash");
  const stored = hashCode("123456");
  assert.match(stored, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
  assert.deepEqual(verifyCodeHash("123456", stored), { match: true, legacy: false });
  assert.deepEqual(verifyCodeHash("654321", stored), { match: false, legacy: false });
  assert.deepEqual(verifyCodeHash("123456", "not-a-hash"), { match: false, legacy: false });
  // Legacy format: 64 hex chars + the per-code salt.
  const legacySalt = "aabbccddeeff00112233445566778899";
  const legacyHash = crypto
    .createHash("sha256")
    .update(`${legacySalt}:123456`)
    .digest("hex");
  assert.deepEqual(verifyCodeHash("123456", legacyHash, legacySalt), { match: true, legacy: true });
  // legacy:true marks the FORMAT attempted, not a successful match.
  assert.deepEqual(verifyCodeHash("000000", legacyHash, legacySalt), { match: false, legacy: true });
});

// --- N-02 daily cap (strikes store) ---

test("daily SOS cap: 50/day/user, then denied; reset clears it", () => {
  const { checkDailyCap, _reset, DAILY_SOS_CAP, DAILY_BATTERY_CAP } = require("../services/strikes");
  assert.equal(DAILY_SOS_CAP, 50, "cap sits above the 30/15min burst the suite encodes");
  assert.equal(DAILY_BATTERY_CAP, 10);
  _reset();
  const actor = `user:cap-test-${Date.now()}`;
  for (let i = 0; i < 50; i++) assert.equal(checkDailyCap(actor, DAILY_SOS_CAP).allowed, true);
  assert.equal(checkDailyCap(actor, DAILY_SOS_CAP).allowed, false);
  _reset();
  assert.equal(checkDailyCap(actor, DAILY_SOS_CAP).allowed, true);
  _reset();
});

// --- N-02 stored-contacts filter (faked DB transport) ---

test("filterStoredContacts: keeps stored numbers, drops the rest, fail-opens when the DB is down", async () => {
  const { _setDbTransport } = require("../services/supabaseDb");
  const { filterStoredContacts } = require("../services/delivery");
  const OLD_URL = process.env.SUPABASE_URL;
  const OLD_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";
  try {
    _setDbTransport(async (call) => {
      assert.ok(call.url.includes("emergency_contacts"), "reads the emergency_contacts table");
      return { data: [{ phone: "+919999999999" }, { phone: "+91 88888 88888" }] };
    });
    const res = await filterStoredContacts("user-1", [
      { name: "Asha", phone: "+919999999999" },
      { name: "Ravi", phone: "+918888888888" },
      { name: "Stranger", phone: "+917777777777" },
      { name: "PushOnly", phone: "", pushToken: "ExponentPushToken[x]" },
    ]);
    assert.equal(res.verified, true);
    assert.equal(res.dropped, 2, "stranger + pushToken-only drop");
    assert.deepEqual(res.contacts.map((c) => c.phone), ["+919999999999", "+918888888888"]);
  } finally {
    _setDbTransport(null);
    if (OLD_URL !== undefined) process.env.SUPABASE_URL = OLD_URL;
    else delete process.env.SUPABASE_URL;
    if (OLD_KEY !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = OLD_KEY;
    else delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  }
  // DB unconfigured: fail OPEN (SOS must never be silenced by infra).
  const open = await filterStoredContacts("user-1", [{ phone: "+917777777777" }]);
  assert.equal(open.verified, false);
  assert.equal(open.contacts.length, 1);
});

// --- M-11 dedup store ---

test("findByClientAlertId: same owner finds it, other owner does not, 24 h expiry", async () => {
  const alertStore = require("../services/alertStore");
  const { createAlert } = require("../services/alertLifecycle");
  const clientAlertId = crypto.randomUUID();
  const alert = createAlert({ contactsCount: 0, ownerId: "owner-1", clientAlertId });
  alertStore.save(alert);
  assert.equal((await alertStore.findByClientAlertId("owner-1", clientAlertId))?.id, alert.id);
  assert.equal(await alertStore.findByClientAlertId("owner-2", clientAlertId), null);
  assert.equal(await alertStore.findByClientAlertId("owner-1", crypto.randomUUID()), null);
  assert.equal(
    await alertStore.findByClientAlertId("owner-1", clientAlertId, { nowMs: Date.now() + 25 * 60 * 60 * 1000 }),
    null,
    "older than 24 h is not a duplicate"
  );
});

// --- M-08 QStash signature (hand-built JWT, no library) ---

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const signQstashJwt = ({ key, body, sub, expOffsetSec = 60 }) => {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payload = b64url(
    JSON.stringify({
      iss: "Upstash",
      sub,
      iat: now,
      nbf: now,
      exp: now + expOffsetSec,
      body: b64url(crypto.createHash("sha256").update(JSON.stringify(body)).digest()),
    })
  );
  const sig = crypto.createHmac("sha256", key).update(`${header}.${payload}`).digest();
  return `${header}.${payload}.${b64url(sig)}`;
};

test("verifyQstashSignature: valid JWT passes, tampered body fails, missing key skips", () => {
  const { verifyQstashSignature, _resetSigningWarning } = require("../services/qstash");
  const body = { alertId: "a1", step: 1, token: "tok" };
  const base = "https://example.invalid";
  const key = "signing-key-1";
  const prevCurrent = process.env.QSTASH_CURRENT_SIGNING_KEY;
  const prevNext = process.env.QSTASH_NEXT_SIGNING_KEY;
  try {
    process.env.QSTASH_CURRENT_SIGNING_KEY = key;
    delete process.env.QSTASH_NEXT_SIGNING_KEY;
    const good = signQstashJwt({ key, body, sub: `${base}/escalate` });
    assert.deepEqual(verifyQstashSignature({ headers: { "upstash-signature": good }, body }, { path: "/escalate", base }), {
      ok: true,
      skipped: false,
      reason: null,
    });
    // Tampered body: the JWT's body claim no longer matches.
    assert.equal(
      verifyQstashSignature({ headers: { "upstash-signature": good }, body: { ...body, step: 2 } }, { path: "/escalate", base }).ok,
      false
    );
    // Wrong sub (another endpoint's delivery replayed here).
    const wrongSub = signQstashJwt({ key, body, sub: `${base}/delivery-retry` });
    assert.equal(
      verifyQstashSignature({ headers: { "upstash-signature": wrongSub }, body }, { path: "/escalate", base }).ok,
      false
    );
    // Expired.
    const expired = signQstashJwt({ key, body, sub: `${base}/escalate`, expOffsetSec: -60 });
    assert.equal(
      verifyQstashSignature({ headers: { "upstash-signature": expired }, body }, { path: "/escalate", base }).ok,
      false
    );
    // Missing signature while keys are configured → fail closed.
    assert.deepEqual(
      verifyQstashSignature({ headers: {}, body }, { path: "/escalate", base }).reason,
      "missing-signature"
    );
    // No keys at all → skipped (PARTIAL), never a silent pass.
    delete process.env.QSTASH_CURRENT_SIGNING_KEY;
    _resetSigningWarning();
    const skipped = verifyQstashSignature({ headers: {}, body }, { path: "/escalate", base });
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.ok, true);
  } finally {
    if (prevCurrent !== undefined) process.env.QSTASH_CURRENT_SIGNING_KEY = prevCurrent;
    else delete process.env.QSTASH_CURRENT_SIGNING_KEY;
    if (prevNext !== undefined) process.env.QSTASH_NEXT_SIGNING_KEY = prevNext;
    else delete process.env.QSTASH_NEXT_SIGNING_KEY;
    _resetSigningWarning();
  }
});

// --- M-07 vault caps ---

test("evidenceVault: 100-chunk cap, unknown-size cap 10, 60 s cache", async () => {
  const evidenceStore = require("../services/evidenceStore");
  const { verifyAlert, _setStorageDownload, _clearVaultCache } = require("../services/evidenceVault");
  const OLD_URL = process.env.SUPABASE_URL;
  const OLD_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";
  let downloads = 0;
  _setStorageDownload(async () => {
    downloads++;
    return { ok: true, bytes: Buffer.from("chunk-bytes") };
  });
  try {
    evidenceStore._clearMemory();
    _clearVaultCache();
    const alertId = "vault-cap-alert";
    for (let i = 0; i < 105; i++) {
      evidenceStore.register(alertId, { kind: "audio", index: i, storagePath: `evidence/${alertId}/${i}.bin`, bytes: 11, mime: "audio/webm" });
    }
    const vault = await verifyAlert(alertId);
    assert.equal(vault.totalChunks, 105);
    assert.equal(vault.verifiedChunks, 100);
    assert.equal(vault.truncated, true);
    assert.equal(vault.reason, "chunk_cap_exceeded");
    assert.equal(vault.ok, false);
    assert.equal(vault.skipped.length, 5);
    assert.equal(downloads, 100, "the 5 skipped chunks are never downloaded");
    // Second verify inside the TTL reuses the cache: no more downloads.
    await verifyAlert(alertId);
    assert.equal(downloads, 100);
    // Unknown-size chunk anywhere → the hard 10 cap for that call.
    const alertId2 = "vault-unknown-alert";
    for (let i = 0; i < 20; i++) {
      evidenceStore.register(alertId2, { kind: "audio", index: i, storagePath: `evidence/${alertId2}/${i}.bin`, bytes: i === 0 ? undefined : 11, mime: "audio/webm" });
    }
    const vault2 = await verifyAlert(alertId2);
    assert.equal(vault2.verifiedChunks, 10);
    assert.equal(vault2.truncated, true);
    assert.equal(vault2.reason, "chunk_cap_exceeded");
  } finally {
    _setStorageDownload(null);
    _clearVaultCache();
    evidenceStore._clearMemory();
    if (OLD_URL !== undefined) process.env.SUPABASE_URL = OLD_URL;
    else delete process.env.SUPABASE_URL;
    if (OLD_KEY !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = OLD_KEY;
    else delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  }
});

// --- Route-level: real app, fake JWTs, two users ---

const app = require("../server");
const { setupJwtAuth, teardownJwtAuth, bearer } = require("./jwtAuth");
setupJwtAuth({
  "test-token": { id: "test-user", email: "test@example.com" },
  "other-token": { id: "other-user", email: "other@example.com" },
});
const alertStore = require("../services/alertStore");
const { createAlert, transition } = require("../services/alertLifecycle");
const { escalationToken } = require("../services/escalation");
const { viewToken } = require("../services/alertView");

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

const post = (path, body, token = "test-token") =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: bearer(token) },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

const SOS = { lat: 28.6139, lng: 77.209, contacts: [] };

test("M-11 route: second POST with the same clientAlertId returns the existing alert", async () => {
  const clientAlertId = crypto.randomUUID();
  const first = await post("/alert", { ...SOS, clientAlertId });
  assert.equal(first.status, 502, "channels down — alert still created");
  const second = await post("/alert", { ...SOS, clientAlertId });
  assert.equal(second.status, 200);
  assert.equal(second.body.duplicate, true);
  assert.equal(second.body.alertId, first.body.alertId);
  const other = await post("/alert", { ...SOS, clientAlertId: crypto.randomUUID() });
  assert.equal(other.status, 502);
  assert.notEqual(other.body.alertId, first.body.alertId);
  const junk = await post("/alert", { ...SOS, clientAlertId: "not-a-uuid" });
  assert.equal(junk.status, 502, "a non-UUID id is ignored, never 400s the SOS");
});

test("L-01 route: owner may ack anonymously, a stranger JWT may not, a contact JWT may", async () => {
  const sos = await post("/alert", {
    ...SOS,
    contacts: [
      { name: "Asha", phone: "+919999999999" },
      { name: "Ravi", phone: "+918888888888" },
    ],
  });
  assert.equal(sos.status, 502);
  const alert = await alertStore.get(sos.body.alertId);
  transition(alert, "dispatching");
  transition(alert, "delivered");
  alertStore.save(alert);
  const ack = (body, token) => post(`/alert/${alert.id}/ack`, body, token);
  const ownerAnon = await ack({}, "test-token");
  assert.equal(ownerAnon.status, 200, "the owner may ack (anonymous slot)");
  const strangerAnon = await ack({}, "other-token");
  assert.equal(strangerAnon.status, 403, "any valid JWT is not enough");
  const contact = await ack({ phone: "+919999999999" }, "other-token");
  assert.equal(contact.status, 200, "a JWT holder who IS a contact may ack");
  assert.equal(contact.body.ackCount, 1);
});

test("M-09 route: the alert owner cannot accept as a guardian; the guardian can", async () => {
  const guardianStore = require("../services/guardianStore");
  const { newGuardianAlertState, recordNotification } = require("../services/guardianAlert");
  const guardian = {
    id: "g-m09",
    userId: "other-user",
    name: "Asha",
    phone: "+919876543210",
    role: "family",
    state: "verified",
    available: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  guardianStore.save(guardian);
  const alert = createAlert({ contactsCount: 0, ownerId: "test-user" });
  alert.guardians = newGuardianAlertState();
  recordNotification(alert.guardians, { guardianId: "g-m09", name: "Asha", role: "family", distanceKm: 0.5, score: 0.9, nowMs: Date.now() });
  transition(alert, "dispatching");
  transition(alert, "delivered");
  alertStore.save(alert);
  const asOwner = await post(`/alert/${alert.id}/guardian/g-m09/accept`, {}, "test-token");
  assert.equal(asOwner.status, 403, "the victim is not the responder");
  const asGuardian = await post(`/alert/${alert.id}/guardian/g-m09/accept`, {}, "other-token");
  assert.equal(asGuardian.status, 200);
  assert.equal(asGuardian.body.state, "accepted");
});

test("M-08 route: /escalate 401s without Upstash-Signature while keys are set, 200s with a valid one", async () => {
  const alert = createAlert({ contactsCount: 2, ownerId: "test-user" });
  transition(alert, "dispatching");
  transition(alert, "delivered");
  alert.sosMessage = "🚨 SOS test message";
  alert.sosContacts = [{ phone: "+919999999999" }];
  alert.delivery = [
    { channel: "telegram", state: "delivered", sent: 1, failed: 0, attempts: 1 },
    { channel: "sms", state: "failed", sent: 0, failed: 1, attempts: 1, reason: "channel-not-configured" },
    { channel: "whatsapp", state: "failed", sent: 0, failed: 1, attempts: 1, reason: "channel-not-configured" },
    { channel: "push", state: "failed", sent: 0, failed: 1, attempts: 1, reason: "channel-not-configured" },
  ];
  alertStore.save(alert);
  const body = { alertId: alert.id, step: 1, token: escalationToken(alert.id, 1) };
  const prevKey = process.env.QSTASH_CURRENT_SIGNING_KEY;
  process.env.QSTASH_CURRENT_SIGNING_KEY = "route-test-signing-key";
  try {
    const noSig = await fetch(`${base}/escalate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(noSig.status, 401);
    assert.match((await noSig.json()).error, /QStash signature/);
    const sig = signQstashJwt({ key: "route-test-signing-key", body, sub: "https://example.invalid/escalate" });
    const good = await fetch(`${base}/escalate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Upstash-Signature": sig },
      body: JSON.stringify(body),
    });
    assert.equal(good.status, 200);
    assert.equal((await good.json()).success, true);
  } finally {
    if (prevKey !== undefined) process.env.QSTASH_CURRENT_SIGNING_KEY = prevKey;
    else delete process.env.QSTASH_CURRENT_SIGNING_KEY;
  }
});

test("M-04 route: strike-blocked user gets 403 on /battery-alert", async () => {
  const { recordStrike, isBlocked, _reset } = require("../services/strikes");
  _reset();
  assert.equal(isBlocked("user:test-user"), false);
  recordStrike("user:test-user", "test");
  recordStrike("user:test-user", "test");
  recordStrike("user:test-user", "test");
  assert.equal(isBlocked("user:test-user"), true);
  const res = await post("/battery-alert", { ...SOS, kind: "low", battery: 15, contacts: [] });
  assert.equal(res.status, 403);
  _reset();
});

test("purge-retention: non-admin 403; admin 200 with the retention counts", async () => {
  const prevAdmins = process.env.ADMIN_USER_IDS;
  process.env.ADMIN_USER_IDS = "test-user";
  try {
    const denied = await post("/system/purge-retention", { alertDays: 90, journeyDays: 90 }, "other-token");
    assert.equal(denied.status, 403);
    const ok = await post("/system/purge-retention", { alertDays: 30, journeyDays: 60 }, "test-token");
    assert.equal(ok.status, 200);
    assert.equal(ok.body.success, true);
    assert.equal(ok.body.alertDays, 30);
    assert.equal(ok.body.journeyDays, 60);
    // Supabase unconfigured in this file: the purge is a no-op that
    // reports zeros instead of failing.
    assert.equal(ok.body.alertsRounded, 0);
    assert.equal(ok.body.journeysDeleted, 0);
    const bad = await post("/system/purge-retention", { alertDays: 0 }, "test-token");
    assert.equal(bad.status, 400);
  } finally {
    if (prevAdmins !== undefined) process.env.ADMIN_USER_IDS = prevAdmins;
    else delete process.env.ADMIN_USER_IDS;
  }
});

// --- Backend CSP: API-only (view pages keep their own per-response CSP) ---

test("backend CSP: JSON routes carry a strict CSP", async () => {
  const res = await fetch(`${base}/health`);
  assert.equal(res.status, 200);
  const csp = res.headers.get("content-security-policy");
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /base-uri 'none'/);
});
