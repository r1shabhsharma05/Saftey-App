//! Port of Backend/routes/journeys.js — 9 endpoints, same guard
//! matrix: trackingLimiter + requireUser (SOS gate) on owner routes,
//! callbackLimiter + HMAC/QStash auth on /journey-escalate, tracking
//! + view-token on the contacts-side page/location.

use axum::body::Bytes;
use axum::extract::{Path, RawQuery, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Value};

use crate::error::{ok_json, ApiError};
use crate::middleware::{self, limits, AuthUser};
use crate::services::journey::{create_journey, to_public, to_view, transition, CreateJourney};
use crate::services::journey_escalation::{
    run_journey_escalation, schedule_journey_escalation, should_escalate_journey,
    verify_journey_escalation_token, JOURNEY_ESCALATION_KINDS,
};
use crate::services::journey_store;
use crate::services::journey_view::{mint_journey_token, verify_journey_token};
use crate::services::journey_watch::{
    new_check_in, public_check_in, public_watch, record_journey_location, watch_status,
    CHECKIN_GRACE_MS,
};
use crate::services::jsutil::{
    encode_uri_component, is_valid_latitude, is_valid_longitude, js_num_str, parse_body,
    parse_date_ms, parse_query, sanitize_text, to_number, PeerIp,
};
use crate::services::local_platform::{
    audit, filter_stored_contacts, log_journey_feature_event, normalize_phone_value,
    public_base_url, verify_qstash_signature,
};
use crate::state::AppState;
use crate::time::{now_iso, now_unix_ms};

fn err(status: StatusCode, message: &str) -> Response {
    ApiError::new(status, message).into_response()
}

use axum::response::IntoResponse;

fn client_ip(headers: &HeaderMap, peer: PeerIp) -> String {
    middleware::client_ip(headers, peer.0)
}

fn body_of(headers: &HeaderMap, bytes: &Bytes) -> Value {
    let ct = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    parse_body(ct, bytes)
}

fn field<'a>(body: &'a Value, key: &str) -> &'a Value {
    body.get(key).unwrap_or(&Value::Null)
}

fn to_journey_public(journey: &Value, now_ms: i64) -> Value {
    let mut public = to_public(journey, now_ms);
    public["watch"] = public_watch(journey, now_ms);
    public["checkIn"] = public_check_in(journey);
    public
}

fn normalize_journey_contacts(input: &Value) -> Vec<Value> {
    let Some(list) = input.as_array() else {
        return Vec::new();
    };
    list.iter()
        .take(10)
        .map(|c| {
            json!({
                "phone": normalize_phone_value(field(c, "phone")),
                "pushToken": c.get("pushToken").and_then(|v| v.as_str())
                    .map(|s| s.chars().take(1024).collect::<String>())
                    .unwrap_or_default(),
            })
        })
        .filter(|c| {
            !c["phone"].as_str().unwrap_or("").is_empty()
                || !c["pushToken"].as_str().unwrap_or("").is_empty()
        })
        .collect()
}

fn deny_foreign(user: &AuthUser, journey: &Value) -> bool {
    !middleware::owns(user, journey.get("ownerId").and_then(|v| v.as_str()))
}

