//! Port of Backend/services/journeyWatch.js — deviation / stop /
//! overstay detection + check-in prompt state. Pure, no I/O.
//! haversineKm is safePlaces.js's (local copy; dedupe with that unit).

use serde_json::{json, Value};

use super::journey::{is_overdue, set_journey_location};
use super::jsutil::{js_round, parse_date_ms};
use crate::time::iso_from_unix_ms;

pub const DEVIATION_THRESHOLD_M: f64 = 500.0;
pub const STOPPED_AFTER_MS: i64 = 10 * 60 * 1000;
pub const STOPPED_NEAR_DEST_M: f64 = 200.0;
pub const CHECKIN_GRACE_MS: i64 = 5 * 60 * 1000;
pub const CHECKIN_OK_COOLDOWN_MS: i64 = 10 * 60 * 1000;
pub const MOVE_THRESHOLD_M: f64 = 25.0;

const EARTH_RADIUS_M: f64 = 6_371_000.0;

pub fn haversine_km(lat1: f64, lng1: f64, lat2: f64, lng2: f64) -> f64 {
    let rad = |d: f64| d * std::f64::consts::PI / 180.0;
    let d_lat = rad(lat2 - lat1);
    let d_lng = rad(lng2 - lng1);
    let a = (d_lat / 2.0).sin().powi(2)
        + rad(lat1).cos() * rad(lat2).cos() * (d_lng / 2.0).sin().powi(2);
    6371.0 * 2.0 * a.sqrt().asin()
}

fn project(lat: f64, lng: f64, lat0: f64, lng0: f64) -> (f64, f64) {
    let to_rad = |d: f64| d * std::f64::consts::PI / 180.0;
    (
        (lng - lng0) * to_rad(1.0) * EARTH_RADIUS_M * to_rad(lat0).cos(),
        (lat - lat0) * to_rad(1.0) * EARTH_RADIUS_M,
    )
}

fn segment_distance_m(p: (f64, f64), a: (f64, f64), b: (f64, f64)) -> f64 {
    let dx = b.0 - a.0;
    let dy = b.1 - a.1;
    let len2 = dx * dx + dy * dy;
    if len2 == 0.0 {
        return (p.0 - a.0).hypot(p.1 - a.1);
    }
    let t = (((p.0 - a.0) * dx + (p.1 - a.1) * dy) / len2).clamp(0.0, 1.0);
    (p.0 - (a.0 + t * dx)).hypot(p.1 - (a.1 + t * dy))
}

fn coord(v: &Value, key: &str) -> Option<f64> {
    v.get(key).and_then(|x| x.as_f64())
}

pub fn deviation_m(journey: &Value) -> f64 {
    let (Some(lat), Some(lng)) = (coord(journey, "lat"), coord(journey, "lng")) else {
        return 0.0;
    };
    let (Some(origin), Some(dest)) = (journey.get("origin"), journey.get("destination")) else {
        return 0.0;
    };
    let (Some(o_lat), Some(o_lng), Some(d_lat), Some(d_lng)) = (
        coord(origin, "lat"),
        coord(origin, "lng"),
        coord(dest, "lat"),
        coord(dest, "lng"),
    ) else {
        return 0.0;
    };
    let lat0 = (o_lat + d_lat) / 2.0;
    let lng0 = (o_lng + d_lng) / 2.0;
    let p = project(lat, lng, lat0, lng0);
    if let Some(route) = journey.get("route").and_then(|r| r.as_array()) {
        if !route.is_empty() {
            if route.len() == 1 {
                let only = project(
                    coord(&route[0], "lat").unwrap_or(f64::NAN),
                    coord(&route[0], "lng").unwrap_or(f64::NAN),
                    lat0,
                    lng0,
                );
                return (p.0 - only.0).hypot(p.1 - only.1);
            }
            let mut best = f64::INFINITY;
            for pair in route.windows(2) {
                let a = project(
                    coord(&pair[0], "lat").unwrap_or(f64::NAN),
                    coord(&pair[0], "lng").unwrap_or(f64::NAN),
                    lat0,
                    lng0,
                );
                let b = project(
                    coord(&pair[1], "lat").unwrap_or(f64::NAN),
                    coord(&pair[1], "lng").unwrap_or(f64::NAN),
                    lat0,
                    lng0,
                );
                best = best.min(segment_distance_m(p, a, b));
            }
            return best;
        }
    }
    segment_distance_m(p, project(o_lat, o_lng, lat0, lng0), project(d_lat, d_lng, lat0, lng0))
}

