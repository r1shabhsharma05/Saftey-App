import { Tabs } from 'expo-router';
import { CommonActions, type NavigationAction } from '@react-navigation/native';
import React from 'react';
import { StyleSheet, View } from 'react-native';
import { Ionicons, MaterialCommunityIcons } from '@expo/vector-icons';
import { Theme } from '@/constants/theme';

/**
 * Floating glass tab bar — the 2026 premium pattern:
 * detached pill, hairline border, cyan glow, active icon in a tinted orb.
 */
export default function TabLayout() {
  return (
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
          // tab stays put — the first tap is silently lost and only a
          // later tap lands. Navigating synchronously here bypasses the
          // routing queue, so the first tap switches tabs even before the
          // queued preload has turned the placeholder into a live route.
          // The sync dispatch must run on the PARENT navigator, not on
          // this screen's navigation: lazy:false preloads every tab on
          // mount, and preloaded routes keep isPreloaded:true, whose
          // per-screen dispatchSync silently drops the action in
          // production (no error, no log) — calling it here made every
          // tab tap dead. The parent's dispatchSync is ungated, and with
          // no origin key the action resolves to the deepest focused
          // navigator, i.e. this tabs router. If no parent dispatch
          // exists, don't preventDefault — let the default tab press run.
          tabPress: (e) => {
            const parent = navigation.getParent() as unknown as
              | { dispatchSync: (action: NavigationAction) => void }
              | undefined;
            if (parent?.dispatchSync) {
              e.preventDefault();
              parent.dispatchSync(CommonActions.navigate('map'));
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
          // parent-navigator dispatch as MAP: the screen's own
          // dispatchSync is a silent no-op while the route is preloaded.
          tabPress: (e) => {
            const parent = navigation.getParent() as unknown as
              | { dispatchSync: (action: NavigationAction) => void }
              | undefined;
            if (parent?.dispatchSync) {
              e.preventDefault();
              parent.dispatchSync(CommonActions.navigate('explore'));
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
