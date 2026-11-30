// 🔐 Supabase Auth REST — server-side user verification + admin actions.
//
// Why REST, not supabase-js: the backend has no Supabase client
// dependency (supabaseDb.js uses raw REST with axios already), and
// these calls are few. Config is read per call so tests can toggle
// env freely. Nothing here ever throws: every failure is an honest
// { ok: false, reason }.
//
// - verifyUserToken: GET /auth/v1/user with the caller's JWT — the
//   server-side session check requireUser is built on (2.1). The
//   apikey is the anon key ONLY (L-22) — the service_role key must
//   never ride on this call.
// - adminCreateUser / adminDeleteUser: the Admin API (service_role
//   only) for signup-complete (R1c) and account deletion (12.3).
// - generateRecoveryLink: Admin API generate_link (type=recovery)
//   for phone accounts (H1) — see below.
// - recoverPassword: POST /auth/v1/recover for forgot-password (2.3).
// - deleteAvatarObject: removes the user's avatar from the private
//   avatars bucket (12.3).
const axios = require("axios");

const getConfig = () => ({
  url: (process.env.SUPABASE_URL || "").replace(/\/$/, ""),
  anonKey: process.env.SUPABASE_ANON_KEY || "",
  serviceKey: process.env.SUPABASE_SERVICE_ROLE_KEY || "",
});

// Production transport: one HTTPS call, never throws on HTTP status
// (validateStatus accepts everything — callers read status).
// The test seam replaces this wholesale.
let transport = async (call) => {
  const resp = await axios({
    method: call.method,
    url: call.url,
    data: call.body,
    headers: call.headers,
    timeout: 5000,
    validateStatus: () => true,
  });
  return { status: resp.status, data: resp.data };
};

const authHeaders = (key, bearer) => ({
  apikey: key,
  Authorization: `Bearer ${bearer}`,
  "Content-Type": "application/json",
});