async fn create(
    State(state): State<AppState>,
    user: AuthUser,
    headers: HeaderMap,
    peer: PeerIp,
    bytes: Bytes,
) -> Response {
    let body = body_of(&headers, &bytes);
    let (origin_lat, origin_lng, dest_lat, dest_lng) = (
        field(&body, "originLat"),
        field(&body, "originLng"),
        field(&body, "destLat"),
        field(&body, "destLng"),
    );
    if !is_valid_latitude(origin_lat)
        || !is_valid_longitude(origin_lng)
        || !is_valid_latitude(dest_lat)
        || !is_valid_longitude(dest_lng)
    {
        return err(StatusCode::BAD_REQUEST, "Invalid journey coordinates");
    }
    let destination_label = sanitize_text(field(&body, "destinationLabel"), 200);
    if destination_label.is_empty() {
        return err(StatusCode::BAD_REQUEST, "Invalid destination label");
    }
    let expected_arrival_at = body
        .get("expectedArrivalAt")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let user_name = {
        let name = sanitize_text(field(&body, "userName"), 100);
        if name.is_empty() {
            "Unknown User".to_string()
        } else {
            name
        }
    };
    let contacts = normalize_journey_contacts(field(&body, "contacts"));
    let stored = filter_stored_contacts(&state, &user.id, contacts).await;
    let contacts = stored.contacts;
    if let Some(route) = body.get("route") {
        if !route.is_array() {
            return err(StatusCode::BAD_REQUEST, "Invalid journey route");
        }
    }
    let route = body.get("route").cloned().unwrap_or(Value::Null);
    let route_points = route.as_array().map(|a| a.len()).unwrap_or(0);
    let now_ms = now_unix_ms();
    let mut journey = match create_journey(
        CreateJourney {
            origin_lat: to_number(origin_lat),
            origin_lng: to_number(origin_lng),
            dest_lat: to_number(dest_lat),
            dest_lng: to_number(dest_lng),
            destination_label,
            expected_arrival_at,
            user_name,
            owner_id: Some(user.id.clone()),
            contacts: contacts.clone(),
            route,
        },
        now_ms,
    ) {
        Ok(journey) => journey,
        Err(message) => return err(StatusCode::BAD_REQUEST, &message),
    };
    if !journey_store::save(&state, &journey) {
        return err(
            StatusCode::SERVICE_UNAVAILABLE,
            "Journey store is full of live trips — please try again shortly",
        );
    }
    let journey_id = journey["id"].as_str().unwrap_or("").to_string();
    audit(
        &state,
        "journey.created",
        None,
        Some(&user.id),
        Some(&client_ip(&headers, peer)),
        Some(json!({
            "journeyId": journey_id,
            "contacts": contacts.len(),
            "droppedNonStored": stored.dropped,
        })),
    );
    log_journey_feature_event(
        &state,
        to_number(origin_lat),
        to_number(origin_lng),
        field(&body, "localHour"),
        contacts.len(),
        route_points,
    );
    let eta_ms = journey["expectedArrivalAt"]
        .as_str()
        .and_then(parse_date_ms)
        .unwrap_or(now_ms);
    let overdue_delay_seconds =
        (((eta_ms + CHECKIN_GRACE_MS - now_unix_ms()) as f64) / 1000.0).ceil() as i64;
    let overdue_job = schedule_journey_escalation(
        &state,
        &journey,
        "overdue-escalate",
        overdue_delay_seconds.max(1),
        None,
    )
    .await;
    journey_store::ensure_watch_fields(&mut journey);
    journey["escalation"]["scheduled"]
        .as_array_mut()
        .unwrap()
        .push(overdue_job.clone());
    journey_store::save(&state, &journey);
    let view_base = public_base_url(&state);
    let token = mint_journey_token(state.config.api_secret.as_deref(), &journey_id);
    let view_url = match (view_base.is_empty(), token) {
        (false, Some(token)) => json!(format!("{view_base}/journey/{journey_id}/view?token={token}")),
        _ => Value::Null,
    };
    ok_json(json!({
        "success": true,
        "journey": to_journey_public(&journey, now_unix_ms()),
        "viewUrl": view_url,
        "scheduled": [overdue_job],
    }))
}

async fn load_owned(
    state: &AppState,
    user: &AuthUser,
    id: &str,
) -> Result<Value, Response> {
    let Some(journey) = journey_store::get(state, id).await else {
        return Err(err(StatusCode::NOT_FOUND, "Journey not found"));
    };
    if deny_foreign(user, &journey) {
        return Err(ApiError::forbidden().into_response());
    }
    Ok(journey)
}

async fn get_journey(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
) -> Response {
    match load_owned(&state, &user, &id).await {
        Ok(journey) => ok_json(json!({
            "success": true,
            "journey": to_journey_public(&journey, now_unix_ms()),
        })),
        Err(resp) => resp,
    }
}

