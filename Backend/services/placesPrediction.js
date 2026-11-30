// 🔮 Nearest-safe-place prediction — Google Places API (New).
//
// Overpass is the map's historic source and it is flaky (406 /
// timeouts, 2026-11-29): when it is down the map shows "Safe places
// unavailable" and the SOS flow has no nearest station to name. This
// service asks Google Places (New) Nearby Search instead — the same
// data class the owner's product spec names ("predicts the nearest
// safe place from Google Maps data") — and ranks the answer by
// distance, so the nearest place is a prediction from live data, not
// a guess. It is a complement, not a replacement: the Overpass chain
// stays as the fallback when Places is unconfigured or down, and the
// map page says which source served the pins.
//
// Config (server-side only, never in the app): GOOGLE_PLACES_API_KEY
// from the SafeLife GCP project (Places API (New) enabled, key
// restricted to that API). Without it every call honestly reports
// places-not-configured — never fake data, never a silent empty list
// dressed up as "no places nearby".
// One Nearby Search per safety type, in parallel: a failed type must
// not sink the others (police matter most, so a hospital outage must
// never hide a station). Each call gets the sms.js 6 s timeout so a
// stalled Google cannot hang the alert until Vercel kills it.
const PLACES_URL = "https://places.googleapis.com/v1/places:searchNearby";
const FETCH_TIMEOUT_MS = 6000;
// N-03: per-grid-cell cache, same shape as services/safePlaces.js —
// 5-min TTL, ~100 m grid (lat/lng to 3 decimals), 1,000-cell cap with
// recency re-insert, memory first then the shared Upstash tier. The
// cache stores raw places only (no distance/walk: those depend on the
// exact query point, not the cell, and are recomputed per request —
// the same raw-cache / annotate-per-request split as safePlaces.js).
const { cacheGet, cacheSet, checkRateLimit } = require("./redis");
const PREDICT_CACHE_TTL_MS = 5 * 60 * 1000;
const PREDICT_CACHE_TTL_SEC = 300;
const MAX_PREDICT_CELLS = 1000;
const predictCache = new Map();
const predictCellKey = (lat, lng) => `${lat.toFixed(3)},${lng.toFixed(3)}`;
const setPredictCell = (key, entry) => {
  if (predictCache.has(key)) predictCache.delete(key);
  predictCache.set(key, entry);
  while (predictCache.size > MAX_PREDICT_CELLS) {
    predictCache.delete(predictCache.keys().next().value);
  }
};
// N-03: daily Places budget. One predict request fires 4 Nearby Search
// calls (one per safety type); each is billed at the Enterprise tier
// ($35/1,000 calls) once past the 1,000 free calls/month — $0.14 per
// request, so the 100-request default caps worst-case spend at ~$14/day
// beyond the free tier (the free allowance alone covers ~250 requests
// a month). Cache hits never touch the budget: a repeat cell reuses
// the grid cache above instead of re-buying the same four searches.
// Counted per UTC day, Upstash-backed when configured (atomic INCR, so
// concurrent requests cannot overshoot); otherwise a per-instance
// in-memory counter — same degradation as the rest of the codebase,
// and the per-instance case is why the GCP quota cap stays an
// owner step (see the route). Read per call so tests can toggle it.
const PLACES_DAILY_BUDGET_DEFAULT = 100;
const placesDailyBudget = () => {
  const n = parseInt(process.env.PLACES_DAILY_BUDGET || "", 10);
  return Number.isFinite(n) && n > 0 ? n : PLACES_DAILY_BUDGET_DEFAULT;
};
const secondsToUtcMidnight = () => {
  const now = Date.now();
  const d = new Date(now);
  const midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  return Math.max(1, Math.ceil((midnight - now) / 1000));
};
const memoryBudget = new Map(); // UTC date -> predict requests spent
const consumePlacesBudget = async () => {
  const limit = placesDailyBudget();
  const date = new Date().toISOString().slice(0, 10);
  const verdict = await checkRateLimit(`places-budget:${date}`, limit, secondsToUtcMidnight());
  if (verdict) return { allowed: verdict.allowed, used: verdict.count, limit };
  const used = (memoryBudget.get(date) || 0) + 1;
  memoryBudget.set(date, used);
  for (const k of memoryBudget.keys()) if (k !== date) memoryBudget.delete(k);
  return { allowed: used <= limit, used, limit };
};
const FIELD_MASK =
  "places.id,places.displayName,places.location,places.types,places.rating,places.businessStatus,places.currentOpeningHours";

