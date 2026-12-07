// Home tab — port of mobile-app/app/(tabs)/index.tsx (TacticalDashboard).
//
// Layout, in order: header + status pill, intro, guardian badge, SOS
// banner / queued-SOS pill, SOS button, live-location card, quick
// actions, JourneyCard, guardian card, Route-to-safety card, police
// nearby, nearby safe hubs.
//
// GPS is cache-first: getFastFix returns the cached fix instantly
// and refines in the background; the screen never blocks on a fresh
// fix, and SOS fires on the cached fix (with its age stamp) in 1–2 s.
//
// Home and map agree on nearest place / name / distance because both
// read the same PlacesService (predict first, OSM fallback) and the
// same fetch-time distanceKm annotation — never a per-render live
// haversine, which drifted as GPS settled (round-10 rule).
//
// Battery is "—" when unknown, never a fabricated 0%:
// battery_plus reads the real level; a device that cannot report
// one leaves the level null and the SOS payload says "Unknown".
//
// Voice / shake triggers are NOT in this build (no speech or
// accelerometer trigger ported yet) — the SOS button is the trigger,
// and the status line under it says so instead of faking a
// listening state.
import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;

import 'package:battery_plus/battery_plus.dart';
import 'package:flutter/material.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:geolocator/geolocator.dart';
import 'package:share_plus/share_plus.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:url_launcher/url_launcher.dart';

import '../models/journey.dart';
import '../models/safe_place.dart';
import '../services/app_nav.dart';
import '../services/battery_service.dart';
import '../services/guardians_service.dart';
import '../services/journey_service.dart';
import '../services/location_service.dart';
import '../services/places_service.dart';
import '../services/recording_service.dart';
import '../services/route_card_cache.dart';
import '../services/sos_service.dart';
import '../services/supabase_service.dart';
import '../theme.dart';
import '../utils/format.dart';
import '../widgets/journey_card.dart';
import '../widgets/sos_dialog.dart';

// Places cache: a fresh entry for this fix is reused, so predict is
// bought at most once per 5 min per fix (backend quota ~100/day).
const _placesCacheTtl = Duration(minutes: 5);
const _placesCacheMaxDistM = 5000.0;

class _Banner {
  final String kind; // success | error
  final String text;
  const _Banner(this.kind, this.text);
}

class HomeScreen extends StatefulWidget {
  const HomeScreen({super.key});

  @override
  State<HomeScreen> createState() => _HomeScreenState();
}

class _HomeScreenState extends State<HomeScreen> {
  final _location = LocationService();
  final _placesService = PlacesService();
  final _routeService = RouteService();
  final _journeyService = JourneyService();
  final _sos = SosService();
  final _battery = BatteryService();
  final _guardians = GuardiansService();
  final RecordingService _recording = StubRecordingService();

  // Battery (D11): level/charging from battery_plus, re-read on
  // state change + every minute (battery_plus has no level stream).
  int? _batteryLevel;
  bool? _batteryCharging;
  bool _lowBatterySent = false;
  String? _finalBurstSentFor;
  StreamSubscription<BatteryState>? _batteryStateSub;
  Timer? _batteryPollTimer;

  CachedFix? _fix;
  bool _isMoving = false;
  String? _locationError;

  List<SafePlace> _places = [];
  String _placesState = 'loading'; // loading | ready | empty | error
  DateTime? _placesFetchedAt;
  double? _placesLat;
  double? _placesLng;

  FrozenRouteCard? _frozenCard;
  RouteResult? _liveRoute;
  String _routeState = 'idle'; // idle | loading | ready | error
  String _routeKey = '';
  bool _routeInFlight = false;

  Journey? _journey;
  String? _journeyViewUrl;
  double? _journeyDistanceM;
  bool _journeyBusy = false;
  bool _checkInBusy = false;

  bool _alertActive = false;
  String? _alertId;
  List<Map<String, dynamic>>? _receipts;
  int _ackCount = 0;
  Map<String, dynamic>? _escalation;

  bool _queuedSos = false;
  bool _sosInFlight = false;
  (int, int)? _sosAttempt;

  _Banner? _banner;
  Timer? _bannerTimer;

  Guardian? _guardian;
  String _userName = 'Unknown User';
  String _userPhone = 'Not Provided';

  StreamSubscription<Position>? _posSub;
  Timer? _alertPoll;
  Timer? _journeyPoll;
  ({double lat, double lng, DateTime at})? _lastAlertTrack;
  ({double lat, double lng, DateTime at})? _lastJourneyTrack;

  @override
  void initState() {
    super.initState();
    _init();
  }

  @override
  void dispose() {
    _posSub?.cancel();
    _alertPoll?.cancel();
    _journeyPoll?.cancel();
    _bannerTimer?.cancel();
    _batteryStateSub?.cancel();
    _batteryPollTimer?.cancel();
    super.dispose();
  }

  Future<void> _init() async {
    final meta = SupabaseService.session?.user.userMetadata;
    if (meta != null) {
      _userName = (meta['full_name'] as String?)?.trim().isNotEmpty == true
          ? meta['full_name'] as String
          : 'Unknown User';
      _userPhone = (meta['phone'] as String?)?.trim().isNotEmpty == true
          ? meta['phone'] as String
          : 'Not Provided';
    }
    unawaited(_restoreJourney());
    unawaited(_restoreAlert());
    unawaited(_restoreGuardian());
    unawaited(_initBattery());
    // A queued SOS auto-sends on launch, with backoff.
    if (await _sos.hasQueuedSos()) {
      if (mounted) setState(() => _queuedSos = true);
      final result = await _sos.flushPendingSos();
      if (result != null && mounted) _applyFlushedSos(result);
    }
    await _startLocation();
  }

  // --- Battery alerts (D11, index.tsx:493-524 + 1120-1200) ---

