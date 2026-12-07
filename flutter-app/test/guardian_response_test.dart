// B2 guardian SOS responses: accept / decline / preset message
// hit the same routes + payloads as mobile-app/utils/guardian.ts
// (POST /alert/:id/guardian/:gid/accept|decline,
// POST /alert/:id/message {sender:'guardian', guardianId, key}).
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:safelife/services/api_client.dart';
import 'package:safelife/services/guardians_service.dart';

void main() {
  test('accept posts to /alert/:id/guardian/:gid/accept and needs success:true',
      () async {
    var sawPath = '';
    final service = GuardiansService(
      apiClient: ApiClient(
        httpClient: MockClient((request) async {
          sawPath = request.url.path;
          return http.Response('{"success":true}', 200);
        }),
      ),
    );
    expect(await service.acceptGuardianAlert('alert-1', 'g-1'), isTrue);
    expect(sawPath, '/alert/alert-1/guardian/g-1/accept');
  });

  test('decline posts to /alert/:id/guardian/:gid/decline', () async {
    var sawPath = '';
    final service = GuardiansService(
      apiClient: ApiClient(
        httpClient: MockClient((request) async {
          sawPath = request.url.path;
          return http.Response('{"success":true}', 200);
        }),
      ),
    );
    expect(await service.declineGuardianAlert('alert-1', 'g-1'), isTrue);
    expect(sawPath, '/alert/alert-1/guardian/g-1/decline');
  });

  test('a refused accept is false, never treated as sent', () async {
    final service = GuardiansService(
      apiClient: ApiClient(
        httpClient: MockClient(
          (_) async => http.Response('{"success":false}', 200),
        ),
      ),
    );
    expect(await service.acceptGuardianAlert('alert-1', 'g-1'), isFalse);
  });

  test('preset message posts sender guardian + guardianId + key', () async {
    var sawBody = <String, dynamic>{};
    final service = GuardiansService(
      apiClient: ApiClient(
        httpClient: MockClient((request) async {
          sawBody = jsonDecode(request.body) as Map<String, dynamic>;
          return http.Response('{"success":true}', 200);
        }),
      ),
    );
    expect(
      await service.sendAlertMessage(
        alertId: 'alert-1',
        guardianId: 'g-1',
        key: 'on-my-way',
      ),
      isTrue,
    );
    expect(sawBody, {
      'sender': 'guardian',
      'guardianId': 'g-1',
      'key': 'on-my-way',
    });
  });

  test('preset message keys match the Expo labels', () {
    expect(
      guardianPresetMessages.map((p) => p.key).toList(),
      ['on-my-way', 'almost-there', 'calling-police'],
    );
  });
}
