//! Port of Backend/services/guardianMatch.js — GEO matching:
//! verified + available + fresh (10 min) + within radius, score =
//! max(0, 1 - coarseKm/radiusKm) with distance coarsened to 0.5 km
//! steps (M-05). Locations: memory fast path + Upstash GEO/cache
//! (redis.js primitives local here; dedupe with platform unit).

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde_json::{json, Value};

use super::guardian_store;
use super::journey_watch::haversine_km;
use super::jsutil::{is_valid_latitude, is_valid_longitude, js_round, num, parse_date_ms};
use crate::state::AppState;
use crate::time::iso_from_unix_ms;

pub const GUARDIAN_GEO_KEY: &str = "guardians:geo";
pub const LOCATION_KEY_PREFIX: &str = "guardians:loc:";
pub const DEFAULT_RADIUS_KM: f64 = 2.0;
pub const MIN_RADIUS_KM: f64 = 0.5;
pub const MAX_RADIUS_KM: f64 = 10.0;
pub const DEFAULT_LIMIT: f64 = 10.0;
pub const MAX_LIMIT: f64 = 50.0;
const MATCH_CANDIDATE_CAP: usize = 50;
pub const LOCATION_TTL_MS: i64 = 10 * 60 * 1000;
const LOCATION_CACHE_TTL_SEC: u64 = 600;

fn locations() -> &'static Mutex<HashMap<String, Value>> {
    static LOCATIONS: OnceLock<Mutex<HashMap<String, Value>>> = OnceLock::new();
    LOCATIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn score_guardian(distance_km: f64, radius_km: f64) -> f64 {
    let d = if distance_km.is_finite() { distance_km.max(0.0) } else { 0.0 };
    let r = if radius_km.is_finite() && radius_km > 0.0 {
        radius_km
    } else {
        DEFAULT_RADIUS_KM
    };
    // rating is neutral 1.0 for every guardian (no reputation data).
    js_round((1.0 - d / r).max(0.0) * 1000.0) / 1000.0
}

fn is_fresh(updated_at: &Value, now_ms: i64) -> bool {
    updated_at
        .as_str()
        .and_then(parse_date_ms)
        .map(|t| now_ms - t <= LOCATION_TTL_MS)
        .unwrap_or(false)
}

pub struct Candidate {
    pub guardian: Value,
    pub lat: Value,
    pub lng: Value,
    pub updated_at: Value,
    pub distance_km: Option<f64>,
}

/// rankCandidates: filters + coarsens + sorts score desc, distance
/// asc on ties. Public shape only — never coordinates.
pub fn rank_candidates(
    candidates: Vec<Candidate>,
    lat: f64,
    lng: f64,
    radius_km: f64,
    now_ms: i64,
) -> Result<Vec<Value>, String> {
    if !is_valid_latitude(&json!(lat)) {
        return Err("Invalid latitude".into());
    }
    if !is_valid_longitude(&json!(lng)) {
        return Err("Invalid longitude".into());
    }
    if !radius_km.is_finite() || radius_km <= 0.0 {
        return Err("Invalid radius".into());
    }
    let mut ranked: Vec<(f64, f64, Value)> = Vec::new();
    for c in candidates {
        let g = &c.guardian;
        if g.get("state").and_then(|v| v.as_str()) != Some("verified")
            || g.get("available").and_then(|v| v.as_bool()) != Some(true)
        {
            continue;
        }
        if !is_fresh(&c.updated_at, now_ms) {
            continue;
        }
        if !is_valid_latitude(&c.lat) || !is_valid_longitude(&c.lng) {
            continue;
        }
        let distance_km = match c.distance_km.filter(|d| d.is_finite()) {
            Some(d) => d,
            None => haversine_km(
                lat,
                lng,
                c.lat.as_f64().unwrap_or(f64::NAN),
                c.lng.as_f64().unwrap_or(f64::NAN),
            ),
        };
        if distance_km > radius_km {
            continue;
        }
        let coarse_km = js_round(distance_km * 2.0) / 2.0;
        let score = score_guardian(coarse_km, radius_km);
        ranked.push((
            score,
            coarse_km,
            json!({
                "id": g.get("id").cloned().unwrap_or(Value::Null),
                "name": g.get("name").cloned().unwrap_or(Value::Null),
                "role": g.get("role").cloned().unwrap_or(Value::Null),
                "available": true,
                "distanceKm": num(coarse_km),
                "score": num(score),
            }),
        ));
    }
    ranked.sort_by(|a, b| {
        b.0.partial_cmp(&a.0)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal))
    });
    Ok(ranked.into_iter().map(|(_, _, v)| v).collect())
}

