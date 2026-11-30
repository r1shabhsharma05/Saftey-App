import React, { useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  Pressable,
  ScrollView,
  KeyboardAvoidingView,
  Platform,
} from 'react-native';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Linking from 'expo-linking';
import Animated, { FadeInUp, FadeIn } from 'react-native-reanimated';
import { LinearGradient } from 'expo-linear-gradient';
import { supabase } from '../utils/supabase';
import { showAppDialog } from '../utils/dialog';
import { ensureProfile, friendlyAuthError } from '../utils/auth';
import { getBackendUrl } from '../utils/backendUrl';
import { setDobBackfillInProgress, refreshSessionWithDob, persistDobBackfill, readDobBackfillIntent, clearDobBackfillIntent } from '../utils/dobGate';
import { checkLoginPrecheck, recordLoginFailed, requestLegacyLogin, requestForgotPassword, submitProfileDob } from '../utils/phoneAuth';
import { validateDateOfBirth } from '../utils/dob';
import { DEFAULT_COUNTRY, nationalDigitsValid, phoneValidationError, toE164, type CountryOption } from '../utils/phone';
import { PRIVACY_URL, TERMS_URL } from '../constants/legal';
import { phoneToAuthEmail } from '../utils/phoneAuthEmail';
import GlobeWireframe from '../components/GlobeWireframe';
import TurnstileWidget, { type TurnstileWidgetHandle } from '../components/TurnstileWidget';
import AuthInput from '../components/auth/Input';
import AuthButton from '../components/auth/Button';
import CountryPicker from '../components/auth/CountryPicker';
import SocialButton, { OrDivider } from '../components/auth/SocialButton';
import { signInWithGoogle } from '../utils/googleAuth';
import { AuthTheme } from '../constants/auth-theme';

const BACKEND_URL = getBackendUrl();

/**
 * Login — the landing page's globe auth design, in the app:
 * black background, rotating wireframe globe hero, dark card with
 * the Sign in / Create account toggle, white Google button, and
 * the white submit button.
 *
 * Login is by MOBILE NUMBER + password, direct — no OTP, no SMS
 * code step. Supabase auth is email-based, so the phone maps to a
 * synthetic address (utils/phoneAuthEmail) that register computes
 * the same way, and signInWithPassword runs straight against it.
 * Accounts created before that flow, under their real email, log in
 * via POST /auth/login/legacy (H2): the derived sign-in fails, then
 * the server verifies the password against the legacy email and
 * migrates the account to the derived address.
 */
