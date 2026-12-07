// Forgot password — request a reset link for the account behind
// a mobile number. Port of mobile-app/utils/phoneAuth.ts
// requestForgotPassword + app/login.tsx's forgot flow.
//
// Auth identity is `<digits>@phone.safelife.app`, so the contact
// email is never an auth user — Supabase resetPasswordForEmail on
// the typed email would send nothing while claiming success. The
// backend mints the recovery link for the derived user and Brevo-
// mails the stored contact email (POST /auth/forgot-password
// {phone, turnstileToken?}, AuthService.requestForgotPassword).
// Turnstile runs before any phone lookup, as in Expo.
//
// Honest failure, as the report demands: the screen claims a link
// was sent ONLY when the backend says success. Unreachable server
// or a refused send is reported as such, never as a sent link.
// One generic message on success regardless of whether the number
// has an account — existence must never leak.
import 'package:flutter/material.dart';

import '../services/auth_service.dart';
import '../theme.dart';
import '../widgets/turnstile_widget.dart';
import 'login_screen.dart';

class ForgotPasswordScreen extends StatefulWidget {
  const ForgotPasswordScreen({super.key});

  @override
  State<ForgotPasswordScreen> createState() => _ForgotPasswordScreenState();
}

class _ForgotPasswordScreenState extends State<ForgotPasswordScreen> {
  final _auth = AuthService();
  final _turnstile = TurnstileController();
  final _phoneController = TextEditingController();

  CountryOption _country = defaultCountry;
  String? _turnstileToken;
  bool _busy = false;
  String? _message;
  bool _sent = false;

  @override
  void dispose() {
    _phoneController.dispose();
    super.dispose();
  }

  Future<void> _handleSend() async {
    if (_busy) return;
    final phone = canonicalizePhone(_country.dial, _phoneController.text);
    if (!phone.ok) {
      setState(() => _message = phone.error);
      return;
    }
    setState(() {
      _busy = true;
      _message = null;
      _sent = false;
    });
    try {
      final result = await _auth.requestForgotPassword(
        phone.e164,
        turnstileToken: _turnstileToken,
      );
      // A spent Turnstile token must never be reused.
      _turnstile.reset();
      if (!mounted) return;
      if (!result.reached) {
        setState(() {
          _sent = false;
          _message =
              'Password reset is not available right now — the SafeLife servers could not be reached. Please try again later.';
        });
        return;
      }
      if (!result.success) {
        setState(() {
          _sent = false;
          _message = result.error ??
              'The reset link could not be sent. Please try again later.';
        });
        return;
      }
      setState(() {
        _sent = true;
        _message =
            'If an account exists for this number, a reset link was sent to the email on file. Open it to set a new password.';
      });
    } catch (_) {
      if (mounted) {
        setState(() {
          _sent = false;
          _message =
              'Password reset is not available right now — please try again later.';
        });
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Reset Password')),
      body: SafeArea(
        child: SingleChildScrollView(
          padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 16),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              const SizedBox(height: 24),
              const Icon(Icons.lock_reset_outlined, size: 72, color: Colors.white),
              const SizedBox(height: 24),
              const Text(
                'Forgot your password?',
                textAlign: TextAlign.center,
                style: TextStyle(
                  color: Colors.white,
                  fontSize: 24,
                  fontWeight: FontWeight.w700,
                ),
              ),
              const SizedBox(height: 8),
              const Text(
                'Enter the mobile number on your account and we will send a reset link to the email on file.',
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
                      TurnstileWidget(
                        controller: _turnstile,
                        onToken: (token) =>
                            setState(() => _turnstileToken = token),
                      ),
                      const SizedBox(height: 8),
                      if (_message != null)
                        Padding(
                          padding: const EdgeInsets.only(bottom: 12),
                          child: Text(
                            _message!,
                            textAlign: TextAlign.center,
                            style: TextStyle(
                              color: _sent
                                  ? AppTheme.primary
                                  : AppTheme.sosRed,
                              fontSize: 13,
                            ),
                          ),
                        ),
                      FilledButton(
                        onPressed: _busy ? null : _handleSend,
                        style: FilledButton.styleFrom(
                          backgroundColor: Colors.white,
                          foregroundColor: Colors.black,
                          padding: const EdgeInsets.symmetric(vertical: 14),
                        ),
                        child: _busy
                            ? const SizedBox(
                                height: 20,
                                width: 20,
                                child: CircularProgressIndicator(
                                  strokeWidth: 2,
                                  color: Colors.black,
                                ),
                              )
                            : const Text(
                                'Send Reset Link',
                                style: TextStyle(
                                  fontSize: 16,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                      ),
                      const SizedBox(height: 16),
                      Row(
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: [
                          const Text(
                            'Remembered it? ',
                            style: TextStyle(
                              color: AppTheme.textSecondary,
                              fontSize: 14,
                            ),
                          ),
                          TextButton(
                            onPressed: () => Navigator.of(context).pushReplacement(
                              MaterialPageRoute(
                                builder: (_) => const LoginScreen(),
                              ),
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
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
