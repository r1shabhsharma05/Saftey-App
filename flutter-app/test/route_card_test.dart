// Unit tests for FrozenRouteCard.walkSeconds — the 80 m/min floor.
// Regression: the floor was computed in minutes, not seconds, so a
// 3.8 km route at the backend's 214 s showed as a 4-minute walk.
import 'package:flutter_test/flutter_test.dart';
import 'package:safelife/services/route_card_cache.dart';

FrozenRouteCard card({required double distanceM, required int durationS}) {
  return FrozenRouteCard(
    placeId: 'p1',
    placeName: 'Test Place',
    distanceM: distanceM,
    durationS: durationS,
    safety: 80,
    fetchedAt: DateTime.now(),
    originLat: 27.5,
    originLng: 77.6,
  );
}

void main() {
  test('3.8 km at 214 s floors to 47.5 min (2850 s)', () {
    final c = card(distanceM: 3800, durationS: 214);
    expect(c.walkSeconds, 2850);
    expect(c.walkSeconds, greaterThanOrEqualTo(47 * 60));
    expect(c.walkLabel, '48 min');
  });

  test('a slow honest duration is kept as-is', () {
    // 1 km in 3600 s is slower than the 750 s floor, so no flooring.
    expect(card(distanceM: 1000, durationS: 3600).walkSeconds, 3600);
  });

  test('a fast duration on a short hop floors up', () {
    // 100 m at 80 m/min is 75 s; a 10 s backend figure must not win.
    expect(card(distanceM: 100, durationS: 10).walkSeconds, 75);
  });
}