async fn post_location(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    headers: HeaderMap,
    peer: PeerIp,
    bytes: Bytes,
) -> Response {
    let body = body_of(&headers, &bytes);
    let (lat, lng) = (field(&body, "lat"), field(&body, "lng"));
    if !is_valid_latitude(lat) || !is_valid_longitude(lng) {
        return err(StatusCode::BAD_REQUEST, "Invalid location data");
    }
    let mut journey = match load_owned(&state, &user, &id).await {
        Ok(journey) => journey,
        Err(resp) => return resp,
    };
    if journey.get("state").and_then(|v| v.as_str()) != Some("active") {
        return err(StatusCode::CONFLICT, "Journey is not active");
    }
    let now_ms = now_unix_ms();
    record_journey_location(&mut journey, to_number(lat), to_number(lng), now_ms);
    journey_store::save(&state, &journey);
    let watch = watch_status(&journey, now_ms);
    let check_in_pending = journey
        .get("checkIn")
        .map(|c| !c.is_null() && c.as_bool() != Some(false))
        .unwrap_or(false);
    if watch.needs_check_in && !check_in_pending {
        let reason = watch.reason.unwrap_or("");
        journey["checkIn"] = new_check_in(reason, now_ms);
        let asked_at = journey["checkIn"]["askedAt"].as_str().unwrap_or("").to_string();
        let checkin_job = schedule_journey_escalation(
            &state,
            &journey,
            "checkin-escalate",
            (CHECKIN_GRACE_MS as f64 / 1000.0).ceil() as i64,
            Some(&asked_at),
        )
        .await;
        journey_store::ensure_watch_fields(&mut journey);
        journey["escalation"]["scheduled"]
            .as_array_mut()
            .unwrap()
            .push(checkin_job);
        journey_store::save(&state, &journey);
        audit(
            &state,
            "journey.checkin_asked",
            None,
            Some(&user.id),
            Some(&client_ip(&headers, peer)),
            Some(json!({ "journeyId": journey["id"].clone(), "reason": reason })),
        );
    }
    ok_json(json!({
        "success": true,
        "journey": to_journey_public(&journey, now_unix_ms()),
    }))
}

async fn finish(
    state: AppState,
    user: AuthUser,
    id: String,
    headers: HeaderMap,
    peer: PeerIp,
    to: &'static str,
    note: &'static str,
    action: &'static str,
) -> Response {
    let mut journey = match load_owned(&state, &user, &id).await {
        Ok(journey) => journey,
        Err(resp) => return resp,
    };
    if journey.get("state").and_then(|v| v.as_str()) != Some("active") {
        return err(StatusCode::CONFLICT, "Journey is not active");
    }
    if transition(&mut journey, to, Some(note), now_unix_ms()).is_err() {
        return err(StatusCode::CONFLICT, "Journey is not active");
    }
    journey_store::save(&state, &journey);
    audit(
        &state,
        action,
        None,
        Some(&user.id),
        Some(&client_ip(&headers, peer)),
        Some(json!({ "journeyId": journey["id"].clone() })),
    );
    ok_json(json!({
        "success": true,
        "journey": to_journey_public(&journey, now_unix_ms()),
    }))
}

async fn arrived(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    headers: HeaderMap,
    peer: PeerIp,
) -> Response {
    finish(state, user, id, headers, peer, "arrived", "traveller arrived", "journey.arrived").await
}

async fn cancel(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    headers: HeaderMap,
    peer: PeerIp,
) -> Response {
    finish(state, user, id, headers, peer, "cancelled", "traveller cancelled", "journey.cancelled").await
}

