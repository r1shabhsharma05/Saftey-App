// Brevo mailer — SafeLife 2026-11-30 owner-steps round (H1).
// Unit tests only (no network): the axios transport is stubbed,
// or the transport seam replaces it. No real key appears here.
const { test } = require("node:test");
const assert = require("node:assert/strict");

const axios = require("axios");
const mailer = require("../services/mailer");

const withEnv = (vars, fn) => {
  const prev = {};
  for (const k of Object.keys(vars)) {
    prev[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(vars)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
};

test("mailer: not-configured when key or sender is unset; transport never called", async () => {
  let called = 0;
  mailer._setMailTransport(async () => {
    called += 1;
    return {};
  });
  try {
    await withEnv({ BREVO_API_KEY: undefined, BREVO_SENDER_EMAIL: undefined }, async () => {
      assert.deepEqual(await mailer.sendMail({ to: "a@example.com", subject: "s", html: "<p>x</p>" }), {
        ok: false,
        reason: "not-configured",
      });
    });
    await withEnv({ BREVO_API_KEY: "test-key", BREVO_SENDER_EMAIL: undefined }, async () => {
      assert.deepEqual(await mailer.sendMail({ to: "a@example.com", subject: "s", html: "<p>x</p>" }), {
        ok: false,
        reason: "not-configured",
      });
    });
    assert.equal(called, 0);
  } finally {
    mailer._setMailTransport(async () => ({}));
  }
});

test("mailer: invalid recipient and invalid link fail without calling transport", async () => {
  let called = 0;
  mailer._setMailTransport(async () => {
    called += 1;
    return {};
  });
  try {
    await withEnv({ BREVO_API_KEY: "test-key", BREVO_SENDER_EMAIL: "sender@example.com" }, async () => {
      assert.deepEqual(await mailer.sendMail({ to: "not-an-email", subject: "s", html: "<p>x</p>" }), {
        ok: false,
        reason: "invalid-recipient",
      });
      assert.deepEqual(await mailer.sendPasswordResetLink({ to: "a@example.com", link: "not-a-url" }), {
        ok: false,
        reason: "invalid-link",
      });
    });
    assert.equal(called, 0);
  } finally {
    mailer._setMailTransport(async () => ({}));
  }
});

test("mailer: transport error answers transport-error, never throws", async () => {
  mailer._setMailTransport(async () => {
    throw new Error("boom");
  });
  try {
    await withEnv({ BREVO_API_KEY: "test-key", BREVO_SENDER_EMAIL: "sender@example.com" }, async () => {
      assert.deepEqual(await mailer.sendMail({ to: "a@example.com", subject: "s", html: "<p>x</p>" }), {
        ok: false,
        reason: "transport-error",
      });
    });
  } finally {
    mailer._setMailTransport(async () => ({}));
  }
});

test("mailer: production transport posts the exact Brevo request shape", async () => {
  // Restore the real transport, then stub axios.post itself — this
  // drives the production request construction, not a copy of it.
  mailer._resetMailTransport();
  const origPost = axios.post;
  let seen = null;
  axios.post = async (url, body, config) => {
    seen = { url, body, config };
    return { data: { messageId: "test-message-id" } };
  };
  try {
    await withEnv({ BREVO_API_KEY: "test-brevo-key", BREVO_SENDER_EMAIL: "sender@example.com" }, async () => {
      const res = await mailer.sendPasswordResetLink({
        to: "user@example.com",
        link: "https://example.invalid/reset-password?code=abc123",
      });
      assert.deepEqual(res, { ok: true });
    });
    assert.equal(seen.url, "https://api.brevo.com/v3/smtp/email");
    assert.equal(seen.body.sender.email, "sender@example.com");
    assert.deepEqual(seen.body.to, [{ email: "user@example.com" }]);
    assert.equal(seen.body.subject, "Reset your SafeLife password");
    assert.match(seen.body.htmlContent, /https:\/\/example\.invalid\/reset-password\?code=abc123/);
    assert.equal(seen.config.headers["api-key"], "test-brevo-key");
  } finally {
    axios.post = origPost;
  }
});

test("mailer: reset link with & in the query is HTML-escaped in the href", async () => {
  let captured = null;
  mailer._setMailTransport(async (args) => {
    captured = args;
    return {};
  });
  try {
    await withEnv({ BREVO_API_KEY: "test-key", BREVO_SENDER_EMAIL: "sender@example.com" }, async () => {
      const res = await mailer.sendPasswordResetLink({
        to: "user@example.com",
        link: "https://example.invalid/reset?token=abc&type=recovery",
      });
      assert.deepEqual(res, { ok: true });
    });
    assert.match(captured.html, /href="https:\/\/example\.invalid\/reset\?token=abc&amp;type=recovery"/);
  } finally {
    mailer._setMailTransport(async () => ({}));
  }
});
