//! Port of Backend/services/journey.js — lifecycle + read shapes.
//! Pure, no I/O. Records are JSON values with Node's exact field set.

use serde_json::{json, Value};

use super::crypto::random_uuid;
use super::jsutil::{field_or_null, normalize_numbers, parse_date_ms};
use crate::time::{iso_from_unix_ms, now_unix_ms};

pub const MAX_JOURNEY_MS: i64 = 12 * 60 * 60 * 1000;
const ETA_GRACE_MS: i64 = 60 * 1000;
pub const MAX_ROUTE_POINTS: usize = 1000;

fn is_valid_coord(v: f64, min: f64, max: f64) -> bool {
    v.is_finite() && v >= min && v <= max
}

/// D18 polyline: {lat,lng} number objects only, capped; else [].
pub fn normalize_route(route: &Value) -> Vec<Value> {
    let Some(points) = route.as_array() else {
        return Vec::new();
    };
    points
        .iter()
        .filter(|p| {
            p.is_object()
                && p.get("lat").and_then(|x| x.as_f64()).map(|f| is_valid_coord(f, -90.0, 90.0)).unwrap_or(false)
                && p.get("lng").and_then(|x| x.as_f64()).map(|f| is_valid_coord(f, -180.0, 180.0)).unwrap_or(false)
        })
        .take(MAX_ROUTE_POINTS)
        .map(|p| json!({ "lat": p["lat"].clone(), "lng": p["lng"].clone() }))
        .collect()
}

pub struct CreateJourney {
    pub origin_lat: f64,
    pub origin_lng: f64,
    pub dest_lat: f64,
    pub dest_lng: f64,
    pub destination_label: String,
    pub expected_arrival_at: String,
    pub user_name: String,
    pub owner_id: Option<String>,
    pub contacts: Vec<Value>,
    pub route: Value,
}

/// createJourney: throws (Err) with Node's exact messages.
pub fn create_journey(input: CreateJourney, now_ms: i64) -> Result<Value, String> {
    if !is_valid_coord(input.origin_lat, -90.0, 90.0) {
        return Err("Invalid origin latitude".into());
    }
    if !is_valid_coord(input.origin_lng, -180.0, 180.0) {
        return Err("Invalid origin longitude".into());
    }
    if !is_valid_coord(input.dest_lat, -90.0, 90.0) {
        return Err("Invalid destination latitude".into());
    }
    if !is_valid_coord(input.dest_lng, -180.0, 180.0) {
        return Err("Invalid destination longitude".into());
    }
    let label = input.destination_label.trim().to_string();
    if label.is_empty() {
        return Err("Invalid destination label".into());
    }
    let eta_ms = parse_date_ms(&input.expected_arrival_at);
    match eta_ms {
        Some(eta) if eta >= now_ms - ETA_GRACE_MS && eta <= now_ms + MAX_JOURNEY_MS => {}
        _ => return Err("Invalid expected arrival time".into()),
    }
    let eta_ms = eta_ms.unwrap();
    let created_at = iso_from_unix_ms(now_ms);
    let contacts: Vec<Value> = input
        .contacts
        .iter()
        .take(10)
        .map(|c| {
            json!({
                "phone": c.get("phone").and_then(|x| x.as_str()).unwrap_or(""),
                "pushToken": c.get("pushToken").and_then(|x| x.as_str()).unwrap_or(""),
            })
        })
        .filter(|c| {
            !c["phone"].as_str().unwrap_or("").is_empty()
                || !c["pushToken"].as_str().unwrap_or("").is_empty()
        })
        .collect();
    Ok(json!({
        "id": random_uuid(),
        "state": "active",
        "ownerId": input.owner_id,
        "userName": input.user_name,
        "origin": { "lat": input.origin_lat, "lng": input.origin_lng },
        "destination": { "lat": input.dest_lat, "lng": input.dest_lng, "label": label },
        "expectedArrivalAt": iso_from_unix_ms(eta_ms),
        "createdAt": created_at,
        "updatedAt": created_at,
        "lat": input.origin_lat,
        "lng": input.origin_lng,
        "locationAt": created_at,
        "lastMovedAt": created_at,
        "checkIn": null,
        "lastOkAt": null,
        "lastOkReason": null,
        "escalation": { "scheduled": [], "runs": [] },
        "contacts": contacts,
        "route": normalize_route(&input.route),
        "history": [{ "state": "active", "at": created_at }],
    }))
}

