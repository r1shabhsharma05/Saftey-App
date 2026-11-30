// Force-update gate (H18): on launch the app asks the backend
// GET /version for { minSupportedVersion, latestVersion } and
// blocks with a full-screen notice (no bypass) when the running
// build is below minSupportedVersion. The current version comes
// from app.json via expo-constants (no new dependency).
//
// Fail-closed once a minimum was ever seen (M-13): the last-known
// min version is cached in AsyncStorage on every successful check.
// A later check that cannot reach the server fails CLOSED when a
// cached min exists and this build is below it — an old build with
// a known-vulnerable SOS/auth flow must not keep running just
// because /version is unreachable (offline use, or a network
// position blocking that one endpoint while /alert still works).
// With no cached min (never checked successfully) the check still
// fails open: a brand-new install offline must not be bricked by
// a minimum it never learned. The cached min refreshes on every
// successful check, so a server-side lowering takes effect as soon
// as the phone is online again.
import Constants from 'expo-constants';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { AppState } from 'react-native';

export const PLAY_STORE_URL =
  // H18: SafeLife is NOT on the Play Store — it ships as an APK from
  // GitHub Releases. The old Play Store URL was a dead path: APK
  // users tapping Update landed on a listing that does not exist.
  // Point the force-update button at the real download instead.
  'https://github.com/r1shabhsharma05/Saftey-App/releases/latest';

const LAST_MIN_VERSION_KEY = 'lastKnownMinVersion';

export function getAppVersion(): string {
  return Constants.expoConfig?.version ?? '0.0.0';
}

/** Tiny semver compare, no dependency: -1 | 0 | 1. Missing parts
 * count as 0 ("1.2" == "1.2.0"); non-numeric suffixes are ignored
 * ("1.2.3-beta" compares as 1.2.3). Unparseable input sorts below
 * any real version so a bad server value can never block a good app. */
export function compareSemver(a: string, b: string): number {
  const parse = (v: string): number[] | null => {
    const m = /^(\d+(?:\.\d+)*)/.exec(v.trim());
    if (!m) return null;
    return m[1].split('.').map(Number);
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

export interface VersionCheckResult {
  /** True when this build is below minSupportedVersion — either
   * from a live server answer or from the cached min when the
   * live check failed (fail-closed, see header note). False covers
   * "up to date" AND "check failed with no cached min". */
  updateRequired: boolean;
  minSupportedVersion?: string;
  latestVersion?: string;
  /** True when the verdict came from the cached min, not the server. */
  fromCache?: boolean;
}

async function readCachedMinVersion(): Promise<string | null> {
  try {
    const stored = await AsyncStorage.getItem(LAST_MIN_VERSION_KEY);
    return stored && /^(\d+(?:\.\d+)*)/.test(stored.trim()) ? stored.trim() : null;
  } catch {
    return null;
  }
}

/** GET {backendUrl}/version (public, 10 s timeout). Never throws. */
export async function checkForceUpdate(backendUrl: string): Promise<VersionCheckResult> {
  const current = getAppVersion();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(`${backendUrl}/version`, { signal: controller.signal });
    if (!response.ok) return cachedVerdict(current);
    const data = (await response.json().catch(() => null)) as {
      minSupportedVersion?: unknown;
      latestVersion?: unknown;
    } | null;
    if (!data || typeof data.minSupportedVersion !== 'string') return cachedVerdict(current);
    // A good answer refreshes the cached min for later offline checks.
    AsyncStorage.setItem(LAST_MIN_VERSION_KEY, data.minSupportedVersion).catch(() => {});
    const updateRequired = compareSemver(current, data.minSupportedVersion) < 0;
    return {
      updateRequired,
      minSupportedVersion: data.minSupportedVersion,
      latestVersion:
        typeof data.latestVersion === 'string' ? data.latestVersion : undefined,
    };
  } catch {
    return cachedVerdict(current);
  } finally {
    clearTimeout(timeout);
  }
}

// The check failed: block only if a cached min exists and this
// build is below it; otherwise fail open (never learned a min).
async function cachedVerdict(current: string): Promise<VersionCheckResult> {
  const cached = await readCachedMinVersion();
  if (!cached) return { updateRequired: false };
  return {
    updateRequired: compareSemver(current, cached) < 0,
    minSupportedVersion: cached,
    fromCache: true,
  };
}

/** Re-check the gate whenever the app returns to the foreground
 * (M-13 — the launch-only check let a stale build run all day).
 * Runs once on start too, so a caller that mounts after launch
 * still gets a fresh verdict. Returns an unsubscribe function. */
export function startForceUpdateWatcher(
  backendUrl: string,
  onUpdateRequired: (result: VersionCheckResult) => void
): () => void {
  let cancelled = false;
  const run = async () => {
    try {
      const result = await checkForceUpdate(backendUrl);
      if (!cancelled && result.updateRequired) onUpdateRequired(result);
    } catch {
      /* checkForceUpdate never throws; the gate stays as it was */
    }
  };
  void run();
  const sub = AppState.addEventListener('change', (state) => {
    if (state === 'active') void run();
  });
  return () => {
    cancelled = true;
    sub.remove();
  };
}
