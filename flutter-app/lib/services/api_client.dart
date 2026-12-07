// Backend HTTP client — the single place every backend call gets
// its credential. The Supabase access token (fresh from the current
// session on every call — never a mount-cached token) rides as
// `Authorization: Bearer <token>`; the old shared x-api-key header
// is gone. Calls made before sign-in (OTP request/verify,
// forgot-password) send no Authorization header; the server leaves
// those endpoints unauthenticated by design and rate-limits them.
// Port of utils/apiAuth.ts + the postJson pattern in journey.ts.
import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;

import '../config.dart';
import 'supabase_service.dart';

class BackendResult<T> {
  /// True when the server answered at all (even with a refusal).
  /// False means the request never left the phone / timed out.
  final bool reached;
  final T? data;
  final int? statusCode;

  const BackendResult({required this.reached, this.data, this.statusCode});
}

class ApiClient {
  ApiClient({http.Client? httpClient}) : _http = httpClient ?? http.Client();

  final http.Client _http;
  static const _timeout = Duration(seconds: 30);

  String get _base => AppConfig.backendUrl;

  Future<Map<String, String>> _headers({bool json = false}) async {
    final headers = <String, String>{};
    if (json) headers['Content-Type'] = 'application/json';
    // The token read must never fail the call: before sign-in
    // there is no session, and in tests Supabase is not
    // initialized at all — both mean "no token", not an error.
    String? token;
    try {
      token = SupabaseService.session?.accessToken;
    } catch (_) {
      token = null;
    }
    if (token != null && token.isNotEmpty) {
      headers['Authorization'] = 'Bearer $token';
    }
    return headers;
  }

  Future<BackendResult<Map<String, dynamic>?>> getJson(String path) async {
    try {
      final res = await _http
          .get(Uri.parse('$_base$path'), headers: await _headers())
          .timeout(_timeout);
      return BackendResult(
        reached: true,
        statusCode: res.statusCode,
        data: _decode(res.body),
      );
    } on TimeoutException {
      return const BackendResult(reached: false);
    } catch (_) {
      return const BackendResult(reached: false);
    }
  }

  Future<BackendResult<Map<String, dynamic>?>> postJson(
    String path,
    Map<String, dynamic> body,
  ) async {
    try {
      final res = await _http
          .post(
            Uri.parse('$_base$path'),
            headers: await _headers(json: true),
            body: jsonEncode(body),
          )
          .timeout(_timeout);
      return BackendResult(
        reached: true,
        statusCode: res.statusCode,
        data: _decode(res.body),
      );
    } on TimeoutException {
      return const BackendResult(reached: false);
    } catch (_) {
      return const BackendResult(reached: false);
    }
  }

  /// DELETE with the same auth + timeout rules as the other calls.
  /// Used by account deletion (DELETE /auth/account).
  Future<BackendResult<Map<String, dynamic>?>> deleteJson(String path) async {
    try {
      final res = await _http
          .delete(Uri.parse('$_base$path'), headers: await _headers())
          .timeout(_timeout);
      return BackendResult(
        reached: true,
        statusCode: res.statusCode,
        data: _decode(res.body),
      );
    } on TimeoutException {
      return const BackendResult(reached: false);
    } catch (_) {
      return const BackendResult(reached: false);
    }
  }

  static Map<String, dynamic>? _decode(String body) {
    try {
      final decoded = jsonDecode(body);
      return decoded is Map<String, dynamic> ? decoded : null;
    } catch (_) {
      return null;
    }
  }
}
