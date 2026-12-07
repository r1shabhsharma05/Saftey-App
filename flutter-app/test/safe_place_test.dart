// Unit tests for SafePlace JSON factories — category mapping and
// the missing-coordinates guard.
import 'package:flutter_test/flutter_test.dart';
import 'package:safelife/models/safe_place.dart';

void main() {
  group('SafePlace.fromPredictJson', () {
    test('maps known categories', () {
      final place = SafePlace.fromPredictJson({
        'id': 'p1',
        'lat': 27.5,
        'lng': 77.6,
        'name': 'City Hospital',
        'category': 'hospital',
      });
      expect(place.category, PlaceCategory.hospital);
      expect(place.name, 'City Hospital');
    });

    test('falls back to type when category is other', () {
      final place = SafePlace.fromPredictJson({
        'lat': 27.5,
        'lng': 77.6,
        'category': 'other',
        'type': 'police',
      });
      expect(place.category, PlaceCategory.police);
    });

    test('fire_station type maps to other', () {
      final place = SafePlace.fromPredictJson({
        'lat': 27.5,
        'lng': 77.6,
        'category': 'other',
        'type': 'fire_station',
      });
      expect(place.category, PlaceCategory.other);
    });

    test('pharmacy type maps to other', () {
      final place = SafePlace.fromPredictJson({
        'lat': 27.5,
        'lng': 77.6,
        'category': 'other',
        'type': 'pharmacy',
      });
      expect(place.category, PlaceCategory.other);
    });

    test('missing name falls back to the category name', () {
      final place = SafePlace.fromPredictJson({
        'lat': 27.5,
        'lng': 77.6,
        'category': 'police',
      });
      expect(place.name, 'POLICE');
    });

    test('missing coordinates throw', () {
      expect(
        () => SafePlace.fromPredictJson({'name': 'Nowhere'}),
        throwsA(isA<FormatException>()),
      );
      expect(
        () => SafePlace.fromPredictJson({'lat': 27.5}),
        throwsA(isA<FormatException>()),
      );
    });
  });

  group('SafePlace.fromOverpassJson', () {
    test('amenity police / hospital map directly', () {
      final police = SafePlace.fromOverpassJson({
        'id': 1,
        'lat': 27.5,
        'lon': 77.6,
        'tags': {'name': 'Kotwali', 'amenity': 'police'},
      });
      expect(police.category, PlaceCategory.police);

      final hospital = SafePlace.fromOverpassJson({
        'id': 2,
        'lat': 27.5,
        'lon': 77.6,
        'tags': {'amenity': 'hospital'},
      });
      expect(hospital.category, PlaceCategory.hospital);
    });

    test('pharmacy amenity is a crowd place, not other', () {
      final place = SafePlace.fromOverpassJson({
        'id': 3,
        'lat': 27.5,
        'lon': 77.6,
        'tags': {'amenity': 'pharmacy'},
      });
      expect(place.category, PlaceCategory.crowd);
    });

    test('unknown amenity maps to other', () {
      final place = SafePlace.fromOverpassJson({
        'id': 4,
        'lat': 27.5,
        'lon': 77.6,
        'tags': {'amenity': 'fire_station'},
      });
      expect(place.category, PlaceCategory.other);
    });

    test('missing coordinates throw', () {
      expect(
        () => SafePlace.fromOverpassJson({'tags': {}}),
        throwsA(isA<FormatException>()),
      );
    });
  });
}
