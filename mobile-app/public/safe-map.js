(function () {
  'use strict';

  var CATEGORY_COLORS = {
    police: [59, 130, 246],
    hospital: [239, 68, 68],
    crowd: [245, 158, 11],
    university: [34, 197, 94],
    hostel: [168, 85, 247],
    other: [100, 116, 139]
  };
  var CATEGORY_LABELS = {
    police: 'Police station', hospital: 'Hospital / clinic', crowd: 'Crowded place',
    university: 'University', hostel: 'Hostel', other: 'Safe place'
  };
  var DEFAULT_CENTER = { lat: 28.6139, lng: 77.2090 }; // New Delhi (fallback only)

  // M-01: places arriving in ?places=, the localStorage cache, or a
  // postMessage are UNTRUSTED input, not app data - a crafted link can
  // carry any JSON. Validate each place at parse time and drop anything
  // that fails: lat/lng coerced to finite numbers in range, name a
  // string, category from the page's own allowlist (unknown -> 'other').
  // Names render via textContent / deck.gl TextLayer, never innerHTML,
  // so a hostile name is inert text even before this check.
  var VALID_CATEGORIES = {};
  Object.keys(CATEGORY_COLORS).forEach(function (c) { VALID_CATEGORIES[c] = true; });
  function validCoords(lat, lng) {
    return typeof lat === 'number' && Number.isFinite(lat) && lat >= -90 && lat <= 90
      && typeof lng === 'number' && Number.isFinite(lng) && lng >= -180 && lng <= 180;
  }
  function toCoordinate(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value !== 'string') return null;
    var text = value.trim();
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return null;
    var number = Number(text);
    return Number.isFinite(number) ? number : null;
  }
  function validatePlace(p) {
    if (!p || typeof p !== 'object') return null;
    var lat = toCoordinate(p.lat), lng = toCoordinate(p.lng);
    if (lat === null || lng === null || !validCoords(lat, lng)) return null;
    var category = typeof p.category === 'string' && VALID_CATEGORIES[p.category] ? p.category : 'other';
    var name = typeof p.name === 'string' && p.name.trim()
      ? p.name.trim()
      : (CATEGORY_LABELS[category] || 'Safe place');
    // Round 10: carry the fetch-time distance through - the card
    // displays it frozen at the predict fix, never recomputed live.
    var distanceKm = (typeof p.distanceKm === 'number' && isFinite(p.distanceKm) && p.distanceKm >= 0) ? p.distanceKm : null;
    var walkMinutes = (typeof p.walkMinutes === 'number' && isFinite(p.walkMinutes) && p.walkMinutes >= 0) ? p.walkMinutes : null;
    return {
      id: (typeof p.id === 'string' || typeof p.id === 'number') ? p.id : (lat + ',' + lng),
      lat: lat, lng: lng, name: name, category: category,
      distanceKm: distanceKm, walkMinutes: walkMinutes
    };
  }
  function validatePlaces(list) {
    if (!Array.isArray(list)) return null;
    var out = list.map(validatePlace).filter(function (p) { return p !== null; });
    return out.length ? out : null;
  }

  function normalizeAccuracyM(value) {
    if (value === null || value === undefined || value === '') return null;
    var accuracy = Number(value);
    return Number.isFinite(accuracy) && accuracy >= 0 && accuracy <= 100000 ? accuracy : null;
  }

  function showError(msg) {
    document.getElementById('loading').classList.add('hidden');
    document.getElementById('error').style.display = 'flex';
    document.getElementById('errorMsg').textContent = msg;
  }

  function haversine(lat1, lon1, lat2, lon2) {
    var R = 6371e3, p1 = lat1 * Math.PI / 180, p2 = lat2 * Math.PI / 180;
    var dp = (lat2 - lat1) * Math.PI / 180, dl = (lon2 - lon1) * Math.PI / 180;
    var a = Math.sin(dp / 2) * Math.sin(dp / 2) + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) * Math.sin(dl / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function fmtDistance(m) {
    return m >= 1000 ? (m / 1000).toFixed(1) + ' km' : Math.round(m) + ' m';
  }

  // --- Data: WebView-injected > URL params > geolocation > default centre ---
  // `source` tells init whether the coords were given explicitly ('data' /
  // 'params') or are just the fallback ('default') - only the fallback
  // triggers a browser-geolocation attempt for the user's real position.
  function readInput() {
    var injected = window.SAFELIFE_DATA || null;
    var injLat = injected ? toCoordinate(injected.lat) : null;
    var injLng = injected ? toCoordinate(injected.lng) : null;
    if (injected && injLat !== null && injLng !== null && validCoords(injLat, injLng)) {
        // Provenance from the parent (M-01: allowlist - only the exact
        // 'google-places' value is trusted; anything else stays unverified).
        var injSrc = injected.source === 'google-places' ? 'google-places' : null;
        return {
          lat: injLat, lng: injLng, accuracyM: normalizeAccuracyM(injected.accuracyM),
          places: validatePlaces(injected.places), source: 'data', placesSource: injSrc
        };
    }
    try {
      var q = new URLSearchParams(location.search);
      var lat = toCoordinate(q.get('lat')), lng = toCoordinate(q.get('lng'));
      if (lat !== null && lng !== null && validCoords(lat, lng)) {
        var places = null;
        if (q.get('places')) {
          try { places = validatePlaces(JSON.parse(decodeURIComponent(q.get('places')))); }
          catch (e) { places = null; } // malformed JSON is no places, never a crash
        }
        // P1: fixAgeMs stamps how stale the seed fix is, so the page
        // never mistakes a cached fix for a fresh one. placesSource
        // carries the pins' provenance from the parent (allowlist -
        // only 'google-places' is trusted; anything else is unverified).
        var fixAge = parseInt(q.get('fixAgeMs'), 10);
        var ps = q.get('placesSource');
        return {
          lat: lat, lng: lng, accuracyM: normalizeAccuracyM(q.get('accuracyM')),
          places: places, source: 'params',
          fixAgeMs: (Number.isFinite(fixAge) && fixAge >= 0) ? fixAge : -1,
          placesSource: ps === 'google-places' || ps === 'overpass' ? ps : null
        };
      }
    } catch (e) { /* fall through */ }
    return { lat: DEFAULT_CENTER.lat, lng: DEFAULT_CENTER.lng, accuracyM: null, places: null, source: 'default' };
  }

  // Same resilient chain as the app (app/(tabs)/index.tsx fetchSafePlacesCache),
  // with one addition: the Google Places prediction (backend
  // /safe-places/predict) goes FIRST - ranked nearest safe places from
  // Google Maps data. An empty/unconfigured prediction is NOT a result:
  // it falls through to the backend /safe-places proxy (server-side
  // Overpass, cached). L-15: the page NEVER calls Overpass directly -
  // the query string would carry the user's exact coordinates in the
  // clear to a third party. If the proxy fails, the page says so
  // honestly instead of silently falling back to a direct call.
  // `placesSource` is what the status line reports, so the page never
  // pretends Places pins are Overpass pins or vice versa; 'unverified'
  // means the pins came from ?places= / the local cache - validated
  // for shape (M-01) but not from a live lookup - and is labelled so.
  var BACKEND_URL = 'https://safelife-backend-rish0000-dots-projects.vercel.app';
  var placesSource = null;
  var cachedAgeMs = null; // set when serving the localStorage cache (L-09)

  function fetchWithTimeout(url, ms) {
    var controller = new AbortController();
    var t = setTimeout(function () { controller.abort(); }, ms);
    return fetch(url, { signal: controller.signal })
      .then(function (r) { clearTimeout(t); if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .catch(function (e) { clearTimeout(t); throw e; });
  }

  function parseOverpass(data) {
    return (data.elements || []).map(function (el) {
      var amenity = (el.tags && el.tags.amenity) || '';
      var tourism = (el.tags && el.tags.tourism) || '';
      var shop = (el.tags && el.tags.shop) || '';
      var name = ((el.tags && el.tags.name) || '').toLowerCase();
      var category = 'other';
      if (amenity.indexOf('police') !== -1) category = 'police';
      else if (amenity.indexOf('university') !== -1 || amenity.indexOf('college') !== -1) category = 'university';
      else if (amenity.indexOf('hospital') !== -1 || amenity.indexOf('clinic') !== -1) category = 'hospital';
      else if (tourism.indexOf('hostel') !== -1 || name.indexOf('hostel') !== -1) category = 'hostel';
      else if (amenity.indexOf('mall') !== -1 || amenity.indexOf('cafe') !== -1 || shop !== '') category = 'crowd';
      return {
        id: el.id,
        lat: typeof el.lat === 'number' ? el.lat : (el.center && el.center.lat),
        lng: typeof el.lon === 'number' ? el.lon : (el.center && el.center.lon),
        name: (el.tags && el.tags.name) || category.toUpperCase(), category: category
      };
    }).filter(function (p) { return validCoords(p.lat, p.lng); });
  }

  // Places cache (repeat loads show columns instantly while the background
  // refresh runs). 1 h TTL, valid within ~2 km of the cached location.
  // Cached entries are validated like any other untrusted input (M-01)
  // and returned with their age, so the page can label them (L-09).
  var PLACES_CACHE_KEY = 'safelife-safe-places-v1';
  function readPlacesCache(lat, lng) {
    try {
      var raw = localStorage.getItem(PLACES_CACHE_KEY);
      if (!raw) return null;
      var c = JSON.parse(raw);
      if (!c || !c.places || !c.places.length) return null;
      if (Date.now() - c.ts > 3600e3) return null;
      if (haversine(lat, lng, c.lat, c.lng) > 2000) return null;
      var places = validatePlaces(c.places);
      if (!places) return null;
      return { places: places, ageMs: Date.now() - c.ts };
    } catch (e) { return null; }
  }
  function savePlacesCache(lat, lng, places) {
    try {
      localStorage.setItem(PLACES_CACHE_KEY, JSON.stringify({ lat: lat, lng: lng, places: places, ts: Date.now() }));
    } catch (e) { /* storage unavailable (private mode, WebView) - map still works */ }
  }

  function fetchPlaces(lat, lng) {
    // Google Places prediction first (15s: the backend runs four
    // parallel 6s searches). A non-empty answer wins immediately; an
    // empty one - unconfigured key, Places down, budget spent, nothing
    // nearby - is not a result, it falls through to the backend proxy
    // below. No direct Overpass call: exact coordinates must not go to
    // a third party in a plaintext query string (L-15).
    var chain = fetchWithTimeout(BACKEND_URL + '/safe-places/predict?lat=' + lat + '&lng=' + lng, 15000)
      .then(function (data) {
        if (data && Array.isArray(data.places) && data.places.length > 0) {
          placesSource = 'google-places';
          cachedAgeMs = null;
          var valid = validatePlaces(data.places);
          if (valid) return valid;
          throw new Error('Places prediction failed validation');
        }
        throw new Error('Places prediction empty' + (data && data.reason ? ': ' + data.reason : ''));
      });
    chain = chain.catch(function () {
      return fetchWithTimeout(BACKEND_URL + '/safe-places?lat=' + lat + '&lng=' + lng, 29000)
        .then(function (data) {
          placesSource = data && data.provider === 'google-places' ? 'google-places' : 'overpass';
          cachedAgeMs = null;
          // Backend proxy returns the raw Overpass shape ({ elements });
          // a { success: false } body is a failed lookup, not places.
          if (data && data.success === false) throw new Error('Backend: ' + (data.error || 'lookup failed'));
          return parseOverpass(data);
        });
    });
    return chain;
  }

  // L-15: routing goes through the backend /route proxy (server-side
  // OSRM, 25 km cap) - the browser never sends exact coordinates to
  // OSRM in a query string. The proxy answers { coordinates, ... };
  // adapt it to the { geometry: { coordinates } } shape loadRoute uses.
  function fetchRoute(fromLat, fromLng, toLat, toLng) {
    var url = BACKEND_URL + '/route?fromLat=' + fromLat + '&fromLng=' + fromLng
      + '&toLat=' + toLat + '&toLng=' + toLng;
    return fetch(url)
      .then(function (r) { if (!r.ok) throw new Error('Route ' + r.status); return r.json(); })
      .then(function (data) {
        if (data && data.success && Array.isArray(data.coordinates) && data.coordinates.length >= 2) {
          return { geometry: { coordinates: data.coordinates } };
        }
        throw new Error('No route');
      });
  }

  function accuracyCircleFeature(lat, lng, radiusM) {
    var radius = Math.min(radiusM, 50000);
    var earthRadiusM = 6371008.8;
    var angularDistance = radius / earthRadiusM;
    var lat1 = lat * Math.PI / 180;
    var lng1 = lng * Math.PI / 180;
    var points = [];
    var steps = 48;
    for (var i = 0; i <= steps; i++) {
      // Reverse bearing order to keep the GeoJSON exterior ring counterclockwise.
      var bearing = -i * 2 * Math.PI / steps;
      var lat2 = Math.asin(
        Math.sin(lat1) * Math.cos(angularDistance) +
        Math.cos(lat1) * Math.sin(angularDistance) * Math.cos(bearing)
      );
      var lng2 = lng1 + Math.atan2(
        Math.sin(bearing) * Math.sin(angularDistance) * Math.cos(lat1),
        Math.cos(angularDistance) - Math.sin(lat1) * Math.sin(lat2)
      );
      points.push([lng2 * 180 / Math.PI, lat2 * 180 / Math.PI]);
    }
    return {
      type: 'Feature',
      properties: { accuracyM: radiusM },
      geometry: { type: 'Polygon', coordinates: [points] }
    };
  }


  function init() {
    if (typeof maplibregl === 'undefined') {
      showError('Map library failed to load. Check your connection and try again.');
      return;
    }

    var input = readInput();
    var userLat = input.lat, userLng = input.lng;
    var userAccuracyM = input.accuracyM;
    var hasUserLocation = input.source !== 'default';
    var fixAgeMs = input.fixAgeMs || -1; // P1: -1 = no stamp (fresh or default centre)

    // The sandboxed iframe (the app's MAP tab) has an opaque origin,
    // and MapLibre creates its tile workers synchronously inside
    // `new Map()` (Style -> Dispatcher -> acquire -> new Worker).
    // Pointing the worker at a same-origin file (f637311) throws
    // SecurityError there - an https URL is never same-origin
    // with an opaque origin - so init died before the map existed and
    // the 10 s watchdog reported a total failure. The default Blob-URL
    // worker is same-opaque-origin, so it constructs fine. No
    // setWorkerUrl call.
    // Raster-first (round 8): the embedded view painted vector only
    // after an ~8 s black wait - the vector tiles never reached
    // loaded() inside the sandbox, and the watchdog fell back to Esri
    // raster every time (4 Dec retest). The top-level view never had a
    // measured vector paint either, so both views start on the Esri
    // raster style, which is observed painting in ~1-2 s. The bright
    // vector labels go with it - Esri raster carries its own labels;
    // accept them, no new label layer. vector-style.json is deleted.
    var embedded = window.self !== window.top;
    var nativeHost = !!(window.ReactNativeWebView && window.ReactNativeWebView.postMessage);
    function sendToHost(message) {
      var encoded = JSON.stringify(message);
      if (embedded) window.parent.postMessage(encoded, '*');
      else if (nativeHost) window.ReactNativeWebView.postMessage(encoded);
    }
    // Esri raster basemap - keyless, dark theme, real tiles verified
    // to z16 only: z17+ returns the service's identical 2,521-byte
    // "Map data not yet available" placeholder tile (verified 4 Dec
    // by hash), so the source caps at maxzoom 16 and MapLibre
    // upscales z16 tiles instead of requesting the watermark.
    // (CARTO raster returns an "API KEY REQUIRED" error tile with no
    // key, verified 30 Nov 21:53, so raster means Esri, never CARTO.)
    var rasterStyle = {
      version: 8,
      sources: { esri: { type: 'raster', tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}'], tileSize: 256, maxzoom: 16, attribution: 'Esri, HERE, Garmin, (c) OpenStreetMap contributors' } },
      layers: [{ id: 'esri', type: 'raster', source: 'esri' }]
    };
    var map = new maplibregl.Map({
      container: 'map',
      style: rasterStyle,
      center: [userLng, userLat],
      zoom: 15,
      pitch: 60,
      bearing: 0,
      attributionControl: false,
      // P2: separates fetch vs parse vs glyph time in the Resource
      // Timing entries, so the next measurement can tell which leg
      // is slow instead of guessing from the total.
      collectResourceTiming: true
    });
    // Zoom + attribution at top-right: the bottom card spans the full width
    // at the bottom, so bottom-right controls rendered underneath it -
    // invisible and unclickable. Legend moved down to clear them.
    map.addControl(new maplibregl.AttributionControl({ compact: true }), 'top-right');
    map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'top-right');
    // "Locate me" button (top-right): a plain button, not the stock
    // GeolocateControl - the stock control moves the camera itself on
    // every fix (fitBounds to the fix's accuracy circle), so a coarse
    // fix zoomed the map out to unloaded tiles and then our own flyTo
    // fought it back to the wrong city. This button only fetches the
    // coords; the single camera move lives in setUserLocation, gated
    // on accuracy by locateMe. Same stock icon classes, so it looks
    // identical. The page draws its own pulsing user dot.
    var locateBtn = document.createElement('button');
    locateBtn.type = 'button';
    locateBtn.className = 'maplibregl-ctrl-geolocate';
    locateBtn.title = 'Find my location';
    locateBtn.setAttribute('aria-label', 'Find my location');
    var locateIcon = document.createElement('span');
    locateIcon.className = 'maplibregl-ctrl-icon';
    locateBtn.appendChild(locateIcon);
    locateBtn.addEventListener('click', function () { locateMe(true); });
    map.addControl({
      onAdd: function () {
        var group = document.createElement('div');
        group.className = 'maplibregl-ctrl maplibregl-ctrl-group';
        group.appendChild(locateBtn);
        return group;
      },
      onRemove: function () { locateBtn.remove(); }
    }, 'top-right');

    // The automatic fix can land seconds after load; if the user has
    // already panned away, it must not yank the camera back.
    // (Programmatic moves carry no originalEvent, so only real
    // user input sets this.)
    var userMoved = false;
    map.on('movestart', function (e) { if (e && e.originalEvent) userMoved = true; });

    // A lost GL context blanks the canvas with no message; MapLibre
    // restores it on its own, but say so in the status line so the
    // next retest can tell a context loss from a tile/style failure.
    map.on('webglcontextlost', function () {
      document.getElementById('status').textContent = 'Map graphics interrupted - restoring...';
    });
    map.on('webglcontextrestored', function () {
      document.getElementById('status').textContent = 'Map restored';
    });

    // MapLibre is the fast, reliable base experience. Deck.gl is an
    // optional enhancement loaded only after the basemap has painted.
    // Keep a MapLibre marker/route layer active while the larger 3D
    // bundle downloads or if WebGL cannot initialize it.
    var overlay = null;

    var state = { places: [], nearest: null, route: null, showRoute: true, pulse: 0 };
    var fittedView = false; // fit-to-nearest runs once, on first places load
    // Round 8: a column tap pins the user's selection - background
    // refreshes must not re-select rank #1 or re-route (applyPlaces
    // below honours this).
    var userSelected = false;

    // Smoothness: the old code rebuilt EVERY deck layer 60x/s for the
    // pulsing dot, which janked low-end phones. Static layers (user dot,
    // columns, labels, route) are built once and cached; each tick only
    // rebuilds the small halo. Callers set staticDirty when data moves.
    var staticLayers = null;
    var staticDirty = true;


    function ensureMapLibreLayers() {
      if (!map.getSource('safelife-places')) {
        map.addSource('safelife-places', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
        map.addLayer({
          id: 'safelife-places-circles', type: 'circle', source: 'safelife-places',
          paint: {
            'circle-radius': 8,
            'circle-color': ['match', ['get', 'category'], 'police', '#3b82f6', 'hospital', '#ef4444', 'crowd', '#f59e0b', 'university', '#22c55e', 'hostel', '#a855f7', '#64748b'],
            'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2
          }
        });
      }
      if (!map.getSource('safelife-user-accuracy')) {
        map.addSource('safelife-user-accuracy', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
        map.addLayer({
          id: 'safelife-user-accuracy-fill', type: 'fill', source: 'safelife-user-accuracy',
          paint: { 'fill-color': '#22d3ee', 'fill-opacity': 0.12 }
        });
        map.addLayer({
          id: 'safelife-user-accuracy-line', type: 'line', source: 'safelife-user-accuracy',
          paint: { 'line-color': '#22d3ee', 'line-opacity': 0.7, 'line-width': 1.5 }
        });
      }
      if (!map.getSource('safelife-user')) {
        map.addSource('safelife-user', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
        map.addLayer({
          id: 'safelife-user-dot', type: 'circle', source: 'safelife-user',
          paint: { 'circle-radius': 7, 'circle-color': '#22d3ee', 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 2 }
        });
      }
      if (!map.getSource('safelife-route')) {
        map.addSource('safelife-route', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
        map.addLayer({
          id: 'safelife-route-line', type: 'line', source: 'safelife-route',
          paint: { 'line-color': '#22d3ee', 'line-width': 4, 'line-opacity': 0.9 }
        });
      }
      map.on('click', 'safelife-places-circles', function (event) {
        var feature = event.features?.[0];
        if (!feature?.properties) return;
        var selected = state.places.find(function (place) { return String(place.id) === String(feature.properties.id); });
        if (selected) { userSelected = true; selectPlace(selected); }
      });
      map.on('mouseenter', 'safelife-places-circles', function () { map.getCanvas().style.cursor = 'pointer'; });
      map.on('mouseleave', 'safelife-places-circles', function () { map.getCanvas().style.cursor = ''; });
    }

    function syncMapLibreLayers() {
      if (!map.getSource('safelife-places') || !map.isStyleLoaded()) return;
      var placeFeatures = state.places.map(function (place) {
        return {
          type: 'Feature',
          properties: { id: String(place.id), name: place.name, category: place.category },
          geometry: { type: 'Point', coordinates: [place.lng, place.lat] }
        };
      });
      map.getSource('safelife-places').setData({ type: 'FeatureCollection', features: placeFeatures });
      var userFeatures = hasUserLocation ? [{
        type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [userLng, userLat] }
      }] : [];
      map.getSource('safelife-user').setData({ type: 'FeatureCollection', features: userFeatures });
      var accuracyFeatures = hasUserLocation && userAccuracyM !== null && userAccuracyM > 0
        ? [accuracyCircleFeature(userLat, userLng, userAccuracyM)]
        : [];
      map.getSource('safelife-user-accuracy').setData({ type: 'FeatureCollection', features: accuracyFeatures });
      var routeCoords = state.showRoute && state.route?.geometry?.coordinates;
      var routeFeatures = routeCoords && routeCoords.length >= 2 ? [{
        type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: routeCoords }
      }] : [];
      map.getSource('safelife-route').setData({ type: 'FeatureCollection', features: routeFeatures });
    }

    function buildStaticLayers() {
      var layers = [];
      if (hasUserLocation) {
        layers.push(new deck.ScatterplotLayer({
          id: 'user', data: [{ position: [userLng, userLat] }],
          getPosition: function (d) { return d.position; },
          getRadius: 10, getFillColor: [34, 211, 238], getLineColor: [255, 255, 255],
          stroked: true, lineWidthMinPixels: 3, radiusUnits: 'pixels', pickable: false
        }));
      }
      // Safe places as 3D columns
      layers.push(new deck.ColumnLayer({
        id: 'places', data: state.places,
        getPosition: function (d) { return [d.lng, d.lat]; },
        getElevation: function (d) { return d.category === 'police' ? 320 : 200; },
        getFillColor: function (d) { return CATEGORY_COLORS[d.category] || CATEGORY_COLORS.other; },
        radius: 55, elevationScale: 1, extruded: true, pickable: true,
        // Round 9 (H1): elevated geometry failed the depth test
        // against the raster ground plane, so columns vanished once
        // tiles painted while z=0 layers stayed visible. No MapLibre
        // 3D is left to depth-test against (buildings layer deleted),
        // so draw in deck order, always above the raster.
        parameters: { depthTest: false },
        onClick: function (info) { if (info.object) { userSelected = true; selectPlace(info.object); } }
      }));
      // Place name labels - anchored ABOVE the column tops (column height +
      // 30 m) so the column never occludes the text: at ground level the
      // depth test hid the middle of each label behind its own column.
      layers.push(new deck.TextLayer({
        id: 'labels', data: state.places,
        getPosition: function (d) { return [d.lng, d.lat, (d.category === 'police' ? 320 : 200) + 30]; },
        getText: function (d) { return d.name; },
        // Round 11: sizeUnits defaults to 'meters', so 13 meant a
        // 13-metre-tall label - ~3 px at the settled zoom, invisible.
        // Pixels keeps names legible at any zoom.
        getSize: 13, sizeUnits: 'pixels', getColor: [244, 246, 251], getPixelOffset: [0, -10],
        fontFamily: 'system-ui, sans-serif', characterSet: 'auto', pickable: false,
        // Round 9 (H1): same depth-test failure as the columns - the
        // labels sit above the column tops, so they need the same fix.
        parameters: { depthTest: false },
        // Round 11: the CollisionFilterExtension hid EVERY label in
        // this scene (verified in isolation: extension on = zero
        // labels, off = labels render) - dense-centre overlap is
        // cosmetic, invisible names are a functional loss, so the
        // extension goes and labels always draw.
      }));
      // Route line to nearest safe place
      if (state.showRoute && state.route) {
        layers.push(new deck.PathLayer({
          id: 'route', data: [{ path: state.route.geometry.coordinates }],
          getPath: function (d) { return d.path; },
          getColor: [34, 211, 238], getWidth: 6, widthMinPixels: 4,
          rounded: true, pickable: false
        }));
      }
      return layers;
    }

    function renderLayers() {
      syncMapLibreLayers();
      if (!overlay || typeof deck === 'undefined') return;
      if (staticDirty || !staticLayers) { staticLayers = buildStaticLayers(); staticDirty = false; }
      // Pulsing halo - the only layer that moves every tick.
      var layers = hasUserLocation ? [new deck.ScatterplotLayer({
        id: 'user-pulse', data: [{ position: [userLng, userLat] }],
        getPosition: function (d) { return d.position; },
        getRadius: 18 + state.pulse * 12, getFillColor: [34, 211, 238, 48],
        radiusUnits: 'pixels', pickable: false
      })] : [];
      layers = layers.concat(staticLayers);
      overlay.setProps({ layers: layers });
    }

    // A usable 2D map and clickable safety markers appear with the
    // first basemap paint. The optional 3D renderer loads afterward,
    // so a large bundle or a Deck.gl error cannot block the map.
    map.once('load', function () {
      ensureMapLibreLayers();
      syncMapLibreLayers();
      document.getElementById('loading').classList.add('hidden');
      window.__safemapReady = true;

      var deckScript = document.createElement('script');
      deckScript.src = 'vendor/deck.gl.min.js';
      deckScript.async = true;
      deckScript.onload = function () {
        if (typeof deck === 'undefined' || !deck.MapboxOverlay) {
          document.getElementById('status').textContent = '3D layer unavailable - showing the standard map';
          return;
        }
        try {
          overlay = new deck.MapboxOverlay({ interleaved: true, layers: [] });
          map.addControl(overlay);
          staticDirty = true;
          renderLayers();
        } catch (error) {
          // Intentionally suppress this exception: Deck.gl is optional, and the
          // loaded MapLibre base map must remain usable without the overlay.
          console.warn('Optional Deck.gl overlay failed to initialize; continuing with the base map.', error);
          overlay = null;
          document.getElementById('status').textContent = '3D layer unavailable - showing the standard map';
        }
      };
      deckScript.onerror = function () {
        document.getElementById('status').textContent = '3D layer unavailable - showing the standard map';
      };
      document.head.appendChild(deckScript);
    });

    function fmtAge(ms) {
      var mins = Math.floor(ms / 60000);
      if (mins < 1) return 'cached <1m ago';
      if (mins < 60) return 'cached ' + mins + 'm ago';
      return 'cached ' + Math.floor(mins / 60) + 'h ' + (mins % 60) + 'm ago';
    }

    // P1: the seed fix may be a cached last-known position - say how
    // old it is (only when over a minute) instead of implying fresh.
    function fixAgeLabel() {
      if (!(fixAgeMs > 60000)) return '';
      var mins = Math.round(fixAgeMs / 60000);
      return '  |  location ' + (mins < 60 ? mins + 'm' : Math.floor(mins / 60) + 'h ' + (mins % 60) + 'm') + ' old';
    }

    function locationAccuracyLabel() {
      if (!hasUserLocation) return '';
      return userAccuracyM === null
        ? '  |  GPS accuracy unavailable'
        : '  |  GPS accuracy ±' + fmtAccuracy(userAccuracyM);
    }

    function placesSourceLabel() {
      if (placesSource === 'google-places') return '  |  via Google Places';
      if (placesSource === 'overpass') return '  |  via OpenStreetMap';
      // M-01/L-09: ?places= and cached pins are validated for shape but
      // not from a live lookup - the card says so, with the cache age.
      if (placesSource === 'unverified') {
        return '  |  unverified source' + (cachedAgeMs !== null ? '  |  ' + fmtAge(cachedAgeMs) : '');
      }
      return '';
    }

    // "Kidhar bhaagna hai": bearing from the user to a place, as a
    // compass arrow + cardinal direction for the bottom card.
    var DIR_ARROWS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
    var DIR_NAMES = ['North', 'North-East', 'East', 'South-East', 'South', 'South-West', 'West', 'North-West'];
    function bearingTo(toLat, toLng) {
      var dLng = (toLng - userLng) * Math.PI / 180;
      var lat1 = userLat * Math.PI / 180;
      var lat2 = toLat * Math.PI / 180;
      var y = Math.sin(dLng) * Math.cos(lat2);
      var x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
      return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
    }
    function dirLabel(deg) {
      var i = Math.round(deg / 45) % 8;
      return DIR_ARROWS[i] + ' Run ' + DIR_NAMES[i];
    }

    function selectPlace(place) {
      state.nearest = place;
      // Round 10: display the fetch-time distance, frozen at the
      // predict fix - recomputing haversine from the live dot drifted
      // 4.5 -> 4.0 km between loads on ~4 m of GPS movement.
      var distKm = (typeof place.distanceKm === 'number' && isFinite(place.distanceKm)) ? place.distanceKm : null;
      var dist = distKm !== null ? distKm * 1000 : haversine(userLat, userLng, place.lat, place.lng);
      var mins = (typeof place.walkMinutes === 'number' && isFinite(place.walkMinutes))
        ? place.walkMinutes : Math.max(1, Math.round(dist / 80)); // ~80 m/min walking
      document.getElementById('safeName').textContent = place.name;
      document.getElementById('safeMeta').textContent =
        (CATEGORY_LABELS[place.category] || 'Safe place') + '  |  ' + fmtDistance(dist) + ' away  |  ~' + mins + ' min walk';
      document.getElementById('safeDir').textContent =
        dirLabel(bearingTo(place.lat, place.lng)) + ' - ' + fmtDistance(dist);
      document.getElementById('safeCard').classList.remove('hidden');
      document.getElementById('status').textContent = state.places.length + ' safe places nearby' + placesSourceLabel() + fixAgeLabel() + locationAccuracyLabel() + rejectedFixNote;
    }

    // Round 8: the sandboxed iframe's Origin is null, so the backend
    // sends no ACAO for its /route fetch. Embedded, the parent
    // (map.web.tsx) fetches /route with the app origin and postMessages
    // the geometry back (see the 'route' message below) - the iframe
    // only ever fetches directly when it has a real origin (top-level
    // view / native WebView). A parent that never answers gets the
    // honest "Route unavailable" status after 30 s + one retry, never
    // a hang and never a straight line (round 10).
    // Round 10: no straight-line fallback anywhere - a missing road
    // route is an honest status + a Retry affordance (the Navigate
    // button re-runs loadRoute for the selected place), never a drawn
    // 2-point segment pretending to be a route.
    function routeUnavailable() {
      state.route = null; staticDirty = true; renderLayers();
      document.getElementById('status').textContent = 'Route unavailable - could not load the road route';
      var nav = document.getElementById('navBtn');
      if (nav) nav.textContent = 'Retry route';
    }
    function resetNavLabel() {
      var nav = document.getElementById('navBtn');
      if (nav) nav.textContent = 'Navigate ->';
    }
    var pendingRoute = null; // { place, id, finish, retry, noRetry, timer } awaiting the parent
    var routeReqSeq = 0; // Round 9: request ids, so a late/superseded answer is dropped, not applied
    var placesGen = 0; // Round 10: monotonic generation of applied places payloads (parent + iframe)
    var locateTimer = null; // Round 11: watchdog for a parent locate answer (see locateMe)
    function loadRoute(place) {
      if (embedded) return requestRouteFromParent(place);
      return fetchRoute(userLat, userLng, place.lat, place.lng)
        .then(function (route) {
          // OSRM snaps the route to roads, so it starts/ends away from the
          // user and the place (e.g. user in a lawn, place off-road) - the
          // line then looked like a floating segment. Stitch both endpoints
          // in so the line runs continuously dot -> road -> column.
          var coords = route.geometry.coordinates.slice();
          coords.unshift([userLng, userLat]);
          coords.push([place.lng, place.lat]);
          route.geometry.coordinates = coords;
          state.route = route; staticDirty = true; renderLayers();
          resetNavLabel();
        })
        .catch(function () { routeUnavailable(); });
    }
    function requestRouteFromParent(place) {
      return new Promise(function (resolve) {
        var done = false;
        var attempts = 0;
        function fallback(reason) {
          if (done) return; done = true;
          routeUnavailable();
          resolve();
        }
        function attempt() {
          if (done) return;
          attempts += 1;
          var id = ++routeReqSeq;
          var req = { place: place, id: id, finish: null, retry: null, noRetry: null, timer: null };
          req.finish = function (coords) {
            if (done) return; done = true;
            clearTimeout(req.timer);
            // Round 10: a re-seed supersedes this request (the message
            // handler cleared pendingRoute) - a late Delhi answer must
            // not draw over the Mathura pins.
            if (pendingRoute !== req) { resolve(); return; }
            pendingRoute = null;
            var c = coords.slice();
            c.unshift([userLng, userLat]);
            c.push([place.lng, place.lat]);
            state.route = { geometry: { coordinates: c } };
            staticDirty = true; renderLayers();
            resetNavLabel();
            resolve();
          };
          // A timeout or a parent route-error retries once immediately
          // instead of waiting out the timer - but only for transient
          // failures (timeout / 5xx). A deterministic failure (too-far
          // / bad-request) goes straight to fallback via noRetry: a
          // retry would get the same 400.
          req.retry = function (reason) {
            if (done) return;
            clearTimeout(req.timer);
            if (pendingRoute !== req) { done = true; resolve(); return; } // superseded: a newer request owns the route now
            pendingRoute = null;
            if (attempts < 2) {
              attempt();
            } else {
              fallback(reason);
            }
          };
          req.noRetry = function (reason) {
            if (done) return;
            clearTimeout(req.timer);
            if (pendingRoute !== req) { done = true; resolve(); return; } // superseded
            pendingRoute = null;
            fallback(reason);
          };
          // Round 9: 30 s, not 10 - the parent allows its fetch 15 s
          // plus a cold Render start, so a 10 s timer fired before
          // the answer could land and the late answer was dropped.
          req.timer = setTimeout(function () { req.retry('timeout after 30s'); }, 30000);
          pendingRoute = req;
          window.parent.postMessage(JSON.stringify({ type: 'route-request', id: id, place: { lat: place.lat, lng: place.lng } }), '*');
        }
        attempt();
      });
    }

    // Pulse animation for the user dot - a 100 ms tick is plenty for a
    // 2 s pulse, and it no longer rebuilds every layer 60x/s.
    setInterval(function () {
      if (document.hidden || !hasUserLocation) return;
      state.pulse = (Date.now() % 2000) / 2000;
      renderLayers();
    }, 100);

    // Returns the loadRoute promise when it routes (so a caller can
    // refit on the fresh geometry), else null.
    function applyPlaces(places) {
      state.places = places;
      staticDirty = true;
      if (!places.length) {
        document.getElementById('status').textContent = 'No safe places found nearby' + locationAccuracyLabel();
        document.getElementById('loading').classList.add('hidden');
        renderLayers();
        return null;
      }
      var ranked = places.slice().sort(function (a, b) {
        // Round 10: rank on the stored fetch-time distance when the
        // fetch annotated one - same frozen value the card displays.
        var da = (typeof a.distanceKm === 'number' && isFinite(a.distanceKm)) ? a.distanceKm * 1000 : haversine(userLat, userLng, a.lat, a.lng);
        var db = (typeof b.distanceKm === 'number' && isFinite(b.distanceKm)) ? b.distanceKm * 1000 : haversine(userLat, userLng, b.lat, b.lng);
        return da - db;
      });
      document.getElementById('loading').classList.add('hidden');
      var routed = null;
      if (!userSelected) {
        selectPlace(ranked[0]);
        routed = loadRoute(ranked[0]);
      }
      renderLayers();
      // Google-Maps-like first view: glide the camera so the user and
      // the nearest options are all on screen at once - the closest
      // safe places are the ones that matter when someone is in trouble.
      // Once, on the first places load; the user can pan/zoom after.
      if (!fittedView) {
        fittedView = true;
        var pts = [[userLng, userLat]];
        ranked.slice(0, 5).forEach(function (p) { pts.push([p.lng, p.lat]); });
        var lons = pts.map(function (p) { return p[0]; });
        var lats = pts.map(function (p) { return p[1]; });
        map.fitBounds(
          [[Math.min.apply(null, lons), Math.min.apply(null, lats)],
           [Math.max.apply(null, lons), Math.max.apply(null, lats)]],
          { padding: getMapFitPadding(), maxZoom: 15, duration: 1200 }
        );
      }
      return routed;
    }

    document.getElementById('routeBtn').addEventListener('click', function () {
      state.showRoute = !state.showRoute;
      this.textContent = state.showRoute ? 'Hide route' : 'Show route';
      staticDirty = true; renderLayers();
    });

    // Navigate = Google-Maps-directions behaviour, in-app: tapping it
    // immediately shows the route to the selected safe place and
    // frames the whole route on screen. It is a plain button, not a
    // link: the old <a target="_blank"> never fired inside the
    // sandboxed iframe (sandbox="allow-scripts" has no allow-popups),
    // so the tap did nothing at all.
    // Round 8: always re-fetch for the SELECTED place (the old
    // `if (!state.route)` gate never fired - the first load already
    // set a route - so Navigate redrew the stale line), and the fit
    // runs on the fresh geometry in loadRoute's .then(). Round 10: no
    // route, no fit - fitToRoute returns early without road geometry.
    // Fit the camera into the part of the map that the fixed overlays do not cover.
    // This keeps both the user's GPS dot and route endpoints above the safe-place card.
    function getMapFitPadding() {
      var mapRect = map.getContainer().getBoundingClientRect();
      var width = Math.max(1, mapRect.width || window.innerWidth || 1);
      var height = Math.max(1, mapRect.height || window.innerHeight || 1);
      var edge = Math.max(16, Math.round(Math.min(width, height) * 0.035));
      var maxInset = Math.max(edge, Math.floor(Math.min(width, height) * 0.45));
      var topbar = document.querySelector('.topbar');
      var card = document.getElementById('safeCard');
      var legend = document.getElementById('legend');
      var top = topbar && topbar.offsetHeight
        ? Math.ceil(topbar.getBoundingClientRect().bottom - mapRect.top + edge)
        : edge;
      var bottom = card && !card.classList.contains('hidden') && card.offsetHeight
        ? Math.ceil(mapRect.bottom - card.getBoundingClientRect().top + edge)
        : edge;
      var right = edge;
      if (legend && !legend.classList.contains('hidden') && legend.offsetWidth) {
        right = Math.ceil(mapRect.right - legend.getBoundingClientRect().left + edge);
      }
      top = Math.max(edge, Math.min(maxInset, top));
      bottom = Math.max(edge, Math.min(maxInset, bottom));
      right = Math.max(edge, Math.min(Math.floor(width * 0.45), right));

      // Leave a usable map window on short phone screens. Reduce the
      // bottom inset first because it is the largest overlay.
      var minViewport = Math.max(48, Math.min(96, Math.floor(height * 0.24)));
      var maxVerticalPadding = Math.max(edge * 2, height - minViewport);
      if (top + bottom > maxVerticalPadding) {
        bottom = Math.max(edge, maxVerticalPadding - top);
      }
      if (top + bottom > maxVerticalPadding) {
        top = Math.max(edge, maxVerticalPadding - bottom);
      }
      return { top: top, right: right, bottom: bottom, left: edge };
    }

    function fitToRoute(place) {
      // Round 10: fit only on confirmed road geometry - never on a
      // fallback segment (there is none any more: no route = no fit).
      // map.stop() cancels any in-flight applyPlaces fit before the
      // route fit starts, so the two never fight.
      if (!state.route) return;
      map.stop();
      var coords = state.route.geometry.coordinates;
      var pts = coords && coords.length >= 2 ? coords : [[userLng, userLat], [place.lng, place.lat]];
      var lons = pts.map(function (p) { return p[0]; });
      var lats = pts.map(function (p) { return p[1]; });
      map.fitBounds(
        [[Math.min.apply(null, lons), Math.min.apply(null, lats)],
         [Math.max.apply(null, lons), Math.max.apply(null, lats)]],
        { padding: getMapFitPadding(), maxZoom: 16, duration: 800 }
      );
    }
    function showRouteToSelected() {
      var place = state.nearest;
      if (!place) return;
      state.showRoute = true;
      document.getElementById('routeBtn').textContent = 'Hide route';
      staticDirty = true; renderLayers();
      loadRoute(place).then(function () { fitToRoute(place); });
    }
    document.getElementById('navBtn').addEventListener('click', showRouteToSelected);

    // Let the host app (WebView) push fresh data. M-01: only the page's
    // own origin may do that - any other origin's message is dropped,
    // and the payload is validated like ?places= input. The expected
    // origin comes from the document URL, not location.origin: inside
    // a sandboxed iframe (map.web.tsx) location.origin is the opaque
    // string "null", while the URL still names the real origin the host
    // app posts from. The host app serves this page from its own
    // origin, so the document URL's origin IS the app's origin.
    window.addEventListener('message', function (e) {
      var expectedOrigin;
      try { expectedOrigin = new URL(location.href).origin; }
      catch (err) { return; }
      if (!e.origin || e.origin !== expectedOrigin) return;
      try {
        var d = typeof e.data === 'string' ? JSON.parse(e.data) : e.data;
        if (d && d.type === 'places-request') {
          sendToHost({ type: 'places-request', lat: userLat, lng: userLng });
          return;
        }
        // Round 8 (E2): parent-fetched route geometry. The parent
        // fetches backend /route with the app origin and posts the
        // coordinates back; validate shape like any untrusted input.
        // Coordinates are GeoJSON [lng, lat]. Round 9: the reply
        // carries the request id - an answer whose id is not the
        // current pendingRoute is stale/superseded and is dropped.
        if (d && d.type === 'route' && Array.isArray(d.coordinates) && d.coordinates.length >= 2) {
          var routeValid = d.coordinates.every(function (c) {
            return Array.isArray(c) && c.length >= 2 && validCoords(Number(c[1]), Number(c[0]));
          });
          if (routeValid && pendingRoute && d.id === pendingRoute.id) {
            // Round 11: finish() owns clearing pendingRoute - it
            // bails when a re-seed has already superseded this
            // request, and clears it itself on the good path.
            // Nulling here first made finish() bail on EVERY reply:
            // the reply arrived, validated and matched - then was
            // silently discarded, so no route ever drew and no
            // "Route unavailable" ever showed either.
            pendingRoute.finish(d.coordinates);
          }
          return;
        }
        // Round 9: the parent posts its fetch failure instead of
        // staying silent, so the iframe retries at once rather than
        // waiting out the 30 s timer. Round 10: deterministic failures
        // (too-far / bad-request) are never retried - only timeout/5xx.
        if (d && d.type === 'route-error' && pendingRoute && d.id === pendingRoute.id) {
          if (d.reason === 'too-far' || d.reason === 'bad-request') pendingRoute.noRetry(d.reason);
          else pendingRoute.retry('parent route fetch failed');
          return;
        }
        // Round 11: the parent's answer to a locate request (no live
        // fix / places lookup failed) - say so on screen instead of
        // leaving the "Finding your location..." line up.
        if (d && d.type === 'locate-error') {
          clearTimeout(locateTimer);
          document.getElementById('status').textContent = d.reason === 'no-fix'
            ? 'Could not get your location - the app has no GPS fix yet'
            : 'Could not get your location - places lookup failed, try again';
          return;
        }
        if (d && validCoords(Number(d.lat), Number(d.lng))) {
          // Round 10: generation guard - a payload older than the
          // latest applied one (setup Delhi predict racing the Mathura
          // re-seed) is dropped before it moves the dot or the pins.
          var gen = isFinite(Number(d.gen)) ? Number(d.gen) : null;
          if (gen !== null && gen < placesGen) return;
          clearTimeout(locateTimer); // a parent payload answers a locate request
          // Round 11: a re-seed used to flyTo(zoom 15) on EVERY
          // payload - after the first fitBounds framed user + nearest
          // places, the re-seed yanked the camera tight onto the user
          // and pushed every column off-frame (the settled view showed
          // a flat map + dot only). Only reframe when the centre
          // really moved (>500 m), or for an explicit locate tap
          // (d.locate) - a small refine just moves the dot and the
          // pins, and the camera stays where it is.
          var movedM = hasUserLocation
            ? haversine(userLat, userLng, Number(d.lat), Number(d.lng))
            : Infinity;
          userLat = Number(d.lat); userLng = Number(d.lng);
          userAccuracyM = normalizeAccuracyM(d.accuracyM);
          fixAgeMs = 0;
          hasUserLocation = true;
          if (movedM > 500 || d.locate === true) {
            map.flyTo({ center: [userLng, userLat], zoom: map.getZoom() });
            fittedView = false; // applyPlaces re-fits user + places for the new centre
          }
          staticDirty = true; renderLayers(); // move the user dot to the refined fix
          document.getElementById('status').textContent = 'Location updated' + locationAccuracyLabel();
          var places = validatePlaces(d.places);
          if (places) {
            if (gen !== null) placesGen = gen; else placesGen += 1;
            placesToken++; // drop any in-flight loadPlacesFor for the old centre
            pendingRoute = null; // drop any pending route request for the old centre
            placesSource = d.source === 'google-places' || d.source === 'overpass' ? d.source : 'unverified'; cachedAgeMs = null;
            var routed = applyPlaces(places);
            // Round 9: a refined fix that moves the dot must move the
            // pins AND the route - re-route to the (possibly new)
            // nearest and refit, so the camera frames the route from
            // the new position. applyPlaces already routed when
            // nothing is selected; this covers the user-selected case
            // and re-frames either way. A lat/lng-only message (no
            // places) moves the dot only - the parent follows with a
            // places re-seed, and routing to stale-city pins would
            // draw a bogus cross-country line.
            if (state.nearest) {
              var place = state.nearest;
              var rp = routed || loadRoute(place);
              if (rp && rp.then) rp.then(function () { fitToRoute(place); });
            }
          }
        }
      } catch (err) { /* ignore malformed messages */ }
    });

    // Seed any data already available. The loading state ends only after
    // MapLibre emits its first map load (above), not before the basemap can
    // actually be seen.
    renderLayers();

    // Places for a location: cached first (instant columns), then a
    // background refresh. A failed refresh never blanks the map - it only
    // updates the status line. The token drops stale results when the
    // user moves (e.g. geolocation lands after the default-centre fetch
    // started) so an old response can't overwrite the new location.
    var placesToken = 0;
    function loadPlacesFor(lat, lng) {
      var token = ++placesToken;
      placesSource = null; // fresh fetch: label only what this fetch serves
      cachedAgeMs = null;
      var cached = readPlacesCache(lat, lng);
      if (cached) {
        // L-09/M-01: cached pins render instantly but are labelled
        // unverified + aged - never as a live lookup.
        placesSource = 'unverified';
        cachedAgeMs = cached.ageMs;
        applyPlaces(cached.places);
      } else {
        document.getElementById('status').textContent = 'Finding safe places nearby...' + locationAccuracyLabel();
      }
      fetchPlaces(lat, lng)
        .then(function (places) {
          if (token !== placesToken) return;
          savePlacesCache(lat, lng, places); applyPlaces(places);
        })
        .catch(function (e) {
          if (token !== placesToken) return;
          // Round 10: a failed refresh never overwrites the live
          // status while pins are on screen - and when there is
          // nothing to show, name the reason the fetch chain knows.
          if (!cached && state.places.length === 0) document.getElementById('status').textContent = 'Safe places unavailable - ' + (e?.message || 'check connection') + locationAccuracyLabel();
        });
    }

    // A fix coarser than this is a wrong city, not a position:
    // desktop Chrome's network location can report a fix ~150 km off
    // (Delhi user, Mathura fix) with a huge accuracy radius, and
    // accepting it yanks the camera there and reloads places for the
    // wrong place. Rejected fixes leave the camera alone and say so.
    var GEO_MAX_ACCURACY_M = 5000;
    var rejectedFixNote = '';
    function fmtAccuracy(m) {
      return m >= 1000 ? Math.round(m / 1000) + ' km' : Math.round(m) + ' m';
    }
    function locateMe(manual) {
      // Round 11: the sandboxed iframe (allow-scripts, opaque origin)
      // cannot use geolocation - the browser denies it - so a manual
      // tap asks the parent for the app's live fix instead of failing
      // with the generic line. The parent answers with a full places
      // payload (same shape as a re-seed, flagged locate) or a
      // locate-error; silence for 8 s gets an honest timeout line.
      if (embedded || nativeHost) {
        document.getElementById('status').textContent = 'Finding your location...';
        sendToHost({ type: 'locate-request', manual: !!manual });
        clearTimeout(locateTimer);
        locateTimer = setTimeout(function () {
          document.getElementById('status').textContent = 'Could not confirm your location - try again';
        }, 45000);
        return;
      }
      if (!navigator.geolocation) {
        if (manual) document.getElementById('status').textContent = 'Location not available on this device';
        return;
      }
      locateBtn.classList.add('maplibregl-ctrl-geolocate-waiting');
      navigator.geolocation.getCurrentPosition(
        function (pos) {
          locateBtn.classList.remove('maplibregl-ctrl-geolocate-waiting');
          var acc = pos.coords && isFinite(pos.coords.accuracy) ? pos.coords.accuracy : Infinity;
          if (acc > GEO_MAX_ACCURACY_M) {
            rejectedFixNote = '  |  location too imprecise (+/-' + fmtAccuracy(acc) + ')';
            document.getElementById('status').textContent =
              'Location too imprecise (+/-' + fmtAccuracy(acc) + ') - keeping current view';
            return;
          }
          rejectedFixNote = '';
          // Automatic fix only: never yank the camera after the user
          // has panned away from the default view.
          if (!manual && userMoved) return;
          setUserLocation(pos.coords.latitude, pos.coords.longitude, acc);
        },
        function (e) {
          locateBtn.classList.remove('maplibregl-ctrl-geolocate-waiting');
          // Round 11: name the real reason (1 denied / 2 unavailable /
          // 3 timeout) instead of the same line for all three.
          var failure = e?.code === 1 ? 'location denied in this browser' : 'location unavailable';
          if (e?.code === 3) failure = 'location timed out';
          if (manual || input.source === 'default') document.getElementById('status').textContent = 'Could not confirm your location - ' + failure;
        },
        { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 }
      );
    }

    // Move the map + user dot + places to a new position (geolocation,
    // "locate me" button). Rendered immediately; places reload for it.
    function setUserLocation(lat, lng, accuracyM) {
      userLat = lat; userLng = lng;
      userAccuracyM = normalizeAccuracyM(accuracyM);
      fixAgeMs = 0;
      hasUserLocation = true;
      map.flyTo({ center: [userLng, userLat], zoom: 15 });
      staticDirty = true; renderLayers();
      document.getElementById('status').textContent = 'Location updated' + locationAccuracyLabel();
      loadPlacesFor(userLat, userLng);
    }

    if (input.places && input.places.length) {
      // ?places= transport (the app's 1-2 s fast-paint path): kept, but
      // the pins are validated at parse time and labelled unverified
      // (M-01) - a crafted link can no longer pass as a live lookup -
      // unless the parent proved provenance (placesSource=google-places,
      // allowlisted in readInput), in which case the honest label is
      // 'via Google Places'.
      placesSource = input.placesSource === 'google-places' || input.placesSource === 'overpass'
        ? input.placesSource
        : 'unverified';
      cachedAgeMs = null;
      applyPlaces(input.places);
    } else if (input.source === 'default') {
      // The default centre is camera-only. Never look up local places or
      // draw a user marker until a real location has been confirmed.
      document.getElementById('status').textContent = 'Finding your location...';
      locateMe(false);
    } else if (embedded || nativeHost) {
      document.getElementById('status').textContent = 'Finding safe places nearby...';
      sendToHost({ type: 'places-request', lat: userLat, lng: userLng });
    } else {
      loadPlacesFor(userLat, userLng);
    }
  }

  // The error overlay's retry: wired here, not in init, so it works
  // even when init itself threw.
  document.getElementById('retryBtn').addEventListener('click', function () { location.reload(); });

  // If the libraries never arrive, the spinner used to hang forever with no
  // explanation. After 10 s without a ready map, say so (skipped when init
  // already showed its own error).
  setTimeout(function () {
    if (!window.__safemapReady && !document.getElementById('loading').classList.contains('hidden')) {
      showError('Map failed to load. Check your connection and try again.');
    }
  }, 10000);

  // A map that never constructs (dead WebGL context after a GPU
  // hiccup, bad state on reload) used to fail silently until the 10 s
  // watchdog showed a generic error. Fail loudly here instead: name
  // the real error and offer a retry.
  function initSafe() {
    try { init(); }
    catch (err) {
      showError('Couldn\'t start the map' + (err?.message ? ' - ' + err.message : '') + '. Try again.');
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initSafe);
  } else {
    initSafe();
  }
})();


