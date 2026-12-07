// Guardians + emergency-contacts client — port of
// mobile-app/utils/guardian.ts, app/(tabs)/contacts.tsx and
// Backend/routes/guardians.js.
//
// Two different lists, do not merge them:
//  - Emergency contacts live in the Supabase `emergency_contacts`
//    table (user_id, name, phone). SOS goes ONLY to the server-stored
//    subset (alerts.js filterStoredContacts), so a contact must be
//    saved here to ever receive an SOS. The Guardians tab's tick
//    controls which of them ride the SOS payload (local secure cache
//    'emergencyContacts', read by SosService at send time).
//  - The Guardian Network record is a backend /guardians row: one
//    guardian per phone, verified by a 6-digit SMS code, with an
//    on-duty toggle. There is NO delete endpoint for it — a record
//    can be left off duty, not removed (flagged, not invented).
//
// Nearby guardians come from GET /guardians/nearby, which the
// backend gates on an active alertId — the Expo client's lat/lng
// form of that call does not match the backend and is not used.
import 'api_client.dart';
import 'sos_service.dart';
import 'supabase_service.dart';

class Guardian {
  final String id;
  final String userId;
  final String name;
  final String phone;
  final String role; // family | friend | volunteer | security
  final String state; // pending | verified
  final bool available;
  final String? verifiedAt;
  final String createdAt;
  final String updatedAt;

  const Guardian({
    required this.id,
    required this.userId,
    required this.name,
    required this.phone,
    required this.role,
    required this.state,
    required this.available,
    this.verifiedAt,
    required this.createdAt,
    required this.updatedAt,
  });

  // A guardian object is only trusted when it has the full D19 shape.
  static bool isValid(dynamic g) {
    if (g is! Map<String, dynamic>) return false;
    return g['id'] is String &&
        g['userId'] is String &&
        g['name'] is String &&
        g['phone'] is String &&
        ['family', 'friend', 'volunteer', 'security'].contains(g['role']) &&
        (g['state'] == 'pending' || g['state'] == 'verified') &&
        g['available'] is bool;
  }

  factory Guardian.fromJson(Map<String, dynamic> json) => Guardian(
        id: json['id'] as String,
        userId: json['userId'] as String,
        name: json['name'] as String,
        phone: json['phone'] as String,
        role: json['role'] as String,
        state: json['state'] as String,
        available: json['available'] as bool,
        verifiedAt: json['verifiedAt'] as String?,
        createdAt: json['createdAt'] as String? ?? '',
        updatedAt: json['updatedAt'] as String? ?? '',
      );
}

class GuardianResult {
  final bool reached;
  final bool success;
  final Guardian? guardian;
  final String? error;

  const GuardianResult({required this.reached, required this.success, this.guardian, this.error});
}

class CodeRequestResult {
  final bool reached;
  final bool success;
  final bool sent;
  final String? reason;
  final String? error;

  const CodeRequestResult({
    required this.reached,
    required this.success,
    required this.sent,
    this.reason,
    this.error,
  });
}

/// A ranked nearby guardian: distanceKm + score, NEVER coordinates.
class NearbyGuardian {
  final String id;
  final String name;
  final String role;
  final bool available;
  final double distanceKm;
  final double score;

  const NearbyGuardian({
    required this.id,
    required this.name,
    required this.role,
    required this.available,
    required this.distanceKm,
    required this.score,
  });

  static bool isValid(dynamic g) {
    if (g is! Map<String, dynamic>) return false;
    return g['id'] is String &&
        g['name'] is String &&
        ['family', 'friend', 'volunteer', 'security'].contains(g['role']) &&
        g['available'] is bool &&
        g['distanceKm'] is num &&
        g['score'] is num;
  }

  factory NearbyGuardian.fromJson(Map<String, dynamic> json) => NearbyGuardian(
        id: json['id'] as String,
        name: json['name'] as String,
        role: json['role'] as String,
        available: json['available'] as bool,
        distanceKm: (json['distanceKm'] as num).toDouble(),
        score: (json['score'] as num).toDouble(),
      );
}

/// One SOS alert this guardian was notified about (D21, polled while
/// on duty). Carries the victim's pin — that is the point of accepting.
class GuardianAlert {
  final String alertId;
  final String state;
  final double? lat;
  final double? lng;
  final String? responseState;
  final double? distanceKm;
  final String? notifiedAt;

  const GuardianAlert({
    required this.alertId,
    required this.state,
    this.lat,
    this.lng,
    this.responseState,
    this.distanceKm,
    this.notifiedAt,
  });

  factory GuardianAlert.fromJson(Map<String, dynamic> json) => GuardianAlert(
        alertId: json['alertId'] as String? ?? '',
        state: json['state'] as String? ?? '',
        lat: (json['lat'] as num?)?.toDouble(),
        lng: (json['lng'] as num?)?.toDouble(),
        responseState: json['responseState'] as String?,
        distanceKm: (json['distanceKm'] as num?)?.toDouble(),
        notifiedAt: json['notifiedAt'] as String?,
      );
}