// --- redis.js primitives (local) ---

fn redis_configured(state: &AppState) -> bool {
    state.config.upstash_redis_rest_url.as_ref().map(|u| !u.is_empty()).unwrap_or(false)
        && state.config.upstash_redis_rest_token.as_ref().map(|t| !t.is_empty()).unwrap_or(false)
}

/// POST {url}/{COMMAND}/{arg}/... Bearer token; {result} unwrapped.
async fn redis_transport(state: &AppState, command: &str, args: &[String]) -> Option<Value> {
    let url = state.config.upstash_redis_rest_url.as_ref()?.strip_suffix('/').unwrap_or(state.config.upstash_redis_rest_url.as_ref()?).to_string();
    let token = state.config.upstash_redis_rest_token.as_ref()?;
    let mut path = command.to_string();
    for arg in args {
        path.push('/');
        path.push_str(&crate::supabase::encode_uri_component(arg));
    }
    let resp = state
        .http
        .post(format!("{url}/{path}"))
        .timeout(Duration::from_secs(5))
        .header("Authorization", format!("Bearer {token}"))
        .send()
        .await
        .ok()?;
    let data: Value = resp.json().await.ok()?;
    if data.get("error").map(|e| !e.is_null()).unwrap_or(false) {
        return None;
    }
    data.get("result").cloned()
}

