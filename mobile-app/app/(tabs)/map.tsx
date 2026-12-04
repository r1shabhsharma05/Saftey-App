import AsyncStorage from '@react-native-async-storage/async-storage';
import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Platform, StyleSheet, Text, View } from 'react-native';
import type { WebView as WebViewType } from 'react-native-webview';
import { Theme } from '@/constants/theme';
import { getBackendUrl } from '@/utils/backendUrl';
import { calculateDistance } from '@/utils/escapeLogic';
import { getFastFix } from '@/utils/location';

// P4: the WebView (react-native-webview) is not in the entry chunk —
// it loads only when this tab mounts, behind the same spinner the
// tab already shows while the URL is being set.
const WebView = lazy(() =>
  import('react-native-webview').then((m) => ({ default: m.WebView }))
);

/**
 * Safe Map 3D — deck.gl + MapLibre map of nearby safe places, the walking
 * route to the nearest one, and crowded places, rendered in a WebView.
 * The map page (public/safe-map.html) is a standalone page so it can also
 * be opened directly in a browser for verification.
 */
const DEFAULT_MAP_URL = 'https://safelife-ai.vercel.app/safe-map';
const MAX_URL_PLACES = 50;

export default function SafeMapScreen() {
  const [mapUrl, setMapUrl] = useState<string | null>(null);
  const [injectedJs, setInjectedJs] = useState('');
  const [error, setError] = useState('');
  const webViewRef = useRef<WebViewType | null>(null);

  useEffect(() => {
    const setup = async () => {
      // Base URL: env override, relative on web (same origin), production URL on native.
      const base =
        process.env.EXPO_PUBLIC_MAP_URL ||
        (Platform.OS === 'web' ? '/safe-map' : DEFAULT_MAP_URL);

      let lat = 28.6139;
      let lng = 77.2090;
      let places: unknown[] = [];

      try {
        const cached = await AsyncStorage.getItem('safePlacesCache');
        if (cached) {
          const parsed: unknown = JSON.parse(cached);
          // Round 9: home stamps the cache {lat, lng, ts, places} —
          // unwrap the stamped shape (fresh only); legacy bare arrays pass through.
          const stamped = parsed && typeof parsed === 'object' ? (parsed as { places?: unknown; ts?: unknown }) : null;
          const stampedFresh = !stamped || (typeof stamped.ts === 'number' && Date.now() - stamped.ts < 5 * 60 * 1000);
          const list = stamped && Array.isArray(stamped.places) ? stamped.places : parsed;
          if (Array.isArray(list) && stampedFresh) places = list;
        }
      } catch {
        // Cache is optional — without it the page runs its own
        // predict-first fetch (it only skips that when injected
        // places are present).
      }

      // P1: same as map.web.tsx — cached fix first, never await a
      // fresh GPS fix before setting the URL; fixAgeMs stamps staleness.
      let fixAgeMs = -1;
      const fast = await getFastFix();
      if (fast) {
        lat = fast.latitude;
        lng = fast.longitude;
        fixAgeMs = Date.now() - fast.timestamp;
      }

      // Same stale-location guard as map.web.tsx: the cache carries
      // no location, and the writer only queries police within 20 km
      // and the rest within 10 km, so a nearest pin farther than
      // 20 km proves the pins belong to another place (1 Dec retest:
      // 48 cached pins, nearest 111.8 km from the centre, so the
      // viewport held no columns). Drop them instead of drawing
      // columns a hundred kilometres away.
      const MAX_CACHE_DISTANCE_M = 20_000;
      if (Array.isArray(places) && places.length > 0) {
        const usable = places.filter(
          (p): p is { lat: number; lng: number } =>
            !!p &&
            typeof (p as { lat?: unknown }).lat === 'number' &&
            typeof (p as { lng?: unknown }).lng === 'number'
        );
        const nearestM =
          usable.length > 0
            ? Math.min(...usable.map((p) => calculateDistance(lat, lng, p.lat, p.lng)))
            : Infinity;
        if (nearestM > MAX_CACHE_DISTANCE_M) places = [];
      }

      // Pass location in the URL too, so the map centers correctly even if
      // JS injection is unsupported on a platform.
      const params = `lat=${lat}&lng=${lng}${fixAgeMs >= 0 ? `&fixAgeMs=${fixAgeMs}` : ''}`;
      // Provenance rides with the pins: predict pins are labelled
      // 'via Google Places' by the page; cache pins stay unverified.
      const buildUrl = (pls: unknown[], source?: 'google-places') =>
        Array.isArray(pls) && pls.length > 0
          ? `${base}?${params}&places=${encodeURIComponent(JSON.stringify(pls.slice(0, MAX_URL_PLACES)))}${source === 'google-places' ? '&placesSource=google-places' : ''}`
          : `${base}?${params}`;
      setMapUrl(buildUrl(places));
      setInjectedJs(
        `window.SAFELIFE_DATA = ${JSON.stringify({ lat, lng, places })}; true;`
      );

      // Injected pins short-circuit the page's own fetch — it never
      // runs its predict-first chain when SAFELIFE_DATA carries
      // places — so without this the native tab would keep showing
      // stale Overpass pins while the standalone page shows live
      // Google Places pins. Fetch the prediction behind the first
      // paint and reload once with the live pins; the URL and the
      // injected data carry the same list, because the page reads
      // the injected data first. On failure the painted pins stay —
      // a failed refresh never blanks the map.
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
                  distanceKm?: unknown;
                  walkMinutes?: unknown;
                };
                return {
                  id: q.id ?? `${q.lat},${q.lng}`,
                  lat: q.lat,
                  lng: q.lng,
                  name: typeof q.name === 'string' ? q.name : undefined,
                  category: typeof q.category === 'string' ? q.category : undefined,
                  // Round 10: keep the fetch-time distance — the map
                  // page displays it frozen instead of recomputing live.
                  distanceKm: typeof q.distanceKm === 'number' && Number.isFinite(q.distanceKm) ? q.distanceKm : undefined,
                  walkMinutes: typeof q.walkMinutes === 'number' && Number.isFinite(q.walkMinutes) ? q.walkMinutes : undefined,
                };
              });
            if (fetched.length > 0) {
              setMapUrl(buildUrl(fetched, 'google-places'));
              setInjectedJs(
                `window.SAFELIFE_DATA = ${JSON.stringify({ lat, lng, places: fetched, source: 'google-places' })}; true;`
              );
            }
          }
        }
      } catch {
        // Predict unavailable — the painted pins stay.
      }
    };

    setup();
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
    <View style={styles.container}>
      <Suspense
        fallback={
          <View style={styles.center}>
            <ActivityIndicator size="large" color={Theme.colors.primary} />
            <Text style={styles.loadingText}>Loading safe map…</Text>
          </View>
        }
      >
        <WebView
          ref={webViewRef}
          source={{ uri: mapUrl }}
          injectedJavaScriptBeforeContentLoaded={injectedJs}
          javaScriptEnabled
          domStorageEnabled
          startInLoadingState
          onError={(e) => setError(e.nativeEvent.description || 'Could not load the map.')}
          onHttpError={(e) => {
            if (e.nativeEvent.statusCode >= 400) setError(`Map page returned ${e.nativeEvent.statusCode}.`);
          }}
          style={styles.webview}
        />
      </Suspense>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0c0c1d' },
  webview: { flex: 1, backgroundColor: '#0c0c1d' },
  center: { flex: 1, backgroundColor: '#0c0c1d', alignItems: 'center', justifyContent: 'center', padding: 24 },
  loadingText: { color: Theme.colors.onSurfaceVariant, marginTop: 12, fontSize: 14 },
  errorTitle: { color: '#fff', fontSize: 18, fontWeight: '700' },
  errorText: { color: Theme.colors.onSurfaceVariant, marginTop: 8, textAlign: 'center', fontSize: 14 },
});
