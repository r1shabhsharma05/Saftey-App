// SOS client — port of postAlertOnce / postAlertWithRetry / the
// queued-SOS outbox in mobile-app/app/(tabs)/index.tsx and
// Backend/routes/alerts.js.
//
// The payload rides the CACHED fix with its age stamp: an SOS must
// fire in 1–2 s, so it never waits for a fresh GPS fix. `reached`
// (the server answered, even with a refusal) vs a transport failure
// (the alert never left the phone) decides everything downstream:
// a reached alert is server-owned and is NEVER queued or re-POSTed
// (re-POSTing would be a second SOS); only a never-reached alert
// goes into the local queue, which auto-sends on reconnect with
// backoff and can be cancelled by the user.
//
// Server-side rules — NOT re-implemented here: alerts stop after 2
// distinct ACKs, voice-call escalation runs after 2 min with no ACK,
// and SOS goes only to the server-stored emergency contacts
// (alerts.js filterStoredContacts drops payload contacts that are
// not in the emergency_contacts table).
import 'dart:convert';
import 'dart:math';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import 'api_client.dart';

class EmergencyContact {
  final String name;
  final String phone;

  const EmergencyContact({required this.name, required this.phone});

  Map<String, dynamic> toJson() => {'name': name, 'phone': phone};

  factory EmergencyContact.fromJson(Map<String, dynamic> json) => EmergencyContact(
        name: json['name'] as String? ?? '',
        phone: json['phone'] as String? ?? '',
      );
}

class SosResult {
  final bool reached;
  final bool success;
  final String? alertId;
  final List<Map<String, dynamic>>? delivery;
  final bool retryQueued;
  final String? error;

  const SosResult({
    required this.reached,
    required this.success,
    this.alertId,
    this.delivery,
    this.retryQueued = false,
    this.error,
  });
}

class AlertStatus {
  final String? state;
  final List<Map<String, dynamic>>? delivery;
  final int ackCount;
  final Map<String, dynamic>? escalation;
  final Map<String, dynamic>? guardians;

  const AlertStatus({
    this.state,
    this.delivery,
    this.ackCount = 0,
    this.escalation,
    this.guardians,
  });
}

class SosService {
  SosService({ApiClient? apiClient, FlutterSecureStorage? storage})
      : _api = apiClient ?? ApiClient(),
        _storage = storage ?? const FlutterSecureStorage();

  final ApiClient _api;
  final FlutterSecureStorage _storage;

  static const emergencyContactsKey = 'emergencyContacts';
  static const pendingSosKey = 'pendingSOS';
  static const lastAlertIdKey = 'lastAlertId';

  static const _retryDelays = [Duration.zero, Duration(milliseconds: 2500), Duration(milliseconds: 7000)];
  static const _queueBackoff = [
    Duration(seconds: 30),
    Duration(minutes: 2),
    Duration(minutes: 5),
    Duration(minutes: 15),
  ];
  static const _queueMaxAge = Duration(hours: 24);

  int _cancelGeneration = 0;
  bool _flushInFlight = false;

  /// Emergency contacts cached locally at save time in the Guardians
  /// tab — the same list rides every SOS. Secure storage, not
  /// plaintext prefs: names + phones.
  Future<List<EmergencyContact>> readEmergencyContacts() async {
    try {
      final raw = await _storage.read(key: emergencyContactsKey);
      if (raw == null) return [];
      final parsed = jsonDecode(raw);
      if (parsed is! List) return [];
      return parsed
          .whereType<Map<String, dynamic>>()
          .map((c) {
            try {
              return EmergencyContact.fromJson(c);
            } catch (_) {
              return null;
            }
          })
          .whereType<EmergencyContact>()
          .where((c) => c.phone.trim().isNotEmpty)
          .take(10)
          .toList();
    } catch (_) {
      return [];
    }
  }

  Future<void> writeEmergencyContactsCache(List<EmergencyContact> contacts) async {
    await _storage
        .write(key: emergencyContactsKey, value: jsonEncode(contacts.map((c) => c.toJson()).toList()))
        .catchError((_) {});
  }

  /// One idempotency id per SOS attempt-set. The same id rides every
  /// retry of the same SOS and the queued re-send, so the server can
  /// dedup a retry whose first response was lost.
  static String newClientAlertId() {
    final r = Random.secure();
    final bytes = List<int>.generate(16, (_) => r.nextInt(256));
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    final hex = bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join();
    return '${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-${hex.substring(16, 20)}-${hex.substring(20)}';
  }

