import React, { useState } from 'react';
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
import { checkLoginPrecheck, submitProfileDob } from '../utils/phoneAuth';
import { validateDateOfBirth } from '../utils/dob';
import { DEFAULT_COUNTRY, nationalDigitsValid, toE164, type CountryOption } from '../utils/phone';
import { PRIVACY_URL, TERMS_URL } from '../constants/legal';
import { phoneToAuthEmail } from '../utils/phoneAuthEmail';
import GlobeWireframe from '../components/GlobeWireframe';
import AuthInput from '../components/auth/Input';
import AuthButton from '../components/auth/Button';
import CountryPicker from '../components/auth/CountryPicker';
import SocialButton, { OrDivider } from '../components/auth/SocialButton';
import { signInWithGoogle } from '../utils/googleAuth';
import { setDobBackfillInProgress, refreshSessionWithDob } from '../utils/dobGate';
import { AuthTheme } from '../constants/auth-theme';

const BACKEND_URL = getBackendUrl();

/**
 * Register — the landing page's globe auth design, in the app:
 * black background, rotating wireframe globe hero, dark card with
 * the Sign in / Create account toggle, white Google button, and
 * the white submit button.
 *
 * Signup is direct — no OTP, no SMS code. The account is created
 * straight in Supabase under the synthetic phone email
 * (utils/phoneAuthEmail), with the real email kept in metadata
 * (contact_email) for contact. Email confirmation is OFF
 * (Supabase mailer_autoconfirm), so signIn returns a session
 * immediately; there is no verify-email step anywhere in this flow.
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
  // before any signup attempt; sent as `dateOfBirth` at
  // signup/complete (the server re-checks it).
  const [dateOfBirth, setDateOfBirth] = useState('');
  const [loading, setLoading] = useState(false);
  const [googleBusy, setGoogleBusy] = useState(false);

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
      // Cleared in the finally below on every exit.
      if (validateDateOfBirth(dateOfBirth).ok) setDobBackfillInProgress(true);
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
        await ensureProfile(user);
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
      await ensureProfile(refreshed);
      // On success the root layout's auth listener navigates to the tabs.
    } catch (e: any) {
      showAppDialog('Google Sign-Up Unavailable', friendlyAuthError(e));
    } finally {
      setGoogleBusy(false);
      setDobBackfillInProgress(false);
    }
  };

  // Direct sign-up: no OTP, no SMS code. The account is created
  // straight in Supabase under the synthetic phone email
  // (utils/phoneAuthEmail) — email confirmation is OFF
  // (mailer_autoconfirm), so signUp returns a session at once.
  // The real email is stored in metadata (contact_email) and in
  // the profiles row for contact; it is never the auth identity.
  const handleRegister = async () => {
    const cleanEmail = email.trim().toLowerCase();
    const cleanFirst = firstName.trim();
    const cleanPhone = phone.trim();

    if (!cleanFirst || !cleanEmail || !password || !cleanPhone || !dateOfBirth.trim()) {
      showAppDialog(
        'Missing Details',
        'Please fill in your name, phone, email, password and date of birth.'
      );
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      showAppDialog('Invalid Email', 'Please enter a valid email address.');
      return;
    }
    if (!/^[a-zA-Z\s]+$/.test(cleanFirst)) {
      showAppDialog('Invalid Name', 'Name can only contain letters and spaces.');
      return;
    }
    if (!nationalDigitsValid(country.dial, cleanPhone)) {
      showAppDialog(
        'Invalid Phone',
        country.dial === '+91'
          ? 'Please enter a valid 10-digit Indian mobile number.'
          : 'Please enter a valid phone number for the selected country.'
      );
      return;
    }
    if (password.length < 6) {
      showAppDialog('Weak Password', 'Password must be at least 6 characters long.');
      return;
    }
    // H15: age gate runs BEFORE any signup attempt — no account is
    // created for an under-13 user.
    const dob = validateDateOfBirth(dateOfBirth);
    if (!dob.ok) {
      showAppDialog('Age Requirement', dob.error);
      return;
    }

    const e164Phone = toE164(country.dial, cleanPhone);
    const authEmail = phoneToAuthEmail(e164Phone);
    setLoading(true);
    try {
      const { data, error } = await supabase.auth.signUp({
        email: authEmail,
        password,
        options: {
          data: {
            first_name: cleanFirst,
            last_name: lastName.trim(),
            phone: e164Phone,
            contact_email: cleanEmail,
            date_of_birth: dob.iso,
          },
        },
      });
      if (error) {
        showAppDialog('Sign Up Failed', friendlyAuthError(error));
        return;
      }
      let user = data.user;
      // Autoconfirm is on, so a session is expected at once. If it
      // is missing, try a direct sign-in once before giving up.
      if (!data.session || !user) {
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
        });
        if (res.error || !res.data.session || !res.data.user) {
          showAppDialog(
            'Sign Up Incomplete',
            'Your account was created but sign-in did not finish. Please try logging in.'
          );
          return;
        }
        user = res.data.user;
      }
      await ensureProfile(user);
      router.replace('/(tabs)');
    } catch (e: any) {
      showAppDialog('Sign Up Failed', friendlyAuthError(e));
    } finally {
      setLoading(false);
    }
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

            <AuthButton
              title="Sign Up"
              onPress={handleRegister}
              loading={loading}
              variant="white"
              style={styles.cta}
            />

            <View style={styles.switchRow}>
              <Text style={styles.switchText}>Have an account? </Text>
              <Pressable onPress={() => router.push('/login')} hitSlop={8}>
                <Text style={styles.switchLink}>Log In</Text>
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
  phoneRow: { flexDirection: 'row', gap: 10, marginTop: 14, alignItems: 'flex-start' },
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