export default function LoginScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const [country, setCountry] = useState<CountryOption>(DEFAULT_COUNTRY);
  const [phone, setPhone] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [googleBusy, setGoogleBusy] = useState(false);
  // H1/H3/M2: Turnstile token for the forgot-password call, for
  // recording a failed login (POST /auth/login/failed), and — since
  // Supabase CAPTCHA protection went on — for the sign-in request
  // itself (options.captchaToken). The precheck is read-only since
  // the M2 fix and takes no token.
  // Null while the widget is unconfigured or unsolved — the server
  // decides (fail-open while TURNSTILE_SECRET_KEY is unset, hard
  // 400 once it is set). M-03: the widget ref resets the challenge
  // after each verified use, so a spent single-use token is never
  // reused.
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const turnstileRef = useRef<TurnstileWidgetHandle | null>(null);

  // H15 age gate for Google sign-in (mirror of register.tsx):
  // pre-gate Google accounts never passed signup/complete's DOB
  // check. The DOB field below only appears when a Google sign-in
  // lands without a DOB on record — the user enters it, then taps
  // Google again.
  const [dateOfBirth, setDateOfBirth] = useState('');
  const [googleDobNeeded, setGoogleDobNeeded] = useState(false);

  // L7: a DOB backfill intent survived the web OAuth redirect (the
  // user typed a DOB, tapped Google, and came back DOB-less). Show
  // the prompt with the typed DOB prefilled instead of leaving the
  // user on a bare login screen.
  useEffect(() => {
    const intent = readDobBackfillIntent();
    if (intent) {
      setDateOfBirth(intent.dob);
      setGoogleDobNeeded(true);
    }
  }, []);

  // Direct sign-in: mobile number + password, no code step. The
  // phone maps to the synthetic Supabase email register used, so
  // signInWithPassword runs straight away — no backend call, no
  // SMS. The precheck below is the only backend touch, and it
  // fails OPEN when the backend cannot be reached.
  const handleLogin = async () => {
    const cleanPhone = phone.trim();
    if (!cleanPhone || !password) {
      showAppDialog('Missing Details', 'Please enter your mobile number and password.');
      return;
    }
    if (!nationalDigitsValid(country.dial, cleanPhone)) {
      showAppDialog(
        'Invalid Phone',
        phoneValidationError(country.dial, cleanPhone) ||
          'Please enter a valid mobile number for the selected country.'
      );
      return;
    }

    const authEmail = phoneToAuthEmail(toE164(country.dial, cleanPhone));
    setLoading(true);
    try {
      // (2.4) Per-email login-attempt precheck BEFORE sign-in: the
      // backend 429s when this email's failed-attempt budget is
      // spent. On 429 do NOT attempt sign-in. On network error to
      // the precheck (reached:false) proceed — fail-open for
      // availability, since Supabase still enforces its own
      // server-side limits. M2: the precheck is read-only now — it
      // spends nothing, so a legit login no longer burns its own
      // budget and no unauthenticated caller can burn a victim's.
      const precheck = await checkLoginPrecheck(BACKEND_URL, authEmail);
      if (!precheck.allowed) {
        showAppDialog(
          'Too Many Attempts',
          precheck.retryAfterSeconds
            ? `Too many login attempts for this account. Try again in ${precheck.retryAfterSeconds} seconds.`
            : 'Too many login attempts for this account. Try again later.'
        );
        return;
      }
      // H15 race guard (utils/dobGate.ts): if the DOB field already
      // holds a valid DOB, this sign-in is a backfill attempt — arm
      // the guard BEFORE sign-in so the root layout's DOB backstop
      // cannot sign the fresh session out while the POST below is
      // in flight. Cleared in the finally below on every exit.
      if (validateDateOfBirth(dateOfBirth).ok) setDobBackfillInProgress(true);
      let { data, error } = await supabase.auth.signInWithPassword({
        email: authEmail,
        password,
        // Supabase CAPTCHA protection is ON: the password request is
        // rejected with captcha_failed unless the solved Turnstile
        // token rides along (the widget alone does not supply it).
        options: { captchaToken: turnstileToken ?? undefined },
      });
      if (error) {
        if (/email not confirmed/i.test(error.message)) {
          // L2: phone accounts have no mailbox at the derived
          // address, so there is no confirmation link to resend —
          // the old "Resend Link" button was a dead end.
          // Confirmation is off (mailer_autoconfirm), so this should
          // not happen; if it does, support must fix the account.
          showAppDialog(
            'Account Not Verified',
            'This account needs email verification, but phone accounts have no email inbox to send it to. Please contact support.'
          );
          return;
        }
        if (/invalid login credentials/i.test(error.message)) {
          // M2: this sign-in failed — record the strike so the
          // budget counts failed attempts only, then reset the
          // widget (M-03): the token just spent is single-use.
          await recordLoginFailed(BACKEND_URL, authEmail, turnstileToken ?? undefined);
          turnstileRef.current?.reset();
          // H2: maybe a legacy real-email account (created before
          // the derived-email flow). The server verifies the
          // password against the legacy email and migrates the
          // account; every failure reads exactly like a wrong
          // password, so nothing about legacy existence leaks.
          const legacy = await requestLegacyLogin(
            BACKEND_URL,
            toE164(country.dial, cleanPhone),
            password
          );
          if (legacy.reached && legacy.success && legacy.accessToken && legacy.refreshToken) {
            const settled = await supabase.auth.setSession({
              access_token: legacy.accessToken,
              refresh_token: legacy.refreshToken,
            });
            if (!settled.error && settled.data.session && settled.data.user) {
              // setSession's data is { user: User | null, session:
              // Session | null } — rebuild the sign-in shape so the
              // continuation below keeps its narrowed type.
              data = { user: settled.data.user, session: settled.data.session };
              error = null;
            }
          }
        }
        // A spent/expired token fails as captcha_failed — reset the
        // widget so the next attempt gets a fresh challenge.
        if (error && /captcha/i.test(error.message)) turnstileRef.current?.reset();
        if (error) {
          showAppDialog('Login Failed', friendlyAuthError(error));
          return;
        }
      }
      if (data.session && data.user) {
        let user = data.user;
        // H15 age gate for password sign-in (mirror of the Google
        // handler above): pre-gate accounts never passed
        // signup/complete's DOB check. A missing/invalid DOB fails
        // closed — sign out, reveal the DOB field, and let the user
        // enter a DOB and sign in again; on the retry the DOB on
        // record here is posted to /auth/profile/dob before entry.
        // (The root layout re-checks every session as a backstop.)
        const metaDob = (data.user.user_metadata as Record<string, unknown> | undefined)
          ?.date_of_birth;
        if (typeof metaDob !== 'string' || !validateDateOfBirth(metaDob).ok) {
          const dob = validateDateOfBirth(dateOfBirth);
          if (!dob.ok) {
            await supabase.auth.signOut();
            setGoogleDobNeeded(true);
            showAppDialog(
              'Date of Birth Required',
              'This account has no date of birth on record — you must be at least 13 to use SafeLife. Please enter your date of birth in the field below, then sign in again.'
            );
            return;
          }
          const posted = await submitProfileDob(BACKEND_URL, dob.iso);
          if (!posted.reached || !posted.success) {
            await supabase.auth.signOut();
            showAppDialog(
              'Sign-In Incomplete',
              posted.reached
                ? posted.error || 'Your date of birth could not be saved. Please try signing in again.'
                : 'Could not reach the SafeLife servers. Please check your internet and try signing in again.'
            );
            return;
          }
          // DOB saved server-side — the persisted backfill intent is
          // spent, so clear it (it must not re-prompt on next launch).
          clearDobBackfillIntent();
          // DOB saved server-side — pull it into the local JWT
          // before the layout's DOB backstop re-checks (see
          // refreshSessionWithDob). A failed refresh fails closed:
          // sign out; the next sign-in lands with the DOB on record.
          const refreshed = await refreshSessionWithDob();
          if (!refreshed) {
            await supabase.auth.signOut();
            showAppDialog(
              'Sign-In Incomplete',
              'Your date of birth was saved, but the sign-in could not be refreshed. Please sign in again.'
            );
            return;
          }
          user = refreshed;
        }
        await ensureProfile(user);
        router.replace('/(tabs)');
      } else {
        // No error but no session either: never fail silently.
        showAppDialog('Sign-In Incomplete', 'Sign-in did not finish. Please try again.');
      }
    } catch (e: any) {
      showAppDialog('Login Failed', friendlyAuthError(e));
    } finally {
      setLoading(false);
      setDobBackfillInProgress(false);
    }
  };

  const handleGoogle = async () => {
    // In-flight guard: rapid taps used to stack multiple auth browser
    // sessions on top of each other.
    if (googleBusy) return;
    setGoogleBusy(true);
    try {
      // H15 race guard (utils/dobGate.ts): if the DOB field already
      // holds a valid DOB, this tap is a backfill attempt — arm the
      // guard BEFORE the OAuth flow starts, so the root layout's
      // DOB backstop cannot sign the fresh session out while the
      // POST below is in flight. Covers both landing routes (the
      // WebBrowser session and the auth-callback deep link).
      // Cleared in the finally below on every exit.
      // L7: persist the typed DOB too — on web the OAuth redirect
      // reloads the page, wiping the field; the layout + this
      // screen read the persisted intent back after the redirect.
      const dobCheck = validateDateOfBirth(dateOfBirth);
      if (dobCheck.ok) {
        setDobBackfillInProgress(true);
        persistDobBackfill(dobCheck.iso);
      }
      const { error } = await signInWithGoogle();
      if (error) {
        showAppDialog('Google Sign-In Unavailable', error);
        return;
      }
      // H15 age gate for Google sign-in, mirroring register.tsx's
      // handleGoogle: OAuth creates the Supabase session directly,
      // so signup/complete's DOB check never ran for pre-gate
      // Google accounts. Check the DOB on record BEFORE the session
      // is allowed to proceed into the tabs.
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const user = session?.user;
      if (!user) return; // user cancelled — no session, nothing to gate
      const metaDob = (user.user_metadata as Record<string, unknown> | undefined)?.date_of_birth;
      if (typeof metaDob === 'string' && validateDateOfBirth(metaDob).ok) {
        // DOB already on record — skip the prompt and the POST.
        await ensureProfile(user);
        return;
      }
      // No DOB on record: the DOB field revealed below is the prompt
      // (same input + validation as register.tsx). Nothing is
      // completed until a valid DOB is posted to /auth/profile/dob.
      const dob = validateDateOfBirth(dateOfBirth);
      if (!dob.ok) {
        // Fail closed: drop the fresh Google session so the root
        // layout's auth listener cannot carry an under-gated account
        // into the tabs, reveal the DOB field, and tell the user to
        // enter a DOB and tap Google again.
        await supabase.auth.signOut();
        setGoogleDobNeeded(true);
        showAppDialog(
          'Date of Birth Required',
          'Google sign-in needs your date of birth — you must be at least 13. Please enter it in the date of birth field below, then tap Continue with Google again.'
        );
        return;
      }
      const posted = await submitProfileDob(BACKEND_URL, dob.iso);
      if (!posted.reached || !posted.success) {
        // Fail closed: no DOB on record → no entry into the app.
        await supabase.auth.signOut();
        showAppDialog(
          'Sign-In Incomplete',
          posted.reached
            ? posted.error || 'Your date of birth could not be saved. Please try signing in again.'
            : 'Could not reach the SafeLife servers. Please check your internet and try signing in again.'
        );
        return;
      }
      // DOB saved server-side — the persisted backfill intent is
      // spent, so clear it (it must not re-prompt on next launch).
      clearDobBackfillIntent();
      // DOB saved server-side — pull it into the local JWT before
      // the layout's DOB backstop re-checks (see
      // refreshSessionWithDob). A failed refresh fails closed: sign
      // out; the next sign-in lands with the DOB on record.
      const refreshed = await refreshSessionWithDob();
      if (!refreshed) {
        await supabase.auth.signOut();
        showAppDialog(
          'Sign-In Incomplete',
          'Your date of birth was saved, but the sign-in could not be refreshed. Please sign in again.'
        );
        return;
      }
      await ensureProfile(refreshed);
      // On success the root layout's auth listener navigates to the tabs.
    } catch (e: any) {
      showAppDialog('Google Sign-In Unavailable', friendlyAuthError(e));
    } finally {
      setGoogleBusy(false);
      setDobBackfillInProgress(false);
    }
  };

  const handleForgotPassword = () => {
    // One generic message regardless of whether the number has an
    // account — the old flow resolved the phone first and told the
    // caller 'No account found' (2.3).
    showAppDialog(
      'Reset Password',
      "Enter your mobile number above, then tap OK and we'll send a reset link if an account exists for it.",
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'OK',
          onPress: async () => {
            if (!phone.trim() || !nationalDigitsValid(country.dial, phone.trim())) {
              showAppDialog('Invalid Phone', 'Please enter a valid mobile number first.');
              return;
            }
            const res = await requestForgotPassword(
              BACKEND_URL,
              toE164(country.dial, phone.trim()),
              turnstileToken ?? undefined
            );
            // M-03: the token just spent is single-use — reset the
            // widget so the next call gets a fresh one.
            turnstileRef.current?.reset();
            // H1: "Email Sent" only when the server actually accepted
            // it — the old dialog said so whenever the backend was
            // merely reached, including on a 400.
            showAppDialog(
              res.reached && res.success
                ? 'Email Sent'
                : res.reached
                  ? 'Reset Failed'
                  : 'No Connection',
              res.reached && res.success
                ? 'If an account exists for this number, a reset link was sent.'
                : res.reached
                  ? 'The reset link could not be sent. Please try again.'
                  : 'Could not reach the SafeLife servers. Check your internet and try again.'
            );
          },
        },
      ]
    );
  };

  return (
    <View style={styles.root}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        style={styles.flex}
      >
        <ScrollView
          contentContainerStyle={[styles.scroll, { paddingTop: insets.top + 16 }]}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
        >
          <Animated.View entering={FadeIn.duration(500)} style={styles.hero}>
            <GlobeWireframe size={200} />
            <LinearGradient colors={['transparent', '#000000']} style={styles.heroFade} />
          </Animated.View>

          <Animated.View entering={FadeInUp.delay(100).duration(500)}>
            <Text style={styles.headline}>Welcome back</Text>
            <Text style={styles.sub}>Log in to your guardian network.</Text>
          </Animated.View>

          <Animated.View entering={FadeInUp.delay(180).duration(500)} style={styles.card}>
            <View style={styles.toggleRow}>
              <Pressable style={[styles.toggleBtn, styles.toggleActive]} hitSlop={6}>
                <Text style={styles.toggleActiveText}>Sign in</Text>
              </Pressable>
              <Pressable
                style={styles.toggleBtn}
                onPress={() => router.push('/register')}
                hitSlop={6}
              >
                <Text style={styles.toggleText}>Create account</Text>
              </Pressable>
            </View>

            <SocialButton provider="google" onPress={handleGoogle} variant="light" />

            {googleDobNeeded && (
              <>
                <AuthInput
                  icon="calendar-outline"
                  placeholder="Date of birth (YYYY-MM-DD)"
                  value={dateOfBirth}
                  onChangeText={setDateOfBirth}
                  keyboardType="numbers-and-punctuation"
                  autoCapitalize="none"
                  autoCorrect={false}
                  containerStyle={styles.fieldGap}
                />
                <Text style={styles.dobHint}>You must be at least 13 years old to use SafeLife.</Text>
              </>
            )}

            <OrDivider label="or continue with mobile" />

            <View style={styles.phoneRow}>
              <CountryPicker value={country} onChange={setCountry} />
              <View style={styles.phoneInput}>
                <AuthInput
                  icon="phone-outline"
                  placeholder="Mobile number"
                  value={phone}
                  onChangeText={setPhone}
                  keyboardType="phone-pad"
                />
              </View>
            </View>
            <AuthInput
              icon="lock-outline"
              placeholder="Password"
              value={password}
              onChangeText={setPassword}
              secureTextEntry
              secureToggle
              containerStyle={styles.fieldGap}
            />
            <Pressable onPress={handleForgotPassword} hitSlop={10}>
              <Text style={styles.forgot}>Forgot Password?</Text>
            </Pressable>

            <TurnstileWidget ref={turnstileRef} onToken={setTurnstileToken} />

            <AuthButton
              title="Sign In"
              onPress={handleLogin}
              loading={loading}
              variant="white"
              style={styles.cta}
            />

            <View style={styles.switchRow}>
              <Text style={styles.switchText}>Don&apos;t have an account? </Text>
              <Pressable onPress={() => router.push('/register')} hitSlop={8}>
                <Text style={styles.switchLink}>Sign Up</Text>
              </Pressable>
            </View>
          </Animated.View>

          <View style={styles.termsRow}>
            <Pressable onPress={() => Linking.openURL(TERMS_URL)} hitSlop={8}>
              <Text style={styles.termsLink}>Terms of Service</Text>
            </Pressable>
            <Text style={styles.termsSep}> | </Text>
            <Pressable onPress={() => Linking.openURL(PRIVACY_URL)} hitSlop={8}>
              <Text style={styles.termsLink}>Privacy Policy</Text>
            </Pressable>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#000' },
  flex: { flex: 1 },
  scroll: {
    flexGrow: 1,
    paddingHorizontal: 24,
    paddingBottom: 30,
    justifyContent: 'center',
  },
  hero: { alignItems: 'center', height: 208, marginBottom: 8 },
  heroFade: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: 48,
  },
  headline: {
    color: '#fff',
    fontFamily: AuthTheme.fonts.headline,
    fontSize: 28,
    textAlign: 'center',
  },
  sub: {
    color: AuthTheme.colors.subtext,
    fontFamily: AuthTheme.fonts.body,
    fontSize: 14,
    textAlign: 'center',
    marginTop: 8,
    marginBottom: 22,
  },
  card: {
    backgroundColor: '#0a0a0a',
    borderWidth: 1,
    borderColor: '#27272a',
    borderRadius: 16,
    padding: 24,
    // E6: desktop auth screens were full-width cards — cap the card
    // and centre it instead.
    maxWidth: 480,
    width: '100%',
    alignSelf: 'center',
  },
  toggleRow: {
    flexDirection: 'row',
    backgroundColor: '#18181b',
    borderRadius: 999,
    padding: 4,
    marginBottom: 20,
  },
  toggleBtn: {
    flex: 1,
    height: 36,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  toggleActive: { backgroundColor: '#fff' },
  toggleText: { color: '#a1a1aa', fontFamily: AuthTheme.fonts.label, fontSize: 14 },
  toggleActiveText: { color: '#000', fontFamily: AuthTheme.fonts.label, fontSize: 14 },
  fieldGap: { marginTop: 14 },
  dobHint: {
    color: AuthTheme.colors.subtext,
    fontFamily: AuthTheme.fonts.body,
    fontSize: 12,
    marginTop: 6,
  },
  // E3: the country picker dropdown is clipped behind the password
  // field — the picker is inside phoneRow, and the password field is
  // a LATER sibling, so it paints above the dropdown. The row itself
  // must stack above the fields below it.
  phoneRow: { flexDirection: 'row', gap: 10, alignItems: 'flex-start', zIndex: 10, elevation: 10 },
  phoneInput: { flex: 1 },
  forgot: {
    color: '#fff',
    fontFamily: AuthTheme.fonts.label,
    fontSize: 13,
    textAlign: 'right',
    marginTop: 14,
    marginBottom: 22,
  },
  cta: { marginBottom: 22 },
  switchRow: { flexDirection: 'row', justifyContent: 'center', alignItems: 'center' },
  switchText: { color: AuthTheme.colors.subtext, fontFamily: AuthTheme.fonts.body, fontSize: 14 },
  switchLink: {
    color: '#fff',
    fontFamily: AuthTheme.fonts.bodyBold,
    fontSize: 14,
    textDecorationLine: 'underline',
  },
  termsRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    marginTop: 28,
  },
  termsLink: {
    color: AuthTheme.colors.faint,
    fontFamily: AuthTheme.fonts.body,
    fontSize: 12,
    textDecorationLine: 'underline',
  },
  termsSep: {
    color: AuthTheme.colors.faint,
    fontFamily: AuthTheme.fonts.body,
    fontSize: 12,
  },
});
