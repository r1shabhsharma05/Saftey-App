//! Port of Backend/routes/alerts.js (15 endpoints). Guard matrix:
//! JWT (AuthUser, SOS DOB gate) + per-route rate-limit tiers exactly
//! as Node; ack also accepts the view token; escalate/delivery-retry
//! are QStash callbacks (Upstash signature + HMAC body token);
//! test-alert default-denied behind ENABLE_TEST_ALERT=1.
//! Limiter/auth ORDER mirrors Express middleware order: IP limiter
//! (route layer) → requireUser → sosUserLimiter (handler head).

use std::net::SocketAddr;

use axum::extract::{ConnectInfo, FromRequestParts, Path, Request, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Value};

use crate::error::json_response;
use crate::middleware::{self, limits, AuthUser, RateDecision, RateLimitSpec};
use crate::services::alert_lifecycle::{
    ack_key_for, counting_acks, create_alert, record_ack, set_alert_location, transition,
};
use crate::services::alert_view::{verify_view_token, view_token};
use crate::services::audit_local::{audit, log_sos_feature_event};
use crate::services::battery::{build_battery_message, is_battery_level_in_band, BatteryMessage};
use crate::services::delivery::{
    apply_retry_receipts, deliver_alert, filter_stored_contacts, public_base_url,
    receipts_summary, schedule_retry, verify_retry_token, MAX_RETRIES,
};
use crate::services::escalation::{
    failed_channels, schedule_escalation, should_escalate, unacked_contacts,
    verify_escalation_token, ACK_THRESHOLD, ESCALATION_STEPS,
};
use crate::services::guardian_alert::{
    accept_response, add_message, decline_response, guardian_alert_summary,
    notify_guardians_for_alert, record_guardian_alert_location,
};
use crate::services::guardian_local::{guardian_get, haversine_km};
use crate::services::qstash_local::verify_qstash_signature;
use crate::services::sms::normalize_phone;
use crate::services::sos::{build_sos_message, SosMessage};
use crate::services::strikes::{
    check_daily_cap, is_blocked, record_strike, DAILY_BATTERY_CAP, DAILY_SOS_CAP,
};
use crate::services::telegram::send_telegram_message;
use crate::services::validate::{
    is_finite_number, is_valid_latitude, is_valid_longitude, js_num, js_number, sanitize_text,
    to_number,
};
use crate::services::{alert_store, get_str, set_field};
use crate::state::AppState;

// ---------------------------------------------------------------------
// Request plumbing
// ---------------------------------------------------------------------

struct Req {
    parts: axum::http::request::Parts,
    ip: String,
    query: Vec<(String, String)>,
    body: Value,
    is_form: bool,
}

fn url_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => out.push(b' '),
            b'%' if i + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
                match u8::from_str_radix(hex, 16) {
                    Ok(v) => {
                        out.push(v);
                        i += 2;
                    }
                    Err(_) => out.push(bytes[i]),
                }
            }
            b => out.push(b),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_pairs(s: &str) -> Vec<(String, String)> {
    s.split('&')
        .filter(|p| !p.is_empty())
        .map(|p| match p.split_once('=') {
            Some((k, v)) => (url_decode(k), url_decode(v)),
            None => (url_decode(p), String::new()),
        })
        .collect()
}

async fn parse_req(req: Request) -> Req {
    let (parts, body) = req.into_parts();
    let peer = parts
        .extensions
        .get::<ConnectInfo<SocketAddr>>()
        .map(|c| c.0);
    let ip = middleware::client_ip(&parts.headers, peer);
    let query = parts
        .uri
        .query()
        .map(parse_pairs)
        .unwrap_or_default();
    let ct = parts
        .headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let is_json = ct == "application/json" || (ct.starts_with("application/") && ct.ends_with("+json"));
    let is_form = ct == "application/x-www-form-urlencoded";
    // Node: only json/urlencoded bodies are parsed; anything else
    // leaves req.body = {} (stream unread).
    let body = if is_json || is_form {
        let bytes = axum::body::to_bytes(body, middleware::BODY_LIMIT + 1)
            .await
            .unwrap_or_default();
        if is_json {
            if bytes.is_empty() {
                json!({})
            } else {
                serde_json::from_slice(&bytes).unwrap_or_else(|_| json!({}))
            }
        } else {
            // querystring: repeated keys become arrays.
            let mut obj = serde_json::Map::new();
            for (k, v) in parse_pairs(&String::from_utf8_lossy(&bytes)) {
                match obj.get_mut(&k) {
                    Some(Value::Array(a)) => a.push(json!(v)),
                    Some(existing) => {
                        let first = existing.take();
                        *existing = json!([first, v]);
                    }
                    None => {
                        obj.insert(k, json!(v));
                    }
                }
            }
            Value::Object(obj)
        }
    } else {
        json!({})
    };
    Req { parts, ip, query, body, is_form }
}

impl Req {
    fn field(&self, key: &str) -> Option<&Value> {
        self.body.get(key)
    }
    /// req.query.token — string only; repeated param = array = "".
    fn query_token(&self) -> String {
        let mut hits = self.query.iter().filter(|(k, _)| k == "token");
        match (hits.next(), hits.next()) {
            (Some((_, v)), None) => v.clone(),
            _ => String::new(),
        }
    }
    fn header(&self, name: &str) -> Option<&str> {
        self.parts.headers.get(name).and_then(|v| v.to_str().ok())
    }
    async fn auth(&mut self, state: &AppState) -> Result<AuthUser, Response> {
        AuthUser::from_request_parts(&mut self.parts, state)
            .await
            .map_err(IntoResponse::into_response)
    }
}

fn err(status: StatusCode, message: &str) -> Response {
    json_response(status, json!({ "success": false, "error": message }))
}

fn ok(body: Value) -> Response {
    json_response(StatusCode::OK, body)
}

/// middleware::too_many shape for limiters checked in-handler
/// (sosUserLimiter, testLimiter gate order).
fn too_many(spec: &RateLimitSpec, d: &RateDecision) -> Response {
    let mut res = err(
        StatusCode::TOO_MANY_REQUESTS,
        "Too many requests — please try again shortly.",
    );
    res.headers_mut().insert(
        header::RETRY_AFTER,
        HeaderValue::from_str(&d.reset_secs.to_string()).unwrap(),
    );
    apply_rate_headers(&mut res, spec, d);
    res
}

fn apply_rate_headers(res: &mut Response, spec: &RateLimitSpec, d: &RateDecision) {
    if !spec.headers {
        return;
    }
    let h = res.headers_mut();
    if let Ok(v) = HeaderValue::from_str(&format!(
        "limit={}, remaining={}, reset={}",
        spec.limit, d.remaining, d.reset_secs
    )) {
        h.insert("ratelimit", v);
    }
    if let Ok(v) = HeaderValue::from_str(&format!("{};w={}", spec.limit, spec.window.as_secs())) {
        h.insert("ratelimit-policy", v);
    }
}

/// sosUserLimiter: after requireUser, key user:<id>.
fn check_sos_user_limiter(state: &AppState, user: &AuthUser) -> Result<(), Response> {
    let decision = state
        .rate_limiter
        .hit(&limits::SOS_USER, &format!("user:{}", user.id));
    if decision.allowed {
        Ok(())
    } else {
        Err(too_many(&limits::SOS_USER, &decision))
    }
}

/// Body contacts: cap 10, sanitize, normalizePhone (unparseable
/// dropped to ""), drop fully-empty rows.
fn parse_contacts(body: &Value) -> Vec<Value> {
    let list = body
        .get("contacts")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    list.iter()
        .take(10)
        .map(|c| {
            json!({
                "name": sanitize_text(c.get("name"), 60),
                "phone": normalize_phone(c.get("phone")),
                "pushToken": sanitize_text(c.get("pushToken"), 1024),
            })
        })
        .filter(|c| {
            ["name", "phone", "pushToken"]
                .iter()
                .any(|k| !get_str(c, k).unwrap_or("").is_empty())
        })
        .collect()
}

