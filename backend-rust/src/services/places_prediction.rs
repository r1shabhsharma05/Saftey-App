//! services/placesPrediction.js — Google Places API (New) Nearby
//! Search, one call per safety type in parallel, ranked by distance
//! (within 1 m: open-now, then rating). Never throws: every failure
//! is an honest reason. Order: invalid coords -> grid-cache hit ->
//! unconfigured -> daily budget -> live. Cache hits and unconfigured
//! cost no budget. Memory cache tier only (Upstash delta: cache.rs;
//! budget counter likewise per-instance, as Node's no-Redis fallback).

use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde_json::{json, Map, Value};

use super::cache::LruCache;
use super::js::{grid_key, js_num, js_parse_int, js_round, round2};
use super::safe_places::haversine_km;
use crate::state::AppState;

pub const PLACES_URL: &str = "https://places.googleapis.com/v1/places:searchNearby";
const FETCH_TIMEOUT: Duration = Duration::from_secs(6);
const CACHE_TTL: Duration = Duration::from_secs(5 * 60);
const FIELD_MASK: &str = "places.id,places.displayName,places.location,places.types,places.rating,places.businessStatus,places.currentOpeningHours";

// Radius matches the Overpass query: police 20 km, the rest 10 km.
const TYPE_QUERIES: [(&str, u32, &str); 4] = [
    ("police", 20000, "police"),
    ("hospital", 10000, "hospital"),
    ("fire_station", 10000, "other"),
    ("pharmacy", 10000, "other"),
];

fn cache() -> &'static LruCache<Vec<Value>> {
    static CACHE: OnceLock<LruCache<Vec<Value>>> = OnceLock::new();
    CACHE.get_or_init(|| LruCache::new(1000))
}

/// UTC date -> predict requests spent (Node memoryBudget).
fn memory_budget() -> &'static Mutex<HashMap<String, u64>> {
    static BUDGET: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
    BUDGET.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Test seams (Node _resetPredictCache / _resetPlacesBudget).
pub fn reset_cache() {
    cache().clear();
}
pub fn reset_budget() {
    memory_budget().lock().unwrap().clear();
}

/// placesStatus(): booleans only, never secret values.
pub fn places_configured(state: &AppState) -> bool {
    state
        .config
        .google_places_api_key
        .as_deref()
        .map(|k| !k.is_empty())
        .unwrap_or(false)
}

/// PLACES_DAILY_BUDGET via Node parseInt semantics (config.rs helper
/// is stricter — "10abc" is 10 in Node); default 100.
pub fn daily_budget(raw: Option<&str>) -> u64 {
    let n = js_parse_int(raw.unwrap_or(""));
    if n.is_finite() && n > 0.0 {
        n as u64
    } else {
        100
    }
}

/// Consume one unit; returns (allowed, used, limit). Counting is
/// per UTC day; other days' counters are dropped, as in Node.
pub fn consume_budget(limit: u64, date: &str) -> (bool, u64, u64) {
    let mut map = memory_budget().lock().unwrap();
    let used = map.get(date).copied().unwrap_or(0) + 1;
    map.retain(|k, _| k == date);
    map.insert(date.to_string(), used);
    (used <= limit, used, limit)
}

fn utc_date_today() -> String {
    crate::time::now_iso()[..10].to_string()
}

fn valid_coords(lat: f64, lng: f64) -> bool {
    lat.is_finite() && lng.is_finite() && (-90.0..=90.0).contains(&lat) && (-180.0..=180.0).contains(&lng)
}

