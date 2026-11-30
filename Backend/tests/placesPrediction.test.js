// Nearest-safe-place prediction tests — Google Places API (New).
// No real Google call leaves this process: fetch is mocked per test
// (service-level) or stubbed globally with a dispatcher (route-level),
// then restored. The key in these tests is a fake test value.
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const http = require("node:http");

const { placesStatus, predictNearestSafePlace, _resetPredictCache, _resetPlacesBudget } = require("../services/placesPrediction");
const safePlacesRouter = require("../routes/safePlaces");

const withEnv = async (overrides, fn) => {
  const prev = {};
  for (const key of Object.keys(overrides)) {
    prev[key] = process.env[key];
    if (overrides[key] === undefined) delete process.env[key];
    else process.env[key] = overrides[key];
  }
  // N-03: the predict cache and the in-memory budget counter live in
  // module state, so each test starts cold — otherwise an earlier
  // test's cached cell would answer a later test's mocked fetch.
  _resetPredictCache();
  _resetPlacesBudget();
  try {
    await fn();
  } finally {
    for (const key of Object.keys(overrides)) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  }
};

const CONFIGURED = { GOOGLE_PLACES_API_KEY: "test-places-key" };
const UNCONFIGURED = { GOOGLE_PLACES_API_KEY: undefined };

const mockFetch = (handler) => {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts });
    return handler(url, opts);
  };
  fn.calls = calls;
  return fn;
};

// Places API (New) Nearby Search payload for one type.
const placesBody = (places) => ({ places });
const place = (id, name, lat, lng, extra = {}) => ({
  id,
  displayName: { text: name },
  location: { latitude: lat, longitude: lng },
  types: [extra.type || "police"],
  rating: extra.rating === undefined ? null : extra.rating,
  businessStatus: "OPERATIONAL",
  ...(extra.openNow === undefined
    ? {}
    : { currentOpeningHours: { openNow: extra.openNow } }),
});

// User at 28.61, 77.21. Hospital (~0.56 km) is nearer than the police
// station (~1.11 km) despite police being searched first.
const byType = {
  police: placesBody([place("police-a", "Station A", 28.62, 77.21, { type: "police", rating: 4.2, openNow: true })]),
  hospital: placesBody([place("hosp-a", "City Hospital", 28.615, 77.21, { type: "hospital", rating: 4.5, openNow: true })]),
  fire_station: placesBody([place("fire-a", "Fire Station 1", 28.63, 77.21, { type: "fire_station", rating: 4.0, openNow: true })]),
  pharmacy: placesBody([place("pharm-a", "Pharmacy", 28.61, 77.23, { type: "pharmacy", rating: 3.8, openNow: false })]),
};

const dispatchByType = (map) => async (url, opts) => {
  const body = JSON.parse(opts.body);
  const type = body.includedTypes[0];
  const payload = map[type];
  if (payload instanceof Error) throw payload;
  if (payload && payload.status) return { ok: false, status: payload.status, json: async () => ({}) };
  return { ok: true, status: 200, json: async () => payload || { places: [] } };
};

test("placesStatus: configured only when the key is set", async () => {
  await withEnv(UNCONFIGURED, () => {
    assert.deepEqual(placesStatus(), { configured: false });
  });
  await withEnv(CONFIGURED, () => {
    assert.deepEqual(placesStatus(), { configured: true });
  });
});

test("predict: unconfigured → places-not-configured, no HTTP call", async () => {
  await withEnv(UNCONFIGURED, async () => {
    const fetchImpl = mockFetch(async () => ({ ok: true, status: 200, json: async () => ({ places: [] }) }));
    const res = await predictNearestSafePlace({ lat: 28.61, lng: 77.21, fetchImpl });
    assert.deepEqual(res, { places: [], nearest: null, source: "google-places", reason: "places-not-configured", cached: false });
    assert.equal(fetchImpl.calls.length, 0);
  });
});