  Future<void> _initBattery() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      // A low warning already sent this discharge cycle only counts
      // while the level is still at/below REARM (index.tsx:523) —
      // a recharge above 20% re-arms the warning.
      _lowBatterySent = prefs.getString('batteryLowAlertSent') == '1';
    } catch (_) {
      // Best-effort restore; a lost flag only re-warns once.
    }
    try {
      _batteryStateSub = Battery().onBatteryStateChanged.listen(
        (_) => unawaited(_readBattery()),
        onError: (_) {},
      );
    } catch (_) {
      // No state stream on this platform — the periodic read below
      // still runs.
    }
    await _readBattery();
    _batteryPollTimer =
        Timer.periodic(const Duration(minutes: 1), (_) => unawaited(_readBattery()));
  }

  /// One battery read: level + charging state, then the D11 firing
  /// check and a queued-alert flush. Unknown stays null — a level
  /// the OS cannot report is never rendered as 0%.
  Future<void> _readBattery() async {
    int? level;
    bool? charging;
    try {
      final raw = await Battery().batteryLevel;
      level = raw >= 0 ? raw : null;
      final state = await Battery().batteryState;
      charging = switch (state) {
        BatteryState.charging || BatteryState.full => true,
        BatteryState.discharging => false,
        _ => null,
      };
    } catch (_) {
      // battery_plus unavailable on this platform (e.g. web) —
      // level stays unknown, never fabricated.
      return;
    }
    BatteryService.lastKnownLevel = level;
    BatteryService.lastKnownCharging = charging;
    if (!mounted) return;
    setState(() {
      _batteryLevel = level;
      _batteryCharging = charging;
    });
    if (level != null && level > BatteryService.rearmLevel && _lowBatterySent) {
      // Recharge above REARM ends the discharge cycle: re-arm.
      _lowBatterySent = false;
      unawaited(SharedPreferences.getInstance().then(
        (p) => p.remove('batteryLowAlertSent'),
      ));
    }
    unawaited(_flushBatteryQueue());
    await _maybeSendBatteryAlert();
  }

  BatterySnapshot _batterySnapshot() => BatterySnapshot(
        level: _batteryLevel,
        charging: _batteryCharging,
        alertActive: _alertActive,
        alertId: _alertId,
        lowSent: _lowBatterySent,
        finalSent: _finalBurstSentFor == _alertId,
        lat: _fix?.latitude,
        lng: _fix?.longitude,
      );

  Future<void> _flushBatteryQueue() async {
    final sent = await _battery.flushPendingBatteryAlert(_batterySnapshot());
    if (!mounted || sent == null) return;
    if (sent == BatteryAlertKind.low) {
      _lowBatterySent = true;
      unawaited(SharedPreferences.getInstance().then(
        (p) => p.setString('batteryLowAlertSent', '1'),
      ));
    } else {
      setState(() => _finalBurstSentFor = _alertId);
    }
  }

  Future<void> _maybeSendBatteryAlert() async {
    final kind = BatteryService.decideBatteryAlert(
      level: _batteryLevel,
      charging: _batteryCharging,
      alertActive: _alertActive,
      lowSent: _lowBatterySent,
      finalSent: _finalBurstSentFor == _alertId,
    );
    if (kind == null) return;
    final fix = _fix;
    // No fix yet: Expo returns without sending (lat/lng Loading).
    if (fix == null) return;
    final result = await _battery.sendBatteryAlert(
      kind: kind,
      lat: fix.latitude,
      lng: fix.longitude,
      name: _userName,
      phone: _userPhone,
      battery: _batteryLevel!,
      contacts: await _sos.readEmergencyContacts(),
      alertId: _alertId,
    );
    if (!mounted) return;
    if (result.success) {
      if (kind == BatteryAlertKind.low) {
        _lowBatterySent = true;
        unawaited(SharedPreferences.getInstance().then(
          (p) => p.setString('batteryLowAlertSent', '1'),
        ));
        _showBanner('success',
            'Low-battery alert sent to your emergency contacts with your last location.');
      } else {
        setState(() => _finalBurstSentFor = _alertId);
      }
    } else if (kind == BatteryAlertKind.low) {
      // Queued by the service; it retries when the network returns.
      _showBanner('error',
          'Low-battery alert could not be delivered — it is queued and will retry when the network returns.');
    }
  }

  Future<void> _restoreJourney() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      final raw = prefs.getString(journeyStorageKey);
      if (raw == null) return;
      final stored = jsonDecode(raw) as Map<String, dynamic>?;
      final id = stored?['id'] as String?;
      if (id == null) return;
      final journey = await _journeyService.fetchJourney(id);
      if (!mounted) return;
      if (journey != null && journey.state == 'active') {
        setState(() {
          _journey = journey;
          _journeyViewUrl = stored?['viewUrl'] as String?;
        });
        _startJourneyPoll();
      } else {
        await prefs.remove(journeyStorageKey);
      }
    } catch (_) {
      // Restore is best-effort.
    }
  }

  Future<void> _restoreAlert() async {
    try {
      final id = await _sos.readLastAlertId();
      if (id == null) return;
      final status = await _sos.fetchAlertStatus(id);
      if (!mounted) return;
      // Only a live alert restores the panel — a closed one stays closed.
      if (status != null && status.state != null && status.state != 'closed') {
        setState(() {
          _alertActive = true;
          _alertId = id;
          _receipts = status.delivery;
          _ackCount = status.ackCount;
          _escalation = status.escalation;
        });
        _startAlertPoll();
      } else {
        await _sos.clearLastAlertId();
      }
    } catch (_) {
      // Best-effort.
    }
  }

  Future<void> _restoreGuardian() async {
    try {
      final raw = await const FlutterSecureStorage().read(key: GuardiansService.guardianStorageKey);
      if (raw == null) return;
      final stored = jsonDecode(raw) as Map<String, dynamic>?;
      final id = stored?['id'] as String?;
      if (id == null) return;
      final guardian = await _guardians.fetchGuardian(id);
      if (mounted && guardian != null) setState(() => _guardian = guardian);
    } catch (_) {
      // Best-effort.
    }
  }

  Future<void> _startLocation() async {
    final permission = await LocationService.requestPermission().catchError((_) => LocationPermission.denied);
    if (permission == LocationPermission.deniedForever) {
      if (mounted) {
        setState(() => _locationError =
            'Location permission is permanently off. Enable it for SafeLife in Settings to use SOS.');
      }
      return;
    }
    if (permission == LocationPermission.denied) {
      if (mounted) {
        setState(() => _locationError =
            'Location permission is off. SafeLife needs your location for SOS alerts and nearby safe places.');
      }
      return;
    }
    if (mounted) setState(() => _locationError = null);
    // Cache-first: instant fix now, fresh fix refining behind it.
    final cached = await _location.getFastFix((fresh) => _applyFix(fresh, null));
    if (cached != null) _applyFix(cached, null);
    // Live watch — 10 s / 50 m cadence, same as Expo.
    try {
      _posSub = Geolocator.getPositionStream(
        locationSettings: LocationSettings(
          accuracy: LocationAccuracy.medium,
          distanceFilter: 50,
        ),
      ).listen(
        (pos) => _applyFix(
          CachedFix(
            latitude: pos.latitude,
            longitude: pos.longitude,
            timestamp: pos.timestamp,
            accuracyM: pos.accuracy,
          ),
          pos.speed,
        ),
        onError: (_) {},
      );
    } catch (_) {
      // Watch failure leaves the cached fix on screen; SOS still works.
    }
  }

  void _applyFix(CachedFix fix, double? speed) {
    if (!mounted) return;
    final moved = _fix == null ||
        haversineKm(_fix!.latitude, _fix!.longitude, fix.latitude, fix.longitude) * 1000 > 1;
    setState(() {
      _fix = fix;
      _isMoving = speed != null && speed > 0.5;
    });
    if (moved) {
      unawaited(_maybeFetchPlaces());
      unawaited(_maybeLoadRoute());
    }
    _trackAlert(fix);
    _trackJourney(fix);
  }

  Future<void> _maybeFetchPlaces() async {
    final fix = _fix;
    if (fix == null) return;
    if (_placesFetchedAt != null &&
        _placesLat != null &&
        _placesLng != null &&
        DateTime.now().difference(_placesFetchedAt!) < _placesCacheTtl &&
        haversineKm(_placesLat!, _placesLng!, fix.latitude, fix.longitude) * 1000 <= _placesCacheMaxDistM) {
      return;
    }
    try {
      final result = await _placesService.fetchSafePlaces(fix.latitude, fix.longitude);
      if (!mounted) return;
      setState(() {
        _places = result.places;
        _placesState = result.places.isEmpty ? 'empty' : 'ready';
        _placesFetchedAt = DateTime.now();
        _placesLat = fix.latitude;
        _placesLng = fix.longitude;
      });
      unawaited(_maybeLoadRoute());
    } catch (_) {
      if (!mounted) return;
      setState(() => _placesState = _places.isEmpty ? 'error' : 'ready');
    }
  }

  // Ranked places — port of rankSafePlaces (utils/escapeLogic.ts):
  // sort on the stored fetch-time distanceKm when present (never a
  // per-render live haversine — GPS jitter re-sorted rows under the
  // user's finger), perceived distance weighted by category.
  List<SafePlace> _rankedPlaces() {
    final fix = _fix;
    if (fix == null) return [];
    final usable = _places.where((p) => p.lat.isFinite && p.lng.isFinite).toList();
    final scored = usable.map((place) {
      final distanceM = place.distanceKm != null && place.distanceKm!.isFinite
          ? place.distanceKm! * 1000
          : haversineKm(fix.latitude, fix.longitude, place.lat, place.lng) * 1000;
      var perceived = distanceM;
      switch (place.category) {
        case PlaceCategory.police:
          perceived *= 0.6;
        case PlaceCategory.university:
          perceived *= 0.65;
        case PlaceCategory.hospital:
          perceived *= 0.7;
        case PlaceCategory.hostel:
          perceived *= 0.8;
        case PlaceCategory.crowd:
          perceived *= 0.9;
        case PlaceCategory.other:
          break;
      }
      return (place: place, score: perceived);
    }).toList();
    scored.sort((a, b) => a.score.compareTo(b.score));
    return scored.map((e) => e.place).toList();
  }

  // The route target is the nearest-best safe place. Round 11: the
  // pick is pinned by the frozen card while it is fresh — the
  // perceived-distance margin between the top two is ~180 m, so any
  // re-annotation flips the winner without a pin.
  SafePlace? _routePlace(List<SafePlace> ranked) {
    if (ranked.isEmpty) return null;
    final pinned = _frozenCard;
    final fix = _fix;
    if (pinned != null && fix != null) {
      final fresh = DateTime.now().difference(pinned.fetchedAt) < const Duration(minutes: 30) &&
          haversineKm(fix.latitude, fix.longitude, pinned.originLat, pinned.originLng) * 1000 <= 500;
      if (fresh) {
        final match = ranked.where((p) => p.id == pinned.placeId).firstOrNull;
        if (match != null) return match;
      }
    }
    return ranked.first;
  }

  Future<void> _maybeLoadRoute({bool force = false}) async {
    final fix = _fix;
    if (fix == null) return;
    final place = _routePlace(_rankedPlaces());
    if (place == null) {
      if (mounted) setState(() => _routeState = 'idle');
      return;
    }
    final key = '${place.id}|${fix.latitude.toStringAsFixed(3)},${fix.longitude.toStringAsFixed(3)}';
    if (!force && key == _routeKey && (_liveRoute != null || _routeInFlight)) return;
    _routeKey = key;
    // Frozen card first — same destination, same figures, no fresh
    // /route coin toss (the backend races two OSRM hosts that
    // disagree for identical coords).
    final frozen = await RouteCardCache.read(place, fix.latitude, fix.longitude);
    if (!mounted) return;
    if (frozen != null) {
      setState(() {
        _frozenCard = frozen;
        _liveRoute = null;
        _routeState = 'ready';
      });
      return;
    }
    _routeInFlight = true;
    if (mounted) setState(() => _routeState = 'loading');
    final route = await _routeService.fetchRoute(
      fromLat: double.parse(fix.latitude.toStringAsFixed(3)),
      fromLng: double.parse(fix.longitude.toStringAsFixed(3)),
      toLat: place.lat,
      toLng: place.lng,
    );
    _routeInFlight = false;
    if (!mounted) return;
    if (route == null) {
      setState(() {
        _liveRoute = null;
        _routeState = 'error';
      });
      return;
    }
    // Walk floor: 80 m/min — a /route answer faster than this is not
    // a walk, so the displayed time is never faster than the distance
    // allows. The cache write stores the floored figure.
    final durationS = math.max(route.durationS, (route.distanceM / 80).ceil() * 60);
    await RouteCardCache.write(
      place,
      fix.latitude,
      fix.longitude,
      distanceM: route.distanceM,
      durationS: durationS,
      safety: route.safety ?? 0,
    );
    final card = await RouteCardCache.read(place, fix.latitude, fix.longitude);
    if (!mounted) return;
    setState(() {
      _frozenCard = card;
      _liveRoute = route;
      _routeState = 'ready';
    });
  }

  // --- SOS ---

  String get _nearestStationName {
    final police = _rankedPlaces().where((p) => p.category == PlaceCategory.police).firstOrNull;
    return police?.name ?? 'Searching...';
  }

  Future<void> _handleSosPress() async {
    if (_sosInFlight) return;
    final contacts = await _sos.readEmergencyContacts();
    if (!mounted) return;
    final confirmed = await SosDialog.show(context, contacts);
    if (!confirmed) return;
    await _sendSos();
  }

  Future<void> _sendSos() async {
    final fix = _fix;
    if (fix == null) {
      _showBanner('error',
          'No location fix yet — SafeLife needs your GPS position for an SOS. Enable GPS / location permission and try again.');
      return;
    }
    if (_sosInFlight) return;
    _sosInFlight = true;
    setState(() {});
    final payload = SosService.buildPayload(
      lat: fix.latitude,
      lng: fix.longitude,
      locationAgeMs: fix.ageMs,
      name: _userName,
      phone: _userPhone,
      batteryKnown: _batteryLevel != null,
      batteryLevel: _batteryLevel ?? 0,
      isMoving: _isMoving,
      nearestStation: _nearestStationName == 'Searching...' ? 'Searching nearest station...' : _nearestStationName,
      contacts: await _sos.readEmergencyContacts(),
    );
    try {
      final result = await _sos.postAlertWithRetry(
        payload,
        onAttempt: (attempt, total) {
          if (mounted) setState(() => _sosAttempt = (attempt, total));
        },
      );
      if (!mounted) return;
      setState(() => _sosAttempt = null);
      if (result.reached) {
        // The server owns this alert now — never queue a reached alert.
        if (result.alertId != null) {
          await _sos.persistLastAlertId(result.alertId!);
          setState(() {
            _alertActive = true;
            _alertId = result.alertId;
            _receipts = result.delivery;
          });
          _startAlertPoll();
          // Recording hooks start only once the SOS has REACHED the
          // server: a never-reached SOS has no alert to attach
          // evidence to. (Stub — records nothing yet.)
          unawaited(_recording.start(result.alertId!));
          // A reached SOS is server-owned — drop any queued copy.
          await _sos.clearQueuedSos();
          setState(() => _queuedSos = false);
        }
        if (result.success) {
          _showBanner('success', 'SOS delivered — your emergency contacts and nearby guardians have been alerted.');
          // SOS→map flow: the map opens showing the nearest safe place.
          final nearest = _rankedPlaces().firstOrNull;
          if (nearest != null) AppNav.requestMapAfterSos(nearest);
        } else {
          _showBanner(
            'error',
            result.retryQueued
                ? 'SOS reached SafeLife but delivery failed — the server will keep retrying it. Send it by SMS now if you need another channel.'
                : 'SOS reached SafeLife but could not be delivered, and automatic retry is not configured — tap SOS again, or send it by SMS now.',
          );
        }
      } else {
        // Never reached the server — the only case the local queue is for.
        await _sos.queueSos(payload);
        setState(() => _queuedSos = true);
        _showBanner('error',
            'SOS could not be delivered — the connection failed. It is queued and will auto-send when the network returns, or send it by SMS now.');
      }
    } finally {
      _sosInFlight = false;
      if (mounted) setState(() {});
    }
  }

  void _applyFlushedSos(SosResult result) {
    if (result.reached && result.alertId != null) {
      setState(() {
        _alertActive = true;
        _alertId = result.alertId;
        _receipts = result.delivery;
        _queuedSos = false;
      });
      _startAlertPoll();
      unawaited(_sos.persistLastAlertId(result.alertId!));
      if (result.success) {
        _showBanner('success', 'Queued SOS delivered — your earlier alert just reached SafeLife.');
      } else if (result.retryQueued) {
        _showBanner('error', 'Queued SOS reached SafeLife but delivery failed — the server will keep retrying it.');
      } else {
        _showBanner('error',
            'Queued SOS reached SafeLife but could not be delivered, and automatic retry is not configured — tap SOS again if you are still in danger.');
      }
    } else {
      setState(() => _queuedSos = true);
    }
  }

  Future<void> _stopAlert() async {
    final id = _alertId;
    if (id == null) return;
    final closed = await _sos.closeAlert(id);
    if (!mounted) return;
    if (!closed) {
      _showBanner('error', 'Could not reach SafeLife to end the alert — it is still active. Try again.');
      return;
    }
    await _recording.stop();
    await _sos.clearLastAlertId();
    _alertPoll?.cancel();
    setState(() {
      _alertActive = false;
      _alertId = null;
      _receipts = null;
      _ackCount = 0;
      _escalation = null;
    });
    _showBanner('success', 'Alert ended — stay safe.');
  }

  void _startAlertPoll() {
    _alertPoll?.cancel();
    _alertPoll = Timer.periodic(const Duration(seconds: 30), (_) async {
      final id = _alertId;
      if (id == null) return;
      final status = await _sos.fetchAlertStatus(id);
      if (!mounted || status == null) return;
      // A server-side closed state clears the panel: the alert ended
      // elsewhere and must not keep offering Stop for a dead alert.
      if (status.state == 'closed') {
        await _recording.stop();
        await _sos.clearLastAlertId();
        setState(() {
          _alertActive = false;
          _alertId = null;
          _receipts = null;
        });
        return;
      }
      setState(() {
        _receipts = status.delivery;
        _ackCount = status.ackCount;
        _escalation = status.escalation;
      });
    });
  }

  // Live tracking while an alert is active: an update whenever the
  // user has moved ≥25 m and ≥30 s have passed since the last one.
  // The first fix after activation only seeds the baseline — /alert
  // already delivered that position.
  void _trackAlert(CachedFix fix) {
    if (!_alertActive) {
      _lastAlertTrack = null;
      return;
    }
    final last = _lastAlertTrack;
    final now = DateTime.now();
    if (last == null) {
      _lastAlertTrack = (lat: fix.latitude, lng: fix.longitude, at: now);
      return;
    }
    if (now.difference(last.at) < const Duration(seconds: 30)) return;
    if (haversineKm(last.lat, last.lng, fix.latitude, fix.longitude) * 1000 < 25) return;
    _lastAlertTrack = (lat: fix.latitude, lng: fix.longitude, at: now);
    unawaited(_sos.postLocationUpdate(fix.latitude, fix.longitude, _alertId));
  }

  // --- Journey ---

  Future<void> _startJourney(SafePlace place, int etaMinutes) async {
    if (_journeyBusy) return;
    final fix = _fix;
    if (fix == null) {
      _showBanner('error', 'No location fix yet — SafeLife needs your GPS position to start a journey.');
      return;
    }
    setState(() => _journeyBusy = true);
    try {
      final contacts = await _sos.readEmergencyContacts();
      final liveRoute = _liveRoute;
      final routePlace = _routePlace(_rankedPlaces());
      final route = liveRoute != null && routePlace?.id == place.id && liveRoute.coordinates.length >= 2
          ? liveRoute.coordinates
          : null;
      final result = await _journeyService.createJourney(
        originLat: fix.latitude,
        originLng: fix.longitude,
        destLat: place.lat,
        destLng: place.lng,
        destinationLabel: place.name,
        etaMinutes: etaMinutes,
        userName: _userName,
        contacts: contacts.map((c) => {'phone': c.phone}).toList(),
        route: route,
      );
      if (!mounted) return;
      if (!result.reached) {
        _showBanner('error', 'Journey could not be started — the connection failed. Try again when the network returns.');
        return;
      }
      if (!result.success || result.journey == null) {
        _showBanner('error',
            'Journey could not be started — SafeLife refused the trip${result.error != null ? ' (${result.error})' : ''}. Check the destination and try again.');
        return;
      }
      final journey = result.journey!;
      setState(() {
        _journey = journey;
        _journeyViewUrl = result.viewUrl;
        _journeyDistanceM = haversineKm(fix.latitude, fix.longitude, place.lat, place.lng) * 1000;
      });
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString(
        journeyStorageKey,
        jsonEncode({'id': journey.id, 'viewUrl': result.viewUrl}),
      );
      _startJourneyPoll();
      _showBanner('success', 'Journey started — heading to ${place.name}. Share the link so your contacts can follow you.');
    } catch (_) {
      if (mounted) _showBanner('error', 'Journey could not be started — something went wrong. Try again.');
    } finally {
      if (mounted) setState(() => _journeyBusy = false);
    }
  }

  void _startJourneyPoll() {
    _journeyPoll?.cancel();
    _journeyPoll = Timer.periodic(const Duration(seconds: 30), (_) async {
      final journey = _journey;
      if (journey == null) return;
      final live = await _journeyService.fetchJourney(journey.id);
      if (!mounted || live == null) return;
      if (live.state != 'active') {
        await _clearJourney(persisted: true);
        _showBanner('success', 'Your journey ended.');
        return;
      }
      final fix = _fix;
      setState(() {
        _journey = live;
        if (fix != null) {
          _journeyDistanceM = haversineKm(fix.latitude, fix.longitude, live.destLat, live.destLng) * 1000;
        }
      });
    });
  }

  void _trackJourney(CachedFix fix) {
    final journey = _journey;
    if (journey == null || journey.state != 'active') {
      _lastJourneyTrack = null;
      return;
    }
    if (mounted) {
      setState(() {
        _journeyDistanceM =
            haversineKm(fix.latitude, fix.longitude, journey.destLat, journey.destLng) * 1000;
      });
    }
    final last = _lastJourneyTrack;
    final now = DateTime.now();
    if (last == null) {
      _lastJourneyTrack = (lat: fix.latitude, lng: fix.longitude, at: now);
      return;
    }
    if (now.difference(last.at) < const Duration(seconds: 30)) return;
    if (haversineKm(last.lat, last.lng, fix.latitude, fix.longitude) * 1000 < 25) return;
    _lastJourneyTrack = (lat: fix.latitude, lng: fix.longitude, at: now);
    unawaited(_journeyService.postJourneyLocation(journey.id, fix.latitude, fix.longitude));
  }

  Future<void> _answerCheckIn(bool ok) async {
    final journey = _journey;
    if (journey == null || _checkInBusy || journey.checkInReason == null) return;
    setState(() => _checkInBusy = true);
    try {
      final answered = await _journeyService.answerCheckIn(journey.id, ok);
      if (!mounted) return;
      if (!answered) {
        _showBanner('error', 'Could not send your answer — try again.');
        return;
      }
      final live = await _journeyService.fetchJourney(journey.id);
      if (mounted && live != null) setState(() => _journey = live);
      _showBanner(
        'success',
        ok ? 'Got it — stay safe.' : 'Help is on the way — your emergency contacts have been alerted.',
      );
    } finally {
      if (mounted) setState(() => _checkInBusy = false);
    }
  }

  Future<void> _endJourney(String action) async {
    final journey = _journey;
    if (journey == null || _journeyBusy) return;
    setState(() => _journeyBusy = true);
    try {
      final finished = await _journeyService.endJourney(journey.id, action);
      if (!mounted) return;
      if (finished == null) {
        _showBanner('error', 'Could not reach SafeLife to end the journey — it is still active. Try again.');
        return;
      }
      await _clearJourney(persisted: true);
      _showBanner(
        'success',
        action == 'arrived' ? 'Journey complete — you arrived safely.' : 'Journey cancelled.',
      );
    } finally {
      if (mounted) setState(() => _journeyBusy = false);
    }
  }

  Future<void> _clearJourney({bool persisted = false}) async {
    _journeyPoll?.cancel();
    if (persisted) {
      final prefs = await SharedPreferences.getInstance();
      await prefs.remove(journeyStorageKey);
    }
    if (mounted) {
      setState(() {
        _journey = null;
        _journeyViewUrl = null;
        _journeyDistanceM = null;
      });
    }
    _lastJourneyTrack = null;
  }

  Future<void> _shareJourney() async {
    final journey = _journey;
    if (journey == null) return;
    try {
      await SharePlus.instance.share(
          ShareParams(text: JourneyService.buildShareText(journey, _journeyViewUrl)));
    } catch (_) {
      // Dismissed.
    }
  }

  // --- Quick actions ---

  static String _directionsUrl(SafePlace place) =>
      'https://www.google.com/maps/dir/?api=1&destination=${place.lat},${place.lng}';

  Future<void> _openDirections(SafePlace place) async {
    final uri = Uri.parse(_directionsUrl(place));
    if (!await launchUrl(uri, mode: LaunchMode.externalApplication)) {
      _showBanner('error', 'Could not open Google Maps for directions.');
    }
  }

  Future<void> _callEmergency() async {
    final uri = Uri(scheme: 'tel', path: '112');
    try {
      if (await canLaunchUrl(uri)) {
        await launchUrl(uri);
      } else {
        _showBanner('error', 'Calling is not available here — dial 112 directly.');
      }
    } catch (_) {
      _showBanner('error', 'Could not open the dialer — dial 112 directly.');
    }
  }

  Future<void> _shareLocation() async {
    final fix = _fix;
    if (fix == null) {
      _showBanner('error', 'Waiting for a GPS fix before sharing your location.');
      return;
    }
    try {
      await SharePlus.instance.share(ShareParams(
          text: 'SafeLife — my live location: https://maps.google.com/?q=${fix.latitude},${fix.longitude}'));
    } catch (_) {
      // Dismissed.
    }
  }

  void _rescueNearest() {
    final best = _rankedPlaces().firstOrNull;
    if (best == null) {
      _showBanner('error', 'Still scanning for nearby safe places — try again in a moment.');
      return;
    }
    unawaited(_openDirections(best));
  }

  // SMS needs no data connection — the last-resort channel when the
  // network is down. Opens the SMS app with the SOS text prefilled.
  Future<void> _sendSosViaSms() async {
    final fix = _fix;
    final text = 'SOS! I need help. I am $_userName. My location: '
        'https://maps.google.com/?q=${fix?.latitude},${fix?.longitude} (battery unknown) — sent from SafeLife';
    final uri = Uri(scheme: 'sms', queryParameters: {'body': text});
    try {
      await launchUrl(uri);
    } catch (_) {
      _showBanner('error', 'Could not open the SMS app.');
    }
  }

  void _showBanner(String kind, String text) {
    _bannerTimer?.cancel();
    if (!mounted) return;
    setState(() => _banner = _Banner(kind, text));
    if (kind == 'success') {
      _bannerTimer = Timer(const Duration(seconds: 7), () {
        if (mounted) setState(() => _banner = null);
      });
    }
  }

  Future<void> _enableLocation() async {
    final permission = await LocationService.requestPermission();
    if (permission == LocationPermission.deniedForever) {
      await Geolocator.openAppSettings();
      return;
    }
    if (permission == LocationPermission.denied) return;
    await _startLocation();
  }

  // --- Render ---

  @override
  Widget build(BuildContext context) {
    final ranked = _rankedPlaces();
    final routePlace = _routePlace(ranked);
    final police = ranked
        .where((p) => p.category == PlaceCategory.police && _isNamedPlace(p))
        .take(5)
        .toList();
    return Scaffold(
      backgroundColor: AppTheme.deepBackground,
      body: Stack(
        children: [
          SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(20, 34, 20, 24),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                _header(),
                const SizedBox(height: 20),
                const Text('PERSONAL SAFETY',
                    style: TextStyle(fontSize: 11, fontWeight: FontWeight.w700, letterSpacing: 1.6, color: AppTheme.eyebrow)),
                const SizedBox(height: 5),
                const Text('Emergency tools, in one place.',
                    style: TextStyle(fontSize: 24, fontWeight: FontWeight.w700, color: AppTheme.titleText, height: 1.25)),
                const SizedBox(height: 5),
                const Text('Check your location, reach your circle, or find nearby safe places.',
                    style: TextStyle(fontSize: 13, color: AppTheme.subText, height: 1.45)),
                const SizedBox(height: 14),
                _guardianBadge(),
                const SizedBox(height: 4),
                if (_banner != null) ...[_bannerCard(), const SizedBox(height: 14)],
                if (_queuedSos) ...[_queuedPill(), const SizedBox(height: 14)],
                _sosButton(),
                const SizedBox(height: 16),
                if (_alertActive) ...[_alertPanel(), const SizedBox(height: 16)],
                _locationCard(),
                const SizedBox(height: 22),
                _quickActions(),
                const SizedBox(height: 22),
                JourneyCard(
                  places: ranked,
                  journey: _journey,
                  distanceRemainingM: _journeyDistanceM,
                  busy: _journeyBusy,
                  checkInBusy: _checkInBusy,
                  onStart: _startJourney,
                  onShare: _shareJourney,
                  onArrived: () => _endJourney('arrived'),
                  onCancel: () => _endJourney('cancelled'),
                  onCheckIn: _answerCheckIn,
                ),
                const SizedBox(height: 16),
                _guardianCard(),
                const SizedBox(height: 10),
                if (_fix != null && ranked.isNotEmpty) ...[
                  _sectionHeader(Icons.map_outlined, 'Route to safety'),
                  const SizedBox(height: 8),
                  _routeCard(routePlace),
                  const SizedBox(height: 10),
                ],
                _sectionHeader(Icons.shield_outlined, 'Police nearby · 20 km'),
                const SizedBox(height: 8),
                if (police.isNotEmpty)
                  ...police.map(_policeRow)
                else
                  _nearestStationCard(),
                const SizedBox(height: 6),
                if (_fix != null) ...[
                  _sectionHeader(Icons.shield_outlined, 'Nearby safe hubs'),
                  const SizedBox(height: 8),
                  _hubsRow(ranked),
                ],
              ],
            ),
          ),
          if (_sosInFlight)
            Container(
              color: Colors.black.withValues(alpha: 0.85),
              alignment: Alignment.center,
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  const CircularProgressIndicator(color: AppTheme.primary),
                  const SizedBox(height: 16),
                  Text(
                    _sosAttempt != null
                        ? 'Sending SOS… attempt ${_sosAttempt!.$1} of ${_sosAttempt!.$2}'
                        : 'Activating SOS…',
                    style: const TextStyle(fontSize: 14, color: Colors.white),
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }

  Widget _header() {
    return Row(
      mainAxisAlignment: MainAxisAlignment.spaceBetween,
      children: [
        const Row(
          children: [
            Icon(Icons.shield, size: 22, color: AppTheme.primary),
            SizedBox(width: 10),
            Text('SafeLife',
                style: TextStyle(fontSize: 24, fontWeight: FontWeight.w700, color: AppTheme.titleText)),
          ],
        ),
        Container(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
          decoration: BoxDecoration(
            color: _alertActive ? AppTheme.errorContainer : AppTheme.successContainer,
            borderRadius: BorderRadius.circular(20),
          ),
          child: Text(
            _alertActive ? 'Alert active' : 'No active alert',
            style: TextStyle(
              fontSize: 12,
              fontWeight: FontWeight.w600,
              color: _alertActive ? AppTheme.sosRed : AppTheme.success,
            ),
          ),
        ),
      ],
    );
  }

  Widget _guardianBadge() {
    final g = _guardian;
    final (label, color) = g == null
        ? ('No guardian linked', AppTheme.textSecondary)
        : g.state != 'verified'
            ? ('Verification pending', AppTheme.warning)
            : g.available
                ? ('Guardian available', AppTheme.success)
                : ('Guardian unavailable', AppTheme.textSecondary);
    return Align(
      alignment: Alignment.centerLeft,
      child: GestureDetector(
        onTap: () => AppNav.goToTab(2),
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
          decoration: BoxDecoration(
            color: AppTheme.surface,
            borderRadius: BorderRadius.circular(20),
          ),
          child: Text(label, style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: color)),
        ),
      ),
    );
  }

  Widget _bannerCard() {
    final banner = _banner!;
    final isError = banner.kind == 'error';
    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: isError ? AppTheme.errorContainer : AppTheme.successContainer,
        borderRadius: BorderRadius.circular(16),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(banner.text, style: const TextStyle(fontSize: 13, color: AppTheme.textPrimary, height: 1.4)),
          const SizedBox(height: 10),
          Row(
            children: [
              if (isError) ...[
                _bannerAction('Retry', () {
                  setState(() => _banner = null);
                  unawaited(_handleSosPress());
                }),
                const SizedBox(width: 18),
                _bannerAction('Send via SMS', _sendSosViaSms),
                const SizedBox(width: 18),
              ],
              _bannerAction('Dismiss', () => setState(() => _banner = null)),
            ],
          ),
        ],
      ),
    );
  }

  Widget _bannerAction(String label, VoidCallback onTap) {
    return GestureDetector(
      onTap: onTap,
      child: Text(label,
          style: const TextStyle(fontSize: 12, color: AppTheme.primary, fontWeight: FontWeight.bold)),
    );
  }

  Widget _queuedPill() {
    return Container(
      padding: const EdgeInsets.all(14),
      decoration: BoxDecoration(
        color: AppTheme.warningContainer,
        borderRadius: BorderRadius.circular(16),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const Text('SOS queued — it never reached SafeLife. It will auto-send when the network returns.',
              style: TextStyle(fontSize: 13, color: AppTheme.textPrimary, height: 1.4)),
          const SizedBox(height: 10),
          Row(
            children: [
              _bannerAction('Retry now', () async {
                final result = await _sos.flushPendingSos(force: true);
                if (result != null && mounted) _applyFlushedSos(result);
              }),
              const SizedBox(width: 18),
              _bannerAction('Send via SMS', _sendSosViaSms),
              const SizedBox(width: 18),
              _bannerAction('Cancel SOS', () async {
                await _sos.cancelQueuedSos();
                if (mounted) {
                  setState(() => _queuedSos = false);
                  _showBanner('success', 'Queued SOS cancelled — nothing will be sent.');
                }
              }),
            ],
          ),
        ],
      ),
    );
  }

  Widget _sosButton() {
    return SizedBox(
      height: 264,
      child: Column(
        mainAxisAlignment: MainAxisAlignment.center,
        children: [
          Stack(
            alignment: Alignment.center,
            children: [
              Container(
                width: 224,
                height: 224,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  border: Border.all(color: const Color(0x52FF5C69)),
                ),
              ),
              GestureDetector(
                onTap: _handleSosPress,
                child: Container(
                  width: 192,
                  height: 192,
                  decoration: BoxDecoration(
                    shape: BoxShape.circle,
                    color: AppTheme.sosButton,
                    border: Border.all(color: Colors.white.withValues(alpha: 0.12), width: 6),
                  ),
                  alignment: Alignment.center,
                  child: const Text('SOS',
                      style: TextStyle(fontSize: 42, fontWeight: FontWeight.w800, color: Colors.white, letterSpacing: 1.2)),
                ),
              ),
            ],
          ),
          const SizedBox(height: 10),
          const Text('Tap to review an emergency alert before sending',
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 12, color: AppTheme.subText)),
          const SizedBox(height: 2),
          const Text('Voice and shake triggers are not in this build — the SOS button is the trigger.',
              textAlign: TextAlign.center,
              style: TextStyle(fontSize: 12, color: AppTheme.textSecondary)),
        ],
      ),
    );
  }

  Widget _alertPanel() {
    return Card(
      color: AppTheme.cardBlue,
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Row(
              children: [
                Icon(Icons.warning_amber_rounded, size: 20, color: AppTheme.sosRed),
                SizedBox(width: 10),
                Text('ALERT ACTIVE',
                    style: TextStyle(fontSize: 17, fontWeight: FontWeight.w600, color: AppTheme.textPrimary)),
              ],
            ),
            const SizedBox(height: 8),
            Text('$_ackCount contact${_ackCount == 1 ? '' : 's'} confirmed — alerts stop after 2 confirmations.',
                style: const TextStyle(fontSize: 12, color: AppTheme.textSecondary)),
            if (_escalation != null)
              Padding(
                padding: const EdgeInsets.only(top: 4),
                child: Text('Escalation: ${_escalation.toString()}',
                    style: const TextStyle(fontSize: 12, color: AppTheme.textSecondary)),
              ),
            if (_receipts != null && _receipts!.isNotEmpty) ...[
              const SizedBox(height: 10),
              ..._receipts!.map((r) {
                final channel = (r['channel'] ?? r['type'] ?? 'channel').toString();
                final status = (r['status'] ?? (r['sent'] == true ? 'sent' : 'failed')).toString();
                return Padding(
                  padding: const EdgeInsets.only(bottom: 2),
                  child: Text('$channel: $status',
                      style: const TextStyle(fontSize: 12, color: AppTheme.textSecondary)),
                );
              }),
            ],
            const SizedBox(height: 12),
            Row(
              children: [
                Expanded(
                  child: OutlinedButton(
                    onPressed: _sendSosViaSms,
                    child: const Text('Send via SMS'),
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: ElevatedButton(
                    onPressed: _stopAlert,
                    style: ElevatedButton.styleFrom(backgroundColor: AppTheme.sosRed),
                    child: const Text('Stop alert', style: TextStyle(color: Colors.white)),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }

  Widget _locationCard() {
    final fix = _fix;
    return Card(
      color: AppTheme.cardBlue,
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          children: [
            Row(
              children: [
                const Icon(Icons.location_on, size: 20, color: AppTheme.primary),
                const SizedBox(width: 12),
                const Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text('Live Location',
                          style: TextStyle(fontSize: 17, fontWeight: FontWeight.w600, color: AppTheme.textPrimary)),
                      SizedBox(height: 2),
                      Text('Current Zone', style: TextStyle(fontSize: 12, color: AppTheme.textSecondary)),
                    ],
                  ),
                ),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                  decoration: BoxDecoration(
                    color: AppTheme.primary.withValues(alpha: 0.12),
                    borderRadius: BorderRadius.circular(20),
                  ),
                  child: Text(_isMoving ? 'Moving' : 'Steady',
                      style: const TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: AppTheme.primary)),
                ),
              ],
            ),
            const SizedBox(height: 14),
            Row(
              children: [
                _coordBox('Latitude', fix == null ? 'Loading...' : '${fix.latitude.toStringAsFixed(6)}°'),
                const SizedBox(width: 10),
                _coordBox('Longitude', fix == null ? 'Loading...' : '${fix.longitude.toStringAsFixed(6)}°'),
                const SizedBox(width: 10),
                // Battery: "—" when unknown, never a fabricated 0%.
                _coordBox('Battery',
                    _batteryLevel == null ? '—' : '$_batteryLevel%'),
              ],
            ),
            if (_locationError != null) ...[
              const SizedBox(height: 14),
              Container(
                padding: const EdgeInsets.all(12),
                decoration: BoxDecoration(
                  color: AppTheme.errorContainer,
                  border: Border.all(color: AppTheme.sosRed),
                  borderRadius: BorderRadius.circular(14),
                ),
                child: Column(
                  children: [
                    Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        const Icon(Icons.error_outline, size: 16, color: AppTheme.sosRed),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(_locationError!,
                              style: const TextStyle(fontSize: 12, color: AppTheme.textPrimary, height: 1.4)),
                        ),
                      ],
                    ),
                    const SizedBox(height: 10),
                    SizedBox(
                      width: double.infinity,
                      child: ElevatedButton.icon(
                        onPressed: _enableLocation,
                        icon: const Icon(Icons.location_on_outlined, size: 14),
                        label: const Text('Enable location'),
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }

  Widget _coordBox(String label, String value) {
    return Expanded(
      child: Container(
        padding: const EdgeInsets.all(10),
        decoration: BoxDecoration(
          color: AppTheme.coordBox,
          border: Border.all(color: Colors.white.withValues(alpha: 0.07)),
          borderRadius: BorderRadius.circular(12),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(label, style: const TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: AppTheme.textSecondary)),
            const SizedBox(height: 5),
            Text(value,
                style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: AppTheme.textPrimary)),
          ],
        ),
      ),
    );
  }

  Widget _quickActions() {
    final actions = [
      (Icons.call, 'Call', _callEmergency),
      (Icons.share, 'Share', _shareLocation),
      (Icons.map, 'Map', () => AppNav.goToTab(1)),
      (Icons.navigation, 'Rescue', _rescueNearest),
    ];
    return Row(
      mainAxisAlignment: MainAxisAlignment.spaceBetween,
      children: actions.map((a) {
        return GestureDetector(
          onTap: a.$3,
          child: Column(
            children: [
              Container(
                width: 52,
                height: 52,
                decoration: BoxDecoration(color: AppTheme.actionBox, borderRadius: BorderRadius.circular(17)),
                child: Icon(a.$1, size: 22, color: AppTheme.textPrimary),
              ),
              const SizedBox(height: 8),
              Text(a.$2,
                  style: const TextStyle(fontSize: 11, fontWeight: FontWeight.w600, color: AppTheme.textPrimary)),
            ],
          ),
        );
      }).toList(),
    );
  }

  Widget _guardianCard() {
    final g = _guardian;
    final (pill, pillColor, copy, cta) = g == null
        ? (
            'Not a guardian',
            AppTheme.textSecondary,
            'Become a verified Guardian — when someone near you sends an SOS, guardians on duty get the alert.',
            'Become a Guardian',
          )
        : g.state == 'pending'
            ? (
                'Verifying',
                AppTheme.warning,
                'Finish verification — enter the SMS code sent to ${g.phone}.',
                'Enter verification code',
              )
            : g.available
                ? (
                    'On duty',
                    AppTheme.success,
                    'You are a verified Guardian and on duty. Nearby SOS alerts will reach this phone.',
                    'Guardian home',
                  )
                : (
                    'Verified · Off duty',
                    AppTheme.primary,
                    'You are verified. Turn availability on to receive nearby SOS alerts.',
                    'Guardian home',
                  );
    return Card(
      color: AppTheme.surface,
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                const Icon(Icons.shield, size: 24, color: AppTheme.primary),
                const SizedBox(width: 12),
                const Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text('Guardian network',
                          style: TextStyle(fontSize: 17, fontWeight: FontWeight.w600, color: AppTheme.textPrimary)),
                      SizedBox(height: 2),
                      Text('Nearby rescue, by verified people',
                          style: TextStyle(fontSize: 12, color: AppTheme.textSecondary)),
                    ],
                  ),
                ),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
                  decoration: BoxDecoration(
                    color: AppTheme.surfaceRaised,
                    borderRadius: BorderRadius.circular(20),
                  ),
                  child: Text(pill, style: TextStyle(fontSize: 12, fontWeight: FontWeight.w600, color: pillColor)),
                ),
              ],
            ),
            const SizedBox(height: 12),
            Text(copy, style: const TextStyle(fontSize: 13, color: AppTheme.textSecondary, height: 1.45)),
            const SizedBox(height: 14),
            SizedBox(
              width: double.infinity,
              child: ElevatedButton(
                onPressed: () => AppNav.goToTab(2),
                child: Text(cta),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _sectionHeader(IconData icon, String title) {
    return Row(
      children: [
        Icon(icon, size: 18, color: AppTheme.primary),
        const SizedBox(width: 8),
        Text(title,
            style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600, color: AppTheme.textPrimary)),
      ],
    );
  }

  Widget _routeCard(SafePlace? place) {
    if (place == null) return const SizedBox.shrink();
    if (_routeState == 'error') {
      return Card(
        color: AppTheme.surface,
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 30, horizontal: 16),
          child: Column(
            children: [
              const Text('Walking route unavailable right now.',
                  style: TextStyle(fontSize: 12, color: AppTheme.textSecondary)),
              const SizedBox(height: 12),
              GestureDetector(
                onTap: () => _openDirections(place),
                child: const Text('Open in Google Maps',
                    style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: AppTheme.primary)),
              ),
              const SizedBox(height: 12),
              GestureDetector(
                onTap: () => _maybeLoadRoute(force: true),
                child: const Text('Retry',
                    style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: AppTheme.primary)),
              ),
            ],
          ),
        ),
      );
    }
    if (_routeState != 'ready') {
      return const Card(
        color: AppTheme.surface,
        child: Padding(
          padding: EdgeInsets.symmetric(vertical: 30, horizontal: 16),
          child: Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2)),
              SizedBox(width: 12),
              Text('Finding your walking route…',
                  style: TextStyle(fontSize: 12, color: AppTheme.textSecondary)),
            ],
          ),
        ),
      );
    }
    // Frozen card wins while it is on screen — its figures are the
    // round-11 pin. The live route only feeds the journey polyline.
    final frozen = _frozenCard;
    final distanceM = frozen?.distanceM ?? _liveRoute?.distanceM;
    final walkSeconds = frozen?.walkSeconds ??
        (_liveRoute != null
            ? math.max(_liveRoute!.durationS, (_liveRoute!.distanceM / 80).ceil() * 60)
            : null);
    return GestureDetector(
      onTap: () => _openDirections(place),
      child: Card(
        color: AppTheme.cardBlue,
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Row(
            children: [
              Container(
                width: 40,
                height: 40,
                decoration: BoxDecoration(
                  color: placeColor(place.category).withValues(alpha: 0.15),
                  borderRadius: BorderRadius.circular(12),
                ),
                child: Icon(Icons.directions_walk, color: placeColor(place.category)),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(place.name,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600, color: AppTheme.textPrimary)),
                    const SizedBox(height: 2),
                    Text(
                      distanceM != null && walkSeconds != null
                          ? '${formatRouteDistance(distanceM)} · ${formatDuration(walkSeconds)} walk'
                          : 'Route to safety',
                      style: const TextStyle(fontSize: 12, color: AppTheme.textSecondary),
                    ),
                  ],
                ),
              ),
              const Icon(Icons.open_in_new, size: 18, color: AppTheme.primary),
            ],
          ),
        ),
      ),
    );
  }

  Widget _policeRow(SafePlace station) {
    final fix = _fix!;
    final bearing = _bearing(fix.latitude, fix.longitude, station.lat, station.lng);
    final direction = _cardinal(bearing);
    // One labelled distance per surface: the fetch-time straight-line
    // distanceKm — never the per-render live haversine, which drifted
    // as GPS settled, and never mixed with the route card's road distance.
    final distKm = station.distanceKm;
    final displayDist = distKm != null && distKm.isFinite
        ? (distKm >= 1 ? '${distKm.toStringAsFixed(1)} km' : '${(distKm * 1000).round()} m')
        : '—';
    return GestureDetector(
      onTap: () => _openDirections(station),
      child: Card(
        color: AppTheme.surface,
        child: Padding(
          padding: const EdgeInsets.all(14),
          child: Row(
            children: [
              Container(
                width: 40,
                height: 40,
                decoration: BoxDecoration(
                  color: placeColor(station.category).withValues(alpha: 0.15),
                  borderRadius: BorderRadius.circular(12),
                ),
                child: Icon(Icons.local_police, color: placeColor(station.category)),
              ),
              const SizedBox(width: 12),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(station.name,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w600, color: AppTheme.textPrimary)),
                    const SizedBox(height: 2),
                    Text('$displayDist · $direction (straight-line)',
                        style: const TextStyle(fontSize: 12, color: AppTheme.textSecondary)),
                  ],
                ),
              ),
              const Icon(Icons.open_in_new, size: 18, color: AppTheme.primary),
            ],
          ),
        ),
      ),
    );
  }

  Widget _nearestStationCard() {
    return GestureDetector(
      onTap: () => AppNav.goToTab(1),
      child: Card(
        color: AppTheme.surface,
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Row(
            children: [
              const Icon(Icons.shield_outlined, size: 20, color: AppTheme.primary),
              const SizedBox(width: 12),
              Expanded(
                child: Text('Nearest: $_nearestStationName',
                    style: const TextStyle(fontSize: 13, color: AppTheme.textPrimary)),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _hubsRow(List<SafePlace> ranked) {
    if (ranked.isEmpty) {
      if (_placesState == 'error') {
        return Card(
          color: AppTheme.surface,
          child: Padding(
            padding: const EdgeInsets.symmetric(vertical: 30, horizontal: 16),
            child: Column(
              children: [
                const Text('Safe areas could not be loaded. Check your internet connection.',
                    textAlign: TextAlign.center,
                    style: TextStyle(fontSize: 12, color: AppTheme.textSecondary)),
                const SizedBox(height: 12),
                GestureDetector(
                  onTap: () => _maybeFetchPlaces(),
                  child: const Text('Retry',
                      style: TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: AppTheme.primary)),
                ),
              ],
            ),
          ),
        );
      }
      if (_placesState == 'empty') {
        return const Card(
          color: AppTheme.surface,
          child: Padding(
            padding: EdgeInsets.symmetric(vertical: 30, horizontal: 16),
            child: Text('No safe areas found within 10 km.',
                style: TextStyle(fontSize: 12, color: AppTheme.textSecondary)),
          ),
        );
      }
      return const Card(
        color: AppTheme.surface,
        child: Padding(
          padding: EdgeInsets.symmetric(vertical: 30, horizontal: 16),
          child: Row(
            mainAxisAlignment: MainAxisAlignment.center,
            children: [
              SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2)),
              SizedBox(width: 12),
              Text('Scanning 10 km radius for safe areas…',
                  style: TextStyle(fontSize: 12, color: AppTheme.textSecondary)),
            ],
          ),
        ),
      );
    }
    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      child: Row(
        children: ranked.take(25).map((place) {
          final distKm = place.distanceKm ??
              (_fix != null ? haversineKm(_fix!.latitude, _fix!.longitude, place.lat, place.lng) : null);
          return Padding(
            padding: const EdgeInsets.only(right: 12),
            child: GestureDetector(
              onTap: () => _openDirections(place),
              child: Container(
                width: 160,
                padding: const EdgeInsets.all(12),
                decoration: BoxDecoration(
                  color: AppTheme.surface,
                  border: Border.all(color: AppTheme.divider),
                  borderRadius: BorderRadius.circular(16),
                ),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Container(
                      width: 10,
                      height: 10,
                      decoration: BoxDecoration(
                        color: placeColor(place.category),
                        shape: BoxShape.circle,
                      ),
                    ),
                    const SizedBox(height: 8),
                    Text(place.name,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: AppTheme.textPrimary)),
                    const SizedBox(height: 4),
                    Text(
                      '${place.category.name} · ${distKm != null ? formatDistanceKm(distKm) : '—'}',
                      style: const TextStyle(fontSize: 11, color: AppTheme.textSecondary),
                    ),
                  ],
                ),
              ),
            ),
          );
        }).toList(),
      ),
    );
  }
}

