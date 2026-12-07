// Fast location — cache-first, refine in the background. Port of
// utils/location.ts. Every caller used to await a fresh GPS fix
// before showing anything; the fix is ordering, not accuracy:
// return the cached last-known position FIRST (memory → secure
// storage 'lastCoords' → the OS last-known fix — all instant), then
// refine with a fresh fix in the background and cache it.
//
// The cache lives in flutter_secure_storage, NOT plaintext prefs: a
// last-known fix is precise PII. Persist at most once a minute, or
// sooner if the fix moved > ~50 m (keychain round-trips are not free).
import 'dart:async';
import 'dart:convert';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:geolocator/geolocator.dart';

class CachedFix {
  final double latitude;
  final double longitude;
  final DateTime timestamp;
  final double? accuracyM;

  const CachedFix({
    required this.latitude,
    required this.longitude,
    required this.timestamp,
    this.accuracyM,
  });

  int get ageMs => DateTime.now().difference(timestamp).inMilliseconds;

  Map<String, dynamic> toJson() => {
        'latitude': latitude,
        'longitude': longitude,
        'timestamp': timestamp.millisecondsSinceEpoch,
        'accuracyM': accuracyM,
      };

  factory CachedFix.fromJson(Map<String, dynamic> json) => CachedFix(
        latitude: (json['latitude'] as num).toDouble(),
        longitude: (json['longitude'] as num).toDouble(),
        timestamp: DateTime.fromMillisecondsSinceEpoch(json['timestamp'] as int? ?? 0),
        accuracyM: (json['accuracyM'] as num?)?.toDouble(),
      );
}

class LocationService {
  LocationService({FlutterSecureStorage? storage})
      : _storage = storage ?? const FlutterSecureStorage();

  final FlutterSecureStorage _storage;

  static const _cacheKey = 'lastCoords';
  static const _freshTimeout = Duration(seconds: 8);
  static const _pinMaxAge = Duration(minutes: 2);
  static const _persistMinInterval = Duration(minutes: 1);
  static const _persistMinMoveDeg = 0.00045; // ~50 m

  CachedFix? _memoryCache;
  CachedFix? _lastPersistedFix;
  DateTime _lastPersistAt = DateTime.fromMillisecondsSinceEpoch(0);
  Future<CachedFix?>? _freshInFlight;
  Future<CachedFix?>? _preciseInFlight;

  Future<void> cacheFix(CachedFix fix) async {
    _memoryCache = fix;
    final now = DateTime.now();
    final moved = _lastPersistedFix == null ||
        (fix.latitude - _lastPersistedFix!.latitude).abs() > _persistMinMoveDeg ||
        (fix.longitude - _lastPersistedFix!.longitude).abs() > _persistMinMoveDeg;
    if (!moved && now.difference(_lastPersistAt) < _persistMinInterval) return;
    _lastPersistedFix = fix;
    _lastPersistAt = now;
    await _storage.write(key: _cacheKey, value: jsonEncode(fix.toJson())).catchError((_) {});
  }

  Future<CachedFix?> readCachedFix() async {
    if (_memoryCache != null) return _memoryCache;
    try {
      final raw = await _storage.read(key: _cacheKey);
      if (raw == null) return null;
      final parsed = jsonDecode(raw) as Map<String, dynamic>;
      final fix = CachedFix.fromJson(parsed);
      _memoryCache = fix;
      return fix;
    } catch (_) {
      return null;
    }
  }

  Future<CachedFix?> getLastKnownFix() async {
    try {
      final pos = await Geolocator.getLastKnownPosition();
      if (pos == null) return null;
      final fix = CachedFix(
        latitude: pos.latitude,
        longitude: pos.longitude,
        timestamp: pos.timestamp,
        accuracyM: pos.accuracy,
      );
      _memoryCache = fix;
      return fix;
    } catch (_) {
      return null;
    }
  }

  Future<CachedFix?> _requestCurrentFix({
    required LocationAccuracy accuracy,
    required Duration timeout,
    required Future<CachedFix?>? Function() getInFlight,
    required void Function(Future<CachedFix?>?) setInFlight,
  }) {
    final active = getInFlight();
    if (active != null) return active;
    final request = () async {
      try {
        final pos = await Geolocator.getCurrentPosition(
          locationSettings: LocationSettings(accuracy: accuracy),
        ).timeout(timeout);
        final fix = CachedFix(
          latitude: pos.latitude,
          longitude: pos.longitude,
          timestamp: DateTime.now(),
          accuracyM: pos.accuracy,
        );
        await cacheFix(fix);
        return fix;
      } catch (_) {
        return null;
      }
    }();
    setInFlight(request);
    unawaited(request.whenComplete(() {
      if (getInFlight() == request) setInFlight(null);
    }));
    return request;
  }

  /// Awaited fresh fix, balanced accuracy, short timeout. Concurrent
  /// callers share one GPS request.
  Future<CachedFix?> getFreshFix({Duration timeout = _freshTimeout}) =>
      _requestCurrentFix(
        accuracy: LocationAccuracy.medium,
        timeout: timeout,
        getInFlight: () => _freshInFlight,
        setInFlight: (r) => _freshInFlight = r,
      );

  /// One-shot highest-accuracy fix for an explicit locate action.
  Future<CachedFix?> getPreciseFix({Duration timeout = const Duration(seconds: 20)}) =>
      _requestCurrentFix(
        accuracy: LocationAccuracy.best,
        timeout: timeout,
        getInFlight: () => _preciseInFlight,
        setInFlight: (r) => _preciseInFlight = r,
      );

  /// Cache-first: instant fix now, fresh fix refining behind it.
  Future<CachedFix?> getFastFix([void Function(CachedFix fix)? onFreshFix]) async {
    final cached = await readCachedFix() ?? await getLastKnownFix();
    unawaited(getFreshFix().then((fix) {
      if (fix != null) onFreshFix?.call(fix);
    }));
    return cached;
  }

  /// For guardian pins: a fix fresh enough to send as live (<= 2 min).
  /// Returns null rather than a stale pin.
  Future<CachedFix?> getLivePinFix() async {
    final cached = await readCachedFix() ?? await getLastKnownFix();
    if (cached != null && cached.ageMs <= _pinMaxAge.inMilliseconds) {
      unawaited(getFreshFix());
      return cached;
    }
    return getFreshFix();
  }

  /// Location permission state, for the caller's pre-flight UI.
  static Future<LocationPermission> permissionStatus() =>
      Geolocator.checkPermission();

  static Future<LocationPermission> requestPermission() =>
      Geolocator.requestPermission();

  static Future<bool> ensureServiceEnabled() =>
      Geolocator.isLocationServiceEnabled();
}