/// mapPlace: raw place, distance/walk null until annotate. A place
/// with no coordinates is dropped by the caller, never invented.
pub fn map_place(p: &Value, query_type: &str, category: &str) -> Value {
    let plat = p.get("location").and_then(|l| l.get("latitude"));
    let plng = p.get("location").and_then(|l| l.get("longitude"));
    let name = p
        .get("displayName")
        .and_then(|d| d.get("text"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            match category {
                "police" => "Police Station",
                "hospital" => "Hospital",
                _ => "Safe place",
            }
            .to_string()
        });
    let open_now = p
        .get("currentOpeningHours")
        .and_then(|h| h.get("openNow"))
        .and_then(Value::as_bool);
    let mut m = Map::new();
    m.insert(
        "id".into(),
        p.get("id").and_then(Value::as_str).map(|s| json!(s)).unwrap_or(Value::Null),
    );
    m.insert("name".into(), json!(name));
    m.insert("lat".into(), plat.and_then(Value::as_f64).map(js_num).unwrap_or(Value::Null));
    m.insert("lng".into(), plng.and_then(Value::as_f64).map(js_num).unwrap_or(Value::Null));
    m.insert("category".into(), json!(category));
    m.insert("type".into(), json!(query_type));
    m.insert(
        "rating".into(),
        p.get("rating").and_then(Value::as_f64).map(js_num).unwrap_or(Value::Null),
    );
    m.insert("openNow".into(), open_now.map(Value::from).unwrap_or(Value::Null));
    m.insert(
        "businessStatus".into(),
        p.get("businessStatus")
            .and_then(Value::as_str)
            .map(|s| json!(s))
            .unwrap_or(Value::Null),
    );
    m.insert("distanceKm".into(), Value::Null);
    m.insert("walkMinutes".into(), Value::Null);
    Value::Object(m)
}

/// comparePlaces: distance first; within 1 m open-now wins, then
/// higher rating (unrated last). Null distance sorts as Infinity.
fn compare_places(a: &Value, b: &Value) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let dist = |p: &Value| p.get("distanceKm").and_then(Value::as_f64).unwrap_or(f64::INFINITY);
    let (da, db) = (dist(a), dist(b));
    if (da - db).abs() > 0.001 {
        return da.partial_cmp(&db).unwrap_or(Ordering::Equal);
    }
    let open = |p: &Value| if p.get("openNow") == Some(&Value::Bool(true)) { 0 } else { 1 };
    if open(a) != open(b) {
        return open(a).cmp(&open(b));
    }
    let rating = |p: &Value| p.get("rating").and_then(Value::as_f64).unwrap_or(-1.0);
    rating(b).partial_cmp(&rating(a)).unwrap_or(Ordering::Equal)
}

/// Fill distance/walk from the exact query point, rank, cap 20.
/// Runs on live and cached raw places alike.
pub fn annotate_places(raw: &[Value], lat: f64, lng: f64) -> (Vec<Value>, Option<Value>) {
    let mut places: Vec<Value> = raw
        .iter()
        .map(|p| {
            let mut obj = p.as_object().cloned().unwrap_or_default();
            let distance_km = match (
                p.get("lat").and_then(Value::as_f64),
                p.get("lng").and_then(Value::as_f64),
            ) {
                (Some(plat), Some(plng)) => Some(round2(haversine_km(lat, lng, plat, plng))),
                _ => None,
            };
            obj.insert(
                "distanceKm".into(),
                distance_km.map(js_num).unwrap_or(Value::Null),
            );
            obj.insert(
                "walkMinutes".into(),
                distance_km
                    .map(|d| json!((js_round(d * 1000.0 / 80.0) as i64).max(1)))
                    .unwrap_or(Value::Null),
            );
            Value::Object(obj)
        })
        .collect();
    places.sort_by(compare_places); // stable, like JS Array.sort
    places.truncate(20);
    let nearest = places.first().cloned();
    (places, nearest)
}

pub struct Prediction {
    pub places: Vec<Value>,
    pub nearest: Option<Value>,
    pub cached: bool,
    pub reason: Option<&'static str>,
}

fn empty(reason: &'static str) -> Prediction {
    Prediction { places: Vec::new(), nearest: None, cached: false, reason: Some(reason) }
}

pub async fn predict_nearest_safe_place(state: &AppState, lat: f64, lng: f64) -> Prediction {
    predict_with_url(state, lat, lng, PLACES_URL).await
}

