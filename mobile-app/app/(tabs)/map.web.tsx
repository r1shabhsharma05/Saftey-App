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
import * as Location from 'expo-location';
import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, View } from 'react-native';
import { Theme } from '@/constants/theme';

const DEFAULT_MAP_URL = 'https://safelife-ai.vercel.app/safe-map.html';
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

  useEffect(() => {
    let cancelled = false;
    const setup = async () => {
      const base = process.env.EXPO_PUBLIC_MAP_URL || '/safe-map.html';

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

      try {
        const { status } = await Location.requestForegroundPermissionsAsync();
        if (status === 'granted') {
          const loc = await Location.getCurrentPositionAsync({});
          lat = loc.coords.latitude;
          lng = loc.coords.longitude;
        }
      } catch {
        // Permission denied or unavailable — map falls back to default center.
      }

      if (cancelled) return;
      const params = `lat=${lat}&lng=${lng}`;
      setMapUrl(
        places.length > 0
          ? `${base}?${params}&places=${encodeURIComponent(JSON.stringify(places))}`
          : `${base}?${params}`
      );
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
    // M-01: sandbox the map page — it renders URL-supplied data and
    // third-party map libraries, so a compromise there must not reach
    // the parent origin (web sessions live in sessionStorage on this
    // origin). allow-scripts only: no allow-same-origin (that would let
    // the frame drop its own sandbox), no forms/popups/top-navigation.
    // Trade-off, verified by reading the page: its localStorage and
    // geolocation calls degrade gracefully (try/catch, denial path),
    // and the ?places= fast path needs no fetch; a first-run web map
    // with an empty cache relies on the page's backend self-fetch,
    // which a sandboxed frame's opaque origin may fail at the backend
    // CORS allowlist — it then shows its honest "unavailable" status.
    iframe.setAttribute('sandbox', 'allow-scripts');
    iframe.style.width = '100%';
    iframe.style.height = '100%';
    iframe.style.border = '0';
    iframe.style.display = 'block';
    iframe.onerror = () => setError('Could not load the map.');
    el.appendChild(iframe);
    return () => {
      el.removeChild(iframe);
    };
  }, [mapUrl]);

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
  container: { flex: 1, backgroundColor: '#0c0c1d' },
  center: { flex: 1, backgroundColor: '#0c0c1d', alignItems: 'center', justifyContent: 'center', padding: 24 },
  loadingText: { color: Theme.colors.onSurfaceVariant, marginTop: 12, fontSize: 14 },
  errorTitle: { color: '#fff', fontSize: 18, fontWeight: '700' },
  errorText: { color: Theme.colors.onSurfaceVariant, marginTop: 8, textAlign: 'center', fontSize: 14 },
});
