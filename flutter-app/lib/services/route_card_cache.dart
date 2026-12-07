// Frozen route-to-safety card — port of the round-11 fix
// (tab-nav-round11-report-2026-12-05.md §4). Root cause, proven by
// live measurement: the card showed by-road figures from a fresh
// GET /route per load, and the backend races two OSRM hosts that
// disagree wildly for the identical pair (3.8 km vs 6.5 km for the
// same fix→SKS trip). So the card is frozen per destination in
// SharedPreferences and reused while it is <30 min old and the
// origin moved <500 m; the pick is pinned by the same entry. Walk
// time is floored at 80 m/min — a 4 km walk can never show "4 min".
// Caveat: the frozen distance may be the 3.8 km shortcut or the
// 6.5 km road route depending on the race — stable, but not
// Google-parity; a deterministic first answer needs a backend change
// (one host / prefer FOSSGIS), not made here.
import 'dart:convert';

import 'package:shared_preferences/shared_preferences.dart';

import '../models/safe_place.dart';
import '../utils/format.dart';

class FrozenRouteCard {
  final String placeId;
  final String placeName;
  final double distanceM;
  final int durationS;
  final int safety;
  final DateTime fetchedAt;
  final double originLat;
  final double originLng;

  const FrozenRouteCard({
    required this.placeId,
    required this.placeName,
    required this.distanceM,
    required this.durationS,
    required this.safety,
    required this.fetchedAt,
    required this.originLat,
    required this.originLng,
  });

  /// Walk time floored at 80 m/min — the backend's own 214 s for
  /// 3.8 km (63 km/h) must never reach the screen. Floor is in
  /// seconds: 80 m/min = 4/3 m/s, so seconds = metres * 60 / 80.
  int get walkSeconds {
    final floor = (distanceM * 60 / 80).ceil();
    return durationS < floor ? floor : durationS;
  }

  String get distanceLabel => formatRouteDistance(distanceM);
  String get walkLabel => formatDuration(walkSeconds);

  Map<String, dynamic> toJson() => {
        'placeId': placeId,
        'placeName': placeName,
        'distanceM': distanceM,
        'durationS': durationS,
        'safety': safety,
        'fetchedAt': fetchedAt.millisecondsSinceEpoch,
        'originLat': originLat,
        'originLng': originLng,
      };

  factory FrozenRouteCard.fromJson(Map<String, dynamic> json) => FrozenRouteCard(
        placeId: json['placeId'] as String,
        placeName: json['placeName'] as String,
        distanceM: (json['distanceM'] as num).toDouble(),
        durationS: json['durationS'] as int,
        safety: json['safety'] as int,
        fetchedAt: DateTime.fromMillisecondsSinceEpoch(json['fetchedAt'] as int),
        originLat: (json['originLat'] as num).toDouble(),
        originLng: (json['originLng'] as num).toDouble(),
      );
}

class RouteCardCache {
  static const _keyPrefix = 'routeCardCache:';
  static const _maxAge = Duration(minutes: 30);
  static const _maxMoveM = 500.0;

  /// The frozen entry for this destination, or null when there is
  /// none, it is stale (>30 min), or the origin moved >500 m.
  static Future<FrozenRouteCard?> read(
    SafePlace place,
    double originLat,
    double originLng,
  ) async {
    final prefs = await SharedPreferences.getInstance();
    final raw = prefs.getString('$_keyPrefix${place.id}');
    if (raw == null) return null;
    try {
      final card = FrozenRouteCard.fromJson(jsonDecode(raw) as Map<String, dynamic>);
      if (DateTime.now().difference(card.fetchedAt) > _maxAge) return null;
      final movedM =
          haversineKm(originLat, originLng, card.originLat, card.originLng) * 1000;
      if (movedM > _maxMoveM) return null;
      return card;
    } catch (_) {
      return null;
    }
  }

  static Future<void> write(
    SafePlace place,
    double originLat,
    double originLng, {
    required double distanceM,
    required int durationS,
    required int safety,
  }) async {
    final prefs = await SharedPreferences.getInstance();
    final card = FrozenRouteCard(
      placeId: place.id,
      placeName: place.name,
      distanceM: distanceM,
      durationS: durationS,
      safety: safety,
      fetchedAt: DateTime.now(),
      originLat: originLat,
      originLng: originLng,
    );
    await prefs.setString('$_keyPrefix${place.id}', jsonEncode(card.toJson()));
  }
}
