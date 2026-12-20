//! Alerts-side guardian helpers. guardian_get / find_nearby_guardians
//! delegate to the guardians unit (guardian_store / guardian_match)
//! so registration + location memory are shared, Node parity.
//! haversine/score/rank kept for alerts callers/tests.

use serde_json::{json, Value};

use super::validate::{is_valid_latitude, is_valid_longitude, parse_iso_ms};
use crate::state::AppState;

pub const DEFAULT_RADIUS_KM: f64 = 2.0;
pub const DEFAULT_LIMIT: usize = 10;
pub const MAX_LIMIT: usize = 50;
pub const LOCATION_TTL_MS: i64 = 10 * 60 * 1000;

pub fn haversine_km(lat1: f64, lng1: f64, lat2: f64, lng2: f64) -> f64 {
    let r = 6371.0;
    let d_lat = (lat2 - lat1) * std::f64::consts::PI / 180.0;
    let d_lng = (lng2 - lng1) * std::f64::consts::PI / 180.0;
    let a = (d_lat / 2.0).sin().powi(2)
        + (lat1 * std::f64::consts::PI / 180.0).cos()
            * (lat2 * std::f64::consts::PI / 180.0).cos()
            * (d_lng / 2.0).sin().powi(2);
    2.0 * r * a.sqrt().asin()
}

pub fn score_guardian(distance_km: f64, radius_km: f64) -> f64 {
    let d = if distance_km.is_finite() { distance_km.max(0.0) } else { 0.0 };
    let r = if radius_km.is_finite() && radius_km > 0.0 {
        radius_km
    } else {
        DEFAULT_RADIUS_KM
    };
    ((1.0 - d / r).max(0.0) * 1000.0).round() / 1000.0
}

fn is_fresh(updated_at: Option<&str>, now_ms: i64) -> bool {
    updated_at
        .and_then(parse_iso_ms)
        .map(|t| now_ms - t <= LOCATION_TTL_MS)
        .unwrap_or(false)
}

/// rankCandidates: verified+available+fresh+within radius, distance
/// coarsened to 0.5km BEFORE scoring/returning (M-05), score desc /
/// distance asc. Candidates: [{guardian, lat, lng, updatedAt, distanceKm?}]
pub fn rank_candidates(candidates: &[Value], lat: f64, lng: f64, radius_km: f64, now_ms: i64) -> Vec<Value> {
    let mut ranked: Vec<Value> = Vec::new();
    for c in candidates {
        let Some(g) = c.get("guardian") else { continue };
        if g.get("state").and_then(Value::as_str) != Some("verified") {
            continue;
        }
        if g.get("available").and_then(Value::as_bool) != Some(true) {
            continue;
        }
        if !is_fresh(c.get("updatedAt").and_then(Value::as_str), now_ms) {
            continue;
        }
        if !is_valid_latitude(c.get("lat")) || !is_valid_longitude(c.get("lng")) {
            continue;
        }
        let distance = match c.get("distanceKm").and_then(Value::as_f64) {
            Some(d) if d.is_finite() => d,
            _ => haversine_km(
                lat,
                lng,
                c["lat"].as_f64().unwrap_or(0.0),
                c["lng"].as_f64().unwrap_or(0.0),
            ),
        };
        if distance > radius_km {
            continue;
        }
        let coarse = (distance * 2.0).round() / 2.0;
        ranked.push(json!({
            "id": g.get("id").cloned().unwrap_or(Value::Null),
            "name": g.get("name").cloned().unwrap_or(Value::Null),
            "role": g.get("role").cloned().unwrap_or(Value::Null),
            "available": true,
            "distanceKm": coarse,
            "score": score_guardian(coarse, radius_km),
        }));
    }
    ranked.sort_by(|a, b| {
        let sa = a["score"].as_f64().unwrap_or(0.0);
        let sb = b["score"].as_f64().unwrap_or(0.0);
        sb.partial_cmp(&sa)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| {
                a["distanceKm"]
                    .as_f64()
                    .unwrap_or(0.0)
                    .partial_cmp(&b["distanceKm"].as_f64().unwrap_or(0.0))
                    .unwrap_or(std::cmp::Ordering::Equal)
            })
    });
    ranked
}

pub async fn guardian_get(state: &AppState, id: &str) -> Option<Value> {
    // Guardians unit store: memory first, Postgres second.
    super::guardian_store::get(state, id).await
}

/// findNearbyGuardians: delegates to the guardians unit's
/// guardian_match (memory scan when Redis unconfigured, GEOSEARCH
/// when configured) — one location memory, Node parity. Limit
/// semantics: alerts callers pass DEFAULT_LIMIT; guardian_match
/// floors/clamps (0/NaN -> default), same as Node's clamp.
pub async fn find_nearby_guardians(
    state: &AppState,
    lat: f64,
    lng: f64,
    radius_km: f64,
    limit: usize,
    now_ms: i64,
) -> Result<Vec<Value>, String> {
    super::guardian_match::find_nearby_guardians(
        state, lat, lng, radius_km, limit as f64, now_ms,
    )
    .await
}
