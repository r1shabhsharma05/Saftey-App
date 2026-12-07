// Register — two-stage, proof-gated signup. Port of
// mobile-app/app/register.tsx.
//
// Stage 1: details (name, phone, contact email, password min 8,
// DOB with the 13+ age gate, checked client-side BEFORE any code
// is requested — no code is spent on an under-13 signup).
// Stage 2: the 6-digit SMS code. The verdict is ONLY the server
// endpoint — no local comparison. On success the proof is spent
// at POST /auth/signup/complete, which creates the account
// server-side under the derived email; then the user signs in
// with mobile+password and lands straight inside.
//
// Why completeSignup, not a direct client signUp: the live
// pre-user-creation hook rejects EVERY direct signup with a
// derived <digits>@phone.safelife.app email — the Admin-API
// create in signup/complete bypasses hooks entirely, so it is the
// only legitimate phone-signup path. A direct signUp here would
// 400 on the live project. There is no direct client signUp on
// this screen by design (C1).
//
// Google sign-up is not in this build (no google_sign_in
// dependency yet) — phone signup only.
import 'dart:math';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:url_launcher/url_launcher.dart';

import '../services/auth_service.dart';
import '../services/supabase_service.dart';
import '../theme.dart';
import '../widgets/turnstile_widget.dart';
import 'login_screen.dart';

const _privacyUrl = 'https://landing-rosy-delta-55.vercel.app/privacy.html';
const _termsUrl = 'https://landing-rosy-delta-55.vercel.app/terms.html';

// Unicode letters + marks, hyphen, apostrophe, spaces — the same
// rule server-side in signup/complete. The old ASCII-only rule
// rejected hyphenated, apostrophised and non-Latin names.
final _nameRe = RegExp(r"^[\p{L}\p{M}'’\- ]+$", unicode: true);

class RegisterScreen extends StatefulWidget {
  const RegisterScreen({super.key});

  @override
  State<RegisterScreen> createState() => _RegisterScreenState();
}

class _RegisterScreenState extends State<RegisterScreen> {
  final _auth = AuthService();
  final _turnstile = TurnstileController();
  final _firstNameController = TextEditingController();
  final _lastNameController = TextEditingController();
  final _phoneController = TextEditingController();
  final _emailController = TextEditingController();
  final _passwordController = TextEditingController();
  final _dobController = TextEditingController();
  final _codeController = TextEditingController();

  CountryOption _country = defaultCountry;
  String? _turnstileToken;
  bool _codeBusy = false;
  bool _loading = false;
  bool _obscurePassword = true;
  bool _inCodeStage = false;
  String? _error;
  String? _codeError;
  String? _codeSentTo;

  // Client-side attempt backoff for code verification — the server
  // kills the code after 5 wrong guesses, but the client must not
  // let a user hammer it without pause either. Each failed verify
  // doubles the wait (2s, 4s, 8s cap) before the next attempt.
  int _otpAttempts = 0;
  DateTime? _otpCooldownUntil;

  @override
  void dispose() {
    _firstNameController.dispose();
    _lastNameController.dispose();
    _phoneController.dispose();
    _emailController.dispose();
    _passwordController.dispose();
    _dobController.dispose();
    _codeController.dispose();
    super.dispose();
  }

  /// Shared validation for the details form: returns the cleaned
  /// values on success, null after showing the error on failure.
  /// The server re-checks DOB >= 13 inside signup/complete — this
  /// is the client-side copy only.
  ({
    String email,
    String firstName,
    String lastName,
    String e164,
    String dobIso,
  })?
  _validateDetails() {
    final email = _emailController.text.trim().toLowerCase();
    final firstName = _firstNameController.text.trim();
    final lastName = _lastNameController.text.trim();
    final phoneText = _phoneController.text.trim();
    final dobText = _dobController.text.trim();

    String? error;
    if (firstName.isEmpty ||
        email.isEmpty ||
        _passwordController.text.isEmpty ||
        phoneText.isEmpty ||
        dobText.isEmpty) {
      error =
          'Please fill in your name, phone, email, password and date of birth.';
    } else if (!RegExp(r'^[^\s@]+@[^\s@]+\.[^\s@]+$').hasMatch(email)) {
      error = 'Please enter a valid email address.';
    } else if (!_nameRe.hasMatch(firstName)) {
      error =
          'Name can only contain letters, spaces, hyphens and apostrophes.';
    } else if (lastName.isNotEmpty && !_nameRe.hasMatch(lastName)) {
      error =
          'Name can only contain letters, spaces, hyphens and apostrophes.';
    }
    final phone = error == null
        ? canonicalizePhone(_country.dial, phoneText)
        : null;
    if (error == null && phone != null && !phone.ok) error = phone.error;
    if (error == null && _passwordController.text.length < 8) {
      error = 'Password must be at least 8 characters long.';
    }
    final dob = error == null ? validateDateOfBirth(dobText) : null;
    if (error == null && dob != null && !dob.ok) error = dob.error;
    if (error != null) {
      setState(() => _error = error);
      return null;
    }
    return (
      email: email,
      firstName: firstName,
      lastName: lastName,
      e164: phone!.e164,
      dobIso: dob!.iso,
    );
  }

