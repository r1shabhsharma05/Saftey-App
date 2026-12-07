// Battery alerts (D11) — port of mobile-app/utils/batteryAlerts.ts
// + the send/flush logic in mobile-app/app/(tabs)/index.tsx and
// Backend/routes/alerts.js POST /battery-alert.
//
// Thresholds mirror Backend/services/batteryThresholds.js exactly
// (LOW 15, FINAL 5, REARM 20); the server re-checks the kind/level
// band on receipt, this copy only decides when to attempt a send.
// Rules (same as the server): charging never warns; while an alert
// is active only the 5% final burst fires; otherwise 15% warns
// once per discharge cycle until the level climbs above REARM (a
// recharge), which re-arms the warning.
//
// A failed send queues a SHRUNK copy in secure storage (never
// plaintext prefs) and retries when connectivity returns; a stale
// warning is dropped, never sent. Battery level itself is read
// with battery_plus and stays "—" (null) when unknowable — never
// a fabricated 0%.
import 'dart:convert';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';

import 'api_client.dart';
import 'sos_service.dart';

enum BatteryAlertKind { low('low'), finalBurst('final'); const BatteryAlertKind(this.apiValue); final String apiValue; }

/// Live battery snapshot the flush freshness checks read.
class BatterySnapshot {
  const BatterySnapshot({
    required this.level,
    required this.charging,
    required this.alertActive,
    required this.alertId,
    required this.lowSent,
    required this.finalSent,
    this.lat,
    this.lng,
  });

  final int? level;
  final bool? charging;
  final bool alertActive;
  final String? alertId;
  final bool lowSent;
  final bool finalSent;
  final double? lat;
  final double? lng;
}

class BatteryService {
  BatteryService({ApiClient? apiClient, FlutterSecureStorage? storage})
      : _api = apiClient ?? ApiClient(),
        _storage = storage ?? const FlutterSecureStorage();

  final ApiClient _api;
  final FlutterSecureStorage _storage;

  static const lowThreshold = 15;
  static const finalThreshold = 5;
  static const rearmLevel = 20;

  static const pendingBatteryAlertKey = 'pendingBatteryAlert';
  static const _queueMaxAge = Duration(hours: 6);
  static const _retryBackoff = Duration(minutes: 5);

  /// Last level HomeScreen read (null = unknown). Profile shows
  /// this when known, "—" otherwise — never a fabricated number.
  static int? lastKnownLevel;
  static bool? lastKnownCharging;

  /// Firing decision — pure, mirrors batteryAlerts.ts decide().
  static BatteryAlertKind? decideBatteryAlert({
    required int? level,
    required bool? charging,
    required bool alertActive,
    required bool lowSent,
    required bool finalSent,
  }) {
    if (level == null || level < 0 || level > 100) return null;
    if (charging == true) return null;
    if (alertActive) {
      return level <= finalThreshold && !finalSent
          ? BatteryAlertKind.finalBurst
          : null;
    }
    return level <= lowThreshold && !lowSent
        ? BatteryAlertKind.low
        : null;
  }

  /// Queued copy, shrunk to the caps the server applies on receipt
  /// (same truncation as buildQueuedBatteryAlertPayload): only the
  /// fields the retry path reads or re-sends.
  static Map<String, dynamic> buildQueuedPayload({
    required BatteryAlertKind kind,
    required double lat,
    required double lng,
    required String name,
    required String phone,
    required int battery,
    required List<EmergencyContact> contacts,
    String? alertId,
  }) {
    final payload = <String, dynamic>{
      'kind': kind.apiValue,
      'lat': lat,
      'lng': lng,
      'name': name.length > 100 ? name.substring(0, 100) : name,
      'phone': phone.length > 30 ? phone.substring(0, 30) : phone,
      'battery': battery,
      'contacts': contacts.take(10).map((c) => {
            'name': c.name.length > 60 ? c.name.substring(0, 60) : c.name,
            'phone':
                c.phone.length > 20 ? c.phone.substring(0, 20) : c.phone,
          }).toList(),
    };
    if (alertId != null) payload['alertId'] = alertId;
    return payload;
  }

  Future<({bool reached, bool success})> _postOnce(
    Map<String, dynamic> payload,
  ) async {
    final res = await _api.postJson('/battery-alert', payload);
    if (!res.reached || res.data == null) {
      return (reached: false, success: false);
    }
    return (reached: true, success: res.data?['success'] == true);
  }

  Future<void> _queue(Map<String, dynamic> payload) async {
    final now = DateTime.now().millisecondsSinceEpoch;
    await _storage
        .write(
          key: pendingBatteryAlertKey,
          value: jsonEncode({
            'payload': payload,
            'queuedAt': now,
            'nextRetryAt': now,
          }),
        )
        .catchError((_) {});
  }

