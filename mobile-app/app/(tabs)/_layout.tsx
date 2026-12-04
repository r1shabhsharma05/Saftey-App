import { Tabs } from 'expo-router';
import { CommonActions, type NavigationAction } from '@react-navigation/native';
import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { Ionicons, MaterialCommunityIcons } from '@expo/vector-icons';
import { Theme } from '@/constants/theme';

/**
 * Floating glass tab bar — the 2026 premium pattern:
 * detached pill, hairline border, cyan glow, active icon in a tinted orb.
 */
export default function TabLayout() {
  // TEMP-PROBE round 10: visible on-screen tap probe (retests have no
  // JS console) — counts pointerdowns reaching the page vs tabPress
  // handler fires. Remove after the retest names the mechanism.
  const [probe, setProbe] = useState({ seen: 0, tabPress: 0, last: 'no taps yet' });
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const h = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      setProbe((p) => ({
        ...p,
        seen: p.seen + 1,
        last: `${t.tagName}.${typeof t.className === 'string' ? t.className.slice(0, 60) : ''} ${t.getAttribute?.('aria-label') ?? ''} @${new Date().toLocaleTimeString()}`,
      }));
    };
    window.addEventListener('pointerdown', h, true);
    return () => window.removeEventListener('pointerdown', h, true);
  }, []);
  return (
    <>
    <Tabs
      screenOptions={{
        tabBarActiveTintColor: Theme.colors.primary,
        tabBarInactiveTintColor: Theme.colors.onSurfaceVariant,
        headerShown: false,
        // Unvisited tabs exist only as placeholder routes, and the
        // tab press looks the tab up in the live routes and silently
        // does nothing when it is absent — so preload every tab on
        // mount, or taps on MAP/PROFILE never switch (expo-router
        // 58.0.31 preloads only when !(lazy ?? lazyByDefault), and
        // the navigator defaults lazy to true).
        lazy: false,
        tabBarStyle: styles.bar,
        // The bar floats (position absolute, bottom 26 + height 78),
        // so it overlays the screens — inset every scene by its full
        // 104 px footprint, or content slides under it at every scroll
        // position except scroll-end, where bottom padding alone can
        // save it. Insetting the scene (not the content) ends each
        // screen's scroll viewport at the bar's top edge, which fixes
        // all tabs at once, including the map WebView.
        sceneStyle: { paddingBottom: 104 },
        tabBarLabelStyle: styles.label,
        tabBarIconStyle: styles.icon,
      }}
    >
      <Tabs.Screen
        name="index"
        options={{
          title: 'GUARDIAN',
          tabBarIcon: ({ color, focused }) => (
            <View style={[styles.iconOrb, focused && styles.iconOrbActive]}>
              <MaterialCommunityIcons
                name={focused ? 'shield-check' : 'shield-check-outline'}
                size={23}
                color={color}
              />
            </View>
          ),
        }}
      />
      <Tabs.Screen
        name="map"
        listeners={({ navigation }) => ({
          // WHY: the default tab press only enqueues a queued NAVIGATE,
          // and on a cold start that intent can sit behind a still-pending
          // navigation (lazy layout chunks / session redirect) while the
          // tab stays put — the first tap is silently lost. So navigate
          // synchronously here. Two details matter, both proven in
          // vendored expo-router 58.0.31: (a) the action must be TARGETED
          // at this Tabs navigator — an untargeted NAVIGATE dispatched on
          // the parent (root Stack) is resolved by walking UP from the
          // Stack, which owns no 'map' route, so it dies unhandled
          // (round 5 dispatched untargeted and killed every tab tap);
          // (b) PRELOAD first — cold, the route is still a placeholder
          // in raw state and NAVIGATE-to-missing-route is a silent
          // no-op, so create it synchronously in the same tap, then
          // navigate; PRELOAD is idempotent when the route exists.
          // preventDefault only after both dispatches land, so a throw
          // falls back to the default tab press instead of a dead tap.
          tabPress: (e) => {
            const parent = navigation.getParent() as unknown as
              | { dispatchSync: (action: NavigationAction) => void }
              | undefined;
            if (!parent?.dispatchSync) return;
            try {
              setProbe((p) => ({ ...p, tabPress: p.tabPress + 1 }));
              const tabsKey = navigation.getState().key;
              parent.dispatchSync({ type: 'PRELOAD', payload: { name: 'map' }, target: tabsKey });
              parent.dispatchSync({ ...CommonActions.navigate('map'), target: tabsKey });
              // Round 8: cold-start race — the first tap can land while
              // 'map' is still a placeholder route, so both dispatches
              // above are silent no-ops and preventDefault below kills
              // the default press too. Only when the route is absent,
              // retry once after 150 ms, by when the framework's
              // ROUTE_NAMES_CHANGED has had a tick to land. Success
              // path (route present) is untouched.
              if (!navigation.getState().routes.some((r: { name: string }) => r.name === 'map')) {
                setTimeout(() => {
                  try {
                    const retryKey = navigation.getState().key;
                    parent.dispatchSync({ type: 'PRELOAD', payload: { name: 'map' }, target: retryKey });
                    parent.dispatchSync({ ...CommonActions.navigate('map'), target: retryKey });
                  } catch {
                    // Still dead — same as today, no regression.
                  }
                }, 150);
              }
              e.preventDefault();
            } catch {
              // Fall through: the default tab press runs.
            }
          },
        })}
        options={{
          title: 'MAP',
          // Per-screen lazy:false, not just screenOptions: the tab
          // press looks the tab up in live routes and the placeholder
          // is only converted by a PRELOAD dispatch, which fires when
          // !(lazy ?? lazyByDefault) — and screenOptions lazy:false
          // did not take effect live (1869173). The descriptor's own
          // options are the link we could not verify statically, so
          // set it where it definitely lands.
          lazy: false,
          tabBarIcon: ({ color, focused }) => (
            <View style={[styles.iconOrb, focused && styles.iconOrbActive]}>
              <Ionicons name={focused ? 'map' : 'map-outline'} size={23} color={color} />
            </View>
          ),
        }}
      />
      <Tabs.Screen
        name="explore"
        listeners={({ navigation }) => ({
          // WHY: same cold-start queued-intent loss as MAP above — the
          // first PROFILE tap can land while the router is still working
          // through deferred navigation and never switch tabs. Same
          // targeted sync dispatch as MAP: PRELOAD then NAVIGATE, both
          // targeted at this Tabs navigator via the parent's dispatchSync
          // (the screen's own dispatchSync is a silent no-op while the
          // route is preloaded; an untargeted parent dispatch dies at
          // the Stack, which owns no 'explore' route).
          tabPress: (e) => {
            const parent = navigation.getParent() as unknown as
              | { dispatchSync: (action: NavigationAction) => void }
              | undefined;
            if (!parent?.dispatchSync) return;
            try {
              setProbe((p) => ({ ...p, tabPress: p.tabPress + 1 }));
              const tabsKey = navigation.getState().key;
              parent.dispatchSync({ type: 'PRELOAD', payload: { name: 'explore' }, target: tabsKey });
              parent.dispatchSync({ ...CommonActions.navigate('explore'), target: tabsKey });
              // Round 8: same cold-start race as MAP above — retry once
              // after 150 ms, only when 'explore' is absent from the
              // live routes. Success path untouched.
              if (!navigation.getState().routes.some((r: { name: string }) => r.name === 'explore')) {
                setTimeout(() => {
                  try {
                    const retryKey = navigation.getState().key;
                    parent.dispatchSync({ type: 'PRELOAD', payload: { name: 'explore' }, target: retryKey });
                    parent.dispatchSync({ ...CommonActions.navigate('explore'), target: retryKey });
                  } catch {
                    // Still dead — same as today, no regression.
                  }
                }, 150);
              }
              e.preventDefault();
            } catch {
              // Fall through: the default tab press runs.
            }
          },
        })}
        options={{
          title: 'PROFILE',
          // Per-screen lazy:false — same reason as MAP above.
          lazy: false,
          tabBarIcon: ({ color, focused }) => (
            <View style={[styles.iconOrb, focused && styles.iconOrbActive]}>
              <Ionicons name={focused ? 'person' : 'person-outline'} size={23} color={color} />
            </View>
          ),
        }}
      />
    </Tabs>
    <View
      pointerEvents="none"
      style={{ position: 'absolute', top: 0, left: 0, right: 0, zIndex: 9999, backgroundColor: 'rgba(0,0,0,0.75)', padding: 6 }}
    >
      <Text style={{ color: '#fff', fontSize: 11 }}>
        PROBE seen:{probe.seen} tabPress:{probe.tabPress} last:{probe.last}
      </Text>
    </View>
    </>
  );
}

const styles = StyleSheet.create({
  bar: {
    position: 'absolute',
    left: 22,
    right: 22,
    bottom: 26,
    height: 78,
    borderRadius: 26,
    backgroundColor: 'rgba(20, 20, 38, 0.88)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.10)',
    borderTopWidth: 1,
    elevation: 14,
    shadowColor: Theme.colors.primaryContainer,
    shadowOpacity: 0.22,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 8 },
    paddingTop: 8,
  },
  label: {
    fontFamily: Theme.fonts.label,
    fontSize: 9,
    fontWeight: 'bold',
    letterSpacing: 1.5,
    marginBottom: 10,
  },
  icon: { marginTop: 6 },
  iconOrb: {
    width: 44,
    height: 30,
    borderRadius: 15,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconOrbActive: {
    backgroundColor: 'rgba(0, 227, 253, 0.14)',
    borderWidth: 1,
    borderColor: 'rgba(0, 227, 253, 0.25)',
  },
});
