// 🔑 POST /auth/login/legacy tests (H2, 30 Nov).
// One-time migration login for pre-derived-email accounts: the
// server resolves the phone to a legacy real-email auth account,
// verifies the password via GoTrue's token endpoint, migrates the
// auth user to the derived email, and returns a session. Every
// failure is ONE generic 400 — the endpoint must never leak whether
// a legacy account exists. Real Express app over HTTP; PostgREST +
// Auth REST transports are faked in-process. No network.
const test = require("node:test");
const { before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");

const { _setDbTransport } = require("../services/supabaseDb");
const { _setAuthTransport } = require("../services/supabaseAuth");

const OLD_URL = process.env.SUPABASE_URL;
const OLD_ANON = process.env.SUPABASE_ANON_KEY;
const OLD_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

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
  "PUBLIC_BASE_URL",
  "VERCEL_URL",
  "TURNSTILE_SECRET_KEY",
]) {
  delete process.env[v];
}

const app = require("../server");

const PLAIN = { "Content-Type": "application/json" };
const GENERIC = "Invalid phone number or password";
// The legacy account: registered under a real email before the
// derived-email flow. Correct password is "correct-horse".
const LEGACY_PHONE = "+919876543300";
const LEGACY_EMAIL = "legacy@example.com";
const LEGACY_USER_ID = "legacy-user-1";

let server;
let base;
let dbCalls;
let profileRows;
let authCalls;
// "ok" | "wrong-password" | "migrate-fails"
let authMode;

before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  _setDbTransport(null);
  _setAuthTransport(null);
  if (OLD_URL === undefined) delete process.env.SUPABASE_URL;
  else process.env.SUPABASE_URL = OLD_URL;
  if (OLD_ANON === undefined) delete process.env.SUPABASE_ANON_KEY;
  else process.env.SUPABASE_ANON_KEY = OLD_ANON;
  if (OLD_KEY === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  else process.env.SUPABASE_SERVICE_ROLE_KEY = OLD_KEY;
});
beforeEach(() => {
  process.env.SUPABASE_URL = "https://example.supabase.co";
  process.env.SUPABASE_ANON_KEY = "anon-key";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";
  dbCalls = [];
  profileRows = [];
  authCalls = [];
  authMode = "ok";
  _setDbTransport(async (call) => {
    dbCalls.push(call);
    if (call.method === "GET" && call.url.includes("/profiles?")) return { data: profileRows };
    if (call.method === "GET") return { data: [] };
    return { data: null };
  });
  _setAuthTransport(async (call) => {
    authCalls.push(call);
    if (call.url.includes("/auth/v1/token?grant_type=password")) {
      if (authMode === "wrong-password" || call.body?.password !== "correct-horse") {
        return { status: 400, data: { error: "Invalid login credentials" } };
      }
      return {
        status: 200,
        data: {
          access_token: "legacy-access-token",
          refresh_token: "legacy-refresh-token",
          user: { id: LEGACY_USER_ID, email: LEGACY_EMAIL },
        },
      };
    }
    if (call.method === "PUT" && call.url.includes("/auth/v1/admin/users/")) {
      return authMode === "migrate-fails" ? { status: 500, data: {} } : { status: 200, data: {} };
    }
    return { status: 200, data: {} };
  });
});

const post = (path, body, headers = PLAIN) =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

const tokenCalls = () => authCalls.filter((c) => c.url.includes("/auth/v1/token"));
const migratePuts = () =>
  authCalls.filter((c) => c.method === "PUT" && c.url.includes("/auth/v1/admin/users/"));

test("POST /auth/login/legacy: unknown phone → 400 generic, token endpoint never called", async () => {
  profileRows = [];
  const res = await post("/auth/login/legacy", { phone: "+919876543301", password: "whatever123" });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, GENERIC);
  assert.equal(tokenCalls().length, 0);
  assert.equal(migratePuts().length, 0);
});

test("POST /auth/login/legacy: derived-email account → 400 generic, nothing to migrate", async () => {
  profileRows = [{ id: "user-9", phone: "+919876543302", email: "919876543302@phone.safelife.app" }];
  const res = await post("/auth/login/legacy", { phone: "+919876543302", password: "whatever123" });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, GENERIC);
  assert.equal(tokenCalls().length, 0);
});

test("POST /auth/login/legacy: legacy account + wrong password → 400 generic, no migration", async () => {
  profileRows = [{ id: LEGACY_USER_ID, phone: LEGACY_PHONE, email: LEGACY_EMAIL }];
  authMode = "wrong-password";
  const res = await post("/auth/login/legacy", { phone: LEGACY_PHONE, password: "nope-nope-nope" });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, GENERIC);
  assert.equal(tokenCalls().length, 1);
  assert.equal(migratePuts().length, 0);
});

test("POST /auth/login/legacy: legacy account + correct password → 200 session, email migrated to derived", async () => {
  profileRows = [{ id: LEGACY_USER_ID, phone: LEGACY_PHONE, email: LEGACY_EMAIL }];
  const res = await post("/auth/login/legacy", { phone: LEGACY_PHONE, password: "correct-horse" });
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.accessToken, "legacy-access-token");
  assert.equal(res.body.refreshToken, "legacy-refresh-token");
  assert.equal(res.body.user.id, LEGACY_USER_ID);
  // The migration PUT moves the auth user to the derived email and
  // keeps the account confirmed; the password is untouched (no
  // password in the PUT body at all).
  const puts = migratePuts();
  assert.equal(puts.length, 1);
  assert.ok(puts[0].url.includes(`/auth/v1/admin/users/${LEGACY_USER_ID}`));
  assert.equal(puts[0].body.email, "919876543300@phone.safelife.app");
  assert.equal(puts[0].body.email_confirm, true);
  assert.equal(puts[0].body.password, undefined);
});

test("POST /auth/login/legacy: migration PUT fails → 502, no session", async () => {
  profileRows = [{ id: LEGACY_USER_ID, phone: LEGACY_PHONE, email: LEGACY_EMAIL }];
  authMode = "migrate-fails";
  const res = await post("/auth/login/legacy", { phone: LEGACY_PHONE, password: "correct-horse" });
  assert.equal(res.status, 502);
  assert.equal(res.body.accessToken, undefined);
});

test("POST /auth/login/legacy: invalid phone / missing password → 400 generic", async () => {
  assert.equal((await post("/auth/login/legacy", { phone: "junk", password: "x" })).status, 400);
  assert.equal(
    (await post("/auth/login/legacy", { phone: "+919876543303" })).status,
    400
  );
});
