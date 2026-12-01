// 🛡️ Walking-route service — the OSRM proxy behind GET /route (D14).
//
// The app used to hand the user to Google Maps for directions; D14 draws
// the walking route in-app. OSRM is queried server-side (fast region,
// bounded timeout) so the phone gets one small JSON answer: distance,
// walking time, and the full GeoJSON LineString for the map polyline.
// Two public OSRM hosts race Promise.any, the same mirror pattern as
// services/safePlaces.js — whichever answers first wins; a host that
// says NoRoute only decides the verdict when EVERY host agrees there
// is no path (one graph lacking a path does not prove the other lacks it).
// No geometry decimation: a 10 km walk is ~15–35 KB of coordinates.
// Revisit only if a payload ever exceeds ~100 KB.
//
// P6 (speed audit 30 Nov): /route measured 2.11 s live for 2.8 km —
// two OSRM hosts racing still costs a full upstream round trip per
// call, and the map re-requests the same destination on every mount /
// GPS refine. So results are cached per origin/destination grid cell,
// the same shape as services/placesPrediction.js: 5-min TTL, ~100 m
// grid (lat/lng to 3 decimals), 1,000-cell cap with recency re-insert,
// memory first then the shared Upstash tier. A grid hit trades at most
// ~100 m of endpoint precision for a sub-second repeat — the polyline
// start can sit up to a block from the exact queried point, which the
// map tolerates because it draws the live user dot separately. Failures
// are never cached: a NoRoute/Upstream answer must not hide recovery.
const axios = require("axios");
const { scoreRoute } = require("./safetyScore");
const { cacheGet, cacheSet } = require("./redis");

const ROUTE_CACHE_TTL_MS = 5 * 60 * 1000;
const ROUTE_CACHE_TTL_SEC = 300;
const MAX_ROUTE_CELLS = 1000;
const routeCache = new Map();
const routeCellKey = (fromLat, fromLng, toLat, toLng) =>
  `${fromLat.toFixed(3)},${fromLng.toFixed(3)}>${toLat.toFixed(3)},${toLng.toFixed(3)}`;
const setRouteCell = (key, entry) => {
  if (routeCache.has(key)) routeCache.delete(key);
  routeCache.set(key, entry);
  while (routeCache.size > MAX_ROUTE_CELLS) {
    routeCache.delete(routeCache.keys().next().value);
  }
};

const readRouteCache = async (key) => {
  const hit = routeCache.get(key);
  if (hit && Date.now() - hit.ts < ROUTE_CACHE_TTL_MS) {
    setRouteCell(key, hit); // refresh recency (same ts, newest slot)
    return hit.route;
  }
  const shared = await cacheGet(`route:${key}`);
  if (shared && typeof shared === "object") {
    setRouteCell(key, { ts: Date.now(), route: shared });
    return shared;
  }
  return null;
};

const writeRouteCache = async (key, route) => {
  setRouteCell(key, { ts: Date.now(), route });
  await cacheSet(`route:${key}`, route, ROUTE_CACHE_TTL_SEC);
};

const OSRM_TIMEOUT_MS = 10000;

// FOSSGIS's foot instance answers under the /route/v1/driving profile
// path (its server-side profile name); project-osrm under /route/v1/foot.
const OSRM_HOSTS = [
  "https://router.project-osrm.org/route/v1/foot",
  "https://routing.openstreetmap.de/routed-foot/route/v1/driving",
];

const fetchHost = async (base, fromLng, fromLat, toLng, toLat) => {
  const resp = await axios.get(
    `${base}/${fromLng},${fromLat};${toLng},${toLat}?overview=full&geometries=geojson`,
    {
      timeout: OSRM_TIMEOUT_MS,
      headers: {
        "User-Agent": "SafeLifeAI/1.0 (personal safety app)",
        Accept: "application/json",
      },
    }
  );
  const data = resp.data;
  if (!data || data.code !== "Ok" || !Array.isArray(data.routes) || data.routes.length === 0) {
    const noRoute = data && data.code === "NoRoute";
    const err = new Error(noRoute ? "No walking route found" : "Route lookup failed");
    err.status = 502;
    err.code = noRoute ? "NO_ROUTE" : "UPSTREAM";
    throw err;
  }
  const r = data.routes[0];
  const coords = r.geometry && r.geometry.coordinates;
  if (
    !Array.isArray(coords) || coords.length < 2 ||
    !Number.isFinite(r.distance) || !Number.isFinite(r.duration)
  ) {
    const err = new Error("Route lookup failed");
    err.status = 502;
    err.code = "UPSTREAM";
    throw err;
  }
  const distanceM = Math.round(r.distance);
  const durationS = Math.round(r.duration);
  return {
    distanceM,
    durationS,
    coordinates: coords,
    // D15: walking-time exposure score for the route (the app blends
    // this with the destination place's score for the route badge).
    safety: scoreRoute({ distanceM, durationS }),
  };
};

const getWalkingRoute = async (fromLat, fromLng, toLat, toLng) => {
  const cellKey = routeCellKey(fromLat, fromLng, toLat, toLng);
  const cached = await readRouteCache(cellKey);
  if (cached) return cached;
  try {
    const route = await Promise.any(
      OSRM_HOSTS.map((base) => fetchHost(base, fromLng, fromLat, toLng, toLat))
    );
    // Only a successful lookup is cached — a failure must not hide
    // recovery for 5 minutes (same rule as placesPrediction.js).
    await writeRouteCache(cellKey, route);
    return route;
  } catch (err) {
    const errors = (err && err.errors) || [err];
    // Coordinates never reach the log: the message alone is the diagnosis.
    console.log(
      "❌ ROUTE ERROR:",
      errors.map((e) => e && e.message).join(" | ")
    );
    if (errors.length > 0 && errors.every((e) => e && e.code === "NO_ROUTE")) {
      const noRoute = new Error("No walking route found");
      noRoute.status = 502;
      noRoute.code = "NO_ROUTE";
      throw noRoute;
    }
    const failed = new Error("Route lookup failed");
    failed.status = 502;
    failed.code = "UPSTREAM";
    throw failed;
  }
};

module.exports = {
  getWalkingRoute,
  // Test seam only — reset the in-memory cache between tests (the
  // Upstash tier is unconfigured in tests, so memory is the only tier
  // that can hold state across tests in one process).
  _resetRouteCache: () => routeCache.clear(),
};
