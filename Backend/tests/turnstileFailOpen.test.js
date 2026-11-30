// M-19: Turnstile fail-open — when TURNSTILE_SECRET_KEY is unset
// the verifier skips the check (returns {ok:true, skipped:true})
// and must log the gap EXACTLY ONCE, so the missing key is visible
// in logs instead of silent. The key itself is an owner step.
const test = require("node:test");
const assert = require("node:assert/strict");

const { verifyTurnstile } = require("../services/turnstile");

test("M-19: secret unset → verify skips, warning logged exactly once", async () => {
  delete process.env.TURNSTILE_SECRET_KEY;
  const warnings = [];
  const realWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    const first = await verifyTurnstile("any-token");
    const second = await verifyTurnstile("another-token");
    assert.deepEqual(first, { ok: true, skipped: true });
    assert.deepEqual(second, { ok: true, skipped: true });
  } finally {
    console.warn = realWarn;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /TURNSTILE_SECRET_KEY/i);
});
