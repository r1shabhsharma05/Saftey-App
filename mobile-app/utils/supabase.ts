import 'react-native-url-polyfill/auto';
import { createClient } from '@supabase/supabase-js';
import { AppState, Platform } from 'react-native';
import { secureGetItem, secureSetItem, secureRemoveItem } from './secureStorage';

// (M2) The session lives in the OS keychain/keystore via
// expo-secure-store, not plaintext AsyncStorage: the stored tokens
// are what an attacker needs to impersonate the user. On web there
// is no keychain: the Supabase session uses a sessionStorage-backed
// adapter (see below) — the other secureStorage consumers (queued
// SOS, emergency contacts) still live only in memory on web, so a
// reload clears them. A pre-M2 session still in AsyncStorage
// is migrated once on first read — no user is logged out by the move.

// 🚀 SUPABASE CONFIGURATION
// The anon key is publishable, but it is NOT inlined here: the single
// source is eas.json (preview + production env blocks) / the
// EXPO_PUBLIC_SUPABASE_ANON_KEY env var (see mobile-app/.env.example).
// A missing key fails fast with a clear message instead of silently
// falling back to a stale literal baked into the bundle (run-3 F-11.3:
// the old fallback literal drifted from eas.json). Never paste a key
// value into this file.
// L-18 (corrected): the old comment claimed the anon key "is not in
// the bundle" — it IS, verbatim, in git-tracked eas.json
// (extra.supabaseAnonKey), which EAS bakes into the build. That is
// fine — the anon key is publishable by design, not a secret — but
// the comment misled reviewers about what ships. Moving it to EAS
// secrets is an OWNER-STEP (it changes the build config, not code).
const supabaseUrl = process.env.EXPO_PUBLIC_SUPABASE_URL || 'https://xkfrsjtfbylhhrvibmxk.supabase.co';
const supabaseAnonKey = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY;
if (!supabaseAnonKey) {
  throw new Error(
    'EXPO_PUBLIC_SUPABASE_ANON_KEY is not set — set it in eas.json (EAS builds) or .env (local dev, see mobile-app/.env.example).'
  );
}

// B3: web session persistence. secureStorage is an in-memory Map on
// web, so a reload wiped the session (3 sign-ins in one browser test)
// and the PKCE verifier, which also broke web Google sign-in (M4).
// Web therefore gets a sessionStorage-backed adapter: it survives
// reloads and same-tab navigation and dies when the tab closes.
// TRADE-OFF, read before "fixing" this to localStorage: session
// tokens become readable by any script on this origin (XSS) — the
// in-memory store deliberately avoided that. sessionStorage is the
// middle ground; localStorage would persist across tab closes and
// is worse. Guarded for the Node static render (no window) with
// the same isNodeRender pattern as secureStorage.ts.
// NOTE: object-method form, not arrow properties — this Babel
// version rejects an annotated async arrow inside a ternary
// consequent ("Did not expect a type annotation here").
const webSessionStorageAdapter =
  Platform.OS === 'web' && typeof window !== 'undefined'
    ? {
        async getItem(key: string): Promise<string | null> {
          return window.sessionStorage.getItem(key);
        },
        async setItem(key: string, value: string): Promise<void> {
          window.sessionStorage.setItem(key, value);
        },
        async removeItem(key: string): Promise<void> {
          window.sessionStorage.removeItem(key);
        },
      }
    : null;

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    storage: webSessionStorageAdapter ?? {
      getItem: secureGetItem,
      setItem: secureSetItem,
      removeItem: secureRemoveItem,
    },
    autoRefreshToken: true,
    persistSession: true,
    // Web needs this so OAuth / magic-link redirects restore the session.
    detectSessionInUrl: Platform.OS === 'web',
  },
});

// React Native has no window-focus events for supabase-js to key its
// refresh timer on, so drive it from AppState (Supabase's RN guidance).
// Without this, a backgrounded app's session can lapse unrefreshed and
// the user finds themselves logged out despite persistSession: true.
if (Platform.OS !== 'web') {
  AppState.addEventListener('change', (state) => {
    if (state === 'active') supabase.auth.startAutoRefresh();
    else supabase.auth.stopAutoRefresh();
  });
}