  Future<void> _dropQueue() async {
    await _storage.delete(key: pendingBatteryAlertKey).catchError((_) {});
  }

  /// Send one battery alert (low warning or final burst). A failure
  /// queues the shrunk copy for retry — unlike an SOS, a battery
  /// alert has no server-side retry, so the phone must re-attempt
  /// it when connectivity returns.
  Future<({bool reached, bool success})> sendBatteryAlert({
    required BatteryAlertKind kind,
    required double lat,
    required double lng,
    required String name,
    required String phone,
    required int battery,
    required List<EmergencyContact> contacts,
    String? alertId,
  }) async {
    final payload = <String, dynamic>{
      'kind': kind.apiValue,
      'lat': lat,
      'lng': lng,
      'name': name,
      'phone': phone,
      'battery': battery,
      'contacts': contacts.map((c) => c.toJson()).toList(),
      if (kind == BatteryAlertKind.finalBurst && alertId != null)
        'alertId': alertId,
    };
    final result = await _postOnce(payload);
    if (result.success) {
      await _dropQueue();
      return result;
    }
    await _queue(
      buildQueuedPayload(
        kind: kind,
        lat: lat,
        lng: lng,
        name: name,
        phone: phone,
        battery: battery,
        contacts: contacts,
        alertId: kind == BatteryAlertKind.finalBurst ? alertId : null,
      ),
    );
    return result;
  }

  /// Retry a queued battery alert when connectivity returns.
  /// Freshness is re-checked against the live snapshot before
  /// sending: a low warning whose phone has since charged, or a
  /// final burst whose alert has ended, is dropped as stale
  /// history. A still-valid failure is kept with a 5-minute
  /// backoff; anything older than 6 hours is dropped (a battery
  /// warning that old describes a dead phone). Returns the kind
  /// that was (re)sent, or null when nothing was sent.
  Future<BatteryAlertKind?> flushPendingBatteryAlert(
    BatterySnapshot snapshot, {
    bool force = false,
  }) async {
    try {
      final raw = await _storage.read(key: pendingBatteryAlertKey);
      if (raw == null) return null;
      final parsed = jsonDecode(raw) as Map<String, dynamic>?;
      if (parsed == null ||
          DateTime.now().millisecondsSinceEpoch -
                  (parsed['queuedAt'] as int? ?? 0) >
              _queueMaxAge.inMilliseconds) {
        await _dropQueue();
        return null;
      }
      if (!force &&
          DateTime.now().millisecondsSinceEpoch <
              (parsed['nextRetryAt'] as int? ?? 0)) {
        return null;
      }
      final p = parsed['payload'];
      if (p is! Map<String, dynamic>) {
        await _dropQueue();
        return null;
      }
      final kind = p['kind'] == 'final'
          ? BatteryAlertKind.finalBurst
          : p['kind'] == 'low'
              ? BatteryAlertKind.low
              : null;
      if (kind == null) {
        await _dropQueue();
        return null;
      }
      // Freshness re-check against live refs (index.tsx flush).
      if (kind == BatteryAlertKind.low) {
        if (snapshot.level == null ||
            snapshot.level! > lowThreshold ||
            snapshot.charging == true ||
            snapshot.lowSent) {
          await _dropQueue();
          return null;
        }
      } else {
        if (snapshot.level == null ||
            !snapshot.alertActive ||
            p['alertId'] != snapshot.alertId ||
            snapshot.level! > finalThreshold ||
            snapshot.finalSent) {
          await _dropQueue();
          return null;
        }
      }
      // Refresh position/battery from live refs when a fix exists;
      // otherwise keep the stored trigger-time values.
      final fresh = Map<String, dynamic>.from(p);
      if (snapshot.lat != null && snapshot.lng != null) {
        fresh['lat'] = snapshot.lat;
        fresh['lng'] = snapshot.lng;
      }
      if (snapshot.level != null) fresh['battery'] = snapshot.level;
      final result = await _postOnce(fresh);
      if (result.success) {
        await _dropQueue();
        return kind;
      }
      await _storage
          .write(
            key: pendingBatteryAlertKey,
            value: jsonEncode({
              ...parsed,
              'payload': fresh,
              'nextRetryAt': DateTime.now()
                  .add(_retryBackoff)
                  .millisecondsSinceEpoch,
            }),
          )
          .catchError((_) {});
      return null;
    } catch (_) {
      // The queue is best-effort.
      return null;
    }
  }
}