// A place is a directions target only when it has a real name: the
// Overpass fallback names an unnamed element after its category
// ("POLICE"), and Google directions labels bare coordinates with the
// nearest named POI instead (round-9 retest: an unnamed OSM police
// node opened as "Axis Bank ATM").
bool _isNamedPlace(SafePlace p) {
  final name = p.name.trim();
  if (name.isEmpty) return false;
  return name.toUpperCase() != p.category.name.toUpperCase();
}

double _bearing(double lat1, double lng1, double lat2, double lng2) {
  final phi1 = lat1 * math.pi / 180;
  final phi2 = lat2 * math.pi / 180;
  final lambda1 = lng1 * math.pi / 180;
  final lambda2 = lng2 * math.pi / 180;
  final y = math.sin(lambda2 - lambda1) * math.cos(phi2);
  final x = math.cos(phi1) * math.sin(phi2) - math.sin(phi1) * math.cos(phi2) * math.cos(lambda2 - lambda1);
  return (math.atan2(y, x) * 180 / math.pi + 360) % 360;
}

String _cardinal(double bearing) {
  const dirs = ['North', 'North-East', 'East', 'South-East', 'South', 'South-West', 'West', 'North-West'];
  if (!bearing.isFinite) return 'Unknown';
  return dirs[(bearing / 45).round() % 8];
}
