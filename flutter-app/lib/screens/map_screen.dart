// Safe map tab — native flutter_map port of the Expo safe-map page
// (mobile-app/app/(tabs)/map.tsx + map.web.tsx + public/safe-map.js).
// No WebView, no iframe: the Expo failure mode (geolocation denied
// inside the sandboxed frame) cannot happen here — Geolocator runs
// directly. Proven rules carried over, do not regress:
//  - CARTO Dark Matter raster (OSIRIS look — same Dark Matter
//    style OSIRIS renders, osiris-clone dark-matter.json), maxZoom
//    19 native. OSM standard tiles are the per-tile fallback when
//    a CARTO tile errors. No Google Maps SDK, no key.
//  - Never seed a default city: with no fix the screen shows an
//    honest "Locating…" state, never Delhi pins (round-10 seed race).
//  - Places come from PlacesService (predict → OSM fallback), the
//    same service home uses, so both tabs agree.
//  - Marker labels are sized Flutter widgets at a readable size —
//    the Expo bug was labels at ~3 px from a metres-vs-pixels slip.
//  - Navigate draws the OSRM road route only; a failed route shows
//    "Route unavailable" + Retry, never a straight line (round 10).
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_map/flutter_map.dart';
import 'package:geolocator/geolocator.dart';
import 'package:latlong2/latlong.dart';
import 'package:url_launcher/url_launcher.dart';

import '../models/safe_place.dart';
import '../services/app_nav.dart';
import '../services/location_service.dart';
import '../services/places_service.dart';
import '../theme.dart';
import '../utils/format.dart';

class MapScreen extends StatefulWidget {
  const MapScreen({super.key});

  @override
  State<MapScreen> createState() => _MapScreenState();
}

class _MapScreenState extends State<MapScreen> {
  // Basemap + fallback live in MapStyle (theme.dart) so tests can
  // pin them; CARTO serves real tiles to z20, no Esri z16 cap.
  static const _initialZoom = 15.0;
  static const _maxRouteKm = 25.0; // backend /route cap — check before fetching
  static const _freshFixWait = Duration(seconds: 30);

  final _location = LocationService();
  final _placesService = PlacesService();
  final _routeService = RouteService();
  final _mapController = MapController();

  CachedFix? _fix;
  bool _locating = true;
  String? _noFixMessage;

  List<SafePlace> _places = [];
  String _placesSource = '';
  bool _placesCached = false;
  String? _placesError;
  int _placesGen = 0;

  SafePlace? _selected;
  SafePlace? _sosPlace;
  RouteResult? _route;
  bool _routeLoading = false;
  bool _routeFailed = false;
  String? _routeFailNote;
  int _routeGen = 0;

  bool _mapReady = false;
  bool _locatingNow = false;

  @override
  void initState() {
    super.initState();
    // The map tab lives in an IndexedStack, so initState runs once
    // at app start — long before any SOS. The SOS destination can
    // only arrive later, via the tab switch: listen for it.
    AppNav.tabIndex.addListener(_onTabChanged);
    unawaited(_setup());
  }

  @override
  void dispose() {
    AppNav.tabIndex.removeListener(_onTabChanged);
    _mapController.dispose();
    super.dispose();
  }

  /// The map tab just opened (or re-opened): consume a pending SOS
  /// destination, if Home left one. With a fix already in hand the
  /// place is selected and routed at once; without one it is stashed
  /// for _applyFix, which selects it on the first fix.
  void _onTabChanged() {
    if (AppNav.tabIndex.value != 1) return;
    final destination = AppNav.takePendingSosDestination();
    if (destination == null) return;
    if (_fix != null) {
      _selectPlace(destination, moveCamera: true);
    } else {
      _sosPlace = destination;
    }
  }

  Future<void> _setup() async {
    await _consumeSosDestination();
    // Cache-first: instant fix now, fresh fix refining behind it.
    final fast = await _location.getFastFix(_onRefinedFix);
    if (!mounted) return;
    if (fast != null) {
      _applyFix(fast);
      return;
    }
    // Cold load, no cached fix: wait for a real one (up to ~30 s)
    // with the honest loading state — never paint a default city.
    final fresh = await _location.getPreciseFix(timeout: _freshFixWait);
    if (!mounted) return;
    if (fresh != null) {
      _applyFix(fresh);
      return;
    }
    final permission = await LocationService.permissionStatus();
    setState(() {
      _locating = false;
      _noFixMessage = permission == LocationPermission.deniedForever
          ? 'Location permission is off. Enable it in settings, then retry.'
          : 'Could not get your location. Check GPS is on, then retry.';
    });
  }

