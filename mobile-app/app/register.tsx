import React, { useRef, useState } from 'react';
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
import { checkLoginPrecheck, submitProfileDob, requestSignupCode, verifySignupCode, completeSignup } from '../utils/phoneAuth';
import { validateDateOfBirth } from '../utils/dob';
import { DEFAULT_COUNTRY, nationalDigitsValid, phoneValidationError, toE164, type CountryOption } from '../utils/phone';
import { PRIVACY_URL, TERMS_URL } from '../constants/legal';
import { phoneToAuthEmail } from '../utils/phoneAuthEmail';
import GlobeWireframe from '../components/GlobeWireframe';
import OtpCubes, { type OtpPhase } from '../components/OtpCubes';
import TurnstileWidget, { type TurnstileWidgetHandle } from '../components/TurnstileWidget';
import AuthInput from '../components/auth/Input';
import AuthButton from '../components/auth/Button';
import CountryPicker from '../components/auth/CountryPicker';
import SocialButton, { OrDivider } from '../components/auth/SocialButton';
import { signInWithGoogle } from '../utils/googleAuth';
import { setDobBackfillInProgress, refreshSessionWithDob, persistDobBackfill, clearDobBackfillIntent } from '../utils/dobGate';
import { AuthTheme } from '../constants/auth-theme';

const BACKEND_URL = getBackendUrl();

/**
 * Register — the landing page's globe auth design, in the app:
 * black background, rotating wireframe globe hero, dark card with
 * the Sign in / Create account toggle, white Google button, and
 * the white submit button.
 *
 * Signup is proof-gated (C1): details first, then the 6-digit SMS
 * code (OtpCubes) — the account is created server-side only after
 * the phone is proven (completeSignup with the proof token), under
 * the derived auth email (utils/phoneAuthEmail). The real email is
 * the contact email only (metadata contact_email + profiles row),
 * never the auth identity. There is no direct client signUp here —
 * a caller who never verified the phone cannot create an account.
 * Login stays direct mobile+password (login.tsx); only signup got
 * its proof back.
 */
