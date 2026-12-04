// WEB branch of the Safe Map tab. The native branch renders the map
// inside a react-native-webview WebView, which is unsupported on web
// ("React Native WebView does not support this platform") — so on web
// the same page loads in a plain iframe. Same setup as map.tsx
// (cached places + live position + URL params); Expo/Metro picks this
// file for web builds automatically (*.web.tsx). It does NOT import
// the native map screen — that would pull react-native-webview into
// the web bundle. All window/document access is inside useEffect, so
// the Node static render is safe.
//
// Places ride in the URL (?places=) because an iframe has no JS
// injection: only the fields the page reads (id/lat/lng/name/
// category), capped at 50, so the URL stays short. The page also
// keeps its own localStorage cache and self-fetch as fallback.
import AsyncStorage from '@react-native-async-storage/async-storage';
import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { Theme } from '@/constants/theme';
import { getBackendUrl } from '@/utils/backendUrl';
import { calculateDistance } from '@/utils/escapeLogic';
import { getFastFix, getFreshFix } from '@/utils/location';

const DEFAULT_MAP_URL = 'https://safelife-ai.vercel.app/safe-map';
const MAX_URL_PLACES = 50;

interface MapPlace {
  id: string | number;
  lat: number;
  lng: number;
  name?: string;
  category?: string;
  // Round 10: fetch-time straight-line distance, frozen at the predict
  // fix — the map page displays it instead of recomputing live.
  distanceKm?: number | null;
  walkMinutes?: number | null;
}

// Round 9: one mapping for predict payloads — the setup fetch and the
// refined-fix re-seed both shape the backend list the same way.
function toMapPlaces(list: unknown): MapPlace[] {
  if (!Array.isArray(list)) return [];
  return list
    .filter(
      (p) =>
        p &&
        typeof (p as { lat?: unknown }).lat === 'number' &&
        typeof (p as { lng?: unknown }).lng === 'number'
    )
    .slice(0, MAX_URL_PLACES)
    .map((p) => {
      const q = p as {
        id?: string | number;
        lat: number;
        lng: number;
        name?: unknown;
        category?: unknown;
        distanceKm?: unknown;
        walkMinutes?: unknown;
      };
      return {
        id: q.id ?? `${q.lat},${q.lng}`,
        lat: q.lat,
        lng: q.lng,
        name: typeof q.name === 'string' ? q.name : undefined,
        category: typeof q.category === 'string' ? q.category : undefined,
        distanceKm: typeof q.distanceKm === 'number' && Number.isFinite(q.distanceKm) ? q.distanceKm : undefined,
        walkMinutes: typeof q.walkMinutes === 'number' && Number.isFinite(q.walkMinutes) ? q.walkMinutes : undefined,
      };
    });
}