class SavedContact {
  final String id;
  final String name;
  final String phone;

  const SavedContact({required this.id, required this.name, required this.phone});
}

const guardianRoles = ['family', 'friend', 'volunteer', 'security'];
const guardianRoleLabels = {
  'family': 'Family',
  'friend': 'Friend',
  'volunteer': 'Volunteer',
  'security': 'Security guard',
};

/// Button labels for the guardian preset messages — the exact
/// text the server sends. Port of guardian.ts
/// GUARDIAN_PRESET_MESSAGES.
const guardianPresetMessages = [
  (key: 'on-my-way', label: "I'm on my way to you"),
  (key: 'almost-there', label: 'Almost there — stay where you are'),
  (key: 'calling-police', label: "I'm calling the police"),
];

class GuardiansService {
  GuardiansService({ApiClient? apiClient}) : _api = apiClient ?? ApiClient();

  final ApiClient _api;

  static const guardianStorageKey = 'guardianProfile';

  GuardianResult _toResult(Map<String, dynamic>? data, bool reached) {
    if (!reached || data == null) {
      return const GuardianResult(reached: false, success: false);
    }
    final raw = data['guardian'];
    return GuardianResult(
      reached: true,
      success: data['success'] == true,
      guardian: Guardian.isValid(raw) ? Guardian.fromJson(raw as Map<String, dynamic>) : null,
      error: data['error'] as String?,
    );
  }

  /// Register (or re-register) this user as a guardian. One guardian
  /// per phone: an existing record for the phone is returned, not
  /// duplicated. The owner id comes from the JWT, never the body.
  Future<GuardianResult> registerGuardian({
    required String name,
    required String phone,
    required String role,
  }) async {
    final res = await _api.postJson('/guardians', {'name': name, 'phone': phone, 'role': role});
    return _toResult(res.data, res.reached);
  }

  /// Ask the server to SMS the 6-digit code. `sent` is honest —
  /// false while SMS is unconfigured (the standing httpSMS blocker:
  /// a code nobody can receive must not exist). The code itself is
  /// never stored on the device and never logged.
  Future<CodeRequestResult> requestVerificationCode(String id) async {
    final res = await _api.postJson('/guardians/${Uri.encodeComponent(id)}/request-code', {});
    if (!res.reached || res.data == null) {
      return const CodeRequestResult(reached: false, success: false, sent: false);
    }
    return CodeRequestResult(
      reached: true,
      success: res.data!['success'] == true,
      sent: res.data!['sent'] == true,
      reason: res.data!['reason'] as String?,
      error: res.data!['error'] as String?,
    );
  }

  Future<GuardianResult> verifyGuardianCode(String id, String code) async {
    final res = await _api.postJson('/guardians/${Uri.encodeComponent(id)}/verify', {'code': code});
    return _toResult(res.data, res.reached);
  }

  Future<GuardianResult> setAvailability(String id, bool available) async {
    final res = await _api.postJson(
      '/guardians/${Uri.encodeComponent(id)}/availability',
      {'available': available},
    );
    return _toResult(res.data, res.reached);
  }

  Future<Guardian?> fetchGuardian(String id) async {
    final res = await _api.getJson('/guardian/${Uri.encodeComponent(id)}');
    final raw = res.data?['guardian'];
    return Guardian.isValid(raw) ? Guardian.fromJson(raw as Map<String, dynamic>) : null;
  }

  /// Ranked guardians near an ACTIVE alert's pin. Null when
  /// unreachable; the backend answers 404 for a closed / foreign /
  /// unknown alert, which reads the same as "none nearby" here.
  Future<List<NearbyGuardian>?> fetchNearbyGuardians({
    required String alertId,
    double radiusKm = 2,
    int limit = 20,
  }) async {
    final res = await _api.getJson(
      '/guardians/nearby?alertId=${Uri.encodeComponent(alertId)}&radiusKm=$radiusKm&limit=$limit',
    );
    final list = res.data?['guardians'];
    if (!res.reached || list is! List) return null;
    return list.where(NearbyGuardian.isValid).map((g) => NearbyGuardian.fromJson(g as Map<String, dynamic>)).toList();
  }

  /// Live SOS alerts this guardian was notified about, newest first.
  Future<List<GuardianAlert>?> fetchGuardianAlerts(String id, {int limit = 20}) async {
    final res = await _api.getJson('/guardians/${Uri.encodeComponent(id)}/alerts?limit=$limit');
    final list = res.data?['alerts'];
    if (!res.reached || list is! List) return null;
    return list
        .whereType<Map<String, dynamic>>()
        .map((a) {
          try {
            return GuardianAlert.fromJson(a);
          } catch (_) {
            return null;
          }
        })
        .whereType<GuardianAlert>()
        .toList();
  }

