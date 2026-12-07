// Safe-places + route fetching — ports of utils/safeMapPlaces.ts
// and the /route contract (Backend/routes/route.js + services/route.js).
//
// GET /safe-places/predict?lat&lng → {places, nearest, source,
// cached} — Google Places, unauthenticated, 429 when the daily
// budget is exhausted (fall through to the OSM chain, never show an
// empty "no places" state). GET /safe-places?lat&lng → Overpass
// shape {elements, cached, provider}.
// GET /route?fromLat&fromLng&toLat&toLng → {success, distanceM,
// durationS, coordinates: [[lng,lat]...], safety} — OSRM walking
// route, 25 km cap, 502 when no route exists.
import '../models/safe_place.dart';
import '../utils/format.dart';
import 'api_client.dart';

class PlacesResult {
  final List<SafePlace> places;
  final String source; // 'google-places' | 'overpass'
  final bool cached;

  const PlacesResult({required this.places, required this.source, required this.cached});
}

class RouteResult {
  /// Road distance in metres (OSRM).
  final double distanceM;

  /// Walking time in seconds (OSRM — NOT the straight-line estimate).
  final int durationS;

  /// Full GeoJSON LineString as [lng, lat] pairs.
  final List<LngLat> coordinates;

  /// Route exposure score 0–100 from the backend, if present.
  final int? safety;

  const RouteResult({
    required this.distanceM,
    required this.durationS,
    required this.coordinates,
    this.safety,
  });
}

class PlacesService {
  PlacesService({ApiClient? apiClient}) : _api = apiClient ?? ApiClient();

  final ApiClient _api;

  static const maxPlaces = 50;

  /// Live Places first, then the app's OSM proxy. Throws when both
  /// fail — the caller shows an honest error, never an empty list
  /// pretending no help is nearby.
  Future<PlacesResult> fetchSafePlaces(double lat, double lng) async {
    final query = 'lat=$lat&lng=$lng';
    final predict = await _api.getJson('/safe-places/predict?$query');
    if (predict.reached && predict.data != null) {
      final raw = predict.data!['places'];
      if (raw is List) {
        final places = _normalizePredict(raw);
        if (places.isNotEmpty) {
          return PlacesResult(
            places: places,
            source: 'google-places',
            cached: predict.data!['cached'] == true,
          );
        }
      }
    }
    final fallback = await _api.getJson('/safe-places?$query');
    if (fallback.reached && fallback.data != null) {
      final raw = fallback.data!['elements'];
      if (raw is List) {
        final places = raw
            .whereType<Map<String, dynamic>>()
            .map((e) {
              try {
                return SafePlace.fromOverpassJson(e);
              } catch (_) {
                return null;
              }
            })
            .whereType<SafePlace>()
            .take(maxPlaces)
            .toList();
        if (places.isNotEmpty) {
          final provider = fallback.data!['provider'];
          return PlacesResult(
            places: places,
            source: provider == 'google-places' ? 'google-places' : 'overpass',
            cached: fallback.data!['cached'] == true,
          );
        }
      }
    }
    throw StateError('No nearby safe places were returned');
  }

  List<SafePlace> _normalizePredict(List<dynamic> raw) {
    return raw
        .whereType<Map<String, dynamic>>()
        .map((e) {
          try {
            return SafePlace.fromPredictJson(e);
          } catch (_) {
            return null;
          }
        })
        .whereType<SafePlace>()
        .take(maxPlaces)
        .toList();
  }
}

class RouteService {
  RouteService({ApiClient? apiClient}) : _api = apiClient ?? ApiClient();

  final ApiClient _api;

  /// Walking route from the backend. Returns null on any failure —
  /// the caller shows "Route unavailable" + Retry, never a
  /// straight-line fallback (round 10 rule: a straight line is not a
  /// route and must never render as one).
  Future<RouteResult?> fetchRoute({
    required double fromLat,
    required double fromLng,
    required double toLat,
    required double toLng,
  }) async {
    final res = await _api.getJson(
      '/route?fromLat=$fromLat&fromLng=$fromLng&toLat=$toLat&toLng=$toLng',
    );
    final data = res.data;
    if (!res.reached || data == null || data['success'] != true) return null;
    final coords = data['coordinates'];
    final distanceM = (data['distanceM'] as num?)?.toDouble();
    final durationS = (data['durationS'] as num?)?.toInt();
    if (coords is! List || distanceM == null || durationS == null) return null;
    final points = <LngLat>[];
    for (final c in coords) {
      if (c is List && c.length >= 2 && c[0] is num && c[1] is num) {
        points.add(((c[0] as num).toDouble(), (c[1] as num).toDouble()));
      }
    }
    if (points.length < 2) return null;
    return RouteResult(
      distanceM: distanceM,
      durationS: durationS,
      coordinates: decimateCoordinates(points),
      safety: (data['safety'] as num?)?.toInt(),
    );
  }
}
