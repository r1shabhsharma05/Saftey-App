// Phone-auth backend calls — thin client for POST
// /auth/signup/*, /auth/login/precheck, /auth/login/failed,
// /auth/login/legacy, /auth/forgot-password, mirroring
// mobile-app/utils/phoneAuth.ts. Endpoint paths and payloads come
// from Backend/routes/auth.js; nothing here is invented. Calls
// made before sign-in send no Authorization header — ApiClient
// only attaches a token when a session exists.
//
// Also holds the validation helpers the auth screens share: DOB
// (port of utils/dob.ts), phone canonicalization (port of
// utils/phone.ts) and friendlyAuthError (port of utils/auth.ts).
import 'package:supabase_flutter/supabase_flutter.dart';

import 'api_client.dart';

/// Country options the app serves — same list as utils/phone.ts.
/// India (+91) is the pre-selected country, shown in the picker.
class CountryOption {
  const CountryOption(this.code, this.name, this.dial);
  final String code;
  final String name;
  final String dial;
}

const countryOptions = [
  CountryOption('IN', 'India', '+91'),
  CountryOption('US', 'United States', '+1'),
  CountryOption('GB', 'United Kingdom', '+44'),
  CountryOption('CA', 'Canada', '+1'),
  CountryOption('AU', 'Australia', '+61'),
  CountryOption('AE', 'UAE', '+971'),
  CountryOption('SG', 'Singapore', '+65'),
  CountryOption('DE', 'Germany', '+49'),
];

const defaultCountry = CountryOption('IN', 'India', '+91');

String _digitsOnly(String value) => value.replaceAll(RegExp(r'\D'), '');

/// Validates + canonicalizes a typed number for the selected
/// country. IN: exactly 10 digits starting 6–9. US: exactly 10.
/// Anything else: 7–15 digits (E.164 cap). A leading trunk 0 is
/// stripped; digits already carrying the selected dial code are
/// not double-prefixed; digits carrying a DIFFERENT known dial
/// code are rejected — one physical number, one account.
({bool ok, String e164, String? error}) canonicalizePhone(
  String dial,
  String national,
) {
  final dialDigits = _digitsOnly(dial);
  var digits = _digitsOnly(national).replaceAll(RegExp(r'^0+'), '');
  if (digits.isEmpty) {
    return (
      ok: false,
      e164: '',
      error: 'Please enter a valid mobile number for the selected country.',
    );
  }
  final knownDials =
      countryOptions.map((c) => _digitsOnly(c.dial)).toSet().toList();
  if (digits.startsWith(dialDigits) && digits.length > dialDigits.length) {
    final rest =
        digits.substring(dialDigits.length).replaceAll(RegExp(r'^0+'), '');
    // A 10-digit US number starting in 1 is not a +1 prefix — only
    // strip when the remainder is a plausible national number.
    final plausible = dial == '+91' || dial == '+1'
        ? rest.length == 10
        : rest.length >= 7 && rest.length <= 15;
    if (plausible) digits = rest;
  } else {
    final foreign = knownDials
        .where((code) => code != dialDigits)
        .where((code) => digits.startsWith(code) && digits.length > code.length)
        .firstOrNull;
    if (foreign != null) {
      return (
        ok: false,
        e164: '',
        error:
            'That number looks like a +$foreign number — please select the +$foreign country instead.',
      );
    }
  }
  if (dial == '+91') {
    if (digits.length != 10 || !RegExp(r'^[6-9]').hasMatch(digits)) {
      return (
        ok: false,
        e164: '',
        error:
            'Please enter a valid 10-digit Indian mobile number starting with 6, 7, 8 or 9.',
      );
    }
  } else if (dial == '+1') {
    if (digits.length != 10) {
      return (
        ok: false,
        e164: '',
        error: 'Please enter a valid 10-digit US mobile number.',
      );
    }
  } else if (digits.length < 7 || digits.length > 15) {
    return (
      ok: false,
      e164: '',
      error: 'Please enter a valid mobile number for the selected country.',
    );
  }
  return (ok: true, e164: '$dial$digits', error: null);
}