fn view_url_for(state: &AppState, alert_id: &str) -> Option<String> {
    let base = public_base_url(state);
    let token = view_token(state, alert_id)?;
    if base.is_empty() {
        return None;
    }
    Some(format!("{base}/alert/{alert_id}/view?token={token}"))
}

async fn safe_notify_guardians(state: &AppState, alert: &mut Value, lat: f64, lng: f64) -> Value {
    match notify_guardians_for_alert(state, alert, lat, lng).await {
        Ok(v) => v,
        Err(_) => json!({ "notified": 0, "failed": 0, "reason": "notify-error" }),
    }
}

fn owns_alert(user: &AuthUser, alert: &Value) -> bool {
    middleware::owns(user, get_str(alert, "ownerId"))
}

// ---------------------------------------------------------------------
// POST /alert — SOS dispatch
// ---------------------------------------------------------------------

async fn post_alert(State(state): State<AppState>, req: Request) -> Response {
    let mut req = parse_req(req).await;
    let user = match req.auth(&state).await {
        Ok(u) => u,
        Err(r) => return r,
    };
    if let Err(r) = check_sos_user_limiter(&state, &user) {
        return r;
    }
    let (lat_v, lng_v) = (req.field("lat").cloned(), req.field("lng").cloned());
    if !is_valid_latitude(lat_v.as_ref()) || !is_valid_longitude(lng_v.as_ref()) {
        return err(StatusCode::BAD_REQUEST, "Invalid location data");
    }
    let lat = to_number(lat_v.as_ref());
    let lng = to_number(lng_v.as_ref());

    let or_default = |v: String, d: &str| if v.is_empty() { d.to_string() } else { v };
    let name = or_default(sanitize_text(req.field("name"), 100), "Unknown User");
    let phone = or_default(sanitize_text(req.field("phone"), 30), "Not Provided");
    let battery = or_default(sanitize_text(req.field("battery"), 10), "Unknown");
    let status = or_default(sanitize_text(req.field("status"), 50), "Stationary");
    let nearest = or_default(
        sanitize_text(req.field("nearestStation"), 200),
        "Searching nearest station...",
    );
    let mut contacts = parse_contacts(&req.body);

    let trigger_source = match req.field("triggerSource").and_then(Value::as_str) {
        Some(s @ ("button" | "voice" | "shake" | "duress")) => s.to_string(),
        _ => "button".to_string(),
    };

    // M-11 idempotency, BEFORE the daily cap.
    let client_alert_id = req
        .field("clientAlertId")
        .and_then(Value::as_str)
        .filter(|s| is_uuid_shape(s))
        .map(str::to_string);
    if let Some(cid) = &client_alert_id {
        if let Some(existing) =
            alert_store::find_by_client_alert_id(&state, &user.id, cid, crate::time::now_unix_ms())
                .await
        {
            return ok(json!({
                "success": true,
                "duplicate": true,
                "alertId": existing.get("id").cloned().unwrap_or(Value::Null),
                "state": existing.get("state").cloned().unwrap_or(Value::Null),
                "delivery": existing.get("delivery").filter(|d| !d.is_null()).cloned().unwrap_or(Value::Null),
            }));
        }
    }

    // N-02 stored contacts only.
    let stored = filter_stored_contacts(&state, &user.id, &contacts).await;
    if stored.dropped > 0 && stored.verified {
        record_strike(&format!("user:{}", user.id), "non-stored-contacts");
    }
    contacts = stored.contacts;

    if !check_daily_cap(&format!("user:{}", user.id), DAILY_SOS_CAP).allowed {
        record_strike(&format!("user:{}", user.id), "sos-cap");
        audit(
            &state,
            "alert.blocked_by_cap",
            Some(&user.id),
            None,
            Some(&req.ip),
            Some(json!({ "cap": DAILY_SOS_CAP })),
        );
        return err(
            StatusCode::TOO_MANY_REQUESTS,
            "Daily SOS limit reached. Try again tomorrow.",
        );
    }
    if is_blocked(&format!("ip:{}", req.ip)) {
        audit(&state, "alert.blocked_by_strikes", Some(&user.id), None, Some(&req.ip), None);
        return err(
            StatusCode::FORBIDDEN,
            "SOS temporarily blocked — too many abuse strikes. Try again later.",
        );
    }

    log_sos_feature_event(
        lat,
        lng,
        json!({ "triggerSource": trigger_source, "contactsCount": contacts.len() }),
    );

    let mut alert = create_alert(
        contacts.len(),
        lat,
        lng,
        Some(&user.id),
        client_alert_id.as_deref(),
    );
    set_field(&mut alert, "triggerSource", json!(trigger_source));
    let contact_keys: Vec<String> = contacts
        .iter()
        .map(|c| {
            ack_key_for(
                get_str(c, "phone").unwrap_or(""),
                get_str(c, "pushToken").unwrap_or(""),
            )
        })
        .collect();
    set_field(&mut alert, "contactKeys", json!(contact_keys));
    let alert_id = get_str(&alert, "id").unwrap_or("").to_string();
    audit(
        &state,
        "alert.created",
        Some(&user.id),
        None,
        Some(&req.ip),
        Some(json!({ "alertId": alert_id, "contacts": contacts.len(), "trigger": trigger_source })),
    );
    let _ = transition(&mut alert, "dispatching", Some("telegram fan-out started"));
    alert_store::save(&state, &alert);

    let view_url = view_url_for(&state, &alert_id);
    let message = build_sos_message(&SosMessage {
        name: &name,
        phone: &phone,
        battery: &battery,
        status: &status,
        nearest_station: &nearest,
        lat,
        lng,
        contacts: &contacts,
        view_url: view_url.as_deref().unwrap_or(""),
        when_ms: crate::time::now_unix_ms(),
    });
    set_field(&mut alert, "sosMessage", json!(message));
    set_field(&mut alert, "sosContacts", json!(contacts));

    let receipts = deliver_alert(&state, &message, &contacts, None).await;
    let (sent, failed) = receipts_summary(&receipts);
    set_field(&mut alert, "delivery", json!(receipts));
    set_field(&mut alert, "sent", json!(sent));
    set_field(&mut alert, "failed", json!(failed));
    println!("📨 SOS alert {alert_id}: delivery sent={sent} failed={failed}");

    if sent == 0 {
        let _ = transition(&mut alert, "failed", Some("all channels failed"));
        let guardian_notify = safe_notify_guardians(&state, &mut alert, lat, lng).await;
        let retry = schedule_retry(&state, &alert_id, 1, &message).await;
        set_field(&mut alert, "retry", retry.clone());
        alert_store::save(&state, &alert);
        audit(
            &state,
            "alert.failed",
            Some(&user.id),
            None,
            Some(&req.ip),
            Some(json!({
                "alertId": alert_id, "sent": sent, "failed": failed,
                "contacts": contacts.len(),
                "retryQueued": retry.get("queued").cloned().unwrap_or(Value::Null),
                "guardiansNotified": guardian_notify.get("notified").cloned().unwrap_or(Value::Null),
            })),
        );
        return json_response(
            StatusCode::BAD_GATEWAY,
            json!({
                "success": false,
                "error": "Alert could not be delivered. Please try again.",
                "alertId": alert_id,
                "state": get_str(&alert, "state"),
                "delivery": alert.get("delivery").cloned().unwrap_or(Value::Null),
                "retry": retry,
                "viewUrl": view_url,
                "guardians": guardian_notify,
            }),
        );
    }

    let _ = transition(&mut alert, "delivered", Some("channel accepted"));
    let escalation_steps = schedule_escalation(&state, &alert_id, &message).await;
    let escalation = json!({
        "scheduled": escalation_steps.get("steps").cloned().unwrap_or(Value::Null),
        "runs": [],
    });
    set_field(&mut alert, "escalation", escalation.clone());
    let guardian_notify = safe_notify_guardians(&state, &mut alert, lat, lng).await;
    alert_store::save(&state, &alert);
    audit(
        &state,
        "alert.delivered",
        Some(&user.id),
        None,
        Some(&req.ip),
        Some(json!({
            "alertId": alert_id, "sent": sent, "failed": failed,
            "contacts": contacts.len(),
            "guardiansNotified": guardian_notify.get("notified").cloned().unwrap_or(Value::Null),
        })),
    );
    ok(json!({
        "success": true,
        "message": "Alert delivered successfully",
        "alertId": alert_id,
        "state": get_str(&alert, "state"),
        "delivery": alert.get("delivery").cloned().unwrap_or(Value::Null),
        "viewUrl": view_url,
        "escalation": escalation,
        "guardians": guardian_notify,
    }))
}