test("predict: invalid coordinates → invalid-coordinates, no HTTP call", async () => {
  await withEnv(CONFIGURED, async () => {
    const fetchImpl = mockFetch(async () => ({ ok: true, status: 200, json: async () => ({ places: [] }) }));
    for (const bad of [{ lat: 999, lng: 77.21 }, { lat: NaN, lng: 77.21 }, { lat: 28.61, lng: -200 }]) {
      const res = await predictNearestSafePlace({ ...bad, fetchImpl });
      assert.equal(res.reason, "invalid-coordinates");
    }
    assert.equal(fetchImpl.calls.length, 0);
  });
});

test("predict: ranks by distance across types, nearest first", async () => {
  await withEnv(CONFIGURED, async () => {
    const fetchImpl = mockFetch(dispatchByType(byType));
    const res = await predictNearestSafePlace({ lat: 28.61, lng: 77.21, fetchImpl });
    assert.equal(res.source, "google-places");
    assert.equal(res.reason, undefined);
    assert.deepEqual(
      res.places.map((p) => p.id),
      ["hosp-a", "police-a", "pharm-a", "fire-a"]
    );
    assert.equal(res.nearest.id, "hosp-a");
    assert.equal(res.nearest.category, "hospital");
    // ~0.56 km away, ~7 min walk at 80 m/min.
    assert.ok(Math.abs(res.nearest.distanceKm - 0.56) < 0.02);
    assert.equal(res.nearest.walkMinutes, 7);
    assert.equal(res.nearest.openNow, true);
    assert.equal(res.nearest.rating, 4.5);
    // Fire station / pharmacy have no map colour of their own: they
    // ride as 'other' with the true Places type kept for provenance.
    assert.equal(res.places.find((p) => p.id === "fire-a").category, "other");
    assert.equal(res.places.find((p) => p.id === "fire-a").type, "fire_station");
  });
});

test("predict: request shape — key header, field mask, per-type body", async () => {
  await withEnv(CONFIGURED, async () => {
    const fetchImpl = mockFetch(dispatchByType(byType));
    await predictNearestSafePlace({ lat: 28.61, lng: 77.21, fetchImpl });
    assert.equal(fetchImpl.calls.length, 4, "one Nearby Search per safety type");
    for (const call of fetchImpl.calls) {
      assert.equal(call.url, "https://places.googleapis.com/v1/places:searchNearby");
      assert.equal(call.opts.method, "POST");
      assert.equal(call.opts.headers["X-Goog-Api-Key"], "test-places-key");
      assert.ok(call.opts.headers["X-Goog-FieldMask"].includes("places.location"));
      assert.ok(call.opts.headers["X-Goog-FieldMask"].includes("places.currentOpeningHours"));
      const body = JSON.parse(call.opts.body);
      assert.equal(body.includedTypes.length, 1);
      assert.deepEqual(body.locationRestriction.circle.center, { latitude: 28.61, longitude: 77.21 });
    }
    const byCallType = Object.fromEntries(
      fetchImpl.calls.map((c) => [JSON.parse(c.opts.body).includedTypes[0], JSON.parse(c.opts.body)])
    );
    assert.equal(byCallType.police.locationRestriction.circle.radius, 20000);
    assert.equal(byCallType.hospital.locationRestriction.circle.radius, 10000);
  });
});

test("predict: tiebreaks — open-now beats rating, rating beats unrated", async () => {
  await withEnv(CONFIGURED, async () => {
    // All four at the user's exact spot (distance 0): distance cannot
    // decide, so openNow then rating must.
    const tied = placesBody([
      place("h-closed-rated", "Closed Rated", 28.61, 77.21, { type: "hospital", rating: 4.9, openNow: false }),
      place("h-open-low", "Open Low", 28.61, 77.21, { type: "hospital", rating: 3.0, openNow: true }),
      place("h-open-high", "Open High", 28.61, 77.21, { type: "hospital", rating: 4.5, openNow: true }),
      place("h-open-unrated", "Open Unrated", 28.61, 77.21, { type: "hospital", openNow: true }),
    ]);
    const fetchImpl = mockFetch(dispatchByType({ hospital: tied }));
    const res = await predictNearestSafePlace({ lat: 28.61, lng: 77.21, fetchImpl });
    assert.deepEqual(
      res.places.map((p) => p.id),
      ["h-open-high", "h-open-low", "h-open-unrated", "h-closed-rated"]
    );
    assert.equal(res.nearest.id, "h-open-high");
  });
});

