// Login — mobile number + password, direct, no OTP. Port of
// mobile-app/app/login.tsx (globe hero dropped: no globe asset in
// this project yet — the card, toggle and copy match).
//
// The phone maps to the synthetic Supabase email register uses
// (phoneToAuthEmail), so signInWithPassword runs straight against
// it. A read-only per-email precheck runs first: on 429 do NOT
// attempt sign-in; on network error proceed (fail-open, Supabase
// still enforces its own server-side limits). On invalid
// credentials the failure is recorded (POST /auth/login/failed)
// and a pre-derived-email legacy account is tried via
// POST /auth/login/legacy, which migrates it. The Turnstile token
// rides along as captchaToken — CAPTCHA protection is ON, so a
// solved token is required and a spent token is reset after use.
//
// Age gate (H15): pre-gate accounts never passed a DOB check. A
// missing/invalid DOB on record fails closed — sign out, reveal
// the DOB field, and let the user enter a DOB and sign in again;
// on the retry the DOB is posted to /auth/profile/dob before entry.
//
// On success there is no navigation here: RootGate listens to
// auth state changes and swaps to the tabs when a session appears.
// Session persistence (secure storage) is Supabase's job — a
// saved login signs in first try on next launch via RootGate.
import 'package:flutter/material.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:supabase_flutter/supabase_flutter.dart';
import 'package:url_launcher/url_launcher.dart';

import '../services/auth_service.dart';
import '../services/supabase_service.dart';
import '../theme.dart';
import '../widgets/turnstile_widget.dart';
import 'forgot_password_screen.dart';
import 'register_screen.dart';

const _privacyUrl = 'https://landing-rosy-delta-55.vercel.app/privacy.html';
const _termsUrl = 'https://landing-rosy-delta-55.vercel.app/terms.html';

class LoginScreen extends StatefulWidget {
  const LoginScreen({super.key});

  @override
  State<LoginScreen> createState() => _LoginScreenState();
}

class _LoginScreenState extends State<LoginScreen> {
  final _auth = AuthService();
  final _turnstile = TurnstileController();
  final _phoneController = TextEditingController();
  final _passwordController = TextEditingController();
  final _dobController = TextEditingController();

  CountryOption _country = defaultCountry;
  String? _turnstileToken;
  bool _loading = false;
  bool _googleBusy = false;
  bool _dobNeeded = false;
  bool _obscurePassword = true;
  String? _error;

  @override
  void dispose() {
    _phoneController.dispose();
    _passwordController.dispose();
    _dobController.dispose();
    super.dispose();
  }

