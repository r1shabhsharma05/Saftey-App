// B4 SOS→map destination consumption: requestMapAfterSos stores
// the nearest place + switches to the map tab; taking it clears it
// so a stale destination can never re-route a later visit.
import 'package:flutter_test/flutter_test.dart';
import 'package:safelife/models/safe_place.dart';
import 'package:safelife/services/app_nav.dart';

void main() {
  test('requestMapAfterSos stores the place and selects the map tab', () {
    AppNav.pendingSosDestination = null;
    AppNav.tabIndex.value = 0;
    final place = SafePlace(
      id: 'p1',
      lat: 27.5,
      lng: 77.6,
      name: 'Police Station',
      category: PlaceCategory.police,
    );
    AppNav.requestMapAfterSos(place);
    expect(AppNav.pendingSosDestination, same(place));
    expect(AppNav.tabIndex.value, 1);
  });

  test('takePendingSosDestination returns the place once, then null', () {
    final place = SafePlace(
      id: 'p1',
      lat: 27.5,
      lng: 77.6,
      name: 'Police Station',
      category: PlaceCategory.police,
    );
    AppNav.pendingSosDestination = place;
    expect(AppNav.takePendingSosDestination(), same(place));
    expect(AppNav.pendingSosDestination, isNull);
    expect(AppNav.takePendingSosDestination(), isNull);
  });
}