  /// Post the guardian's current pin while on duty. True only when
  /// the server accepted it.
  Future<bool> postGuardianLocation(String id, double lat, double lng) async {
    final res = await _api.postJson('/guardians/${Uri.encodeComponent(id)}/location', {'lat': lat, 'lng': lng});
    return res.reached && res.data?['success'] == true;
  }

  // --- Guardian SOS responses (D21, guardian.tsx:353-392) ---

  /// Accept an alert ("I'm coming"). True only when the server
  /// accepted it. POST /alert/:id/guardian/:gid/accept.
  Future<bool> acceptGuardianAlert(String alertId, String guardianId) async {
    final res = await _api.postJson(
      '/alert/${Uri.encodeComponent(alertId)}/guardian/${Uri.encodeComponent(guardianId)}/accept',
      {},
    );
    return res.reached && res.data?['success'] == true;
  }

  /// Decline an alert ("I can't come"). True only when the server
  /// accepted it. POST /alert/:id/guardian/:gid/decline.
  Future<bool> declineGuardianAlert(String alertId, String guardianId) async {
    final res = await _api.postJson(
      '/alert/${Uri.encodeComponent(alertId)}/guardian/${Uri.encodeComponent(guardianId)}/decline',
      {},
    );
    return res.reached && res.data?['success'] == true;
  }

  /// Post this guardian's live pin for an ACCEPTED alert, so the
  /// victim can see help coming. Accepted-only — a merely-notified
  /// guardian has not consented to share location for that alert
  /// yet. POST /alert/:id/guardian/:gid/location {lat, lng}.
  Future<bool> postGuardianAlertLocation(
    String alertId,
    String guardianId,
    double lat,
    double lng,
  ) async {
    final res = await _api.postJson(
      '/alert/${Uri.encodeComponent(alertId)}/guardian/${Uri.encodeComponent(guardianId)}/location',
      {'lat': lat, 'lng': lng},
    );
    return res.reached && res.data?['success'] == true;
  }

  /// Send one preset message to the victim of an alert.
  /// POST /alert/:id/message {sender: 'guardian', guardianId, key}.
  Future<bool> sendAlertMessage({
    required String alertId,
    required String guardianId,
    required String key,
  }) async {
    final res = await _api.postJson('/alert/${Uri.encodeComponent(alertId)}/message', {
      'sender': 'guardian',
      'guardianId': guardianId,
      'key': key,
    });
    return res.reached && res.data?['success'] == true;
  }

  // --- Emergency contacts (Supabase table, not a backend route) ---

  String? get _userId => SupabaseService.session?.user.id;

  Future<List<SavedContact>> fetchSavedContacts() async {
    final userId = _userId;
    if (userId == null) return [];
    try {
      final rows = await SupabaseService.client
          .from('emergency_contacts')
          .select('id, name, phone')
          .eq('user_id', userId);
      return (rows as List)
          .whereType<Map<String, dynamic>>()
          .map((r) => SavedContact(
                id: r['id'].toString(),
                name: r['name'] as String? ?? '',
                phone: r['phone'] as String? ?? '',
              ))
          .toList();
    } catch (_) {
      return [];
    }
  }

  /// Insert first, delete after — a failure mid-save must never leave
  /// the previously saved set gone server-side (contacts.tsx rule).
  Future<SavedContact?> addSavedContact({required String name, required String phone}) async {
    final userId = _userId;
    if (userId == null) return null;
    try {
      final row = await SupabaseService.client
          .from('emergency_contacts')
          .insert({'user_id': userId, 'name': name, 'phone': phone})
          .select('id, name, phone')
          .single();
      return SavedContact(
        id: row['id'].toString(),
        name: row['name'] as String? ?? '',
        phone: row['phone'] as String? ?? '',
      );
    } catch (_) {
      return null;
    }
  }

  Future<bool> deleteSavedContact(String id) async {
    final userId = _userId;
    if (userId == null) return false;
    try {
      await SupabaseService.client.from('emergency_contacts').delete().eq('user_id', userId).eq('id', id);
      return true;
    } catch (_) {
      return false;
    }
  }

  /// Rebuild the local SOS cache from the saved table + the ticked
  /// set: only ticked contacts ride the SOS payload. Unticked rows
  /// stay saved server-side (and stay SOS-eligible later) — the tick
  /// is a send-time choice, not a delete.
  Future<void> syncSosCache(List<SavedContact> saved, Set<String> tickedIds) async {
    final picked = saved
        .where((c) => tickedIds.contains(c.id))
        .map((c) => EmergencyContact(name: c.name, phone: c.phone))
        .toList();
    await SosService().writeEmergencyContactsCache(picked);
  }
}