  // Step 1: validate the details, then SMS the 6-digit code to the
  // phone. Nothing is created here — the account exists only after
  // the code is verified and completeSignup runs.
  Future<void> _handleSendCode({bool resend = false}) async {
    final details = _validateDetails();
    if (details == null || _codeBusy) return;
    setState(() {
      _codeBusy = true;
      _error = null;
    });
    try {
      final res = await _auth.requestSignupCode(
        details.e164,
        turnstileToken: _turnstileToken,
      );
      // The token just spent is single-use — reset the widget so
      // the next call gets a fresh one.
      _turnstile.reset();
      if (!res.reached) {
        setState(
          () => _error =
              'Could not reach the SafeLife servers. Check your internet and try again.',
        );
        return;
      }
      if (res.sent) {
        setState(() {
          _inCodeStage = true;
          _codeSentTo = details.e164;
          _codeError = null;
          if (resend) _codeController.clear();
        });
        return;
      }
      // Honest degradation: SMS is not configured yet — nothing is
      // created, verification waits for the gateway.
      if (res.reason == 'channel-not-configured') {
        setState(
          () => _error =
              'SafeLife cannot send the verification code until the SMS gateway is connected. Please try again once it is live.',
        );
        return;
      }
      setState(
        () => _error = res.error ?? 'The code could not be sent. Please try again.',
      );
    } finally {
      if (mounted) setState(() => _codeBusy = false);
    }
  }

  // Step 2: the 6 digits are complete; the verdict is ONLY the
  // server endpoint. On success the proof is spent at
  // completeSignup, then the user signs in with the derived email
  // and lands in the app.
  Future<void> _handleCodeComplete(String submitted) async {
    if (!RegExp(r'^\d{6}$').hasMatch(submitted)) return;
    final now = DateTime.now();
    if (_otpCooldownUntil != null && now.isBefore(_otpCooldownUntil!)) {
      final waitSecs = _otpCooldownUntil!.difference(now).inSeconds + 1;
      setState(
        () => _codeError =
            'Please wait $waitSecs second${waitSecs == 1 ? '' : 's'} before trying the code again.',
      );
      _codeController.clear();
      return;
    }
    final details = _validateDetails();
    if (details == null) {
      // Details changed mid-flow — send the user back to fix them
      // instead of verifying against stale values.
      setState(() => _inCodeStage = false);
      return;
    }
    setState(() {
      _codeBusy = true;
      _codeError = null;
    });
    try {
      final verified = await _auth.verifySignupCode(
        details.e164,
        submitted,
      );
      if (!verified.reached) {
        setState(
          () => _codeError =
              'Could not reach the SafeLife servers. Check your internet and try again.',
        );
        _codeController.clear();
        return;
      }
      if (!verified.success || verified.proof == null) {
        _otpAttempts += 1;
        final delayMs = min(2000 * pow(2, _otpAttempts - 1).toInt(), 8000);
        _otpCooldownUntil = DateTime.now().add(
          Duration(milliseconds: delayMs),
        );
        setState(
          () => _codeError =
              verified.error ?? 'That code isn’t right. Please try again.',
        );
        _codeController.clear();
        return;
      }
      // Success resets the backoff — the next signup starts clean.
      _otpAttempts = 0;
      _otpCooldownUntil = null;
      final done = await _auth.completeSignup(
        proof: verified.proof!,
        email: details.email,
        password: _passwordController.text,
        name: details.firstName +
            (details.lastName.isNotEmpty ? ' ${details.lastName}' : ''),
        firstName: details.firstName,
        lastName: details.lastName,
        phone: details.e164,
        dateOfBirth: details.dobIso,
      );
      if (!done.reached) {
        setState(() {
          _inCodeStage = false;
          _error =
              'Could not reach the SafeLife servers. Check your internet and try again.';
        });
        return;
      }
      if (!done.success) {
        // The proof may be spent or invalid — a fresh code is needed.
        setState(() {
          _inCodeStage = false;
          _error =
              done.error ??
              'Your account could not be created. Please request a new code and try again.';
        });
        return;
      }
      await _signInAfterComplete(details.e164);
    } finally {
      if (mounted) setState(() => _codeBusy = false);
    }
  }

