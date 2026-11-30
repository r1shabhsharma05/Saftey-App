// 📧 Brevo transactional mail — SafeLife H1 (forgot-password delivery).
//
// WHY: the backend mints password-reset links via the Supabase Admin
// API (generateRecoveryLink), but no mail service existed in the
// backend — the minted link could never reach the user's inbox.
// This is the smallest sender: Brevo's HTTPS SMTP API, one POST,
// no new dependency (axios is already used across services).
//
// Env (hosting dashboard only, never committed):
//   BREVO_API_KEY — Brevo → Settings → API Keys (transactional).
//   BREVO_SENDER_EMAIL — a sender address verified in Brevo
//     (Senders & IP); Brevo rejects unverified senders.
// Unset key/sender = not configured: sendMail answers
// { ok: false, reason: "not-configured" } and never throws — the
// caller logs honestly instead of claiming delivery.
const axios = require("axios");

const TIMEOUT_MS = 10000;

const getConfig = () => ({
  apiKey: process.env.BREVO_API_KEY || "",
  senderEmail: process.env.BREVO_SENDER_EMAIL || "",
});

const mailerStatus = () => {
  const { apiKey, senderEmail } = getConfig();
  return { configured: Boolean(apiKey && senderEmail) };
};

// Transport seam (same pattern as qstash.js _setQstashTransport):
// tests drive sending without network; production uses axios.
const productionTransport = async ({ to, subject, html }) => {
  const { apiKey, senderEmail } = getConfig();
  const resp = await axios.post(
    "https://api.brevo.com/v3/smtp/email",
    {
      sender: { email: senderEmail },
      to: [{ email: to }],
      subject,
      htmlContent: html,
    },
    {
      headers: { "api-key": apiKey, "Content-Type": "application/json", Accept: "application/json" },
      timeout: TIMEOUT_MS,
    }
  );
  return resp.data;
};
let transport = productionTransport;

const isValidEmail = (email) =>
  typeof email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim());

// Minimal href escaping: the reset link is server-minted, but an
// unescaped & in a query string is still malformed HTML.
const escapeHtml = (s) =>
  String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

// Sends one transactional email. Never throws for expected cases:
// { ok, reason } — "not-configured" | "invalid-recipient" |
// "transport-error". Never logs the body (it may carry a reset link).
const sendMail = async ({ to, subject, html } = {}) => {
  if (!mailerStatus().configured) return { ok: false, reason: "not-configured" };
  if (!isValidEmail(to) || typeof subject !== "string" || !subject || typeof html !== "string" || !html) {
    return { ok: false, reason: "invalid-recipient" };
  }
  try {
    await transport({ to: to.trim(), subject, html });
    return { ok: true };
  } catch (err) {
    console.log("❌ Brevo send failed:", err.message);
    return { ok: false, reason: "transport-error" };
  }
};

// The forgot-password reset email: subject + minimal HTML carrying
// the minted recovery link. Kept here (not in the route) so the
// wording is testable without HTTP.
const sendPasswordResetLink = async ({ to, link } = {}) => {
  if (typeof link !== "string" || !link.startsWith("http")) {
    return { ok: false, reason: "invalid-link" };
  }
  return sendMail({
    to,
    subject: "Reset your SafeLife password",
    html:
      `<p>You asked to reset your SafeLife password.</p>` +
      `<p><a href="${escapeHtml(link)}">Reset password</a></p>` +
      `<p>If you did not ask for this, ignore this email — your password has not changed.</p>`,
  });
};

module.exports = {
  sendMail,
  sendPasswordResetLink,
  mailerStatus,
  // Test seams only.
  _setMailTransport: (fn) => {
    transport = fn;
  },
  _resetMailTransport: () => {
    transport = productionTransport;
  },
};