export default function SafeMapScreen() {
  const [mapUrl, setMapUrl] = useState<string | null>(null);
  const [error, setError] = useState('');
  // Callback ref (not useRef<View>): the View's ref type is the
  // native element, and on web that IS the DOM node the iframe needs.
  // A block-body callback returns undefined, so React 19 does not
  // mistake the assignment for a cleanup function.
  const containerRef = useRef<HTMLElement | null>(null);
  // Round 8: the iframe element (postMessage target + message source
  // check), the latest known seed (refined fixes land here), and the
  // seed the currently painted URL was built with.
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const seedRef = useRef<{ lat: number; lng: number } | null>(null);
  const paintedSeedRef = useRef<{ lat: number; lng: number } | null>(null);
  // Round 9: has the iframe's page finished loading (so a postMessage
  // will be heard), and a pins payload waiting for that load.
  const iframeLoadedRef = useRef(false);
  const forwardOnLoadRef = useRef<{ lat: number; lng: number; places: MapPlace[]; gen: number } | null>(null);
  // Round 10: monotonic generation for places payloads — the iframe
  // drops any payload older than the latest it applied, so a slow
  // setup-Delhi predict can never overwrite a Mathura re-seed.
  const placesGenRef = useRef(0);
  const makePlacesPayload = (lat: number, lng: number, places: MapPlace[]) => ({
    lat,
    lng,
    places,
    source: 'google-places' as const,
    gen: ++placesGenRef.current,
  });

  useEffect(() => {
    let cancelled = false;
    const setup = async () => {
      const base = process.env.EXPO_PUBLIC_MAP_URL || '/safe-map';

      let lat = 28.6139;
      let lng = 77.2090;
      let places: MapPlace[] = [];

      try {
        const cached = await AsyncStorage.getItem('safePlacesCache');
        if (cached) {
          const parsed: unknown = JSON.parse(cached);
          // Round 9: home stamps the cache {lat, lng, ts, places} —
          // unwrap the stamped shape (fresh only); legacy bare arrays pass through.
          const stamped = parsed && typeof parsed === 'object' ? (parsed as { places?: unknown; ts?: unknown }) : null;
          const stampedFresh = !stamped || (typeof stamped.ts === 'number' && Date.now() - stamped.ts < 5 * 60 * 1000);
          const cachedList = stamped && Array.isArray(stamped.places) ? stamped.places : parsed;
          if (Array.isArray(cachedList) && stampedFresh) {
            places = cachedList
              .filter((p) => p && typeof p.lat === 'number' && typeof p.lng === 'number')
              .slice(0, MAX_URL_PLACES)
              .map((p) => ({
                id: p.id ?? `${p.lat},${p.lng}`,
                lat: p.lat,
                lng: p.lng,
                name: typeof p.name === 'string' ? p.name : undefined,
                category: typeof p.category === 'string' ? p.category : undefined,
                // Round 10: cached pins keep their fetch-time distance.
                distanceKm: typeof p.distanceKm === 'number' && Number.isFinite(p.distanceKm) ? p.distanceKm : undefined,
                walkMinutes: typeof p.walkMinutes === 'number' && Number.isFinite(p.walkMinutes) ? p.walkMinutes : undefined,
              }));
          }
        }
      } catch {
        // Cache is optional — the map page fetches places itself.
      }

      // P1: never await a fresh GPS fix before painting the map when
      // a cached fix exists — getFastFix returns the cached last-known
      // fix instantly (and refines in the background; the page
      // re-centres itself when the fresh fix lands). Round 10: with
      // NO cached fix, the 30 s wait below runs before painting —
      // painting the Delhi default instead seeded the wrong city and
      // the race it caused. fixAgeMs stamps how stale the seed is, so
      // the page never mistakes a cached fix for fresh.
      let fixAgeMs = -1;
      // Round 8 (E4): take the refined background fix too — the seed
      // must not stay frozen at setup time. The callback re-seeds the
      // iframe with fresh coords + predict pins (and updates seedRef
      // so the route fetch uses fresh coords); if no iframe exists
      // yet, the onload handler below forwards the payload instead.
      // Round 9: the refined fix RE-SEEDS the map — re-fetch predict
      // at the new fix and post ONE atomic {lat, lng, places, source,
      // gen} message to the live iframe, so the pins and the route
      // move with the dot. Never the dot alone (round 10: the bare
      // {lat, lng} post is deleted — it left Delhi pins under a
      // Mathura dot), never a silent fall back to the Delhi default.
      // If the iframe is not listening yet, the payload waits in
      // forwardOnLoadRef and the onload handler forwards it. A failed
      // predict leaves the old pins standing — the honest fallback,
      // not a silent re-seed to the wrong city.
      const fast = await getFastFix((fix) => {
        seedRef.current = { lat: fix.latitude, lng: fix.longitude };
        void (async () => {
          try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 15000);
            const res = await fetch(
              `${getBackendUrl()}/safe-places/predict?lat=${fix.latitude}&lng=${fix.longitude}`,
              { signal: controller.signal }
            );
            clearTimeout(timer);
            if (!res.ok) return;
            const data: unknown = await res.json();
            const places = toMapPlaces((data as { places?: unknown })?.places);
            if (places.length === 0) return;
            const payload = makePlacesPayload(fix.latitude, fix.longitude, places);
            const live = iframeRef.current;
            if (live && iframeLoadedRef.current) {
              live.contentWindow?.postMessage(payload, '*');
            } else {
              forwardOnLoadRef.current = payload;
            }
          } catch {
            // Predict failed — the old pins stay; the dot does not
            // move without them.
          }
        })();
      });
      // Round 10: no cached fix on a direct-URL load (the cache is
      // memory-only on web, and getLastKnownPositionAsync returns null
      // in a browser) — wait up to 30 s for a real fix instead of
      // painting the Delhi default. getFreshFix takes the timeout
      // (8 s default); the background refine above already timed out
      // by the time this runs, so there is no duplicate callback.
      let fix = fast;
      if (!fix) fix = await getFreshFix(30000);
      if (fix) {
        lat = fix.latitude;
        lng = fix.longitude;
        fixAgeMs = Date.now() - fix.timestamp;
      }
      seedRef.current = fix ? { lat, lng } : null;

      // The cache is a bare array — no location, no timestamp — so it
      // can be pins fetched somewhere else entirely (1 Dec retest:
      // 48 cached pins, nearest 111.8 km from the centre, so the
      // viewport held no columns). The writer only queries police
      // within 20 km and the rest within 10 km, so a genuine cache
      // for THIS centre always has a pin within 20 km; a nearest pin
      // farther out proves the cache belongs to another place. Drop
      // it and let the predict fetch below supply live pins for this
      // centre instead of drawing columns a hundred kilometres away.
      // Round 8: tightened to ~5 km — a genuine cache for this centre
      // always has a NEAR pin, and a farther nearest is how the
      // cache→predict handover flipped the nearest place between
      // loads. Dropped pins paint lat/lng-only; the page's own
      // predict-first chain + the parent predict fetch below supply
      // live pins.
      const MAX_CACHE_NEAREST_M = 5_000;
      // Round 10: without a real fix there is no centre to measure
      // nearness from — drop the cached pins outright; the page's own
      // geolocation chain supplies live pins for the real fix.
      if (!fix) places = [];
      else if (places.length > 0) {
        const nearestM = Math.min(
          ...places.map((p) => calculateDistance(lat, lng, p.lat, p.lng))
        );
        if (nearestM > MAX_CACHE_NEAREST_M) places = [];
      }

      if (cancelled) return;
      if (!fix) {
        // Round 10: Delhi is never a seed — only a last-resort camera
        // centre inside the page, with no places fetch. Paint the bare
        // URL (no lat/lng params) so readInput() returns source
        // 'default' and the iframe's own locateMe + loadPlacesFor run
        // on the real fix when it lands.
        setMapUrl(base);
        paintedSeedRef.current = null;
        return;
      }
      const params = `lat=${lat}&lng=${lng}${fixAgeMs >= 0 ? `&fixAgeMs=${fixAgeMs}` : ''}`;
      // Provenance rides with the pins: predict pins are labelled
      // 'via Google Places' by the page; cache pins stay unverified.
      const buildUrl = (pls: MapPlace[], source?: 'google-places') =>
        pls.length > 0
          ? `${base}?${params}&places=${encodeURIComponent(JSON.stringify(pls))}${source === 'google-places' ? '&placesSource=google-places' : ''}`
          : `${base}?${params}`;
      // Paint now with whatever we have (cached places or none) —
      // the predict fetch below must not hold the first paint hostage.
      setMapUrl(buildUrl(places));
      paintedSeedRef.current = { lat, lng };

      // Always fetch the prediction behind the first paint. The
      // standalone page runs this same predict-first chain itself,
      // while the cache above is Overpass data (up to 50 pins, never
      // from a live lookup at this centre), so fetching only on an
      // empty cache left the embedded view showing a different source
      // and count (48 unverified) from the standalone (20 via Google
      // Places). The parent fetches because the iframed page cannot:
      // its sandboxed opaque origin fails the backend CORS allowlist.
      // Round 9: on success the pins go into the LIVE iframe by
      // postMessage — the old setMapUrl reloaded the whole page
      // (second JS parse + tile fetch) and cost the 5–7 s paint.
      // On failure the painted cache — or the page's honest
      // "unavailable" status — stays, a failed refresh never blanks
      // the map.
      {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 15000);
          const res = await fetch(
            `${getBackendUrl()}/safe-places/predict?lat=${lat}&lng=${lng}`,
            { signal: controller.signal }
          );
          clearTimeout(timer);
          if (res.ok) {
            const data: unknown = await res.json();
            const fetched = toMapPlaces((data as { places?: unknown })?.places);
            if (fetched.length > 0 && !cancelled) {
              const payload = makePlacesPayload(lat, lng, fetched);
              const frame = iframeRef.current;
              if (frame && iframeLoadedRef.current) {
                frame.contentWindow?.postMessage(payload, '*');
              } else if (frame) {
                // Iframe created but its page not listening yet —
                // the onload handler forwards this payload.
                forwardOnLoadRef.current = payload;
              } else {
                // No iframe yet (predict beat the first paint) —
                // fall back to the URL transport for this one load.
                setMapUrl(buildUrl(fetched, 'google-places'));
              }
            }
          }
        } catch {
          // Predict unavailable — the painted URL (cached pins, or
          // lat/lng only) stays and the map page shows its honest
          // status; a failed refresh never blanks the map.
        }
      }
    };

    void setup();
    return () => {
      cancelled = true;
    };
  }, []);

  // The iframe is a real DOM element: created and appended here, not
  // rendered by React Native (there is no RN iframe component).
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !mapUrl) return;
    const iframe = document.createElement('iframe');
    iframe.src = mapUrl;
    iframe.title = 'Safe map';
    iframeRef.current = iframe;
    // Round 9: a pins payload that arrived before the page was
    // listening (setup predict, or a refined-fix re-seed) is forwarded
    // once the page is listening — it carries the coords too, so it is
    // the only forward. Round 10: the old seed-only {lat, lng} forward
    // is deleted — it moved the dot without the pins.
    iframe.onload = () => {
      iframeLoadedRef.current = true;
      const pending = forwardOnLoadRef.current;
      if (pending) {
        forwardOnLoadRef.current = null;
        iframe.contentWindow?.postMessage({ ...pending, source: 'google-places' }, '*');
        return;
      }
    };
    // M-01: sandbox the map page — it renders URL-supplied data and
    // third-party map libraries, so a compromise there must not reach
    // the parent origin (web sessions live in sessionStorage on this
    // origin). allow-scripts only: no allow-same-origin (that would let
    // the frame drop its own sandbox), no forms/popups/top-navigation.
    // Trade-off, verified by reading the page: its localStorage and
    // geolocation calls degrade gracefully (try/catch, denial path),
    // and the ?places= fast path needs no fetch — the parent fetches
    // places itself when the cache is empty (above), because a
    // sandboxed frame's opaque origin fails the backend CORS
    // allowlist. The page's own self-fetch is only a last resort and
    // still shows its honest "unavailable" status in the frame.
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.style.width = '100%';
    iframe.style.height = '100%';
    iframe.style.border = '0';
    iframe.style.display = 'block';
    iframe.onerror = () => setError('Could not load the map.');
    el.appendChild(iframe);
    return () => {
      iframeLoadedRef.current = false;
      iframeRef.current = null;
      el.removeChild(iframe);
    };
  }, [mapUrl]);

  // Round 8 (E2): the sandboxed iframe cannot fetch backend /route
  // itself (Origin: null gets no ACAO), so it asks the parent for the
  // route and the parent fetches with the app origin and posts the
  // geometry back. Source-checked: only messages from our own iframe
  // are answered. Round 9: the reply echoes the request id (the
  // iframe drops answers for superseded requests), and a failed
  // fetch posts {type:'route-error', id, reason} so the iframe retries
  // at once instead of waiting out its 30 s timer. Round 10: the
  // error carries a reason — 'too-far' / 'bad-request' are
  // deterministic (never retried), 'timeout' / 'server' are transient.
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const frame = iframeRef.current;
      if (!frame || e.source !== frame.contentWindow) return;
      let d: unknown;
      try {
        d = typeof e.data === 'string' ? JSON.parse(e.data) : e.data;
      } catch {
        return;
      }
      // Round 11: predict + post a places payload for a fix — the
      // locate-request answer. The refine callback in setup does the
      // same inline; this effect cannot see setup's locals, so it
      // lives here. The payload carries locate:true so the page
      // recentres on the fix instead of treating it as a background
      // refine. A failed lookup answers 'locate-error' — never silence.
      const forwardPlacesFor = (lat: number, lng: number) => {
        void (async () => {
          try {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 15000);
            const res = await fetch(
              `${getBackendUrl()}/safe-places/predict?lat=${lat}&lng=${lng}`,
              { signal: controller.signal }
            );
            clearTimeout(timer);
            if (!res.ok) throw new Error(`predict ${res.status}`);
            const data: unknown = await res.json();
            const places = toMapPlaces((data as { places?: unknown })?.places);
            if (places.length === 0) throw new Error('predict empty');
            frame.contentWindow?.postMessage(
              { ...makePlacesPayload(lat, lng, places), locate: true },
              '*'
            );
          } catch {
            frame.contentWindow?.postMessage({ type: 'locate-error', reason: 'predict-failed' }, '*');
          }
        })();
      };
      const msg = d as { type?: unknown; id?: unknown; place?: { lat?: unknown; lng?: unknown } };
      // Round 11: the sandboxed iframe cannot use geolocation, so its
      // "Find my location" asks the parent for the app's live fix.
      // Prefer the seed the app already holds; on a cold load with no
      // seed yet, take one fresh fix, else answer 'locate-error'.
      if (msg && msg.type === 'locate-request') {
        const seed = seedRef.current;
        if (seed) {
          forwardPlacesFor(seed.lat, seed.lng);
          return;
        }
        void getFreshFix(8000).then((fresh) => {
          if (fresh) {
            seedRef.current = { lat: fresh.latitude, lng: fresh.longitude };
            forwardPlacesFor(fresh.latitude, fresh.longitude);
          } else {
            frame.contentWindow?.postMessage({ type: 'locate-error', reason: 'no-fix' }, '*');
          }
        });
        return;
      }
      if (!msg || msg.type !== 'route-request' || !msg.place) return;
      const toLat = Number(msg.place.lat);
      const toLng = Number(msg.place.lng);
      const seed = seedRef.current;
      if (!seed || !Number.isFinite(toLat) || !Number.isFinite(toLng)) return;
      const reqId = msg.id;
      // Round 10: check the 25 km backend cap BEFORE fetching — a
      // Mathura seed against Delhi pins is ~300 km, a guaranteed 400
      // that used to be fetched, retried, then drawn as a straight
      // line. Answer 'too-far' at once; the iframe does not retry it.
      if (calculateDistance(seed.lat, seed.lng, toLat, toLng) > 25_000) {
        frame.contentWindow?.postMessage({ type: 'route-error', id: reqId, reason: 'too-far' }, '*');
        return;
      }
      void (async () => {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 15000);
          const res = await fetch(
            `${getBackendUrl()}/route?fromLat=${seed.lat}&fromLng=${seed.lng}&toLat=${toLat}&toLng=${toLng}`,
            { signal: controller.signal }
          );
          clearTimeout(timer);
          if (!res.ok) {
            frame.contentWindow?.postMessage(
              { type: 'route-error', id: reqId, reason: res.status >= 500 ? 'server' : 'bad-request' },
              '*'
            );
            return;
          }
          const data: unknown = await res.json();
          const coords = (data as { coordinates?: unknown })?.coordinates;
          if (!Array.isArray(coords) || coords.length < 2) {
            frame.contentWindow?.postMessage({ type: 'route-error', id: reqId, reason: 'bad-request' }, '*');
            return;
          }
          frame.contentWindow?.postMessage({ type: 'route', id: reqId, coordinates: coords }, '*');
        } catch {
          frame.contentWindow?.postMessage({ type: 'route-error', id: reqId, reason: 'timeout' }, '*');
        }
      })();
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  if (error) {
    return (
      <View style={styles.center}>
        <Text style={styles.errorTitle}>Map failed to load</Text>
        <Text style={styles.errorText}>{error}</Text>
      </View>
    );
  }

  if (!mapUrl) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" color={Theme.colors.primary} />
        <Text style={styles.loadingText}>Loading safe map…</Text>
      </View>
    );
  }

  return (
    <View
      ref={(el) => {
        containerRef.current = el as unknown as HTMLElement | null;
      }}
      style={styles.container}
    />
  );
}

const styles = StyleSheet.create({
  // No bottom padding here — the tab layout's sceneStyle ends the
  // scene at the bar's top edge (104 px), so the iframe already
  // clears it. (B11's old 120 px lived here.)
  container: { flex: 1, backgroundColor: '#0c0c1d' },
  center: { flex: 1, backgroundColor: '#0c0c1d', alignItems: 'center', justifyContent: 'center', padding: 24 },
  loadingText: { color: Theme.colors.onSurfaceVariant, marginTop: 12, fontSize: 14 },
  errorTitle: { color: '#fff', fontSize: 18, fontWeight: '700' },
  errorText: { color: Theme.colors.onSurfaceVariant, marginTop: 8, textAlign: 'center', fontSize: 14 },
});