  Future<SosResult> _postAlertOnce(Map<String, dynamic> payload) async {
    const notReached = SosResult(reached: false, success: false);
    final res = await _api.postJson('/alert', payload);
    final data = res.data;
    if (!res.reached || data == null) return notReached;
    final alertId = data['alertId'] as String?;
    final retry = data['retry'];
    final retryQueued = retry is Map<String, dynamic> && retry['queued'] == true;
    if (data['success'] != true && alertId == null && !retryQueued) return notReached;
    final delivery = data['delivery'];
    return SosResult(
      reached: true,
      success: data['success'] == true,
      alertId: alertId,
      delivery: delivery is List ? delivery.whereType<Map<String, dynamic>>().toList() : null,
      retryQueued: retryQueued,
      error: data['error'] as String?,
    );
  }

  /// Three attempts with backoff, then the caller decides (queue vs
  /// server-owned) from the result. Returns the first success, else
  /// the last attempt — a reached-but-failed alert is never mistaken
  /// for a transport failure.
  Future<SosResult> postAlertWithRetry(
    Map<String, dynamic> payload, {
    void Function(int attempt, int total)? onAttempt,
  }) async {
    var last = const SosResult(reached: false, success: false);
    for (var i = 0; i < _retryDelays.length; i++) {
      if (_retryDelays[i] > Duration.zero) await Future.delayed(_retryDelays[i]);
      onAttempt?.call(i + 1, _retryDelays.length);
      last = await _postAlertOnce(payload);
      if (last.success) return last;
    }
    return last;
  }

  /// Build the POST /alert payload. lat/lng are numbers (the backend
  /// toNumber()s them); locationAgeMs is the cached fix's age so the
  /// server log can tell a live fix from a stale one.
  static Map<String, dynamic> buildPayload({
    required double lat,
    required double lng,
    required int locationAgeMs,
    required String name,
    required String phone,
    required bool batteryKnown,
    required int batteryLevel,
    required bool isMoving,
    required String nearestStation,
    required List<EmergencyContact> contacts,
    String triggerSource = 'button',
  }) {
    return {
      'lat': lat,
      'lng': lng,
      'locationAgeMs': locationAgeMs,
      'name': name,
      'phone': phone,
      'battery': batteryKnown ? batteryLevel : 'Unknown',
      'status': isMoving ? 'Moving' : 'Stationary',
      'nearestStation': nearestStation,
      'contacts': contacts.map((c) => {'name': c.name, 'phone': c.phone}).toList(),
      'clientAlertId': newClientAlertId(),
      'triggerSource': triggerSource,
    };
  }

  /// Queue a never-reached SOS for auto-send on reconnect. A reached
  /// alert must never be queued — the server owns it.
  Future<void> queueSos(Map<String, dynamic> payload) async {
    final queued = {
      'payload': payload,
      'queuedAt': DateTime.now().millisecondsSinceEpoch,
      'attempts': 0,
      'nextRetryAt': DateTime.now().millisecondsSinceEpoch,
    };
    await _storage.write(key: pendingSosKey, value: jsonEncode(queued)).catchError((_) {});
  }

  Future<bool> hasQueuedSos() async => await _storage.read(key: pendingSosKey) != null;

