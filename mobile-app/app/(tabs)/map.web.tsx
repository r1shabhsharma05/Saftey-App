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
import { getFastFix } from '@/utils/location';

const DEFAULT_MAP_URL = 'https://safelife-ai.vercel.app/safe-map';
const MAX_URL_PLACES = 50;

interface MapPlace {
  id: string | number;
  lat: number;
  lng: number;
  name?: string;
  category?: string;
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
          if (Array.isArray(parsed)) {
            places = parsed
              .filter((p) => p && typeof p.lat === 'number' && typeof p.lng === 'number')
              .slice(0, MAX_URL_PLACES)
              .map((p) => ({
                id: p.id ?? `${p.lat},${p.lng}`,
                lat: p.lat,
                lng: p.lng,
                name: typeof p.name === 'string' ? p.name : undefined,
                category: typeof p.category === 'string' ? p.category : undefined,
              }));
          }
        }
      } catch {
        // Cache is optional — the map page fetches places itself.
      }

      // P1: never await a fresh GPS fix before painting the map —
      // getFastFix returns the cached last-known fix instantly (and
      // refines in the background; the page re-centres itself when
      // the fresh fix lands). The old await here could spin for
      // minutes on a slow GPS fix. fixAgeMs stamps how stale the
      // seed is, so the page never mistakes a cached fix for fresh.
      let fixAgeMs = -1;
      // Round 8 (E4): take the refined background fix too — the seed
      // must not stay frozen at setup time. The callback posts it to
      // the iframe when one exists (and updates seedRef so the route
      // fetch uses fresh coords); if no iframe exists yet, the onload
      // handler below forwards the refined seed instead.
      const fast = await getFastFix((fix) => {
        seedRef.current = { lat: fix.latitude, lng: fix.longitude };
        const frame = iframeRef.current;
        frame?.contentWindow?.postMessage({ lat: fix.latitude, lng: fix.longitude }, '*');
      });
      if (fast) {
        lat = fast.latitude;
        lng = fast.longitude;
        fixAgeMs = Date.now() - fast.timestamp;
      }
      seedRef.current = { lat, lng };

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
      if (places.length > 0) {
        const nearestM = Math.min(
          ...places.map((p) => calculateDistance(lat, lng, p.lat, p.lng))
        );
        if (nearestM > MAX_CACHE_NEAREST_M) places = [];
      }

      if (cancelled) return;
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
      // On success the URL updates once with the live pins (one
      // iframe reload); on failure the painted cache — or the page's
      // honest "unavailable" status — stays, a failed refresh never
      // blanks the map.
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
            const list = (data as { places?: unknown })?.places;
            if (Array.isArray(list)) {
              const fetched = list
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
                  };
                  return {
                    id: q.id ?? `${q.lat},${q.lng}`,
                    lat: q.lat,
                    lng: q.lng,
                    name: typeof q.name === 'string' ? q.name : undefined,
                    category: typeof q.category === 'string' ? q.category : undefined,
                  };
                });
              if (fetched.length > 0 && !cancelled) setMapUrl(buildUrl(fetched, 'google-places'));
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
    // Round 8 (E4): if a refined fix landed before this iframe
    // existed, forward it once the page is listening — the URL was
    // built with the older seed.
    iframe.onload = () => {
      const seed = seedRef.current;
      const painted = paintedSeedRef.current;
      if (seed && painted && (seed.lat !== painted.lat || seed.lng !== painted.lng)) {
        iframe.contentWindow?.postMessage({ lat: seed.lat, lng: seed.lng }, '*');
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
      iframeRef.current = null;
      el.removeChild(iframe);
    };
  }, [mapUrl]);

  // Round 8 (E2): the sandboxed iframe cannot fetch backend /route
  // itself (Origin: null gets no ACAO), so it asks the parent for the
  // route and the parent fetches with the app origin and posts the
  // geometry back. Source-checked: only messages from our own iframe
  // are answered. A failed parent fetch posts nothing — the iframe
  // falls back to the straight line on its own timeout.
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
      const msg = d as { type?: unknown; place?: { lat?: unknown; lng?: unknown } };
      if (!msg || msg.type !== 'route-request' || !msg.place) return;
      const toLat = Number(msg.place.lat);
      const toLng = Number(msg.place.lng);
      const seed = seedRef.current;
      if (!seed || !Number.isFinite(toLat) || !Number.isFinite(toLng)) return;
      void (async () => {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 15000);
          const res = await fetch(
            `${getBackendUrl()}/route?fromLat=${seed.lat}&fromLng=${seed.lng}&toLat=${toLat}&toLng=${toLng}`,
            { signal: controller.signal }
          );
          clearTimeout(timer);
          if (!res.ok) return;
          const data: unknown = await res.json();
          const coords = (data as { coordinates?: unknown })?.coordinates;
          if (!Array.isArray(coords) || coords.length < 2) return;
          frame.contentWindow?.postMessage({ type: 'route', coordinates: coords }, '*');
        } catch {
          // Parent fetch failed — the iframe falls back to the
          // straight line on its own timeout. Nothing to post.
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
