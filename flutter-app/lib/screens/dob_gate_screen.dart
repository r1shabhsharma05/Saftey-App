// Date-of-birth gate for Google-created accounts — port of the
// H15 age gate in mobile-app/app/login.tsx handleGoogle.
//
// OAuth creates the Supabase session directly, so signup/complete's
// DOB check never ran for these accounts. RootGate shows this
// screen instead of the tabs while no valid DOB is on record: the
// user enters a DOB, it is posted to /auth/profile/dob, and only
// then does the app let them in. A DOB already set to a different
// value is a 400 from the server — that surfaces as an error with
// a sign-out escape, never a silent entry.
import 'package:flutter/material.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../services/auth_service.dart';
import '../services/supabase_service.dart';
import '../theme.dart';

/// A DOB the user typed on the login screen before tapping Google,
/// kept across the OAuth browser round-trip (login.tsx L7).
const _dobBackfillKey = 'google_dob_backfill';

class DobGateScreen extends StatefulWidget {
  const DobGateScreen({super.key, required this.onDone});

  /// Called after the DOB is saved server-side; RootGate then
  /// lets the session into the tabs.
  final VoidCallback onDone;

  @override
  State<DobGateScreen> createState() => _DobGateScreenState();
}

class _DobGateScreenState extends State<DobGateScreen> {
  final _auth = AuthService();
  final _dobController = TextEditingController();
  bool _busy = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    SharedPreferences.getInstance().then((prefs) {
      final saved = prefs.getString(_dobBackfillKey);
      if (saved != null && mounted) {
        setState(() => _dobController.text = saved);
      }
    });
  }

  @override
  void dispose() {
    _dobController.dispose();
    super.dispose();
  }

  Future<void> _handleSave() async {
    final dob = validateDateOfBirth(_dobController.text);
    if (!dob.ok) {
      setState(() => _error = dob.error);
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    final posted = await _auth.submitProfileDob(dob.iso);
    if (!mounted) return;
    if (!posted.reached || !posted.success) {
      setState(() {
        _busy = false;
        _error = posted.reached
            ? posted.error ??
                'Your date of birth could not be saved. Please try signing in again.'
            : 'Could not reach the SafeLife servers. Please check your internet and try again.';
      });
      return;
    }
    // Pull the saved DOB into the local JWT before entry. A failed
    // refresh is not fatal here — the DOB is saved server-side and
    // the gate records the backfill for this user either way.
    try {
      await SupabaseService.client.auth.refreshSession();
    } catch (_) {
      // Ignore — see above.
    }
    if (!mounted) return;
    setState(() => _busy = false);
    widget.onDone();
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
              const SizedBox(height: 48),
              const Icon(Icons.cake_outlined, size: 72, color: Colors.white),
              const SizedBox(height: 24),
              const Text(
                'Date of birth required',
                textAlign: TextAlign.center,
                style: TextStyle(
                  color: Colors.white,
                  fontSize: 24,
                  fontWeight: FontWeight.w700,
                ),
              ),
              const SizedBox(height: 8),
              const Text(
                'Google sign-in needs your date of birth — you must be at least 13 to use SafeLife. Enter it below to continue.',
                textAlign: TextAlign.center,
                style: TextStyle(color: AppTheme.textSecondary, fontSize: 14),
              ),
              const SizedBox(height: 22),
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
                onPressed: _busy ? null : _handleSave,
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
                        'Continue',
                        style: TextStyle(
                          fontSize: 16,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
              ),
              const SizedBox(height: 12),
              TextButton(
                onPressed: _busy
                    ? null
                    : () async {
                        await SupabaseService.signOut();
                      },
                child: const Text(
                  'Sign out instead',
                  style: TextStyle(color: AppTheme.textSecondary),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
