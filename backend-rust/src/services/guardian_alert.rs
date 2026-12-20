//! Port of Backend/services/guardianAlert.js — state lives on
//! alert.guardians {responses, locations, messages, notifiedAt?}.
//! Preset messages only; 15-min response window checked lazily.

use serde_json::{json, Value};

use super::guardian_local::{
    find_nearby_guardians, guardian_get, haversine_km, DEFAULT_LIMIT, DEFAULT_RADIUS_KM,
};
use super::sms::{normalize_phone, send_sms};
use super::validate::{is_valid_latitude, is_valid_longitude, js_num, parse_iso_ms};
use super::{get_str, set_field};
use crate::state::AppState;

pub const RESPONSE_WINDOW_MS: i64 = 15 * 60 * 1000;
pub const MAX_MESSAGES: usize = 50;

pub fn preset_message(role: &str, key: &str) -> Option<&'static str> {
    match (role, key) {
        ("guardian", "on-my-way") => Some("I'm on my way to you"),
        ("guardian", "almost-there") => Some("Almost there — stay where you are"),
        ("guardian", "calling-police") => Some("I'm calling the police"),
        ("victim", "please-hurry") => Some("Please hurry"),
        ("victim", "i-am-safe") => Some("I'm safe now — thank you"),
        ("victim", "call-police") => Some("Please call the police"),
        _ => None,
    }
}

pub fn new_guardian_alert_state() -> Value {
    json!({ "responses": {}, "locations": {}, "messages": [] })
}

fn response_mut<'a>(state: &'a mut Value, guardian_id: &str) -> Option<&'a mut Value> {
    state
        .get_mut("responses")
        .and_then(Value::as_object_mut)
        .and_then(|r| r.get_mut(guardian_id))
}

pub fn record_notification(
    state: &mut Value,
    guardian_id: &str,
    name: &str,
    role: &str,
    distance_km: Option<f64>,
    score: Option<f64>,
    now_ms: i64,
) -> Result<Value, String> {
    if guardian_id.is_empty() {
        return Err("Invalid guardian id".into());
    }
    let response = json!({
        "guardianId": guardian_id,
        "name": name,
        "role": role,
        "state": "notified",
        "distanceKm": distance_km,
        "score": score,
        "notifiedAt": crate::time::iso_from_unix_ms(now_ms),
        "respondedAt": null,
    });
    if let Some(responses) = state.get_mut("responses").and_then(Value::as_object_mut) {
        responses.insert(guardian_id.to_string(), response.clone());
    }
    Ok(response)
}

pub fn is_expired(response: &Value, now_ms: i64) -> bool {
    if get_str(response, "state") != Some("notified") {
        return false;
    }
    get_str(response, "notifiedAt")
        .and_then(parse_iso_ms)
        .map(|t| now_ms - t > RESPONSE_WINDOW_MS)
        .unwrap_or(false)
}

/// Returns already=true on idempotent repeat.
pub fn accept_response(state: &mut Value, guardian_id: &str, now_ms: i64) -> Result<bool, String> {
    let r = response_mut(state, guardian_id).ok_or("Unknown guardian response")?;
    match get_str(r, "state") {
        Some("accepted") => Ok(true),
        Some("declined") => Err("Response already declined".into()),
        _ => {
            if is_expired(r, now_ms) {
                return Err("Response window expired".into());
            }
            set_field(r, "state", json!("accepted"));
            set_field(r, "respondedAt", json!(crate::time::iso_from_unix_ms(now_ms)));
            Ok(false)
        }
    }
}

pub fn decline_response(state: &mut Value, guardian_id: &str, now_ms: i64) -> Result<bool, String> {
    let r = response_mut(state, guardian_id).ok_or("Unknown guardian response")?;
    match get_str(r, "state") {
        Some("declined") => Ok(true),
        Some("accepted") => Err("Response already accepted".into()),
        _ => {
            if is_expired(r, now_ms) {
                return Err("Response window expired".into());
            }
            set_field(r, "state", json!("declined"));
            set_field(r, "respondedAt", json!(crate::time::iso_from_unix_ms(now_ms)));
            Ok(false)
        }
    }
}