pub fn is_deviated(journey: &Value) -> bool {
    journey.get("state").and_then(|s| s.as_str()) == Some("active")
        && deviation_m(journey) > DEVIATION_THRESHOLD_M
}

fn last_moved_ms(journey: &Value) -> i64 {
    for key in ["lastMovedAt", "locationAt", "createdAt"] {
        if let Some(s) = journey.get(key).and_then(|v| v.as_str()) {
            if !s.is_empty() {
                // Node: Date.parse(...) || 0 — unparseable is 0, no fallthrough.
                return parse_date_ms(s).unwrap_or(0);
            }
        }
    }
    0
}

pub fn is_stopped(journey: &Value, now_ms: i64) -> bool {
    if journey.get("state").and_then(|s| s.as_str()) != Some("active") {
        return false;
    }
    if now_ms - last_moved_ms(journey) < STOPPED_AFTER_MS {
        return false;
    }
    let (Some(lat), Some(lng)) = (coord(journey, "lat"), coord(journey, "lng")) else {
        return false;
    };
    let Some(dest) = journey.get("destination") else {
        return false;
    };
    let (Some(d_lat), Some(d_lng)) = (coord(dest, "lat"), coord(dest, "lng")) else {
        return false;
    };
    haversine_km(lat, lng, d_lat, d_lng) * 1000.0 > STOPPED_NEAR_DEST_M
}

fn recently_ok_for(journey: &Value, reason: &str, now_ms: i64) -> bool {
    if journey.get("lastOkReason").and_then(|v| v.as_str()) != Some(reason) {
        return false;
    }
    match journey.get("lastOkAt").and_then(|v| v.as_str()).and_then(parse_date_ms) {
        Some(ok_ms) => now_ms - ok_ms < CHECKIN_OK_COOLDOWN_MS,
        None => false,
    }
}

pub struct WatchStatus {
    pub overdue: bool,
    pub deviated: bool,
    pub stopped: bool,
    pub deviation_m: f64,
    pub stopped_for_ms: i64,
    pub reason: Option<&'static str>,
    pub needs_check_in: bool,
}

pub fn watch_status(journey: &Value, now_ms: i64) -> WatchStatus {
    let overdue = is_overdue(journey, now_ms);
    let deviated = is_deviated(journey);
    let stopped = is_stopped(journey, now_ms);
    let reason = if overdue {
        Some("overdue")
    } else if deviated {
        Some("deviated")
    } else if stopped {
        Some("stopped")
    } else {
        None
    };
    WatchStatus {
        overdue,
        deviated,
        stopped,
        deviation_m: js_round(deviation_m(journey)),
        stopped_for_ms: if reason == Some("stopped") {
            now_ms - last_moved_ms(journey)
        } else {
            0
        },
        reason,
        needs_check_in: reason.map(|r| !recently_ok_for(journey, r, now_ms)).unwrap_or(false),
    }
}

pub fn record_journey_location(journey: &mut Value, lat: f64, lng: f64, now_ms: i64) {
    let moved = match (coord(journey, "lat"), coord(journey, "lng")) {
        (Some(old_lat), Some(old_lng)) => {
            haversine_km(old_lat, old_lng, lat, lng) * 1000.0 >= MOVE_THRESHOLD_M
        }
        _ => true,
    };
    set_journey_location(journey, lat, lng, now_ms);
    if moved {
        journey["lastMovedAt"] = json!(iso_from_unix_ms(now_ms));
    }
}

pub fn new_check_in(reason: &str, now_ms: i64) -> Value {
    json!({
        "reason": reason,
        "askedAt": iso_from_unix_ms(now_ms),
        "dueAt": iso_from_unix_ms(now_ms + CHECKIN_GRACE_MS),
    })
}

pub fn public_check_in(journey: &Value) -> Value {
    let Some(c) = journey.get("checkIn") else {
        return Value::Null;
    };
    let (Some(reason), Some(asked), Some(due)) = (
        c.get("reason").and_then(|v| v.as_str()),
        c.get("askedAt").and_then(|v| v.as_str()),
        c.get("dueAt").and_then(|v| v.as_str()),
    ) else {
        return Value::Null;
    };
    json!({ "reason": reason, "askedAt": asked, "dueAt": due })
}

pub fn public_watch(journey: &Value, now_ms: i64) -> Value {
    let w = watch_status(journey, now_ms);
    json!({
        "status": w.reason.unwrap_or("ok"),
        "overdue": w.overdue,
        "deviated": w.deviated,
        "stopped": w.stopped,
        "deviationM": super::jsutil::num(w.deviation_m),
    })
}