/// Date-of-birth validation for the age gate: the user must be at
/// least 13. Input is a YYYY-MM-DD string; the check is
/// calendar-exact (rejects impossible dates like 2020-02-30 and
/// future dates) and compares the 13th birthday against today.
/// Age is computed in UTC, mirroring the backend
/// (Backend/services/ageFromDob.js) — a user turning 13 today in
/// IST must not pass the client check and then 400 server-side.
({bool ok, String iso, String? error}) validateDateOfBirth(String value) {
  const minAge = 13;
  final trimmed = value.trim();
  final match = RegExp(r'^(\d{4})-(\d{2})-(\d{2})$').firstMatch(trimmed);
  if (match == null) {
    return (
      ok: false,
      iso: '',
      error: 'Enter your date of birth as YYYY-MM-DD (for example 2010-05-21).',
    );
  }
  final year = int.parse(match.group(1)!);
  final month = int.parse(match.group(2)!);
  final day = int.parse(match.group(3)!);
  // DateTime.utc normalizes overflows (2020-02-30 becomes Mar 1),
  // so round-trip the fields to reject impossible dates.
  final date = DateTime.utc(year, month, day);
  if (date.year != year || date.month != month || date.day != day) {
    return (
      ok: false,
      iso: '',
      error: 'That date of birth is not a real calendar date.',
    );
  }
  final now = DateTime.now().toUtc();
  final todayUtc = DateTime.utc(now.year, now.month, now.day);
  if (date.isAfter(todayUtc)) {
    return (
      ok: false,
      iso: '',
      error: 'Date of birth cannot be in the future.',
    );
  }
  final thirteenth = DateTime.utc(year + minAge, month, day);
  if (thirteenth.isAfter(todayUtc)) {
    return (
      ok: false,
      iso: '',
      error: 'You must be at least $minAge years old to create a SafeLife account.',
    );
  }
  return (ok: true, iso: trimmed, error: null);
}

/// Map a Supabase auth error to a clear, human message. Anything
/// unmapped falls through to one generic line — a raw Supabase
/// string must never reach the user (and leak internals).
String friendlyAuthError(Object error) {
  final msg = error is AuthException
      ? error.message
      : error.toString().replaceFirst('Exception: ', '');
  final lower = msg.toLowerCase();
  if (lower.contains('network') ||
      lower.contains('failed to fetch') ||
      lower.contains('timeout') ||
      lower.contains('socketexception') ||
      lower.contains('clientexception')) {
    return 'Cannot reach the SafeLife servers. Check your internet connection and try again.';
  }
  if (lower.contains('captcha')) {
    return 'Please complete the human verification above, then try again.';
  }
  if (lower.contains('invalid login credentials')) {
    return 'Incorrect mobile number or password. Please try again.';
  }
  if (lower.contains('email not confirmed')) {
    // Phone accounts have no mailbox at the derived address, so
    // there is no confirmation link to resend — support must fix
    // the account if this ever fires.
    return 'This account needs email verification, but phone accounts have no email inbox to send it to. Please contact support.';
  }
  if (lower.contains('already registered') ||
      lower.contains('already been registered') ||
      lower.contains('user already')) {
    // Generic on purpose: naming the registered state would let
    // anyone probe whether an account exists.
    return 'Could not create the account. Please try again.';
  }
  if (lower.contains('password') &&
      (lower.contains('weak') ||
          lower.contains('short') ||
          lower.contains('least'))) {
    return 'Password must be at least 8 characters long.';
  }
  return 'Something went wrong. Please try again.';
}

class AuthService {
  AuthService({ApiClient? apiClient}) : _api = apiClient ?? ApiClient();

  final ApiClient _api;

