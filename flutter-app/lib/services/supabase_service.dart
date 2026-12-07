// Supabase auth — the single place the app talks to Supabase Auth.
// Sign-in is mobile number + password, direct, no OTP: the phone
// maps to a synthetic address `<digits>@phone.safelife.app` that
// register and login both compute the same way (see phoneToAuthEmail).
// Email confirmation is OFF server-side, so sign-up returns a session
// immediately. The user's real email lives in user_metadata
// (contact_email) and in the profiles row — never as the auth identity.
//
// Session persistence: supabase_flutter persists the session in
// secure storage on mobile (keychain/keystore), matching the Expo
// app's M2 rule — tokens must never sit in plaintext prefs.
import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;
import 'package:supabase_flutter/supabase_flutter.dart';

import '../config.dart';

/// Phone (E.164 or plain digits) → Supabase auth email, derived
/// deterministically. Port of utils/phoneAuthEmail.ts.
String phoneToAuthEmail(String e164) {
  final digits = e164.replaceAll(RegExp(r'\D'), '');
  return '$digits@phone.safelife.app';
}

/// Google-only account: every identity is 'google' and none is
/// 'email' — such an account has no password to re-enter. Port of
/// explore.tsx isGoogleOnlyAccount (identities list, fallback to
/// app_metadata.provider).
bool isGoogleOnlyAccount(User user) {
  final identities = user.identities;
  if (identities != null && identities.isNotEmpty) {
    return identities.every((i) => i.provider == 'google');
  }
  return user.appMetadata['provider'] == 'google';
}

/// Fresh session: last sign-in within 15 min — the backend's
/// re-auth window for account deletion (explore.tsx).
bool isSessionFresh(User user) {
  final last = user.lastSignInAt;
  if (last == null) return false;
  final at = DateTime.tryParse(last);
  if (at == null) return false;
  return DateTime.now().difference(at) < const Duration(minutes: 15);
}

class SupabaseService {
  static Future<void> init() async {
    AppConfig.validate();
    await Supabase.initialize(
      url: AppConfig.supabaseUrl,
      publishableKey: AppConfig.supabaseAnonKey,
    );
  }

  static SupabaseClient get client => Supabase.instance.client;

  static Session? get session => client.auth.currentSession;

  static bool get isSignedIn => session != null;

  static Stream<AuthState> get authStateChanges => client.auth.onAuthStateChange;

  static Future<AuthResponse> signInWithPassword({
    required String phone,
    required String password,
    String? captchaToken,
  }) {
    return client.auth.signInWithPassword(
      email: phoneToAuthEmail(phone),
      password: password,
      captchaToken: captchaToken,
    );
  }

  /// Direct signUp — KEPT ONLY for completeness. Do NOT use it for
  /// register: the live pre-user-creation hook rejects EVERY direct
  /// signup with a derived `@phone.safelife.app` email, proof or no
  /// proof; only the Admin-API create inside POST
  /// /auth/signup/complete bypasses hooks. Register must use
  /// AuthService.completeSignup + signInWithPassword (see
  /// AuthService and Expo register.tsx).
  static Future<AuthResponse> signUp({
    required String phone,
    required String password,
    required String name,
    required String contactEmail,
    String? captchaToken,
  }) {
    return client.auth.signUp(
      email: phoneToAuthEmail(phone),
      password: password,
      captchaToken: captchaToken,
      data: {
        'full_name': name,
        'contact_email': contactEmail,
        'phone': phone,
      },
    );
  }

  static Future<void> signOut() => client.auth.signOut();

  /// Google sign-in via Supabase OAuth — port of
  /// mobile-app/utils/googleAuth.ts. Native: the provider URL opens
  /// in the external browser and Supabase returns to
  /// safelifeai://auth-callback, which supabase_flutter exchanges
  /// for a session (PKCE code) on its own. Web: the current origin
  /// is the redirect. Returns false + a user-safe error when the
  /// browser could not be launched or Google is not enabled for
  /// this project (no key or secret lives here — the provider is
  /// configured server-side in the Supabase dashboard).
  static Future<({bool launched, String? error})> signInWithGoogle() async {
    final redirectTo = kIsWeb
        ? Uri.base.origin
        : 'safelifeai://auth-callback';
    try {
      final launched = await client.auth.signInWithOAuth(
        OAuthProvider.google,
        redirectTo: redirectTo,
      );
      if (!launched) {
        return (
          launched: false,
          error: 'Google sign-in could not be started. Please try again.',
        );
      }
      return (launched: true, error: null);
    } on AuthException catch (e) {
      final msg = e.message.toLowerCase();
      if (msg.contains('provider is not enabled') ||
          msg.contains('unsupported provider')) {
        return (
          launched: false,
          error:
              'Google sign-in is not switched on for this app yet. Please use mobile-number sign-in for now.',
        );
      }
      return (launched: false, error: e.message);
    } catch (_) {
      return (
        launched: false,
        error: 'Google sign-in could not be started. Please try again.',
      );
    }
  }

