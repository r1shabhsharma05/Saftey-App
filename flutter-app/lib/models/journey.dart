// Journey model + client — port of utils/journey.ts. The server is
// the source of truth: a journey object is only trusted when it has
// the full D16 shape.
class Journey {
  final String id;
  final String state; // active | arrived | cancelled
  final String userName;
  final double originLat;
  final double originLng;
  final double destLat;
  final double destLng;
  final String destLabel;
  final String expectedArrivalAt;
  final String createdAt;
  final String updatedAt;
  final double? lat;
  final double? lng;
  final String? locationAt;
  final bool overdue;
  final String? watchStatus;
  final bool? watchOverdue;
  final bool? watchDeviated;
  final bool? watchStopped;
  final double? deviationM;
  final String? checkInReason;
  final String? checkInAskedAt;
  final String? checkInDueAt;

  const Journey({
    required this.id,
    required this.state,
    required this.userName,
    required this.originLat,
    required this.originLng,
    required this.destLat,
    required this.destLng,
    required this.destLabel,
    required this.expectedArrivalAt,
    required this.createdAt,
    required this.updatedAt,
    this.lat,
    this.lng,
    this.locationAt,
    required this.overdue,
    this.watchStatus,
    this.watchOverdue,
    this.watchDeviated,
    this.watchStopped,
    this.deviationM,
    this.checkInReason,
    this.checkInAskedAt,
    this.checkInDueAt,
  });

  static bool isValid(dynamic j) {
    if (j is! Map<String, dynamic>) return false;
    final dest = j['destination'];
    return j['id'] is String &&
        (j['state'] == 'active' || j['state'] == 'arrived' || j['state'] == 'cancelled') &&
        dest is Map<String, dynamic> &&
        dest['lat'] is num &&
        dest['lng'] is num &&
        dest['label'] is String &&
        j['expectedArrivalAt'] is String &&
        j['overdue'] is bool;
  }

  factory Journey.fromJson(Map<String, dynamic> json) {
    final dest = json['destination'] as Map<String, dynamic>;
    final origin = json['origin'] as Map<String, dynamic>? ?? {};
    final watch = json['watch'] as Map<String, dynamic>?;
    final checkIn = json['checkIn'] as Map<String, dynamic>?;
    return Journey(
      id: json['id'] as String,
      state: json['state'] as String,
      userName: json['userName'] as String? ?? '',
      originLat: (origin['lat'] as num?)?.toDouble() ?? 0,
      originLng: (origin['lng'] as num?)?.toDouble() ?? 0,
      destLat: (dest['lat'] as num).toDouble(),
      destLng: (dest['lng'] as num).toDouble(),
      destLabel: dest['label'] as String,
      expectedArrivalAt: json['expectedArrivalAt'] as String,
      createdAt: json['createdAt'] as String? ?? '',
      updatedAt: json['updatedAt'] as String? ?? '',
      lat: (json['lat'] as num?)?.toDouble(),
      lng: (json['lng'] as num?)?.toDouble(),
      locationAt: json['locationAt'] as String?,
      overdue: json['overdue'] as bool,
      watchStatus: watch?['status'] as String?,
      watchOverdue: watch?['overdue'] as bool?,
      watchDeviated: watch?['deviated'] as bool?,
      watchStopped: watch?['stopped'] as bool?,
      deviationM: (watch?['deviationM'] as num?)?.toDouble(),
      checkInReason: checkIn?['reason'] as String?,
      checkInAskedAt: checkIn?['askedAt'] as String?,
      checkInDueAt: checkIn?['dueAt'] as String?,
    );
  }

  /// Whole minutes left until the ETA; negative once overdue.
  int minutesRemaining([DateTime? now]) {
    final eta = DateTime.tryParse(expectedArrivalAt);
    if (eta == null) return 0;
    return eta.difference(now ?? DateTime.now()).inMinutes;
  }

  String etaLabel() {
    final eta = DateTime.tryParse(expectedArrivalAt);
    if (eta == null) return '—';
    final h = eta.hour.toString().padLeft(2, '0');
    final m = eta.minute.toString().padLeft(2, '0');
    return '$h:$m';
  }
}

/// ETA chips offered when starting a journey (minutes) — same as Expo.
const journeyEtaOptions = [15, 25, 45, 60];

/// SharedPreferences key for the in-progress journey (id + share link).
const journeyStorageKey = 'activeJourney';
