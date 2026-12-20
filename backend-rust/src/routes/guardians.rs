//! Port of Backend/routes/guardians.js — 8 endpoints. Guard matrix:
//! trackingLimiter + requireUser (SOS gate), except request-code
//! (phoneCodeLimiter -> codeLimiter) and verify (phoneCodeLimiter ->
//! trackingLimiter). The stacked pair runs in one local middleware
//! so Node's order (and first-limiter headers) holds exactly; the
//! phone-code key needs the body, which the scaffold's keyed layer
//! cannot see.

use std::net::SocketAddr;

use axum::body::Bytes;
use axum::extract::{ConnectInfo, Path, RawQuery, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Map, Value};

use crate::error::{json_response, ok_json, ApiError};
use crate::middleware::{self, limits, AuthUser, RateDecision, RateLimitSpec};
use crate::services::guardian::{
    create_guardian, issue_code, set_available, to_public, verify_code, GUARDIAN_ROLES,
};
use crate::services::guardian_match::{
    find_nearby_guardians, record_guardian_location, DEFAULT_LIMIT, DEFAULT_RADIUS_KM,
    MAX_LIMIT, MAX_RADIUS_KM, MIN_RADIUS_KM,
};
use crate::services::guardian_store::{self, SaveOutcome};
use crate::services::jsutil::{
    is_valid_latitude, is_valid_longitude, js_len, js_number_value, num, parse_body, parse_query,
    normalize_numbers, sanitize_text, to_number, PeerIp,
};
use crate::services::local_channels::{send_sms, sms_configured};
use crate::services::local_platform::{
    audit, find_alerts_for_guardian, get_alert, guardian_alert_messages, normalize_phone,
    record_strike, verify_turnstile,
};
use crate::state::AppState;
use crate::time::{now_iso, now_unix_ms};

fn err(status: StatusCode, message: &str) -> Response {
    ApiError::new(status, message).into_response()
}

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

fn api_key(headers: &HeaderMap) -> Option<&str> {
    headers.get("x-api-key").and_then(|v| v.to_str().ok())
}

// --- stacked phoneCodeLimiter -> second limiter (Node order) ---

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

fn too_many(first_spec: &RateLimitSpec, first: &RateDecision, blocked: &RateDecision) -> Response {
    let mut res = json_response(
        StatusCode::TOO_MANY_REQUESTS,
        json!({
            "success": false,
            "error": "Too many requests — please try again shortly."
        }),
    );
    res.headers_mut().insert(
        header::RETRY_AFTER,
        HeaderValue::from_str(&blocked.reset_secs.to_string()).unwrap(),
    );
    apply_rate_headers(&mut res, first_spec, first);
    res
}

