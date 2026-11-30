import React, { useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet, Pressable, ActivityIndicator, Platform } from 'react-native';
import { useRouter } from 'expo-router';
import * as Linking from 'expo-linking';
import Animated, { FadeInUp, FadeIn } from 'react-native-reanimated';
import { MaterialCommunityIcons } from '@expo/vector-icons';
import { supabase } from '../utils/supabase';
import { parseAuthDeepLink } from '../utils/deepLink';
import { showAppDialog } from '../utils/dialog';
import { friendlyAuthError } from '../utils/auth';
import AuthBackground from '../components/auth/Background';
import AuthBrand from '../components/auth/Brand';
import AuthInput from '../components/auth/Input';
import AuthButton from '../components/auth/Button';
import { AuthTheme } from '../constants/auth-theme';

/**
 * Password reset landing screen.
 *
 * "Forgot password" used to be a dead end: resetPasswordForEmail was
 * called with no redirectTo, so the email link resolved to the
 * Supabase site URL and went nowhere. The email now links here —
 * safelifeai://reset-password on native, and the web reset URL
 * (https://safelife-ai.vercel.app/reset-password?code=...) on web,
 * which this screen exchanges directly (M4). The link carries a
 * one-time PKCE code; exchanging it creates a recovery session, and
 * updateUser sets the new password. The root layout deliberately
 * does NOT bounce this screen to the tabs when that session appears.
 * (H1) The link is validated first (utils/deepLink.ts: our scheme +
 * this route) and implicit-flow tokens in the URL are never accepted.
 */
const RECOVERY_FLAG_KEY = 'safelife-recovery';

// M5: a recovery code exchanged in this visit. On web it also lives
// in sessionStorage so a reload inside the tab keeps it. The screen
// is only usable when this flag is set — a live session on its own
// (e.g. opened without a link) is NOT enough.
let recoveryCodeExchanged = false;

const setRecoveryExchanged = (): void => {
  recoveryCodeExchanged = true;
  if (Platform.OS === 'web' && typeof window !== 'undefined') {
    try {
      window.sessionStorage.setItem(RECOVERY_FLAG_KEY, '1');
    } catch {
      // Storage unavailable — the module flag still applies.
    }
  }
};

const wasRecoveryExchanged = (): boolean => {
  if (recoveryCodeExchanged) return true;
  if (Platform.OS === 'web' && typeof window !== 'undefined') {
    try {
      return window.sessionStorage.getItem(RECOVERY_FLAG_KEY) === '1';
    } catch {
      return false;
    }
  }
  return false;
};