  /// Home posts an SOS and may leave a pending destination for the
  /// map tab in AppNav (requestMapAfterSos). Consumed once, then
  /// cleared — a stale destination must never re-route a later visit.
  /// This only covers a destination left before the map first built;
  /// the normal path is the tab listener (_onTabChanged), because
  /// the IndexedStack keeps this screen alive across tab switches.
  Future<void> _consumeSosDestination() async {
    _sosPlace = AppNav.takePendingSosDestination();
  }

  /// A refined background fix: seed the map on the first one, then
  /// only re-fetch places if we actually moved — never yank the
  /// camera while the user is looking around.
  void _onRefinedFix(CachedFix fix) {
    if (!mounted) return;
    _applyFix(fix);
  }

  void _applyFix(CachedFix fix) {
    final previous = _fix;
    final isFirst = previous == null;
    final movedKm = isFirst
        ? 0.0
        : haversineKm(previous.latitude, previous.longitude, fix.latitude, fix.longitude);
    setState(() {
      _fix = fix;
      _locating = false;
    });
    if (isFirst) {
      unawaited(_fetchPlaces(fix));
      final sos = _sosPlace;
      if (sos != null) {
        _sosPlace = null;
        _selectPlace(sos, moveCamera: true);
      }
    } else if (movedKm > 0.2) {
      unawaited(_fetchPlaces(fix));
    }
  }

  Future<void> _fetchPlaces(CachedFix fix) async {
    final gen = ++_placesGen;
    try {
      final result = await _placesService.fetchSafePlaces(fix.latitude, fix.longitude);
      if (!mounted || gen != _placesGen) return;
      setState(() {
        _places = result.places;
        _placesSource = result.source;
        _placesCached = result.cached;
        _placesError = null;
      });
    } catch (_) {
      // Old pins stay; a failed refresh never blanks the map.
      if (!mounted || gen != _placesGen) return;
      setState(() => _placesError = 'Safe places unavailable — showing last known pins.');
    }
  }

  void _selectPlace(SafePlace place, {bool moveCamera = false}) {
    setState(() {
      _selected = place;
      _route = null;
      _routeFailed = false;
      _routeFailNote = null;
    });
    if (moveCamera && _mapReady) {
      _mapController.move(LatLng(place.lat, place.lng), _initialZoom);
    }
    unawaited(_fetchRoute(place));
  }

  Future<void> _fetchRoute(SafePlace place) async {
    final fix = _fix;
    if (fix == null) {
      setState(() {
        _routeFailed = true;
        _routeFailNote = 'Waiting for your location.';
      });
      return;
    }
    // Backend cap: a destination over 25 km away is a guaranteed
    // 400 — answer at once instead of fetching, retrying, then
    // drawing a straight line (round-10 rule).
    if (haversineKm(fix.latitude, fix.longitude, place.lat, place.lng) > _maxRouteKm) {
      setState(() {
        _routeFailed = true;
        _routeFailNote = 'Too far for a walking route.';
      });
      return;
    }
    final gen = ++_routeGen;
    setState(() {
      _routeLoading = true;
      _routeFailed = false;
      _routeFailNote = null;
    });
    final result = await _routeService.fetchRoute(
      fromLat: fix.latitude,
      fromLng: fix.longitude,
      toLat: place.lat,
      toLng: place.lng,
    );
    if (!mounted || gen != _routeGen) return;
    if (result == null) {
      setState(() {
        _routeLoading = false;
        _routeFailed = true;
        _routeFailNote = null;
      });
      return;
    }
    setState(() {
      _route = result;
      _routeLoading = false;
    });
    _fitRoute();
  }

  void _fitRoute() {
    final route = _route;
    final fix = _fix;
    if (!_mapReady || route == null || fix == null) return;
    final points = [
      LatLng(fix.latitude, fix.longitude),
      for (final (lng, lat) in route.coordinates) LatLng(lat, lng),
    ];
    _mapController.fitCamera(
      CameraFit.bounds(
        bounds: LatLngBounds.fromPoints(points),
        padding: const EdgeInsets.all(56),
        maxZoom: 18,
      ),
    );
  }