  Future<void> _handleLogin() async {
    if (_loading) return;
    final phone = canonicalizePhone(_country.dial, _phoneController.text);
    if (!phone.ok) {
      setState(() => _error = phone.error);
      return;
    }
    final password = _passwordController.text;
    if (password.isEmpty) {
      setState(() => _error = 'Please enter your mobile number and password.');
      return;
    }
    final e164 = phone.e164;
    final authEmail = phoneToAuthEmail(e164);
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      // Per-email login-attempt precheck BEFORE sign-in. 429 means
      // the failed-attempt budget is spent — do not attempt sign-in.
      final precheck = await _auth.checkLoginPrecheck(authEmail);
      if (!precheck.allowed) {
        setState(
          () => _error = precheck.retryAfterSeconds != null
              ? 'Too many login attempts for this account. Try again in ${precheck.retryAfterSeconds} seconds.'
              : 'Too many login attempts for this account. Try again later.',
        );
        return;
      }
      AuthResponse res;
      try {
        res = await SupabaseService.signInWithPassword(
          phone: e164,
          password: password,
          captchaToken: _turnstileToken,
        );
      } on AuthException catch (e) {
        // A spent/expired token fails as captcha_failed — reset
        // the widget so the next attempt gets a fresh challenge.
        if (e.message.toLowerCase().contains('captcha')) {
          _turnstile.reset();
        }
        if (e.message.toLowerCase().contains('invalid login credentials')) {
          // Record the strike so the budget counts failed attempts
          // only, then reset the widget: the token just spent is
          // single-use. Then try a legacy pre-derived-email
          // account — the server verifies the password against the
          // legacy email and migrates it; every failure reads
          // exactly like a wrong password, so nothing about legacy
          // existence leaks.
          await _auth.recordLoginFailed(
            authEmail,
            turnstileToken: _turnstileToken,
          );
          _turnstile.reset();
          final legacy = await _auth.legacyLogin(e164, password);
          if (legacy.success &&
              legacy.accessToken != null &&
              legacy.refreshToken != null) {
            res = await SupabaseService.client.auth.setSession(
              legacy.refreshToken!,
              accessToken: legacy.accessToken,
            );
          } else {
            setState(() => _error = friendlyAuthError(e));
            return;
          }
        } else {
          setState(() => _error = friendlyAuthError(e));
          return;
        }
      }
      final user = res.user;
      final session = res.session;
      if (session == null || user == null) {
        // No error but no session either: never fail silently.
        setState(() => _error = 'Sign-in did not finish. Please try again.');
        return;
      }
      // Age gate: a missing/invalid DOB fails closed. If the DOB
      // field already holds a valid DOB, post it before entry;
      // otherwise sign out, reveal the field, and ask the user to
      // enter a DOB and sign in again.
      final metaDob = user.userMetadata?['date_of_birth'];
      if (metaDob is! String || !validateDateOfBirth(metaDob).ok) {
        final dob = validateDateOfBirth(_dobController.text);
        if (!dob.ok) {
          await SupabaseService.signOut();
          setState(() {
            _dobNeeded = true;
            _error =
                'This account has no date of birth on record — you must be at least 13 to use SafeLife. Please enter your date of birth below, then sign in again.';
          });
          return;
        }
        final posted = await _auth.submitProfileDob(dob.iso);
        if (!posted.reached || !posted.success) {
          await SupabaseService.signOut();
          setState(
            () => _error = posted.reached
                ? posted.error ??
                      'Your date of birth could not be saved. Please try signing in again.'
                : 'Could not reach the SafeLife servers. Please check your internet and try signing in again.',
          );
          return;
        }
        // DOB saved server-side — pull it into the local JWT
        // before entry. A failed refresh fails closed: sign out;
        // the next sign-in lands with the DOB on record.
        final refreshed =
            await SupabaseService.client.auth.refreshSession();
        if (refreshed.user == null) {
          await SupabaseService.signOut();
          setState(
            () => _error =
                'Your date of birth was saved, but the sign-in could not be refreshed. Please sign in again.',
          );
          return;
        }
      }
      // Session is live — RootGate's auth listener swaps to the tabs.
    } catch (e) {
      setState(() => _error = friendlyAuthError(e));
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _openLegal(String url) async {
    final uri = Uri.parse(url);
    if (await canLaunchUrl(uri)) await launchUrl(uri);
  }

  /// Google sign-in — port of login.tsx handleGoogle + googleAuth.ts
  /// signInWithGoogle. The OAuth flow opens the external browser
  /// and returns via safelifeai://auth-callback; the session then
  /// arrives through RootGate's auth listener, which also runs the
  /// DOB gate for Google-created accounts. A typed DOB is persisted
  /// first so the gate can prefill it after the browser round-trip.
  Future<void> _handleGoogle() async {
    if (_googleBusy || _loading) return;
    setState(() {
      _googleBusy = true;
      _error = null;
    });
    try {
      final dob = validateDateOfBirth(_dobController.text);
      if (dob.ok) {
        final prefs = await SharedPreferences.getInstance();
        await prefs.setString('google_dob_backfill', dob.iso);
      }
      final result = await SupabaseService.signInWithGoogle();
      if (!mounted) return;
      if (!result.launched) {
        setState(() => _error = result.error);
      }
      // Launched: nothing more here — the session (or the DOB gate)
      // arrives via RootGate's auth listener.
    } catch (_) {
      if (mounted) {
        setState(
          () => _error = 'Google sign-in could not be started. Please try again.',
        );
      }
    } finally {
      if (mounted) setState(() => _googleBusy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: SafeArea(
        child: SingleChildScrollView(
          padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              const SizedBox(height: 32),
              const Icon(Icons.shield_outlined, size: 72, color: Colors.white),
              const SizedBox(height: 24),
              const Text(
                'Welcome back',
                textAlign: TextAlign.center,
                style: TextStyle(
                  color: Colors.white,
                  fontSize: 28,
                  fontWeight: FontWeight.w700,
                ),
              ),
              const SizedBox(height: 8),
              const Text(
                'Log in to your guardian network.',
                textAlign: TextAlign.center,
                style: TextStyle(color: AppTheme.textSecondary, fontSize: 14),
              ),
              const SizedBox(height: 22),
              Card(
                child: Padding(
                  padding: const EdgeInsets.all(24),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      // Sign in / Create account toggle.
                      Container(
                        decoration: BoxDecoration(
                          color: AppTheme.surfaceRaised,
                          borderRadius: BorderRadius.circular(999),
                        ),
                        padding: const EdgeInsets.all(4),
                        child: Row(
                          children: [
                            Expanded(
                              child: Container(
                                height: 36,
                                alignment: Alignment.center,
                                decoration: BoxDecoration(
                                  color: Colors.white,
                                  borderRadius: BorderRadius.circular(999),
                                ),
                                child: const Text(
                                  'Sign in',
                                  style: TextStyle(
                                    color: Colors.black,
                                    fontWeight: FontWeight.w600,
                                  ),
                                ),
                              ),
                            ),
                            Expanded(
                              child: TextButton(
                                onPressed: () => Navigator.of(context).push(
                                  MaterialPageRoute(
                                    builder: (_) => const RegisterScreen(),
                                  ),
                                ),
                                child: const Text(
                                  'Create account',
                                  style: TextStyle(
                                    color: AppTheme.textSecondary,
                                  ),
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
                      if (_dobNeeded) ...[
                        const SizedBox(height: 14),
                        TextField(
                          controller: _dobController,
                          keyboardType: TextInputType.datetime,
                          decoration: const InputDecoration(
                            hintText: 'Date of birth (YYYY-MM-DD)',
                            prefixIcon: Icon(Icons.calendar_today_outlined),
                          ),
                        ),
                        const SizedBox(height: 6),
                        const Text(
                          'You must be at least 13 years old to use SafeLife.',
                          style: TextStyle(
                            color: AppTheme.textSecondary,
                            fontSize: 12,
                          ),
                        ),
                      ],
                      const SizedBox(height: 14),
                      Row(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Container(
                            decoration: BoxDecoration(
                              color: AppTheme.surfaceRaised,
                              borderRadius: BorderRadius.circular(12),
                            ),
                            padding: const EdgeInsets.symmetric(horizontal: 8),
                            child: DropdownButton<CountryOption>(
                              value: _country,
                              underline: const SizedBox.shrink(),
                              dropdownColor: AppTheme.surfaceRaised,
                              items: countryOptions
                                  .map(
                                    (c) => DropdownMenuItem(
                                      value: c,
                                      child: Text(
                                        '${c.code} ${c.dial}',
                                        style: const TextStyle(fontSize: 14),
                                      ),
                                    ),
                                  )
                                  .toList(),
                              onChanged: (c) {
                                if (c != null) setState(() => _country = c);
                              },
                            ),
                          ),
                          const SizedBox(width: 10),
                          Expanded(
                            child: TextField(
                              controller: _phoneController,
                              keyboardType: TextInputType.phone,
                              decoration: const InputDecoration(
                                hintText: 'Mobile number',
                                prefixIcon: Icon(Icons.phone_outlined),
                              ),
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 14),
                      TextField(
                        controller: _passwordController,
                        obscureText: _obscurePassword,
                        decoration: InputDecoration(
                          hintText: 'Password',
                          prefixIcon: const Icon(Icons.lock_outlined),
                          suffixIcon: IconButton(
                            icon: Icon(
                              _obscurePassword
                                  ? Icons.visibility_outlined
                                  : Icons.visibility_off_outlined,
                            ),
                            onPressed: () => setState(
                              () => _obscurePassword = !_obscurePassword,
                            ),
                          ),
                        ),
                      ),
                      Align(
                        alignment: Alignment.centerRight,
                        child: TextButton(
                          onPressed: () => Navigator.of(context).push(
                            MaterialPageRoute(
                              builder: (_) => const ForgotPasswordScreen(),
                            ),
                          ),
                          child: const Text(
                            'Forgot Password?',
                            style: TextStyle(color: Colors.white, fontSize: 13),
                          ),
                        ),
                      ),
                      TurnstileWidget(
                        controller: _turnstile,
                        onToken: (token) =>
                            setState(() => _turnstileToken = token),
                      ),
                      const SizedBox(height: 8),
                      if (_error != null)
                        Padding(
                          padding: const EdgeInsets.only(bottom: 12),
                          child: Text(
                            _error!,
                            textAlign: TextAlign.center,
                            style: const TextStyle(
                              color: AppTheme.sosRed,
                              fontSize: 13,
                            ),
                          ),
                        ),
                      FilledButton(
                        onPressed: _loading ? null : _handleLogin,
                        style: FilledButton.styleFrom(
                          backgroundColor: Colors.white,
                          foregroundColor: Colors.black,
                          padding: const EdgeInsets.symmetric(vertical: 14),
                        ),
                        child: _loading
                            ? const SizedBox(
                                height: 20,
                                width: 20,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                  color: Colors.black,
                                ),
                              )
                            : const Text(
                                'Sign In',
                                style: TextStyle(
                                  fontSize: 16,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                      ),
                      const SizedBox(height: 20),
                      Row(
                        children: [
                          const Expanded(child: Divider(color: AppTheme.textSecondary)),
                          const Padding(
                            padding: EdgeInsets.symmetric(horizontal: 12),
                            child: Text(
                              'or',
                              style: TextStyle(
                                color: AppTheme.textSecondary,
                                fontSize: 13,
                              ),
                            ),
                          ),
                          const Expanded(child: Divider(color: AppTheme.textSecondary)),
                        ],
                      ),
                      const SizedBox(height: 16),
                      // White Google button, as in Expo (login.tsx:264).
                      OutlinedButton.icon(
                        onPressed: _googleBusy || _loading ? null : _handleGoogle,
                        style: OutlinedButton.styleFrom(
                          backgroundColor: Colors.white,
                          foregroundColor: Colors.black,
                          side: const BorderSide(color: Colors.white),
                          padding: const EdgeInsets.symmetric(vertical: 13),
                        ),
                        icon: _googleBusy
                            ? const SizedBox(
                                height: 18,
                                width: 18,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                  color: Colors.black,
                                ),
                              )
                            : const Text(
                                'G',
                                style: TextStyle(
                                  fontSize: 18,
                                  fontWeight: FontWeight.w700,
                                ),
                              ),
                        label: const Text(
                          'Continue with Google',
                          style: TextStyle(
                            fontSize: 15,
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      ),
                      const SizedBox(height: 20),
                      Row(
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: [
                          const Text(
                            "Don't have an account? ",
                            style: TextStyle(
                              color: AppTheme.textSecondary,
                              fontSize: 14,
                            ),
                          ),
                          TextButton(
                            onPressed: () => Navigator.of(context).push(
                              MaterialPageRoute(
                                builder: (_) => const RegisterScreen(),
                              ),
                            ),
                            style: TextButton.styleFrom(
                              padding: EdgeInsets.zero,
                              minimumSize: Size.zero,
                              tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                            ),
                            child: const Text(
                              'Sign Up',
                              style: TextStyle(
                                color: Colors.white,
                                fontSize: 14,
                                fontWeight: FontWeight.w600,
                                decoration: TextDecoration.underline,
                              ),
                            ),
                          ),
                        ],
                      ),
                    ],
                  ),
                ),
              ),
              const SizedBox(height: 28),
              Row(
                mainAxisAlignment: MainAxisAlignment.center,
                children: [
                  TextButton(
                    onPressed: () => _openLegal(_termsUrl),
                    child: const Text(
                      'Terms of Service',
                      style: TextStyle(
                        color: Color(0xFF71717A),
                        fontSize: 12,
                        decoration: TextDecoration.underline,
                      ),
                    ),
                  ),
                  const Text(
                    ' | ',
                    style: TextStyle(color: Color(0xFF71717A), fontSize: 12),
                  ),
                  TextButton(
                    onPressed: () => _openLegal(_privacyUrl),
                    child: const Text(
                      'Privacy Policy',
                      style: TextStyle(
                        color: Color(0xFF71717A),
                        fontSize: 12,
                        decoration: TextDecoration.underline,
                      ),
                    ),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}
