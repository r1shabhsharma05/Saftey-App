const test = require("node:test");
const assert = require("node:assert/strict");

const { normalizePhone, smsStatus, refreshSmsStatus, sendSms, sendSmsAlert, _resetSmsStatusCache } = require("../services/sms");
const { defaultSenders } = require("../services/delivery");

// Env save/restore helper: these tests flip the httpSMS config.
const withEnv = async (overrides, fn) => {
  const prev = {};
  for (const key of Object.keys(overrides)) {
    prev[key] = process.env[key];
    if (overrides[key] === undefined) delete process.env[key];
    else process.env[key] = overrides[key];
  }
  try {
    await fn();
  } finally {
    for (const key of Object.keys(overrides)) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  }
};

const CONFIGURED = { HTTPSMS_API_KEY: "test-key", HTTPSMS_FROM: "+15551234567" };
const UNCONFIGURED = { HTTPSMS_API_KEY: undefined, HTTPSMS_FROM: undefined };

const mockFetch = (handler) => {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts });
    return handler(url, opts);
  };
  fn.calls = calls;
  return fn;
};

test("normalizePhone: strips formatting, rejects junk", () => {
  assert.equal(normalizePhone("+91 98765 43210"), "+919876543210");
  // Run-2 R1a: no silent +91 default — a bare 10-digit or 0-trunk
  // number has no explicit country code, so it is REJECTED.
  assert.equal(normalizePhone("(987) 654-3210"), "");
  assert.equal(normalizePhone("6396039797"), "");
  assert.equal(normalizePhone("09876543210"), "");
  assert.equal(normalizePhone("919876543210"), "+919876543210"); // 91-prefixed → +91
  assert.equal(normalizePhone("+442071234567"), "+442071234567"); // non-Indian untouched
  assert.equal(normalizePhone("123"), "");
  assert.equal(normalizePhone("not-a-phone"), "");
  assert.equal(normalizePhone(undefined), "");
  assert.equal(normalizePhone("+91987654321012345"), ""); // too long
});

test("smsStatus: configured only when key AND gateway number are set", async () => {
  // The probe cache is reset per case: smsStatus() kicks off a
  // background liveness probe on first call, and a stale cached
  // verdict must never leak across cases.
  await withEnv(UNCONFIGURED, () => {
    _resetSmsStatusCache();
    assert.deepEqual(smsStatus(), { configured: false, gatewayPhone: null, checkedAt: null, probe: "not-configured" });
  });
  await withEnv({ ...CONFIGURED, HTTPSMS_FROM: undefined }, () => {
    _resetSmsStatusCache();
    assert.deepEqual(smsStatus(), { configured: false, gatewayPhone: null, checkedAt: null, probe: "not-configured" });
  });
  await withEnv(CONFIGURED, () => {
    _resetSmsStatusCache();
    // Pre-probe: key + from set means "probably configured, liveness
    // unknown" — the background probe corrects this within one
    // round-trip (see the refreshSmsStatus tests below).
    assert.deepEqual(smsStatus(), { configured: true, gatewayPhone: null, checkedAt: null, probe: "unknown" });
  });
  _resetSmsStatusCache();
});

// L-06: the probe reads the account's registered gateway phones.
// A fake fetchImpl keeps these hermetic (no real httpSMS call).
test("refreshSmsStatus: phones listed → configured + gatewayPhone true", async () => {
  await withEnv(CONFIGURED, async () => {
    _resetSmsStatusCache();
    const fetchImpl = mockFetch(async () => ({
      ok: true,
      status: 200,
      json: async () => [{ phone: "+15551234567" }],
    }));
    const st = await refreshSmsStatus({ fetchImpl });
    assert.deepEqual(st, { configured: true, gatewayPhone: true, checkedAt: st.checkedAt, probe: "ok" });
    assert.equal(typeof st.checkedAt, "string");
    assert.deepEqual(smsStatus(), st, "probe result is cached for smsStatus()");
    assert.equal(fetchImpl.calls.length, 1);
    assert.equal(fetchImpl.calls[0].url, "https://api.httpsms.com/v1/phones");
    assert.equal(fetchImpl.calls[0].opts.headers["x-api-key"], "test-key");
  });
  _resetSmsStatusCache();
});

test("refreshSmsStatus: empty phone list → configured false, no-gateway-phone", async () => {
  await withEnv(CONFIGURED, async () => {
    _resetSmsStatusCache();
    const fetchImpl = mockFetch(async () => ({ ok: true, status: 200, json: async () => [] }));
    const st = await refreshSmsStatus({ fetchImpl });
    assert.equal(st.configured, false);
    assert.equal(st.gatewayPhone, false);
    assert.equal(st.probe, "no-gateway-phone");
  });
  _resetSmsStatusCache();
});

test("refreshSmsStatus: 401 → invalid-key; network failure → unreachable but configured stays true (fail open)", async () => {
  await withEnv(CONFIGURED, async () => {
    _resetSmsStatusCache();
    const bad = mockFetch(async () => ({ ok: false, status: 401 }));
    assert.equal((await refreshSmsStatus({ fetchImpl: bad })).probe, "invalid-key");
    const down = mockFetch(async () => {
      throw new Error("network down");
    });
    const st = await refreshSmsStatus({ fetchImpl: down });
    assert.equal(st.probe, "unreachable");
    assert.equal(st.configured, true, "an outage must not flip the send gate off");
    assert.equal(st.gatewayPhone, null);
  });
  _resetSmsStatusCache();
});

