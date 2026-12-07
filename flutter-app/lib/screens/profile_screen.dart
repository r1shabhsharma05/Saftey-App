// Profile — port of mobile-app/app/(tabs)/explore.tsx, trimmed
// to what this build owns: name, ID (SL-...), contact email,
// phone, Vault protection status, SOS broadcast status, battery,
// sign-out.
//
// The profile row comes from Supabase `profiles`. Users whose row
// is missing get one created from auth metadata (ensureProfile,
// same rules as the Expo app): the contact email comes from
// metadata, the phone and date of birth are NEVER written by the
// client — only the server writes those columns. A failed load
// renders as an honest error with a retry, never as a fake empty
// profile.
//
// The audit-log section is omitted entirely: the backend audit
// endpoint (/admin/audit) is admin-only, so a signed-in user
// would only ever see "unavailable — admin access required" —
// the Expo bug that showed "Audit log unavailable — sign-in
// required" while signed in is not reproduced here.
//
// Battery shows "—" when unknown and is never fabricated: this
// build has no battery plugin, so the level is not reported.
// Vault protection / SOS broadcast are the status labels the app
// shows for a signed-in account (same as Expo); there is no live
// backend source for them in this build.
import 'dart:math';

import 'package:flutter/material.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

import '../services/auth_service.dart';
import '../services/battery_service.dart';
import '../services/supabase_service.dart';
import '../theme.dart';

class ProfileScreen extends StatefulWidget {
  const ProfileScreen({super.key});

  @override
  State<ProfileScreen> createState() => _ProfileScreenState();
}

class _ProfileScreenState extends State<ProfileScreen> {
  Map<String, dynamic>? _profile;
  bool _loading = true;
  String? _loadError;
  bool _signingOut = false;

  // Delete-account (B6): confirmation card state. Google-only
  // accounts have no password — they re-auth with a fresh Google
  // sign-in instead (explore.tsx).
  bool _deleting = false;
  bool? _deleteGoogleOnly;
  bool _deleteBusy = false;
  final _deletePasswordController = TextEditingController();

  @override
  void initState() {
    super.initState();
    _fetchProfile();
  }

  @override
  void dispose() {
    _deletePasswordController.dispose();
    super.dispose();
  }

  Future<void> _fetchProfile() async {
    final user = SupabaseService.client.auth.currentUser;
    if (user == null) {
      // RootGate only shows this screen with a session, so this is
      // a defence-in-depth path, not an expected state.
      setState(() {
        _loading = false;
        _loadError = 'You are not signed in.';
      });
      return;
    }
    setState(() {
      _loading = true;
      _loadError = null;
    });
    try {
      await _ensureProfile(user);
      final row = await SupabaseService.client
          .from('profiles')
          .select()
          .eq('id', user.id)
          .maybeSingle();
      setState(() {
        _profile = row;
        _loading = false;
      });
    } catch (_) {
      setState(() {
        _loading = false;
        _loadError =
            'Your profile could not be loaded. Check your connection and try again.';
      });
    }
  }

