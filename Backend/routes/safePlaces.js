// 🛡️ Safe-places proxy route — thin by design; the Overpass logic lives
// in services/safePlaces.js.
//
// Deliberately UNAUTHENTICATED: it serves public map data (police
// stations, hospitals) and the app calls it before login. The abuse
// surface is bounded by the dedicated rate limiter (see
// middleware/rateLimit.js) plus the 5-minute grid cache (memory, then
// shared Upstash) sitting between callers and the upstream mirrors.
const express = require("express");
const { safePlacesLimiter, predictLimiter } = require("../middleware/rateLimit");
const { lookupSafePlaces } = require("../services/safePlaces");
const { predictNearestSafePlace } = require("../services/placesPrediction");

const router = express.Router();

function parseCoordinates(query) {
  if (typeof query?.lat !== "string" || typeof query?.lng !== "string") return null;
  const latText = query.lat.trim();
  const lngText = query.lng.trim();
  const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
  if (!decimal.test(latText) || !decimal.test(lngText)) return null;
  const lat = Number(latText);
  const lng = Number(lngText);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    return null;
  }
  return { lat, lng };
}

function parseTimeZone(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return undefined;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return value;
  } catch {
    return undefined;
  }
}

const GOOGLE_AMENITIES = new Set(["police", "hospital", "fire_station", "pharmacy"]);

function toGoogleFallbackElements(places) {
  if (!Array.isArray(places)) return [];
  return places
    .filter((place) =>
      place && Number.isFinite(place.lat) && place.lat >= -90 && place.lat <= 90 &&
      Number.isFinite(place.lng) && place.lng >= -180 && place.lng <= 180
    )
    .map((place, index) => ({
      type: "node",
      id: typeof place.id === "string" && place.id ? `google:${place.id}` : `google:${index}`,
      lat: place.lat,
      lon: place.lng,
      ...(typeof place.distanceKm === "number" && Number.isFinite(place.distanceKm)
        ? { distanceKm: place.distanceKm }
        : {}),
      ...(typeof place.openNow === "boolean" ? { openNow: place.openNow } : {}),
      tags: {
        name: typeof place.name === "string" && place.name.trim() ? place.name.trim() : "Safe place",
        amenity: GOOGLE_AMENITIES.has(place.type)
          ? place.type
          : place.category === "police" ? "police" : place.category === "hospital" ? "hospital" : "pharmacy",
      },
    }));
}

router.get("/safe-places", safePlacesLimiter, async (req, res) => {
  const coordinates = parseCoordinates(req.query);
  if (!coordinates) {
    return res.status(400).json({ success: false, error: "Invalid coordinates" });
  }
  const { lat, lng } = coordinates;
  const openNow = req.query.openNow === "1" || req.query.openNow === "true";
  try {
    // openNow=1 drops only definitively-closed places (unknown hours
    // stay); the default response is unchanged, elements annotated.
    // M4: the caller may pass its IANA timezone (?tz=Asia/Kolkata)
    // so openNow is judged in the place's local time, not the
    // server's. Validated: an unknown zone is ignored (openNow stays
    // unknown) rather than failing the lookup — a lookup with unknown
    // hours beats a failed lookup.
    const timeZone = parseTimeZone(req.query.tz);
    const { data, cached, source } = await lookupSafePlaces(lat, lng, { openNow, timeZone });
    // Cache tier is header-only: the body keeps Overpass's shape
    // ({ elements: [...] }) so the app's existing parser works unchanged.
    res.set("X-SafePlaces-Cache", source);
    res.set("X-SafePlaces-Source", "overpass");
    // L-09: the body also carries the flag — a cached cell is labelled
    // "cached" on the map page instead of rendering as live data.
    return res.json({ ...data, cached, provider: "overpass" });
  } catch (err) {
    if (err && err.status === 502) {
      try {
        const prediction = await predictNearestSafePlace({ lat, lng });
        const elements = toGoogleFallbackElements(prediction.places)
          .filter((place) => !openNow || place.openNow !== false);
        if (elements.length > 0) {
          res.set("X-SafePlaces-Cache", prediction.cached ? "google-cache" : "google-live");
          res.set("X-SafePlaces-Source", "google-places");
          return res.json({ elements, cached: Boolean(prediction.cached), provider: "google-places" });
        }
      } catch {
        // Preserve the safe, explicit error response when both providers fail.
      }
    }
    const status = err && err.status === 502 ? 502 : 500;
    return res.status(status).json({ success: false, error: "Safe places lookup failed" });
  }
});

// Nearest-safe-place prediction from Google Places (New), ranked by
// distance. Deliberately unauthenticated like /safe-places (public map
// data, pre-login use) under the same rate limiter. The map page tries
// this endpoint first, then falls through to /safe-places, which tries
// cached Overpass and uses Places as a fallback if all mirrors fail.
// This route answers honestly (with a reason) when Places is down or
// unconfigured rather than presenting an empty list as no nearby help.
router.get("/safe-places/predict", predictLimiter, async (req, res) => {
  const coordinates = parseCoordinates(req.query);
  if (!coordinates) {
    return res.status(400).json({ success: false, error: "Invalid coordinates" });
  }
  const { lat, lng } = coordinates;
  try {
    const result = await predictNearestSafePlace({ lat, lng });
    // N-03: the daily Places budget is a hard stop, not a silent
    // empty — 429 tells the map page to fall back to the Overpass
    // chain instead of showing "no places nearby".
    if (result.reason === "places-budget-exhausted") {
      return res.status(429).json({ success: false, error: "Places daily budget exhausted" });
    }
    return res.json({
      places: result.places,
      nearest: result.nearest,
      source: "google-places",
      cached: result.cached,
      ...(result.reason ? { reason: result.reason } : {}),
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: "Safe place prediction failed" });
  }
});

module.exports = router;

