import { supabase } from './supabase';
import type { User } from '@supabase/supabase-js';

export interface ProfileData {
  first_name: string;
  last_name: string;
  phone: string;
  email: string;
}

/** True when the error is a network/connectivity failure (server unreachable). */
export function isNetworkError(error: any): boolean {
  const msg = (error?.message || '').toLowerCase();
  return (
    msg.includes('network request failed') ||
    msg.includes('fetch failed') ||
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('timeout') ||
    error?.name === 'AuthRetryableFetchError'
  );
}

/** Map a Supabase auth error to a clear, human message. */
export function friendlyAuthError(error: any): string {
  if (isNetworkError(error)) {
    return 'Cannot reach the SafeLife servers. Check your internet connection and try again.';
  }
  const msg = error?.message || 'Something went wrong.';
  if (/captcha/i.test(msg)) {
    return 'Please complete the human verification above, then try again.';
  }
  if (/invalid login credentials/i.test(msg)) {
    return 'Incorrect email or password. Please try again.';
  }
  if (/email not confirmed/i.test(msg)) {
    return 'Please verify your email address first — check your inbox for the confirmation link.';
  }
  if (/already registered|already been registered|user already/i.test(msg)) {
    // Generic on purpose: naming the registered state would let
    // anyone probe whether an email has an account (2.3).
    return 'Could not create the account. Please try again.';
  }
  if (/password/i.test(msg) && /weak|short|least/i.test(msg)) {
    return 'Password must be at least 8 characters long.';
  }
  // L4: anything unmapped falls through to one generic line — the
  // old code returned the raw message verbatim, so an unmapped
  // Supabase string could reach the user (and leak internals).
  console.log('auth error (unmapped):', msg);
  return 'Something went wrong. Please try again.';
}

/**
 * Ensure a row exists in `profiles` for the user. Creates it from
 * auth metadata on first login (covers email-verified users whose
 * profile was never written at signup time). Returns true when the
 * row exists (or was created/synced) and false when it could not be
 * saved — callers surface the failure instead of swallowing it (L6).
 */
export async function ensureProfile(user: User): Promise<boolean> {
  try {
    const { data: existing, error: existingError } = await supabase
      .from('profiles')
      .select('id, email, phone, date_of_birth')
      .eq('id', user.id)
      .maybeSingle();
    if (existingError) {
      // A failed check (RLS, network) is not "no row" — say so in the
      // log instead of marching into an insert that fails confusingly.
      console.warn('ensureProfile: existence check failed, attempting insert anyway:', existingError.message);
    }

    const meta = (user.user_metadata || {}) as Record<string, string>;
    // Google sign-ins carry full_name/name, not first_name/last_name —
    // split the full name so Google users don't end up with a blank
    // profile (and "Unknown User" on their SOS alerts).
    let firstName = meta.first_name || '';
    let lastName = meta.last_name || '';
    if (!firstName && !lastName) {
      const full = (meta.full_name || meta.name || '').trim();
      if (full) {
        const parts = full.split(/\s+/);
        firstName = parts[0];
        lastName = parts.slice(1).join(' ');
      }
    }
    const row = {
      id: user.id,
      first_name: firstName,
      last_name: lastName,
      // Phone accounts sign in under a synthetic auth email
      // (utils/phoneAuthEmail); the profiles row keeps the REAL
      // contact email from metadata when one is stored, so the
      // profile still shows an address the user can be reached at.
      // Google accounts carry no contact_email — they fall back to
      // the auth email, as before.
      email: meta.contact_email || user.email || '',
      // L8: phone is NOT written here. The server is the only writer
      // of profiles.phone (signup/complete) — a client-written phone
      // is self-asserted, and the backend trusts the column for
      // forgot-password / legacy lookups. The row is created without
      // a phone when none is on record yet; the server fills it at
      // signup. (M1: same for date_of_birth — only the server
      // writes it, via signup/complete or /auth/profile/dob. The
      // old code seeded the "server-owned" DOB column from client
      // metadata, which laundered a self-attested value into the
      // gate requireUser reads.)
      phone: existing?.phone || '',
    };
    if (existing) {
      // L5: the row exists but the email may be stale — metadata can
      // change (email edited at re-registration or on the server).
      // Sync the email only. Phone stays server-written (L8).
      if (row.email && row.email !== existing.email) {
        const { error: updateError } = await supabase
          .from('profiles')
          .update({ email: row.email })
          .eq('id', user.id);
        if (updateError) {
          console.log('ensureProfile: update failed (non-fatal):', updateError.message);
          return false;
        }
      }
      return true;
    }
    // CSPRNG id (4.2): crypto.getRandomValues, never Math.random —
    // the 8 base-36 chars keep the SL-XXXXXXXX display shape, and a
    // 23505 is only benign when it's our OWN row (a duplicate
    // ensureProfile call). If the unique_id collided with another
    // user, no row was created; the old code swallowed that too,
    // leaving the profile blank forever.
    const newUniqueId = () => {
      const bytes = new Uint8Array(6);
      crypto.getRandomValues(bytes);
      return `SL-${Array.from(bytes, (b) => b.toString(36).padStart(2, '0'))
        .join('')
        .slice(0, 8)
        .toUpperCase()}`;
    };
    let { error } = await supabase
      .from('profiles')
      .insert([{ ...row, unique_id: newUniqueId() }]);
    if (error?.code === '23505') {
      const { data: own } = await supabase
        .from('profiles')
        .select('id')
        .eq('id', user.id)
        .maybeSingle();
      if (!own) {
        ({ error } = await supabase
          .from('profiles')
          .insert([{ ...row, unique_id: newUniqueId() }]));
      } else {
        error = null;
      }
    }
    if (error) {
      console.log('ensureProfile: insert failed (non-fatal):', error.message);
      return false;
    }
    // M1/L8: no DOB or phone write here — only the server writes
    // those columns (signup/complete, /auth/profile/dob).
    return true;
  } catch (e: any) {
    // Non-fatal: the app works without the profile row; never block login.
    console.log('ensureProfile: skipped:', e?.message);
    return false;
  }
}