// Verifies a Supabase access token server-side and returns the user
// it belongs to ({ id, email }) plus the signup phone from
// user_metadata, when present. A 401 from Auth, a missing id, or
// an unconfigured backend all answer the same invalid-token.
// Also returns session-freshness signals for re-auth-gated actions
// (DELETE /auth/account, 12.3): lastSignInAt from the Auth user
// record, and the JWT's own iat as a fallback. The iat is decoded
// from the token AFTER Auth has verified that token, so it is the
// Auth-issued value, not a client claim. Either signal missing means
// "unknown age" — callers that need freshness must fail closed.
const decodeJwtIat = (token) => {
  try {
    const payload = String(token).split(".")[1];
    if (!payload) return null;
    const json = JSON.parse(Buffer.from(payload.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
    return typeof json.iat === "number" ? json.iat : null;
  } catch {
    return null;
  }
};

const verifyUserToken = async (token) => {
  const { url, anonKey } = getConfig();
  // L-22: the anon key ONLY. This call verifies a user's JWT — it
  // never needs the service_role key, and using it as the apikey
  // would expose the bypass-everything key on an extra call path.
  // When the anon key is unset the call is not-configured, even if
  // the service key exists: a missing anon key is a config error
  // to fix, not a reason to spend the service key here.
  const apiKey = anonKey;
  if (!url || !apiKey || typeof token !== "string" || !token) {
    return { ok: false, reason: "not_configured" };
  }
  try {
    const { status, data } = await transport({
      method: "GET",
      url: `${url}/auth/v1/user`,
      headers: { apikey: apiKey, Authorization: `Bearer ${token}` },
    });
    if (status !== 200 || !data || typeof data.id !== "string") {
      return { ok: false, reason: "invalid-token" };
    }
    return {
      ok: true,
      user: { id: data.id, email: typeof data.email === "string" ? data.email : "" },
      // F-12.3R: the phone the user signed up with rides in
      // user_metadata (adminCreateUser sets it). DELETE /auth/account
      // falls back to this when no profiles row exists, so the
      // phone-keyed code rows (signup_codes/login_codes carry no
      // user_id) can still be wiped instead of orphaned.
      phone:
        data.user_metadata && typeof data.user_metadata.phone === "string"
          ? data.user_metadata.phone
          : null,
      // H15: the date of birth rides in user_metadata too
      // (adminCreateUser sets it at phone signup; adminUpdateUser
      // sets it for Google sign-ups). POST /auth/profile/dob reads
      // it to enforce immutability once set.
      dateOfBirth:
        data.user_metadata && typeof data.user_metadata.date_of_birth === "string"
          ? data.user_metadata.date_of_birth
          : null,
      lastSignInAt: typeof data.last_sign_in_at === "string" ? data.last_sign_in_at : null,
      tokenIat: decodeJwtIat(token),
    };
  } catch (err) {
    return { ok: false, reason: err.message || "transport-error" };
  }
};

// Creates the account server-side (signup-complete, R1c): email is
// confirmed at creation (the phone was already proven by OTP), and
// the phone rides in user_metadata. H15: the date of birth (ISO
// YYYY-MM-DD, age already checked ≥ 13 by the route) rides there
// too — user_metadata is the backend-owned profile surface (no
// server-side profiles-row write exists; the app owns that row).
// C1: `email` is the DERIVED auth identity
// (<digits>@phone.safelife.app); `contactEmail` is the user's real
// email, stored as user_metadata.contact_email so ensureProfile and
// the reset flow can reach them — never as the auth identity.
// A duplicate email answers the same generic failure as any other
// create error — the route never leaks "already registered".
const adminCreateUser = async ({ email, password, name, phone, dateOfBirth, contactEmail } = {}) => {
  const { url, serviceKey } = getConfig();
  if (!url || !serviceKey) return { ok: false, reason: "not_configured" };
  try {
    const { status, data } = await transport({
      method: "POST",
      url: `${url}/auth/v1/admin/users`,
      headers: authHeaders(serviceKey, serviceKey),
      body: {
        email,
        password,
        email_confirm: true,
        user_metadata: {
          full_name: name,
          phone,
          date_of_birth: dateOfBirth,
          ...(contactEmail ? { contact_email: contactEmail } : {}),
        },
      },
    });
    if (status !== 200 && status !== 201) {
      return { ok: false, reason: `admin-create-${status}` };
    }
    return { ok: true, user: { id: data?.id, email: data?.email } };
  } catch (err) {
    return { ok: false, reason: err.message || "transport-error" };
  }
};

// Updates an existing auth user's metadata (Admin API, service_role
// only) — POST /auth/profile/dob uses it to set date_of_birth on a
// Google-created account that bypassed signup/complete (H15). The
// Admin API merges user_metadata, so only the DOB key is sent and
// phone / full_name are preserved.
const adminUpdateUser = async (userId, userMetadata) => {
  const { url, serviceKey } = getConfig();
  if (!url || !serviceKey) return { ok: false, reason: "not_configured" };
  if (typeof userId !== "string" || !userId) return { ok: false, reason: "invalid-user" };
  try {
    const { status } = await transport({
      method: "PUT",
      url: `${url}/auth/v1/admin/users/${encodeURIComponent(userId)}`,
      headers: authHeaders(serviceKey, serviceKey),
      body: { user_metadata: userMetadata },
    });
    if (status !== 200) {
      return { ok: false, reason: `admin-update-${status}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err.message || "transport-error" };
  }
};

// H2 legacy accounts: verifies a password against a REAL-email
// auth account via GoTrue's token endpoint (grant_type=password).
// Only used by POST /auth/login/legacy, after the server has
// resolved the phone to a legacy email — the caller already proved
// nothing at this point, and a failure here answers the same
// generic error as every other legacy failure. Returns the session
// tokens + user on success; the route migrates the account to the
// derived email and hands the session to the client.
const signInWithPassword = async (email, password) => {
  const { url, anonKey } = getConfig();
  if (!url || !anonKey) return { ok: false, reason: "not_configured" };
  if (typeof email !== "string" || !email || typeof password !== "string" || !password) {
    return { ok: false, reason: "invalid-credentials" };
  }
  try {
    const { status, data } = await transport({
      method: "POST",
      url: `${url}/auth/v1/token?grant_type=password`,
      headers: authHeaders(anonKey, anonKey),
      body: { email, password },
    });
    if (status !== 200 || !data || typeof data.access_token !== "string") {
      return { ok: false, reason: `token-${status}` };
    }
    return {
      ok: true,
      accessToken: data.access_token,
      refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : "",
      user: { id: data.user?.id, email: data.user?.email },
    };
  } catch (err) {
    return { ok: false, reason: err.message || "transport-error" };
  }
};

// H2 legacy migration: moves an auth user to the derived
// <digits>@phone.safelife.app email via the Admin API. The password
// is untouched (email change only), and email_confirm keeps the
// account confirmed — the phone was already proven by the password
// check that precedes this call.
const adminUpdateUserEmail = async (userId, email) => {
  const { url, serviceKey } = getConfig();
  if (!url || !serviceKey) return { ok: false, reason: "not_configured" };
  if (typeof userId !== "string" || !userId) return { ok: false, reason: "invalid-user" };
  if (typeof email !== "string" || !email) return { ok: false, reason: "invalid-email" };
  try {
    const { status } = await transport({
      method: "PUT",
      url: `${url}/auth/v1/admin/users/${encodeURIComponent(userId)}`,
      headers: authHeaders(serviceKey, serviceKey),
      body: { email, email_confirm: true },
    });
    if (status !== 200) {
      return { ok: false, reason: `admin-update-email-${status}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err.message || "transport-error" };
  }
};

// Deletes the auth user (account deletion, 12.3). The caller's rows
// are wiped separately by the route via dbDelete.
const adminDeleteUser = async (userId) => {
  const { url, serviceKey } = getConfig();
  if (!url || !serviceKey) return { ok: false, reason: "not_configured" };
  if (typeof userId !== "string" || !userId) return { ok: false, reason: "invalid-user" };
  try {
    const { status } = await transport({
      method: "DELETE",
      url: `${url}/auth/v1/admin/users/${encodeURIComponent(userId)}`,
      headers: authHeaders(serviceKey, serviceKey),
    });
    if (status !== 200 && status !== 204) {
      return { ok: false, reason: `admin-delete-${status}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: err.message || "transport-error" };
  }
};

// H1: where a recovery link lands. The web reset screen exchanges
// ?code= directly (M4); native uses the safelifeai:// deep link,
// which an emailed link cannot reach — so the reset URL is the web
// one. Override with APP_RESET_URL.
const APP_RESET_URL =
  process.env.APP_RESET_URL || "https://safelife-ai.vercel.app/reset-password";

// H1: phone accounts sign in under a synthetic auth email
// `<digits>@phone.safelife.app` (client: utils/phoneAuthEmail.ts).
// The auth user exists ONLY under that address — profiles.email is
// the real contact email, which GoTrue recovery cannot match. The
// derived address is computed server-side from the normalized
// phone; it is never taken from a client claim.
const phoneToAuthEmail = (phone) => {
  const digits = String(phone || "").replace(/\D/g, "");
  return digits ? `${digits}@phone.safelife.app` : "";
};

// Mints a password-recovery link for a phone account via the Admin
// API (generate_link, type=recovery). The link points at the app's
// reset screen (redirect_to) — without it the reset lands on the
// Supabase Site URL, not the reset screen. Returns the link; the
// route answers the same generic success either way (existence
// must never leak). The link itself is NEVER logged — it resets
// the password. DELIVERY is not done here: no mail service exists
// in the backend, so actually emailing the link to the contact
// address still needs a mail integration (Brevo key, his step).
const generateRecoveryLink = async (phone, redirectTo = APP_RESET_URL) => {
  const { url, serviceKey } = getConfig();
  const authEmail = phoneToAuthEmail(phone);
  if (!url || !serviceKey || !authEmail) return { ok: false, reason: "not_configured" };
  try {
    const { status, data } = await transport({
      method: "POST",
      url: `${url}/auth/v1/admin/generate_link`,
      headers: authHeaders(serviceKey, serviceKey),
      body: { type: "recovery", email: authEmail, redirect_to: redirectTo },
    });
    if (status !== 200 && status !== 201) {
      return { ok: false, reason: `generate-link-${status}` };
    }
    return { ok: true, link: data && typeof data.action_link === "string" ? data.action_link : null };
  } catch (err) {
    return { ok: false, reason: err.message || "transport-error" };
  }
};

// Triggers Supabase's reset-password email server-side (forgot-password,
// 2.3). The route answers the same generic success whether or not an
// account exists; a failure here is logged server-side only.
// H1: redirect_to is set so the emailed link lands on the app's
// reset screen instead of the Supabase Site URL. NOTE: this only
// works for accounts whose auth email IS a real mailbox (legacy
// real-email accounts). Phone accounts exist only under the derived
// address, so the route mints via generateRecoveryLink instead.
const recoverPassword = async (email) => {
  const { url, anonKey, serviceKey } = getConfig();
  const apiKey = anonKey || serviceKey;
  if (!url || !apiKey) return { ok: false, reason: "not_configured" };
  try {
    const { status } = await transport({
      method: "POST",
      url: `${url}/auth/v1/recover`,
      headers: authHeaders(apiKey, apiKey),
      body: { email, redirect_to: APP_RESET_URL },
    });
    return status === 200 ? { ok: true } : { ok: false, reason: `recover-${status}` };
  } catch (err) {
    return { ok: false, reason: err.message || "transport-error" };
  }
};

// Removes the avatar object from the private avatars bucket
// (account deletion, 12.3). A missing object is still a success —
// Supabase Storage answers 400 (not 404) for a nonexistent object,
// so 400 must count as "already gone" or no user without an avatar
// can ever delete their account (H5 follow-up, 27 Nov).
const deleteAvatarObject = async (userId) => {
  const { url, serviceKey } = getConfig();
  if (!url || !serviceKey) return { ok: false, reason: "not_configured" };
  if (typeof userId !== "string" || !userId) return { ok: false, reason: "invalid-user" };
  try {
    const { status } = await transport({
      method: "DELETE",
      url: `${url}/storage/v1/object/avatars/${encodeURIComponent(userId)}/avatar.jpg`,
      headers: authHeaders(serviceKey, serviceKey),
    });
    return status === 200 || status === 204 || status === 404 || status === 400
      ? { ok: true }
      : { ok: false, reason: `avatar-delete-${status}` };
  } catch (err) {
    return { ok: false, reason: err.message || "transport-error" };
  }
};

module.exports = {
  verifyUserToken,
  signInWithPassword,
  adminCreateUser,
  adminUpdateUser,
  adminUpdateUserEmail,
  adminDeleteUser,
  generateRecoveryLink,
  recoverPassword,
  deleteAvatarObject,
  // F-12.3R: lets DELETE /auth/account answer 503 "not configured"
  // BEFORE wiping anything, now that the wipes run before the
  // Admin delete instead of after it.
  authConfigured: () => {
    const { url, serviceKey } = getConfig();
    return Boolean(url && serviceKey);
  },
  // Test seam only — pass null to restore the production transport.
  _setAuthTransport: (fn) => {
    transport =
      fn ||
      (async (call) => {
        const resp = await axios({
          method: call.method,
          url: call.url,
          data: call.body,
          headers: call.headers,
          timeout: 5000,
          validateStatus: () => true,
        });
        return { status: resp.status, data: resp.data };
      });
  },
};