  // After a successful completeSignup the account exists under the
  // derived email — sign in with it (direct mobile+password login,
  // unchanged) and land in the app.
  Future<void> _signInAfterComplete(String e164) async {
    setState(() => _loading = true);
    try {
      final precheck = await _auth.checkLoginPrecheck(phoneToAuthEmail(e164));
      if (!precheck.allowed) {
        setState(() {
          _inCodeStage = false;
          _error = precheck.retryAfterSeconds != null
              ? 'Too many login attempts for this account. Try again in ${precheck.retryAfterSeconds} seconds.'
              : 'Too many login attempts for this account. Try again later.';
        });
        return;
      }
      final res = await SupabaseService.signInWithPassword(
        phone: e164,
        password: _passwordController.text,
        captchaToken: _turnstileToken,
      );
      if (res.session == null || res.user == null) {
        setState(() {
          _inCodeStage = false;
          _error =
              'Your account was created but sign-in did not finish. Please try logging in.';
        });
        return;
      }
      // Session is live — RootGate's auth listener swaps to the tabs.
      // A missing profiles row is created by the profile screen on
      // first visit; signup/complete already upserted the row
      // server-side, so this is a backstop only.
    } catch (e) {
      setState(() {
        _inCodeStage = false;
        _error = friendlyAuthError(e);
      });
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _openLegal(String url) async {
    final uri = Uri.parse(url);
    if (await canLaunchUrl(uri)) await launchUrl(uri);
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
                'Create your account',
                textAlign: TextAlign.center,
                style: TextStyle(
                  color: Colors.white,
                  fontSize: 28,
                  fontWeight: FontWeight.w700,
                ),
              ),
              const SizedBox(height: 8),
              const Text(
                'Join the guardian network — one account, one tap to safety.',
                textAlign: TextAlign.center,
                style: TextStyle(color: AppTheme.textSecondary, fontSize: 14),
              ),
              const SizedBox(height: 22),
              Card(
                child: Padding(
                  padding: const EdgeInsets.all(24),
                  child: _inCodeStage
                      ? _buildCodeStage()
                      : _buildDetailsStage(),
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

  Widget _buildDetailsStage() {
    return Column(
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
                child: TextButton(
                  onPressed: () => Navigator.of(context).pushReplacement(
                    MaterialPageRoute(builder: (_) => const LoginScreen()),
                  ),
                  child: const Text(
                    'Sign in',
                    style: TextStyle(color: AppTheme.textSecondary),
                  ),
                ),
              ),
              Expanded(
                child: Container(
                  height: 36,
                  alignment: Alignment.center,
                  decoration: BoxDecoration(
                    color: Colors.white,
                    borderRadius: BorderRadius.circular(999),
                  ),
                  child: const Text(
                    'Create account',
                    style: TextStyle(
                      color: Colors.black,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: 14),
        Row(
          children: [
            Expanded(
              child: TextField(
                controller: _firstNameController,
                textCapitalization: TextCapitalization.words,
                decoration: const InputDecoration(
                  hintText: 'First name',
                  prefixIcon: Icon(Icons.person_outlined),
                ),
              ),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: TextField(
                controller: _lastNameController,
                textCapitalization: TextCapitalization.words,
                decoration: const InputDecoration(
                  hintText: 'Last name',
                  prefixIcon: Icon(Icons.person_outlined),
                ),
              ),
            ),
          ],
        ),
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
                  hintText: 'Phone number',
                  prefixIcon: Icon(Icons.phone_outlined),
                ),
              ),
            ),
          ],
        ),
        const SizedBox(height: 14),
        TextField(
          controller: _emailController,
          keyboardType: TextInputType.emailAddress,
          decoration: const InputDecoration(
            hintText: 'Email address',
            prefixIcon: Icon(Icons.email_outlined),
          ),
        ),
        const SizedBox(height: 14),
        TextField(
          controller: _passwordController,
          obscureText: _obscurePassword,
          decoration: InputDecoration(
            hintText: 'Set a password',
            prefixIcon: const Icon(Icons.lock_outlined),
            suffixIcon: IconButton(
              icon: Icon(
                _obscurePassword
                    ? Icons.visibility_outlined
                    : Icons.visibility_off_outlined,
              ),
              onPressed: () =>
                  setState(() => _obscurePassword = !_obscurePassword),
            ),
          ),
        ),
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
          'You must be at least 13 years old to create an account.',
          style: TextStyle(color: AppTheme.textSecondary, fontSize: 12),
        ),
        TurnstileWidget(
          controller: _turnstile,
          onToken: (token) => setState(() => _turnstileToken = token),
        ),
        const SizedBox(height: 8),
        if (_error != null)
          Padding(
            padding: const EdgeInsets.only(bottom: 12),
            child: Text(
              _error!,
              textAlign: TextAlign.center,
              style: const TextStyle(color: AppTheme.sosRed, fontSize: 13),
            ),
          ),
        FilledButton(
          onPressed: _codeBusy
              ? null
              : () => _handleSendCode(),
          style: FilledButton.styleFrom(
            backgroundColor: Colors.white,
            foregroundColor: Colors.black,
            padding: const EdgeInsets.symmetric(vertical: 14),
          ),
          child: _codeBusy
              ? const SizedBox(
                  height: 20,
                  width: 20,
                  child: CircularProgressIndicator(
                    strokeWidth: 2,
                    color: Colors.black,
                  ),
                )
              : const Text(
                  'Send Code',
                  style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
                ),
        ),
        const SizedBox(height: 20),
        Row(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            const Text(
              'Have an account? ',
              style: TextStyle(color: AppTheme.textSecondary, fontSize: 14),
            ),
            TextButton(
              onPressed: () => Navigator.of(context).pushReplacement(
                MaterialPageRoute(builder: (_) => const LoginScreen()),
              ),
              style: TextButton.styleFrom(
                padding: EdgeInsets.zero,
                minimumSize: Size.zero,
                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
              ),
              child: const Text(
                'Log In',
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
    );
  }

  Widget _buildCodeStage() {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        const Icon(Icons.sms_outlined, size: 48, color: Colors.white),
        const SizedBox(height: 16),
        const Text(
          'Enter verification code',
          textAlign: TextAlign.center,
          style: TextStyle(
            color: Colors.white,
            fontSize: 20,
            fontWeight: FontWeight.w700,
          ),
        ),
        const SizedBox(height: 8),
        Text(
          'We sent a 6-digit code to ${_codeSentTo ?? 'your phone'}. It expires in 10 minutes.',
          textAlign: TextAlign.center,
          style: const TextStyle(color: AppTheme.textSecondary, fontSize: 14),
        ),
        const SizedBox(height: 20),
        TextField(
          controller: _codeController,
          keyboardType: TextInputType.number,
          textAlign: TextAlign.center,
          maxLength: 6,
          inputFormatters: [FilteringTextInputFormatter.digitsOnly],
          style: const TextStyle(fontSize: 24, letterSpacing: 12),
          decoration: const InputDecoration(
            hintText: '••••••',
            counterText: '',
          ),
          onChanged: (value) {
            if (value.length == 6) _handleCodeComplete(value);
          },
        ),
        if (_codeError != null)
          Padding(
            padding: const EdgeInsets.only(top: 12),
            child: Text(
              _codeError!,
              textAlign: TextAlign.center,
              style: const TextStyle(color: AppTheme.sosRed, fontSize: 13),
            ),
          ),
        const SizedBox(height: 20),
        if (_codeBusy || _loading)
          const Center(child: CircularProgressIndicator()),
        TextButton(
          onPressed: _codeBusy ? null : () => _handleSendCode(resend: true),
          child: const Text(
            'Resend code',
            style: TextStyle(color: Colors.white),
          ),
        ),
        TextButton(
          onPressed: () {
            setState(() {
              _inCodeStage = false;
              _codeError = null;
              _codeController.clear();
            });
          },
          child: const Text(
            'Change phone number',
            style: TextStyle(
              color: Colors.white,
              decoration: TextDecoration.underline,
            ),
          ),
        ),
      ],
    );
  }
}