// Radius matches the Overpass query (services/safePlaces.js): police
// 20 km, the rest 10 km. Category is the map page's set
// (safe-map.html CATEGORY_COLORS): fire stations and pharmacies are
// real safe places but the page has no colour for them, so they ride
// as 'other' ("Safe place") with their true Places type kept on the
// `type` field for honest provenance.
const TYPE_QUERIES = [
  { type: "police", radius: 20000, category: "police" },
  { type: "hospital", radius: 10000, category: "hospital" },
  { type: "fire_station", radius: 10000, category: "other" },
  { type: "pharmacy", radius: 10000, category: "other" },
];

const haversineKm = (lat1, lng1, lat2, lng2) => {
  const rad = (d) => (d * Math.PI) / 180;
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(a));
};

const placesConfig = () => ({ apiKey: process.env.GOOGLE_PLACES_API_KEY || "" });

// Config-status for /health — booleans only, never secret values.
const placesStatus = () => ({ configured: Boolean(placesConfig().apiKey) });

const validCoords = (lat, lng) =>
  Number.isFinite(lat) &&
  Number.isFinite(lng) &&
  lat >= -90 &&
  lat <= 90 &&
  lng >= -180 &&
  lng <= 180;

// A place with no coordinates cannot be ranked or routed to — drop
// it, never invent a position. openNow is boolean or null (unknown:
// no hours in the response); it is never guessed. distanceKm /
// walkMinutes stay null here: they depend on the exact query point,
// so annotatePlaces() fills them per request (live or cached alike).
const mapPlace = (p, query) => {
  const plat = p.location && p.location.latitude;
  const plng = p.location && p.location.longitude;
  return {
    id: typeof p.id === "string" ? p.id : null,
    name:
      (p.displayName && p.displayName.text) ||
      (query.category === "police" ? "Police Station" : query.category === "hospital" ? "Hospital" : "Safe place"),
    lat: typeof plat === "number" ? plat : null,
    lng: typeof plng === "number" ? plng : null,
    category: query.category,
    type: query.type,
    rating: typeof p.rating === "number" ? p.rating : null,
    openNow:
      p.currentOpeningHours && typeof p.currentOpeningHours.openNow === "boolean"
        ? p.currentOpeningHours.openNow
        : null,
    businessStatus: typeof p.businessStatus === "string" ? p.businessStatus : null,
    distanceKm: null,
    // ~80 m/min walking, same as the map page's ETA.
    walkMinutes: null,
  };
};

// Rank by distance first; within 1 m, open-now wins, then higher
// rating (unrated sorts last). A hospital 500 m away beats a police
// station 5 km away — the nearest place is the prediction, not the
// first type searched.
const comparePlaces = (a, b) => {
  const da = a.distanceKm === null ? Infinity : a.distanceKm;
  const db = b.distanceKm === null ? Infinity : b.distanceKm;
  if (Math.abs(da - db) > 0.001) return da - db;
  const openA = a.openNow === true ? 0 : 1;
  const openB = b.openNow === true ? 0 : 1;
  if (openA !== openB) return openA - openB;
  return (b.rating === null ? -1 : b.rating) - (a.rating === null ? -1 : a.rating);
};

// Fill distance/walk from the exact query point, then rank and cap.
// Runs on live results and on cache hits alike, so a cached cell
// never serves distances measured from another point in the cell.
const annotatePlaces = (rawPlaces, lat, lng) => {
  const places = rawPlaces
    .map((p) => {
      const distanceKm =
        typeof p.lat === "number" && typeof p.lng === "number"
          ? Math.round(haversineKm(lat, lng, p.lat, p.lng) * 100) / 100
          : null;
      return {
        ...p,
        distanceKm,
        walkMinutes: distanceKm === null ? null : Math.max(1, Math.round((distanceKm * 1000) / 80)),
      };
    })
    .sort(comparePlaces)
    .slice(0, 20);
  return { places, nearest: places[0] || null };
};