async fn checkin(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    headers: HeaderMap,
    peer: PeerIp,
    bytes: Bytes,
) -> Response {
    let body = body_of(&headers, &bytes);
    let Some(ok) = body.get("ok").and_then(|v| v.as_bool()) else {
        return err(StatusCode::BAD_REQUEST, "Invalid check-in answer");
    };
    let mut journey = match load_owned(&state, &user, &id).await {
        Ok(journey) => journey,
        Err(resp) => return resp,
    };
    if journey.get("state").and_then(|v| v.as_str()) != Some("active") {
        return err(StatusCode::CONFLICT, "Journey is not active");
    }
    let Some(reason) = journey
        .pointer("/checkIn/reason")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
    else {
        return err(StatusCode::CONFLICT, "No check-in pending");
    };
    let now = now_iso();
    journey["checkIn"] = Value::Null;
    let ip = client_ip(&headers, peer);
    if ok {
        journey["lastOkAt"] = json!(now);
        journey["lastOkReason"] = json!(reason);
        journey_store::save(&state, &journey);
        audit(
            &state,
            "journey.checkin_ok",
            None,
            Some(&user.id),
            Some(&ip),
            Some(json!({ "journeyId": journey["id"].clone(), "reason": reason })),
        );
        return ok_json(json!({
            "success": true,
            "journey": to_journey_public(&journey, now_unix_ms()),
        }));
    }
    journey_store::ensure_watch_fields(&mut journey);
    let contacts = journey["contacts"].as_array().cloned().unwrap_or_default();
    let run = run_journey_escalation(&state, &journey, &reason, &contacts).await;
    let record = json!({
        "kind": "checkin-answer",
        "key": format!("answer:{reason}:{now}"),
        "at": now,
        "reason": reason,
        "sent": run.sent,
        "failed": run.failed,
    });
    journey["escalation"]["runs"].as_array_mut().unwrap().push(record);
    journey_store::save(&state, &journey);
    audit(
        &state,
        "journey.checkin_help",
        None,
        Some(&user.id),
        Some(&ip),
        Some(json!({
            "journeyId": journey["id"].clone(),
            "reason": reason,
            "sent": run.sent,
            "failed": run.failed,
        })),
    );
    ok_json(json!({
        "success": true,
        "journey": to_journey_public(&journey, now_unix_ms()),
        "escalation": { "sent": run.sent, "failed": run.failed },
    }))
}

async fn escalate(
    State(state): State<AppState>,
    headers: HeaderMap,
    peer: PeerIp,
    bytes: Bytes,
) -> Response {
    let body = body_of(&headers, &bytes);
    let journey_id = body.get("journeyId").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let kind = body.get("kind").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let token = body.get("token").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let asked_at = body.get("askedAt").and_then(|v| v.as_str()).map(|s| s.to_string());
    if journey_id.is_empty() || !JOURNEY_ESCALATION_KINDS.contains(&kind.as_str()) {
        return err(StatusCode::BAD_REQUEST, "Invalid journey escalation job");
    }
    let ip = client_ip(&headers, peer);
    let signature = headers.get("upstash-signature").and_then(|v| v.to_str().ok());
    let sig = verify_qstash_signature(&state, signature, &body, "/journey-escalate", &public_base_url(&state));
    if !sig.ok && !sig.skipped {
        audit(
            &state,
            "journey.escalate_denied",
            None,
            None,
            Some(&ip),
            Some(json!({ "journeyId": journey_id, "kind": kind, "reason": sig.reason })),
        );
        return err(StatusCode::UNAUTHORIZED, "Invalid QStash signature");
    }
    if !verify_journey_escalation_token(state.config.api_secret.as_deref(), &journey_id, &kind, &token) {
        audit(
            &state,
            "journey.escalate_denied",
            None,
            None,
            Some(&ip),
            Some(json!({ "journeyId": journey_id, "kind": kind })),
        );
        return err(StatusCode::UNAUTHORIZED, "Invalid escalation token");
    }
    let Some(mut journey) = journey_store::get(&state, &journey_id).await else {
        return err(StatusCode::NOT_FOUND, "Journey not found");
    };
    journey_store::ensure_watch_fields(&mut journey);
    let decision = should_escalate_journey(&journey, &kind, asked_at.as_deref(), now_unix_ms());
    let state_str = journey.get("state").cloned().unwrap_or(Value::Null);
    if !decision.escalate {
        return ok_json(json!({
            "success": true,
            "ignored": true,
            "reason": decision.reason,
            "state": state_str,
        }));
    }
    let key = format!("{kind}:{}", asked_at.as_deref().filter(|a| !a.is_empty()).unwrap_or("eta"));
    let now = now_iso();
    let reservation = json!({
        "kind": kind,
        "key": key,
        "at": now,
        "reason": decision.reason,
        "state": "in-progress",
    });
    let Some(record) = journey_store::try_reserve(&state, &journey, reservation) else {
        return ok_json(json!({
            "success": true,
            "ignored": true,
            "reason": "already-ran",
            "state": state_str,
        }));
    };
    // Contacts ONLY from the stored record (ensure_watch_fields has
    // already coerced a non-array to [], as in Node).
    let contacts = record["contacts"].as_array().cloned().unwrap_or_default();
    let run = run_journey_escalation(&state, &record, &decision.reason, &contacts).await;
    let run_record = json!({
        "kind": kind,
        "key": key,
        "at": now,
        "reason": decision.reason,
        "sent": run.sent,
        "failed": run.failed,
        "receipts": run.receipts,
    });
    let settled = journey_store::settle_run(&state, &record, &key, Some(run_record));
    audit(
        &state,
        "journey.escalate_run",
        None,
        None,
        Some(&ip),
        Some(json!({
            "journeyId": settled["id"].clone(),
            "kind": kind,
            "reason": decision.reason,
            "sent": run.sent,
            "failed": run.failed,
        })),
    );
    ok_json(json!({
        "success": true,
        "journeyId": settled["id"].clone(),
        "state": settled.get("state").cloned().unwrap_or(Value::Null),
        "reason": decision.reason,
        "sent": run.sent,
        "failed": run.failed,
        "escalation": settled.get("escalation").cloned().unwrap_or(Value::Null),
    }))
}