fn is_uuid_shape(s: &str) -> bool {
    // /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    let parts: Vec<&str> = s.split('-').collect();
    parts.len() == 5
        && [8, 4, 4, 4, 12]
            .iter()
            .zip(&parts)
            .all(|(len, p)| p.len() == *len && p.bytes().all(|b| b.is_ascii_hexdigit()))
}

// ---------------------------------------------------------------------
// POST /battery-alert
// ---------------------------------------------------------------------

async fn post_battery_alert(State(state): State<AppState>, req: Request) -> Response {
    let mut req = parse_req(req).await;
    let user = match req.auth(&state).await {
        Ok(u) => u,
        Err(r) => return r,
    };
    if let Err(r) = check_sos_user_limiter(&state, &user) {
        return r;
    }
    let (lat_v, lng_v) = (req.field("lat").cloned(), req.field("lng").cloned());
    if !is_valid_latitude(lat_v.as_ref()) || !is_valid_longitude(lng_v.as_ref()) {
        return err(StatusCode::BAD_REQUEST, "Invalid location data");
    }
    let lat = to_number(lat_v.as_ref());
    let lng = to_number(lng_v.as_ref());

    let kind = req.field("kind").and_then(Value::as_str).unwrap_or("");
    if kind != "low" && kind != "final" {
        return err(StatusCode::BAD_REQUEST, "Invalid battery alert kind");
    }
    let kind = kind.to_string();
    if !is_finite_number(req.field("battery")) {
        return err(StatusCode::BAD_REQUEST, "Invalid battery level");
    }
    let battery_num = to_number(req.field("battery"));
    if !(0.0..=100.0).contains(&battery_num) || !is_battery_level_in_band(&kind, battery_num) {
        return err(
            StatusCode::BAD_REQUEST,
            "Battery level does not match alert kind",
        );
    }

    let name = {
        let n = sanitize_text(req.field("name"), 100);
        if n.is_empty() { "Unknown User".into() } else { n }
    };
    let phone = {
        let p = sanitize_text(req.field("phone"), 30);
        if p.is_empty() { "Not Provided".into() } else { p }
    };
    let mut contacts = parse_contacts(&req.body);
    let alert_id = sanitize_text(req.field("alertId"), 64);

    if is_blocked(&format!("ip:{}", req.ip)) || is_blocked(&format!("user:{}", user.id)) {
        audit(&state, "battery.blocked_by_strikes", Some(&user.id), None, Some(&req.ip), None);
        return err(
            StatusCode::FORBIDDEN,
            "Battery alerts temporarily blocked — too many abuse strikes. Try again later.",
        );
    }
    if !check_daily_cap(&format!("user:{}", user.id), DAILY_BATTERY_CAP).allowed {
        record_strike(&format!("user:{}", user.id), "battery-cap");
        audit(
            &state,
            "battery.blocked_by_cap",
            Some(&user.id),
            None,
            Some(&req.ip),
            Some(json!({ "cap": DAILY_BATTERY_CAP })),
        );
        return err(
            StatusCode::TOO_MANY_REQUESTS,
            "Daily battery-alert limit reached. Try again tomorrow.",
        );
    }
    let stored = filter_stored_contacts(&state, &user.id, &contacts).await;
    if stored.dropped > 0 && stored.verified {
        record_strike(&format!("user:{}", user.id), "non-stored-contacts");
    }
    contacts = stored.contacts;

    let mut live_alert: Option<Value> = None;
    if kind == "final" {
        if alert_id.is_empty() {
            return err(
                StatusCode::BAD_REQUEST,
                "A final battery alert needs a live alertId",
            );
        }
        let found = alert_store::get(&state, &alert_id).await;
        match found {
            Some(a)
                if owns_alert(&user, &a)
                    && matches!(get_str(&a, "state"), Some("delivered" | "acked")) =>
            {
                live_alert = Some(a);
            }
            _ => {
                return err(
                    StatusCode::BAD_REQUEST,
                    "final battery alert needs a live (delivered/acked) alert",
                )
            }
        }
    } else if !alert_id.is_empty() {
        return err(
            StatusCode::BAD_REQUEST,
            "A low battery alert must not name an alert",
        );
    }

    let mut view_url: Option<String> = None;
    if let Some(mut alert) = live_alert {
        set_alert_location(&mut alert, lat, lng);
        alert_store::save(&state, &alert);
        view_url = view_url_for(&state, get_str(&alert, "id").unwrap_or(""));
    }

    let message = build_battery_message(&BatteryMessage {
        kind: &kind,
        name: &name,
        phone: &phone,
        battery: battery_num,
        lat,
        lng,
        contacts: &contacts,
        view_url: view_url.as_deref().unwrap_or(""),
        when_ms: crate::time::now_unix_ms(),
    });
    let receipts = deliver_alert(&state, &message, &contacts, None).await;
    let (sent, failed) = receipts_summary(&receipts);
    audit(
        &state,
        "battery.alert",
        Some(&user.id),
        None,
        Some(&req.ip),
        Some(json!({
            "kind": kind,
            "alertId": if alert_id.is_empty() { Value::Null } else { json!(alert_id) },
            "sent": sent, "failed": failed, "contacts": contacts.len(),
        })),
    );
    if sent == 0 {
        return json_response(
            StatusCode::BAD_GATEWAY,
            json!({
                "success": false,
                "error": "Battery alert could not be delivered.",
                "delivery": receipts,
                "viewUrl": view_url,
            }),
        );
    }
    ok(json!({
        "success": true,
        "message": "Battery alert delivered",
        "kind": kind,
        "alertId": if alert_id.is_empty() { Value::Null } else { json!(alert_id) },
        "delivery": receipts,
        "viewUrl": view_url,
    }))
}

// ---------------------------------------------------------------------
// GET /alert/:id
// ---------------------------------------------------------------------

async fn get_alert(
    State(state): State<AppState>,
    Path(id): Path<String>,
    req: Request,
) -> Response {
    let mut req = parse_req(req).await;
    let user = match req.auth(&state).await {
        Ok(u) => u,
        Err(r) => return r,
    };
    let Some(alert) = alert_store::get(&state, &id).await else {
        return err(StatusCode::NOT_FOUND, "Alert not found");
    };
    if !owns_alert(&user, &alert) {
        return err(StatusCode::FORBIDDEN, "Forbidden");
    }
    ok(json!({ "success": true, "alert": alert_store::to_public(&alert) }))
}

// ---------------------------------------------------------------------
// POST /alert/:id/ack — view token OR owner/contact JWT
// ---------------------------------------------------------------------

