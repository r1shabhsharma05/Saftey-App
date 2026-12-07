// Pure formatting + geo math — port of utils/routeMath.ts. No Flutter
// imports, so it stays unit-testable with plain dart test.
import 'dart:math' as math;

typedef LngLat = (double lng, double lat);

/// Stride-sample a long geometry down to at most maxPoints, keeping
/// both endpoints. A 10 km walk is hundreds of points; the map draws
/// one segment per point, so decimation keeps the polyline cheap.
List<LngLat> decimateCoordinates(List<LngLat> coords, [int maxPoints = 80]) {
  if (coords.length <= maxPoints) return List.of(coords);
  final step = (coords.length - 1) / (maxPoints - 1);
  final out = <LngLat>[];
  for (var i = 0; i < maxPoints; i++) {
    out.add(coords[(i * step).round()]);
  }
  return [
    for (var i = 0; i < out.length; i++)
      if (i == 0 || out[i] != out[i - 1]) out[i],
  ];
}

/// Haversine distance in km — the same straight-line figure the
/// backend's /predict ranking uses.
double haversineKm(double lat1, double lng1, double lat2, double lng2) {
  const r = 6371.0;
  final dLat = (lat2 - lat1) * math.pi / 180;
  final dLng = (lng2 - lng1) * math.pi / 180;
  final a = math.sin(dLat / 2) * math.sin(dLat / 2) +
      math.cos(lat1 * math.pi / 180) *
          math.cos(lat2 * math.pi / 180) *
          math.sin(dLng / 2) *
          math.sin(dLng / 2);
  return 2 * r * math.asin(math.sqrt(a));
}

String formatDuration(int seconds) {
  if (seconds < 0) return '—';
  if (seconds < 60) return '< 1 min';
  final mins = (seconds / 60).round();
  if (mins < 60) return '$mins min';
  final h = mins ~/ 60;
  final m = mins % 60;
  return m == 0 ? '$h hr' : '$h hr $m min';
}

String formatRouteDistance(double meters) {
  if (meters < 0) return '—';
  return meters >= 1000 ? '${(meters / 1000).toStringAsFixed(1)} km' : '${meters.round()} m';
}

String formatDistanceKm(double? km) {
  if (km == null || !km.isFinite || km < 0) return '—';
  return km >= 10 ? '${km.toStringAsFixed(0)} km' : '${km.toStringAsFixed(1)} km';
}
