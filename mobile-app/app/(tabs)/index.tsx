import React, { useState, useEffect, useRef, useCallback, useMemo, lazy, Suspense } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  Alert,
  ActivityIndicator,
  AppState,
  Linking,
  Platform,
  ScrollView,
  Share,
} from 'react-native';
import Reanimated, { useSharedValue, useAnimatedStyle, withTiming } from 'react-native-reanimated';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import * as Location from 'expo-location';
import * as Battery from 'expo-battery';
import { Accelerometer } from 'expo-sensors';
import { useRouter, useFocusEffect, useNavigation } from 'expo-router';
import { CommonActions, type NavigationAction } from '@react-navigation/native';
import { supabase } from '../../utils/supabase';
import { ensureProfile } from '../../utils/auth';
import { getBackendUrl } from '../../utils/backendUrl';
import { cacheFix, getFastFix, readCachedFix } from '../../utils/location';
import { Theme } from '../../constants/theme';
import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import { getAuthHeaders } from '../../utils/apiAuth';
import { showAppDialog } from '../../utils/dialog';
import { secureGetItem, secureSetItem, secureRemoveItem } from '../../utils/secureStorage';
import AlertActiveView from '../../components/AlertActiveView';
import { rankSafePlaces, calculateBearing, calculateDistance, getCardinalDirection, withSafety, isValidSafety, scoreRouteLocal, combineRouteSafety, sanitizePhone } from '../../utils/escapeLogic';
import type { SafePlace, SafetyScore } from '../../utils/escapeLogic';
import JourneyCard from '../../components/JourneyCard';
import GuardianCard from '../../components/GuardianCard';
import {
  GUARDIAN_STORAGE_KEY,
  fetchGuardian,
  isValidAlertGuardians,
  sendAlertMessage,
  type AlertGuardiansSummary,
  type Guardian,
} from '../../utils/guardian';
import {
  JOURNEY_STORAGE_KEY,
  buildShareText,
  answerCheckIn,
  createJourney,
  endJourney,
  fetchJourney,
  postJourneyLocation,
  type Journey,
} from '../../utils/journey';
import { decideBatteryAlert, buildQueuedBatteryAlertPayload, BATTERY_LOW_THRESHOLD, BATTERY_FINAL_THRESHOLD, BATTERY_REARM_LEVEL } from '../../utils/batteryAlerts';
import { createShakeDetector } from '../../utils/shakeTrigger';
import { startForceUpdateWatcher, type VersionCheckResult } from '../../utils/forceUpdate';
import ForceUpdateScreen from '../../components/ForceUpdateScreen';
import StealthCamera from '../../components/StealthCamera';
import StealthAudioRecorder from '../../components/StealthAudioRecorder';
import { enqueueEvidenceChunk, flushEvidenceQueue } from '../../utils/evidenceQueue';
import type { EvidenceKind } from '../../utils/evidenceChunks';
import type { SosTriggerSource } from '../../utils/voiceTrigger';
import { startVoiceListener, type VoiceListenerStatus } from '../../utils/voiceListener';
import Card from '../../components/ui/Card';
import StatusPill from '../../components/ui/StatusPill';
import SectionHeader from '../../components/ui/SectionHeader';
import SafeHubCard from '../../components/ui/SafeHubCard';
import PoliceStationCard from '../../components/ui/PoliceStationCard';

// P4: the route card loads only when a route is ready to show,
// not in the home entry chunk.
const RouteMap = lazy(() => import('../../components/RouteMap'));

// Backend URL comes from EXPO_PUBLIC_BACKEND_URL (see .env.example).
// Resolved eagerly: a missing/insecure URL throws a clear config error at
// screen load instead of silently falling back to plaintext HTTP.
const BACKEND_URL = getBackendUrl();

// P5: profile cache key shared with the profile tab (explore.tsx) —
// one row, one key, so home and profile never show different names.
const PROFILE_CACHE_KEY = 'cachedProfile';

// Round 9 (defect 3): Google Places predict is the single source of
// truth for every home surface; the Overpass chain stays only as the
// fallback. The stamped cache is what keeps predict inside its daily
// quota (~100/day per method, ~25 full predictions/day, backend N-03
// grid cache 5 min): a fresh entry for this fix is reused, so predict
// is bought at most once per 5 min per fix, never on every load.
const SAFE_PLACES_CACHE_TTL_MS = 5 * 60 * 1000;
const SAFE_PLACES_CACHE_MAX_DIST_M = 5_000; // ~5 km — same guard as map.web.tsx:118-123

// Round 11 (defect 4): the Route-to-safety card is frozen per
// destination. GET /route races two OSRM hosts with Promise.any and
// they disagree for identical coords — measured 5 Dec for the same
// fix→SKS pair: project-osrm /foot answered (3770 m, 214 s) while
// FOSSGIS routed-foot answered (6498 m, 5199 s). Every fresh fetch
// is a coin toss between "4.0 km · 4 min" and "6.5 km · 1 hr 27 min",
// and the badge swings 87↔67 with the duration. The entry below
// holds the first sane answer (30 min / 500 m) and pins the pick in
// the same entry: SKS (university, 3.6 km × 0.65 = 2.34) and Police
// Jait (4.2 km × 0.6 = 2.52) sit ~180 m apart in perceived distance,
// so any re-annotation flips the winner without a pin.
const ROUTE_CARD_CACHE_KEY = 'routeCardCache';
const ROUTE_CARD_TTL_MS = 30 * 60 * 1000;
const ROUTE_CARD_MAX_MOVE_M = 500;
// Walking floor: 80 m/min (~4.8 km/h). A /route answer faster than
// this is not a walk — 214 s for 3770 m is car speed — so the
// displayed time is never faster than the distance allows.
const WALK_M_PER_MIN = 80;

type RouteCardCacheEntry = {
  placeId: string;
  originLat: number;
  originLng: number;
  distanceM: number;
  durationS: number;
  coordinates: [number, number][];
  exposureSafety: SafetyScore | null;
  combinedSafety: SafetyScore | null;
  ts: number;
};

// A corrupt or partial entry is dropped, never trusted — same rule
// as the places cache above.
const parseRouteCardCache = (raw: string | null): RouteCardCacheEntry | null => {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw);
    if (
      !p ||
      typeof p.placeId !== 'string' ||
      !Number.isFinite(p.originLat) ||
      !Number.isFinite(p.originLng) ||
      !Number.isFinite(p.distanceM) ||
      !Number.isFinite(p.durationS) ||
      !Array.isArray(p.coordinates) ||
      !Number.isFinite(p.ts)
    ) {
      return null;
    }
    return {
      ...p,
      exposureSafety: isValidSafety(p.exposureSafety) ? p.exposureSafety : null,
      combinedSafety: isValidSafety(p.combinedSafety) ? p.combinedSafety : null,
    };
  } catch {
    return null;
  }
};

// Fresh = written < 30 min ago within 500 m of the pin origin. Past
// either bound the card refetches: a walk that far genuinely changes
// the route, and a stale pin must not send the user to a place a
// nearer one has since replaced.
const routeCardCacheIsFresh = (entry: RouteCardCacheEntry, lat: string, lng: string): boolean =>
  Date.now() - entry.ts < ROUTE_CARD_TTL_MS &&
  calculateDistance(entry.originLat, entry.originLng, parseFloat(lat), parseFloat(lng)) <=
    ROUTE_CARD_MAX_MOVE_M;

// A place is a directions target only when it has a real name: the
// Overpass fallback names an unnamed element after its category
// ("POLICE"), and Google directions labels bare coordinates with the
// nearest named POI instead (round-9 retest: an unnamed OSM police
// node opened as "Axis Bank ATM"). Predict places always carry a
// Google-verified name, so they pass.
const isNamedPlace = (p: any): boolean => {
  const name = typeof p?.name === 'string' ? p.name.trim() : '';
  if (!name) return false;
  return name.toUpperCase() !== String(p?.category || '').toUpperCase();
};

// The cache entry is stamped {lat, lng, ts, places}. A bare array is
// the pre-round-9 shape (accepted for instant load, never trusted for
// freshness); anything else unparseable is dropped, never trusted.
const parseSafePlacesCache = (
  raw: string | null,
): { lat: number; lng: number; ts: number; places: any[] } | any[] | null => {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && Array.isArray(parsed.places)) return parsed;
    return null;
  } catch {
    return null;
  }
};

// Fresh = written < 5 min ago within 5 km of this fix. A moved or
// aged entry is dropped, same rule everywhere (see map.web.tsx).
const cacheEntryIsFreshFor = (
  entry: { lat: number; lng: number; ts: number; places: any[] },
  lat: string,
  lng: string,
): boolean =>
  Number.isFinite(entry.lat) &&
  Number.isFinite(entry.lng) &&
  Number.isFinite(entry.ts) &&
  Date.now() - entry.ts < SAFE_PLACES_CACHE_TTL_MS &&
  calculateDistance(entry.lat, entry.lng, parseFloat(lat), parseFloat(lng)) <=
    SAFE_PLACES_CACHE_MAX_DIST_M;