pub fn set_journey_location(journey: &mut Value, lat: f64, lng: f64, now_ms: i64) {
    let now = iso_from_unix_ms(now_ms);
    journey["lat"] = json!(lat);
    journey["lng"] = json!(lng);
    journey["locationAt"] = json!(now);
    journey["updatedAt"] = json!(now);
}

/// transition: active -> arrived|cancelled only; Err message mirrors
/// Node's `Illegal journey transition ${state} -> ${to}`.
pub fn transition(journey: &mut Value, to: &str, note: Option<&str>, now_ms: i64) -> Result<(), String> {
    let state = journey.get("state").and_then(|s| s.as_str()).unwrap_or("");
    let allowed = state == "active" && (to == "arrived" || to == "cancelled");
    if !allowed {
        return Err(format!("Illegal journey transition {state} -> {to}"));
    }
    let now = iso_from_unix_ms(now_ms);
    journey["state"] = json!(to);
    journey["updatedAt"] = json!(now);
    let mut entry = json!({ "state": to, "at": now });
    if let Some(note) = note {
        if !note.is_empty() {
            entry["note"] = json!(note);
        }
    }
    if let Some(history) = journey.get_mut("history").and_then(|h| h.as_array_mut()) {
        history.push(entry);
    }
    Ok(())
}

pub fn is_overdue(journey: &Value, now_ms: i64) -> bool {
    journey.get("state").and_then(|s| s.as_str()) == Some("active")
        && journey
            .get("expectedArrivalAt")
            .and_then(|s| s.as_str())
            .and_then(parse_date_ms)
            .map(|eta| eta < now_ms)
            .unwrap_or(false)
}

pub fn to_public(journey: &Value, now_ms: i64) -> Value {
    json!({
        "id": journey.get("id").cloned().unwrap_or(Value::Null),
        "state": journey.get("state").cloned().unwrap_or(Value::Null),
        "userName": journey.get("userName").cloned().unwrap_or(Value::Null),
        "origin": normalize_numbers(journey.get("origin").unwrap_or(&Value::Null)),
        "destination": normalize_numbers(journey.get("destination").unwrap_or(&Value::Null)),
        "expectedArrivalAt": journey.get("expectedArrivalAt").cloned().unwrap_or(Value::Null),
        "createdAt": journey.get("createdAt").cloned().unwrap_or(Value::Null),
        "updatedAt": journey.get("updatedAt").cloned().unwrap_or(Value::Null),
        "lat": field_or_null(journey, "lat"),
        "lng": field_or_null(journey, "lng"),
        "locationAt": field_or_null(journey, "locationAt"),
        "overdue": is_overdue(journey, now_ms),
    })
}

pub fn to_view(journey: &Value, now_ms: i64) -> Value {
    json!({
        "id": journey.get("id").cloned().unwrap_or(Value::Null),
        "state": journey.get("state").cloned().unwrap_or(Value::Null),
        "destination": normalize_numbers(journey.get("destination").unwrap_or(&Value::Null)),
        "expectedArrivalAt": journey.get("expectedArrivalAt").cloned().unwrap_or(Value::Null),
        "createdAt": journey.get("createdAt").cloned().unwrap_or(Value::Null),
        "updatedAt": journey.get("updatedAt").cloned().unwrap_or(Value::Null),
        "lat": field_or_null(journey, "lat"),
        "lng": field_or_null(journey, "lng"),
        "locationAt": field_or_null(journey, "locationAt"),
        "overdue": is_overdue(journey, now_ms),
    })
}

pub fn now_ms() -> i64 {
    now_unix_ms()
}
