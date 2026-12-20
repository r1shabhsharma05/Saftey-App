//! services/route.js — OSRM walking-route proxy. Two public hosts
//! raced Promise.any-style; NoRoute decides only when EVERY host
//! agrees. 5-min grid cache (memory tier; Upstash delta: cache.rs),
//! failures never cached.
//!
//! Parity note: Node uses axios, which throws on non-2xx — OSRM
//! answers NoRoute with HTTP 400, so in Node that path surfaces as
//! UPSTREAM ("Route lookup failed"), and NO_ROUTE is reachable only
//! from a 2xx body carrying code:"NoRoute". Ported as-is.

use std::sync::OnceLock;
use std::time::Duration;

use serde_json::{json, Map, Value};

use super::cache::LruCache;
use super::js::{js_num_str, js_round, js_to_fixed};
use super::safety_score::score_route;
use crate::state::AppState;

const CACHE_TTL: Duration = Duration::from_secs(5 * 60);
const OSRM_TIMEOUT: Duration = Duration::from_secs(10);

// FOSSGIS foot instance answers under /route/v1/driving (its
// server-side profile name); project-osrm under /route/v1/foot.
pub const OSRM_HOSTS: [&str; 2] = [
    "https://router.project-osrm.org/route/v1/foot",
    "https://routing.openstreetmap.de/routed-foot/route/v1/driving",
];

fn cache() -> &'static LruCache<Value> {
    static CACHE: OnceLock<LruCache<Value>> = OnceLock::new();
    CACHE.get_or_init(|| LruCache::new(1000))
}

/// Test seam (Node _resetRouteCache).
pub fn reset_cache() {
    cache().clear();
}

pub fn route_cell_key(from_lat: f64, from_lng: f64, to_lat: f64, to_lng: f64) -> String {
    format!(
        "{},{}>{},{}",
        js_to_fixed(from_lat, 3),
        js_to_fixed(from_lng, 3),
        js_to_fixed(to_lat, 3),
        js_to_fixed(to_lng, 3)
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RouteError {
    NoRoute,
    Upstream,
}

impl RouteError {
    pub fn message(&self) -> &'static str {
        match self {
            RouteError::NoRoute => "No walking route found",
            RouteError::Upstream => "Route lookup failed",
        }
    }
}

pub async fn get_walking_route(
    state: &AppState,
    from_lat: f64,
    from_lng: f64,
    to_lat: f64,
    to_lng: f64,
) -> Result<Value, RouteError> {
    get_walking_route_with_hosts(state, from_lat, from_lng, to_lat, to_lng, &OSRM_HOSTS).await
}

/// Test seam: same flow against stub OSRM hosts.
pub async fn get_walking_route_with_hosts(
    state: &AppState,
    from_lat: f64,
    from_lng: f64,
    to_lat: f64,
    to_lng: f64,
    hosts: &[&str],
) -> Result<Value, RouteError> {
    let cell_key = route_cell_key(from_lat, from_lng, to_lat, to_lng);
    if let Some(cached) = cache().get_fresh(&cell_key, CACHE_TTL) {
        return Ok(cached);
    }
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Result<Value, RouteError>>(hosts.len().max(1));
    for base in hosts {
        let tx = tx.clone();
        let http = state.http.clone();
        let url = format!(
            "{base}/{},{};{},{}?overview=full&geometries=geojson",
            js_num_str(from_lng),
            js_num_str(from_lat),
            js_num_str(to_lng),
            js_num_str(to_lat),
        );
        tokio::spawn(async move {
            let _ = tx.send(fetch_host(&http, &url).await).await;
        });
    }
    drop(tx);
    let mut errors: Vec<RouteError> = Vec::new();
    while let Some(result) = rx.recv().await {
        match result {
            Ok(route) => {
                cache().set(cell_key, route.clone());
                return Ok(route);
            }
            Err(e) => errors.push(e),
        }
    }
    eprintln!(
        "❌ ROUTE ERROR: {}",
        errors.iter().map(|e| e.message()).collect::<Vec<_>>().join(" | ")
    );
    if !errors.is_empty() && errors.iter().all(|e| *e == RouteError::NoRoute) {
        Err(RouteError::NoRoute)
    } else {
        Err(RouteError::Upstream)
    }
}

async fn fetch_host(http: &reqwest::Client, url: &str) -> Result<Value, RouteError> {
    let resp = http
        .get(url)
        .timeout(OSRM_TIMEOUT)
        .header("User-Agent", "SafeLifeAI/1.0 (personal safety app)")
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(|_| RouteError::Upstream)?;
    // axios throws on non-2xx before Node ever sees the body.
    if !resp.status().is_success() {
        return Err(RouteError::Upstream);
    }
    let data: Value = resp.json().await.map_err(|_| RouteError::Upstream)?;
    parse_osrm(&data)
}

/// fetchHost body validation + shaping (pure; unit-tested).
pub fn parse_osrm(data: &Value) -> Result<Value, RouteError> {
    let routes = data.get("routes").and_then(Value::as_array);
    if data.get("code").and_then(Value::as_str) != Some("Ok")
        || routes.map(|r| r.is_empty()).unwrap_or(true)
    {
        return Err(if data.get("code").and_then(Value::as_str) == Some("NoRoute") {
            RouteError::NoRoute
        } else {
            RouteError::Upstream
        });
    }
    let r = &routes.unwrap()[0];
    let coords = r
        .get("geometry")
        .and_then(|g| g.get("coordinates"))
        .and_then(Value::as_array);
    let distance = r.get("distance").and_then(Value::as_f64).filter(|d| d.is_finite());
    let duration = r.get("duration").and_then(Value::as_f64).filter(|d| d.is_finite());
    let (coords, distance, duration) = match (coords, distance, duration) {
        (Some(c), Some(d), Some(t)) if c.len() >= 2 => (c.clone(), d, t),
        _ => return Err(RouteError::Upstream),
    };
    let distance_m = js_round(distance) as i64;
    let duration_s = js_round(duration) as i64;
    let mut m = Map::new();
    m.insert("distanceM".into(), json!(distance_m));
    m.insert("durationS".into(), json!(duration_s));
    m.insert("coordinates".into(), Value::Array(coords));
    m.insert("safety".into(), score_route(Some(duration_s as f64)));
    Ok(Value::Object(m))
}
