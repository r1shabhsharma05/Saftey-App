// B1 honest-failure path: requestForgotPassword must report the
// backend's verdict truthfully — the screen claims a link was sent
// ONLY when the backend says success. A transport failure is
// reached:false; a refused send is success:false with the error.
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:safelife/services/api_client.dart';
import 'package:safelife/services/auth_service.dart';

AuthService _serviceWith(http.Client client) =>
    AuthService(apiClient: ApiClient(httpClient: client));

void main() {
  test('forgot-password success is reported as sent', () async {
    final service = _serviceWith(
      MockClient((_) async => http.Response('{"success":true}', 200)),
    );
    final result = await service.requestForgotPassword('+919876543210');
    expect(result.reached, isTrue);
    expect(result.success, isTrue);
    expect(result.error, isNull);
  });

  test('forgot-password refused by the server is NOT reported as sent',
      () async {
    final service = _serviceWith(
      MockClient(
        (_) async =>
            http.Response('{"success":false,"error":"turnstile-required"}', 400),
      ),
    );
    final result = await service.requestForgotPassword('+919876543210');
    expect(result.reached, isTrue);
    expect(result.success, isFalse);
    expect(result.error, 'turnstile-required');
  });

  test('forgot-password unreachable server is reached:false, never sent',
      () async {
    final service = _serviceWith(
      MockClient((_) async => throw http.ClientException('offline')),
    );
    final result = await service.requestForgotPassword('+919876543210');
    expect(result.reached, isFalse);
    expect(result.success, isFalse);
  });

  test('delete-account 401 REAUTH_REQUIRED surfaces reauth, not a generic failure',
      () async {
    final service = _serviceWith(
      MockClient(
        (_) async => http.Response(
          '{"success":false,"error":"REAUTH_REQUIRED"}',
          401,
        ),
      ),
    );
    final result = await service.deleteAccount();
    expect(result.reached, isTrue);
    expect(result.success, isFalse);
    expect(result.reauthRequired, isTrue);
  });

  test('delete-account success is reported as success', () async {
    final service = _serviceWith(
      MockClient((_) async => http.Response('{"success":true}', 200)),
    );
    final result = await service.deleteAccount();
    expect(result.reached, isTrue);
    expect(result.success, isTrue);
    expect(result.reauthRequired, isFalse);
  });
}