test("predict: one type failing degrades to the others, no reason", async () => {
  await withEnv(CONFIGURED, async () => {
    const fetchImpl = mockFetch(dispatchByType({ ...byType, police: { status: 500 } }));
    const res = await predictNearestSafePlace({ lat: 28.61, lng: 77.21, fetchImpl });
    assert.equal(res.reason, undefined);
    assert.deepEqual(
      res.places.map((p) => p.id),
      ["hosp-a", "pharm-a", "fire-a"]
    );
    assert.equal(res.nearest.id, "hosp-a");
  });
});

test("predict: all types failing → places-unavailable, nearest null", async () => {
  await withEnv(CONFIGURED, async () => {
    const failing = mockFetch(async () => ({ ok: false, status: 500, json: async () => ({}) }));
    const res = await predictNearestSafePlace({ lat: 28.61, lng: 77.21, fetchImpl: failing });
    assert.deepEqual(res, { places: [], nearest: null, source: "google-places", reason: "places-unavailable", cached: false });
    const throwing = mockFetch(async () => {
      throw new Error("network down");
    });
    const res2 = await predictNearestSafePlace({ lat: 28.61, lng: 77.21, fetchImpl: throwing });
    assert.equal(res2.reason, "places-unavailable");
    assert.equal(res2.nearest, null);
  });
});

test("predict: places without coordinates are dropped, never placed", async () => {
  await withEnv(CONFIGURED, async () => {
    const fetchImpl = mockFetch(
      dispatchByType({
        police: placesBody([
          { id: "no-coords", displayName: { text: "Ghost Station" }, types: ["police"] },
          place("police-b", "Real Station", 28.62, 77.21, { type: "police", rating: 4.0, openNow: true }),
        ]),
      })
    );
    const res = await predictNearestSafePlace({ lat: 28.61, lng: 77.21, fetchImpl });
    assert.deepEqual(
      res.places.map((p) => p.id),
      ["police-b"]
    );
  });
});