async fn post_ack(
    State(state): State<AppState>,
    Path(id): Path<String>,
    req: Request,
) -> Response {
    let mut req = parse_req(req).await;
    let token = req.query_token();
    let via_view_token = verify_view_token(&state, &id, &token);
    // ackAuth: valid view token skips requireUser entirely.
    let user = if via_view_token {
        None
    } else {
        match req.auth(&state).await {
            Ok(u) => Some(u),
            Err(r) => return r,
        }
    };
    let Some(alert) = alert_store::get(&state, &id).await else {
        return err(StatusCode::NOT_FOUND, "Alert not found");
    };
    if get_str(&alert, "state") == Some("closed") {
        audit(&state, "alert.ack_denied", None, None, Some(&req.ip), Some(json!({ "alertId": id })));
        return err(StatusCode::GONE, "This alert is closed");
    }
    if !matches!(get_str(&alert, "state"), Some("delivered" | "acked")) {
        return err(StatusCode::CONFLICT, "Alert is not awaiting confirmation");
    }
    // Node: sanitizeText(body.contact || body.phone, 20) — falsy
    // contact (missing/""/0/false/null) falls through to phone.
    let contact_raw = match req.field("contact") {
        Some(Value::String(s)) if !s.is_empty() => Some(Value::String(s.clone())),
        Some(Value::Number(n)) if n.as_f64() != Some(0.0) => Some(Value::Number(n.clone())),
        _ => req.field("phone").cloned(),
    };
    let phone = sanitize_text(contact_raw.as_ref(), 20);
    let push_token = sanitize_text(req.field("pushToken"), 1024);

    if !via_view_token {
        let user = user.as_ref().unwrap();
        let ident_key = ack_key_for(&phone, &push_token);
        let is_contact_ack = alert
            .get("contactKeys")
            .and_then(Value::as_array)
            .map(|keys| keys.iter().any(|k| k.as_str() == Some(ident_key.as_str())))
            .unwrap_or(false);
        if !owns_alert(user, &alert) && !is_contact_ack {
            audit(
                &state,
                "alert.ack_denied",
                Some(&user.id),
                None,
                Some(&req.ip),
                Some(json!({ "alertId": id })),
            );
            return err(StatusCode::FORBIDDEN, "Forbidden");
        }
    }

    // Record atomically on the in-memory copy when present (Node's
    // synchronous handler segment); DB-only alerts use the fetched
    // copy and save() seeds memory.
    let apply = |a: &mut Value| {
        let outcome = record_ack(a, &phone, &push_token);
        if outcome.is_new && outcome.counts && get_str(a, "state") == Some("delivered") {
            let _ = transition(a, "acked", Some("contact acknowledged"));
        }
        outcome
    };
    let (alert, outcome) = match alert_store::mutate_memory(&id, |a| {
        let outcome = apply(a);
        (a.clone(), outcome)
    }) {
        Some(pair) => pair,
        None => {
            let mut a = alert;
            let outcome = apply(&mut a);
            (a, outcome)
        }
    };
    if outcome.rejected {
        return err(
            StatusCode::BAD_REQUEST,
            "Unknown contact — only the contacts this SOS went to can acknowledge it",
        );
    }
    alert_store::save(&state, &alert);
    let ack_count = counting_acks(&alert).len();
    audit(
        &state,
        "alert.ack",
        None,
        None,
        Some(&req.ip),
        Some(json!({ "alertId": id, "ackCount": ack_count, "isNew": outcome.is_new })),
    );
    if req.is_form && via_view_token {
        let mut res = Response::new(axum::body::Body::empty());
        *res.status_mut() = StatusCode::SEE_OTHER;
        if let Ok(loc) = HeaderValue::from_str(&format!("/alert/{id}/view?token={token}")) {
            res.headers_mut().insert(header::LOCATION, loc);
        }
        return res;
    }
    ok(json!({
        "success": true,
        "alertId": id,
        "state": get_str(&alert, "state"),
        "ackCount": ack_count,
        "acked": outcome.is_new && outcome.counts,
    }))
}

// ---------------------------------------------------------------------
// POST /alert/:id/close
// ---------------------------------------------------------------------

async fn post_close(
    State(state): State<AppState>,
    Path(id): Path<String>,
    req: Request,
) -> Response {
    let mut req = parse_req(req).await;
    let user = match req.auth(&state).await {
        Ok(u) => u,
        Err(r) => return r,
    };
    let Some(mut alert) = alert_store::get(&state, &id).await else {
        return err(StatusCode::NOT_FOUND, "Alert not found");
    };
    if !owns_alert(&user, &alert) {
        return err(StatusCode::FORBIDDEN, "Forbidden");
    }
    let alert_state = get_str(&alert, "state").unwrap_or("").to_string();
    if alert_state != "delivered" && alert_state != "acked" {
        return err(
            StatusCode::CONFLICT,
            &format!("Alert is {alert_state}; only delivered/acked alerts can close"),
        );
    }
    let reason = req
        .field("reason")
        .and_then(Value::as_str)
        .unwrap_or("resolved")
        .to_string();
    if !["resolved", "false-alarm", "duplicate"].contains(&reason.as_str()) {
        return err(StatusCode::BAD_REQUEST, "Invalid close reason");
    }
    let _ = transition(&mut alert, "closed", None);
    set_field(&mut alert, "closeReason", json!(reason));
    alert_store::save(&state, &alert);
    let strikes = if reason == "false-alarm" {
        record_strike(&format!("ip:{}", req.ip), "false-alarm")
    } else {
        0
    };
    audit(
        &state,
        "alert.closed",
        Some(&user.id),
        None,
        Some(&req.ip),
        Some(json!({ "alertId": id, "reason": reason, "strikes": strikes })),
    );
    ok(json!({ "success": true, "alertId": id, "state": "closed" }))
}

// ---------------------------------------------------------------------
// Guardian responses
// ---------------------------------------------------------------------

/// Shared loader: alert + guardian + liveness + notified + self-only.
async fn load_alert_guardian(
    state: &AppState,
    user: &AuthUser,
    alert_id: &str,
    guardian_id: &str,
) -> Result<(Value, Value), Response> {
    let Some(alert) = alert_store::get(state, alert_id).await else {
        return Err(err(StatusCode::NOT_FOUND, "Alert not found"));
    };
    let Some(guardian) = guardian_get(state, guardian_id).await else {
        return Err(err(StatusCode::NOT_FOUND, "Guardian not found"));
    };
    let alert_state = get_str(&alert, "state").unwrap_or("");
    if alert_state == "closed" {
        return Err(err(StatusCode::GONE, "This alert is closed"));
    }
    if !matches!(alert_state, "delivered" | "acked" | "failed") {
        return Err(err(
            StatusCode::CONFLICT,
            &format!("Alert is {alert_state}; guardians cannot respond yet"),
        ));
    }
    let notified = alert
        .get("guardians")
        .and_then(|g| g.get("responses"))
        .and_then(|r| r.get(get_str(&guardian, "id").unwrap_or("")))
        .is_some();
    if !notified {
        return Err(err(
            StatusCode::NOT_FOUND,
            "This guardian was not notified for this alert",
        ));
    }
    if user.id != get_str(&guardian, "userId").unwrap_or("") {
        return Err(err(StatusCode::FORBIDDEN, "Forbidden"));
    }
    Ok((alert, guardian))
}

async fn guardian_respond(
    state: AppState,
    alert_id: String,
    guardian_id: String,
    req: Request,
    accept: bool,
) -> Response {
    let mut req = parse_req(req).await;
    let user = match req.auth(&state).await {
        Ok(u) => u,
        Err(r) => return r,
    };
    let (mut alert, guardian) =
        match load_alert_guardian(&state, &user, &alert_id, &guardian_id).await {
            Ok(pair) => pair,
            Err(r) => return r,
        };
    let gid = get_str(&guardian, "id").unwrap_or("").to_string();
    let now = crate::time::now_unix_ms();
    let result = match alert.get_mut("guardians") {
        Some(g) if accept => accept_response(g, &gid, now),
        Some(g) => decline_response(g, &gid, now),
        None => Err("Unknown guardian response".into()),
    };
    let already = match result {
        Ok(a) => a,
        Err(message) => {
            audit(
                &state,
                "guardian.response_denied",
                Some(&user.id),
                None,
                Some(&req.ip),
                Some(json!({ "alertId": alert_id, "guardianId": gid })),
            );
            return err(StatusCode::CONFLICT, &message);
        }
    };
    alert_store::save(&state, &alert);
    audit(
        &state,
        if accept { "guardian.accepted" } else { "guardian.declined" },
        Some(&user.id),
        None,
        Some(&req.ip),
        Some(json!({ "alertId": alert_id, "guardianId": gid, "already": already })),
    );
    ok(json!({
        "success": true,
        "alertId": alert_id,
        "guardianId": gid,
        "state": if accept { "accepted" } else { "declined" },
        "already": already,
    }))
}

async fn post_guardian_accept(
    State(state): State<AppState>,
    Path((id, guardian_id)): Path<(String, String)>,
    req: Request,
) -> Response {
    guardian_respond(state, id, guardian_id, req, true).await
}