  /// Exchange a server-minted recovery code for a session, and
  /// return its tokens — or null when the code is forged, spent,
  /// or expired (never fail-open).
  ///
  /// The reset link is minted server-side (Admin API generate_link),
  /// so no client ever stored the PKCE code verifier — and
  /// gotrue-dart's exchangeCodeForSession throws before the network
  /// call when none is stored. gotrue-js instead sends an empty
  /// verifier in that case, and GoTrue accepts it when the flow
  /// carries no challenge (a verify-issued code carries none) —
  /// the path Expo relies on. This does the same POST directly;
  /// the caller installs the session with setSession. [httpClient]
  /// is a test seam (the live call uses a fresh client).
  static Future<({String accessToken, String refreshToken})?>
      exchangeRecoveryCode(String code, {http.Client? httpClient}) async {
    final ownsClient = httpClient == null;
    final httpClient_ = httpClient ?? http.Client();
    try {
      final res = await httpClient_
          .post(
            Uri.parse(
              '${AppConfig.supabaseUrl}/auth/v1/token?grant_type=pkce',
            ),
            headers: {
              'apikey': AppConfig.supabaseAnonKey,
              'Authorization': 'Bearer ${AppConfig.supabaseAnonKey}',
              'Content-Type': 'application/json',
            },
            body: jsonEncode({'auth_code': code, 'code_verifier': ''}),
          )
          .timeout(const Duration(seconds: 15));
      if (res.statusCode != 200) return null;
      final data = jsonDecode(res.body) as Map<String, dynamic>;
      final accessToken = data['access_token'] as String?;
      final refreshToken = data['refresh_token'] as String?;
      if (accessToken == null ||
          accessToken.isEmpty ||
          refreshToken == null ||
          refreshToken.isEmpty) {
        return null;
      }
      return (accessToken: accessToken, refreshToken: refreshToken);
    } catch (_) {
      return null;
    } finally {
      if (ownsClient) httpClient_.close();
    }
  }

  /// Wait for a fresh session after a Google re-auth round-trip.
  ///
  /// signInWithOAuth only launches the browser — the session
  /// arrives later, when Supabase redirects back and the SDK
  /// exchanges the code. Returns the fresh user, or null when the
  /// round-trip did not complete within [timeout] (cancelled,
  /// stalled, or failed). Callers must not proceed without a fresh
  /// session. [authStates] / [currentUser] are test seams; the live
  /// call leaves both null and uses the real auth client.
  static Future<User?> waitForFreshSession({
    Duration timeout = const Duration(minutes: 3),
    Stream<AuthState>? authStates,
    User? Function()? currentUser,
  }) async {
    final current =
        currentUser != null ? currentUser() : client.auth.currentUser;
    if (current != null && isSessionFresh(current)) return current;
    final completer = Completer<User?>();
    late final StreamSubscription<AuthState> sub;
    sub = (authStates ?? client.auth.onAuthStateChange).listen((state) {
      if (state.event != AuthChangeEvent.signedIn) return;
      final user = state.session?.user;
      // A sign-in is the only event that can freshen the session;
      // a stale one means the round-trip finished without a fresh
      // sign-in, so settle now instead of burning the timeout.
      if (!completer.isCompleted) {
        completer.complete(
          user != null && isSessionFresh(user) ? user : null,
        );
      }
    });
    unawaited(
      Future<void>.delayed(timeout).then((_) {
        if (!completer.isCompleted) completer.complete(null);
      }),
    );
    try {
      return await completer.future;
    } finally {
      await sub.cancel();
    }
  }
}