  Future<void> _locateMe() async {
    if (_locatingNow) return;
    setState(() => _locatingNow = true);
    final fresh = await _location.getPreciseFix();
    if (!mounted) return;
    setState(() => _locatingNow = false);
    if (fresh == null) {
      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(content: Text('Location unavailable — check GPS and retry.')),
      );
      return;
    }
    _applyFix(fresh);
    _mapController.move(LatLng(fresh.latitude, fresh.longitude), _initialZoom);
    unawaited(_fetchPlaces(fresh));
  }

  Future<void> _openDirections(SafePlace place) async {
    final fix = _fix;
    final uri = Uri.parse(
      'https://www.google.com/maps/dir/?api=1'
      '&origin=${fix?.latitude ?? ''},${fix?.longitude ?? ''}'
      '&destination=${place.lat},${place.lng}&travelmode=walking',
    );
    if (!await launchUrl(uri, mode: LaunchMode.externalApplication)) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('Could not open Google Maps.')),
        );
      }
    }
  }

  void _clearSelection() {
    setState(() {
      _selected = null;
      _route = null;
      _routeFailed = false;
      _routeFailNote = null;
    });
  }

  /// Nearest place by straight-line distance from the fix — display
  /// only, for the HUD bar. Home ranks by perceived distance; the
  /// name/distance shown here come from the same place figures, so
  /// both tabs still agree on the nearest place.
  SafePlace? get _nearestPlace {
    final fix = _fix;
    if (fix == null || _places.isEmpty) return null;
    var best = _places.first;
    var bestKm = best.distanceKm ??
        haversineKm(fix.latitude, fix.longitude, best.lat, best.lng);
    for (final place in _places.skip(1)) {
      final km = place.distanceKm ??
          haversineKm(fix.latitude, fix.longitude, place.lat, place.lng);
      if (km < bestKm) {
        best = place;
        bestKm = km;
      }
    }
    return best;
  }

  double _distanceKm(SafePlace place) =>
      place.distanceKm ??
      haversineKm(_fix!.latitude, _fix!.longitude, place.lat, place.lng);

  @override
  Widget build(BuildContext context) {
    final fix = _fix;
    if (_locating) {
      return const Scaffold(
        body: Center(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              CircularProgressIndicator(),
              SizedBox(height: 12),
              Text('Locating…', style: TextStyle(color: AppTheme.textSecondary)),
            ],
          ),
        ),
      );
    }
    if (fix == null) {
      return Scaffold(
        body: Center(
          child: Padding(
            padding: const EdgeInsets.all(24),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                const Icon(Icons.location_off, size: 48, color: AppTheme.textSecondary),
                const SizedBox(height: 12),
                Text(
                  _noFixMessage ?? 'Location unavailable.',
                  textAlign: TextAlign.center,
                  style: const TextStyle(color: AppTheme.textSecondary),
                ),
                const SizedBox(height: 16),
                ElevatedButton(
                  onPressed: () {
                    setState(() {
                      _locating = true;
                      _noFixMessage = null;
                    });
                    unawaited(_setup());
                  },
                  child: const Text('Retry'),
                ),
              ],
            ),
          ),
        ),
      );
    }

    final userPoint = LatLng(fix.latitude, fix.longitude);
    final routePoints = _route == null
        ? null
        : [for (final (lng, lat) in _route!.coordinates) LatLng(lat, lng)];

    return Scaffold(
      body: Stack(
        children: [
          FlutterMap(
            mapController: _mapController,
            options: MapOptions(
              initialCenter: userPoint,
              initialZoom: _initialZoom,
              minZoom: 3,
              maxZoom: 18,
              onMapReady: () {
                _mapReady = true;
                // Route may have landed before the map did.
                if (_route != null) {
                  _fitRoute();
                } else if (_selected != null) {
                  _mapController.move(
                    LatLng(_selected!.lat, _selected!.lng),
                    _initialZoom,
                  );
                }
              },
              onTap: (_, _) => _clearSelection(),
            ),
            children: [
              TileLayer(
                urlTemplate: MapStyle.tileUrl,
                maxZoom: 19,
                maxNativeZoom: 19,
                fallbackUrl: MapStyle.fallbackUrl,
                userAgentPackageName: 'safelife',
              ),
              if (routePoints != null)
                PolylineLayer(
                  polylines: [
                    Polyline(
                      points: routePoints,
                      strokeWidth: 5,
                      color: AppTheme.primary,
                      borderStrokeWidth: 2,
                      borderColor: Colors.black54,
                    ),
                  ],
                ),
              MarkerLayer(
                markers: [
                  for (final place in _places) _placeMarker(place),
                  Marker(
                    point: userPoint,
                    width: 28,
                    height: 28,
                    child: Container(
                      decoration: BoxDecoration(
                        shape: BoxShape.circle,
                        color: AppTheme.primary,
                        border: Border.all(color: Colors.white, width: 2),
                        boxShadow: const [
                          BoxShadow(color: Colors.black54, blurRadius: 6),
                        ],
                      ),
                    ),
                  ),
                ],
              ),
            ],
          ),
          // OSIRIS HUD strip: full-width near-black bar, live dot +
          // nearest safe place + distance. The locate button sits
          // on its right end, so text keeps a 72 px gutter.
          Positioned(
            top: 0,
            left: 0,
            right: 0,
            child: _HudBar(
              error: _placesError,
              nearest: _nearestPlace,
              nearestKm:
                  _nearestPlace == null ? null : _distanceKm(_nearestPlace!),
              count: _places.length,
              source: _placesSource,
              cached: _placesCached,
            ),
          ),
          Positioned(
            top: 14,
            right: 16,
            child: FloatingActionButton(
              mini: true,
              heroTag: 'map-locate',
              backgroundColor: MapStyle.panel,
              foregroundColor: AppTheme.textPrimary,
              shape: const CircleBorder(
                side: BorderSide(color: MapStyle.panelBorder),
              ),
              onPressed: _locateMe,
              tooltip: 'Find my location',
              child: _locatingNow
                  ? const SizedBox(
                      width: 20,
                      height: 20,
                      child: CircularProgressIndicator(strokeWidth: 2),
                    )
                  : const Icon(Icons.my_location),
            ),
          ),
          // Category legend — only while no place card is open;
          // the card takes the bottom strip when one is selected.
          if (_selected == null)
            const Positioned(
              left: 16,
              bottom: 16,
              child: _Legend(),
            ),
          if (_selected != null)
            Positioned(
              left: 16,
              right: 16,
              bottom: 16,
              child: _PlaceCard(
                place: _selected!,
                fix: fix,
                route: _route,
                routeLoading: _routeLoading,
                routeFailed: _routeFailed,
                routeFailNote: _routeFailNote,
                onNavigate: () {
                  if (_route != null) {
                    _fitRoute();
                  } else {
                    _selectPlace(_selected!);
                  }
                },
                onRetryRoute: () => unawaited(_fetchRoute(_selected!)),
                onDirections: () => unawaited(_openDirections(_selected!)),
                onClose: _clearSelection,
              ),
            ),
        ],
      ),
    );
  }

  Marker _placeMarker(SafePlace place) {
    final color = placeColor(place.category);
    return Marker(
      point: LatLng(place.lat, place.lng),
      width: 150,
      height: 66,
      // Pin tip sits on the coordinate; the label rides above it.
      // Labels are sized Flutter text (12 px), never a metres-based
      // size — the Expo ~3 px invisible-label bug, fixed by
      // construction here.
      alignment: Alignment.bottomCenter,
      child: GestureDetector(
        onTap: () => _selectPlace(place),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          mainAxisAlignment: MainAxisAlignment.end,
          children: [
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
              decoration: BoxDecoration(
                color: MapStyle.panel,
                borderRadius: BorderRadius.circular(6),
                border: Border.all(color: color.withValues(alpha: 0.6)),
              ),
              child: Text(
                place.name,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: const TextStyle(fontSize: 12, color: Colors.white),
              ),
            ),
            Icon(_categoryIcon(place.category), color: color, size: 30),
          ],
        ),
      ),
    );
  }
}