  /// Send a queued SOS when connectivity returns. Backoff-gated
  /// unless [force] (the queued pill's RETRY NOW). A flush that
  /// reaches the server drops the queue item even when delivery
  /// itself failed — the server's retry owns that alert from here.
  /// Returns the result, or null when there was nothing queued (or
  /// the backoff window had not elapsed).
  Future<SosResult?> flushPendingSos({bool force = false}) async {
    if (_flushInFlight) return null;
    _flushInFlight = true;
    final generation = _cancelGeneration;
    try {
      final raw = await _storage.read(key: pendingSosKey);
      if (raw == null) return null;
      final parsed = jsonDecode(raw) as Map<String, dynamic>?;
      if (parsed == null ||
          DateTime.now().millisecondsSinceEpoch - (parsed['queuedAt'] as int? ?? 0) >
              _queueMaxAge.inMilliseconds) {
        await _storage.delete(key: pendingSosKey).catchError((_) {});
        return null;
      }
      if (!force && DateTime.now().millisecondsSinceEpoch < (parsed['nextRetryAt'] as int? ?? 0)) {
        return null;
      }
      final payload = parsed['payload'];
      if (payload is! Map<String, dynamic>) {
        await _storage.delete(key: pendingSosKey).catchError((_) {});
        return null;
      }
      final result = await _postAlertOnce(payload);
      // Cancel landed while this POST was in flight: never resurrect
      // the entry and never report success for a stopped SOS.
      if (_cancelGeneration != generation) return null;
      if (!result.reached) {
        final storedRaw = await _storage.read(key: pendingSosKey).catchError((_) => null);
        final stored = storedRaw != null ? jsonDecode(storedRaw) as Map<String, dynamic>? : null;
        if (stored == null || stored['queuedAt'] != parsed['queuedAt']) return null;
        final attempts = (parsed['attempts'] as int? ?? 0) + 1;
        final delay = _queueBackoff[attempts - 1 < _queueBackoff.length ? attempts - 1 : _queueBackoff.length - 1];
        await _storage
            .write(
              key: pendingSosKey,
              value: jsonEncode({
                ...parsed,
                'attempts': attempts,
                'nextRetryAt': DateTime.now().add(delay).millisecondsSinceEpoch,
              }),
            )
            .catchError((_) {});
        return result;
      }
      await _storage.delete(key: pendingSosKey).catchError((_) {});
      return result;
    } catch (_) {
      return null;
    } finally {
      _flushInFlight = false;
    }
  }

  /// Drop the queued entry without bumping the cancel generation —
  /// used when an SOS has reached the server (it is server-owned now,
  /// so no queued copy may survive to re-send it later).
  Future<void> clearQueuedSos() async {
    await _storage.delete(key: pendingSosKey).catchError((_) {});
  }

  /// Cancel a queued SOS. Bumps the generation first, so a flush
  /// already in flight cannot re-save the entry or report a success
  /// after the cancel. Honest limit: a POST that already reached the
  /// server cannot be recalled.
  Future<void> cancelQueuedSos() async {
    _cancelGeneration += 1;
    await _storage.delete(key: pendingSosKey).catchError((_) {});
  }

  /// Poll GET /alert/:id for fresh receipts (a server retry can flip
  /// a channel after the first response). A 404 keeps the last known
  /// receipts — the caller must not blank the UI on it.
  Future<AlertStatus?> fetchAlertStatus(String alertId) async {
    final res = await _api.getJson('/alert/${Uri.encodeComponent(alertId)}');
    final alert = res.data?['alert'];
    if (!res.reached || alert is! Map<String, dynamic>) return null;
    final delivery = alert['delivery'];
    final acks = alert['acks'];
    final escalation = alert['escalation'];
    final guardians = alert['guardians'];
    return AlertStatus(
      state: alert['state'] as String?,
      delivery: delivery is List ? delivery.whereType<Map<String, dynamic>>().toList() : null,
      ackCount: acks is List ? acks.length : 0,
      escalation: escalation is Map<String, dynamic> ? escalation : null,
      guardians: guardians is Map<String, dynamic> ? guardians : null,
    );
  }

  /// End a live alert (POST /alert/:id/close). Only a server-confirmed
  /// close clears the local state — a transport failure leaves the
  /// alert active rather than pretending it ended.
  Future<bool> closeAlert(String alertId) async {
    final res = await _api.postJson('/alert/${Uri.encodeComponent(alertId)}/close', {});
    return res.reached && res.data?['success'] == true;
  }

  /// One live-tracking update while an alert is active. Fire-and-
  /// forget: a failed update must never disturb the SOS screen.
  Future<void> postLocationUpdate(double lat, double lng, String? alertId) async {
    try {
      final body = <String, dynamic>{'lat': lat, 'lng': lng};
      if (alertId != null) body['alertId'] = alertId;
      await _api.postJson('/location-update', body);
    } catch (_) {
      // Best-effort by design.
    }
  }

  Future<void> persistLastAlertId(String alertId) async {
    // Secure storage: the id alone is not PII, but it rides with the
    // queued-SOS payload key and there is no reason to split stores.
    await _storage.write(key: lastAlertIdKey, value: alertId).catchError((_) {});
  }

  Future<String?> readLastAlertId() async => await _storage.read(key: lastAlertIdKey);

  Future<void> clearLastAlertId() async => await _storage.delete(key: lastAlertIdKey).catchError((_) {});
}
