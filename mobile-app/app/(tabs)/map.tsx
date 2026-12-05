import AsyncStorage from '@react-native-async-storage/async-storage';
import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Platform, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import type { WebView as WebViewType } from 'react-native-webview';
import { Theme } from '@/constants/theme';
import { calculateDistance } from '@/utils/escapeLogic';
import { getFastPreciseFix, getPreciseFix } from '@/utils/location';
import { fetchSafeMapPlaces, type SafeMapPlacesSource } from '@/utils/safeMapPlaces';

const WebView = lazy(() =>
  import('react-native-webview').then((m) => ({ default: m.WebView }))
);

const DEFAULT_MAP_URL = 'https://safelife-ai.vercel.app/safe-map';
const MAX_URL_PLACES = 50;

interface MapPlace {
  id: string | number;
  lat: number;
  lng: number;
  name?: string;
  category?: string;
  distanceKm?: number;
  walkMinutes?: number;
}

interface MapSeed {
  lat: number;
  lng: number;
  accuracyM?: number | null;
  places: MapPlace[];
  source: SafeMapPlacesSource;
  gen: number;
  locate?: boolean;
}

type MapBridgeEvent = MapSeed | { type: 'locate-error'; reason: string };

type NativeMapMessage = {
  type?: string;
  manual?: boolean;
  lat?: number;
  lng?: number;
};

function toMapPlaces(value: unknown): MapPlace[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((place) => {
      if (!place || typeof place !== 'object') return false;
      const item = place as { lat?: unknown; lng?: unknown };
      return (
        typeof item.lat === 'number' &&
        Number.isFinite(item.lat) &&
        item.lat >= -90 &&
        item.lat <= 90 &&
        typeof item.lng === 'number' &&
        Number.isFinite(item.lng) &&
        item.lng >= -180 &&
        item.lng <= 180
      );
    })
    .slice(0, MAX_URL_PLACES)
    .map((place) => {
      const item = place as {
        id?: string | number;
        lat: number;
        lng: number;
        name?: unknown;
        category?: unknown;
        distanceKm?: unknown;
        walkMinutes?: unknown;
      };
      return {
        id: item.id ?? `${item.lat},${item.lng}`,
        lat: item.lat,
        lng: item.lng,
        name: typeof item.name === 'string' ? item.name : undefined,
        category: typeof item.category === 'string' ? item.category : undefined,
        distanceKm:
          typeof item.distanceKm === 'number' && Number.isFinite(item.distanceKm)
            ? item.distanceKm
            : undefined,
        walkMinutes:
          typeof item.walkMinutes === 'number' && Number.isFinite(item.walkMinutes)
            ? item.walkMinutes
            : undefined,
      };
    });
}