async fn post_guardian_decline(
    State(state): State<AppState>,
    Path((id, guardian_id)): Path<(String, String)>,
    req: Request,
) -> Response {
    guardian_respond(state, id, guardian_id, req, false).await
}

async fn post_guardian_location(
    State(state): State<AppState>,
    Path((id, guardian_id)): Path<(String, String)>,
    req: Request,
) -> Response {
    let mut req = parse_req(req).await;
    let user = match req.auth(&state).await {
        Ok(u) => u,
        Err(r) => return r,
    };
    let (mut alert, guardian) =
        match load_alert_guardian(&state, &user, &id, &guardian_id).await {
            Ok(pair) => pair,
            Err(r) => return r,
        };
    let (lat_v, lng_v) = (req.field("lat").cloned(), req.field("lng").cloned());
    if !is_valid_latitude(lat_v.as_ref()) || !is_valid_longitude(lng_v.as_ref()) {
        return err(StatusCode::BAD_REQUEST, "Invalid location data");
    }
    let gid = get_str(&guardian, "id").unwrap_or("").to_string();
    let pin = match alert.get_mut("guardians") {
        Some(g) => record_guardian_alert_location(
            g,
            &gid,
            to_number(lat_v.as_ref()),
            to_number(lng_v.as_ref()),
            crate::time::now_unix_ms(),
        ),
        None => Err("Unknown guardian response".into()),
    };
    let pin = match pin {
        Ok(p) => p,
        Err(message) => return err(StatusCode::CONFLICT, &message),
    };
    alert_store::save(&state, &alert);
    audit(
        &state,
        "guardian.location_update",
        Some(&user.id),
        None,
        Some(&req.ip),
        Some(json!({ "alertId": id, "guardianId": gid })),
    );
    let distance_km = match (
        alert.get("lat").and_then(Value::as_f64),
        alert.get("lng").and_then(Value::as_f64),
    ) {
        (Some(la), Some(ln)) if la.is_finite() && ln.is_finite() => {
            let d = haversine_km(
                la,
                ln,
                pin.get("lat").and_then(Value::as_f64).unwrap_or(0.0),
                pin.get("lng").and_then(Value::as_f64).unwrap_or(0.0),
            );
            json!((d * 10.0).round() / 10.0)
        }
        _ => Value::Null,
    };
    ok(json!({
        "success": true,
        "alertId": id,
        "guardianId": gid,
        "locationUpdatedAt": pin.get("updatedAt").cloned().unwrap_or(Value::Null),
        "distanceKm": distance_km,
    }))
}

// ---------------------------------------------------------------------
// POST /alert/:id/message — preset keys only
// ---------------------------------------------------------------------

async fn post_message(
    State(state): State<AppState>,
    Path(id): Path<String>,
    req: Request,
) -> Response {
    let mut req = parse_req(req).await;
    let user = match req.auth(&state).await {
        Ok(u) => u,
        Err(r) => return r,
    };
    let Some(mut alert) = alert_store::get(&state, &id).await else {
        return err(StatusCode::NOT_FOUND, "Alert not found");
    };
    let alert_state = get_str(&alert, "state").unwrap_or("").to_string();
    if alert_state == "closed" {
        return err(StatusCode::GONE, "This alert is closed");
    }
    if !matches!(alert_state.as_str(), "delivered" | "acked" | "failed") {
        return err(
            StatusCode::CONFLICT,
            &format!("Alert is {alert_state}; messages cannot be sent yet"),
        );
    }
    let sender = req.field("sender").and_then(Value::as_str).unwrap_or("").to_string();
    let key = req.field("key").and_then(Value::as_str).unwrap_or("").to_string();
    let guardian_id = req
        .field("guardianId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if sender != "victim" && sender != "guardian" {
        return err(StatusCode::BAD_REQUEST, "Invalid message sender");
    }
    if key.is_empty() {
        return err(StatusCode::BAD_REQUEST, "Invalid message");
    }
    if sender == "victim" && !owns_alert(&user, &alert) {
        return err(StatusCode::FORBIDDEN, "Forbidden");
    }
    if sender == "guardian" {
        let Some(guardian) = guardian_get(&state, &guardian_id).await else {
            return err(StatusCode::NOT_FOUND, "Guardian not found");
        };
        if !middleware::owns(&user, get_str(&guardian, "userId")) {
            return err(StatusCode::FORBIDDEN, "Forbidden");
        }
    }
    if alert.get("guardians").map(Value::is_null).unwrap_or(true) {
        return err(
            StatusCode::NOT_FOUND,
            "No guardians were notified for this alert",
        );
    }
    let message = match alert.get_mut("guardians") {
        Some(g) => add_message(g, &sender, &guardian_id, &key, crate::time::now_unix_ms()),
        None => Err("Unknown guardian response".into()),
    };
    let message = match message {
        Ok(m) => m,
        Err(message) => {
            let status = if message.contains("Unknown message") {
                StatusCode::BAD_REQUEST
            } else {
                StatusCode::CONFLICT
            };
            return err(status, &message);
        }
    };
    alert_store::save(&state, &alert);
    audit(
        &state,
        "guardian.message",
        Some(&user.id),
        None,
        Some(&req.ip),
        Some(json!({ "alertId": id, "key": key })),
    );
    ok(json!({ "success": true, "alertId": id, "message": message }))
}

// ---------------------------------------------------------------------
// QStash callbacks: /escalate + /delivery-retry
// ---------------------------------------------------------------------

fn body_int(req: &Req, key: &str) -> Option<i64> {
    let f = req.field(key)?.as_f64()?;
    if f.is_finite() && f.fract() == 0.0 {
        Some(f as i64)
    } else {
        None
    }
}

fn body_str(req: &Req, key: &str) -> String {
    req.field(key).and_then(Value::as_str).unwrap_or("").to_string()
}

/// Merge callback results into the live memory copy so ACKs/location
/// that landed during fan-out are not clobbered by our snapshot
/// (Node mutates one shared object). Falls back to snapshot save.
fn save_callback_result(state: &AppState, alert: &Value) {
    let id = get_str(alert, "id").unwrap_or("").to_string();
    let merged = alert_store::mutate_memory(&id, |current| {
        for key in [
            "state", "sent", "failed", "delivery", "retry", "escalation", "history",
            "retryConsumed", "updatedAt", "guardians",
        ] {
            if let Some(v) = alert.get(key) {
                set_field(current, key, v.clone());
            }
        }
        current.clone()
    });
    match merged {
        Some(current) => alert_store::save(state, &current),
        None => alert_store::save(state, alert),
    }
}