fn percent_decode_segment(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(hi), Some(lo)) = (hi, lo) {
                out.push((hi * 16 + lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// phoneCodeLimiter key: normalized body phone, else guardian id
/// (path param), else per-IP invalid bucket.
fn phone_code_key(body: &Value, path: &str, ip: &str) -> String {
    let phone = body
        .get("phone")
        .and_then(|v| v.as_str())
        .map(normalize_phone)
        .unwrap_or_default();
    if !phone.is_empty() {
        return format!("phone:{phone}");
    }
    let mut segments = path.split('/').filter(|s| !s.is_empty());
    if segments.next() == Some("guardians") {
        if let Some(id) = segments.next() {
            let id = percent_decode_segment(id);
            if !id.is_empty() {
                return format!("guardian:{id}");
            }
        }
    }
    format!("phone:invalid:{ip}")
}

fn stacked_layer(
    state: AppState,
    second: RateLimitSpec,
) -> axum::middleware::FromFnLayer<
    impl Fn(State<AppState>, Request, Next) -> std::pin::Pin<Box<dyn std::future::Future<Output = Response> + Send>>
        + Clone,
    AppState,
    (State<AppState>, Request),
> {
    axum::middleware::from_fn_with_state(
        state,
        move |State(state): State<AppState>, req: Request, next: Next| {
            Box::pin(async move {
                let (parts, body) = req.into_parts();
                let bytes = axum::body::to_bytes(body, usize::MAX)
                    .await
                    .unwrap_or_default();
                let ip = middleware::client_ip(
                    &parts.headers,
                    parts.extensions.get::<ConnectInfo<SocketAddr>>().map(|c| c.0),
                );
                let parsed = body_of(&parts.headers, &bytes);
                let key = phone_code_key(&parsed, parts.uri.path(), &ip);
                let first = state.rate_limiter.hit(&limits::PHONE_CODE, &key);
                if !first.allowed {
                    return too_many(&limits::PHONE_CODE, &first, &first);
                }
                let second_decision = state.rate_limiter.hit(&second, &ip);
                if !second_decision.allowed {
                    return too_many(&limits::PHONE_CODE, &first, &second_decision);
                }
                let req = Request::from_parts(parts, axum::body::Body::from(bytes));
                let mut res = next.run(req).await;
                apply_rate_headers(&mut res, &limits::PHONE_CODE, &first);
                res
            }) as std::pin::Pin<Box<dyn std::future::Future<Output = Response> + Send>>
        },
    )
}

fn clamp_number(v: Option<&Value>, fallback: f64, min: f64, max: f64, integer: bool) -> f64 {
    let mut n = v.map(js_number_value).unwrap_or(f64::NAN);
    if !n.is_finite() {
        return fallback;
    }
    if integer {
        n = n.floor();
    }
    n.clamp(min, max)
}

async fn load_guardian(
    state: &AppState,
    user: &AuthUser,
    id: &str,
) -> Result<Value, Response> {
    let Some(guardian) = guardian_store::get(state, id).await else {
        return Err(err(StatusCode::NOT_FOUND, "Guardian not found"));
    };
    if !middleware::owns(user, guardian.get("userId").and_then(|v| v.as_str())) {
        return Err(ApiError::forbidden().into_response());
    }
    Ok(guardian)
}

async fn register(
    State(state): State<AppState>,
    user: AuthUser,
    headers: HeaderMap,
    peer: PeerIp,
    bytes: Bytes,
) -> Response {
    let body = body_of(&headers, &bytes);
    let user_id = user.id.clone();
    let name = sanitize_text(field(&body, "name"), 100);
    let phone = body
        .get("phone")
        .and_then(|v| v.as_str())
        .map(normalize_phone)
        .unwrap_or_default();
    let role = body.get("role").and_then(|v| v.as_str()).unwrap_or("").to_string();
    if user_id.is_empty() || js_len(&user_id) > 128 {
        return err(StatusCode::BAD_REQUEST, "Invalid guardian user");
    }
    if name.is_empty() {
        return err(StatusCode::BAD_REQUEST, "Invalid guardian name");
    }
    if phone.is_empty() {
        return err(StatusCode::BAD_REQUEST, "Invalid phone number");
    }
    if !GUARDIAN_ROLES.contains(&role.as_str()) {
        return err(StatusCode::BAD_REQUEST, "Invalid guardian role");
    }
    let ip = client_ip(&headers, peer);
    if let Some(mut existing) = guardian_store::get_by_phone(&state, &phone).await {
        if existing.get("userId").and_then(|v| v.as_str()) != Some(user_id.as_str()) {
            audit(
                &state,
                "guardian.register_denied",
                api_key(&headers),
                None,
                Some(&ip),
                Some(json!({ "guardianId": existing["id"].clone() })),
            );
            return err(
                StatusCode::BAD_REQUEST,
                "Could not register this guardian — please check the details and try again",
            );
        }
        existing["name"] = json!(name);
        existing["role"] = json!(role);
        existing["updatedAt"] = json!(now_iso());
        guardian_store::save(&state, &existing);
        audit(
            &state,
            "guardian.registered",
            api_key(&headers),
            None,
            Some(&ip),
            Some(json!({ "guardianId": existing["id"].clone(), "deduped": true })),
        );
        return ok_json(json!({ "success": true, "guardian": to_public(&existing) }));
    }
    let guardian = match create_guardian(&user_id, &name, &phone, &role, now_unix_ms()) {
        Ok(guardian) => guardian,
        Err(message) => return err(StatusCode::BAD_REQUEST, &message),
    };
    if !guardian_store::save(&state, &guardian) {
        return err(
            StatusCode::SERVICE_UNAVAILABLE,
            "Guardian store is full of verified guardians — please try again shortly",
        );
    }
    audit(
        &state,
        "guardian.registered",
        api_key(&headers),
        None,
        Some(&ip),
        Some(json!({ "guardianId": guardian["id"].clone() })),
    );
    ok_json(json!({ "success": true, "guardian": to_public(&guardian) }))
}

async fn request_code(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    headers: HeaderMap,
    peer: PeerIp,
    bytes: Bytes,
) -> Response {
    let body = body_of(&headers, &bytes);
    let mut guardian = match load_guardian(&state, &user, &id).await {
        Ok(guardian) => guardian,
        Err(resp) => return resp,
    };
    let ip = client_ip(&headers, peer);
    let guardian_id = guardian["id"].clone();
    if guardian.get("state").and_then(|v| v.as_str()) == Some("verified") {
        return err(StatusCode::CONFLICT, "Guardian is already verified");
    }
    if !sms_configured(&state) {
        audit(
            &state,
            "guardian.code_denied",
            api_key(&headers),
            None,
            Some(&ip),
            Some(json!({ "guardianId": guardian_id, "reason": "channel-not-configured" })),
        );
        return json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({
                "success": false,
                "sent": false,
                "reason": "channel-not-configured",
                "error": "SMS verification is not configured yet — the code cannot be sent",
            }),
        );
    }
    let turnstile_token = body.get("turnstileToken").and_then(|v| v.as_str());
    if !verify_turnstile(&state, turnstile_token).await {
        audit(
            &state,
            "guardian.code_denied",
            api_key(&headers),
            None,
            Some(&ip),
            Some(json!({ "guardianId": guardian_id, "reason": "turnstile" })),
        );
        return err(
            StatusCode::BAD_REQUEST,
            "Human verification failed — please try again",
        );
    }
    let code = match issue_code(&mut guardian, now_unix_ms()) {
        Ok(code) => code,
        Err(_) => {
            // R1b: per-phone ledger refusal answers the SAME success.
            audit(
                &state,
                "guardian.code_denied",
                api_key(&headers),
                None,
                Some(&ip),
                Some(json!({ "guardianId": guardian_id, "reason": "per-phone-cap" })),
            );
            return ok_json(json!({ "success": true, "sent": true }));
        }
    };
    match guardian_store::save_awaited(&state, &guardian).await {
        SaveOutcome::Full => {
            return json_response(
                StatusCode::SERVICE_UNAVAILABLE,
                json!({
                    "success": false,
                    "sent": false,
                    "error": "Guardian store is full — please try again shortly",
                }),
            );
        }
        SaveOutcome::MirrorFailed(reason) => {
            println!("❌ guardian code mirror save failed ({reason}) — code NOT sent");
            return json_response(
                StatusCode::BAD_GATEWAY,
                json!({
                    "success": false,
                    "sent": false,
                    "error": "The verification code could not be saved — please try again",
                }),
            );
        }
        SaveOutcome::NotConfigured | SaveOutcome::MirrorOk => {}
    }
    let phone = guardian.get("phone").and_then(|v| v.as_str()).unwrap_or("");
    let sent = send_sms(
        &state,
        phone,
        &format!(
            "SafeLife verification code: {code}. It expires in 10 minutes. If you did not ask for this, ignore it."
        ),
    )
    .await;
    audit(
        &state,
        "guardian.code_requested",
        api_key(&headers),
        None,
        Some(&ip),
        Some(json!({ "guardianId": guardian_id, "sent": sent.sent })),
    );
    if sent.sent == 0 {
        return json_response(
            StatusCode::BAD_GATEWAY,
            json!({
                "success": false,
                "sent": false,
                "reason": sent.reason.unwrap_or_else(|| "sms-failed".into()),
                "error": "The verification code could not be sent — please try again",
            }),
        );
    }
    ok_json(json!({ "success": true, "sent": true }))
}

async fn verify(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    headers: HeaderMap,
    peer: PeerIp,
    bytes: Bytes,
) -> Response {
    let body = body_of(&headers, &bytes);
    let mut guardian = match load_guardian(&state, &user, &id).await {
        Ok(guardian) => guardian,
        Err(resp) => return resp,
    };
    let ip = client_ip(&headers, peer);
    let guardian_id = guardian["id"].clone();
    let code = body.get("code").and_then(|v| v.as_str()).unwrap_or("");
    if code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit()) {
        return err(StatusCode::BAD_REQUEST, "Invalid verification code");
    }
    const VERIFY_FAILED: &str = "Invalid or expired code";
    let old_verification = guardian.get("verification").cloned().unwrap_or(Value::Null);
    let old_state = guardian.get("state").cloned().unwrap_or(Value::Null);
    let old_verified_at = guardian.get("verifiedAt").cloned().unwrap_or(Value::Null);
    if let Err(message) = verify_code(&mut guardian, code, now_unix_ms()) {
        guardian_store::save(&state, &guardian);
        if message.contains("Too many attempts") {
            record_strike(&format!("ip:{ip}"), "code-brute-force", now_unix_ms());
        }
        audit(
            &state,
            "guardian.verify_denied",
            api_key(&headers),
            None,
            Some(&ip),
            Some(json!({ "guardianId": guardian_id })),
        );
        return err(StatusCode::BAD_REQUEST, VERIFY_FAILED);
    }
    if let Some(old_hash) = old_verification.get("hash").and_then(|v| v.as_str()) {
        let attempts = old_verification.get("attempts").and_then(|v| v.as_i64()).unwrap_or(0);
        let (ok, consumed, reason) =
            guardian_store::consume_code(&state, &id, old_hash, attempts).await;
        if ok && !consumed {
            guardian["verification"] = old_verification;
            guardian["state"] = old_state;
            guardian["verifiedAt"] = old_verified_at;
            audit(
                &state,
                "guardian.verify_denied",
                api_key(&headers),
                None,
                Some(&ip),
                Some(json!({ "guardianId": guardian_id })),
            );
            return err(StatusCode::BAD_REQUEST, VERIFY_FAILED);
        }
        if !ok && reason.as_deref() != Some("not_configured") {
            println!(
                "❌ guardian code atomic consume failed ({}) — continuing with mirror save",
                reason.unwrap_or_default()
            );
        }
    }
    if let SaveOutcome::MirrorFailed(reason) =
        guardian_store::save_awaited(&state, &guardian).await
    {
        println!("❌ guardian mirror save failed ({reason}) — retrying once");
        if let SaveOutcome::MirrorFailed(reason) =
            guardian_store::save_awaited(&state, &guardian).await
        {
            println!("❌ guardian mirror save failed again ({reason}) — verified state is memory-only on this instance");
        }
    }
    audit(
        &state,
        "guardian.verified",
        api_key(&headers),
        None,
        Some(&ip),
        Some(json!({ "guardianId": guardian_id })),
    );
    ok_json(json!({ "success": true, "guardian": to_public(&guardian) }))
}

async fn availability(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    headers: HeaderMap,
    peer: PeerIp,
    bytes: Bytes,
) -> Response {
    let body = body_of(&headers, &bytes);
    let mut guardian = match load_guardian(&state, &user, &id).await {
        Ok(guardian) => guardian,
        Err(resp) => return resp,
    };
    let Some(available) = body.get("available").and_then(|v| v.as_bool()) else {
        return err(StatusCode::BAD_REQUEST, "Invalid availability value");
    };
    if let Err(message) = set_available(&mut guardian, available, now_unix_ms()) {
        return err(StatusCode::CONFLICT, &message);
    }
    guardian_store::save(&state, &guardian);
    audit(
        &state,
        "guardian.availability",
        api_key(&headers),
        None,
        Some(&client_ip(&headers, peer)),
        Some(json!({ "guardianId": guardian["id"].clone(), "available": available })),
    );
    ok_json(json!({ "success": true, "guardian": to_public(&guardian) }))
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
    let guardian = match load_guardian(&state, &user, &id).await {
        Ok(guardian) => guardian,
        Err(resp) => return resp,
    };
    let (lat, lng) = (field(&body, "lat"), field(&body, "lng"));
    if !is_valid_latitude(lat) || !is_valid_longitude(lng) {
        return err(StatusCode::BAD_REQUEST, "Invalid location data");
    }
    if guardian.get("state").and_then(|v| v.as_str()) != Some("verified") {
        return err(
            StatusCode::CONFLICT,
            "Guardian must be verified before sharing location",
        );
    }
    let pin = match record_guardian_location(
        &state,
        &id,
        to_number(lat),
        to_number(lng),
        now_unix_ms(),
    )
    .await
    {
        Ok(pin) => pin,
        Err(_) => return err(StatusCode::BAD_REQUEST, "Invalid location data"),
    };
    audit(
        &state,
        "guardian.location",
        api_key(&headers),
        None,
        Some(&client_ip(&headers, peer)),
        Some(json!({ "guardianId": guardian["id"].clone() })),
    );
    ok_json(json!({
        "success": true,
        "guardian": to_public(&guardian),
        "locationUpdatedAt": pin["updatedAt"].clone(),
    }))
}

async fn nearby(
    State(state): State<AppState>,
    user: AuthUser,
    RawQuery(query): RawQuery,
) -> Response {
    let query = parse_query(query.as_deref());
    let alert_id = query
        .get("alertId")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    if alert_id.is_empty() {
        return err(
            StatusCode::BAD_REQUEST,
            "An active SOS alert is required — pass alertId",
        );
    }
    let alert = get_alert(&state, &alert_id).await;
    let usable = alert.as_ref().map(|alert| {
        alert.get("ownerId").and_then(|v| v.as_str()) == Some(user.id.as_str())
            && alert.get("state").and_then(|v| v.as_str()) != Some("closed")
            && is_valid_latitude(field(alert, "lat"))
            && is_valid_longitude(field(alert, "lng"))
    });
    if usable != Some(true) {
        return err(StatusCode::NOT_FOUND, "Alert not found or not active");
    }
    let alert = alert.unwrap();
    let radius_km = clamp_number(
        query.get("radiusKm"),
        DEFAULT_RADIUS_KM,
        MIN_RADIUS_KM,
        MAX_RADIUS_KM,
        false,
    );
    let limit = clamp_number(query.get("limit"), DEFAULT_LIMIT, 1.0, MAX_LIMIT, true);
    let guardians = find_nearby_guardians(
        &state,
        to_number(field(&alert, "lat")),
        to_number(field(&alert, "lng")),
        radius_km,
        limit,
        now_unix_ms(),
    )
    .await
    .unwrap_or_default();
    let count = guardians.len();
    ok_json(json!({
        "success": true,
        "guardians": guardians,
        "radiusKm": num(radius_km),
        "limit": num(limit),
        "count": count,
    }))
}

async fn my_alerts(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    RawQuery(query): RawQuery,
) -> Response {
    let query = parse_query(query.as_deref());
    let Some(guardian) = guardian_store::get(&state, &id).await else {
        return err(StatusCode::NOT_FOUND, "Guardian not found");
    };
    if !middleware::owns(&user, guardian.get("userId").and_then(|v| v.as_str())) {
        return ApiError::forbidden().into_response();
    }
    let limit = clamp_number(query.get("limit"), 20.0, 1.0, 50.0, true);
    let guardian_id = guardian["id"].as_str().unwrap_or("").to_string();
    let alerts: Vec<Value> = find_alerts_for_guardian(&state, &guardian_id)
        .await
        .into_iter()
        .take(limit as usize)
        .map(|alert| {
            let guardians = alert.get("guardians").cloned().unwrap_or(Value::Null);
            let response = guardians
                .get("responses")
                .and_then(|r| r.get(&guardian_id))
                .cloned()
                .unwrap_or(Value::Null);
            let mut item = Map::new();
            item.insert("alertId".into(), alert["id"].clone());
            item.insert("state".into(), alert["state"].clone());
            item.insert("lat".into(), normalize_numbers(alert.get("lat").unwrap_or(&Value::Null)));
            item.insert("lng".into(), normalize_numbers(alert.get("lng").unwrap_or(&Value::Null)));
            item.insert(
                "locationAt".into(),
                alert.get("locationAt").cloned().unwrap_or(Value::Null),
            );
            // Node drops undefined response fields from JSON.
            for (out_key, in_key) in [
                ("responseState", "state"),
                ("distanceKm", "distanceKm"),
                ("score", "score"),
                ("notifiedAt", "notifiedAt"),
                ("respondedAt", "respondedAt"),
            ] {
                if let Some(v) = response.get(in_key) {
                    item.insert(out_key.into(), normalize_numbers(v));
                }
            }
            item.insert("messages".into(), guardian_alert_messages(&guardians));
            Value::Object(item)
        })
        .collect();
    ok_json(json!({
        "success": true,
        "guardianId": guardian["id"].clone(),
        "alerts": alerts,
        "limit": num(limit),
    }))
}

async fn get_guardian(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
) -> Response {
    match load_guardian(&state, &user, &id).await {
        Ok(guardian) => ok_json(json!({ "success": true, "guardian": to_public(&guardian) })),
        Err(resp) => resp,
    }
}

pub fn router(state: AppState) -> Router {
    let tracking = Router::new()
        .route("/guardians", post(register))
        .route("/guardians/{id}/availability", post(availability))
        .route("/guardians/{id}/location", post(post_location))
        .route("/guardians/nearby", get(nearby))
        .route("/guardians/{id}/alerts", get(my_alerts))
        .route("/guardian/{id}", get(get_guardian))
        .route_layer(middleware::rate_limit_layer(state.clone(), limits::TRACKING));
    let request_code = Router::new()
        .route("/guardians/{id}/request-code", post(request_code))
        .route_layer(stacked_layer(state.clone(), limits::CODE));
    let verify_route = Router::new()
        .route("/guardians/{id}/verify", post(verify))
        .route_layer(stacked_layer(state.clone(), limits::TRACKING));
    Router::new()
        .merge(tracking)
        .merge(request_code)
        .merge(verify_route)
        .with_state(state)
}