IconData _categoryIcon(PlaceCategory category) {
  switch (category) {
    case PlaceCategory.police:
      return Icons.local_police;
    case PlaceCategory.hospital:
      return Icons.local_hospital;
    case PlaceCategory.crowd:
      return Icons.groups;
    case PlaceCategory.university:
      return Icons.school;
    case PlaceCategory.hostel:
      return Icons.hotel;
    case PlaceCategory.other:
      return Icons.place;
  }
}

String _categoryLabel(PlaceCategory category) {
  switch (category) {
    case PlaceCategory.police:
      return 'Police station';
    case PlaceCategory.hospital:
      return 'Hospital / clinic';
    case PlaceCategory.crowd:
      return 'Crowded place';
    case PlaceCategory.university:
      return 'University';
    case PlaceCategory.hostel:
      return 'Hostel';
    case PlaceCategory.other:
      return 'Safe place';
  }
}

/// OSIRIS-style HUD strip: near-black bar with a hairline bottom
/// border, live dot, and the nearest safe place + distance in mono
/// micro-text. Same figures the place card shows — nothing here is
/// a second source of truth.
class _HudBar extends StatelessWidget {
  final String? error;
  final SafePlace? nearest;
  final double? nearestKm;
  final int count;
  final String source;
  final bool cached;