test("route: /safe-places/predict returns ranked places, 400 on bad coords", async () => {
  await withEnv(CONFIGURED, async () => {
    const origFetch = global.fetch;
    global.fetch = async (url, opts) => {
      if (typeof url === "string" && url.includes("places.googleapis.com")) {
        return dispatchByType(byType)(url, opts);
      }
      return origFetch(url, opts);
    };
    const app = express();
    app.use(safePlacesRouter);
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const ok = await fetch(`${base}/safe-places/predict?lat=28.61&lng=77.21`);
      assert.equal(ok.status, 200);
      const body = await ok.json();
      assert.equal(body.source, "google-places");
      assert.equal(body.cached, false);
      assert.equal(body.reason, undefined);
      assert.equal(body.nearest.id, "hosp-a");
      assert.equal(body.places.length, 4);
      const bad = await fetch(`${base}/safe-places/predict?lat=999&lng=77.21`);
      assert.equal(bad.status, 400);
    } finally {
      global.fetch = origFetch;
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test("route: unconfigured key → 200 with honest reason, empty places", async () => {
  await withEnv(UNCONFIGURED, async () => {
    const app = express();
    app.use(safePlacesRouter);
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const res = await fetch(`${base}/safe-places/predict?lat=28.61&lng=77.21`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), {
        places: [],
        nearest: null,
        source: "google-places",
        reason: "places-not-configured",
        cached: false,
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

// N-03 guards: per-grid-cell cache + daily budget. Upstash is forced
// off here so the in-memory counter is the one under test.
const NO_UPSTASH = {
  UPSTASH_REDIS_REST_URL: undefined,
  UPSTASH_REDIS_REST_TOKEN: undefined,
};

test("predict cache: repeat cell serves from cache, no Places call", async () => {
  await withEnv({ ...CONFIGURED, ...NO_UPSTASH }, async () => {
    const fetchImpl = mockFetch(dispatchByType(byType));
    const first = await predictNearestSafePlace({ lat: 28.61, lng: 77.21, fetchImpl });
    assert.equal(first.cached, false);
    assert.equal(fetchImpl.calls.length, 4);
    const second = await predictNearestSafePlace({ lat: 28.61, lng: 77.21, fetchImpl });
    assert.equal(second.cached, true);
    assert.equal(fetchImpl.calls.length, 4, "second call in the same cell buys nothing");
    assert.deepEqual(
      second.places.map((p) => p.id),
      first.places.map((p) => p.id)
    );
    // Same cell, different exact point: distances are recomputed from
    // the new point, not served stale from the first query.
    const moved = await predictNearestSafePlace({ lat: 28.6104, lng: 77.2104, fetchImpl });
    assert.equal(moved.cached, true);
    assert.equal(fetchImpl.calls.length, 4);
    assert.equal(moved.nearest.id, "hosp-a");
    assert.ok(moved.nearest.distanceKm < first.nearest.distanceKm);
    // A different cell fetches again.
    const other = await predictNearestSafePlace({ lat: 28.62, lng: 77.21, fetchImpl });
    assert.equal(other.cached, false);
    assert.equal(fetchImpl.calls.length, 8);
  });
});

test("predict budget: requests past the daily cap get places-budget-exhausted, no Places call", async () => {
  await withEnv({ ...CONFIGURED, ...NO_UPSTASH, PLACES_DAILY_BUDGET: "2" }, async () => {
    const fetchImpl = mockFetch(dispatchByType(byType));
    const first = await predictNearestSafePlace({ lat: 28.61, lng: 77.21, fetchImpl });
    assert.equal(first.reason, undefined);
    const second = await predictNearestSafePlace({ lat: 28.62, lng: 77.21, fetchImpl });
    assert.equal(second.reason, undefined);
    assert.equal(fetchImpl.calls.length, 8, "two live requests = 8 billed calls");
    const third = await predictNearestSafePlace({ lat: 28.63, lng: 77.21, fetchImpl });
    assert.equal(third.reason, "places-budget-exhausted");
    assert.deepEqual(third.places, []);
    assert.equal(third.nearest, null);
    assert.equal(third.cached, false);
    assert.equal(fetchImpl.calls.length, 8, "the capped request buys nothing");
    // A cache hit is still free after the budget is spent.
    const cached = await predictNearestSafePlace({ lat: 28.61, lng: 77.21, fetchImpl });
    assert.equal(cached.cached, true);
    assert.equal(cached.reason, undefined);
    assert.equal(fetchImpl.calls.length, 8);
  });
});

test("route: exhausted daily budget → 429 with an honest error", async () => {
  await withEnv({ ...CONFIGURED, ...NO_UPSTASH, PLACES_DAILY_BUDGET: "1" }, async () => {
    const origFetch = global.fetch;
    global.fetch = async (url, opts) => {
      if (typeof url === "string" && url.includes("places.googleapis.com")) {
        return dispatchByType(byType)(url, opts);
      }
      return origFetch(url, opts);
    };
    const app = express();
    app.use(safePlacesRouter);
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const ok = await fetch(`${base}/safe-places/predict?lat=28.61&lng=77.21`);
      assert.equal(ok.status, 200);
      assert.equal((await ok.json()).cached, false);
      const capped = await fetch(`${base}/safe-places/predict?lat=28.62&lng=77.21`);
      assert.equal(capped.status, 429);
      assert.deepEqual(await capped.json(), {
        success: false,
        error: "Places daily budget exhausted",
      });
    } finally {
      global.fetch = origFetch;
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