  static String? _str(Map<String, dynamic>? data, String key) {
    final value = data?[key];
    return value is String ? value : null;
  }

  /// Step 1 of phone-OTP signup: SMS the 6-digit code to the phone.
  /// turnstileToken is omitted when the widget is unconfigured —
  /// the server decides (fail-open until TURNSTILE_SECRET_KEY is
  /// set). While the SMS adapter is unconfigured the server answers
  /// 503 `channel-not-configured` and issues NO code.
  Future<({bool reached, bool sent, String? reason, String? error})>
  requestSignupCode(String phone, {String? turnstileToken}) async {
    final body = <String, dynamic>{'phone': phone};
    if (turnstileToken != null) body['turnstileToken'] = turnstileToken;
    final res = await _api.postJson('/auth/signup/request-code', body);
    if (!res.reached) return (reached: false, sent: false, reason: null, error: null);
    return (
      reached: true,
      sent: res.data?['sent'] == true,
      reason: _str(res.data, 'reason'),
      error: _str(res.data, 'error'),
    );
  }

  /// Step 2: the verdict comes from the server only. On success the
  /// response carries the proof token — the code proves phone
  /// ownership only; account creation still needs the proof.
  Future<({bool reached, bool success, String? proof, String? error})>
  verifySignupCode(String phone, String code) async {
    final res = await _api.postJson('/auth/signup/verify-code', {
      'phone': phone,
      'code': code,
    });
    if (!res.reached) {
      return (reached: false, success: false, proof: null, error: null);
    }
    return (
      reached: true,
      success: res.data?['success'] == true,
      proof: _str(res.data, 'proof'),
      error: _str(res.data, 'error'),
    );
  }

  /// Step 3: spend the proof to create the account server-side.
  /// The proof binds (phone, expiry), is single-use, and is
  /// verified against the signup_codes row — a caller who never
  /// verified the phone cannot create an account. The account is
  /// created under the derived email, computed server-side from
  /// the verified phone; `email` is the CONTACT email only.
  /// dateOfBirth is the age gate: the server re-checks age >= 13.
  Future<({bool reached, bool success, String? error})> completeSignup({
    required String proof,
    required String email,
    required String password,
    required String name,
    required String firstName,
    required String lastName,
    required String phone,
    required String dateOfBirth,
  }) async {
    final res = await _api.postJson('/auth/signup/complete', {
      'proof': proof,
      'email': email,
      'password': password,
      'name': name,
      'firstName': firstName,
      'lastName': lastName,
      'phone': phone,
      'dateOfBirth': dateOfBirth,
    });
    if (!res.reached) return (reached: false, success: false, error: null);
    return (
      reached: true,
      success: res.data?['success'] == true,
      error: _str(res.data, 'error'),
    );
  }

  /// Login-attempt precheck: POST /auth/login/precheck {email}
  /// answers 200 {allowed:true} or 429 {allowed:false,
  /// retryAfterSeconds}. READ-ONLY — it reads the failed-attempt
  /// budget without counting. On network error the caller proceeds
  /// — fail-open for availability, since Supabase still enforces
  /// its own server-side limits.
  Future<({bool allowed, int? retryAfterSeconds, bool reached})>
  checkLoginPrecheck(String email) async {
    final res = await _api.postJson('/auth/login/precheck', {'email': email});
    if (!res.reached) return (allowed: true, retryAfterSeconds: null, reached: false);
    if (res.statusCode == 429) {
      final retry = res.data?['retryAfterSeconds'];
      return (
        allowed: false,
        retryAfterSeconds: retry is int ? retry : null,
        reached: true,
      );
    }
    final allowed = res.data?['allowed'] != false;
    return (allowed: allowed, retryAfterSeconds: null, reached: true);
  }

