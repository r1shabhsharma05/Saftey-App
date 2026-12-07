// SafeLife — Flutter entry point. App shell only: auth gate +
// onboarding gate + four tabs. The screens themselves live in
// lib/screens/ (one file per screen, owned by the screen workers).
// Supabase init fails fast with a clear message when the anon key
// was not injected via --dart-define (see config.dart) — the app
// shows that message instead of a red screen.
import 'package:flutter/material.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:supabase_flutter/supabase_flutter.dart';

import 'screens/dob_gate_screen.dart';
import 'screens/guardians_screen.dart';
import 'screens/home_screen.dart';
import 'screens/login_screen.dart';
import 'screens/map_screen.dart';
import 'screens/onboarding_screen.dart';
import 'screens/profile_screen.dart';
import 'screens/reset_password_screen.dart';
import 'services/app_nav.dart';
import 'services/auth_service.dart';
import 'services/deep_link.dart';
import 'services/supabase_service.dart';
import 'theme.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await DeepLinks.init();
  try {
    await SupabaseService.init();
  } catch (e) {
    runApp(ConfigErrorApp(message: e.toString()));
    return;
  }
  runApp(const SafeLifeApp());
}

class ConfigErrorApp extends StatelessWidget {
  final String message;

  const ConfigErrorApp({super.key, required this.message});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      theme: AppTheme.dark,
      home: Scaffold(
        body: Padding(
          padding: const EdgeInsets.all(24),
          child: Center(
            child: Text(
              'SafeLife could not start:\n\n$message',
              style: const TextStyle(color: AppTheme.textPrimary),
            ),
          ),
        ),
      ),
    );
  }
}

class SafeLifeApp extends StatelessWidget {
  const SafeLifeApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'SafeLife',
      theme: AppTheme.dark,
      home: const RootGate(),
    );
  }
}

class RootGate extends StatefulWidget {
  const RootGate({super.key});

  @override
  State<RootGate> createState() => _RootGateState();
}

class _RootGateState extends State<RootGate> {
  Future<bool>? _onboardingDone;

  /// User id whose DOB backfill already succeeded this session, so
  /// the gate does not reappear after the post + refresh round-trip.
  String? _dobBackfilledFor;

  @override
  void initState() {
    super.initState();
    _onboardingDone = SharedPreferences.getInstance()
        .then((prefs) => prefs.getBool('onboarding_done') ?? false);
    DeepLinks.resetLinkArrived.addListener(_onResetLink);
  }

  @override
  void dispose() {
    DeepLinks.resetLinkArrived.removeListener(_onResetLink);
    super.dispose();
  }

  void _onResetLink() {
    if (mounted) setState(() {});
  }

  @override
  Widget build(BuildContext context) {
    // A reset link takes priority over every gate: the user tapped
    // a link to set a new password, and the code is single-use.
    if (DeepLinks.pendingResetCode != null) {
      return const ResetPasswordScreen();
    }
    return FutureBuilder<bool>(
      future: _onboardingDone,
      builder: (context, snapshot) {
        if (!snapshot.hasData) {
          return const Scaffold(
            body: Center(child: CircularProgressIndicator()),
          );
        }
        if (!snapshot.data!) {
          return OnboardingScreen(
            onDone: () async {
              final prefs = await SharedPreferences.getInstance();
              await prefs.setBool('onboarding_done', true);
              setState(() {
                _onboardingDone = Future.value(true);
              });
            },
          );
        }
        return StreamBuilder<AuthState>(
          stream: SupabaseService.authStateChanges,
          builder: (context, authSnapshot) {
            final session = SupabaseService.session;
            if (session == null) return const LoginScreen();
            // H15 age gate for Google-created accounts: OAuth never
            // ran signup/complete's DOB check, so a Google session
            // with no valid DOB on record stops at the gate instead
            // of entering the tabs. Password accounts are gated in
            // the login screen itself (their sign-in runs there).
            final user = session.user;
            final metaDob = user.userMetadata?['date_of_birth'];
            if (isGoogleOnlyAccount(user) &&
                (metaDob is! String || !validateDateOfBirth(metaDob).ok) &&
                _dobBackfilledFor != user.id) {
              return DobGateScreen(
                onDone: () => setState(() => _dobBackfilledFor = user.id),
              );
            }
            return const MainTabs();
          },
        );
      },
    );
  }
}

class MainTabs extends StatefulWidget {
  const MainTabs({super.key});

  @override
  State<MainTabs> createState() => _MainTabsState();
}

class _MainTabsState extends State<MainTabs> {
  int _index = 0;

  // SOS→map handoff: any screen can request a tab switch via
  // AppNav (e.g. home after a successful SOS). MainTabs is the only
  // listener — screens never touch the tab controller directly.
  @override
  void initState() {
    super.initState();
    AppNav.tabIndex.addListener(_onAppNavTab);
  }

  void _onAppNavTab() {
    final index = AppNav.tabIndex.value;
    if (index != _index) setState(() => _index = index);
  }

  @override
  void dispose() {
    AppNav.tabIndex.removeListener(_onAppNavTab);
    super.dispose();
  }

  static const _screens = [
    HomeScreen(),
    MapScreen(),
    GuardiansScreen(),
    ProfileScreen(),
  ];

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      body: IndexedStack(index: _index, children: _screens),
      bottomNavigationBar: BottomNavigationBar(
        currentIndex: _index,
        onTap: (i) => setState(() => _index = i),
        items: const [
          BottomNavigationBarItem(icon: Icon(Icons.home), label: 'Home'),
          BottomNavigationBarItem(icon: Icon(Icons.map), label: 'Map'),
          BottomNavigationBarItem(icon: Icon(Icons.shield), label: 'Guardians'),
          BottomNavigationBarItem(icon: Icon(Icons.person), label: 'Profile'),
        ],
      ),
    );
  }
}
