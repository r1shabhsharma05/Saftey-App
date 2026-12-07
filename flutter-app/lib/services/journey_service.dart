// Journey client — port of utils/journey.ts. 30 s timeout,
// `Authorization: Bearer <Supabase access token>` on every call,
// and a `reached` flag so the caller can tell "the server answered
// but refused" apart from "the request never left the phone".
import '../models/journey.dart';
import '../utils/format.dart';
import 'api_client.dart';

class JourneyCreateResult {
  final bool reached;
  final bool success;
  final Journey? journey;
  final String? viewUrl;
  final String? error;

  const JourneyCreateResult({
    required this.reached,
    required this.success,
    this.journey,
    this.viewUrl,
    this.error,
  });
}

class JourneyService {
  JourneyService({ApiClient? apiClient}) : _api = apiClient ?? ApiClient();

  final ApiClient _api;

  Future<JourneyCreateResult> createJourney({
    required double originLat,
    required double originLng,
    required double destLat,
    required double destLng,
    required String destinationLabel,
    required int etaMinutes,
    required String userName,
    List<Map<String, String>>? contacts,
    List<LngLat>? route,
  }) async {
    const notReached = JourneyCreateResult(reached: false, success: false);
    final body = <String, dynamic>{
      'originLat': originLat,
      'originLng': originLng,
      'destLat': destLat,
      'destLng': destLng,
      'destinationLabel': destinationLabel,
      'expectedArrivalAt':
          DateTime.now().add(Duration(minutes: etaMinutes)).toIso8601String(),
      'userName': userName,
    };
    // Optional fields are added as statements, not collection-ifs:
    // the map-entry null-aware syntax guards the key, not the value.
    if (contacts != null) body['contacts'] = contacts;
    if (route != null) {
      body['route'] =
          route.map((p) => {'lat': p.$2, 'lng': p.$1}).toList();
    }
    final res = await _api.postJson('/journeys', body);
    final data = res.data;
    if (!res.reached || data == null) return notReached;
    final raw = data['journey'];
    return JourneyCreateResult(
      reached: true,
      success: data['success'] == true,
      journey: Journey.isValid(raw) ? Journey.fromJson(raw as Map<String, dynamic>) : null,
      viewUrl: data['viewUrl'] as String?,
      error: data['error'] as String?,
    );
  }

  Future<Journey?> fetchJourney(String id) async {
    final res = await _api.getJson('/journey/$id');
    final raw = res.data?['journey'];
    return Journey.isValid(raw) ? Journey.fromJson(raw as Map<String, dynamic>) : null;
  }

  Future<bool> postJourneyLocation(String id, double lat, double lng) async {
    final res = await _api.postJson('/journey/$id/location', {'lat': lat, 'lng': lng});
    return res.reached && res.data?['success'] == true;
  }

  Future<Journey?> endJourney(String id, String action) async {
    final res = await _api.postJson('/journey/$id/$action', {});
    final raw = res.data?['journey'];
    return res.data?['success'] == true && Journey.isValid(raw)
        ? Journey.fromJson(raw as Map<String, dynamic>)
        : null;
  }

  /// Answer the server's "Sab theek hai?" prompt. ok=true means "I'm
  /// OK"; ok=false escalates to the emergency contacts immediately.
  Future<bool> answerCheckIn(String id, bool ok) async {
    final res = await _api.postJson('/journey/$id/checkin', {'ok': ok});
    return res.reached && res.data?['success'] == true;
  }

  /// The share text carries the destination, the ETA in local time,
  /// and the signed link — the contact needs no app, only the link.
  /// No live coordinates in the text: the link is the live source.
  static String buildShareText(Journey journey, String? viewUrl) {
    final link = viewUrl != null
        ? '\nFollow my live trip: $viewUrl'
        : '\n(Live link unavailable — the backend has no public URL configured.)';
    return 'SafeLife — I\'m heading to ${journey.destLabel}, ETA ${journey.etaLabel()}.$link';
  }
}
