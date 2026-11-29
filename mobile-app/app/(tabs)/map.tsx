import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Location from 'expo-location';
import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Platform, StyleSheet, Text, View } from 'react-native';
import { WebView } from 'react-native-webview';
import { Theme } from '@/constants/theme';

/**
 * Safe Map 3D — deck.gl + MapLibre map of nearby safe places, the walking
 * route to the nearest one, and crowded places, rendered in a WebView.
 * The map page (public/safe-map.html) is a standalone page so it can also
 * be opened directly in a browser for verification.
 */
const DEFAULT_MAP_URL = 'https://safelife-ai.vercel.app/safe-map.html';

export default function SafeMapScreen() {
  const [mapUrl, setMapUrl] = useState<string | null>(null);
  const [injectedJs, setInjectedJs] = useState('');
  const [error, setError] = useState('');
  const webViewRef = useRef<WebView>(null);

  useEffect(() => {
    const setup = async () => {
      // Base URL: env override, relative on web (same origin), production URL on native.
      const base =
        process.env.EXPO_PUBLIC_MAP_URL ||
        (Platform.OS === 'web' ? '/safe-map.html' : DEFAULT_MAP_URL);

      let lat = 28.6139;
      let lng = 77.2090;
      let places: unknown[] = [];

      try {
        const cached = await AsyncStorage.getItem('safePlacesCache');
        if (cached) places = JSON.parse(cached);
      } catch {
        // Cache is optional — the map page fetches Overpass itself.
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

      // Pass location in the URL too, so the map centers correctly even if
      // JS injection is unsupported on a platform.
      setMapUrl(`${base}?lat=${lat}&lng=${lng}`);
      setInjectedJs(
        `window.SAFELIFE_DATA = ${JSON.stringify({ lat, lng, places })}; true;`
      );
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
