// Unit tests for lib/utils/format.dart — pure Dart, no widgets.
import 'package:flutter_test/flutter_test.dart';
import 'package:safelife/utils/format.dart';

void main() {
  group('haversineKm', () {
    test('same point is zero', () {
      expect(haversineKm(27.5, 77.6, 27.5, 77.6), 0);
    });

    test('one degree of longitude at the equator is ~111.19 km', () {
      expect(haversineKm(0, 0, 0, 1), closeTo(111.19, 0.01));
    });

    test('one degree of latitude is ~111.19 km', () {
      expect(haversineKm(0, 0, 1, 0), closeTo(111.19, 0.01));
    });

    test('symmetric in both directions', () {
      expect(
        haversineKm(27.4924, 77.6737, 28.6139, 77.2090),
        haversineKm(28.6139, 77.2090, 27.4924, 77.6737),
      );
    });

    test('Mathura to Delhi is ~132.8 km', () {
      expect(
        haversineKm(27.4924, 77.6737, 28.6139, 77.2090),
        closeTo(132.8, 0.5),
      );
    });
  });

  group('decimateCoordinates', () {
    test('short list passes through unchanged', () {
      final coords = [(0.0, 0.0), (1.0, 1.0), (2.0, 2.0)];
      expect(decimateCoordinates(coords), coords);
    });

    test('long list caps at 80 and keeps both endpoints', () {
      final coords = List.generate(200, (i) => (i.toDouble(), i * 0.5));
      final out = decimateCoordinates(coords);
      expect(out.length, lessThanOrEqualTo(80));
      expect(out.first, coords.first);
      expect(out.last, coords.last);
    });

    test('exactly 80 points is not decimated', () {
      final coords = List.generate(80, (i) => (i.toDouble(), 0.0));
      expect(decimateCoordinates(coords).length, 80);
    });
  });

  group('formatDuration', () {
    test('negative is a dash', () => expect(formatDuration(-5), '—'));
    test('under a minute', () {
      expect(formatDuration(0), '< 1 min');
      expect(formatDuration(59), '< 1 min');
    });
    test('whole minutes round', () {
      expect(formatDuration(60), '1 min');
      expect(formatDuration(90), '2 min');
      expect(formatDuration(3540), '59 min');
    });
    test('hours', () {
      expect(formatDuration(3600), '1 hr');
      expect(formatDuration(3660), '1 hr 1 min');
      expect(formatDuration(5400), '1 hr 30 min');
    });
  });

  group('formatRouteDistance', () {
    test('negative is a dash', () => expect(formatRouteDistance(-1), '—'));
    test('metres under 1 km', () {
      expect(formatRouteDistance(0), '0 m');
      expect(formatRouteDistance(999), '999 m');
    });
    test('kilometres with one decimal', () {
      expect(formatRouteDistance(1000), '1.0 km');
      expect(formatRouteDistance(3800), '3.8 km');
    });
  });
}