  /// Create the profiles row from auth metadata when none exists.
  /// Same rules as utils/auth.ts ensureProfile: email from
  /// metadata (contact_email, else the auth email), name split
  /// from full_name, unique_id SL-XXXXXXXX. Phone and DOB are
  /// server-written only — never seeded from the client.
  Future<void> _ensureProfile(User user) async {
    final existing = await SupabaseService.client
        .from('profiles')
        .select('id')
        .eq('id', user.id)
        .maybeSingle();
    if (existing != null) return;
    final meta = user.userMetadata ?? {};
    var firstName = (meta['first_name'] as String?) ?? '';
    var lastName = (meta['last_name'] as String?) ?? '';
    if (firstName.isEmpty && lastName.isEmpty) {
      final full = ((meta['full_name'] as String?) ?? '').trim();
      if (full.isNotEmpty) {
        final parts = full.split(RegExp(r'\s+'));
        firstName = parts.first;
        lastName = parts.skip(1).join(' ');
      }
    }
    final email =
        (meta['contact_email'] as String?) ?? user.email ?? '';
    // 6 random bytes → 8 base-36 chars, SL-XXXXXXXX display shape.
    String newUniqueId() {
      final random = Random.secure();
      final bytes = List.generate(6, (_) => random.nextInt(256));
      return 'SL-${bytes.map((b) => b.toRadixString(36).padLeft(2, '0')).join().substring(0, 8).toUpperCase()}';
    }
    try {
      await SupabaseService.client.from('profiles').insert({
        'id': user.id,
        'first_name': firstName,
        'last_name': lastName,
        'email': email,
        'unique_id': newUniqueId(),
      });
    } on PostgrestException catch (e) {
      // A 23505 is only benign when it is our OWN row (a duplicate
      // ensure call racing); retry once with a fresh id, then let
      // the caller surface the failure.
      if (e.code == '23505') {
        final own = await SupabaseService.client
            .from('profiles')
            .select('id')
            .eq('id', user.id)
            .maybeSingle();
        if (own == null) {
          await SupabaseService.client.from('profiles').insert({
            'id': user.id,
            'first_name': firstName,
            'last_name': lastName,
            'email': email,
            'unique_id': newUniqueId(),
          });
        }
      } else {
        rethrow;
      }
    }
  }

  // --- Delete account (B6, explore.tsx:300-415) ---

  void _openDeleteConfirm() {
    final user = SupabaseService.client.auth.currentUser;
    setState(() {
      _deleteGoogleOnly = user == null ? null : isGoogleOnlyAccount(user);
      _deleting = true;
    });
  }

