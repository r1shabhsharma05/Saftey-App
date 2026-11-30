// H15 DOB-backfill race guard.
//
// login.tsx and register.tsx set this flag while backfilling a
// pre-gate account's date of birth (POST /auth/profile/dob +
// session refresh). The root layout's DOB backstop reads it before signing
// out a session whose LOCAL JWT still lacks
// user_metadata.date_of_birth: while a backfill is in flight the
// sign-out would kill the very session the POST authenticates with
// (its Authorization header comes from that session) and strand
// the user signed out on /login.
//
// The flag is set BEFORE the sign-in that creates the session
// (login.tsx handleLogin/handleGoogle and register.tsx
// handleGoogle set it before signInWithPassword /
// signInWithGoogle), so no ordering between the auth listener
// and the login handler can beat it — the session cannot exist
// before the flag. It is cleared on EVERY exit of those handlers
// (finally), and it self-expires after 10 minutes, so a stuck flag
// can never permanently disable the backstop: worst case the gate
// is deferred for one sign-in window, and the backstop still runs
// on the next launch or session change. Fail-closed by
// construction: the layout only DEFERS the sign-out while a
// backfill is in flight — it never routes a DOB-less session into
// the tabs.

import type { User } from '@supabase/supabase-js';
import { supabase } from './supabase';
import { validateDateOfBirth } from './dob';

const DOB_BACKFILL_WINDOW_MS = 10 * 60 * 1000;
const DOB_BACKFILL_FLAG_KEY = 'safelife-dob-backfill';
const DOB_BACKFILL_INTENT_KEY = 'safelife-dob-backfill-intent';

let backfillStartedAt = 0;
// Native-only copy of the typed DOB (module memory survives the
// in-app auth-browser session, but not a web page reload).
let backfillDob: string | null = null;

export interface DobBackfillIntent {
  dob: string;
  startedAt: number;
}

// L7: the typed DOB + the backfill intent must survive the web
// Google OAuth redirect, which reloads the page and wipes module
// memory. Persisted in window.sessionStorage on web (dies with the
// tab, like the 10-minute window). WHY sessionStorage directly and
// not the secureStorage helper: secureStorage is an in-memory Map
// on web, so it would be wiped by the very redirect this has to
// survive — the same reason the flag below already uses
// sessionStorage. On native the value stays in module memory.
export function persistDobBackfill(dobIso: string): void {
  backfillDob = dobIso;
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.setItem(
        DOB_BACKFILL_INTENT_KEY,
        JSON.stringify({ dob: dobIso, startedAt: Date.now() })
      );
    } catch {
      // Storage unavailable — the module copy still applies.
    }
  }
}

export function readDobBackfillIntent(): DobBackfillIntent | null {
  if (backfillDob) return { dob: backfillDob, startedAt: backfillStartedAt || Date.now() };
  if (typeof window !== 'undefined') {
    try {
      const stored = window.sessionStorage.getItem(DOB_BACKFILL_INTENT_KEY);
      if (stored) {
        const parsed = JSON.parse(stored) as { dob?: unknown; startedAt?: unknown };
        if (
          typeof parsed.dob === 'string' &&
          validateDateOfBirth(parsed.dob).ok &&
          typeof parsed.startedAt === 'number' &&
          Date.now() - parsed.startedAt < DOB_BACKFILL_WINDOW_MS
        ) {
          return { dob: parsed.dob, startedAt: parsed.startedAt };
        }
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function clearDobBackfillIntent(): void {
  backfillDob = null;
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.removeItem(DOB_BACKFILL_INTENT_KEY);
    } catch {
      // Ignore — the module copy is already cleared.
    }
  }
}

export function setDobBackfillInProgress(active: boolean): void {
  backfillStartedAt = active ? Date.now() : 0;
  // L7: the flag must survive the web Google OAuth redirect, which
  // reloads the page and wipes module memory. Persist it in
  // sessionStorage on web (dies with the tab, like the flag's
  // 10-minute window); module memory only on native. Guarded for
  // the Node static render (no window).
  if (typeof window !== 'undefined') {
    try {
      if (active) window.sessionStorage.setItem(DOB_BACKFILL_FLAG_KEY, String(Date.now()));
      else window.sessionStorage.removeItem(DOB_BACKFILL_FLAG_KEY);
    } catch {
      // Storage unavailable — the module flag still applies.
    }
  }
}

export function isDobBackfillInProgress(): boolean {
  if (backfillStartedAt !== 0 && Date.now() - backfillStartedAt < DOB_BACKFILL_WINDOW_MS) {
    return true;
  }
  if (typeof window !== 'undefined') {
    try {
      const stored = window.sessionStorage.getItem(DOB_BACKFILL_FLAG_KEY);
      if (stored) {
        const startedAt = Number(stored);
        if (Number.isFinite(startedAt) && Date.now() - startedAt < DOB_BACKFILL_WINDOW_MS) {
          return true;
        }
      }
    } catch {
      return false;
    }
  }
  return false;
}

// After POST /auth/profile/dob succeeds, the DOB lives server-side
// but the local JWT still carries the old user_metadata — the root
// layout's DOB backstop reads the LOCAL session, so it would sign
// this session out. Refresh the session so the new JWT carries
// user_metadata.date_of_birth BEFORE the backstop re-checks:
// refreshSession() re-fetches the user from Supabase and fires
// TOKEN_REFRESHED, which updates the layout's session state.
// Returns the refreshed user, or null when the refresh failed or
// the fresh JWT still lacks a valid DOB — the caller signs out,
// fail-closed (the DOB is saved server-side, so the next sign-in
// lands with it on record). Shared by login.tsx and register.tsx.
export async function refreshSessionWithDob(): Promise<User | null> {
  const { data, error } = await supabase.auth.refreshSession();
  if (error || !data.session?.user) return null;
  const metaDob = (data.session.user.user_metadata as Record<string, unknown> | undefined)
    ?.date_of_birth;
  if (typeof metaDob !== 'string' || !validateDateOfBirth(metaDob).ok) return null;
  return data.session.user;
}