test("sendSms: unconfigured → channel-not-configured, no HTTP call", async () => {
  await withEnv(UNCONFIGURED, async () => {
    const fetchImpl = mockFetch(async () => ({ ok: true, status: 200 }));
    const res = await sendSms({ to: "+919876543210", content: "SOS", fetchImpl });
    assert.deepEqual(res, { sent: 0, failed: 1, reason: "channel-not-configured" });
    assert.equal(fetchImpl.calls.length, 0);
  });
});

test("sendSms: invalid phone / empty content fail before any HTTP call", async () => {
  await withEnv(CONFIGURED, async () => {
    const fetchImpl = mockFetch(async () => ({ ok: true, status: 200 }));
    assert.deepEqual(
      (await sendSms({ to: "abc", content: "SOS", fetchImpl })).reason,
      "invalid-phone"
    );
    assert.deepEqual(
      (await sendSms({ to: "+919876543210", content: "", fetchImpl })).reason,
      "empty-content"
    );
    assert.equal(fetchImpl.calls.length, 0);
  });
});

test("sendSms: posts from/to/content to httpSMS with the x-api-key header", async () => {
  await withEnv(CONFIGURED, async () => {
    const fetchImpl = mockFetch(async () => ({ ok: true, status: 200 }));
    const res = await sendSms({ to: "+91 98765 43210", content: "SOS text", fetchImpl });
    assert.deepEqual(res, { sent: 1, failed: 0 });
    assert.equal(fetchImpl.calls.length, 1);
    const call = fetchImpl.calls[0];
    assert.equal(call.url, "https://api.httpsms.com/v1/messages/send");
    assert.equal(call.opts.method, "POST");
    assert.equal(call.opts.headers["x-api-key"], "test-key");
    assert.deepEqual(JSON.parse(call.opts.body), {
      from: "+15551234567",
      to: "+919876543210",
      content: "SOS text",
    });
  });
});

test("sendSms: non-2xx → sms-rejected, throw → sms-transport-error", async () => {
  await withEnv(CONFIGURED, async () => {
    const rejected = mockFetch(async () => ({ ok: false, status: 401 }));
    assert.deepEqual(
      await sendSms({ to: "+919876543210", content: "SOS", fetchImpl: rejected }),
      { sent: 0, failed: 1, reason: "sms-rejected" }
    );
    const throwing = mockFetch(async () => {
      throw new Error("network down");
    });
    assert.deepEqual(
      await sendSms({ to: "+919876543210", content: "SOS", fetchImpl: throwing }),
      { sent: 0, failed: 1, reason: "sms-transport-error" }
    );
  });
});

test("sendSmsAlert: no valid contacts → no-sms-recipients, no HTTP call", async () => {
  await withEnv(CONFIGURED, async () => {
    const fetchImpl = mockFetch(async () => ({ ok: true, status: 200 }));
    const res = await sendSmsAlert({
      message: "SOS",
      contacts: [{ name: "A", phone: "junk" }, { name: "B" }],
      fetchImpl,
    });
    assert.deepEqual(res, { sent: 0, failed: 1, reason: "no-sms-recipients" });
    assert.equal(fetchImpl.calls.length, 0);
  });
});

test("sendSmsAlert: dedupes phones, skips invalid ones, counts per contact", async () => {
  await withEnv(CONFIGURED, async () => {
    const fetchImpl = mockFetch(async () => ({ ok: true, status: 200 }));
    const res = await sendSmsAlert({
      message: "SOS",
      contacts: [
        { phone: "+919876543210" },
        { phone: "+919876543210" }, // duplicate — one send only
        { phone: "junk" },
        { phone: "+442071234567" },
      ],
      fetchImpl,
    });
    assert.deepEqual(res, { sent: 2, failed: 0 });
    assert.equal(fetchImpl.calls.length, 2);
    assert.deepEqual(
      fetchImpl.calls.map((c) => JSON.parse(c.opts.body).to),
      ["+919876543210", "+442071234567"]
    );
  });
});

test("sendSmsAlert: partial failure counts both, all-fail surfaces the reason", async () => {
  await withEnv(CONFIGURED, async () => {
    const mixed = mockFetch(async (url, opts) => ({
      ok: JSON.parse(opts.body).to === "+919876543210",
      status: 200,
    }));
    const partial = await sendSmsAlert({
      message: "SOS",
      contacts: [{ phone: "+919876543210" }, { phone: "+442071234567" }],
      fetchImpl: mixed,
    });
    assert.equal(partial.sent, 1);
    assert.equal(partial.failed, 1);
    assert.equal(partial.reason, undefined);

    const allDown = mockFetch(async () => ({ ok: false, status: 500 }));
    const failed = await sendSmsAlert({
      message: "SOS",
      contacts: [{ phone: "+919876543210" }],
      fetchImpl: allDown,
    });
    assert.deepEqual(failed, { sent: 0, failed: 1, reason: "sms-rejected" });
  });
});

test("delivery wiring: default SMS sender reports not-configured without env", async () => {
  await withEnv(UNCONFIGURED, async () => {
    const res = await defaultSenders.sms({
      message: "SOS",
      contacts: [{ phone: "+919876543210" }],
    });
    assert.deepEqual(res, { sent: 0, failed: 1, reason: "channel-not-configured" });
  });
});