export default function RegisterScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [country, setCountry] = useState<CountryOption>(DEFAULT_COUNTRY);
  const [phone, setPhone] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  // H15 age gate: YYYY-MM-DD, validated client-side (age >= 13)
  // before any signup attempt. The server re-checks it in
  // signup/complete (H15) — the proof-gated signup is server-side,
  // so this client check is the early copy only, not the gate.
  const [dateOfBirth, setDateOfBirth] = useState('');
  const [loading, setLoading] = useState(false);
  const [googleBusy, setGoogleBusy] = useState(false);
  // H3/M2: Turnstile token for the code request + the post-signup
  // sign-in precheck. The signup itself is proof-gated server-side
  // (C1) — the token is defence-in-depth, not the gate. M-03: the
  // widget ref resets the challenge after each verified use, so a
  // spent single-use token is never reused.
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const turnstileRef = useRef<TurnstileWidgetHandle | null>(null);
  // C1: two stages — details first, then the SMS code. The account
  // is created server-side only after the phone is proven; there is
  // no direct client signUp on this screen anymore.
  const [stage, setStage] = useState<'details' | 'code'>('details');
  const [otpPhase, setOtpPhase] = useState<OtpPhase>('idle');
  const [otpError, setOtpError] = useState<string | null>(null);
  const [otpNonce, setOtpNonce] = useState(0);
  const [codeBusy, setCodeBusy] = useState(false);
  // L-12: client-side attempt backoff for code verification — the
  // server kills the code after 5 wrong guesses, but the client
  // must not let a user hammer it without pause either. Each failed
  // verify doubles the wait (2s, 4s, 8s cap) before the next
  // attempt is accepted; success resets the count.
  const otpAttemptsRef = useRef(0);
  const otpCooldownUntilRef = useRef(0);

  // L6: ensureProfile can fail (network/RLS) — surface it instead
  // of swallowing it. The account still works without the row, so
  // this warns and continues; it never blocks entry.
  const warnProfileNotSaved = () =>
    showAppDialog(
      'Profile Not Saved',
      'Your account was created, but your profile could not be saved. Your name may show as unknown on SOS alerts — please contact support.'
    );

  const handleGoogle = async () => {
    // In-flight guard: rapid taps used to stack multiple auth browser
    // sessions on top of each other.
    if (googleBusy) return;
    setGoogleBusy(true);
    try {
      // H15 race guard (utils/dobGate.ts, same pattern as login.tsx):
      // if the DOB field already holds a valid DOB, this tap is a
      // backfill attempt — arm the guard BEFORE the OAuth flow
      // starts, so the root layout's DOB backstop cannot sign the
      // fresh session out while the POST below is in flight.
      // Cleared in the finally below on every exit. L7: persist
      // the typed DOB too — on web the redirect reloads the page.
      const dobCheck = validateDateOfBirth(dateOfBirth);
      if (dobCheck.ok) {
        setDobBackfillInProgress(true);
        persistDobBackfill(dobCheck.iso);
      }
      const { error } = await signInWithGoogle();
      if (error) {
        showAppDialog('Google Sign-Up Unavailable', error);
        return;
      }
      // H15 age gate for Google sign-up: OAuth creates the Supabase
      // account directly, so signup/complete's DOB check never runs.
      // Check the DOB on record BEFORE completing profile creation.
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const user = session?.user;
      if (!user) return; // user cancelled — no session, nothing to gate
      const metaDob = (user.user_metadata as Record<string, unknown> | undefined)?.date_of_birth;
      if (typeof metaDob === 'string' && validateDateOfBirth(metaDob).ok) {
        // DOB already on record — skip the prompt and the POST.
        if (!(await ensureProfile(user))) warnProfileNotSaved();
        return;
      }
      // No DOB on record: the DOB field on this screen is the prompt
      // (same input + validation as the phone form below). Nothing is
      // completed until a valid DOB is posted to /auth/profile/dob.
      const dob = validateDateOfBirth(dateOfBirth);
      if (!dob.ok) {
        // Fail closed: drop the fresh Google session so the root
        // layout's auth listener cannot carry an under-gated account
        // into the tabs, and tell the user to enter a DOB and tap
        // Google again.
        await supabase.auth.signOut();
        showAppDialog(
          'Date of Birth Required',
          'Google sign-up needs your date of birth — you must be at least 13. Please enter it in the date of birth field below, then tap Continue with Google again.'
        );
        return;
      }
      const posted = await submitProfileDob(BACKEND_URL, dob.iso);
      if (!posted.reached || !posted.success) {
        // Fail closed: no DOB on record → no completed signup.
        await supabase.auth.signOut();
        showAppDialog(
          'Sign Up Incomplete',
          posted.reached
            ? posted.error || 'Your date of birth could not be saved. Please try signing up again.'
            : 'Could not reach the SafeLife servers. Please check your internet and try signing up again.'
        );
        return;
      }
      // DOB saved server-side — the persisted backfill intent is
      // spent, so clear it (it must not re-prompt on next launch).
      clearDobBackfillIntent();
      // DOB saved server-side — pull it into the local JWT before
      // the layout's DOB backstop re-checks (see
      // refreshSessionWithDob in utils/dobGate.ts). A failed refresh
      // fails closed: sign out; the DOB is saved, so the next
      // sign-in lands with it on record.
      const refreshed = await refreshSessionWithDob();
      if (!refreshed) {
        await supabase.auth.signOut();
        showAppDialog(
          'Sign Up Incomplete',
          'Your date of birth was saved, but the sign-up could not be refreshed. Please sign in again.'
        );
        return;
      }
      if (!(await ensureProfile(refreshed))) warnProfileNotSaved();
      // On success the root layout's auth listener navigates to the tabs.
    } catch (e: any) {
      showAppDialog('Google Sign-Up Unavailable', friendlyAuthError(e));
    } finally {
      setGoogleBusy(false);
      setDobBackfillInProgress(false);
    }
  };

  // Shared validation for the details form: returns the cleaned
  // values on success, null after showing the dialog on failure.
  // The server re-checks DOB >= 13 inside signup/complete (H15) —
  // this is the client-side copy only.
  const validateDetails = () => {
    const cleanEmail = email.trim().toLowerCase();
    const cleanFirst = firstName.trim();
    const cleanLast = lastName.trim();
    const cleanPhone = phone.trim();

    if (!cleanFirst || !cleanEmail || !password || !cleanPhone || !dateOfBirth.trim()) {
      showAppDialog(
        'Missing Details',
        'Please fill in your name, phone, email, password and date of birth.'
      );
      return null;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      showAppDialog('Invalid Email', 'Please enter a valid email address.');
      return null;
    }
    // L6: Unicode letters + marks, hyphen, apostrophe, spaces — the
    // old /^[a-zA-Z\s]+$/ rejected hyphenated, apostrophised and
    // non-Latin names. Same rule server-side in signup/complete.
    const NAME_RE = /^[\p{L}\p{M}'’\- ]+$/u;
    if (!NAME_RE.test(cleanFirst)) {
      showAppDialog('Invalid Name', 'Name can only contain letters, spaces, hyphens and apostrophes.');
      return null;
    }
    // L6: last name was never validated — any string landed in
    // user_metadata and then in profiles/SOS contexts. Same rule as
    // first name, when one is given (it is optional).
    if (cleanLast && !NAME_RE.test(cleanLast)) {
      showAppDialog('Invalid Name', 'Name can only contain letters, spaces, hyphens and apostrophes.');
      return null;
    }
    if (!nationalDigitsValid(country.dial, cleanPhone)) {
      showAppDialog(
        'Invalid Phone',
        phoneValidationError(country.dial, cleanPhone) ||
          'Please enter a valid phone number for the selected country.'
      );
      return null;
    }
    // H3: minimum 8, not 6 — a 6-character password is the only bar
    // for accounts whose recovery is already broken (H1).
    if (password.length < 8) {
      showAppDialog('Weak Password', 'Password must be at least 8 characters long.');
      return null;
    }
    // H15: age gate runs BEFORE any code is requested — no code is
    // spent on an under-13 signup.
    const dob = validateDateOfBirth(dateOfBirth);
    if (!dob.ok) {
      showAppDialog('Age Requirement', dob.error);
      return null;
    }
    return { cleanEmail, cleanFirst, cleanLast, e164Phone: toE164(country.dial, cleanPhone), dob };
  };

  // C1 step 1: validate the details, then SMS the 6-digit code to
  // the phone. Nothing is created here — the account exists only
  // after the code is verified and completeSignup runs.
  const handleSendCode = async () => {
    const details = validateDetails();
    if (!details || loading || codeBusy) return;
    setCodeBusy(true);
    try {
      const res = await requestSignupCode(BACKEND_URL, details.e164Phone, turnstileToken ?? undefined);
      // M-03: the token just spent is single-use — reset the widget
      // so the next call gets a fresh one.
      turnstileRef.current?.reset();
      if (!res.reached) {
        showAppDialog('No Connection', 'Could not reach the SafeLife servers. Check your internet and try again.');
        return;
      }
      if (res.sent) {
        setStage('code');
        setOtpPhase('idle');
        setOtpError(null);
        return;
      }
      // Honest degradation, same as the guardian flow: SMS is not
      // configured yet (the standing httpSMS blocker) — nothing is
      // created, verification waits for the gateway.
      if (res.reason === 'channel-not-configured') {
        showAppDialog(
          'SMS Not Set Up Yet',
          'SafeLife cannot send the verification code until the SMS gateway is connected. Please try again once it is live.'
        );
        return;
      }
      showAppDialog('Code Not Sent', res.error || 'The code could not be sent. Please try again.');
    } finally {
      setCodeBusy(false);
    }
  };

  // Resend: a fresh code for the same verified details. The old
  // code (if any) is overwritten server-side.
  const handleResendCode = async () => {
    const details = validateDetails();
    if (!details || codeBusy) return;
    setCodeBusy(true);
    try {
      const res = await requestSignupCode(BACKEND_URL, details.e164Phone, turnstileToken ?? undefined);
      // M-03: the token just spent is single-use — reset the widget
      // so the next call gets a fresh one.
      turnstileRef.current?.reset();
      if (!res.reached) {
        showAppDialog('No Connection', 'Could not reach the SafeLife servers. Check your internet and try again.');
        return;
      }
      if (res.sent) {
        setOtpNonce((n) => n + 1);
        return;
      }
      if (res.reason === 'channel-not-configured') {
        showAppDialog(
          'SMS Not Set Up Yet',
          'SafeLife cannot send the verification code until the SMS gateway is connected. Please try again once it is live.'
        );
        return;
      }
      showAppDialog('Code Not Sent', res.error || 'The code could not be sent. Please try again.');
    } finally {
      setCodeBusy(false);
    }
  };

  // C1 step 2: the 6 digits arrive complete from OtpCubes; the
  // verdict is ONLY the server endpoint — no local comparison.
  // On success the proof is spent at completeSignup, then the user
  // signs in with the derived email and lands in the app.
  const handleCodeComplete = async (submitted: string) => {
    if (!/^\d{6}$/.test(submitted)) return;
    // L-12: growing backoff between failed verifies — the next
    // attempt before the cooldown ends is refused with the wait
    // shown, instead of hammering the server.
    const now = Date.now();
    if (now < otpCooldownUntilRef.current) {
      const waitSecs = Math.ceil((otpCooldownUntilRef.current - now) / 1000);
      showAppDialog(
        'Too Many Attempts',
        `Please wait ${waitSecs} second${waitSecs === 1 ? '' : 's'} before trying the code again.`
      );
      setOtpNonce((n) => n + 1);
      return;
    }
    const details = validateDetails();
    if (!details) {
      // Details changed mid-flow (the form is hidden on the code
      // stage, so this should not happen) — send the user back to
      // fix them instead of verifying against stale values.
      setStage('details');
      return;
    }
    setOtpPhase('verifying');
    setOtpError(null);
    setCodeBusy(true);
    try {
      const verified = await verifySignupCode(BACKEND_URL, details.e164Phone, submitted);
      if (!verified.reached) {
        showAppDialog('No Connection', 'Could not reach the SafeLife servers. Check your internet and try again.');
        setOtpPhase('idle');
        setOtpNonce((n) => n + 1);
        return;
      }
      if (!verified.success || !verified.proof) {
        // L-12: failed verify — double the wait for the next try
        // (2s, 4s, 8s cap). The server kills the code after 5 wrong
        // guesses; this keeps the client from burning them at once.
        otpAttemptsRef.current += 1;
        const delayMs = Math.min(2000 * 2 ** (otpAttemptsRef.current - 1), 8000);
        otpCooldownUntilRef.current = Date.now() + delayMs;
        setOtpError(verified.error || 'That code isn’t right. Please try again.');
        setOtpPhase('error');
        return;
      }
      // Success resets the backoff — the next signup starts clean.
      otpAttemptsRef.current = 0;
      otpCooldownUntilRef.current = 0;
      setOtpPhase('success');
      const done = await completeSignup(BACKEND_URL, {
        proof: verified.proof,
        email: details.cleanEmail,
        password,
        name: details.cleanFirst + (details.cleanLast ? ` ${details.cleanLast}` : ''),
        firstName: details.cleanFirst,
        lastName: details.cleanLast,
        phone: details.e164Phone,
        dateOfBirth: details.dob.iso,
      });
      if (!done.reached) {
        showAppDialog('No Connection', 'Could not reach the SafeLife servers. Check your internet and try again.');
        setStage('details');
        return;
      }
      if (!done.success) {
        // The proof may be spent or invalid — a fresh code is needed.
        showAppDialog('Sign Up Failed', done.error || 'Your account could not be created. Please request a new code and try again.');
        setStage('details');
        return;
      }
      await handleSignInAfterComplete(details.e164Phone);
    } finally {
      setCodeBusy(false);
    }
  };

  // After a successful completeSignup the account exists under the
  // derived email — sign in with it (direct mobile+password login,
  // unchanged) and land in the app.
  const handleSignInAfterComplete = async (e164Phone: string) => {
    const authEmail = phoneToAuthEmail(e164Phone);
    setLoading(true);
    try {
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
      const res = await supabase.auth.signInWithPassword({
        email: authEmail,
        password,
        // Supabase CAPTCHA protection is ON: the password request is
        // rejected with captcha_failed unless the solved Turnstile
        // token rides along.
        options: { captchaToken: turnstileToken ?? undefined },
      });
      if (res.error || !res.data.session || !res.data.user) {
        showAppDialog(
          'Sign Up Incomplete',
          'Your account was created but sign-in did not finish. Please try logging in.'
        );
        return;
      }
      if (!(await ensureProfile(res.data.user))) warnProfileNotSaved();
      router.replace('/(tabs)');
    } catch (e: any) {
      showAppDialog('Sign Up Failed', friendlyAuthError(e));
    } finally {
      setLoading(false);
    }
  };

  // OtpCubes calls this after its error animation played out: the
  // cubes spring back, the boxes clear, entry starts over.
  const handleOtpReset = () => {
    setOtpPhase('idle');
    setOtpError(null);
    setOtpNonce((n) => n + 1);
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
            <Text style={styles.headline}>Create your account</Text>
            <Text style={styles.sub}>
              Join the guardian network — one account, one tap to safety.
            </Text>
          </Animated.View>

          <Animated.View entering={FadeInUp.delay(180).duration(500)} style={styles.card}>
            {stage === 'details' ? (
              <>
            <View style={styles.toggleRow}>
              <Pressable
                style={styles.toggleBtn}
                onPress={() => router.push('/login')}
                hitSlop={6}
              >
                <Text style={styles.toggleText}>Sign in</Text>
              </Pressable>
              <Pressable style={[styles.toggleBtn, styles.toggleActive]} hitSlop={6}>
                <Text style={styles.toggleActiveText}>Create account</Text>
              </Pressable>
            </View>

            <SocialButton provider="google" onPress={handleGoogle} variant="light" />

            <OrDivider label="or continue with mobile" />

            <View style={styles.row}>
              <View style={styles.half}>
                <AuthInput
                  icon="account-outline"
                  placeholder="First name"
                  value={firstName}
                  onChangeText={setFirstName}
                />
              </View>
              <View style={styles.half}>
                <AuthInput
                  icon="account-outline"
                  placeholder="Last name"
                  value={lastName}
                  onChangeText={setLastName}
                />
              </View>
            </View>

            <View style={styles.phoneRow}>
              <CountryPicker value={country} onChange={setCountry} />
              <View style={styles.phoneInput}>
                <AuthInput
                  icon="phone-outline"
                  placeholder="Phone number"
                  value={phone}
                  onChangeText={setPhone}
                  keyboardType="phone-pad"
                />
              </View>
            </View>
            <AuthInput
              icon="email-outline"
              placeholder="Email address"
              value={email}
              onChangeText={setEmail}
              keyboardType="email-address"
              autoCapitalize="none"
              autoCorrect={false}
              containerStyle={styles.fieldGap}
            />
            <AuthInput
              icon="lock-outline"
              placeholder="Set a password"
              value={password}
              onChangeText={setPassword}
              secureTextEntry
              secureToggle
              containerStyle={styles.fieldGap}
            />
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
            <Text style={styles.dobHint}>You must be at least 13 years old to create an account.</Text>

            <TurnstileWidget ref={turnstileRef} onToken={setTurnstileToken} />

            <AuthButton
              title="Send Code"
              onPress={handleSendCode}
              loading={codeBusy}
              variant="white"
              style={styles.cta}
            />

            <View style={styles.switchRow}>
              <Text style={styles.switchText}>Have an account? </Text>
              <Pressable onPress={() => router.push('/login')} hitSlop={8}>
                <Text style={styles.switchLink}>Log In</Text>
              </Pressable>
            </View>
              </>
            ) : (
              <>
                <OtpCubes
                  phone={toE164(country.dial, phone.trim())}
                  phase={otpPhase}
                  errorMessage={otpError}
                  busy={codeBusy}
                  resetNonce={otpNonce}
                  onCodeComplete={handleCodeComplete}
                  onResend={handleResendCode}
                  onReset={handleOtpReset}
                />
                <View style={styles.switchRow}>
                  <Pressable
                    onPress={() => {
                      setStage('details');
                      setOtpPhase('idle');
                      setOtpError(null);
                      setOtpNonce((n) => n + 1);
                    }}
                    hitSlop={8}
                  >
                    <Text style={styles.switchLink}>Change phone number</Text>
                  </Pressable>
                </View>
              </>
            )}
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
  row: { flexDirection: 'row', gap: 12 },
  half: { flex: 1 },
  // E3: same as login.tsx — the picker is inside phoneRow and the
  // email field below it is a later sibling, so the row itself must
  // stack above the fields below it.
  phoneRow: { flexDirection: 'row', gap: 10, marginTop: 14, alignItems: 'flex-start', zIndex: 10, elevation: 10 },
  phoneInput: { flex: 1 },
  fieldGap: { marginTop: 14 },
  dobHint: {
    color: AuthTheme.colors.subtext,
    fontFamily: AuthTheme.fonts.body,
    fontSize: 12,
    marginTop: 6,
  },
  cta: { marginTop: 24, marginBottom: 20 },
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