pub fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

async fn load_viewable(
    state: &AppState,
    id: &str,
    query: &Value,
    ip: &str,
) -> Result<Value, Response> {
    let token = query.get("token").and_then(|v| v.as_str()).unwrap_or("");
    if !verify_journey_token(state.config.api_secret.as_deref(), id, token) {
        audit(
            state,
            "journey.view_denied",
            None,
            None,
            Some(ip),
            Some(json!({ "journeyId": id })),
        );
        return Err(err(StatusCode::UNAUTHORIZED, "Invalid or missing view token"));
    }
    let Some(journey) = journey_store::get(state, id).await else {
        return Err(err(StatusCode::NOT_FOUND, "Journey not found"));
    };
    if journey.get("state").and_then(|v| v.as_str()) != Some("active") {
        return Err(err(StatusCode::GONE, "This journey has ended"));
    }
    audit(
        state,
        "journey.view",
        None,
        None,
        Some(ip),
        Some(json!({ "journeyId": id })),
    );
    Ok(journey)
}

pub fn render_journey_page(journey: &Value, now_ms: i64) -> String {
    let view = to_view(journey, now_ms);
    // Node: Number(view.lat) — null becomes 0 (hasFix), as in Node.
    let lat = view["lat"].as_f64().unwrap_or(0.0);
    let lng = view["lng"].as_f64().unwrap_or(0.0);
    let has_fix = lat.is_finite() && lng.is_finite();
    let at = escape_html(
        view["locationAt"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| view["updatedAt"].as_str())
            .unwrap_or(""),
    );
    let state = escape_html(view["state"].as_str().unwrap_or(""));
    let label = escape_html(
        view.pointer("/destination/label")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("Destination"),
    );
    let eta = escape_html(view["expectedArrivalAt"].as_str().unwrap_or(""));
    let overdue = view["overdue"].as_bool().unwrap_or(false);
    let check_in = public_check_in(journey);
    let check_in_line = match check_in.get("reason").and_then(|v| v.as_str()) {
        Some(reason) => format!(
            "<p class=\"overdue\">\u{26a0}\u{fe0f} Check-in asked ({}) \u{2014} the traveller has not answered yet. Try calling them.</p>",
            escape_html(reason)
        ),
        None => String::new(),
    };
    let overdue_line = if overdue {
        "<p class=\"overdue\">⚠️ Overdue — the traveller has not arrived by the expected time. Try calling them.</p>"
    } else {
        ""
    };
    let pin_block = if has_fix {
        let maps_url = format!(
            "https://maps.google.com/?q={}",
            encode_uri_component(&format!("{},{}", js_num_str(lat), js_num_str(lng)))
        );
        let embed_url = format!(
            "https://www.openstreetmap.org/export/embed.html?bbox={}&layer=mapnik&marker={}",
            encode_uri_component(&format!(
                "{},{},{},{}",
                js_num_str(lng - 0.02),
                js_num_str(lat - 0.02),
                js_num_str(lng + 0.02),
                js_num_str(lat + 0.02)
            )),
            encode_uri_component(&format!("{},{}", js_num_str(lat), js_num_str(lng)))
        );
        format!(
            "<p class=\"pin\">📍 {}, {}</p>\n<p><a href=\"{maps_url}\" rel=\"noreferrer\" target=\"_blank\">Open in Google Maps</a></p>\n<iframe title=\"Live journey map\" src=\"{embed_url}\"></iframe>",
            js_num_str(lat),
            js_num_str(lng)
        )
    } else {
        "<p>No location is available for this journey yet.</p>".to_string()
    };
    format!(
        "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<meta http-equiv=\"refresh\" content=\"30\">\n<title>SafeLife live journey</title>\n<style>body{{font-family:system-ui,sans-serif;max-width:640px;margin:2rem auto;padding:0 1rem;color:#111}}h1{{font-size:1.4rem}}.pin{{font-size:1.1rem}}.muted{{color:#555}}.overdue{{color:#b00020;font-weight:700}}iframe{{width:100%;height:320px;border:1px solid #ccc}}</style>\n</head>\n<body>\n<h1>🧭 SafeLife live journey</h1>\n<p>Heading to: <strong>{label}</strong></p>\n<p>Status: <strong>{state}</strong></p>\n<p>Expected arrival: <strong>{eta}</strong></p>\n{overdue_line}\n{check_in_line}\n<p class=\"muted\">Last location update: {at}</p>\n{pin_block}\n<p class=\"muted\">This page refreshes every 30 seconds. If this is an emergency, call the person directly — do not rely on this page alone.</p>\n</body>\n</html>"
    )
}

