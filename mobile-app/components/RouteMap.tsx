import React from 'react';
import { View, Text, StyleSheet, TouchableOpacity, Platform } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Theme } from '../constants/theme';
import Card from './ui/Card';
import AppleButton from './ui/AppleButton';
import SafetyBadge from './ui/SafetyBadge';
import type { SafetyScore } from '../utils/escapeLogic';
import { formatDuration, formatRouteDistance } from '../utils/routeMath';

interface Props {
  distanceM: number;
  durationS: number;
  destinationName: string;
  /** The destination is the top-ranked (nearest-best) safe place. */
  isBest?: boolean;
  /** D15: combined place + route safety score for this destination. */
  safety?: SafetyScore;
  onOpenExternal: () => void;
  /** Google Maps directions URL for this destination — the web
   * anchor href (the card body is a real <a> on web, round 8). */
  directionsUrl?: string;
}

// D14 — walking-route card for the nearest-best safe place. No map
// preview: the old one drew on the Mapbox native SDK, which needs a
// token nobody configured (free routes only, no paid service) and
// does not run on web at all — so it always rendered a dead
// "token not configured" box. The route itself (distance, duration,
// safety score, Open in Google Maps) never depended on tiles, so
// the card shows exactly that, honestly, and nothing else.
export default function RouteMap({
  distanceM,
  durationS,
  destinationName,
  isBest,
  safety,
  onOpenExternal,
  directionsUrl,
}: Props) {
  // Whole-card tap: the card body itself had no press handler, so
  // tapping the route (not just the small button) did nothing. The
  // card's only action is opening directions; the button inside fires
  // the same action on its own area.
  // Round 8: on web the card is a real <a> (RNW View renders an
  // anchor when href is set), so the body IS a clickable element in
  // the DOM and navigation no longer depends on window.open, which
  // Chrome silently blocks without user activation. onPress is
  // undefined on web so no second window.open fires; native keeps
  // the Linking handler. The href/hrefAttrs ride a web-only spread:
  // RN's types do not declare href, and a spread is not
  // excess-property-checked.
  return (
    <TouchableOpacity
      activeOpacity={0.85}
      onPress={Platform.OS === 'web' ? undefined : onOpenExternal}
      {...(Platform.OS === 'web' && directionsUrl
        ? { href: directionsUrl, hrefAttrs: { target: '_blank', rel: 'noopener' } }
        : {})}
    >
      <Card style={styles.card}>
        <View style={styles.header}>
          <View style={styles.titleBox}>
            <Text style={styles.title} numberOfLines={1}>
              {destinationName}
            </Text>
            <Text style={styles.meta}>
              {formatRouteDistance(distanceM)} by road · {formatDuration(durationS)} walk
            </Text>
          </View>
          {isBest && (
            <View style={styles.bestPill}>
              <Ionicons name="sparkles" size={12} color={Theme.colors.primaryText} />
              <Text style={styles.bestText}>Best route</Text>
            </View>
          )}
          {safety && <SafetyBadge safety={safety} />}
        </View>

        <AppleButton
          title="Open in Google Maps"
          variant="tinted"
          // Web: onPress is required by AppleButton, so a no-op — the
          // tap bubbles to the outer anchor, which navigates. (RNW
          // never preventDefaults a plain click, so the anchor's
          // default navigation still runs.) Native keeps Linking.
          onPress={Platform.OS === 'web' ? () => {} : onOpenExternal}
          icon={<Ionicons name="map-outline" size={16} color={Theme.colors.primaryText} />}
        />
      </Card>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  card: { padding: 16, marginBottom: 12, gap: 12 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  titleBox: { flex: 1, gap: 2 },
  title: { ...Theme.type.headline, color: Theme.colors.onSurface },
  meta: { ...Theme.type.caption1, color: Theme.colors.onSurfaceVariant },
  bestPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: Theme.colors.primaryContainer,
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 9,
  },
  bestText: { ...Theme.type.caption1, fontWeight: '700', color: Theme.colors.primaryText },
});