export default function SafeMapScreen() {
  const [mapUrl, setMapUrl] = useState<string | null>(null);
  const [injectedJs, setInjectedJs] = useState('');
  const [error, setError] = useState('');
  const [retryKey, setRetryKey] = useState(0);
  const webViewRef = useRef<WebViewType | null>(null);
  const webViewReadyRef = useRef(false);
  const pendingEventRef = useRef<MapBridgeEvent | null>(null);
  const seedRef = useRef<{ lat: number; lng: number; accuracyM?: number | null } | null>(null);
  const generationRef = useRef(0);
  const activeRequestRef = useRef<{
    key: string;
    locate: boolean;
    lat: number;
    lng: number;
    accuracyM?: number | null;
    promise: Promise<void>;
  } | null>(null);

  const sendToMap = (event: MapBridgeEvent) => {
    if (!webViewRef.current || !webViewReadyRef.current) {
      pendingEventRef.current = event;
      return;
    }
    webViewRef.current.injectJavaScript(
      `window.postMessage(${JSON.stringify(event)}, '*'); true;`
    );
  };

  const fetchPlacesFor = (
    lat: number,
    lng: number,
    locate = false,
    accuracyM?: number | null
  ): Promise<void> => {
    const key = `${lat.toFixed(4)},${lng.toFixed(4)}`;
    if (activeRequestRef.current?.key === key) {
      activeRequestRef.current.lat = lat;
      activeRequestRef.current.lng = lng;
      if (locate) activeRequestRef.current.locate = true;
      if (accuracyM !== undefined) activeRequestRef.current.accuracyM = accuracyM;
      return activeRequestRef.current.promise;
    }

    const generation = ++generationRef.current;
    const request = { key, locate, lat, lng, accuracyM, promise: Promise.resolve() };
    activeRequestRef.current = request;
    const promise = (async () => {
      try {
        const result = await fetchSafeMapPlaces(lat, lng);
        if (generation !== generationRef.current) return;
        sendToMap({
          lat: request.lat,
          lng: request.lng,
          accuracyM: request.accuracyM ?? null,
          places: result.places,
          source: result.source,
          gen: generation,
          locate: request.locate,
        });
      } catch {
        if (generation === generationRef.current && request.locate) {
          sendToMap({ type: 'locate-error', reason: 'places-unavailable' });
        }
      } finally {
        if (activeRequestRef.current === request) activeRequestRef.current = null;
      }
    })();
    request.promise = promise;
    return promise;
  };

  useEffect(() => {
    let cancelled = false;
    const base =
      process.env.EXPO_PUBLIC_MAP_URL ||
      (Platform.OS === 'web' ? '/safe-map' : DEFAULT_MAP_URL);

    const setup = async () => {
      let cachedPlaces: MapPlace[] = [];
      try {
        const raw = await AsyncStorage.getItem('safePlacesCache');
        if (raw) {
          const parsed: unknown = JSON.parse(raw);
          const entry = parsed && typeof parsed === 'object' ? (parsed as { places?: unknown; ts?: unknown }) : null;
          const isFresh =
            !entry ||
            (typeof entry.ts === 'number' && Date.now() - entry.ts < 5 * 60 * 1000);
          const values = entry && Array.isArray(entry.places) ? entry.places : parsed;
          if (isFresh) cachedPlaces = toMapPlaces(values);
        }
      } catch {
        // Cached places are optional; a live request fills them in.
      }

      const fast = await getFastPreciseFix((fix) => {
        if (cancelled) return;
        const lat = fix.latitude;
        const lng = fix.longitude;
        const accuracyM = fix.accuracyM ?? null;
        seedRef.current = { lat, lng, accuracyM };
        void fetchPlacesFor(lat, lng, false, accuracyM);
      });
      if (cancelled) return;

      if (!fast) {
        // Paint the base map immediately. A cold start must never query
        // Delhi (the display fallback) for this user's nearby places.
        seedRef.current = null;
        setMapUrl(base);
        return;
      }

      const lat = fast.latitude;
      const lng = fast.longitude;
      const accuracyM = fast.accuracyM ?? null;
      seedRef.current = { lat, lng, accuracyM };
      const nearestCached = cachedPlaces.length
        ? Math.min(...cachedPlaces.map((place) => calculateDistance(lat, lng, place.lat, place.lng)))
        : Infinity;
      if (nearestCached > 20_000) cachedPlaces = [];

      const fixAgeMs = Math.max(0, Date.now() - fast.timestamp);
      const accuracyParam = accuracyM === null ? '' : `&accuracyM=${accuracyM}`;
      const params = `lat=${lat}&lng=${lng}&fixAgeMs=${fixAgeMs}${accuracyParam}`;
      const url =
        cachedPlaces.length > 0
          ? `${base}?${params}&places=${encodeURIComponent(JSON.stringify(cachedPlaces))}`
          : `${base}?${params}`;

      setInjectedJs(
        `window.SAFELIFE_DATA = ${JSON.stringify({ lat, lng, accuracyM, places: cachedPlaces })}; true;`
      );
      setMapUrl(url);
      void fetchPlacesFor(lat, lng);
    };

    void setup();
    return () => {
      cancelled = true;
      webViewReadyRef.current = false;
    };
  }, []);

  const handleMapMessage = async (event: { nativeEvent: { data: string } }) => {
    let message: NativeMapMessage;
    try {
      message = JSON.parse(event.nativeEvent.data) as NativeMapMessage;
    } catch {
      return;
    }

    if (message.type === 'places-request') {
      const seed = seedRef.current;
      if (seed) void fetchPlacesFor(seed.lat, seed.lng, false, seed.accuracyM);
      return;
    }

    if (message.type !== 'locate-request') return;
    const manual = message.manual === true;
    const fresh = await getPreciseFix();
    const fix = fresh ?? (!manual ? seedRef.current : null);
    if (!fix) {
      sendToMap({ type: 'locate-error', reason: 'no-fix' });
      return;
    }

    const lat = fix.latitude;
    const lng = fix.longitude;
    const accuracyM = fix.accuracyM ?? null;
    seedRef.current = { lat, lng, accuracyM };
    void fetchPlacesFor(lat, lng, true, accuracyM);
  };

  const retry = () => {
    setError('');
    webViewReadyRef.current = false;
    pendingEventRef.current = null;
    setRetryKey((value) => value + 1);
  };

  if (error) {
    return (
      <View style={styles.center}>
        <Text style={styles.errorTitle}>Map could not load</Text>
        <Text style={styles.errorText}>{error}</Text>
        <TouchableOpacity style={styles.retryButton} onPress={retry} accessibilityRole="button">
          <Text style={styles.retryText}>Try again</Text>
        </TouchableOpacity>
      </View>
    );
  }

  if (!mapUrl) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" color={Theme.colors.primary} />
        <Text style={styles.loadingText}>Opening safe map…</Text>
      </View>
    );
  }

  return (
    <View style={styles.container}>
      <Suspense
        fallback={
          <View style={styles.center}>
            <ActivityIndicator size="large" color={Theme.colors.primary} />
            <Text style={styles.loadingText}>Opening safe map…</Text>
          </View>
        }
      >
        <WebView
          key={retryKey}
          ref={webViewRef}
          source={{ uri: mapUrl }}
          injectedJavaScriptBeforeContentLoaded={injectedJs}
          javaScriptEnabled
          domStorageEnabled
          geolocationEnabled
          startInLoadingState
          onLoadEnd={() => {
            webViewReadyRef.current = true;
            const pending = pendingEventRef.current;
            pendingEventRef.current = null;
            if (pending) sendToMap(pending);
          }}
          onMessage={(event) => void handleMapMessage(event)}
          onError={(event) => {
            if (event.nativeEvent.isForMainFrame !== false) {
              setError(event.nativeEvent.description || 'Check your connection and retry.');
            }
          }}
          onHttpError={(event) => {
            if (event.nativeEvent.isForMainFrame && event.nativeEvent.statusCode >= 400) {
              setError(`Map page returned ${event.nativeEvent.statusCode}.`);
            }
          }}
          style={styles.webview}
        />
      </Suspense>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0A1220' },
  webview: { flex: 1, backgroundColor: '#0A1220' },
  center: { flex: 1, backgroundColor: '#0A1220', alignItems: 'center', justifyContent: 'center', padding: 24 },
  loadingText: { color: Theme.colors.onSurfaceVariant, marginTop: 12, fontSize: 14 },
  errorTitle: { color: '#F7FAFF', fontSize: 20, fontWeight: '700' },
  errorText: { color: '#A6B5C8', marginTop: 8, textAlign: 'center', fontSize: 14, lineHeight: 20 },
  retryButton: { marginTop: 20, borderRadius: 14, backgroundColor: '#78DCE8', paddingHorizontal: 22, paddingVertical: 12 },
  retryText: { color: '#07111F', fontSize: 14, fontWeight: '700' },
});