export default function TacticalDashboard() {
  const router = useRouter();
  // WHY: the queued router.push can sit behind a still-pending cold-start
  // navigation while the tab stays put — the first "Map" quick-action tap
  // is silently lost. dispatchSync bypasses the routing queue (same path
  // the tab bar's tabPress listener uses). It exists on the runtime
  // navigation object (expo-router 58.0.31 useNavigationCache) but not
  // in the public NavigationProp type, hence the cast.
  const dispatchSync = (
    useNavigation() as unknown as { dispatchSync: (action: NavigationAction) => void }
  ).dispatchSync;
  // --- States ---
  const [status, setStatus] = useState<'SAFE' | 'ALERT ACTIVE'>('SAFE');
  const [lat, setLat] = useState<string>('Loading...');
  const [lng, setLng] = useState<string>('Loading...');
  const [batteryLevel, setBatteryLevel] = useState(0);
  // Render mirror of batteryKnownRef: the ref gates logic, this state
  // drives the card — without it the card can only render the clamped
  // 0, which reads as a dead battery on devices that report -1.
  const [batteryKnown, setBatteryKnown] = useState(false);
  // D11: charging state gates battery alerts (a plugged-in phone at
  // 10% is not dying). null = the OS cannot say; unknown never blocks.
  const [batteryCharging, setBatteryCharging] = useState<boolean | null>(null);
  // Ref mirrors for the battery-alert effect and queue flushes, whose
  // callbacks close over stale state: the level/state/status mirrors
  // stay current between renders.
  const batteryLevelRef = useRef(0);
  const batteryChargingRef = useRef<boolean | null>(null);
  // expo-battery returns -1 where the level is unknowable; the state
  // clamps that to 0 (pre-existing SOS behaviour), so D11 gates on
  // this flag instead of trusting 0% as a real reading.
  const batteryKnownRef = useRef(false);
  const statusRef = useRef<'SAFE' | 'ALERT ACTIVE'>('SAFE');
  const activeAlertIdRef = useRef<string | null>(null);
  const latRef = useRef('Loading...');
  const lngRef = useRef('Loading...');
  // D11 dedupe: low warning sent once per discharge cycle (persisted
  // so a restart at 12% does not re-warn); final burst sent once per
  // active alert (in-memory — an alert lives in one session).
  const lowBatterySentRef = useRef(false);
  const finalBurstSentRef = useRef<string | null>(null);
  const batteryAlertInFlightRef = useRef(false);
  // Drives the one final-burst line in AlertActiveView: sent, failed,
  // or null (no burst attempted yet / no alert active).
  const [batteryFinalStatus, setBatteryFinalStatus] = useState<'sent' | 'failed' | null>(null);
  const [isMoving, setIsMoving] = useState(false);
  const [userData, setUserData] = useState<any>(null);
  // P5: same stale-while-revalidate cache key the profile tab uses
  // (explore.tsx) — the last profile renders instantly on mount and
  // the network refreshes it behind. The ref guards the cross-account
  // case: a cached row from another account must never flash as this user's.
  const shownUserIdRef = useRef<string | null>(null);
  const [nearestStation, setNearestStation] = useState('Searching...');
  const [isLoading, setIsLoading] = useState(false);
  const [cachedSafePlaces, setCachedSafePlaces] = useState<any[]>([]);
  // Ref mirror of cachedSafePlaces: the location-watch callback chain
  // closes over first-render state, so the 3-minute refresh check read
  // a forever-stale [] and refetched on the 30s cadence all session.
  const cachedPlacesRef = useRef<any[]>([]);
  const updateCachedPlaces = (places: any[]) => {
    // D15: every place carries a safety score — restored pre-D15 cache
    // entries (no safety yet) get a local one; valid scores pass through.
    // (M3) Phones are revalidated on restore too: a cached place from
    // before the allowlist (or a tampered cache) must not reach tel:.
    const scored = places.map((p) => withSafety({ ...p, phone: sanitizePhone(p.phone) }));
    cachedPlacesRef.current = scored;
    setCachedSafePlaces(scored);
  };
  // Double-tap guard for SOS (see sendSOSAlert).
  const sosInFlightRef = useRef(false);
  // D28 shake detector: kept in a ref so re-subscribing the
  // accelerometer (on every location fix, see below) never resets
  // the peaks counted so far mid-shake.
  const shakeDetectorRef = useRef(createShakeDetector());
  // D26 evidence-upload flush guard (the queue itself guards too;
  // this one stops duplicate flushes from the two listeners).
  const evidenceFlushInFlightRef = useRef(false);
  // Last live-tracking update sent to the backend (F2): position +
  // timestamp, so updates go out on movement, not on every GPS tick.
  const lastTrackRef = useRef<{ lat: number; lng: number; at: number } | null>(null);
  // Drives the Safe Hubs card: without it a failed Overpass fetch left the
  // "Scanning…" spinner on screen forever.
  const [safePlacesState, setSafePlacesState] = useState<'loading' | 'ready' | 'empty' | 'error'>('loading');
  // Styled in-app SOS feedback. SOS results used to surface through
  // raw system Alert.alert dialogs — grey, unstyled, and with a
  // misleading "check the backend URL" message on any network hiccup.
  const [sosBanner, setSosBanner] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  // P5: SOS retry progress — the ladder (3 attempts, up to ~37 s)
  // used to run silent behind the spinner; the user now sees which
  // attempt is in flight. Null when no SOS send is running.
  const [sosAttempt, setSosAttempt] = useState<{ attempt: number; total: number } | null>(null);
  const bannerTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showBanner = (kind: 'success' | 'error', text: string) => {
    setSosBanner({ kind, text });
    if (bannerTimer.current) clearTimeout(bannerTimer.current);
    if (kind === 'success') {
      bannerTimer.current = setTimeout(() => setSosBanner(null), 7000);
    }
  };
  const [locationError, setLocationError] = useState<string | null>(null);
  // D5 outbox hardening — what the D4 engine returns for one SOS:
  // `reached` (the server accepted the alert, even on total delivery
  // failure) vs a transport failure (the alert never left the phone).
  // The distinction decides whether the phone may re-send: a reached
  // alert is server-owned (its QStash retry is the server's job), so
  // re-POSTing it would create a duplicate SOS. Only a never-reached
  // alert goes into the local queue.
  type AlertPostResult = {
    reached: boolean;
    success: boolean;
    alertId: string | null;
    delivery: any[] | null;
    retry: { queued?: boolean; reason?: string } | null;
  };
  type QueuedSOS = {
    payload: Record<string, unknown>;
    queuedAt: number;
    attempts: number;
    nextRetryAt: number;
  };
  // Local-queue backoff between flush attempts (30s → 2m → 5m → 15m,
  // capped): the queue must not hammer a flaky link, and a flush
  // attempt is only meaningful when connectivity has returned.
  const QUEUE_BACKOFF_MS = [30000, 120000, 300000, 900000];
  // The alert the delivery-status UI polls (D4 GET /alert/:id) and the
  // receipts it shows. Null until an SOS has reached the server.
  const [activeAlertId, setActiveAlertId] = useState<string | null>(null);
  const [deliveryReceipts, setDeliveryReceipts] = useState<any[] | null>(null);
  // D21: the guardian summary polled with the receipts — who was
  // notified, who accepted, their live pins, preset messages.
  const [alertGuardians, setAlertGuardians] = useState<AlertGuardiansSummary | null>(null);
  // D10: distinct contact confirmations + escalation schedule/runs,
  // polled with the receipts — the victim sees whether anyone has
  // confirmed and whether the ladder is still running.
  const [ackCount, setAckCount] = useState<number>(0);
  const [escalation, setEscalation] = useState<any | null>(null);
  // D16: Journey Guardian — the active trip, or null. journeyRef
  // mirrors it for the location effect, whose callback closes over
  // stale state; journeyViewUrl is the signed share link returned
  // at create time (persisted with the id so sharing survives a
  // restart); journeyDistanceM is the live distance to the
  // destination, recomputed on each posted position.
  const [journey, setJourney] = useState<Journey | null>(null);
  const [journeyBusy, setJourneyBusy] = useState(false);
  const [checkInBusy, setCheckInBusy] = useState(false);
  const [journeyViewUrl, setJourneyViewUrl] = useState<string | null>(null);
  const [journeyDistanceM, setJourneyDistanceM] = useState<number | null>(null);
  const journeyRef = useRef<Journey | null>(null);
  const lastJourneyTrackRef = useRef<{ lat: number; lng: number; at: number } | null>(null);
  // D19: Guardian Network — the guardian record, or null. Refreshed
  // whenever the tab regains focus (the guardian screen edits it) and
  // on mount, restored from SecureStore like the journey.
  const [guardian, setGuardian] = useState<Guardian | null>(null);
  useFocusEffect(
    useCallback(() => {
      let cancelled = false;
      (async () => {
        try {
          const raw = await secureGetItem(GUARDIAN_STORAGE_KEY);
          const stored = raw ? JSON.parse(raw) : null;
          if (!stored || typeof stored.id !== 'string') return;
          const live = await fetchGuardian(BACKEND_URL, stored.id);
          if (live && !cancelled) setGuardian(live);
        } catch {
          /* restore is best-effort */
        }
      })();
      return () => {
        cancelled = true;
      };
    }, [])
  );
  // D14: in-app walking route to the nearest-best safe place (OSRM via
  // GET /route). routeKeyRef rounds the position to ~100 m so the route
  // refetches only when the user actually moves, not on every GPS tick;
  // routeInFlightRef stops a GPS tick mid-fetch from launching a second
  // identical request.
  const [route, setRoute] = useState<{ coordinates: [number, number][]; distanceM: number; durationS: number; safety?: SafetyScore } | null>(null);
  const [routeState, setRouteState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const routeKeyRef = useRef('');
  const routeInFlightRef = useRef(false);
  // Round 11 (defect 4): the frozen route card, loaded once on mount
  // (the pin + figures survive reloads — that is the whole point).
  const [routeCardCache, setRouteCardCache] = useState<RouteCardCacheEntry | null>(null);
  // The combined badge that rode with the frozen figures — the live
  // combine would re-derive it from a fresh place score and drift.
  const [frozenRouteSafety, setFrozenRouteSafety] = useState<SafetyScore | null>(null);
  // Whether a never-reached SOS sits in the local queue — drives the
  // persistent "SOS queued" pill (a dismissed banner must not hide
  // that an SOS is still unsent).
  const [queuedSOS, setQueuedSOS] = useState(false);
  // NetInfo + AppState can fire flushes at the same moment; without
  // this guard the same queued SOS would be POSTed twice.
  const flushInFlightRef = useRef(false);
  // M-10: cancel generation. handleCancelQueuedSOS bumps this; a
  // flush captures it at start and checks it after the POST — a
  // cancel that lands mid-flight must neither resurrect the queue
  // entry nor report a success for an SOS the user stopped.
  const cancelGenerationRef = useRef(0);
  // M-13: a foreground re-check that finds this build below the min
  // blocks the tab with the same no-bypass screen _layout uses.
  const [forceUpdate, setForceUpdate] = useState<{
    minSupportedVersion?: string;
    latestVersion?: string;
  } | null>(null);
  // M-14: a voice/shake trigger does not send at once — it arms a
  // 10 s on-device cancel window. The ref holds the live timer and
  // source for the AppState listener (which closes over first-render
  // state); the state drives the countdown banner.
  const [pendingTrigger, setPendingTrigger] = useState<{
    source: 'voice' | 'shake';
    secondsLeft: number;
  } | null>(null);
  const pendingTriggerRef = useRef<{ source: 'voice' | 'shake' } | null>(null);
  const pendingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // M-14: backgrounded mid-window — the SOS is not sent while the
  // app is backgrounded (no UI to cancel it there); it fires the
  // moment the app returns to the foreground instead.
  const pendingSendOnReturnRef = useRef(false);
  const lastFetchTime = useRef<number>(0);
  const locSubRef = useRef<Location.LocationSubscription | null>(null);
  const batSubRef = useRef<{ remove: () => void } | null>(null);
  const batStateSubRef = useRef<{ remove: () => void } | null>(null);

  // --- SOS press feedback (animate-expo): a 0.97 scale in 100ms on
  // press-in, back on release. No loops, no tilt, no pulse — the SOS
  // button is a critical control and must sit still.
  const sosScale = useSharedValue(1);
  const sosStyle = useAnimatedStyle(() => ({
    transform: [{ scale: sosScale.value }],
  }));

  // --- Effects ---
  useEffect(() => {
    const setupSubscriptions = async () => {
      try {
        // Instant offline loading — parsed in its OWN try: this sits
        // inside the one big setup try, and a corrupt cache value used
        // to throw here and silently skip everything after it (battery,
        // profile, and the location watch — no GPS fix, SOS blocked).
        try {
          const offlineCache = await AsyncStorage.getItem('safePlacesCache');
          if (offlineCache) {
            // Round 9: a stamped entry older than the 5-min TTL never
            // seeds the home (the fetch below replaces it). A bare
            // array is the pre-round-9 shape — accepted for instant
            // load only, it carries no stamp to check.
            const parsedCache = parseSafePlacesCache(offlineCache);
            if (parsedCache) {
              const places = Array.isArray(parsedCache) ? parsedCache : parsedCache.places;
              const fresh =
                Array.isArray(parsedCache) ||
                Date.now() - parsedCache.ts < SAFE_PLACES_CACHE_TTL_MS;
              if (places.length > 0 && fresh) updateCachedPlaces(places);
            }
          }
        } catch {
          /* cache is best-effort */
        }

        // (a) Seed coordinates from the last cached fix so the Live
        // Location card never sits on 'Loading...' when GPS is slow —
        // and SOS can still send with the last known position.
        // The fix comes from SecureStore via readCachedFix (13.1):
        // precise coordinates are PII and never sit in plaintext
        // AsyncStorage. A pre-fix plaintext copy migrates on read.
        try {
          const cachedCoords = await readCachedFix();
          if (cachedCoords) {
            applyCoords({
              latitude: cachedCoords.latitude,
              longitude: cachedCoords.longitude,
              speed: null,
            });
          }
        } catch {
          /* cache is best-effort */
        }

        // GPS first, before the battery/profile work below: the watch
        // is the only way off 'Loading...' on web (no cross-reload
        // fix cache there — SecureStore is memory-only on web), and
        // it used to sit last behind unbounded Supabase awaits, so a
        // stalled profile fetch left the card on 'Loading...' for the
        // whole session. It manages its own errors, so it runs
        // un-awaited (same as the foreground-restart call below).
        void startLocationWatch();

        // getBatteryLevelAsync returns -1 on devices/emulators where
        // the battery API is unsupported — Math.round(-1 * 100) put
        // "Battery: -100%" into SOS messages. Clamp unknowns to 0.
        const level = await Battery.getBatteryLevelAsync();
        batteryKnownRef.current = level >= 0;
        setBatteryKnown(level >= 0);
        setBatteryLevel(level >= 0 ? Math.round(level * 100) : 0);

        batSubRef.current = Battery.addBatteryLevelListener(({ batteryLevel }) => {
          batteryKnownRef.current = batteryLevel >= 0;
          setBatteryKnown(batteryLevel >= 0);
          setBatteryLevel(batteryLevel >= 0 ? Math.round(batteryLevel * 100) : 0);
        });

        // D11: charging state (gates battery alerts) + the persisted
        // low-warning flag. A level already above the re-arm line
        // clears a stale flag left by an earlier discharge cycle.
        const toCharging = (s: Battery.BatteryState): boolean | null =>
          s === Battery.BatteryState.CHARGING || s === Battery.BatteryState.FULL
            ? true
            : s === Battery.BatteryState.UNPLUGGED
              ? false
              : null;
        const state = await Battery.getBatteryStateAsync();
        setBatteryCharging(toCharging(state));
        batStateSubRef.current = Battery.addBatteryStateListener(({ batteryState }) => {
          setBatteryCharging(toCharging(batteryState));
        });
        try {
          const lowSent = await AsyncStorage.getItem('batteryLowAlertSent');
          lowBatterySentRef.current = lowSent === '1' && level >= 0 && Math.round(level * 100) <= BATTERY_REARM_LEVEL;
          if (lowSent === '1' && lowBatterySentRef.current === false) {
            await AsyncStorage.removeItem('batteryLowAlertSent');
          }
        } catch {
          /* flag is best-effort */
        }

        // P5: render the cached profile instantly (stale-while-
        // revalidate, same key as the profile tab); the network
        // refresh below replaces it. A corrupt cache must not skip
        // the rest of setup, so this parses in its own try.
        try {
          const cachedProfile = await AsyncStorage.getItem(PROFILE_CACHE_KEY);
          if (cachedProfile) {
            const parsedProfile = JSON.parse(cachedProfile);
            if (parsedProfile && typeof parsedProfile.id === 'string') {
              shownUserIdRef.current = parsedProfile.id;
              setUserData(parsedProfile);
            }
          }
        } catch {
          /* cache is best-effort */
        }

        const { data: { user } } = await supabase.auth.getUser();
        if (user) {
          // P5: a cached row from another account (sign-out → sign-in
          // as someone else) must never stand as this user's — drop
          // it and fall through to the fresh load below.
          if (shownUserIdRef.current && shownUserIdRef.current !== user.id) {
            shownUserIdRef.current = null;
            await AsyncStorage.removeItem(PROFILE_CACHE_KEY).catch(() => {});
            setUserData(null);
          }
          // P5: ensure + select run together instead of one after the
          // other. They race on first login (row not created yet), so
          // an empty select re-runs once after ensure settles — the
          // normal case saves a round trip, the new-user case still
          // gets its row.
          const selectProfile = () =>
            supabase.from('profiles').select('*').eq('id', user.id).single();
          const [, { data }] = await Promise.all([ensureProfile(user), selectProfile()]);
          let row = data ?? null;
          if (!row) {
            // First login: the row did not exist when the select ran
            // (ensure was still creating it) — one re-select now that
            // ensure has settled.
            const retry = await selectProfile();
            row = retry.data ?? null;
          }
          if (row) {
            setUserData(row);
            shownUserIdRef.current = user.id;
            await AsyncStorage.setItem(PROFILE_CACHE_KEY, JSON.stringify(row)).catch(() => {});
          }
        }

      } catch (err) {
        console.log('Setup error:', err);
      }
    };

    setupSubscriptions();

    // Deliver any SOS that was queued while the network was down —
    // on launch and every time the app returns to the foreground.
    flushPendingSOS();
    flushPendingBatteryAlert();
    // M-13: re-check the force-update gate on every foreground
    // return, not just at launch — a stale build must not run all
    // day because /version was unreachable at 8 am.
    const stopForceUpdateWatcher = startForceUpdateWatcher(BACKEND_URL, (result: VersionCheckResult) => {
      setForceUpdate({
        minSupportedVersion: result.minSupportedVersion,
        latestVersion: result.latestVersion,
      });
    });
    const appStateSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        // M-14: backgrounded mid-cancel-window — the armed SOS
        // fires now that the user is back and can see the screen.
        if (pendingSendOnReturnRef.current && pendingTriggerRef.current) {
          const source = pendingTriggerRef.current.source;
          pendingSendOnReturnRef.current = false;
          pendingTriggerRef.current = null;
          setPendingTrigger(null);
          void sendSOSRef.current(source);
        }
        flushPendingSOS();
        flushPendingBatteryAlert();
        flushEvidenceQueueNow();
        // O-11.1: the GPS watch was torn down on background — restart
        // it now (no-op when it is already running).
        if (!locSubRef.current) void startLocationWatch();
      } else if (state === 'background' || state === 'inactive') {
        // M-14: freeze the cancel window while backgrounded — the
        // countdown cannot run where the user cannot see or cancel
        // it. The SOS is deferred to the foreground (flag above),
        // not dropped and not sent blind.
        if (pendingTriggerRef.current) {
          if (pendingTimerRef.current) clearInterval(pendingTimerRef.current);
          pendingTimerRef.current = null;
          pendingSendOnReturnRef.current = true;
        }
        // O-11.1: tear the GPS watch DOWN on background — the old
        // code only gated its output while the watch kept running
        // (and the OS kept the GPS radio hot).
        locSubRef.current?.remove();
        locSubRef.current = null;
      }
    });
    // D5 net-state awareness: flush the moment connectivity returns,
    // instead of only on foreground — and never attempt a flush while
    // offline (flushPendingSOS itself still backoff-gates each try).
    // The listener also fires once immediately with the current state.
    const netInfoSub = NetInfo.addEventListener((state) => {
      if (state.isConnected && state.isInternetReachable !== false) {
        flushPendingSOS();
        flushPendingBatteryAlert();
        flushEvidenceQueueNow();
      }
    });
    // Seed the queued pill from storage: a queued SOS must stay
    // visible across restarts until it is delivered or expires.
    secureGetItem('pendingSOS')
      .then((raw) => setQueuedSOS(!!raw))
      .catch(() => {});

    // D16: restore an in-progress journey across restarts. The
    // server is the source of truth: a journey the server reports
    // finished (or unknown) clears the stored id instead of showing
    // a trip that is over.
    secureGetItem(JOURNEY_STORAGE_KEY)
      .then(async (raw) => {
        try {
          const stored = raw ? JSON.parse(raw) : null;
          if (!stored || typeof stored.id !== 'string') return;
          const live = await fetchJourney(BACKEND_URL, stored.id);
          if (live && live.state === 'active') {
            setJourney(live);
            setJourneyViewUrl(typeof stored.viewUrl === 'string' ? stored.viewUrl : null);
          } else {
            await secureRemoveItem(JOURNEY_STORAGE_KEY).catch(() => {});
          }
        } catch {
          /* restore is best-effort */
        }
      })
      .catch(() => {});

    return () => {
      locSubRef.current?.remove();
      batSubRef.current?.remove();
      batStateSubRef.current?.remove();
      appStateSub.remove();
      netInfoSub();
      stopForceUpdateWatcher();
      if (pendingTimerRef.current) clearInterval(pendingTimerRef.current);
      pendingTimerRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Ref mirrors for battery-alert checks and queue flushes (see the
  // D11 refs above): kept current by this effect, read by callbacks
  // that would otherwise close over stale state.
  useEffect(() => {
    batteryLevelRef.current = batteryLevel;
    batteryChargingRef.current = batteryCharging;
    statusRef.current = status;
    activeAlertIdRef.current = activeAlertId;
    latRef.current = lat;
    lngRef.current = lng;
    journeyRef.current = journey;
  }, [batteryLevel, batteryCharging, status, activeAlertId, lat, lng, journey]);

  const applyCoords = (coords: { latitude: number; longitude: number; speed?: number | null }) => {
    const currentLat = coords.latitude.toFixed(6);
    const currentLng = coords.longitude.toFixed(6);
    setLat(currentLat);
    setLng(currentLng);
    setIsMoving(coords.speed != null && coords.speed > 0.5);
    // Persist every fix so the next cold start can seed instantly.
    void cacheFix({
      latitude: coords.latitude,
      longitude: coords.longitude,
      timestamp: Date.now(),
    });
    fetchSafePlacesCache(currentLat, currentLng);
  };

  const updateLocationData = (location: Location.LocationObject) => {
    // (11.1) Defence-in-depth: the watch is torn down on background
    // (AppState listener above), so a fix arriving here while
    // backgrounded should be impossible — drop it rather than
    // caching or posting it if one ever slips through.
    if (AppState.currentState !== 'active') return;
    applyCoords(location.coords);
  };

  /**
   * Location strategy: permission → cached fix first (instant) with
   * a fresh fix refining in the background → live watch. The watch
   * starts even if the first fixes fail, so a late GPS lock still
   * lands. Failures are logged (never fatal) and permission problems
   * surface via `locationError` in the Live Location card.
   */
  const startLocationWatch = async () => {
    // The permission request is the one await in the home mount chain
    // with no timeout of its own: on web it bottoms out in
    // navigator.geolocation.getCurrentPosition with no timeout, which
    // never calls back when the browser's location service is
    // unavailable — the watch below then never starts and the card
    // sits on 'Loading...' forever. Race it against 10 s and start
    // the watch anyway: the watch prompts for permission itself on
    // web, and rejects without permission on native (caught below).
    // A rejection (no permissions API in the browser) is the same
    // unknown state, not a denial — only a definitive non-granted
    // answer returns early with the guidance message.
    const pendingPermission = Location.requestForegroundPermissionsAsync().catch(() => null);
    const permission = await Promise.race([
      pendingPermission,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 10000)),
    ]);
    if (permission && permission.status !== 'granted') {
      setLocationError(
        permission.canAskAgain
          ? 'Location permission is off. SafeLife needs your location for SOS alerts and nearby safe places.'
          : 'Location permission is permanently off. Enable it for SafeLife in Settings to use SOS.'
      );
      return;
    }
    // Timed out, not denied: the answer may still land later (slow
    // answer on the system dialog) — start the watch then, if the
    // attempt below already failed for want of permission.
    if (!permission) {
      void pendingPermission.then((late) => {
        if (late && late.status === 'granted' && !locSubRef.current) void startLocationWatch();
      });
    }
    setLocationError(null);

    // (b) Cached last-known fix — instant — with a fresh fix refining
    // it in the background (utils/location.ts). The refine's fresh fix
    // used to only land in the cache: with no cached fix the card sat
    // on 'Loading...' until the watch's first fix, minutes on web.
    // Hand it to the screen when it lands instead.
    const cached = await getFastFix((fresh) => {
      applyCoords({ latitude: fresh.latitude, longitude: fresh.longitude, speed: null });
    });
    if (cached) {
      applyCoords({ latitude: cached.latitude, longitude: cached.longitude, speed: null });
    }

    // (c) Live watch — starts regardless of whether a fix landed yet.
    try {
      locSubRef.current?.remove();
      locSubRef.current = await Location.watchPositionAsync(
        { accuracy: Location.Accuracy.Balanced, timeInterval: 10000, distanceInterval: 50 },
        (loc) => updateLocationData(loc)
      );
    } catch (err) {
      console.log('Watch position failed:', err);
    }
  };

  const handleEnableLocation = async () => {
    const { status, canAskAgain } = await Location.getForegroundPermissionsAsync();
    if (status !== 'granted' && !canAskAgain) {
      // Permanently denied — the in-app prompt can't be shown again.
      Linking.openSettings();
      return;
    }
    await startLocationWatch();
  };

  // Round 9 (defect 3): predict-first. One GET returns up to 20
  // Google places already annotated with distanceKm/walkMinutes from
  // this exact fix. A non-OK status (429 budget-exhausted included),
  // an empty list, or a transport failure returns null — the caller
  // falls through to the Overpass chain, never an error screen.
  const fetchPredictPlaces = async (lat: string, lng: string): Promise<any[] | null> => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      const response = await fetch(`${BACKEND_URL}/safe-places/predict?lat=${lat}&lng=${lng}`, {
        headers: await getAuthHeaders(),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!response.ok) return null;
      const data = await response.json().catch(() => null);
      if (!data || !Array.isArray(data.places) || data.places.length === 0) return null;
      return data.places
        .filter((p: any) => p && Number.isFinite(p.lat) && Number.isFinite(p.lng))
        .map((p: any) => {
          // Predict categories are police/hospital/other only (fire
          // stations and pharmacies ride as 'other'); the home shape
          // keeps the same fields the Overpass path already sets, so
          // rankSafePlaces, the police rows, hub list and JourneyCard
          // chips keep working unchanged. Google returns no phone —
          // police rows dial 100 via sanitizePhone, never a guessed
          // number.
          const category = p.category === 'police' ? 'police' : p.category === 'hospital' ? 'hospital' : 'other';
          return withSafety({
            id: typeof p.id === 'string' ? p.id : `${p.lat},${p.lng}`,
            lat: p.lat,
            lng: p.lng,
            name:
              typeof p.name === 'string' && p.name.trim()
                ? p.name
                : category === 'police'
                  ? 'Police Station'
                  : category === 'hospital'
                    ? 'Hospital'
                    : 'Safe place',
            phone: undefined,
            category,
            type: typeof p.type === 'string' ? p.type : undefined,
            distanceKm:
              typeof p.distanceKm === 'number' && Number.isFinite(p.distanceKm) ? p.distanceKm : null,
            walkMinutes: typeof p.walkMinutes === 'number' ? p.walkMinutes : null,
            openNow: typeof p.openNow === 'boolean' ? p.openNow : null,
            source: 'google-places',
          });
        });
    } catch {
      return null;
    }
  };

  // One landing spot for a successful places fetch (either source):
  // state + stamped cache + the "Nearest:" station name. An empty
  // list never overwrites the cache — a failed lookup must not evict
  // good pins. `restamp` is false only when reusing a fresh stamped
  // entry: re-stamping on reuse would slide the TTL forward forever
  // and the cache would never age.
  const commitSafePlaces = (places: any[], lat: string, lng: string, restamp = true) => {
    // Round 10: a reused cache carries distances measured from the
    // original fetch fix — re-annotate from the current settled fix
    // (haversine, 0.01 km) so the numbers never drift between loads.
    // Fresh fetches keep the backend's own annotation untouched.
    const settled = restamp
      ? places
      : places.map((p: any) => {
          if (!Number.isFinite(p?.lat) || !Number.isFinite(p?.lng)) return p;
          const km = Math.round((calculateDistance(parseFloat(lat), parseFloat(lng), p.lat, p.lng) / 1000) * 100) / 100;
          return { ...p, distanceKm: km, walkMinutes: Math.max(1, Math.round((km * 1000) / 80)) };
        });
    updateCachedPlaces(settled);
    setSafePlacesState(places.length > 0 ? 'ready' : 'empty');
    if (places.length > 0 && restamp) {
      AsyncStorage.setItem(
        'safePlacesCache',
        JSON.stringify({ lat: parseFloat(lat), lng: parseFloat(lng), ts: Date.now(), places }),
      ).catch(() => {});
    }
    const rankedAll = rankSafePlaces(settled, parseFloat(lat), parseFloat(lng));
    const namedPolice = rankedAll.filter((p) => p.category === 'police' && isNamedPlace(p));
    if (namedPolice.length > 0) {
      setNearestStation(namedPolice[0].name || 'Police Station Nearby');
    } else if (rankedAll.length > 0 && isNamedPlace(rankedAll[0])) {
      setNearestStation(rankedAll[0].name || 'Safe Zone Nearby');
    } else if (rankedAll.length > 0) {
      setNearestStation('Police Station Nearby');
    } else {
      setNearestStation('No station found nearby');
    }
  };

  const fetchSafePlacesCache = async (lat: string, lng: string, force = false) => {
    const now = Date.now();

    // Prevent API spam bans: 30s cooldown, 3min refresh when data exists.
    // `force` (the Retry button) bypasses the cooldown on user demand.
    if (!force && now - lastFetchTime.current < 30000) return;
    if (!force && now - lastFetchTime.current < 180000 && cachedPlacesRef.current.length > 0) return;

    lastFetchTime.current = now;
    setSafePlacesState('loading');

    // Quota guard: a fresh stamped entry for this fix is reused — no
    // network, no predict spend. `force` (Retry) still re-buys on
    // user demand.
    if (!force) {
      try {
        const cached = parseSafePlacesCache(await AsyncStorage.getItem('safePlacesCache'));
        if (
          cached &&
          !Array.isArray(cached) &&
          cacheEntryIsFreshFor(cached, lat, lng) &&
          cached.places.length > 0
        ) {
          commitSafePlaces(cached.places, lat, lng, false);
          return;
        }
      } catch {
        /* fall through to the network */
      }
    }

    // Predict-first: Google is the single source of truth for every
    // home surface. Police rows come from this list filtered
    // category==='police' — never from a separate OSM query.
    try {
      const predicted = await fetchPredictPlaces(lat, lng);
      if (predicted && predicted.length > 0) {
        commitSafePlaces(predicted, lat, lng);
        return;
      }
    } catch {
      /* predict down — fall through to the Overpass chain */
    }

    try {
      const query = `[out:json];(nwr["amenity"="police"](around:20000,${lat},${lng});nwr["amenity"~"hospital|clinic|mall|cafe|bank|pharmacy|university|college"](around:10000,${lat},${lng});nwr["tourism"~"hostel|hotel"](around:10000,${lat},${lng});nwr["shop"~"mall|supermarket|department_store"](around:10000,${lat},${lng}););out center;`;
      // First try our own backend's /safe-places proxy: it runs the
      // Overpass query server-side (fast region, cached, bounded
      // timeouts) and returns the same JSON shape — a phone on flaky
      // data gets one small fast response instead of wrestling
      // Overpass directly. The direct endpoints stay as fallback.
      const urls = [
        `${BACKEND_URL}/safe-places?lat=${lat}&lng=${lng}`,
        `https://overpass-api.de/api/interpreter?data=${encodeURIComponent(query)}`,
        `https://overpass.kumi.systems/api/interpreter?data=${encodeURIComponent(query)}`,
      ];
      let data: any = null;
      let lastErr: any = null;
      for (const url of urls) {
        try {
          const controller = new AbortController();
          const t = setTimeout(() => controller.abort(), 25000);
          const response = await fetch(url, {
            // The backend proxy gets the JWT; the public Overpass
            // fallbacks get no header (they are not our backend).
            headers: url.startsWith(BACKEND_URL) ? await getAuthHeaders() : {},
            signal: controller.signal,
          });
          clearTimeout(t);
          if (!response.ok) throw new Error(`Places HTTP ${response.status}`);
          data = await response.json();
          break;
        } catch (e) {
          lastErr = e;
        }
      }
      if (!data) throw lastErr || new Error('Places unreachable');

      if (data.elements && data.elements.length > 0) {
        const parsedPlaces = data.elements.map((el: any) => {
          let category = 'other';
          const amenity = el.tags?.amenity || '';
          const tourism = el.tags?.tourism || '';
          const shop = el.tags?.shop || '';
          const name = (el.tags?.name || '').toLowerCase();

          if (amenity.includes('police')) category = 'police';
          else if (amenity.includes('university') || amenity.includes('college') || name.includes('gla university')) category = 'university';
          else if (amenity.includes('hospital') || amenity.includes('clinic')) category = 'hospital';
          else if (tourism.includes('hostel') || tourism.includes('hotel') || name.includes('hostel')) category = 'hostel';
          else if (amenity.includes('mall') || amenity.includes('cafe') || amenity.includes('bank') || amenity.includes('pharmacy') || shop !== '') category = 'crowd';

          const pLat = el.lat || el.center?.lat;
          const pLng = el.lon || el.center?.lon;
          // D15: the backend annotates distanceKm/openNow/safety; the
          // direct-Overpass fallback has none of them, so distance is
          // computed here and openNow stays unknown (never guessed).
          const distanceKm =
            typeof el.distanceKm === 'number' && Number.isFinite(el.distanceKm)
              ? el.distanceKm
              : Math.round((calculateDistance(parseFloat(lat), parseFloat(lng), pLat, pLng) / 1000) * 100) / 100;
          const openNow = typeof el.openNow === 'boolean' ? el.openNow : null;
          return withSafety({
            id: el.id,
            lat: pLat,
            lng: pLng,
            name: el.tags?.name || category.toUpperCase(),
            // (M3) OSM phone is crowd-edited text — allowlisted here,
            // never passed raw to tel:.
            phone: sanitizePhone(el.tags?.phone || el.tags?.['contact:phone']),
            category,
            distanceKm,
            openNow,
            // Round 9: provenance — renderers tell a predict
            // straight-line distance from an Overpass one by the
            // source, and the police-row guard trusts only named
            // places or Google-verified ones.
            source: 'overpass',
            safety: isValidSafety(el.safety) ? el.safety : undefined,
          });
        }).filter((p: any) => p.lat && p.lng);

        // One landing spot for both sources (see commitSafePlaces):
        // state + stamped cache + the "Nearest:" station name.
        commitSafePlaces(parsedPlaces, lat, lng);
      } else {
        setSafePlacesState('empty');
        setNearestStation('No station found nearby');
      }
    } catch (err) {
      setSafePlacesState('error');
      setNearestStation('Station data unavailable');
    }
  };

  // One SOS POST with a hard timeout. Returns the full server answer,
  // not just a boolean — D5 needs the alertId and delivery receipts
  // for the status UI, and the reached/success split for the queue:
  // a 502 still carries alertId + receipts (the server owns that
  // alert and its retry), while a transport failure carries nothing
  // (the alert never left the phone). Success is still only ever
  // claimed on the backend's own success flag — never on a blind 200.
  // (H2) `reached` means the server OWNS this alert: a success flag,
  // an alert id, or a queued retry. A JSON error reply with none of
  // those (400/401/429/503) is NOT reached — the alert stays queued
  // and is re-sent later instead of being silently dropped.
  const postAlertOnce = async (payload: Record<string, unknown>): Promise<AlertPostResult> => {
    const notReached: AlertPostResult = { reached: false, success: false, alertId: null, delivery: null, retry: null };
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    try {
      const response = await fetch(`${BACKEND_URL}/alert`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          // JWT auth: the signed-in user's Supabase access token.
          ...(await getAuthHeaders()),
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const data = await response.json().catch(() => null);
      if (!data) return notReached;
      const alertId = typeof data.alertId === 'string' ? data.alertId : null;
      const retry = data.retry && typeof data.retry === 'object' ? data.retry : null;
      if (!data.success && !alertId && retry?.queued !== true) return notReached;
      return {
        reached: true,
        success: !!data.success,
        alertId,
        delivery: Array.isArray(data.delivery) ? data.delivery : null,
        retry,
      };
    } catch {
      return notReached;
    } finally {
      clearTimeout(timeout);
    }
  };

  // An SOS must be stubborn: one failed attempt on a flaky mobile link
  // used to be the end of it (the old code gave up after a single try
  // and showed a grey system dialog). Three attempts with backoff —
  // then the caller decides (queue vs server-owned) from the result.
  // Returns the first success, else the last attempt's result, so a
  // reached-but-failed alert is never mistaken for a transport failure.
  const postAlertWithRetry = async (payload: Record<string, unknown>): Promise<AlertPostResult> => {
    const delays = [0, 2500, 7000];
    let last: AlertPostResult = { reached: false, success: false, alertId: null, delivery: null, retry: null };
    for (let i = 0; i < delays.length; i++) {
      const delay = delays[i];
      if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      // P5: show the ladder's progress — the user sees the attempt
      // count instead of a silent spinner for up to ~37 s.
      setSosAttempt({ attempt: i + 1, total: delays.length });
      last = await postAlertOnce(payload);
      if (last.success) {
        setSosAttempt(null);
        return last;
      }
    }
    setSosAttempt(null);
    return last;
  };

  // Emergency contacts cached locally at save time in the Contacts
  // tab — the same list rides every SOS and every battery alert.
  const readEmergencyContacts = async (): Promise<{ name: string; phone: string }[]> => {
    try {
      // Secure storage now (2.6/13.1): the Contacts tab writes the
      // same key via secureSetItem; a pre-move plaintext copy is
      // migrated once by secureGetItem.
      const rawContacts = await secureGetItem('emergencyContacts');
      if (!rawContacts) return [];
      const parsed = JSON.parse(rawContacts);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((c) => c && typeof c.phone === 'string' && c.phone.trim() !== '')
        .slice(0, 10)
        .map((c) => ({ name: typeof c.name === 'string' ? c.name : '', phone: c.phone }));
    } catch {
      /* contacts are an optional part of the payload */
      return [];
    }
  };

  // One battery-alert POST with a hard timeout, mirroring
  // postAlertOnce. Reached means the server answered (even with a
  // 502 — the fan-out was attempted); only a transport failure
  // means the alert never left the phone.
  const postBatteryAlertOnce = async (
    payload: Record<string, unknown>
  ): Promise<{ reached: boolean; success: boolean }> => {
    const notReached = { reached: false, success: false };
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    try {
      const response = await fetch(`${BACKEND_URL}/battery-alert`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(await getAuthHeaders()),
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const data = await response.json().catch(() => null);
      if (!data) return notReached;
      return { reached: true, success: !!data.success };
    } catch {
      return notReached;
    } finally {
      clearTimeout(timeout);
    }
  };

  // D11: send one battery alert (low warning or final burst). A
  // failure queues it as pendingBatteryAlert — unlike an SOS, a
  // battery alert has no server-side retry, so the phone must
  // re-attempt it when connectivity returns (flushPendingBatteryAlert
  // re-checks freshness first; a stale warning is dropped, never sent).
  const sendBatteryAlert = async (kind: 'low' | 'final'): Promise<void> => {
    if (batteryAlertInFlightRef.current) return;
    if (lat === 'Loading...' || lng === 'Loading...' || isNaN(parseFloat(lat)) || isNaN(parseFloat(lng))) return;
    batteryAlertInFlightRef.current = true;
    try {
      const contacts = await readEmergencyContacts();
      const payload = {
        kind,
        lat,
        lng,
        name: userData ? `${userData.first_name} ${userData.last_name}` : 'Unknown User',
        phone: userData ? userData.phone : 'Not Provided',
        battery: batteryLevel,
        contacts,
        ...(kind === 'final' && activeAlertId ? { alertId: activeAlertId } : {}),
      };
      const result = await postBatteryAlertOnce(payload);
      if (result.success) {
        await secureRemoveItem('pendingBatteryAlert').catch(() => {});
        if (kind === 'low') {
          lowBatterySentRef.current = true;
          await AsyncStorage.setItem('batteryLowAlertSent', '1').catch(() => {});
          showBanner('success', 'Low-battery alert sent to your emergency contacts with your last location.');
        } else {
          finalBurstSentRef.current = activeAlertId;
          setBatteryFinalStatus('sent');
        }
      } else {
        // Queued in SecureStore, never plaintext AsyncStorage (13.1).
        // Only the SHRUNK copy is queued (F-M1): buildQueuedBatteryAlertPayload
        // truncates every string to the caps the server applies on receipt,
        // so a 10-contact worst case serializes well under SecureStore's
        // 2048-byte Android cap. secureSetItem still swallows a refused
        // write (unchanged residual) — the shrink makes the drop
        // practically unreachable for realistic contact lists.
        await secureSetItem(
          'pendingBatteryAlert',
          JSON.stringify({ payload: buildQueuedBatteryAlertPayload(payload), queuedAt: Date.now(), nextRetryAt: Date.now() })
        ).catch(() => {});
        if (kind === 'low') {
          showBanner('error', 'Low-battery alert could not be delivered — it is queued and will retry when the network returns.');
        } else {
          setBatteryFinalStatus('failed');
        }
      }
    } finally {
      batteryAlertInFlightRef.current = false;
    }
  };

  // Retry a queued battery alert when connectivity returns. Freshness
  // is re-checked against live refs before sending: a low warning
  // whose phone has since charged, or a final burst whose alert has
  // ended, is dropped as stale history. A still-valid failure is
  // kept with a 5-minute backoff; anything older than 6 hours is
  // dropped (a battery warning that old describes a dead phone).
  const flushPendingBatteryAlert = async (force = false): Promise<void> => {
    try {
      const raw = await secureGetItem('pendingBatteryAlert');
      if (!raw) return;
      const parsed = JSON.parse(raw);
      const drop = async () => {
        await secureRemoveItem('pendingBatteryAlert').catch(() => {});
      };
      if (!parsed || !parsed.payload || Date.now() - (parsed.queuedAt || 0) > 6 * 60 * 60 * 1000) {
        await drop();
        return;
      }
      if (!force && Date.now() < (parsed.nextRetryAt || 0)) return;
      const p = parsed.payload;
      if (p.kind === 'low') {
        if (
          !batteryKnownRef.current ||
          batteryLevelRef.current > BATTERY_LOW_THRESHOLD ||
          batteryChargingRef.current === true ||
          lowBatterySentRef.current
        ) {
          await drop();
          return;
        }
      } else if (p.kind === 'final') {
        if (
          !batteryKnownRef.current ||
          statusRef.current !== 'ALERT ACTIVE' ||
          p.alertId !== activeAlertIdRef.current ||
          batteryLevelRef.current > BATTERY_FINAL_THRESHOLD ||
          finalBurstSentRef.current === p.alertId
        ) {
          await drop();
          return;
        }
      } else {
        await drop();
        return;
      }
      // Refresh position/battery from live refs when a fix exists;
      // otherwise keep the stored trigger-time values.
      const fresh = { ...p };
      if (
        latRef.current !== 'Loading...' &&
        lngRef.current !== 'Loading...' &&
        !isNaN(parseFloat(latRef.current)) &&
        !isNaN(parseFloat(lngRef.current))
      ) {
        fresh.lat = latRef.current;
        fresh.lng = lngRef.current;
      }
      fresh.battery = batteryLevelRef.current;
      const result = await postBatteryAlertOnce(fresh);
      if (result.success) {
        await drop();
        if (p.kind === 'low') {
          lowBatterySentRef.current = true;
          await AsyncStorage.setItem('batteryLowAlertSent', '1').catch(() => {});
        } else {
          finalBurstSentRef.current = p.alertId;
          setBatteryFinalStatus('sent');
        }
      } else {
        await secureSetItem(
          'pendingBatteryAlert',
          JSON.stringify({ ...parsed, payload: fresh, nextRetryAt: Date.now() + 300000 })
        ).catch(() => {});
      }
    } catch {
      /* the queue is best-effort */
    }
  };

  // Poll D4's GET /alert/:id for fresh receipts (a server retry can
  // flip a channel after the first response). A 404 keeps the last
  // known receipts: on serverless without Supabase configured, an id
  // created on another instance reads as "not found here" — blanking
  // the UI on that would be a lie about a delivered alert.
  const fetchAlertStatus = async (alertId: string): Promise<void> => {
    try {
      const response = await fetch(`${BACKEND_URL}/alert/${encodeURIComponent(alertId)}`, {
        headers: await getAuthHeaders(),
      });
      const data = await response.json().catch(() => null);
      if (data && data.success && data.alert && Array.isArray(data.alert.delivery)) {
        setDeliveryReceipts(data.alert.delivery);
        setAckCount(Array.isArray(data.alert.acks) ? data.alert.acks.length : 0);
        setEscalation(data.alert.escalation ?? null);
        setAlertGuardians(isValidAlertGuardians(data.alert.guardians) ? data.alert.guardians : null);
      }
    } catch {
      /* polling is best-effort; the last receipts stay on screen */
    }
  };

  // D21: one victim preset message to the responding guardians, then
  // refresh the guardian summary so the sent line appears.
  const sendVictimPreset = async (key: string): Promise<void> => {
    if (!activeAlertId) return;
    try {
      await sendAlertMessage(BACKEND_URL, activeAlertId, { sender: 'victim', key });
      await fetchAlertStatus(activeAlertId);
    } catch {
      /* best-effort like the rest of the SOS screen */
    }
  };

  // One live-tracking update while an alert is active. Fire-and-
  // forget: a failed update must never disturb the SOS screen.
  // D9: the active alert id rides along so the server can move the
  // contacts-side alert page to this position.
  const postLocationUpdate = async (uLat: string, uLng: string, uAlertId?: string | null): Promise<void> => {
    try {
      await fetch(`${BACKEND_URL}/location-update`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(await getAuthHeaders()),
        },
        body: JSON.stringify({ lat: uLat, lng: uLng, ...(uAlertId ? { alertId: uAlertId } : {}) }),
      });
    } catch {
      /* best-effort */
    }
  };

  // D16: start a Journey Guardian trip to a nearby safe place.
  // No local queue: a trip start that never reached the server is
  // retryable by tapping again — queueing it would create a stale
  // trip (wrong origin, expired ETA) when connectivity returns.
  const startJourney = async (place: SafePlace, etaMinutes: number): Promise<void> => {
    if (journeyBusy) return;
    if (lat === 'Loading...' || lng === 'Loading...' || isNaN(parseFloat(lat)) || isNaN(parseFloat(lng))) {
      showBanner('error', 'No location fix yet — SafeLife needs your GPS position to start a journey.');
      return;
    }
    setJourneyBusy(true);
    try {
      // D17: the escalation timer needs the traveller's emergency
      // contacts — same list SOS uses, phones only.
      const journeyContacts = await readEmergencyContacts();
      // D18: send the walking polyline the dashboard already fetched
      // for the map (GeoJSON [lng,lat] → {lat,lng}) so the server
      // measures deviation against the road, not the straight line.
      // Only when the fetched route is for THIS place — otherwise
      // the create goes without a route and the server falls back
      // to the straight line, exactly as before.
      const journeyRoute =
        route && routeState === 'ready' && routePlace && routePlace.id === place.id
          ? route.coordinates
              .filter((c) => Array.isArray(c) && Number.isFinite(c[0]) && Number.isFinite(c[1]))
              .map(([lng, lat]) => ({ lat, lng }))
          : undefined;
      const result = await createJourney(
        BACKEND_URL,
        {
          originLat: parseFloat(lat),
          originLng: parseFloat(lng),
          destLat: place.lat,
          destLng: place.lng,
          destinationLabel: place.name,
          etaMinutes,
          contacts: journeyContacts.map((c) => ({ phone: c.phone })),
          ...(journeyRoute && journeyRoute.length >= 2 ? { route: journeyRoute } : {}),
        },
        userData ? `${userData.first_name} ${userData.last_name}` : 'Unknown User'
      );
      if (!result.reached) {
        showBanner('error', 'Journey could not be started — the connection failed. Try again when the network returns.');
        return;
      }
      if (!result.success || !result.journey) {
        showBanner('error', `Journey could not be started — SafeLife refused the trip${result.error ? ` (${result.error})` : ''}. Check the destination and try again.`);
        return;
      }
      setJourney(result.journey);
      setJourneyViewUrl(result.viewUrl);
      setJourneyDistanceM(calculateDistance(parseFloat(lat), parseFloat(lng), place.lat, place.lng));
      await secureSetItem(
        JOURNEY_STORAGE_KEY,
        JSON.stringify({ id: result.journey.id, viewUrl: result.viewUrl })
      ).catch(() => {});
      showBanner('success', `Journey started — heading to ${place.name}. Share the link so your contacts can follow you.`);
    } catch {
      // readEmergencyContacts can throw where postJson cannot — without
      // this the tap dies silently (unhandled rejection, no banner).
      showBanner('error', 'Journey could not be started — something went wrong. Try again.');
    } finally {
      setJourneyBusy(false);
    }
  };

  // D17: answer the server's "Sab theek hai?" prompt. The poll
  // refreshes the journey right after, so a cleared prompt vanishes
  // on the next 30 s tick even if this set fails to stick locally.
  const answerJourneyCheckIn = async (ok: boolean): Promise<void> => {
    const current = journeyRef.current;
    if (!current || checkInBusy || !current.checkIn) return;
    setCheckInBusy(true);
    try {
      const result = await answerCheckIn(BACKEND_URL, current.id, ok);
      if (!result.reached || !result.success || !result.journey) {
        showBanner('error', 'Could not send your answer — try again.');
        return;
      }
      setJourney(result.journey);
      showBanner(
        'success',
        ok ? 'Got it — stay safe.' : 'Help is on the way — your emergency contacts have been alerted.'
      );
    } finally {
      setCheckInBusy(false);
    }
  };

  // D16: share the signed live-trip link with the native share sheet.
  // The link (not coordinates) is the live source — a pasted pin
  // would go stale the moment the user moves.
  const shareJourney = async (): Promise<void> => {
    const current = journeyRef.current;
    if (!current) return;
    try {
      await Share.share({ message: buildShareText(current, journeyViewUrl) });
    } catch {
      /* dismissed */
    }
  };

  // D16: end the active trip (arrived or cancelled). The server is
  // authoritative: only a journey it confirms finished clears the
  // local state — a transport failure leaves the trip running rather
  // than pretending it ended.
  const endActiveJourney = async (action: 'arrived' | 'cancelled'): Promise<void> => {
    const current = journeyRef.current;
    if (!current || journeyBusy) return;
    setJourneyBusy(true);
    try {
      const finished = await endJourney(BACKEND_URL, current.id, action);
      if (!finished) {
        showBanner('error', 'Could not reach SafeLife to end the journey — it is still active. Try again.');
        return;
      }
      setJourney(null);
      setJourneyViewUrl(null);
      setJourneyDistanceM(null);
      lastJourneyTrackRef.current = null;
      await secureRemoveItem(JOURNEY_STORAGE_KEY).catch(() => {});
      showBanner(
        'success',
        action === 'arrived' ? 'Journey complete — you arrived safely.' : 'Journey cancelled.'
      );
    } finally {
      setJourneyBusy(false);
    }
  };

  // D16: poll the active journey (same 30 s cadence as the alert
  // receipts poll). A transport failure keeps the last known trip —
  // blanking the card on a flaky link would be a lie about a live
  // journey. A server-side finished state clears it: the trip ended
  // elsewhere (another device, or the server), and the card must not
  // keep offering ARRIVED for a trip that is over.
  const fetchJourneyStatus = async (journeyId: string): Promise<void> => {
    try {
      const live = await fetchJourney(BACKEND_URL, journeyId);
      if (!live) return;
      if (live.state !== 'active') {
        setJourney(null);
        setJourneyViewUrl(null);
        setJourneyDistanceM(null);
        lastJourneyTrackRef.current = null;
        await secureRemoveItem(JOURNEY_STORAGE_KEY).catch(() => {});
        showBanner('success', 'Your journey ended.');
        return;
      }
      setJourney(live);
      const la = parseFloat(latRef.current);
      const ln = parseFloat(lngRef.current);
      if (Number.isFinite(la) && Number.isFinite(ln)) {
        setJourneyDistanceM(calculateDistance(la, ln, live.destination.lat, live.destination.lng));
      }
    } catch {
      /* polling is best-effort; the last trip stays on screen */
    }
  };

  // Live tracking (F2): the backend's /location-update endpoint had
  // zero callers, so the "LIVE LOCATION TRACKING" link in the SOS
  // Telegram message pointed at the static trigger-time pin while
  // claiming real-time updates. While an alert is active, send an
  // update whenever the user has moved ≥25m and ≥30s have passed
  // since the last one. The first fix after activation only seeds
  // the baseline — /alert already delivered that position.
  useEffect(() => {
    if (status !== 'ALERT ACTIVE') {
      lastTrackRef.current = null;
      return;
    }
    const la = parseFloat(lat);
    const ln = parseFloat(lng);
    if (!Number.isFinite(la) || !Number.isFinite(ln)) return;
    const last = lastTrackRef.current;
    const now = Date.now();
    if (!last) {
      lastTrackRef.current = { lat: la, lng: ln, at: now };
      return;
    }
    if (now - last.at < 30000) return;
    if (calculateDistance(last.lat, last.lng, la, ln) < 25) return;
    lastTrackRef.current = { lat: la, lng: ln, at: now };
    postLocationUpdate(lat, lng, activeAlertId);
  }, [status, lat, lng, activeAlertId]);

  // D5 delivery-status polling: while an alert is active, refresh its
  // receipts every 30s (the live-tracking cadence) so a server-side
  // retry shows up in the AlertActiveView without a manual refresh.
  // Ticks are skipped while backgrounded (AppState gate, 11.1), and
  // polling stops the moment the alert stops.
  useEffect(() => {
    if (status !== 'ALERT ACTIVE' || !activeAlertId) return;
    const id = setInterval(() => {
      if (AppState.currentState === 'active') fetchAlertStatus(activeAlertId);
    }, 30000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, activeAlertId]);

  // D16: live journey tracking — same ≥25 m / ≥30 s cadence as alert
  // tracking, posted to the journey instead of the alert. The first
  // fix after starting only seeds the baseline — POST /journeys
  // already delivered the origin. Distance-to-destination updates
  // here too, so the card counts down without a server round-trip.
  useEffect(() => {
    if (!journey || journey.state !== 'active') {
      lastJourneyTrackRef.current = null;
      return;
    }
    const la = parseFloat(lat);
    const ln = parseFloat(lng);
    if (!Number.isFinite(la) || !Number.isFinite(ln)) return;
    setJourneyDistanceM(calculateDistance(la, ln, journey.destination.lat, journey.destination.lng));
    const last = lastJourneyTrackRef.current;
    const now = Date.now();
    if (!last) {
      lastJourneyTrackRef.current = { lat: la, lng: ln, at: now };
      return;
    }
    if (now - last.at < 30000) return;
    if (calculateDistance(last.lat, last.lng, la, ln) < 25) return;
    lastJourneyTrackRef.current = { lat: la, lng: ln, at: now };
    void postJourneyLocation(BACKEND_URL, journey.id, la, ln);
  }, [journey, lat, lng]);

  // D16: journey status polling — refresh the trip every 30s while
  // it is active, so an ETA/overdue change (or a finish from another
  // device) reaches the card. Ticks are skipped while backgrounded
  // (AppState gate, 11.1); polling stops the moment the trip ends.
  const activeJourneyId = journey && journey.state === 'active' ? journey.id : null;
  useEffect(() => {
    if (!activeJourneyId) return;
    const id = setInterval(() => {
      if (AppState.currentState === 'active') fetchJourneyStatus(activeJourneyId);
    }, 30000);
    return () => clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeJourneyId]);

  // D11: fire the battery alert the moment a threshold is crossed —
  // level, charging state, alert status and position changes all
  // re-run this. decide() plus the sent refs make it fire once per
  // cycle; climbing above the re-arm level clears the low flag so a
  // later drain warns again. Unknown battery readings never fire.
  useEffect(() => {
    if (!batteryKnownRef.current) return;
    if (batteryLevel > BATTERY_REARM_LEVEL && lowBatterySentRef.current) {
      lowBatterySentRef.current = false;
      AsyncStorage.removeItem('batteryLowAlertSent').catch(() => {});
    }
    const kind = decideBatteryAlert({
      level: batteryLevel,
      charging: batteryCharging,
      alertActive: status === 'ALERT ACTIVE',
      lowSent: lowBatterySentRef.current,
      finalSent: !!activeAlertId && finalBurstSentRef.current === activeAlertId,
    });
    if (!kind) return;
    void sendBatteryAlert(kind);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [batteryLevel, batteryCharging, status, activeAlertId, lat, lng]);

  // Send a previously queued SOS (stored only when the alert never
  // reached the server — a reached alert is server-owned, never
  // queued, so this can never duplicate an SOS). Backoff-gated
  // unless `force` (the queued pill's RETRY NOW): a flush that fails
  // to reach the server pushes nextRetryAt out by the backoff table
  // instead of retrying on every foreground event. A flush that
  // reaches the server drops the queue item even when delivery
  // itself failed — the server's retry owns that alert from here.
  const flushPendingSOS = async (force = false) => {
    if (flushInFlightRef.current) return;
    flushInFlightRef.current = true;
    // M-10: the generation at flush start — a cancel that lands
    // while the POST below is in flight bumps it, and the checks
    // after the await must honour that cancel.
    const generation = cancelGenerationRef.current;
    try {
      const raw = await secureGetItem('pendingSOS');
      if (!raw) {
        setQueuedSOS(false);
        return;
      }
      const parsed = JSON.parse(raw) as QueuedSOS;
      // A queued alert older than a day is history, not an emergency —
      // drop it instead of retrying it on every foreground forever.
      if (!parsed || Date.now() - (parsed.queuedAt || 0) > 24 * 60 * 60 * 1000) {
        await secureRemoveItem('pendingSOS');
        setQueuedSOS(false);
        return;
      }
      if (!force && Date.now() < (parsed.nextRetryAt || 0)) return;
      if (!parsed.payload) {
        await secureRemoveItem('pendingSOS');
        setQueuedSOS(false);
        return;
      }
      const result = await postAlertOnce(parsed.payload);
      // M-10: the user cancelled while this POST was in flight.
      // Never resurrect the queue entry and never report success
      // for an SOS the user stopped — the queue item is already
      // gone (the cancel removed it) and it stays gone.
      if (cancelGenerationRef.current !== generation) return;
      if (!result.reached) {
        // Still never reached the server: keep it queued, back off —
        // but only if the stored entry is still THIS one. Re-read
        // first: a cancel (or a newer queued SOS) must not be
        // overwritten by this flush's stale copy.
        const storedRaw = await secureGetItem('pendingSOS').catch(() => null);
        const stored = storedRaw ? (JSON.parse(storedRaw) as QueuedSOS | null) : null;
        if (!stored || stored.queuedAt !== parsed.queuedAt) {
          setQueuedSOS(!!stored);
          return;
        }
        const attempts = (parsed.attempts || 0) + 1;
        const delay = QUEUE_BACKOFF_MS[Math.min(attempts - 1, QUEUE_BACKOFF_MS.length - 1)];
        await secureSetItem(
          'pendingSOS',
          JSON.stringify({ ...parsed, attempts, nextRetryAt: Date.now() + delay })
        ).catch(() => {});
        setQueuedSOS(true);
        return;
      }
      await secureRemoveItem('pendingSOS');
      setQueuedSOS(false);
      if (result.alertId) {
        setActiveAlertId(result.alertId);
        AsyncStorage.setItem('lastAlertId', result.alertId).catch(() => {});
      }
      if (result.delivery) setDeliveryReceipts(result.delivery);
      if (result.success) {
        showBanner('success', 'Queued SOS delivered — your earlier alert just reached SafeLife on Telegram.');
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      } else if (result.retry?.queued) {
        showBanner('error', 'Queued SOS reached SafeLife but delivery failed — the server will keep retrying it.');
      } else {
        showBanner('error', 'Queued SOS reached SafeLife but could not be delivered, and automatic retry is not configured — tap SOS again if you are still in danger.');
      }
    } catch {
      /* the queue is best-effort */
    } finally {
      flushInFlightRef.current = false;
    }
  };

  // A queued SOS auto-sends on reconnect — without a cancel, a
  // user who is safe again has no way to stop it. Cancelling drops
  // the stored payload, so the flush finds nothing to send — and
  // bumps the generation first, so a flush already in flight (M-10)
  // cannot re-save the entry or report a success after the cancel.
  const handleCancelQueuedSOS = async () => {
    cancelGenerationRef.current += 1;
    // Honest wording when a flush is mid-flight: the cancel stops
    // any re-send, but a POST that already reached the server
    // cannot be recalled — the banner must not claim otherwise.
    const flushInFlight = flushInFlightRef.current;
    await secureRemoveItem('pendingSOS').catch(() => {});
    setQueuedSOS(false);
    showBanner(
      'success',
      flushInFlight
        ? 'Cancel requested — the queued SOS will not be re-sent. If it already reached SafeLife it cannot be recalled.'
        : 'Queued SOS cancelled — nothing will be sent.'
    );
  };

  // D26 stealth recording — the recorder components mount with the
  // ALERT ACTIVE view below and only once the SOS has REACHED the
  // server (an alertId exists): a never-reached SOS has no alert to
  // attach evidence to, and its queue (D5) re-sends the SOS itself.
  // Recording never blocks or delays the SOS — a denied mic/camera
  // just means that half is missing, and the alert proceeds.
  // One finished 5 s segment: enqueue durably, then try the upload
  // now — the flush is also retried on reconnect/foreground, so a
  // failed attempt here is a backoff, never a loss.
  const handleEvidenceChunk = async (kind: EvidenceKind, uri: string) => {
    const alertId = activeAlertIdRef.current;
    if (!alertId) return;
    const chunk = await enqueueEvidenceChunk(alertId, kind, uri);
    if (chunk) void flushEvidenceQueueNow();
  };

  const flushEvidenceQueueNow = async () => {
    if (evidenceFlushInFlightRef.current) return;
    evidenceFlushInFlightRef.current = true;
    try {
      await flushEvidenceQueue(BACKEND_URL);
    } catch {
      /* the queue persists; the next flush retries */
    } finally {
      evidenceFlushInFlightRef.current = false;
    }
  };

  // SMS needs no data connection at all — the last-resort channel when
  // the network is down. Opens the user's SMS app with the SOS text
  // prefilled; they pick a contact and hit send.
  const sendSOSviaSMS = () => {
    const who = userData ? `${userData.first_name} ${userData.last_name}` : 'a SafeLife user';
    const text =
      `SOS! I need help. I am ${who}. My location: ` +
      `https://maps.google.com/?q=${lat},${lng} (battery ${batteryKnownRef.current ? `${batteryLevel}%` : 'unknown'}) — sent from SafeLife`;
    Linking.openURL(`sms:?&body=${encodeURIComponent(text)}`).catch(() => {});
  };

  // M-11: one idempotency id per SOS attempt-set. The same id
  // rides every retry of the same SOS (postAlertWithRetry) and the
  // queued re-send (the payload is stored whole), so the server can
  // dedup a retry whose first response was lost instead of
  // dispatching the same SOS twice. Contract: the backend dedups
  // on `clientAlertId` — until the server honours it, the id is
  // sent but duplicates are still possible server-side.
  const newClientAlertId = (): string => {
    try {
      const uuid = (crypto as { randomUUID?: () => string }).randomUUID;
      if (typeof uuid === 'function') return uuid();
    } catch {
      /* fall through to the getRandomValues form below */
    }
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };

  // M-14: a voice/shake trigger does not send at once — it arms a
  // 10 s on-device cancel window (the window voiceTrigger.ts
  // references as a backstop, which did not exist until now). The
  // countdown banner is the only thing standing between a false
  // trigger (TV saying "help help", a bumpy bus) and a live SOS.
  // The 60 s detector cooldowns still apply after firing.
  const clearPendingTrigger = () => {
    if (pendingTimerRef.current) clearInterval(pendingTimerRef.current);
    pendingTimerRef.current = null;
    pendingTriggerRef.current = null;
    pendingSendOnReturnRef.current = false;
    setPendingTrigger(null);
  };

  const armTrigger = (source: 'voice' | 'shake') => {
    if (pendingTriggerRef.current || activeAlertIdRef.current) return;
    pendingTriggerRef.current = { source };
    setPendingTrigger({ source, secondsLeft: 10 });
    const endsAt = Date.now() + 10000;
    pendingTimerRef.current = setInterval(() => {
      const left = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
      if (left <= 0) {
        clearPendingTrigger();
        void sendSOSAlert(source);
        return;
      }
      setPendingTrigger({ source, secondsLeft: left });
    }, 1000);
  };

  const cancelPendingTrigger = () => {
    clearPendingTrigger();
    showBanner('success', 'SOS cancelled — nothing was sent.');
  };

  // Latest armTrigger in a ref so the speech listener (subscribed
  // once) always arms with fresh state — same pattern as sendSOSRef.
  const armTriggerRef = useRef(armTrigger);
  armTriggerRef.current = armTrigger;

  const sendSOSAlert = async (triggerSource: SosTriggerSource = 'button') => {
    // In-flight guard: a double-tap (or a tap during the press
    // animation) used to launch concurrent POSTs — the duplicate could
    // hit the backend rate limiter and report failure for an SOS that
    // actually went through.
    if (sosInFlightRef.current) return;
    sosInFlightRef.current = true;
    // M-14: a button SOS supersedes an armed voice/shake trigger —
    // without this the countdown would fire a second SOS after
    // this one.
    clearPendingTrigger();
    // Block only when NO coordinates exist at all — neither a live fix
    // nor a cached one (lat/lng stay 'Loading...' only in that case).
    // Never send placeholder strings: the backend rejects non-numeric
    // coordinates with a 400.
    if (lat === 'Loading...' || lng === 'Loading...' || isNaN(parseFloat(lat)) || isNaN(parseFloat(lng))) {
      sosInFlightRef.current = false;
      showBanner('error', 'No location fix yet — SafeLife needs your GPS position for an SOS. Enable GPS / location permission and try again.');
      return;
    }
    setIsLoading(true);
    setStatus('ALERT ACTIVE');
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);

    // Emergency contacts picked in the Contacts tab (cached locally at
    // save time) ride along with every SOS so the backend can list them
    // in the alert message.
    const sosContacts = await readEmergencyContacts();

    const payload = {
      lat,
      lng,
      name: userData ? `${userData.first_name} ${userData.last_name}` : 'Unknown User',
      phone: userData ? userData.phone : 'Not Provided',
      battery: batteryLevel,
      status: isMoving ? 'Moving' : 'Stationary',
      nearestStation,
      contacts: sosContacts,
      // M-11: idempotency id for this SOS attempt-set (see
      // newClientAlertId) — same id on every retry and queued
      // re-send of this SOS; a new SOS gets a new id.
      clientAlertId: newClientAlertId(),
      // D25/D28: which input fired this SOS — the server allowlists
      // it and records it on the alert (audit + D29 feature logging).
      triggerSource,
    };

    try {
      const result = await postAlertWithRetry(payload);
      if (result.reached) {
        // The server owns this alert now — even on total delivery
        // failure. Never queue a reached alert: re-POSTing it later
        // would be a second SOS, not a retry.
        if (result.alertId) {
          setActiveAlertId(result.alertId);
          AsyncStorage.setItem('lastAlertId', result.alertId).catch(() => {});
        }
        if (result.delivery) setDeliveryReceipts(result.delivery);
        // D11: a new alert gets a fresh final-burst allowance.
        finalBurstSentRef.current = null;
        setBatteryFinalStatus(null);
        await secureRemoveItem('pendingSOS').catch(() => {});
        setQueuedSOS(false);
        if (!result.success) {
          // Success needs no dialog: the screen switches to the ALERT
          // ACTIVE view, which is the confirmation. Failure drops
          // back to SAFE with an honest reason, not a queue promise
          // the server already covers (or honestly does not).
          setStatus('SAFE');
          showBanner(
            'error',
            result.retry?.queued
              ? 'SOS reached SafeLife but delivery failed — the server will keep retrying it. Send it by SMS now if you need another channel.'
              : 'SOS reached SafeLife but could not be delivered, and automatic retry is not configured yet — tap SOS again, or send it by SMS now.'
          );
        }
      } else {
        // Never reached the server — the only case the local queue
        // is for. flushPendingSOS auto-sends when connectivity
        // returns, with backoff; tell the user honestly, with an SMS
        // escape hatch that works with zero data connection.
        const queued: QueuedSOS = { payload, queuedAt: Date.now(), attempts: 0, nextRetryAt: Date.now() };
        await secureSetItem('pendingSOS', JSON.stringify(queued)).catch(() => {});
        setQueuedSOS(true);
        setStatus('SAFE');
        showBanner(
          'error',
          'SOS could not be delivered — the connection failed. It is queued and will auto-send when the network returns, or send it by SMS now.'
        );
      }
    } finally {
      sosInFlightRef.current = false;
      setIsLoading(false);
    }
  };

  // The button asks first: a live SOS goes to family, guardians
  // and SafeLife at once, and one tap used to fire it with no way
  // back. The dialog names the recipients so the tap is informed.
  // Voice and shake triggers get a 10 s cancel window instead
  // (M-14, armTrigger above) — hands-free means the user cannot
  // confirm up front, so the window is the confirmation.
  const handleSOSPress = async () => {
    // One haptic on the semantic event, in the same frame as the
    // visual press (animate-expo). The scale itself is driven by the
    // button's press-in / press-out handlers below.
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    const contacts = await readEmergencyContacts();
    const recipients =
      contacts.length > 0
        ? contacts.map((c) => c.name || c.phone).join(', ')
        : null;
    showAppDialog(
      'Send SOS alert?',
      recipients
        ? `This sends a live SOS to SafeLife, nearby guardians and your emergency contacts (${recipients}), with your live location.`
        : 'No emergency contacts saved — the alert still goes to SafeLife and nearby guardians. Add contacts in the Contacts tab so family gets it too.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Send SOS', style: 'destructive', onPress: () => void sendSOSAlert() },
      ]
    );
  };

  // D28 voice trigger: latest sendSOSAlert in a ref so the speech
  // listener subscribes once (not per location fix) yet always
  // fires with fresh coordinates. Status is shown honestly — in
  // Expo Go the native recognizer is absent ('unavailable').
  const sendSOSRef = useRef(sendSOSAlert);
  sendSOSRef.current = sendSOSAlert;
  const [voiceStatus, setVoiceStatus] = useState<VoiceListenerStatus>('stopped');

  // D28 wake-word listener: "help help" while this tab is mounted
  // arms the 10 s cancel window (M-14) instead of firing at once.
  // Stops while an alert is live (evidence recording owns the mic;
  // sendSOSAlert's in-flight guard is the second lock). No native
  // recognizer (Expo Go) → status 'unavailable', button unaffected.
  useEffect(() => {
    if (activeAlertId) {
      setVoiceStatus('stopped');
      return;
    }
    const stop = startVoiceListener({
      onFired: () => armTriggerRef.current('voice'),
      onStatus: setVoiceStatus,
    });
    return stop;
  }, [activeAlertId]);

  // D28 shake trigger (swapped into D25 per A7): three sharp shakes
  // while this tab is mounted arm the 10 s cancel window (M-14).
  // The listener re-subscribes on every location fix so its closure
  // always carries the latest coordinates; an SOS already live (or
  // in flight, inside sendSOSAlert) never double-fires. No
  // accelerometer on the device → the SOS button is unaffected.
  useEffect(() => {
    let subscription: { remove: () => void } | null = null;
    let cancelled = false;
    Accelerometer.isAvailableAsync()
      .then((available) => {
        if (!available || cancelled) return;
        Accelerometer.setUpdateInterval(100);
        subscription = Accelerometer.addListener(({ x, y, z }) => {
          if (activeAlertId) return;
          if (shakeDetectorRef.current.feed(x, y, z)) armTrigger('shake');
        });
      })
      .catch(() => {
        /* no accelerometer — button SOS unaffected */
      });
    return () => {
      cancelled = true;
      subscription?.remove();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeAlertId, lat, lng]);

  // Emergency call: a tel: link that cannot open used to fail
  // silently on web. Check first and say so honestly instead.
  const handleCallEmergency = async () => {
    try {
      if (await Linking.canOpenURL('tel:112')) {
        await Linking.openURL('tel:112');
      } else {
        showBanner('error', 'Calling is not available here — dial 112 directly.');
      }
    } catch {
      showBanner('error', 'Could not open the dialer — dial 112 directly.');
    }
  };

  const handleShareLocation = async () => {
    if (lat === 'Loading...') {
      showBanner('error', 'Waiting for a GPS fix before sharing your location.');
      return;
    }
    const message = `SafeLife — my live location: https://maps.google.com/?q=${lat},${lng}`;
    if (Platform.OS === 'web') {
      // Desktop browsers have no share sheet: react-native-web's
      // Share rejects there, which the old catch swallowed silently.
      // Use the browser share sheet where it exists, clipboard otherwise.
      if (typeof navigator.share === 'function') {
        try {
          await navigator.share({ text: message });
          return;
        } catch {
          /* dismissed — fall through to the clipboard copy */
        }
      }
      try {
        await navigator.clipboard.writeText(message);
        showBanner('success', 'Location link copied — paste it anywhere to share.');
        return;
      } catch {
        showBanner('error', 'Could not share or copy the location link.');
        return;
      }
    }
    try {
      await Share.share({ message });
    } catch {
      /* dismissed */
    }
  };

  const handleNavigateNearest = () => {
    if (lat === 'Loading...' || cachedSafePlaces.length === 0) {
      showBanner('error', 'Still scanning for nearby safe places — try again in a moment.');
      return;
    }
    const ranked = rankSafePlaces(cachedSafePlaces, parseFloat(lat), parseFloat(lng));
    const best = ranked[0];
    if (best) {
      Linking.openURL(`https://www.google.com/maps/dir/?api=1&destination=${best.lat},${best.lng}`);
    }
  };

  // Round 9 (defect 3): an unnamed OSM police node never becomes a
  // row — and therefore never a directions target. Predict rows are
  // Google-verified names, so they always pass isNamedPlace.
  const policeStations =
    lat !== 'Loading...'
      ? rankSafePlaces(
          cachedSafePlaces.filter((p) => p.category === 'police' && isNamedPlace(p)),
          parseFloat(lat),
          parseFloat(lng)
        ).slice(0, 5)
      : [];

  // D14: the route target is the nearest-best safe place — rankSafePlaces
  // weighs distance by category (police first), so this is the same
  // "best" the RESCUE button and the SOS message already use.
  // WHY: rankedPlaces was rebuilt from live lat/lng on every render, so
  // every GPS jitter re-sorted the chips under the user's finger. Rounding
  // to ~100 m (same granularity as the route key) re-sorts only on real
  // movement or a places refetch; the card's DOM nodes stop churning and
  // taps land on the chip the user actually pressed.
  const rankedPlaces = useMemo(
    () => (lat !== 'Loading...' ? rankSafePlaces(cachedSafePlaces, parseFloat(lat), parseFloat(lng)) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [cachedSafePlaces, parseFloat(lat).toFixed(3), parseFloat(lng).toFixed(3)],
  );
  // Round 11: the pick is pinned by the frozen card (see the consts
  // above for why the perceived-distance margin cannot hold it).
  // The pinned place stands while it is still listed, the user is
  // within 500 m of the pin fix, and the entry is fresh; otherwise
  // the top-ranked place wins and re-pins on the next /route fetch.
  const routePlace = useMemo(
    () => {
      if (rankedPlaces.length === 0) return null;
      const pinned = routeCardCache;
      if (
        pinned &&
        lat !== 'Loading...' &&
        lng !== 'Loading...' &&
        routeCardCacheIsFresh(pinned, lat, lng)
      ) {
        const match = rankedPlaces.find((p) => String(p.id) === pinned.placeId);
        if (match) return match;
      }
      return rankedPlaces[0];
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rankedPlaces, routeCardCache, parseFloat(lat).toFixed(3), parseFloat(lng).toFixed(3)],
  );

  // D15: the route badge blends the destination's safety with the
  // walk's exposure (0.6 / 0.4) — a short walk to a closed cafe is not
  // "safe" just because it is short. Round 11: the frozen badge wins
  // while a frozen card is on screen, so a fresh place score cannot
  // move it between loads.
  const routeSafety =
    frozenRouteSafety ??
    (route && routePlace && routePlace.safety && route.safety
      ? combineRouteSafety(routePlace.safety, route.safety)
      : null);

  // Round 11: load the frozen route card once — before the route
  // effect below can fire, the pin must already be in state.
  useEffect(() => {
    AsyncStorage.getItem(ROUTE_CARD_CACHE_KEY)
      .then((raw) => {
        const entry = parseRouteCardCache(raw);
        if (entry) setRouteCardCache(entry);
      })
      .catch(() => {});
  }, []);

  // D14: fetch the walking route to the nearest-best place. The key
  // rounds the position to 3 decimals (~100 m): the route refetches
  // when the user actually moves, not on every GPS tick. A failed fetch
  // is an honest error state with the Google Maps escape hatch — never
  // a drawn straight line pretending to be a route.
  useEffect(() => {
    if (!routePlace || lat === 'Loading...' || lng === 'Loading...') {
      setRouteState('idle');
      return;
    }
    // Round 11: frozen card first — same destination, same figures,
    // same badge, no fresh /route coin toss. The coordinates ride
    // along so the journey polyline still works from the frozen card.
    const cached = routeCardCache;
    if (cached && cached.placeId === String(routePlace.id) && routeCardCacheIsFresh(cached, lat, lng)) {
      setRoute({
        coordinates: cached.coordinates,
        distanceM: cached.distanceM,
        durationS: cached.durationS,
        safety:
          cached.exposureSafety ??
          scoreRouteLocal({ distanceM: cached.distanceM, durationS: cached.durationS }),
      });
      setFrozenRouteSafety(cached.combinedSafety);
      setRouteState('ready');
      return;
    }
    const key = `${routePlace.id}|${parseFloat(lat).toFixed(3)},${parseFloat(lng).toFixed(3)}`;
    if (key === routeKeyRef.current && (route || routeInFlightRef.current)) return;
    routeKeyRef.current = key;
    routeInFlightRef.current = true;
    let cancelled = false;
    setRouteState('loading');
    (async () => {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 15000);
        // Rounded origin, same as the key: the request is identical
        // for an identical key (and lands in the backend's own
        // 3-decimal grid cache), so a refetch cannot smuggle in a
        // different origin's geometry.
        const fromLat = parseFloat(lat).toFixed(3);
        const fromLng = parseFloat(lng).toFixed(3);
        const response = await fetch(
          `${BACKEND_URL}/route?fromLat=${fromLat}&fromLng=${fromLng}&toLat=${routePlace.lat}&toLng=${routePlace.lng}`,
          { headers: await getAuthHeaders(), signal: controller.signal }
        );
        clearTimeout(timer);
        const data = await response.json().catch(() => null);
        if (cancelled) return;
        if (
          response.ok &&
          data &&
          data.success === true &&
          Array.isArray(data.coordinates) &&
          data.coordinates.length >= 2 &&
          Number.isFinite(data.distanceM) &&
          Number.isFinite(data.durationS)
        ) {
          // Round 11: never display a walk faster than 80 m/min.
          // /route races two OSRM hosts and one of them answered
          // 214 s for 3770 m (60 km/h — car speed, not a walk), so
          // the raw duration is floored at the distance it covers.
          // The floor also feeds the exposure score, so the badge
          // cannot swing 90↔40 on the same trip.
          const durationS = Math.max(
            data.durationS,
            Math.ceil((data.distanceM / WALK_M_PER_MIN) * 60),
          );
          // D15: the backend scores the walk's exposure; an unusable or
          // missing score is computed locally from the same rule table
          // instead of hiding the badge.
          const exposure = isValidSafety(data.safety)
            ? data.safety
            : scoreRouteLocal({ distanceM: data.distanceM, durationS });
          const combined =
            routePlace.safety ? combineRouteSafety(routePlace.safety, exposure) : null;
          const entry: RouteCardCacheEntry = {
            placeId: String(routePlace.id),
            originLat: parseFloat(fromLat),
            originLng: parseFloat(fromLng),
            distanceM: data.distanceM,
            durationS,
            coordinates: data.coordinates,
            exposureSafety: exposure,
            combinedSafety: combined,
            ts: Date.now(),
          };
          setRoute({ coordinates: data.coordinates, distanceM: data.distanceM, durationS, safety: exposure });
          setFrozenRouteSafety(combined);
          setRouteCardCache(entry);
          AsyncStorage.setItem(ROUTE_CARD_CACHE_KEY, JSON.stringify(entry)).catch(() => {});
          setRouteState('ready');
        } else {
          setRoute(null);
          setFrozenRouteSafety(null);
          setRouteState('error');
        }
      } catch {
        if (!cancelled) {
          setRoute(null);
          setFrozenRouteSafety(null);
          setRouteState('error');
        }
      } finally {
        routeInFlightRef.current = false;
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routePlace?.id, routePlace?.lat, routePlace?.lng, lat, lng]);

  // M-13: a foreground re-check found this build below the min —
  // block the tab with the same no-bypass screen _layout shows at
  // launch. Rendered here (not in _layout, which checks once) so a
  // build that goes stale mid-session is still caught.
  if (forceUpdate) {
    return (
      <ForceUpdateScreen
        minSupportedVersion={forceUpdate.minSupportedVersion}
        latestVersion={forceUpdate.latestVersion}
      />
    );
  }

  if (status === 'ALERT ACTIVE') {
    return (
      <>
        {/* D26: both recorder halves mount only while an alert with
            an id is live — unmounting them ends the loops (the audio
            half emits its partial segment on unmount). No preview:
            the 1×1 camera view is invisible by design. */}
        {activeAlertId ? (
          <>
            <StealthCamera onChunk={(kind, uri) => void handleEvidenceChunk(kind, uri)} />
            <StealthAudioRecorder onChunk={(kind, uri) => void handleEvidenceChunk(kind, uri)} />
          </>
        ) : null}
        <AlertActiveView
          lat={lat}
          lng={lng}
          delivery={deliveryReceipts}
          ackCount={ackCount}
          escalation={escalation}
          batteryFinalStatus={batteryFinalStatus}
          guardians={alertGuardians}
          alertId={activeAlertId}
          onSendPreset={sendVictimPreset}
          cachedSafePlaces={cachedSafePlaces}
          onStop={() => {
            setStatus('SAFE');
            // D11: the final-burst line belongs to the ended alert.
            finalBurstSentRef.current = null;
            setBatteryFinalStatus(null);
            setAlertGuardians(null);
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
          }}
        />
      </>
    );
  }

  return (
    <View style={styles.root}>
      <ScrollView contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>
        {/* Header */}
        <View style={styles.header}>
          <View style={styles.headerTitleRow}>
            <Ionicons name="shield-checkmark" size={22} color={Theme.colors.primary} />
            <Text style={styles.brandTitle}>SafeLife</Text>
          </View>
          <StatusPill
            label={status === 'SAFE' ? 'No active alert' : 'Alert active'}
            color={status === 'SAFE' ? Theme.colors.success : Theme.colors.error}
            pulse={status !== 'SAFE'}
          />
        </View>

        <View style={styles.intro}>
          <Text style={styles.eyebrow}>PERSONAL SAFETY</Text>
          <Text style={styles.introTitle}>Emergency tools, in one place.</Text>
          <Text style={styles.introSub}>
            Check your location, reach your circle, or find nearby safe places.
          </Text>
        </View>

        {/* Guardian badge */}
        <View style={styles.badgeRow}>
          <StatusPill
            label={
              !guardian
                ? 'No guardian linked'
                : guardian.state !== 'verified'
                  ? 'Verification pending'
                  : guardian.available
                    ? 'Guardian available'
                    : 'Guardian unavailable'
            }
            color={
              guardian?.state === 'verified' && guardian.available
                ? Theme.colors.success
                : guardian?.state === 'pending'
                  ? Theme.colors.warning
                  : Theme.colors.onSurfaceVariant
            }
            pulse={guardian?.state === 'verified' && guardian.available}
          />
        </View>

        {/* SOS feedback banner — styled, in-app, honest. Replaces the
            old raw system dialogs for SOS results. */}
        {sosBanner && (
          <View style={[styles.sosBanner, sosBanner.kind === 'success' ? styles.sosBannerSuccess : styles.sosBannerError]}>
            <Text style={styles.sosBannerText}>{sosBanner.text}</Text>
            {sosBanner.kind === 'error' ? (
              <View style={styles.sosBannerActions}>
                <TouchableOpacity
                  // L-17: Retry used to call sendSOSAlert directly,
                  // bypassing the confirmation dialog the main SOS
                  // button shows — a retry is still a live SOS to
                  // family and guardians, so it asks first too.
                  onPress={() => {
                    setSosBanner(null);
                    void handleSOSPress();
                  }}
                >
                  <Text style={styles.sosBannerAction}>Retry</Text>
                </TouchableOpacity>
                <TouchableOpacity onPress={sendSOSviaSMS}>
                  <Text style={styles.sosBannerAction}>Send via SMS</Text>
                </TouchableOpacity>
                <TouchableOpacity onPress={() => setSosBanner(null)}>
                  <Text style={styles.sosBannerAction}>Dismiss</Text>
                </TouchableOpacity>
              </View>
            ) : (
              <View style={styles.sosBannerActions}>
                <TouchableOpacity onPress={() => setSosBanner(null)}>
                  <Text style={styles.sosBannerAction}>OK</Text>
                </TouchableOpacity>
              </View>
            )}
          </View>
        )}

        {/* D5 queued-SOS pill: persistent (unlike the banner, which
            dismisses) so an unsent SOS stays visible until it is
            delivered, expires, or the user retries it now. */}
        {queuedSOS && (
          <View style={[styles.sosBanner, styles.queuedBanner]}>
            <Text style={styles.sosBannerText}>
              SOS queued — it never reached SafeLife. It will auto-send when the network returns.
            </Text>
            <View style={styles.sosBannerActions}>
              <TouchableOpacity onPress={() => flushPendingSOS(true)}>
                <Text style={styles.sosBannerAction}>Retry now</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={sendSOSviaSMS}>
                <Text style={styles.sosBannerAction}>Send via SMS</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={() => void handleCancelQueuedSOS()}>
                <Text style={styles.sosBannerAction}>Cancel SOS</Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {/* M-14: voice/shake cancel window — a 10 s countdown with a
            Cancel button. Nothing is sent until it lapses; tapping
            Cancel (or the SOS button, which supersedes it) stops it. */}
        {pendingTrigger && (
          <View style={[styles.sosBanner, styles.queuedBanner]}>
            <Text style={styles.sosBannerText}>
              {pendingTrigger.source === 'voice' ? 'Voice trigger heard' : 'Shake trigger detected'}
              {` — sending SOS in ${pendingTrigger.secondsLeft}s. Tap Cancel if this was a false alarm.`}
            </Text>
            <View style={styles.sosBannerActions}>
              <TouchableOpacity onPress={cancelPendingTrigger}>
                <Text style={styles.sosBannerAction}>Cancel SOS</Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {/* SOS Core — one solid red button, the screen's signature
            element. No tilt, no pulse, no gradient: a critical control
            sits still, and the press is a 0.97 scale in 100ms. */}
        <View style={styles.sosWrap}>
          <View style={styles.sosRing} pointerEvents="none" />
          <Reanimated.View style={[styles.sosCircle, sosStyle]}>
            <TouchableOpacity
              onPress={handleSOSPress}
              onPressIn={() => {
                sosScale.value = withTiming(0.97, { duration: 100 });
              }}
              onPressOut={() => {
                sosScale.value = withTiming(1, { duration: 100 });
              }}
              activeOpacity={1}
              style={styles.sosTouch}
              accessibilityRole="button"
              accessibilityLabel="Send SOS alert"
            >
              <Text style={styles.sosButtonText}>SOS</Text>
            </TouchableOpacity>
          </Reanimated.View>
          <Text style={styles.sosButtonSub}>Tap to review an emergency alert before sending</Text>
          {/* P5: retry-ladder progress — shown while an SOS send is
              working through its attempts. */}
          {sosAttempt && (
            <Text style={styles.voiceStatusText}>
              {`Sending SOS… attempt ${sosAttempt.attempt} of ${sosAttempt.total}`}
            </Text>
          )}
          {/* D28 voice trigger status — honest states only: the
              native recognizer exists in the release build, not
              in Expo Go, and the line says so instead of faking
              a listening state. */}
          <Text style={styles.voiceStatusText}>
            {voiceStatus === 'listening'
              ? 'Voice trigger on — say "help help"'
              : voiceStatus === 'denied'
                ? 'Voice trigger off — microphone permission needed'
                : voiceStatus === 'unavailable'
                  ? 'Voice trigger needs the installed app build'
                  : 'Voice trigger paused'}
          </Text>
        </View>

        {/* Live location card */}
        <View>
          <Card style={styles.locationCard}>
            <View style={styles.cardHeader}>
              <Ionicons name="location" size={20} color={Theme.colors.primary} />
              <View style={styles.cardTitleBox}>
                <Text style={styles.cardTitle}>Live Location</Text>
                <Text style={styles.cardSubTitle}>Current Zone</Text>
              </View>
              <StatusPill label={isMoving ? 'Moving' : 'Steady'} color={isMoving ? Theme.colors.warning : Theme.colors.primaryContainer} />
            </View>
            <View style={styles.coordsRow}>
              <View style={styles.coordBox}>
                <Text style={styles.coordLabel}>Latitude</Text>
                <Text style={styles.coordValue}>{lat}°</Text>
              </View>
              <View style={styles.coordBox}>
                <Text style={styles.coordLabel}>Longitude</Text>
                <Text style={styles.coordValue}>{lng}°</Text>
              </View>
              <View style={styles.coordBox}>
                <Text style={styles.coordLabel}>Battery</Text>
                <Text
                  style={[
                    styles.coordValue,
                    {
                      color: !batteryKnown
                        ? Theme.colors.onSurfaceVariant
                        : batteryLevel < 20
                          ? Theme.colors.errorText
                          : Theme.colors.successText,
                    },
                  ]}
                >
                  {/* Unknown is "—", never a fabricated 0% in red. */}
                  {batteryKnown ? `${batteryLevel}%` : '—'}
                  {batteryKnown && batteryCharging && (
                    <Ionicons
                      name="flash"
                      size={12}
                      color={batteryLevel < 20 ? Theme.colors.errorText : Theme.colors.successText}
                    />
                  )}
                </Text>
              </View>
            </View>
            {locationError && (
              <View style={styles.locationErrorBox}>
                <View style={styles.locationErrorRow}>
                  <Ionicons name="alert-circle-outline" size={16} color={Theme.colors.error} />
                  <Text style={styles.locationErrorText}>{locationError}</Text>
                </View>
                <TouchableOpacity
                  style={styles.enableLocationBtn}
                  onPress={handleEnableLocation}
                  activeOpacity={0.8}
                >
                  <Ionicons name="location-outline" size={14} color={Theme.colors.primary} />
                  <Text style={styles.enableLocationText}>Enable location</Text>
                </TouchableOpacity>
              </View>
            )}
          </Card>
        </View>

        {/* Quick actions */}
        <View style={styles.actionsGrid}>
          {[
            { icon: 'call', label: 'Call', action: () => void handleCallEmergency() },
            { icon: 'share-social', label: 'Share', action: handleShareLocation },
            {
              icon: 'map',
              label: 'Map',
              // In-app map tab: the old Google Maps link needed a GPS
              // fix first and left the app; the tab has its own fix
              // and default centre, so no guard is needed here.
              action: () => dispatchSync(CommonActions.navigate('map')),
            },
            { icon: 'navigate', label: 'Rescue', action: handleNavigateNearest },
          ].map((item, idx) => (
            <TouchableOpacity
              key={idx}
              style={styles.actionItem}
              onPress={item.action}
              activeOpacity={0.7}
              accessibilityRole="button"
              accessibilityLabel={item.label}
            >
              <View style={styles.actionIconBox}>
                <Ionicons name={item.icon as any} size={22} color={Theme.colors.onSurface} />
              </View>
              <Text style={styles.actionLabel}>{item.label}</Text>
            </TouchableOpacity>
          ))}
        </View>

        {/* D16: Journey Guardian — share a trip, contacts follow live */}
        <View>
          <JourneyCard
            places={rankedPlaces}
            journey={journey}
            distanceRemainingM={journeyDistanceM}
            busy={journeyBusy}
            onStart={startJourney}
            onShare={shareJourney}
            onArrived={() => endActiveJourney('arrived')}
            onCancel={() => endActiveJourney('cancelled')}
            onCheckIn={answerJourneyCheckIn}
            checkInBusy={checkInBusy}
          />
        </View>

        {/* D19: Guardian Network — onboarding + availability */}
        <View>
          <GuardianCard guardian={guardian} onOpen={() => router.push('/guardian')} />
        </View>

        {/* D14: in-app walking route to the nearest-best safe place */}
        {lat !== 'Loading...' && rankedPlaces.length > 0 && (
          <View style={styles.routeSection}>
            <SectionHeader
              icon={<Ionicons name="map-outline" size={18} color={Theme.colors.primary} />}
              title="Route to safety"
            />
            {routeState === 'ready' && route && routePlace ? (
              <Suspense
                fallback={
                  <Card style={styles.scanningCard}>
                    <ActivityIndicator size="small" color={Theme.colors.primary} />
                    <Text style={styles.scanningText}>Loading route map…</Text>
                  </Card>
                }
              >
                <RouteMap
                  distanceM={route.distanceM}
                  durationS={route.durationS}
                  destinationName={routePlace.name}
                  isBest
                  safety={routeSafety ?? undefined}
                  directionsUrl={`https://www.google.com/maps/dir/?api=1&destination=${routePlace.lat},${routePlace.lng}`}
                  onOpenExternal={() =>
                    Linking.openURL(`https://www.google.com/maps/dir/?api=1&destination=${routePlace.lat},${routePlace.lng}`)
                  }
                />
              </Suspense>
            ) : routeState === 'error' ? (
              <Card style={styles.scanningCard}>
                <Text style={styles.scanningText}>Walking route unavailable right now.</Text>
                <TouchableOpacity
                  onPress={() =>
                    routePlace &&
                    Linking.openURL(`https://www.google.com/maps/dir/?api=1&destination=${routePlace.lat},${routePlace.lng}`)
                  }
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                >
                  <Text style={styles.retryText}>Open in Google Maps</Text>
                </TouchableOpacity>
              </Card>
            ) : (
              <Card style={styles.scanningCard}>
                <ActivityIndicator size="small" color={Theme.colors.primary} />
                <Text style={styles.scanningText}>Finding your walking route…</Text>
              </Card>
            )}
          </View>
        )}

        {/* Police radar */}
        <View>
          <SectionHeader
            icon={<Ionicons name="shield-outline" size={18} color={Theme.colors.primary} />}
            title="Police nearby · 20 km"
          />
          {policeStations.length > 0 ? (
            policeStations.map((station: any, idx: number) => {
              const bearing = calculateBearing(parseFloat(lat), parseFloat(lng), station.lat, station.lng);
              const direction = getCardinalDirection(bearing);
              // One labelled distance per surface: the fetch-time
              // straight-line distanceKm (predict or Overpass alike)
              // — never the per-render live haversine, which drifted
              // 419 → 429 m as GPS settled, and never mixed with the
              // route card's road distance. The "straight-line" label
              // rides in PoliceStationCard.
              const distKm =
                typeof station.distanceKm === 'number' && Number.isFinite(station.distanceKm)
                  ? station.distanceKm
                  : null;
              const displayDist =
                distKm !== null
                  ? distKm >= 1
                    ? `${distKm.toFixed(1)} km`
                    : `${Math.round(distKm * 1000)} m`
                  : '—';
              return (
                <PoliceStationCard
                  key={`${station.id}-${idx}`}
                  name={station.name}
                  phone={station.phone}
                  distanceLabel={displayDist}
                  direction={direction}
                  lat={station.lat}
                  lng={station.lng}
                  safety={station.safety}
                />
              );
            })
          ) : (
            <TouchableOpacity
              activeOpacity={0.85}
              onPress={() => dispatchSync(CommonActions.navigate('map'))}
            >
              <Card style={styles.bannerCard}>
                <Ionicons name="shield-outline" size={20} color={Theme.colors.primary} />
                <Text style={styles.bannerText}>Nearest: {nearestStation}</Text>
              </Card>
            </TouchableOpacity>
          )}
        </View>

        {/* Safe hubs */}
        {lat !== 'Loading...' && (
          <View style={styles.hubsSection}>
            <SectionHeader
              icon={<Ionicons name="shield-half" size={18} color={Theme.colors.primary} />}
              title="Nearby safe hubs"
            />
            {cachedSafePlaces.length > 0 ? (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={styles.hubsRow}
              >
                {rankSafePlaces(cachedSafePlaces, parseFloat(lat), parseFloat(lng))
                  .slice(0, 25)
                  .map((place, index) => (
                    <SafeHubCard key={`${place.id}-${index}`} place={place} />
                  ))}
              </ScrollView>
            ) : safePlacesState === 'error' || safePlacesState === 'empty' ? (
              <Card style={styles.scanningCard}>
                <Text style={styles.scanningText}>
                  {safePlacesState === 'error'
                    ? 'Safe areas could not be loaded. Check your internet connection.'
                    : 'No safe areas found within 10 km.'}
                </Text>
                <TouchableOpacity
                  onPress={() => fetchSafePlacesCache(lat, lng, true)}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                >
                  <Text style={styles.retryText}>Retry</Text>
                </TouchableOpacity>
              </Card>
            ) : (
              <Card style={styles.scanningCard}>
                <ActivityIndicator size="small" color={Theme.colors.primary} />
                <Text style={styles.scanningText}>Scanning 10 km radius for safe areas…</Text>
              </Card>
            )}
          </View>
        )}

      </ScrollView>

      {/* Loading overlay */}
      {isLoading && (
        <View style={styles.loader}>
          <ActivityIndicator size="large" color={Theme.colors.primary} />
          <Text style={styles.loaderText}>Activating SOS…</Text>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#08111F' },
  // Bottom breathing room only — the tab layout's sceneStyle already
  // ends this scroll view at the bar's top edge (104 px), so no
  // clearance padding is needed here.
  scrollContent: { paddingHorizontal: 20, paddingTop: 34, paddingBottom: 24 },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 20 },
  headerTitleRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  brandTitle: { ...Theme.type.title2, fontSize: 24, color: '#F7FAFF' },
  intro: { marginBottom: 14, gap: 5 },
  eyebrow: { ...Theme.type.caption2, fontWeight: '700', letterSpacing: 1.6, color: '#78DCE8' },
  introTitle: { ...Theme.type.title2, fontSize: 24, lineHeight: 30, color: '#F7FAFF' },
  introSub: { ...Theme.type.footnote, color: '#A6B5C8', lineHeight: 19, maxWidth: 340 },
  badgeRow: { alignItems: 'flex-start', marginBottom: 4 },
  sosWrap: { height: 264, alignItems: 'center', justifyContent: 'center', gap: 10, marginBottom: 16 },
  sosRing: {
    position: 'absolute',
    width: 224,
    height: 224,
    borderRadius: 112,
    borderWidth: 1,
    borderColor: 'rgba(255, 92, 105, 0.32)',
  },
  sosCircle: {
    width: 192,
    height: 192,
    borderRadius: 96,
    backgroundColor: '#D92F45',
    borderWidth: 6,
    borderColor: 'rgba(255,255,255,0.12)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  sosTouch: { flex: 1, width: '100%', alignItems: 'center', justifyContent: 'center', borderRadius: 96 },
  sosButtonText: { fontSize: 42, fontWeight: '800', color: '#FFFFFF', letterSpacing: 1.2 },
  sosButtonSub: { ...Theme.type.caption1, color: '#A6B5C8', textAlign: 'center', paddingHorizontal: 12 },
  voiceStatusText: { ...Theme.type.footnote, color: Theme.colors.onSurfaceVariant, marginTop: 2 },
  locationCard: { padding: 16, marginBottom: 18, backgroundColor: '#101C2D', borderColor: 'rgba(255,255,255,0.08)' },
  cardHeader: { flexDirection: 'row', alignItems: 'center', marginBottom: 14, gap: 12 },
  cardTitleBox: { flex: 1 },
  cardTitle: { ...Theme.type.headline, fontSize: 17, color: Theme.colors.onSurface },
  cardSubTitle: { ...Theme.type.body, fontSize: 12, color: Theme.colors.onSurfaceVariant, marginTop: 2 },
  coordsRow: { flexDirection: 'row', gap: 10 },
  coordBox: {
    flex: 1,
    backgroundColor: '#0B1524',
    padding: 10,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.07)',
  },
  coordLabel: { ...Theme.type.caption2, fontWeight: '600', color: Theme.colors.onSurfaceVariant, marginBottom: 5 },
  coordValue: { ...Theme.type.headline, fontSize: 13, color: Theme.colors.onSurface },
  locationErrorBox: {
    marginTop: 14,
    backgroundColor: Theme.colors.errorContainer,
    borderWidth: 1,
    borderColor: Theme.colors.error,
    borderRadius: 14,
    padding: 12,
    gap: 10,
  },
  locationErrorRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  locationErrorText: { flex: 1, ...Theme.type.body, fontSize: 12, lineHeight: 17, color: Theme.colors.onSurface },
  enableLocationBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
    paddingVertical: 9,
    borderRadius: 10,
    backgroundColor: Theme.colors.primaryContainer,
  },
  enableLocationText: { ...Theme.type.caption1, fontWeight: '600', color: Theme.colors.primaryText },
  actionsGrid: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 22, paddingHorizontal: 4 },
  actionItem: { alignItems: 'center', gap: 8 },
  actionIconBox: {
    width: 52,
    height: 52,
    borderRadius: 17,
    backgroundColor: '#152238',
    alignItems: 'center',
    justifyContent: 'center',
  },
  actionLabel: { ...Theme.type.caption2, fontWeight: '600', color: Theme.colors.onSurface },
  bannerCard: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 16, marginBottom: 8 },
  routeSection: { marginBottom: 10 },
  bannerText: { ...Theme.type.body, fontSize: 13, color: Theme.colors.onSurface, flex: 1 },
  hubsSection: { marginTop: 6 },
  hubsRow: { gap: 12, paddingBottom: 8, paddingRight: 20 },
  scanningCard: { paddingVertical: 30, alignItems: 'center', gap: 12 },
  scanningText: { ...Theme.type.caption1, color: Theme.colors.onSurfaceVariant, fontSize: 12 },
  retryText: { ...Theme.type.caption1, fontWeight: '600', color: Theme.colors.primaryText, fontSize: 13 },
  loader: {
    ...StyleSheet.absoluteFill,
    backgroundColor: 'rgba(0,0,0,0.85)',
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 100,
    gap: 16,
  },
  loaderText: { ...Theme.type.headline, color: '#FFFFFF', fontSize: 14 },
  sosBanner: { borderRadius: 16, padding: 14, marginBottom: 14 },
  queuedBanner: { backgroundColor: Theme.colors.warningContainer },
  sosBannerSuccess: { backgroundColor: Theme.colors.successContainer },
  sosBannerError: { backgroundColor: Theme.colors.errorContainer },
  sosBannerText: { ...Theme.type.body, fontSize: 13, lineHeight: 18, color: Theme.colors.onSurface },
  sosBannerActions: { flexDirection: 'row', gap: 18, marginTop: 10 },
  sosBannerAction: { ...Theme.type.caption1, fontSize: 12, color: Theme.colors.primaryText, fontWeight: 'bold' },
});

