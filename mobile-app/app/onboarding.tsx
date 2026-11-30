import React, { useState } from 'react';
import { View, Text, StyleSheet, Pressable, ScrollView, Dimensions } from 'react-native';
import * as Linking from 'expo-linking';
import { LinearGradient } from 'expo-linear-gradient';
import { MaterialCommunityIcons, Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import Animated, { FadeInUp, FadeIn } from 'react-native-reanimated';
import AuthBackground from '../components/auth/Background';
import { AuthTheme } from '../constants/auth-theme';
import { PRIVACY_URL, TERMS_URL } from '../constants/legal';

const { width, height } = Dimensions.get('window');

// E2: the carousel that did not exist — one static screen, arrow
// straight to /login. Three slides, copy from existing app text.
// Headline is data (line1 / accent / line2) so the array can live at
// module level — styles is declared below this file's component.
const SLIDES: { kicker: string; line1: string; accent: string; line2: string; meta: string; avatars: boolean }[] = [
  {
    kicker: 'STAY PROTECTED',
    line1: 'Safety in',
    accent: 'Every',
    line2: ' Moment',
    meta: '24/7\nGuardian network',
    avatars: true,
  },
  {
    kicker: 'ONE-TAP SOS',
    line1: 'Help in',
    accent: 'One Tap',
    line2: '',
    meta: 'Emergency contacts + nearby\nguardians get your live location',
    avatars: false,
  },
  {
    kicker: 'SAFE PLACES NEAR YOU',
    line1: 'Safe places',
    accent: 'Near You',
    line2: '',
    meta: 'Police, hospitals, crowded hubs\n+ a walking route to the nearest',
    avatars: false,
  },
];

/**
 * Onboarding — Floxly reference screen 1, adapted for SafeLife AI:
 * vivid blue gradient, glowing protection orb, headline, Skip + arrow CTA.
 */
export default function OnboardingScreen() {
  const router = useRouter();
  const [slide, setSlide] = useState(0);
  const goLogin = () => router.replace('/login');
  // Arrow advances the carousel; on the last slide it goes to /login.
  const goNext = () => {
    if (slide < SLIDES.length - 1) setSlide(slide + 1);
    else goLogin();
  };

  return (
    <AuthBackground>
      <ScrollView
        contentContainerStyle={styles.scroll}
        showsVerticalScrollIndicator={false}
      >
      <View style={styles.root}>
        {/* Top-left brand */}
        <Animated.View entering={FadeIn.duration(500)} style={styles.brandRow}>
          <MaterialCommunityIcons name="shield-check" size={26} color="#fff" />
          <Text style={styles.brandText}>SafeLife AI</Text>
        </Animated.View>

        {/* Protection orb visual */}
        <Animated.View entering={FadeIn.duration(700)} style={styles.orbWrap}>
          <View style={styles.orbOuter}>
            <LinearGradient
              colors={['rgba(124, 196, 255, 0.55)', 'rgba(34, 211, 238, 0.08)']}
              style={styles.orb}
            >
              <View style={styles.orbInner}>
                <MaterialCommunityIcons
                  name="shield-check"
                  size={110}
                  color="#fff"
                />
              </View>
            </LinearGradient>
          </View>
          {/* Orbiting dots */}
          <View style={[styles.orbitDot, styles.orbit1]} />
          <View style={[styles.orbitDot, styles.orbit2]} />
          <View style={[styles.orbitDot, styles.orbit3]} />
        </Animated.View>

        {/* Copy — carousel slide (E2). key re-triggers the enter animation per slide. */}
        <Animated.View key={slide} entering={FadeInUp.delay(150).duration(500)} style={styles.copy}>
          <Text style={styles.kicker}>{SLIDES[slide].kicker}</Text>
          <Text style={styles.headline}>
            {SLIDES[slide].line1}
            {'\n'}
            <Text style={styles.headlineAccent}>{SLIDES[slide].accent}</Text>
            {SLIDES[slide].line2}
          </Text>
          <View style={styles.metaRow}>
            {SLIDES[slide].avatars && (
              <View style={styles.avatarStack}>
                <View style={[styles.miniAvatar, { backgroundColor: '#4a9eff' }]}>
                  <Ionicons name="person" size={14} color="#fff" />
                </View>
                <View style={[styles.miniAvatar, { backgroundColor: '#22d3ee', marginLeft: -10 }]}>
                  <Ionicons name="person" size={14} color="#fff" />
                </View>
                <View style={[styles.miniAvatar, { backgroundColor: '#7cc4ff', marginLeft: -10 }]}>
                  <Ionicons name="person" size={14} color="#fff" />
                </View>
              </View>
            )}
            <Text style={styles.metaText}>{SLIDES[slide].meta}</Text>
          </View>
        </Animated.View>

        {/* Dots — tappable (E2). */}
        <View style={styles.dots}>
          {SLIDES.map((_, i) => (
            <Pressable
              key={i}
              onPress={() => setSlide(i)}
              hitSlop={10}
              style={[styles.dot, i === slide && styles.dotActive]}
              accessibilityLabel={`Go to slide ${i + 1}`}
            />
          ))}
        </View>

        {/* Bottom actions */}
        <Animated.View entering={FadeInUp.delay(300).duration(500)} style={styles.footer}>
          <Pressable onPress={goLogin} hitSlop={12}>
            <Text style={styles.skip}>Skip</Text>
          </Pressable>
          <Pressable onPress={goNext} style={({ pressed }) => [pressed && styles.pressed]}>
            <LinearGradient colors={AuthTheme.gradients.cta} style={styles.arrowBtn}>
              <Ionicons name="arrow-forward" size={26} color="#fff" />
            </LinearGradient>
          </Pressable>
        </Animated.View>

        {/* O-12.1: Privacy Policy / Terms — same landing pages as
            the login + register screens. */}
        <Animated.View entering={FadeIn.delay(400).duration(500)} style={styles.legalRow}>
          <Pressable onPress={() => Linking.openURL(TERMS_URL)} hitSlop={8}>
            <Text style={styles.legalLink}>Terms of Service</Text>
          </Pressable>
          <Text style={styles.legalSep}> | </Text>
          <Pressable onPress={() => Linking.openURL(PRIVACY_URL)} hitSlop={8}>
            <Text style={styles.legalLink}>Privacy Policy</Text>
          </Pressable>
        </Animated.View>
      </View>
      </ScrollView>
    </AuthBackground>
  );
}

// E5: the orb is capped by viewport height too — the fixed content
// totalled ~722 px against a 577 px viewport, so Skip/Terms fell
// below the fold. The ScrollView above is the backstop: even if the
// content still overflows, the footer stays reachable.
const ORB = Math.min(width * 0.72, 300, Math.max(160, height - 420));

const styles = StyleSheet.create({
  scroll: { flexGrow: 1 },
  root: { flex: 1, paddingHorizontal: 28, paddingTop: 64, paddingBottom: 40 },
  brandRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  brandText: {
    color: '#fff',
    fontFamily: AuthTheme.fonts.headline,
    fontSize: 22,
  },
  orbWrap: {
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 36,
    height: ORB + 40,
  },
  orbOuter: {
    shadowColor: '#7cc4ff',
    shadowOpacity: 0.7,
    shadowRadius: 60,
    shadowOffset: { width: 0, height: 0 },
    elevation: 20,
  },
  orb: {
    width: ORB,
    height: ORB,
    borderRadius: ORB / 2,
    alignItems: 'center',
    justifyContent: 'center',
  },
  orbInner: {
    width: ORB * 0.62,
    height: ORB * 0.62,
    borderRadius: (ORB * 0.62) / 2,
    backgroundColor: 'rgba(10, 30, 70, 0.55)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.25)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  orbitDot: {
    position: 'absolute',
    width: 12,
    height: 12,
    borderRadius: 6,
    backgroundColor: '#22d3ee',
    shadowColor: '#22d3ee',
    shadowOpacity: 0.9,
    shadowRadius: 10,
    elevation: 6,
  },
  orbit1: { top: 30, left: width * 0.16 },
  orbit2: { bottom: 52, right: width * 0.14, backgroundColor: '#fff' },
  orbit3: { top: '52%', left: width * 0.08, width: 8, height: 8, borderRadius: 4 },
  copy: { marginTop: 12 },
  kicker: {
    color: AuthTheme.colors.subtext,
    fontFamily: AuthTheme.fonts.label,
    fontSize: 12,
    letterSpacing: 3,
    marginBottom: 12,
  },
  headline: {
    color: '#fff',
    fontFamily: AuthTheme.fonts.headline,
    fontSize: 40,
    lineHeight: 46,
  },
  headlineAccent: { color: AuthTheme.colors.accent },
  metaRow: { flexDirection: 'row', alignItems: 'center', marginTop: 22, gap: 14 },
  avatarStack: { flexDirection: 'row' },
  miniAvatar: {
    width: 34,
    height: 34,
    borderRadius: 17,
    borderWidth: 2,
    borderColor: 'rgba(255,255,255,0.7)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  metaText: {
    color: AuthTheme.colors.subtext,
    fontFamily: AuthTheme.fonts.body,
    fontSize: 13,
    lineHeight: 17,
  },
  dots: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    gap: 8,
    marginTop: 24,
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: 'rgba(255,255,255,0.3)',
  },
  dotActive: { width: 24, backgroundColor: '#22d3ee' },
  footer: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'flex-end',
    justifyContent: 'space-between',
  },
  skip: {
    color: AuthTheme.colors.subtext,
    fontFamily: AuthTheme.fonts.body,
    fontSize: 16,
    paddingBottom: 14,
  },
  arrowBtn: {
    width: 68,
    height: 68,
    borderRadius: 34,
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#22d3ee',
    shadowOpacity: 0.5,
    shadowRadius: 20,
    shadowOffset: { width: 0, height: 6 },
    elevation: 10,
  },
  pressed: { opacity: 0.8 },
  legalRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    paddingBottom: 8,
  },
  legalLink: {
    color: AuthTheme.colors.faint,
    fontFamily: AuthTheme.fonts.body,
    fontSize: 12,
    textDecorationLine: 'underline',
  },
  legalSep: {
    color: AuthTheme.colors.faint,
    fontFamily: AuthTheme.fonts.body,
    fontSize: 12,
  },
});