async fn post_escalate(State(state): State<AppState>, req: Request) -> Response {
    let req = parse_req(req).await;
    let alert_id = body_str(&req, "alertId");
    let step = body_int(&req, "step");
    let Some(step) = step.filter(|s| ESCALATION_STEPS.iter().any(|(n, _, _)| n == s)) else {
        return err(StatusCode::BAD_REQUEST, "Invalid escalation job");
    };
    if alert_id.is_empty() {
        return err(StatusCode::BAD_REQUEST, "Invalid escalation job");
    }
    let sig = verify_qstash_signature(
        &state,
        req.header("upstash-signature"),
        &req.body.to_string(),
        "/escalate",
        &public_base_url(&state),
    );
    if !sig.ok && !sig.skipped {
        audit(
            &state,
            "escalation.denied",
            None,
            None,
            Some(&req.ip),
            Some(json!({ "alertId": alert_id, "step": step, "reason": sig.reason })),
        );
        return err(StatusCode::UNAUTHORIZED, "Invalid QStash signature");
    }
    if !verify_escalation_token(&state, &alert_id, step, &body_str(&req, "token")) {
        audit(
            &state,
            "escalation.denied",
            None,
            None,
            Some(&req.ip),
            Some(json!({ "alertId": alert_id, "step": step })),
        );
        return err(StatusCode::UNAUTHORIZED, "Invalid escalation token");
    }
    let Some(alert) = alert_store::get(&state, &alert_id).await else {
        return err(StatusCode::NOT_FOUND, "Alert not found");
    };
    // Stored originals only, fail closed (L5/M-08).
    let message = get_str(&alert, "sosMessage").unwrap_or("").to_string();
    let esc_contacts = alert.get("sosContacts").and_then(Value::as_array).cloned();
    let Some(esc_contacts) = esc_contacts.filter(|_| !message.is_empty() && message.len() <= 4000)
    else {
        return err(StatusCode::BAD_REQUEST, "Invalid escalation job");
    };
    let ack_count = counting_acks(&alert).len();

    // M6 reservation, atomic on the memory copy.
    let now = crate::time::now_iso();
    let action = if step == 3 { "voice-call" } else { "refire-failed-channels" };
    let reservation = json!({ "step": step, "at": now, "action": action, "state": "in-progress" });
    enum Reserve {
        Reserved(Value),
        Ignored(String, usize),
    }
    let reserve_on = |a: &mut Value| -> Reserve {
        if !a.get("escalation").map(Value::is_object).unwrap_or(false) {
            set_field(a, "escalation", json!({}));
        }
        if !a["escalation"].get("runs").map(Value::is_array).unwrap_or(false) {
            if let Some(esc) = a.get_mut("escalation") {
                set_field(esc, "runs", json!([]));
            }
        }
        let already = a["escalation"]["runs"]
            .as_array()
            .map(|runs| runs.iter().any(|r| r.get("step").and_then(Value::as_i64) == Some(step)))
            .unwrap_or(false);
        if already || !should_escalate(a) {
            return Reserve::Ignored(
                get_str(a, "state").unwrap_or("").to_string(),
                counting_acks(a).len(),
            );
        }
        if let Some(runs) = a["escalation"].get_mut("runs").and_then(Value::as_array_mut) {
            runs.push(reservation.clone());
        }
        Reserve::Reserved(a.clone())
    };
    let reserve_on = reserve_on;
    let reserved = match alert_store::mutate_memory(&alert_id, |a| reserve_on(a)) {
        Some(r) => r,
        None => {
            let mut a = alert.clone();
            reserve_on(&mut a)
        }
    };
    let mut alert = match reserved {
        Reserve::Ignored(state_name, acks) => {
            return ok(json!({
                "success": true, "ignored": true, "state": state_name, "ackCount": acks,
            }))
        }
        Reserve::Reserved(a) => a,
    };
    let _ = ack_count;
    alert_store::save(&state, &alert);

    let run = if step == 3 {
        // Voice step SKIPPED, not faked (no telephony leg).
        let targets = unacked_contacts(&alert, &esc_contacts);
        println!(
            "⏭️ Escalation voice step skipped for alert {alert_id}: voice-call not supported ({} unacked contacts already have SMS/Telegram)",
            targets.len()
        );
        json!({
            "step": step, "at": now, "action": action, "sent": 0, "failed": 0,
            "note": "voice-call skipped (not supported — SMS/Telegram already sent)",
        })
    } else {
        let channels = failed_channels(alert.get("delivery"));
        let fresh = if channels.is_empty() {
            Vec::new()
        } else {
            deliver_alert(&state, &message, &esc_contacts, Some(&channels)).await
        };
        let old = alert
            .get("delivery")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let merged = apply_retry_receipts(&old, &fresh);
        let (sent, failed) = receipts_summary(&merged);
        set_field(&mut alert, "delivery", json!(merged));
        set_field(&mut alert, "sent", json!(sent));
        set_field(&mut alert, "failed", json!(failed));
        let (fresh_sent, fresh_failed) = receipts_summary(&fresh);
        json!({
            "step": step, "at": now, "action": action, "channels": channels,
            "sent": fresh_sent, "failed": fresh_failed,
        })
    };

    // Replace the reservation with the real run.
    let scheduled = alert["escalation"]
        .get("scheduled")
        .filter(|v| !v.is_null())
        .or_else(|| alert["escalation"].get("steps"))
        .cloned()
        .unwrap_or(Value::Null);
    let mut runs = alert["escalation"]["runs"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    match runs
        .iter()
        .position(|r| r.get("step").and_then(Value::as_i64) == Some(step)
            && get_str(r, "state") == Some("in-progress"))
    {
        Some(idx) => runs[idx] = run.clone(),
        None => runs.push(run.clone()),
    }
    set_field(
        &mut alert,
        "escalation",
        json!({ "scheduled": scheduled, "runs": runs }),
    );
    save_callback_result(&state, &alert);
    let ack_count = counting_acks(&alert).len();
    audit(
        &state,
        "escalation.run",
        None,
        None,
        Some(&req.ip),
        Some(json!({
            "alertId": alert_id, "step": step,
            "sent": run.get("sent").cloned().unwrap_or(Value::Null),
            "failed": run.get("failed").cloned().unwrap_or(Value::Null),
            "state": get_str(&alert, "state"), "ackCount": ack_count,
        })),
    );
    ok(json!({
        "success": true,
        "alertId": alert_id,
        "state": get_str(&alert, "state"),
        "ackCount": ack_count,
        "delivery": alert.get("delivery").cloned().unwrap_or(Value::Null),
        "escalation": alert.get("escalation").cloned().unwrap_or(Value::Null),
    }))
}

async fn post_delivery_retry(State(state): State<AppState>, req: Request) -> Response {
    let req = parse_req(req).await;
    let alert_id = body_str(&req, "alertId");
    let attempt = body_int(&req, "attempt");
    let Some(attempt) = attempt.filter(|a| (1..=MAX_RETRIES).contains(a)) else {
        return err(StatusCode::BAD_REQUEST, "Invalid retry job");
    };
    if alert_id.is_empty() {
        return err(StatusCode::BAD_REQUEST, "Invalid retry job");
    }
    let sig = verify_qstash_signature(
        &state,
        req.header("upstash-signature"),
        &req.body.to_string(),
        "/delivery-retry",
        &public_base_url(&state),
    );
    if !sig.ok && !sig.skipped {
        audit(
            &state,
            "delivery.retry_denied",
            None,
            None,
            Some(&req.ip),
            Some(json!({ "alertId": alert_id, "attempt": attempt, "reason": sig.reason })),
        );
        return err(StatusCode::UNAUTHORIZED, "Invalid QStash signature");
    }
    if !verify_retry_token(&state, &alert_id, attempt, &body_str(&req, "token")) {
        audit(
            &state,
            "delivery.retry_denied",
            None,
            None,
            Some(&req.ip),
            Some(json!({ "alertId": alert_id, "attempt": attempt })),
        );
        return err(StatusCode::UNAUTHORIZED, "Invalid retry token");
    }
    let Some(alert) = alert_store::get(&state, &alert_id).await else {
        return err(StatusCode::NOT_FOUND, "Alert not found");
    };
    if get_str(&alert, "state") != Some("failed") {
        return ok(json!({
            "success": true, "ignored": true, "state": get_str(&alert, "state"),
        }));
    }
    let message = get_str(&alert, "sosMessage").unwrap_or("").to_string();
    let contacts = alert.get("sosContacts").and_then(Value::as_array).cloned();
    let Some(contacts) = contacts.filter(|_| !message.is_empty() && message.len() <= 4000)
    else {
        return err(StatusCode::BAD_REQUEST, "Invalid retry job");
    };

    // L5 single-use + transition, atomic on the memory copy.
    enum Claim {
        Claimed(Value),
        AlreadyUsed,
        Ignored(String),
    }
    let claim_on = |a: &mut Value| -> Claim {
        if !a.get("retryConsumed").map(Value::is_array).unwrap_or(false) {
            set_field(a, "retryConsumed", json!([]));
        }
        let used = a["retryConsumed"]
            .as_array()
            .map(|list| list.iter().any(|v| v.as_i64() == Some(attempt)))
            .unwrap_or(false);
        if used {
            return Claim::AlreadyUsed;
        }
        if transition(a, "dispatching", Some(&format!("delivery retry attempt {attempt}"))).is_err() {
            return Claim::Ignored(get_str(a, "state").unwrap_or("").to_string());
        }
        if let Some(list) = a.get_mut("retryConsumed").and_then(Value::as_array_mut) {
            list.push(json!(attempt));
        }
        Claim::Claimed(a.clone())
    };
    let claim_on = claim_on;
    let claimed = match alert_store::mutate_memory(&alert_id, |a| claim_on(a)) {
        Some(c) => c,
        None => {
            let mut a = alert.clone();
            claim_on(&mut a)
        }
    };
    let mut alert = match claimed {
        Claim::AlreadyUsed => {
            return err(StatusCode::CONFLICT, "Retry attempt already used");
        }
        Claim::Ignored(state_name) => {
            return ok(json!({ "success": true, "ignored": true, "state": state_name }));
        }
        Claim::Claimed(a) => a,
    };
    alert_store::save(&state, &alert);

    let receipts = deliver_alert(&state, &message, &contacts, None).await;
    let (sent, failed) = receipts_summary(&receipts);
    let old = alert
        .get("delivery")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    set_field(&mut alert, "delivery", json!(apply_retry_receipts(&old, &receipts)));
    set_field(&mut alert, "sent", json!(sent));
    set_field(&mut alert, "failed", json!(failed));
    if sent > 0 {
        let _ = transition(
            &mut alert,
            "delivered",
            Some(&format!("retry attempt {attempt} accepted")),
        );
        set_field(&mut alert, "retry", json!({ "queued": false, "reason": "delivered" }));
        let steps = schedule_escalation(&state, &alert_id, &message).await;
        set_field(
            &mut alert,
            "escalation",
            json!({
                "scheduled": steps.get("steps").cloned().unwrap_or(Value::Null),
                "runs": [],
            }),
        );
        // D21 idempotent: a retry-delivered alert does not re-notify
        // (notifyGuardiansForAlert already:true) — Node's retry route
        // does not call it at all; preserved.
    } else {
        let _ = transition(
            &mut alert,
            "failed",
            Some(&format!("retry attempt {attempt} failed")),
        );
        let retry = schedule_retry(&state, &alert_id, attempt + 1, &message).await;
        set_field(&mut alert, "retry", retry);
    }
    save_callback_result(&state, &alert);
    audit(
        &state,
        "delivery.retry",
        None,
        None,
        Some(&req.ip),
        Some(json!({
            "alertId": alert_id, "attempt": attempt, "sent": sent, "failed": failed,
            "state": get_str(&alert, "state"),
            "retryQueued": alert["retry"].get("queued").cloned().unwrap_or(Value::Null),
        })),
    );
    ok(json!({
        "success": true,
        "alertId": alert_id,
        "state": get_str(&alert, "state"),
        "delivery": alert.get("delivery").cloned().unwrap_or(Value::Null),
        "retry": alert.get("retry").cloned().unwrap_or(Value::Null),
    }))
}

// ---------------------------------------------------------------------
// GET /alert/:id/view (HTML) + GET /alert/:id/location
// ---------------------------------------------------------------------

pub fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

async fn load_viewable_alert(
    state: &AppState,
    req: &Req,
    id: &str,
) -> Result<Value, Response> {
    let token = req.query_token();
    if !verify_view_token(state, id, &token) {
        audit(state, "alert.view_denied", None, None, Some(&req.ip), Some(json!({ "alertId": id })));
        return Err(err(
            StatusCode::UNAUTHORIZED,
            "Invalid or missing view token",
        ));
    }
    let Some(alert) = alert_store::get(state, id).await else {
        return Err(err(StatusCode::NOT_FOUND, "Alert not found"));
    };
    if get_str(&alert, "state") == Some("closed") {
        return Err(err(StatusCode::GONE, "This alert is closed"));
    }
    audit(state, "alert.view", None, None, Some(&req.ip), Some(json!({ "alertId": id })));
    Ok(alert)
}

pub fn render_alert_page(alert: &Value, token: &str) -> String {
    // JS Number(alert.lat): null -> 0, missing -> NaN.
    let lat = js_number(alert.get("lat"));
    let lng = js_number(alert.get("lng"));
    let has_fix = matches!((lat, lng), (Some(a), Some(b)) if a.is_finite() && b.is_finite());
    let (lat, lng) = (lat.unwrap_or(f64::NAN), lng.unwrap_or(f64::NAN));
    let at = escape_html(
        get_str(alert, "locationAt")
            .filter(|s| !s.is_empty())
            .or_else(|| get_str(alert, "updatedAt"))
            .unwrap_or(""),
    );
    let state_name = escape_html(get_str(alert, "state").unwrap_or(""));
    let ack_count = counting_acks(alert).len();
    let can_ack = matches!(get_str(alert, "state"), Some("delivered" | "acked"));

    let summary = alert
        .get("guardians")
        .filter(|g| !g.is_null())
        .map(|g| guardian_alert_summary(g, alert.get("lat"), alert.get("lng")));
    let guardian_line = match &summary {
        Some(g) if g["notified"].as_u64().unwrap_or(0) > 0 => {
            let notified = g["notified"].as_u64().unwrap_or(0);
            let accepted = g["accepted"].as_u64().unwrap_or(0);
            let nearest = g["locations"]
                .as_array()
                .map(|locs| {
                    locs.iter()
                        .filter_map(|l| l.get("distanceKm").and_then(Value::as_f64))
                        .fold(None::<f64>, |min, d| {
                            Some(min.map(|m: f64| m.min(d)).unwrap_or(d))
                        })
                })
                .unwrap_or(None);
            let accepted_part = if accepted > 0 {
                let nearest_part = nearest
                    .map(|n| format!(" (nearest {} km away)", js_num(n)))
                    .unwrap_or_default();
                format!(" — <strong>{accepted} on the way</strong>{nearest_part}")
            } else {
                " — none accepted yet".to_string()
            };
            format!(
                "<p>🛡️ Guardians: <strong>{notified} guardian{} notified</strong>{accepted_part}.</p>",
                if notified == 1 { "" } else { "s" }
            )
        }
        _ => String::new(),
    };

    let ack_action = format!(
        "/alert/{}/ack?token={}",
        escape_html(get_str(alert, "id").unwrap_or("")),
        escape_html(token)
    );
    let enc = crate::supabase::encode_uri_component;
    let location_block = if has_fix {
        let maps_url = format!(
            "https://maps.google.com/?q={}",
            enc(&format!("{},{}", js_num(lat), js_num(lng)))
        );
        let embed_url = format!(
            "https://www.openstreetmap.org/export/embed.html?bbox={}&layer=mapnik&marker={}",
            enc(&format!(
                "{},{},{},{}",
                js_num(lng - 0.02),
                js_num(lat - 0.02),
                js_num(lng + 0.02),
                js_num(lat + 0.02)
            )),
            enc(&format!("{},{}", js_num(lat), js_num(lng)))
        );
        format!(
            "<p class=\"pin\">📍 {}, {}</p>\n<p><a href=\"{}\" rel=\"noreferrer\" target=\"_blank\">Open in Google Maps</a></p>\n<iframe title=\"Live location map\" src=\"{}\"></iframe>",
            js_num(lat),
            js_num(lng),
            maps_url,
            embed_url
        )
    } else {
        "<p>No location is available for this alert yet.</p>".to_string()
    };
    let ack_form = if can_ack {
        format!(
            "<form method=\"POST\" action=\"{ack_action}\">\n<p><strong>Did you receive this alert?</strong> Confirming tells SafeLife help is on the way, and stops further escalation calls to you.</p>\n<p><label>Your phone number (optional — lets SafeLife skip calling you again):<br>\n<input type=\"tel\" name=\"contact\" autocomplete=\"tel\" placeholder=\"+91...\"></label></p>\n<p><button type=\"submit\">I received this alert</button></p>\n<p class=\"muted\">Your number is stored only as a one-way hash, never shown to anyone.</p>\n</form>"
        )
    } else {
        String::new()
    };
    format!(
        "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<meta http-equiv=\"refresh\" content=\"30\">\n<title>SafeLife live alert</title>\n<style>body{{font-family:system-ui,sans-serif;max-width:640px;margin:2rem auto;padding:0 1rem;color:#111}}h1{{font-size:1.4rem}}.pin{{font-size:1.1rem}}.muted{{color:#555}}iframe{{width:100%;height:320px;border:1px solid #ccc}}</style>\n</head>\n<body>\n<h1>🚨 SafeLife live alert</h1>\n<p>Status: <strong>{state_name}</strong></p>\n<p>Confirmations received: <strong>{ack_count} of {ACK_THRESHOLD} needed</strong> — when 2 contacts confirm, automatic escalation calls stop.</p>\n{guardian_line}\n<p class=\"muted\">Last location update: {at}</p>\n{location_block}\n<p class=\"muted\">This page refreshes every 30 seconds. If this is an emergency, call the person directly — do not rely on this page alone.</p>\n{ack_form}\n</body>\n</html>"
    )
}

async fn get_alert_view(
    State(state): State<AppState>,
    Path(id): Path<String>,
    req: Request,
) -> Response {
    let req = parse_req(req).await;
    let alert = match load_viewable_alert(&state, &req, &id).await {
        Ok(a) => a,
        Err(r) => return r,
    };
    let html = render_alert_page(&alert, &req.query_token());
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header("referrer-policy", "no-referrer")
        .header(
            "content-security-policy",
            "default-src 'none'; style-src 'unsafe-inline'; frame-src https://www.openstreetmap.org; form-action 'self'; base-uri 'none'",
        )
        .body(axum::body::Body::from(html))
        .unwrap()
}

async fn get_alert_location(
    State(state): State<AppState>,
    Path(id): Path<String>,
    req: Request,
) -> Response {
    let req = parse_req(req).await;
    let alert = match load_viewable_alert(&state, &req, &id).await {
        Ok(a) => a,
        Err(r) => return r,
    };
    ok(json!({
        "success": true,
        "alertId": alert.get("id").cloned().unwrap_or(Value::Null),
        "state": alert.get("state").cloned().unwrap_or(Value::Null),
        "lat": alert.get("lat").cloned().unwrap_or(Value::Null),
        "lng": alert.get("lng").cloned().unwrap_or(Value::Null),
        "locationAt": alert.get("locationAt").cloned().unwrap_or(Value::Null),
    }))
}

// ---------------------------------------------------------------------
// POST /location-update
// ---------------------------------------------------------------------

async fn post_location_update(State(state): State<AppState>, req: Request) -> Response {
    let mut req = parse_req(req).await;
    let user = match req.auth(&state).await {
        Ok(u) => u,
        Err(r) => return r,
    };
    let (lat_v, lng_v) = (req.field("lat").cloned(), req.field("lng").cloned());
    if !is_valid_latitude(lat_v.as_ref()) || !is_valid_longitude(lng_v.as_ref()) {
        return err(StatusCode::BAD_REQUEST, "Invalid location data");
    }
    let lat = to_number(lat_v.as_ref());
    let lng = to_number(lng_v.as_ref());

    let alert_id = sanitize_text(req.field("alertId"), 64);
    if !alert_id.is_empty() {
        match alert_store::get(&state, &alert_id).await {
            Some(alert) if get_str(&alert, "state") == Some("closed") => {
                return err(StatusCode::GONE, "This alert is closed");
            }
            Some(mut alert) if owns_alert(&user, &alert) => {
                set_alert_location(&mut alert, lat, lng);
                alert_store::save(&state, &alert);
            }
            _ => return err(StatusCode::FORBIDDEN, "Forbidden"),
        }
    }

    let message = format!(
        "📡 LIVE TRACKING UPDATE\n📍 https://maps.google.com/?q={},{}",
        js_num(lat),
        js_num(lng)
    );
    let result = send_telegram_message(&state, &message).await;
    if result.sent == 0 {
        println!("❌ Live location failed for all recipients");
        return err(
            StatusCode::BAD_GATEWAY,
            "Location update could not be delivered.",
        );
    }
    println!("📡 Live location sent");
    ok(json!({ "success": true }))
}

// ---------------------------------------------------------------------
// POST /test-alert — gate → testLimiter → requireUser (Node order)
// ---------------------------------------------------------------------

async fn post_test_alert(State(state): State<AppState>, req: Request) -> Response {
    let mut req = parse_req(req).await;
    if !state.config.test_alert_enabled() {
        audit(
            &state,
            "test_alert.denied",
            None,
            req.header("x-api-key"),
            Some(&req.ip),
            None,
        );
        return err(StatusCode::NOT_FOUND, "Not found");
    }
    let decision = state.rate_limiter.hit(&limits::TEST, &req.ip);
    if !decision.allowed {
        return too_many(&limits::TEST, &decision);
    }
    let user = match req.auth(&state).await {
        Ok(u) => u,
        Err(mut r) => {
            apply_rate_headers(&mut r, &limits::TEST, &decision);
            return r;
        }
    };
    // toLocaleString() default locale, UTC here (see validate.rs note).
    let ms = crate::time::now_unix_ms();
    let days = ms.div_euclid(86_400_000);
    let (y, mo, d) = crate::time::civil_from_days(days);
    let day_ms = ms.rem_euclid(86_400_000);
    let (hh, mm, ss) = (day_ms / 3_600_000, (day_ms / 60_000) % 60, (day_ms / 1_000) % 60);
    let (h12, ampm) = match hh {
        0 => (12, "AM"),
        1..=11 => (hh, "AM"),
        12 => (12, "PM"),
        _ => (hh - 12, "PM"),
    };
    let message = format!(
        "🧪 TEST ALERT!\n📍 Location: https://maps.google.com/?q=28.6139,77.2090\n⏰ Time: {mo}/{d}/{y}, {h12}:{mm:02}:{ss:02} {ampm}\n🔗 This is a test message from SafeLife AI"
    );
    let result = send_telegram_message(&state, &message).await;
    let mut res = if result.sent == 0 {
        println!("❌ TEST ALERT FAILED for all recipients (failed={})", result.failed);
        audit(
            &state,
            "test_alert.failed",
            Some(&user.id),
            None,
            Some(&req.ip),
            Some(json!({ "failed": result.failed })),
        );
        err(StatusCode::INTERNAL_SERVER_ERROR, "Failed to send test alert")
    } else {
        println!("✅ TEST ALERT SENT");
        audit(
            &state,
            "test_alert.sent",
            Some(&user.id),
            None,
            Some(&req.ip),
            Some(json!({ "sent": result.sent })),
        );
        ok(json!({ "success": true, "message": "Test alert sent successfully" }))
    };
    apply_rate_headers(&mut res, &limits::TEST, &decision);
    res
}

// ---------------------------------------------------------------------
// Router — rate-limit tiers per route as Node
// ---------------------------------------------------------------------

pub fn router(state: AppState) -> Router {
    let sos = Router::new()
        .route("/alert", post(post_alert))
        .route("/battery-alert", post(post_battery_alert))
        .route_layer(middleware::rate_limit_layer(state.clone(), limits::SOS));

    let tracking = Router::new()
        .route("/alert/{id}", get(get_alert))
        .route("/alert/{id}/ack", post(post_ack))
        .route("/alert/{id}/close", post(post_close))
        .route("/alert/{id}/guardian/{guardianId}/accept", post(post_guardian_accept))
        .route("/alert/{id}/guardian/{guardianId}/decline", post(post_guardian_decline))
        .route("/alert/{id}/guardian/{guardianId}/location", post(post_guardian_location))
        .route("/alert/{id}/message", post(post_message))
        .route("/alert/{id}/view", get(get_alert_view))
        .route("/alert/{id}/location", get(get_alert_location))
        .route("/location-update", post(post_location_update))
        .route_layer(middleware::rate_limit_layer(state.clone(), limits::TRACKING));

    let callbacks = Router::new()
        .route("/escalate", post(post_escalate))
        .route("/delivery-retry", post(post_delivery_retry))
        .route_layer(middleware::rate_limit_layer(state.clone(), limits::CALLBACK));

    // test-alert: gate runs BEFORE its limiter, so the limiter is
    // checked in-handler; no route layer here.
    let test = Router::new().route("/test-alert", post(post_test_alert));

    Router::new()
        .merge(sos)
        .merge(tracking)
        .merge(callbacks)
        .merge(test)
        .with_state(state)
}