  const _HudBar({
    required this.error,
    required this.nearest,
    required this.nearestKm,
    required this.count,
    required this.source,
    required this.cached,
  });

  static const _hudText = TextStyle(
    fontSize: MapStyle.hudFontSize,
    fontFamily: 'monospace',
    letterSpacing: 1.2,
    fontWeight: FontWeight.w600,
  );

  @override
  Widget build(BuildContext context) {
    final nearest = this.nearest;
    // Dot + label state: live green, amber while scanning, red on error.
    final dot = error != null
        ? AppTheme.sosRed
        : nearest == null
            ? AppTheme.warning
            : MapStyle.live;
    final label = error != null
        ? 'OFFLINE'
        : nearest == null
            ? 'SCANNING'
            : 'LIVE';
    return Container(
      padding: const EdgeInsets.only(left: 16, right: 72, top: 16, bottom: 12),
      decoration: const BoxDecoration(
        color: MapStyle.panel,
        border: Border(bottom: BorderSide(color: MapStyle.panelBorder)),
      ),
      child: Row(
        children: [
          Container(
            width: 8,
            height: 8,
            decoration: BoxDecoration(shape: BoxShape.circle, color: dot),
          ),
          const SizedBox(width: 6),
          Text(label, style: _hudText.copyWith(color: dot)),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              error ??
                  (nearest == null
                      ? 'Finding safe places nearby…'
                      : '${nearest.name} · ${formatDistanceKm(nearestKm!)} away'),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: _hudText.copyWith(color: AppTheme.textPrimary),
            ),
          ),
          if (nearest != null) ...[
            const SizedBox(width: 8),
            Text(
              '$count NEARBY · ${source == 'google-places' ? 'GOOGLE PLACES' : 'OSM'}${cached ? ' · CACHED' : ''}',
              style: _hudText.copyWith(color: AppTheme.textSecondary),
            ),
          ],
        ],
      ),
    );
  }
}

/// Category legend — the six marker colours, dark panel, bottom
/// left while no place card is open. Attribution line is the price
/// of the free CARTO tiles; keep it.
class _Legend extends StatelessWidget {
  const _Legend();

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
      decoration: BoxDecoration(
        color: MapStyle.panel,
        borderRadius: BorderRadius.circular(8),
        border: Border.all(color: MapStyle.panelBorder),
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Wrap(
            spacing: 10,
            runSpacing: 4,
            children: [
              for (final category in PlaceCategory.values)
                Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Container(
                      width: 8,
                      height: 8,
                      decoration: BoxDecoration(
                        shape: BoxShape.circle,
                        color: placeColor(category),
                      ),
                    ),
                    const SizedBox(width: 4),
                    Text(
                      _categoryLabel(category),
                      style: const TextStyle(
                        fontSize: 10,
                        fontFamily: 'monospace',
                        color: AppTheme.textPrimary,
                      ),
                    ),
                  ],
                ),
            ],
          ),
          const SizedBox(height: 4),
          const Text(
            '© OpenStreetMap contributors © CARTO',
            style: TextStyle(fontSize: 9, color: AppTheme.textSecondary),
          ),
        ],
      ),
    );
  }
}