const readPredictCache = async (key) => {
  const hit = predictCache.get(key);
  if (hit && Date.now() - hit.ts < PREDICT_CACHE_TTL_MS) {
    setPredictCell(key, hit); // refresh recency (same ts, newest slot)
    return hit.places;
  }
  const shared = await cacheGet(`safe-places-predict:${key}`);
  if (shared && Array.isArray(shared)) {
    setPredictCell(key, { ts: Date.now(), places: shared });
    return shared;
  }
  return null;
};

const writePredictCache = async (key, places) => {
  setPredictCell(key, { ts: Date.now(), places });
  await cacheSet(`safe-places-predict:${key}`, places, PREDICT_CACHE_TTL_SEC);
};

// One type's search. Never throws: a rejection or a transport error
// degrades to an empty list for that type, flagged so the caller can
// tell "Google answered, nothing nearby" from "Google is down".
const searchType = async (query, lat, lng, apiKey, fetchImpl) => {
  try {
    const res = await fetchImpl(PLACES_URL, {
      method: "POST",
      headers: {
        "X-Goog-Api-Key": apiKey,
        "X-Goog-FieldMask": FIELD_MASK,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        includedTypes: [query.type],
        maxResultCount: 10,
        locationRestriction: {
          circle: { center: { latitude: lat, longitude: lng }, radius: query.radius },
        },
      }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.log("❌ Places rejected", query.type, "HTTP", res.status);
      return { places: [], failed: true };
    }
    const data = await res.json();
    const places = (data.places || [])
      .map((p) => mapPlace(p, query))
      .filter((p) => p.lat !== null && p.lng !== null);
    return { places, failed: false };
  } catch (err) {
    console.log("❌ Places", query.type, "failed:", err.name || "transport-error");
    return { places: [], failed: true };
  }
};

// Predict the nearest safe places around a point. Never throws: every
// failure mode returns an honest reason, so the map page can fall back
// to the Overpass chain instead of showing nothing. Order matters:
// invalid coords cost nothing; a grid-cache hit costs nothing (no
// Places call, no budget); an unconfigured key costs nothing; only a
// live lookup spends one unit of the daily budget.
const predictNearestSafePlace = async ({ lat, lng, fetchImpl = fetch } = {}) => {
  if (!validCoords(lat, lng)) {
    return { places: [], nearest: null, source: "google-places", reason: "invalid-coordinates", cached: false };
  }
  const cellKey = predictCellKey(lat, lng);
  const cachedRaw = await readPredictCache(cellKey);
  if (cachedRaw) {
    const { places, nearest } = annotatePlaces(cachedRaw, lat, lng);
    return { places, nearest, source: "google-places", cached: true };
  }
  const apiKey = placesConfig().apiKey;
  if (!apiKey) {
    return { places: [], nearest: null, source: "google-places", reason: "places-not-configured", cached: false };
  }
  const budget = await consumePlacesBudget();
  if (!budget.allowed) {
    return { places: [], nearest: null, source: "google-places", reason: "places-budget-exhausted", cached: false };
  }
  const results = await Promise.all(
    TYPE_QUERIES.map((query) => searchType(query, lat, lng, apiKey, fetchImpl))
  );
  const failed = results.some((r) => r.failed);
  const seen = new Set();
  const rawPlaces = results
    .flatMap((r) => r.places)
    .filter((p) => {
      if (!p.id || seen.has(p.id)) return false;
      seen.add(p.id);
      return true;
    });
  // An empty answer is never cached: it means Places is down (or
  // nothing is nearby), and caching it would hide recovery for 5 min.
  if (rawPlaces.length > 0) await writePredictCache(cellKey, rawPlaces);
  const { places, nearest } = annotatePlaces(rawPlaces, lat, lng);
  return {
    places,
    nearest,
    source: "google-places",
    cached: false,
    ...(places.length === 0 && failed ? { reason: "places-unavailable" } : {}),
  };
};

module.exports = {
  placesStatus,
  predictNearestSafePlace,
  haversineKm,
  // Test seams only — reset the in-memory cache/budget between tests
  // (the Upstash tier is unconfigured in tests, so memory is the
  // only tier that can hold state across tests in one process).
  _resetPredictCache: () => predictCache.clear(),
  _resetPlacesBudget: () => memoryBudget.clear(),
};