async fn view_page(
    State(state): State<AppState>,
    Path(id): Path<String>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
    peer: PeerIp,
) -> Response {
    let query = parse_query(query.as_deref());
    let ip = client_ip(&headers, peer);
    let journey = match load_viewable(&state, &id, &query, &ip).await {
        Ok(journey) => journey,
        Err(resp) => return resp,
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header("referrer-policy", "no-referrer")
        .header(
            "content-security-policy",
            "default-src 'none'; style-src 'unsafe-inline'; frame-src https://www.openstreetmap.org; base-uri 'none'",
        )
        .body(axum::body::Body::from(render_journey_page(&journey, now_unix_ms())))
        .unwrap()
}

async fn view_location(
    State(state): State<AppState>,
    Path(id): Path<String>,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
    peer: PeerIp,
) -> Response {
    let query = parse_query(query.as_deref());
    let ip = client_ip(&headers, peer);
    let journey = match load_viewable(&state, &id, &query, &ip).await {
        Ok(journey) => journey,
        Err(resp) => return resp,
    };
    let now_ms = now_unix_ms();
    let view = to_view(&journey, now_ms);
    ok_json(json!({
        "success": true,
        "journeyId": view["id"].clone(),
        "state": view["state"].clone(),
        "destination": view["destination"].clone(),
        "expectedArrivalAt": view["expectedArrivalAt"].clone(),
        "lat": view["lat"].clone(),
        "lng": view["lng"].clone(),
        "locationAt": view["locationAt"].clone(),
        "overdue": view["overdue"].clone(),
        "watch": public_watch(&journey, now_ms),
        "checkIn": public_check_in(&journey),
    }))
}

pub fn router(state: AppState) -> Router {
    let tracking = Router::new()
        .route("/journeys", post(create))
        .route("/journey/{id}", get(get_journey))
        .route("/journey/{id}/location", post(post_location).get(view_location))
        .route("/journey/{id}/arrived", post(arrived))
        .route("/journey/{id}/cancel", post(cancel))
        .route("/journey/{id}/checkin", post(checkin))
        .route("/journey/{id}/view", get(view_page))
        .route_layer(middleware::rate_limit_layer(state.clone(), limits::TRACKING));
    let callback = Router::new()
        .route("/journey-escalate", post(escalate))
        .route_layer(middleware::rate_limit_layer(state.clone(), limits::CALLBACK));
    Router::new().merge(tracking).merge(callback).with_state(state)
}