const clearRecoveryExchanged = (): void => {
  recoveryCodeExchanged = false;
  if (Platform.OS === 'web' && typeof window !== 'undefined') {
    try {
      window.sessionStorage.removeItem(RECOVERY_FLAG_KEY);
    } catch {
      // Ignore — the module flag is already cleared.
    }
  }
};
export default function ResetPasswordScreen() {
  const router = useRouter();
  const [phase, setPhase] = useState<'checking' | 'ready' | 'invalid'>('checking');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [saving, setSaving] = useState(false);
  const handledRef = useRef(false);

  // M-02/M-05: clear the recovery flag when this screen goes away —
  // a genuine recovery leaves a reuse window for the tab lifetime
  // otherwise, and an abandoned screen must not stay "ready".
  useEffect(() => () => clearRecoveryExchanged(), []);

  useEffect(() => {
    // M4: on web the reset link is an https:// URL carrying ?code=
    // (the deep-link parser requires safelifeai://, so it cannot
    // consume it). Exchange the code here. M-02: ONLY a successful
    // exchange sets the recovery flag — the old fallback accepted a
    // live session + any ?code= (even a forged one) as a recovery,
    // which defeated the recovery-code requirement. The one
    // legitimate exception is supabase-js's own auto-exchange:
    // with detectSessionInUrl it may already have exchanged this
    // code at client init. That path is still a REAL code exchange,
    // and it is distinguishable: supabase-js emits PASSWORD_RECOVERY
    // for a recovery exchange (never SIGNED_IN), so this screen
    // accepts exactly that event in this visit — never a plain
    // live session. Residual (honest): if the auto-exchange and its
    // event both finish before this screen subscribes, the event is
    // missed and the link reads invalid — the user requests a fresh
    // link instead of getting a silently unlocked password change.
    if (Platform.OS === 'web' && typeof window !== 'undefined') {
      const code = new URLSearchParams(window.location.search).get('code');
      if (!code) {
        setPhase('invalid');
        return;
      }
      let done = false;
      const accept = () => {
        if (done) return;
        done = true;
        setRecoveryExchanged();
        setPhase('ready');
      };
      const { data: listener } = supabase.auth.onAuthStateChange((event) => {
        if (event === 'PASSWORD_RECOVERY') accept();
      });
      void (async () => {
        const { error } = await supabase.auth.exchangeCodeForSession(code);
        if (!error) {
          accept();
          return;
        }
        // Exchange failed and no PASSWORD_RECOVERY arrived: the code
        // is forged, spent, or expired — invalid, full stop. (A
        // recovery event arriving a beat later still accepts via
        // the listener above, until this timeout settles it.)
        setTimeout(() => {
          if (!done) {
            done = true;
            setPhase('invalid');
          }
        }, 500);
      })();
      return () => {
        listener?.subscription.unsubscribe();
      };
    }

    const consume = async (url: string) => {
      if (handledRef.current) return;
      handledRef.current = true;
      try {
        const link = parseAuthDeepLink(url, 'reset-password');
        if (!link || link.error) {
          setPhase('invalid');
          return;
        }

        if (link.code) {
          const { error } = await supabase.auth.exchangeCodeForSession(link.code);
          if (!error) setRecoveryExchanged();
          setPhase(error ? 'invalid' : 'ready');
          return;
        }

        // No PKCE code: an implicit-token link is not accepted (H1).
        setPhase('invalid');
      } catch {
        setPhase('invalid');
      }
    };

    Linking.getInitialURL().then(async (url) => {
      if (url) {
        consume(url);
      } else if (!handledRef.current) {
        // M5: opened without a link — a live session alone is NOT a
        // recovery. Only a code exchanged in this visit unlocks it.
        if (!handledRef.current) setPhase(wasRecoveryExchanged() ? 'ready' : 'invalid');
      }
    });
    const sub = Linking.addEventListener('url', ({ url }) => consume(url));
    return () => sub.remove();
  }, []);

  const handleSave = async () => {
    // H3: minimum 8, not 6 (same as register).
    if (password.length < 8) {
      showAppDialog('Weak Password', 'Password must be at least 8 characters long.');
      return;
    }
    if (password !== confirm) {
      showAppDialog('Passwords Do Not Match', 'Type the same new password in both fields.');
      return;
    }
    setSaving(true);
    try {
      const { error } = await supabase.auth.updateUser({ password });
      if (error) {
        showAppDialog('Reset Failed', friendlyAuthError(error));
        return;
      }
      // M5: revoke every OTHER session — a stolen session must not
      // survive the victim resetting the password. Best-effort: the
      // password is already changed, so a revoke failure is logged,
      // not reported as a reset failure.
      try {
        await supabase.auth.signOut({ scope: 'others' });
      } catch (e: any) {
        console.log('reset-password: revoking other sessions failed:', e?.message);
      }
      clearRecoveryExchanged();
      showAppDialog('Password Updated', 'Your new password is set. Other devices have been signed out. You are signed in.', [
        { text: 'OK', onPress: () => router.replace('/(tabs)') },
      ]);
    } catch (e: any) {
      showAppDialog('Reset Failed', friendlyAuthError(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <AuthBackground>
      <View style={styles.root}>
        <Animated.View entering={FadeIn.duration(500)} style={styles.brand}>
          <AuthBrand compact />
        </Animated.View>

        <Animated.View entering={FadeInUp.delay(120).duration(500)} style={styles.card}>
          <View style={styles.iconWrap}>
            <MaterialCommunityIcons name="lock-reset" size={52} color="#fff" />
          </View>
          <Text style={styles.headline}>Set New Password</Text>

          {phase === 'checking' && (
            <>
              <Text style={styles.sub}>Verifying your reset link…</Text>
              <ActivityIndicator color="#fff" style={{ marginTop: 24 }} />
            </>
          )}

          {phase === 'invalid' && (
            <>
              <Text style={styles.sub}>
                This reset link is invalid or has expired. Request a fresh one from the
                sign-in screen (Forgot Password).
              </Text>
              <AuthButton
                title="Back to Sign In"
                onPress={() => router.replace('/login')}
                style={styles.cta}
              />
            </>
          )}

          {phase === 'ready' && (
            <>
              <Text style={styles.sub}>Choose a new password for your guardian account.</Text>
              <AuthInput
                icon="lock-outline"
                placeholder="New password"
                value={password}
                onChangeText={setPassword}
                secureTextEntry
                autoCorrect={false}
                containerStyle={styles.field}
              />
              <AuthInput
                icon="lock-check-outline"
                placeholder="Confirm new password"
                value={confirm}
                onChangeText={setConfirm}
                secureTextEntry
                autoCorrect={false}
                containerStyle={styles.field}
              />
              <AuthButton
                title="Set New Password"
                onPress={handleSave}
                loading={saving}
                style={styles.cta}
              />
              <View style={styles.switchRow}>
                <Text style={styles.switchText}>Remembered it? </Text>
                <Pressable onPress={() => router.replace('/login')} hitSlop={8}>
                  <Text style={styles.switchLink}>Log In</Text>
                </Pressable>
              </View>
            </>
          )}
        </Animated.View>
      </View>
    </AuthBackground>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, paddingHorizontal: 30, paddingTop: 80, alignItems: 'center' },
  brand: { marginBottom: 40 },
  // E6: desktop auth screens were full-width cards — cap the card
  // and centre it instead.
  card: { width: '100%', maxWidth: 480, alignSelf: 'center', alignItems: 'center' },
  iconWrap: {
    width: 110,
    height: 110,
    borderRadius: 55,
    backgroundColor: AuthTheme.colors.pill,
    borderWidth: 1,
    borderColor: AuthTheme.colors.pillBorder,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 26,
    shadowColor: '#7cc4ff',
    shadowOpacity: 0.5,
    shadowRadius: 28,
    elevation: 10,
  },
  headline: {
    color: AuthTheme.colors.heading,
    fontFamily: AuthTheme.fonts.headline,
    fontSize: 30,
    textAlign: 'center',
  },
  sub: {
    color: AuthTheme.colors.subtext,
    fontFamily: AuthTheme.fonts.body,
    fontSize: 14,
    textAlign: 'center',
    marginTop: 12,
    lineHeight: 21,
  },
  field: { width: '100%', marginTop: 18 },
  cta: { width: '100%', marginTop: 26, marginBottom: 20 },
  switchRow: { flexDirection: 'row', alignItems: 'center' },
  switchText: { color: AuthTheme.colors.subtext, fontFamily: AuthTheme.fonts.body, fontSize: 14 },
  switchLink: {
    color: '#fff',
    fontFamily: AuthTheme.fonts.bodyBold,
    fontSize: 14,
    textDecorationLine: 'underline',
  },
});
