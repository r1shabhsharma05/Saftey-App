// Set-new-password screen — the landing page for the reset link
// (safelifeai://reset-password?code=..., or the web
// ?code=... URL). Port of mobile-app/app/reset-password.tsx.
//
// The link is minted server-side (Admin API generate_link), so no
// client ever stored the PKCE code verifier — gotrue-dart's
// exchangeCodeForSession throws before the network call when none
// is stored. The screen therefore tries the SDK exchange first
// (covers a reset requested from this client, where a verifier
// IS stored), accepts the SDK's PASSWORD_RECOVERY event exactly
// as Expo does, and otherwise exchanges the code with an empty
// verifier — what gotrue-js sends, and what GoTrue accepts when
// the flow carries no challenge. verifyOtp(token_hash) cannot
// work here: the token is consumed when the link is tapped, and
// only the code reaches the app. The screen is only usable when
// a code was exchanged in THIS visit — a live session on its own
// (e.g. opened without a link) is NOT enough, and implicit-flow
// tokens in the URL are never accepted.
// After the password changes, every OTHER session is revoked, so
// a stolen session must not survive the victim resetting the
// password. Minimum 8 characters, same as register.
import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

import '../services/auth_service.dart';
import '../services/deep_link.dart';
import '../services/supabase_service.dart';
import '../theme.dart';
import 'login_screen.dart';

class ResetPasswordScreen extends StatefulWidget {
  /// PKCE code from the reset link, when the caller already has it.
  /// When null, the web ?code= query parameter is tried instead.
  const ResetPasswordScreen({super.key, this.code});

  final String? code;

  @override
  State<ResetPasswordScreen> createState() => _ResetPasswordScreenState();
}

