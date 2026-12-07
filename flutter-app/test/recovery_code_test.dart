// D1: a server-minted recovery code must exchange without a
// stored PKCE verifier (gotrue-dart's exchangeCodeForSession
// throws before the network call when none is stored).
// exchangeRecoveryCode does the same POST gotrue-js does —
// grant_type=pkce with an empty code_verifier — and returns the
// tokens, or null for any failure (never fail-open).
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:safelife/services/supabase_service.dart';

void main() {
  test('valid code returns the session tokens', () async {
    http.Request? seen;
    final service = MockClient((request) async {
      seen = request;
      return http.Response(
        '{"access_token":"access-1","refresh_token":"refresh-1",'
        '"token_type":"bearer","expires_in":3600}',
        200,
      );
    });
    final tokens = await SupabaseService.exchangeRecoveryCode(
      'pkce-code-1',
      httpClient: service,
    );
    expect(tokens, isNotNull);
    expect(tokens!.accessToken, 'access-1');
    expect(tokens.refreshToken, 'refresh-1');
    // The verifier-less PKCE exchange: grant_type=pkce, empty verifier.
    expect(seen!.url.queryParameters['grant_type'], 'pkce');
    final body = jsonDecode(seen!.body) as Map<String, dynamic>;
    expect(body['auth_code'], 'pkce-code-1');
    expect(body['code_verifier'], '');
  });

  test('forged/spent code (non-200) returns null, never tokens', () async {
    final service = MockClient(
      (_) async => http.Response('{"error":"invalid_grant"}', 400),
    );
    final tokens = await SupabaseService.exchangeRecoveryCode(
      'spent-code',
      httpClient: service,
    );
    expect(tokens, isNull);
  });

  test('200 without both tokens returns null', () async {
    final service = MockClient(
      (_) async => http.Response('{"access_token":"access-1"}', 200),
    );
    final tokens = await SupabaseService.exchangeRecoveryCode(
      'pkce-code-1',
      httpClient: service,
    );
    expect(tokens, isNull);
  });

  test('transport failure returns null, never tokens', () async {
    final service = MockClient((_) async => throw http.ClientException('offline'));
    final tokens = await SupabaseService.exchangeRecoveryCode(
      'pkce-code-1',
      httpClient: service,
    );
    expect(tokens, isNull);
  });
}