  /// Re-authenticate for deletion by the account's provider.
  /// Returns true only when the session is fresh afterwards.
  /// Google-only: fresh OAuth sign-in. Password accounts: the
  /// password re-entered in the confirmation card, checked against
  /// the derived auth email directly (no phone needed).
  Future<bool> _reauthForDelete(User user, bool googleOnly) async {
    if (googleOnly) {
      final result = await SupabaseService.signInWithGoogle();
      if (!result.launched) {
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(
            SnackBar(content: Text(result.error ?? 'Google sign-in failed.')),
          );
        }
        return false;
      }
      // signInWithOAuth only opens the browser — the session
      // arrives when Supabase redirects back. Wait for it instead
      // of reading currentUser synchronously (the round-trip
      // cannot have finished yet). A timeout means the sign-in
      // did not complete: abort, never delete without a fresh
      // session.
      final freshUser = await SupabaseService.waitForFreshSession();
      if (freshUser == null) {
        if (mounted) {
          ScaffoldMessenger.of(context).showSnackBar(
            const SnackBar(
              content: Text(
                'Google sign-in did not complete. Your account was not deleted.',
              ),
            ),
          );
        }
        return false;
      }
      return true;
    }
    final password = _deletePasswordController.text;
    if (password.isEmpty) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Enter your password to confirm deletion.')),
        );
      }
      return false;
    }
    final email = user.email;
    if (email == null) return false;
    try {
      await SupabaseService.client.auth.signInWithPassword(
        email: email,
        password: password,
      );
      return true;
    } on AuthException {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: Text('Incorrect password. Your account was not deleted.'),
          ),
        );
      }
      return false;
    } catch (_) {
      return false;
    }
  }

  /// Delete the account server-side, then sign out. The backend
  /// requires a FRESH session (last sign-in within 15 min): re-auth
  /// first when stale, and retry once if the session aged out
  /// between the check and the call. Every failure is reported
  /// honestly — a failed delete never signs the user out.
  Future<void> _handleDeleteAccount() async {
    if (_deleteBusy) return;
    final user = SupabaseService.client.auth.currentUser;
    if (user == null) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(
            content: Text('Could not confirm your account. Please try again.'),
          ),
        );
      }
      return;
    }
    final googleOnly = isGoogleOnlyAccount(user);
    setState(() {
      _deleteGoogleOnly = googleOnly;
      _deleteBusy = true;
    });
    try {
      // Fresh session required: re-auth first when the last sign-in
      // is older than 15 min. When the session IS fresh, a password
      // account still proves possession with the password; a fresh
      // Google session needs no extra step.
      if (!isSessionFresh(user)) {
        if (!await _reauthForDelete(user, googleOnly)) return;
      } else if (!googleOnly) {
        if (!await _reauthForDelete(user, false)) return;
      }
      final auth = AuthService();
      var res = await auth.deleteAccount();
      if (!res.success && res.reauthRequired) {
        if (!await _reauthForDelete(user, googleOnly)) return;
        res = await auth.deleteAccount();
      }
      if (!mounted) return;
      if (!res.reached || !res.success) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text(
              !res.reached
                  ? 'Could not reach the SafeLife servers. Check your internet and try again.'
                  : res.reauthRequired
                      ? 'Your session is too old to delete the account. Please sign in again and retry.'
                      : 'The account could not be deleted. Please try again.',
            ),
          ),
        );
        return;
      }
      _deletePasswordController.clear();
      setState(() => _deleting = false);
      // RootGate's auth listener swaps back to the login screen.
      await SupabaseService.signOut();
    } finally {
      if (mounted) setState(() => _deleteBusy = false);
    }
  }

  Future<void> _signOut({bool everywhere = false}) async {    if (_signingOut) return;
    setState(() => _signingOut = true);
    try {
      if (everywhere) {
        // Revokes every session, not just this one — a stolen
        // session on another device must not survive a logout.
        await SupabaseService.client.auth.signOut(
          scope: SignOutScope.global,
        );
      } else {
        await SupabaseService.signOut();
      }
      // RootGate's auth listener swaps back to the login screen.
    } catch (_) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Failed to sign out. Please try again.')),
        );
      }
    } finally {
      if (mounted) setState(() => _signingOut = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_loading) {
      return const Scaffold(
        body: Center(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              CircularProgressIndicator(),
              SizedBox(height: 14),
              Text(
                'Loading profile…',
                style: TextStyle(color: AppTheme.textSecondary),
              ),
            ],
          ),
        ),
      );
    }
    if (_loadError != null && _profile == null) {
      return Scaffold(
        body: Center(
          child: Padding(
            padding: const EdgeInsets.all(24),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(
                  _loadError!,
                  textAlign: TextAlign.center,
                  style: const TextStyle(color: AppTheme.textSecondary),
                ),
                const SizedBox(height: 14),
                TextButton(
                  onPressed: _fetchProfile,
                  child: const Text(
                    'Retry',
                    style: TextStyle(color: AppTheme.primary),
                  ),
                ),
              ],
            ),
          ),
        ),
      );
    }

    final firstName = (_profile?['first_name'] as String?) ?? '';
    final lastName = (_profile?['last_name'] as String?) ?? '';
    final name = '$firstName $lastName'.trim();
    final uniqueId = (_profile?['unique_id'] as String?) ?? '—';
    final email = (_profile?['email'] as String?) ?? '—';
    final phone = (_profile?['phone'] as String?) ?? '';
    void confirmSignOutAll() {
      showDialog<void>(
        context: context,
        builder: (context) => AlertDialog(
          title: const Text('Sign Out Everywhere?'),
          content: const Text(
            'This signs you out on all devices, including this one. Use it if you think someone else is signed in as you.',
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(context).pop(),
              child: const Text('Cancel'),
            ),
            TextButton(
              onPressed: () {
                Navigator.of(context).pop();
                _signOut(everywhere: true);
              },
              child: const Text(
                'Sign Out Everywhere',
                style: TextStyle(color: AppTheme.sosRed),
              ),
            ),
          ],
        ),
      );
    }

    return Scaffold(
      appBar: AppBar(
        title: const Text('Profile'),
        actions: [
          IconButton(
            icon: const Icon(Icons.logout, color: AppTheme.sosRed),
            tooltip: 'Sign out',
            onPressed: _signingOut ? null : () => _signOut(),
          ),
        ],
      ),
      body: SingleChildScrollView(
        padding: const EdgeInsets.all(20),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            // Profile hero.
            Column(
              children: [
                const CircleAvatar(
                  radius: 56,
                  backgroundColor: AppTheme.surfaceRaised,
                  child: Icon(
                    Icons.person,
                    size: 52,
                    color: AppTheme.primary,
                  ),
                ),
                const SizedBox(height: 16),
                Text(
                  name.isEmpty ? '—' : name,
                  style: const TextStyle(
                    fontSize: 22,
                    fontWeight: FontWeight.w700,
                  ),
                ),
                const SizedBox(height: 10),
                Chip(
                  label: Text('ID · $uniqueId'),
                  backgroundColor: AppTheme.surfaceRaised,
                ),
              ],
            ),
            const SizedBox(height: 30),
            // Info grid.
            Row(
              children: [
                Expanded(
                  child: _InfoCard(
                    icon: Icons.email_outlined,
                    label: 'Email',
                    value: email,
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: _InfoCard(
                    icon: Icons.phone_outlined,
                    label: 'Phone',
                    value: phone.isEmpty ? '—' : phone,
                  ),
                ),
              ],
            ),
            const SizedBox(height: 28),
            const _SectionHeader(icon: Icons.shield_outlined, title: 'Security'),
            const SizedBox(height: 12),
            _StatusRow(
              icon: Icons.shield_outlined,
              label: 'Vault protection',
              status: 'Active',
              statusColor: AppTheme.primary,
            ),
            const SizedBox(height: 12),
            _StatusRow(
              icon: Icons.notifications_outlined,
              label: 'SOS broadcast',
              status: 'Armed',
              statusColor: const Color(0xFFF59E0B),
            ),
            const SizedBox(height: 12),
            _StatusRow(
              icon: Icons.battery_std_outlined,
              label: 'Battery',
              // Unknown, never fabricated: null until Home has read
              // a real level with battery_plus.
              status: BatteryService.lastKnownLevel == null
                  ? '—'
                  : '${BatteryService.lastKnownLevel}%',
              statusColor: AppTheme.textSecondary,
            ),
            const SizedBox(height: 28),
            const _SectionHeader(icon: Icons.logout, title: 'Session'),
            const SizedBox(height: 12),
            OutlinedButton(
              onPressed: _signingOut ? null : confirmSignOutAll,
              style: OutlinedButton.styleFrom(
                foregroundColor: AppTheme.sosRed,
                side: const BorderSide(color: AppTheme.sosRed),
                padding: const EdgeInsets.symmetric(vertical: 12),
              ),
              child: const Text('Sign out of all devices'),
            ),
            const SizedBox(height: 12),
            FilledButton(
              onPressed: _signingOut ? null : () => _signOut(),
              style: FilledButton.styleFrom(
                backgroundColor: AppTheme.sosRed,
                foregroundColor: Colors.white,
                padding: const EdgeInsets.symmetric(vertical: 14),
              ),
              child: _signingOut
                  ? const SizedBox(
                      height: 20,
                      width: 20,
                      child: CircularProgressIndicator(
                        strokeWidth: 2,
                        color: Colors.white,
                      ),
                    )
                  : const Text('Sign Out'),
            ),
            const SizedBox(height: 28),
            const _SectionHeader(icon: Icons.delete_outline, title: 'Danger zone'),
            const SizedBox(height: 12),
            if (!_deleting)
              OutlinedButton(
                onPressed: _openDeleteConfirm,
                style: OutlinedButton.styleFrom(
                  foregroundColor: AppTheme.sosRed,
                  side: const BorderSide(color: AppTheme.sosRed),
                  padding: const EdgeInsets.symmetric(vertical: 12),
                ),
                child: const Text('Delete account'),
              )
            else
              Card(
                child: Padding(
                  padding: const EdgeInsets.all(16),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      const Text(
                        'This permanently deletes your account, profile, contacts, guardians, journeys and alerts. This cannot be undone.',
                        style: TextStyle(
                          fontSize: 13,
                          color: AppTheme.textSecondary,
                          height: 1.4,
                        ),
                      ),
                      const SizedBox(height: 12),
                      if (_deleteGoogleOnly == true)
                        const Text(
                          'Your account uses Google sign-in, so there is no password to enter — tapping delete will ask you to confirm with Google instead.',
                          style: TextStyle(
                            fontSize: 13,
                            color: AppTheme.textSecondary,
                            height: 1.4,
                          ),
                        )
                      else
                        TextField(
                          controller: _deletePasswordController,
                          obscureText: true,
                          decoration: const InputDecoration(
                            hintText: 'Enter your password to confirm',
                            prefixIcon: Icon(Icons.lock_outlined),
                          ),
                        ),
                      const SizedBox(height: 12),
                      Row(
                        children: [
                          Expanded(
                            child: OutlinedButton(
                              onPressed: _deleteBusy
                                  ? null
                                  : () {
                                      setState(() {
                                        _deleting = false;
                                        _deletePasswordController.clear();
                                      });
                                    },
                              child: const Text('Cancel'),
                            ),
                          ),
                          const SizedBox(width: 8),
                          Expanded(
                            child: FilledButton(
                              onPressed:
                                  _deleteBusy ? null : _handleDeleteAccount,
                              style: FilledButton.styleFrom(
                                backgroundColor: AppTheme.sosRed,
                                foregroundColor: Colors.white,
                                padding:
                                    const EdgeInsets.symmetric(vertical: 12),
                              ),
                              child: _deleteBusy
                                  ? const SizedBox(
                                      height: 18,
                                      width: 18,
                                      child: CircularProgressIndicator(
                                        strokeWidth: 2,
                                        color: Colors.white,
                                      ),
                                    )
                                  : const Text('Delete permanently'),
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
    );
  }
}

class _InfoCard extends StatelessWidget {
  const _InfoCard({
    required this.icon,
    required this.label,
    required this.value,
  });
  final IconData icon;
  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Icon(icon, size: 15, color: AppTheme.primary),
                const SizedBox(width: 7),
                Text(
                  label,
                  style: const TextStyle(
                    color: AppTheme.textSecondary,
                    fontSize: 12,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ],
            ),
            const SizedBox(height: 9),
            Text(
              value,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(fontSize: 13.5, fontWeight: FontWeight.w600),
            ),
          ],
        ),
      ),
    );
  }
}

class _SectionHeader extends StatelessWidget {
  const _SectionHeader({required this.icon, required this.title});
  final IconData icon;
  final String title;

  @override
  Widget build(BuildContext context) {
    return Row(
      children: [
        Icon(icon, size: 18, color: AppTheme.primary),
        const SizedBox(width: 8),
        Text(
          title,
          style: const TextStyle(fontSize: 16, fontWeight: FontWeight.w700),
        ),
      ],
    );
  }
}

class _StatusRow extends StatelessWidget {
  const _StatusRow({
    required this.icon,
    required this.label,
    required this.status,
    required this.statusColor,
  });
  final IconData icon;
  final String label;
  final String status;
  final Color statusColor;

  @override
  Widget build(BuildContext context) {
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(14),
        child: Row(
          children: [
            Icon(icon, size: 20),
            const SizedBox(width: 14),
            Expanded(
              child: Text(
                label,
                style: const TextStyle(
                  fontSize: 14,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ),
            Chip(
              label: Text(status),
              backgroundColor: AppTheme.surfaceRaised,
              labelStyle: TextStyle(color: statusColor, fontSize: 12),
              padding: EdgeInsets.zero,
            ),
          ],
        ),
      ),
    );
  }
}