/// Test seam: same flow against a stub Places endpoint.
pub async fn predict_with_url(state: &AppState, lat: f64, lng: f64, url: &str) -> Prediction {
    if !valid_coords(lat, lng) {
        return empty("invalid-coordinates");
    }
    let cell_key = grid_key(lat, lng);
    if let Some(raw) = cache().get_fresh(&cell_key, CACHE_TTL) {
        let (places, nearest) = annotate_places(&raw, lat, lng);
        return Prediction { places, nearest, cached: true, reason: None };
    }
    let api_key = state.config.google_places_api_key.clone().unwrap_or_default();
    if api_key.is_empty() {
        return empty("places-not-configured");
    }
    let limit = daily_budget(state.config.places_daily_budget.as_deref());
    let (allowed, _, _) = consume_budget(limit, &utc_date_today());
    if !allowed {
        return empty("places-budget-exhausted");
    }
    // One search per type in parallel; a failed type never sinks the
    // others (results kept in TYPE_QUERIES order, like Promise.all).
    let mut handles = Vec::new();
    for (qtype, radius, category) in TYPE_QUERIES {
        let http = state.http.clone();
        let url = url.to_string();
        let api_key = api_key.clone();
        handles.push(tokio::spawn(async move {
            search_type(&http, &url, qtype, radius, category, lat, lng, &api_key).await
        }));
    }
    let mut results = Vec::new();
    for h in handles {
        results.push(h.await.unwrap_or((Vec::new(), true)));
    }
    let failed = results.iter().any(|(_, f)| *f);
    let mut seen: HashSet<String> = HashSet::new();
    let mut raw_places: Vec<Value> = Vec::new();
    for (places, _) in results {
        for p in places {
            match p.get("id").and_then(Value::as_str) {
                Some(id) if !id.is_empty() && seen.insert(id.to_string()) => raw_places.push(p),
                _ => {}
            }
        }
    }
    // An empty answer is never cached.
    if !raw_places.is_empty() {
        cache().set(cell_key, raw_places.clone());
    }
    let (places, nearest) = annotate_places(&raw_places, lat, lng);
    Prediction {
        reason: if places.is_empty() && failed {
            Some("places-unavailable")
        } else {
            None
        },
        places,
        nearest,
        cached: false,
    }
}

/// One type's search; never throws — (places, failed).
async fn search_type(
    http: &reqwest::Client,
    url: &str,
    qtype: &str,
    radius: u32,
    category: &str,
    lat: f64,
    lng: f64,
    api_key: &str,
) -> (Vec<Value>, bool) {
    let body = json!({
        "includedTypes": [qtype],
        "maxResultCount": 10,
        "locationRestriction": {
            "circle": { "center": { "latitude": lat, "longitude": lng }, "radius": radius }
        }
    });
    let resp = http
        .post(url)
        .timeout(FETCH_TIMEOUT)
        .header("X-Goog-Api-Key", api_key)
        .header("X-Goog-FieldMask", FIELD_MASK)
        .header("Content-Type", "application/json")
        .json(&body)
        .send()
        .await;
    let resp = match resp {
        Ok(r) => r,
        Err(_) => {
            eprintln!("❌ Places {qtype} failed: transport-error");
            return (Vec::new(), true);
        }
    };
    if !resp.status().is_success() {
        eprintln!("❌ Places rejected {qtype} HTTP {}", resp.status().as_u16());
        return (Vec::new(), true);
    }
    let data: Value = match resp.json().await {
        Ok(d) => d,
        Err(_) => {
            eprintln!("❌ Places {qtype} failed: transport-error");
            return (Vec::new(), true);
        }
    };
    let places = data
        .get("places")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .map(|p| map_place(p, qtype, category))
                .filter(|p| !p["lat"].is_null() && !p["lng"].is_null())
                .collect()
        })
        .unwrap_or_default();
    (places, false)
}