fn js_arg(v: &Value) -> String {
    match v {
        Value::Number(n) => super::jsutil::js_num_str(n.as_f64().unwrap_or(f64::NAN)),
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

async fn geo_add(state: &AppState, lng: f64, lat: f64, member: &str) {
    if !redis_configured(state) {
        return;
    }
    redis_transport(
        state,
        "geoadd",
        &[
            GUARDIAN_GEO_KEY.into(),
            super::jsutil::js_num_str(lng),
            super::jsutil::js_num_str(lat),
            member.into(),
        ],
    )
    .await;
}

async fn geo_rem(state: &AppState, member: &str) {
    if !redis_configured(state) {
        return;
    }
    redis_transport(state, "zrem", &[GUARDIAN_GEO_KEY.into(), member.into()]).await;
}

async fn geo_search(
    state: &AppState,
    lng: f64,
    lat: f64,
    radius_km: f64,
) -> Vec<(String, f64)> {
    if !redis_configured(state) {
        return Vec::new();
    }
    let args = vec![
        GUARDIAN_GEO_KEY.to_string(),
        "fromlonlat".into(),
        super::jsutil::js_num_str(lng),
        super::jsutil::js_num_str(lat),
        "byradius".into(),
        super::jsutil::js_num_str(radius_km),
        "km".into(),
        "withdist".into(),
    ];
    let Some(Value::Array(rows)) = redis_transport(state, "geosearch", &args).await else {
        return Vec::new();
    };
    rows.into_iter()
        .filter_map(|row| {
            let row = row.as_array()?;
            if row.len() < 2 {
                return None;
            }
            let member = js_arg(&row[0]);
            let dist = match &row[1] {
                Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
                Value::String(s) => super::jsutil::js_number(s),
                _ => f64::NAN,
            };
            Some((member, dist))
        })
        .collect()
}

async fn cache_get(state: &AppState, key: &str) -> Option<Value> {
    if !redis_configured(state) {
        return None;
    }
    let result = redis_transport(state, "get", &[key.into()]).await?;
    if result.is_null() {
        return None;
    }
    match &result {
        Value::String(s) => Some(serde_json::from_str(s).unwrap_or(result.clone())),
        other => Some(other.clone()),
    }
}

async fn cache_set(state: &AppState, key: &str, value: &Value, ttl_sec: u64) {
    if !redis_configured(state) {
        return;
    }
    redis_transport(
        state,
        "set",
        &[
            key.into(),
            serde_json::to_string(value).unwrap_or_default(),
            "ex".into(),
            ttl_sec.to_string(),
        ],
    )
    .await;
}

// --- record + find ---

/// recordGuardianLocation: memory + GEO + cache. Err on bad coords.
/// Returns the pin {lat,lng,updatedAt}.
pub async fn record_guardian_location(
    state: &AppState,
    guardian_id: &str,
    lat: f64,
    lng: f64,
    now_ms: i64,
) -> Result<Value, String> {
    if !is_valid_latitude(&json!(lat)) {
        return Err("Invalid latitude".into());
    }
    if !is_valid_longitude(&json!(lng)) {
        return Err("Invalid longitude".into());
    }
    let pin = json!({ "lat": lat, "lng": lng, "updatedAt": iso_from_unix_ms(now_ms) });
    locations().lock().unwrap().insert(guardian_id.to_string(), pin.clone());
    geo_add(state, lng, lat, guardian_id).await;
    cache_set(
        state,
        &format!("{LOCATION_KEY_PREFIX}{guardian_id}"),
        &pin,
        LOCATION_CACHE_TTL_SEC,
    )
    .await;
    Ok(pin)
}

async fn read_location(state: &AppState, guardian_id: &str, now_ms: i64) -> Option<Value> {
    if let Some(mem) = locations().lock().unwrap().get(guardian_id).cloned() {
        if is_fresh(mem.get("updatedAt").unwrap_or(&Value::Null), now_ms) {
            return Some(mem);
        }
    }
    if !redis_configured(state) {
        return None;
    }
    let cached = cache_get(state, &format!("{LOCATION_KEY_PREFIX}{guardian_id}")).await?;
    if !cached.is_object()
        || !is_valid_latitude(cached.get("lat").unwrap_or(&Value::Null))
        || !is_valid_longitude(cached.get("lng").unwrap_or(&Value::Null))
        || !is_fresh(cached.get("updatedAt").unwrap_or(&Value::Null), now_ms)
    {
        return None;
    }
    Some(json!({
        "lat": cached["lat"].as_f64().unwrap_or(f64::NAN),
        "lng": cached["lng"].as_f64().unwrap_or(f64::NAN),
        "updatedAt": cached["updatedAt"].clone(),
    }))
}

pub async fn find_nearby_guardians(
    state: &AppState,
    lat: f64,
    lng: f64,
    radius_km: f64,
    limit: f64,
    now_ms: i64,
) -> Result<Vec<Value>, String> {
    if !is_valid_latitude(&json!(lat)) {
        return Err("Invalid latitude".into());
    }
    if !is_valid_longitude(&json!(lng)) {
        return Err("Invalid longitude".into());
    }
    if !radius_km.is_finite() || radius_km <= 0.0 {
        return Err("Invalid radius".into());
    }
    let lim = {
        let floored = limit.floor();
        let base = if floored == 0.0 || floored.is_nan() {
            DEFAULT_LIMIT
        } else {
            floored
        };
        base.clamp(1.0, MAX_LIMIT) as usize
    };
    let mut candidates = Vec::new();
    if redis_configured(state) {
        for (member, distance_km) in geo_search(state, lng, lat, radius_km)
            .await
            .into_iter()
            .take(MATCH_CANDIDATE_CAP)
        {
            let Some(guardian) = guardian_store::get(state, &member).await else {
                geo_rem(state, &member).await;
                continue;
            };
            let Some(loc) = read_location(state, &member, now_ms).await else {
                geo_rem(state, &member).await;
                continue;
            };
            candidates.push(Candidate {
                guardian,
                lat: loc["lat"].clone(),
                lng: loc["lng"].clone(),
                updated_at: loc["updatedAt"].clone(),
                distance_km: Some(distance_km),
            });
        }
    } else {
        let snapshot: Vec<(String, Value)> = locations()
            .lock()
            .unwrap()
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        for (member, loc) in snapshot {
            let Some(guardian) = guardian_store::get(state, &member).await else {
                continue;
            };
            candidates.push(Candidate {
                guardian,
                lat: loc["lat"].clone(),
                lng: loc["lng"].clone(),
                updated_at: loc["updatedAt"].clone(),
                distance_km: None,
            });
        }
    }
    let mut ranked = rank_candidates(candidates, lat, lng, radius_km, now_ms)?;
    ranked.truncate(lim);
    Ok(ranked)
}

pub fn clear_locations() {
    locations().lock().unwrap().clear();
}