pub fn record_guardian_alert_location(
    state: &mut Value,
    guardian_id: &str,
    lat: f64,
    lng: f64,
    now_ms: i64,
) -> Result<Value, String> {
    let r = state
        .get("responses")
        .and_then(|r| r.get(guardian_id))
        .ok_or("Unknown guardian response")?;
    if get_str(r, "state") != Some("accepted") {
        return Err("Guardian has not accepted this alert".into());
    }
    if !is_valid_latitude(Some(&json!(lat))) {
        return Err("Invalid latitude".into());
    }
    if !is_valid_longitude(Some(&json!(lng))) {
        return Err("Invalid longitude".into());
    }
    let pin = json!({
        "lat": lat,
        "lng": lng,
        "updatedAt": crate::time::iso_from_unix_ms(now_ms),
    });
    if let Some(locations) = state.get_mut("locations").and_then(Value::as_object_mut) {
        locations.insert(guardian_id.to_string(), pin.clone());
    }
    Ok(pin)
}

pub fn add_message(
    state: &mut Value,
    sender: &str,
    guardian_id: &str,
    key: &str,
    now_ms: i64,
) -> Result<Value, String> {
    let (role, from) = match sender {
        "victim" => ("victim", "victim".to_string()),
        "guardian" => {
            let r = state
                .get("responses")
                .and_then(|r| r.get(guardian_id))
                .ok_or("Unknown guardian response")?;
            if get_str(r, "state") != Some("accepted") {
                return Err("Guardian has not accepted this alert".into());
            }
            ("guardian", guardian_id.to_string())
        }
        _ => return Err("Unknown sender".into()),
    };
    let text = preset_message(role, key).ok_or("Unknown message")?;
    let message = json!({
        "from": from,
        "key": key,
        "text": text,
        "at": crate::time::iso_from_unix_ms(now_ms),
    });
    if let Some(messages) = state.get_mut("messages").and_then(Value::as_array_mut) {
        messages.push(message.clone());
        while messages.len() > MAX_MESSAGES {
            messages.remove(0);
        }
    }
    Ok(message)
}

/// Victim's read: responses in notify order, accepted pins with
/// distance, messages with sender name attached.
pub fn guardian_alert_summary(state: &Value, lat: Option<&Value>, lng: Option<&Value>) -> Value {
    let empty = json!({ "notified": 0, "accepted": 0, "responses": [], "locations": [], "messages": [] });
    if !state.is_object() {
        return empty;
    }
    let responses: Vec<Value> = state
        .get("responses")
        .and_then(Value::as_object)
        .map(|o| o.values().cloned().collect())
        .unwrap_or_default();
    let mut locations = Vec::new();
    for r in &responses {
        if get_str(r, "state") != Some("accepted") {
            continue;
        }
        let Some(gid) = get_str(r, "guardianId") else { continue };
        let Some(pin) = state.get("locations").and_then(|l| l.get(gid)) else {
            continue;
        };
        let distance = if is_valid_latitude(lat) && is_valid_longitude(lng) {
            let d = haversine_km(
                lat.and_then(Value::as_f64).unwrap_or(0.0),
                lng.and_then(Value::as_f64).unwrap_or(0.0),
                pin.get("lat").and_then(Value::as_f64).unwrap_or(0.0),
                pin.get("lng").and_then(Value::as_f64).unwrap_or(0.0),
            );
            json!((d * 10.0).round() / 10.0)
        } else {
            Value::Null
        };
        locations.push(json!({
            "guardianId": gid,
            "name": r.get("name").cloned().unwrap_or(Value::Null),
            "lat": pin.get("lat").cloned().unwrap_or(Value::Null),
            "lng": pin.get("lng").cloned().unwrap_or(Value::Null),
            "distanceKm": distance,
            "updatedAt": pin.get("updatedAt").cloned().unwrap_or(Value::Null),
        }));
    }
    let messages: Vec<Value> = state
        .get("messages")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|mut m| {
            let from = get_str(&m, "from").unwrap_or("").to_string();
            let name = if from == "victim" {
                Value::Null
            } else {
                state
                    .get("responses")
                    .and_then(|r| r.get(&from))
                    .and_then(|r| r.get("name"))
                    .cloned()
                    .unwrap_or(Value::Null)
            };
            set_field(&mut m, "name", name);
            m
        })
        .collect();
    json!({
        "notified": responses.len(),
        "accepted": responses.iter().filter(|r| get_str(r, "state") == Some("accepted")).count(),
        "responses": responses.iter().map(|r| json!({
            "guardianId": r.get("guardianId").cloned().unwrap_or(Value::Null),
            "name": r.get("name").cloned().unwrap_or(Value::Null),
            "role": r.get("role").cloned().unwrap_or(Value::Null),
            "state": r.get("state").cloned().unwrap_or(Value::Null),
            "distanceKm": r.get("distanceKm").cloned().unwrap_or(Value::Null),
            "score": r.get("score").cloned().unwrap_or(Value::Null),
            "notifiedAt": r.get("notifiedAt").cloned().unwrap_or(Value::Null),
            "respondedAt": r.get("respondedAt").cloned().unwrap_or(Value::Null),
        })).collect::<Vec<_>>(),
        "locations": locations,
        "messages": messages,
    })
}

