// Supabase Auth hook: pre-user-creation (N-01 / C1 / M8).
//
// Why this exists: the phone-OTP proof gate lives in the app flow
// (POST /auth/signup/* + /auth/signup/complete), but the anon key
// is public by design and nothing server-side blocked a direct
// POST /auth/v1/signup with a derived <digits>@phone.safelife.app
// email — zero OTP, zero DOB check, zero Turnstile, any password.
// That direct path is the C1 phone-squatting bypass. This hook is
// the server-side block: Supabase Auth calls it before creating
// ANY user, and the hook refuses the signup (HTTP 200 + error body;
// see the response-contract note below).
//
// Rule (narrow on purpose):
//   - Email ending in @phone.safelife.app → REJECT. No legitimate
//     signup uses that domain: the app's phone flow creates phone
//     accounts server-side via the Admin API (signup/complete),
//     which bypasses Auth hooks entirely, and Google OAuth users
//     have a real Gmail address. So a direct signup with a derived
//     email can only be the bypass.
//   - Anything else (real email, or a non-email provider such as
//     Google OAuth) → ALLOW. Public signup stays ON — disabling it
//     in the dashboard would break Google signups, so do NOT do
//     that; this hook is the gate instead.
//
// Fail closed: any malformed payload, missing email, or unexpected
// error rejects the signup. The error message is generic on purpose
// — it must not confirm which rule fired.
//
// Response contract (verified live 30 Nov 2026 — Supabase's own
// example is wrong here): ALWAYS answer HTTP 200 with
// Content-Type: application/json. Reject with
// { error: { http_code: 400, message } }; allow with {}.
// An HTTP 400 response makes GoTrue answer 500 "Invalid payload
// sent to hook" to the client instead of the rejection.
//
// Assumptions that need a live throwaway-account test (OWNER-STEP):
//   1. Admin-API-created users bypass this hook (Supabase does not
//      run pre-user-creation for admin creates) — so the app's
//      proof-gated phone signup keeps working. Verify: run one
//      proof-gated signup after enabling the hook.
//   2. Google OAuth signups pass through (provider google, real
//      email) — verify with one Google sign-in after enabling.
//
// Enable it (dashboard, OWNER-STEP — no code deploy does this):
//   1. Deploy the function: `supabase functions deploy
//      pre-user-creation` (or Dashboard → Edge Functions → Deploy).
//   2. Dashboard → Authentication → Hooks → pre-user-creation →
//      select the `pre-user-creation` function → Save.
//   3. Test with a throwaway number: direct signUp with a derived
//      email must 400; a proof-gated app signup and a Google
//      sign-in must still succeed.

const DERIVED_DOMAIN = "@phone.safelife.app";

Deno.serve(async (req: Request) => {
  try {
    const payload = await req.json();
    const email = payload?.user?.email;
    if (typeof email !== "string" || !email) {
      // Fail closed: no usable identity, no account.
      return reject();
    }
    if (email.toLowerCase().endsWith(DERIVED_DOMAIN)) {
      return reject();
    }
    // Allow: empty object with HTTP 200 — the documented allow shape.
    return json({}, 200);
  } catch {
    // Fail closed on any verification error.
    return reject();
  }
});

function reject(): Response {
  // Reject with HTTP 200 + an error body; the http_code inside the
  // body is the status the client sees. See the contract note above.
  return json(
    { error: { http_code: 400, message: "Signup could not be completed. Please try again." } },
    200,
  );
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