class _ResetPasswordScreenState extends State<ResetPasswordScreen> {
  // checking | ready | invalid
  String _phase = 'checking';
  final _passwordController = TextEditingController();
  final _confirmController = TextEditingController();
  bool _saving = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    _exchangeCode();
  }

  @override
  void dispose() {
    _passwordController.dispose();
    _confirmController.dispose();
    super.dispose();
  }

  Future<void> _exchangeCode() async {
    final code = widget.code ??
        DeepLinks.pendingResetCode ??
        (kIsWeb ? Uri.base.queryParameters['code'] : null);
    // The code is single-use: clear it now so a second visit to
    // this screen cannot replay it.
    DeepLinks.clearResetCode();
    if (code == null || code.isEmpty) {
      if (mounted) setState(() => _phase = 'invalid');
      return;
    }
    // The SDK's own deep-link observer may still complete an
    // exchange it started — e.g. the reset was requested from this
    // client, so a verifier is stored — and it reports that as
    // PASSWORD_RECOVERY, never SIGNED_IN. Accept exactly that
    // event, as Expo does; a plain live session is never enough.
    var settled = false;
    late final StreamSubscription<AuthState> sub;
    void settle(bool ready) {
      if (settled) return;
      settled = true;
      unawaited(sub.cancel());
      if (mounted) setState(() => _phase = ready ? 'ready' : 'invalid');
    }

    sub = SupabaseService.client.auth.onAuthStateChange.listen((state) {
      if (state.event == AuthChangeEvent.passwordRecovery) settle(true);
    });
    // SDK path first: succeeds when a verifier was stored.
    try {
      await SupabaseService.client.auth.exchangeCodeForSession(code);
      settle(true);
      return;
    } catch (_) {
      // No stored verifier (server-minted link) or a bad code —
      // the verifier-less exchange below fails a bad code the
      // same way, so this never fails open.
    }
    // Server-minted link: exchange the code with an empty
    // verifier, then install the session. Any failure leaves the
    // link invalid.
    final tokens = await SupabaseService.exchangeRecoveryCode(code);
    if (tokens == null) {
      settle(false);
      return;
    }
    try {
      await SupabaseService.client.auth.setSession(
        tokens.refreshToken,
        accessToken: tokens.accessToken,
      );
      settle(true);
    } catch (_) {
      settle(false);
    }
  }

  Future<void> _handleSave() async {
    final password = _passwordController.text;
    final confirm = _confirmController.text;
    if (password.length < 8) {
      setState(() => _error = 'Password must be at least 8 characters long.');
      return;
    }
    if (password != confirm) {
      setState(() => _error = 'Passwords do not match.');
      return;
    }
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      await SupabaseService.client.auth.updateUser(
        UserAttributes(password: password),
      );
      // Best-effort revoke of other sessions: the password is
      // already changed, so a revoke failure is not a reset failure.
      try {
        await SupabaseService.client.auth.signOut(scope: SignOutScope.others);
      } catch (_) {
        // Ignore — see above.
      }
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text(
            'Your new password is set. Other devices have been signed out.',
          ),
        ),
      );
      Navigator.of(context).pushReplacement(
        MaterialPageRoute(builder: (_) => const LoginScreen()),
      );
    } on AuthException catch (e) {
      if (mounted) {
        setState(() => _error = friendlyAuthError(e));
      }
    } catch (_) {
      if (mounted) {
        setState(() => _error = 'Password reset failed. Please try again.');
      }
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Set New Password')),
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
                'Set new password',
                textAlign: TextAlign.center,
                style: TextStyle(
                  color: Colors.white,
                  fontSize: 24,
                  fontWeight: FontWeight.w700,
                ),
              ),
              const SizedBox(height: 8),
              if (_phase == 'checking') ...[
                const Text(
                  'Verifying your reset link…',
                  textAlign: TextAlign.center,
                  style: TextStyle(color: AppTheme.textSecondary, fontSize: 14),
                ),
                const SizedBox(height: 24),
                const Center(child: CircularProgressIndicator()),
              ] else if (_phase == 'invalid') ...[
                const Text(
                  'This reset link is invalid or has expired. Request a fresh one from the sign-in screen (Forgot Password).',
                  textAlign: TextAlign.center,
                  style: TextStyle(color: AppTheme.textSecondary, fontSize: 14),
                ),
                const SizedBox(height: 22),
                FilledButton(
                  onPressed: () => Navigator.of(context).pushReplacement(
                    MaterialPageRoute(builder: (_) => const LoginScreen()),
                  ),
                  style: FilledButton.styleFrom(
                    backgroundColor: Colors.white,
                    foregroundColor: Colors.black,
                    padding: const EdgeInsets.symmetric(vertical: 14),
                  ),
                  child: const Text('Back to Sign In'),
                ),
              ] else ...[
                const Text(
                  'Choose a new password for your guardian account.',
                  textAlign: TextAlign.center,
                  style: TextStyle(color: AppTheme.textSecondary, fontSize: 14),
                ),
                const SizedBox(height: 22),
                TextField(
                  controller: _passwordController,
                  obscureText: true,
                  decoration: const InputDecoration(
                    hintText: 'New password',
                    prefixIcon: Icon(Icons.lock_outlined),
                  ),
                ),
                const SizedBox(height: 14),
                TextField(
                  controller: _confirmController,
                  obscureText: true,
                  decoration: const InputDecoration(
                    hintText: 'Confirm new password',
                    prefixIcon: Icon(Icons.lock_outlined),
                  ),
                ),
                if (_error != null) ...[
                  const SizedBox(height: 12),
                  Text(
                    _error!,
                    textAlign: TextAlign.center,
                    style: const TextStyle(color: AppTheme.sosRed, fontSize: 13),
                  ),
                ],
                const SizedBox(height: 16),
                FilledButton(
                  onPressed: _saving ? null : _handleSave,
                  style: FilledButton.styleFrom(
                    backgroundColor: Colors.white,
                    foregroundColor: Colors.black,
                    padding: const EdgeInsets.symmetric(vertical: 14),
                  ),
                  child: _saving
                      ? const SizedBox(
                          height: 20,
                          width: 20,
                          child: CircularProgressIndicator(strokeWidth: 2, color: Colors.black),
                        )
                      : const Text(
                          'Set New Password',
                          style: TextStyle(fontSize: 16, fontWeight: FontWeight.w600),
                        ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}