/// Notify matched guardians by SMS. Idempotent per alert
/// (guardians.notifiedAt set = already). Response recorded BEFORE
/// the SMS send. Mutates alert.guardians; caller saves the alert.
pub async fn notify_guardians_for_alert(
    state: &AppState,
    alert: &mut Value,
    lat: f64,
    lng: f64,
) -> Result<Value, String> {
    if !is_valid_latitude(Some(&json!(lat))) {
        return Err("Invalid latitude".into());
    }
    if !is_valid_longitude(Some(&json!(lng))) {
        return Err("Invalid longitude".into());
    }
    if alert
        .get("guardians")
        .and_then(|g| g.get("notifiedAt"))
        .map(|v| !v.is_null())
        .unwrap_or(false)
    {
        return Ok(json!({ "notified": 0, "failed": 0, "already": true }));
    }
    if !alert.get("guardians").map(Value::is_object).unwrap_or(false) {
        set_field(alert, "guardians", new_guardian_alert_state());
    }
    let now_ms = crate::time::now_unix_ms();
    let candidates = find_nearby_guardians(
        state,
        lat,
        lng,
        DEFAULT_RADIUS_KM,
        DEFAULT_LIMIT,
        now_ms,
    )
    .await?;
    if candidates.is_empty() {
        if let Some(g) = alert.get_mut("guardians") {
            set_field(g, "notifiedAt", json!(crate::time::iso_from_unix_ms(now_ms)));
        }
        return Ok(json!({ "notified": 0, "failed": 0, "reason": "no-guardians-nearby" }));
    }
    // Record every response first (matched-but-not-reached stays
    // visible), then fan out SMS in parallel.
    let mut sends = Vec::new();
    for c in &candidates {
        let gid = get_str(c, "id").unwrap_or("").to_string();
        let guardian = guardian_get(state, &gid).await;
        let phone = normalize_phone(guardian.as_ref().and_then(|g| g.get("phone")));
        if let Some(g) = alert.get_mut("guardians") {
            let _ = record_notification(
                g,
                &gid,
                get_str(c, "name").unwrap_or(""),
                get_str(c, "role").unwrap_or(""),
                c.get("distanceKm").and_then(Value::as_f64),
                c.get("score").and_then(Value::as_f64),
                now_ms,
            );
        }
        sends.push((phone, c.get("distanceKm").and_then(Value::as_f64).unwrap_or(0.0)));
    }
    let mut handles = Vec::new();
    for (phone, distance_km) in sends {
        let state = state.clone();
        handles.push(tokio::spawn(async move {
            if phone.is_empty() {
                return super::ChannelResult::failed("invalid-phone");
            }
            send_sms(
                &state,
                &phone,
                &format!(
                    "🚨 SafeLife SOS {} km away — someone nearby needs help. Open the SafeLife app to accept. Live location: https://maps.google.com/?q={},{}",
                    js_num(distance_km),
                    js_num(lat),
                    js_num(lng)
                ),
            )
            .await
        }));
    }
    let mut results = Vec::new();
    for h in handles {
        results.push(h.await.unwrap_or_else(|_| super::ChannelResult::failed("transport-error")));
    }
    if let Some(g) = alert.get_mut("guardians") {
        set_field(g, "notifiedAt", json!(crate::time::iso_from_unix_ms(now_ms)));
    }
    let notified: u64 = results.iter().map(|r| r.sent).sum();
    let failed: u64 = results.iter().map(|r| r.failed).sum();
    let mut out = json!({ "notified": notified, "failed": failed });
    if notified == 0 && failed > 0 {
        let reason = results
            .iter()
            .find_map(|r| r.reason.clone())
            .unwrap_or_else(|| "sms-failed".into());
        set_field(&mut out, "reason", json!(reason));
    }
    Ok(out)
}