  /// Record ONE failed login, AFTER a signInWithPassword actually
  /// failed. Turnstile-gated server-side — a solved challenge is
  /// the price of spending the budget. Best-effort: a failed
  /// record never blocks the login flow itself.
  Future<({bool reached, bool success})> recordLoginFailed(
    String email, {
    String? turnstileToken,
  }) async {
    final body = <String, dynamic>{'email': email};
    if (turnstileToken != null) body['turnstileToken'] = turnstileToken;
    final res = await _api.postJson('/auth/login/failed', body);
    return (
      reached: res.reached,
      success: res.reached && res.data?['success'] == true,
    );
  }

  /// One-time migration login for accounts created before the
  /// derived-email flow, under a real email. The server verifies
  /// the password against the legacy email and migrates the
  /// account, returning a session. Every failure is one generic
  /// error — the caller shows the same "Login Failed" as a wrong
  /// password, never whether a legacy account exists.
  Future<
    ({
      bool reached,
      bool success,
      String? accessToken,
      String? refreshToken,
    })
  >
  legacyLogin(String phone, String password) async {
    final res = await _api.postJson('/auth/login/legacy', {
      'phone': phone,
      'password': password,
    });
    if (!res.reached) {
      return (
        reached: false,
        success: false,
        accessToken: null,
        refreshToken: null,
      );
    }
    return (
      reached: true,
      success: res.data?['success'] == true,
      accessToken: _str(res.data, 'accessToken'),
      refreshToken: _str(res.data, 'refreshToken'),
    );
  }

  /// DOB backfill for accounts that never passed a signup DOB
  /// check (Google OAuth creates the account directly, and
  /// pre-gate password accounts never saw the gate). POST
  /// /auth/profile/dob { dateOfBirth } with the user's JWT. The
  /// server answers { ok: true } on success (and on an idempotent
  /// re-post of the same value); a DOB already set to a different
  /// value is a 400. No retry: a first attempt that timed out may
  /// already have written the DOB.
  Future<({bool reached, bool success, String? error})> submitProfileDob(
    String dateOfBirth,
  ) async {
    final res = await _api.postJson('/auth/profile/dob', {
      'dateOfBirth': dateOfBirth,
    });
    if (!res.reached) return (reached: false, success: false, error: null);
    return (
      reached: true,
      success: res.data?['ok'] == true || res.data?['success'] == true,
      error: _str(res.data, 'error'),
    );
  }

  /// Delete the signed-in account server-side (DELETE /auth/account,
  /// JWT auth). Port of phoneAuth.ts deleteAccount. The backend
  /// requires a FRESH session (last sign-in within 15 min): a stale
  /// session answers 401 REAUTH_REQUIRED, surfaced here so the
  /// caller can re-authenticate and retry once instead of reporting
  /// a generic failure. Caller signs out after success.
  Future<({bool reached, bool success, String? error, bool reauthRequired})>
  deleteAccount() async {
    final res = await _api.deleteJson('/auth/account');
    if (!res.reached) {
      return (reached: false, success: false, error: null, reauthRequired: false);
    }
    final error = _str(res.data, 'error');
    return (
      reached: true,
      success: res.data?['success'] == true,
      error: error,
      reauthRequired: res.statusCode == 401 || error == 'REAUTH_REQUIRED',
    );
  }

  /// Forgot password: one generic outcome regardless of whether
  /// the number has an account — existence must never leak. The
  /// server mints a recovery link for the derived auth user and
  /// mails it to the stored contact email (Brevo). Turnstile runs
  /// before any phone lookup or reset send.
  Future<({bool reached, bool success, String? error})>
  requestForgotPassword(String phone, {String? turnstileToken}) async {
    final body = <String, dynamic>{'phone': phone};
    if (turnstileToken != null) body['turnstileToken'] = turnstileToken;
    final res = await _api.postJson('/auth/forgot-password', body);
    if (!res.reached) return (reached: false, success: false, error: null);
    return (
      reached: true,
      success: res.data?['success'] == true,
      error: _str(res.data, 'error'),
    );
  }
}