class _PlaceCard extends StatelessWidget {
  final SafePlace place;
  final CachedFix fix;
  final RouteResult? route;
  final bool routeLoading;
  final bool routeFailed;
  final String? routeFailNote;
  final VoidCallback onNavigate;
  final VoidCallback onRetryRoute;
  final VoidCallback onDirections;
  final VoidCallback onClose;

  const _PlaceCard({
    required this.place,
    required this.fix,
    required this.route,
    required this.routeLoading,
    required this.routeFailed,
    required this.routeFailNote,
    required this.onNavigate,
    required this.onRetryRoute,
    required this.onDirections,
    required this.onClose,
  });

  @override
  Widget build(BuildContext context) {
    // Round 10: display the fetch-time straight-line distance frozen
    // at the predict fix, never recomputed live.
    final distanceKm = place.distanceKm ??
        haversineKm(fix.latitude, fix.longitude, place.lat, place.lng);
    final walkMinutes = place.walkMinutes ?? (distanceKm * 1000 / 80).round();
    final route = this.route;

    return Card(
      margin: EdgeInsets.zero,
      color: MapStyle.panel,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: const BorderSide(color: MapStyle.panelBorder),
      ),
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            // OSIRIS eyebrow: category in its marker colour, mono caps.
            Text(
              _categoryLabel(place.category).toUpperCase(),
              style: TextStyle(
                fontSize: MapStyle.hudFontSize,
                fontFamily: 'monospace',
                fontWeight: FontWeight.w600,
                letterSpacing: 1.5,
                color: placeColor(place.category),
              ),
            ),
            const SizedBox(height: 4),
            Row(
              children: [
                Icon(
                  _categoryIcon(place.category),
                  color: placeColor(place.category),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    place.name,
                    style: Theme.of(context).textTheme.titleMedium,
                  ),
                ),
                IconButton(
                  icon: const Icon(Icons.close, size: 20),
                  onPressed: onClose,
                  padding: EdgeInsets.zero,
                  constraints: const BoxConstraints(),
                ),
              ],
            ),
            const SizedBox(height: 4),
            Text(
              '${formatDistanceKm(distanceKm)} away  ·  '
              '~${formatDuration(walkMinutes * 60)} walk',
              style: const TextStyle(color: AppTheme.textSecondary, fontSize: 13),
            ),
            if (place.openNow != null) ...[
              const SizedBox(height: 4),
              Text(
                place.openNow! ? 'Listed open now' : 'Listed closed now',
                style: TextStyle(
                  color: place.openNow! ? AppTheme.primary : Colors.amber,
                  fontSize: 13,
                ),
              ),
            ],
            const SizedBox(height: 4),
            const Text(
              'From map data — it may be closed or changed. '
              'You choose where to go; no place is guaranteed safe.',
              style: TextStyle(color: AppTheme.textSecondary, fontSize: 12),
            ),
            if (route != null) ...[
              const SizedBox(height: 4),
              Text(
                'Road route: ${formatRouteDistance(route.distanceM)} · ${formatDuration(route.durationS)}',
                style: const TextStyle(color: AppTheme.primary, fontSize: 13),
              ),
            ],
            if (routeFailed) ...[
              const SizedBox(height: 8),
              Row(
                children: [
                  const Icon(Icons.warning_amber, color: Colors.amber, size: 18),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(
                      'Route unavailable${routeFailNote != null ? ' — $routeFailNote' : ''}',
                      style: const TextStyle(color: AppTheme.textSecondary, fontSize: 13),
                    ),
                  ),
                  TextButton(onPressed: onRetryRoute, child: const Text('Retry')),
                ],
              ),
            ],
            const SizedBox(height: 12),
            Row(
              children: [
                Expanded(
                  child: ElevatedButton.icon(
                    onPressed: routeLoading ? null : onNavigate,
                    icon: routeLoading
                        ? const SizedBox(
                            width: 16,
                            height: 16,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : const Icon(Icons.navigation, size: 18),
                    label: const Text('Navigate'),
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: OutlinedButton.icon(
                    onPressed: onDirections,
                    style: OutlinedButton.styleFrom(
                      side: const BorderSide(color: MapStyle.panelBorder),
                      foregroundColor: AppTheme.textPrimary,
                    ),
                    icon: const Icon(Icons.directions, size: 18),
                    label: const Text('Directions'),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}
