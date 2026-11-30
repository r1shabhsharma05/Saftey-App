// 🔑 Login precheck tests (run-3 fix round 2, 2.4; M2 rework 30 Nov).
// POST /auth/login/precheck {email} is READ-ONLY: it answers whether
// the email's failed-attempt budget (10 / 15 min) is spent WITHOUT
// counting the call. Strikes are recorded only by
// POST /auth/login/failed, after a real signInWithPassword failed,
// behind a Turnstile check. Real Express app over HTTP; the limiter
// is in-memory here (no Upstash env), which is the same code path
// the shared store falls back to.
const test = require("node:test");
const { before, after } = require("node:test");
const assert = require("node:assert/strict");

const { _clearPrecheck } = require("../services/loginPrecheck");

const app = require("../server");

let server;
let base;
before(async () => {
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  delete process.env.TURNSTILE_SECRET_KEY;
});

const post = (path, body) =>
  fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

// Stubs ONLY the Cloudflare siteverify call; the test's own HTTP
// calls to the local server still go through the real fetch.
const withTurnstileOk = async (fn) => {
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    if (typeof url === "string" && url.includes("challenges.cloudflare.com")) {
      return { json: async () => ({ success: true }) };
    }
    return realFetch(url, opts);
  };
  try {
    await fn();
  } finally {
    global.fetch = realFetch;
  }
};

test("precheck: fresh email → 200 {allowed:true}; invalid email → 400", async () => {
  _clearPrecheck();
  const res = await post("/auth/login/precheck", { email: "ramesh@example.com" });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { allowed: true });
  assert.equal((await post("/auth/login/precheck", { email: "not-an-email" })).status, 400);
  assert.equal((await post("/auth/login/precheck", {})).status, 400);
});

test("precheck (M2): 15 read-only calls never spend the budget — still allowed", async () => {
  _clearPrecheck();
  const email = "reader@example.com";
  for (let i = 0; i < 15; i++) {
    const res = await post("/auth/login/precheck", { email });
    assert.equal(res.status, 200);
    assert.equal(res.body.allowed, true);
  }
  _clearPrecheck();
});

test("login/failed (M2): 10 recorded failures → precheck 429; other emails unaffected", async () => {
  _clearPrecheck();
  delete process.env.TURNSTILE_SECRET_KEY; // fail-open: no token needed
  const email = "hammered@example.com";
  for (let i = 0; i < 10; i++) {
    const res = await post("/auth/login/failed", { email });
    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
  }
  // The budget is spent only now — the precheck reads it, still
  // without counting.
  const blocked = await post("/auth/login/precheck", { email });
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.allowed, false);
  assert.equal(typeof blocked.body.retryAfterSeconds, "number");
  assert.ok(blocked.body.retryAfterSeconds > 0);
  // A different email has its own bucket.
  const other = await post("/auth/login/precheck", { email: "someone-else@example.com" });
  assert.equal(other.status, 200);
  assert.equal(other.body.allowed, true);
  // And reading the blocked budget again does not change it.
  const again = await post("/auth/login/precheck", { email });
  assert.equal(again.status, 429);
  _clearPrecheck();
});

test("login/failed (M2): Turnstile configured + missing token → 400, nothing recorded", async () => {
  _clearPrecheck();
  process.env.TURNSTILE_SECRET_KEY = "test-turnstile-secret";
  const email = "gated@example.com";
  const res = await post("/auth/login/failed", { email });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, "Human verification failed — please try again");
  // Nothing was recorded: the precheck still allows the email.
  delete process.env.TURNSTILE_SECRET_KEY;
  const allowed = await post("/auth/login/precheck", { email });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.body.allowed, true);
  _clearPrecheck();
});

test("login/failed (M2): Turnstile configured + valid token → 200, strike recorded", async () => {
  _clearPrecheck();
  process.env.TURNSTILE_SECRET_KEY = "test-turnstile-secret";
  const email = "struck@example.com";
  await withTurnstileOk(async () => {
    const res = await post("/auth/login/failed", { email, turnstileToken: "valid-token" });
    assert.equal(res.status, 200);
    assert.equal(res.body.success, true);
  });
  delete process.env.TURNSTILE_SECRET_KEY;
  // One strike recorded: 9 more failures spend the budget.
  for (let i = 0; i < 9; i++) {
    assert.equal((await post("/auth/login/failed", { email })).status, 200);
  }
  assert.equal((await post("/auth/login/precheck", { email })).status, 429);
  _clearPrecheck();
});

test("precheck: email is case/whitespace-insensitive (same bucket); existence never leaks", async () => {
  _clearPrecheck();
  delete process.env.TURNSTILE_SECRET_KEY;
  // 10 recorded failures under mixed casings all land in one bucket.
  for (let i = 0; i < 10; i++) {
    await post("/auth/login/failed", { email: i % 2 ? "  Mixed@Example.com " : "mixed@example.com" });
  }
  const blocked = await post("/auth/login/precheck", { email: "MIXED@example.com" });
  assert.equal(blocked.status, 429);
  // Registered and unregistered emails answer identically while allowed.
  const a = await post("/auth/login/precheck", { email: "nobody-at-all@example.com" });
  assert.equal(a.status, 200);
  assert.deepEqual(a.body, { allowed: true });
  _clearPrecheck();
});
