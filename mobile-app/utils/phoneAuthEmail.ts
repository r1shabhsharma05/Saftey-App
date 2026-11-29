// Phone → Supabase auth email, derived deterministically from the number.
//
// Sign-in is mobile number + password, direct — no OTP. Supabase
// password auth needs an email, so the phone maps to a synthetic
// address that register and login both compute the same way. No mail
// is ever sent to it: email confirmation is OFF (Supabase
// mailer_autoconfirm), so sign-up returns a session immediately.
// The user's real email lives in user_metadata.contact_email and in
// the profiles row (see ensureProfile), for contact and for a future
// password-reset rework — never as the auth identity.
export function phoneToAuthEmail(e164: string): string {
  const digits = e164.replace(/\D/g, '');
  return `${digits}@phone.safelife.app`;
}
