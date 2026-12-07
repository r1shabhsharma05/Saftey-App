// B3 battery-alert decision + queued-payload rules — the pure
// half of BatteryService, mirroring mobile-app/utils/batteryAlerts.ts
// (thresholds LOW 15 / FINAL 5 / REARM 20, same as the backend).
import 'package:flutter_test/flutter_test.dart';
import 'package:safelife/services/battery_service.dart';
import 'package:safelife/services/sos_service.dart';

void main() {
  group('decideBatteryAlert', () {
    test('unknown level never fires', () {
      expect(
        BatteryService.decideBatteryAlert(
          level: null,
          charging: false,
          alertActive: false,
          lowSent: false,
          finalSent: false,
        ),
        isNull,
      );
    });

    test('charging never warns', () {
      expect(
        BatteryService.decideBatteryAlert(
          level: 10,
          charging: true,
          alertActive: false,
          lowSent: false,
          finalSent: false,
        ),
        isNull,
      );
    });

    test('15% or below warns once per discharge cycle', () {
      expect(
        BatteryService.decideBatteryAlert(
          level: 15,
          charging: false,
          alertActive: false,
          lowSent: false,
          finalSent: false,
        ),
        BatteryAlertKind.low,
      );
      expect(
        BatteryService.decideBatteryAlert(
          level: 16,
          charging: false,
          alertActive: false,
          lowSent: false,
          finalSent: false,
        ),
        isNull,
      );
      expect(
        BatteryService.decideBatteryAlert(
          level: 10,
          charging: false,
          alertActive: false,
          lowSent: true,
          finalSent: false,
        ),
        isNull,
      );
    });

    test('while an alert is active only the 5% final burst fires', () {
      expect(
        BatteryService.decideBatteryAlert(
          level: 10,
          charging: false,
          alertActive: true,
          lowSent: false,
          finalSent: false,
        ),
        isNull,
      );
      expect(
        BatteryService.decideBatteryAlert(
          level: 5,
          charging: false,
          alertActive: true,
          lowSent: false,
          finalSent: false,
        ),
        BatteryAlertKind.finalBurst,
      );
      expect(
        BatteryService.decideBatteryAlert(
          level: 5,
          charging: false,
          alertActive: true,
          lowSent: false,
          finalSent: true,
        ),
        isNull,
      );
    });
  });

  group('buildQueuedPayload', () {
    test('truncates to the caps the server applies on receipt', () {
      final payload = BatteryService.buildQueuedPayload(
        kind: BatteryAlertKind.low,
        lat: 27.5,
        lng: 77.6,
        name: 'A' * 150,
        phone: '1' * 40,
        battery: 12,
        contacts: List.generate(
          12,
          (i) => EmergencyContact(name: 'N' * 80, phone: '9' * 30),
        ),
        alertId: 'alert-1',
      );
      expect(payload['kind'], 'low');
      expect((payload['name'] as String).length, 100);
      expect((payload['phone'] as String).length, 30);
      expect((payload['contacts'] as List).length, 10);
      final first = (payload['contacts'] as List).first as Map;
      expect((first['name'] as String).length, 60);
      expect((first['phone'] as String).length, 20);
      expect(payload['alertId'], 'alert-1');
    });
  });
}
