//! routes/system.js (rest): GET /version, POST /system/purge-retention
//! (admin), POST /callbacks/purge-retention (QStash signature).
//! `/` and `/health` already live in routes/mod.rs (Unit 1) — same
//! systemLimiter bucket (namespace-keyed store, so buckets merge).

use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use serde_json::Value;

use crate::error::{json_response, ok_json, ApiError};
use crate::middleware::{self, limits, AuthUser};
use crate::routes::{read_body_value, req_ip};
use crate::services::audit::{audit, AuditOpts};
use crate::services::qstash::{public_base_url, verify_qstash_signature};
use crate::services::retention::purge_old_location_data;
use crate::services::validate_system::{js_number, js_stringify};
use crate::state::AppState;

async fn version(State(state): State<AppState>) -> Response {
    // Public force-update contract, exact shape, nothing else.
    ok_json(serde_json::json!({
        "minSupportedVersion": state.config.min_supported_version(),
        "latestVersion": state.config.latest_version(),
    }))
}

/// parseDays: integers 1-3650, default fallback; anything else null.
/// Body values go through JS Number() (strings/bools/arrays coerce).
fn parse_days(v: Option<&Value>, fallback: i64) -> Option<i64> {
    match v {
        None | Some(Value::Null) => Some(fallback),
        Some(Value::String(s)) if s.is_empty() => Some(fallback),
        Some(value) => {
            let n = js_number(value)?;
            if n.fract() == 0.0 && (1.0..=3650.0).contains(&n) {
                Some(n as i64)
            } else {
                None
            }
        }
    }
}

fn days_error() -> Response {
    ApiError::bad_request("alertDays/journeyDays must be integers 1–3650").into_response()
}

async fn purge_response(state: &AppState, alert_days: i64, journey_days: i64) -> (Value, Value) {
    let result =
        purge_old_location_data(state, Some(alert_days as f64), Some(journey_days as f64)).await;
    let result_json = result.to_json();
    let mut body = serde_json::json!({
        "success": true,
        "alertDays": alert_days,
        "journeyDays": journey_days,
    });
    // Node spread: { success, alertDays, journeyDays, ...result }.
    if let (Value::Object(body_map), Value::Object(result_map)) = (&mut body, &result_json) {
        for (k, v) in result_map {
            body_map.insert(k.clone(), v.clone());
        }
    }
    (body, result_json)
}

async fn purge_retention_admin(
    State(state): State<AppState>,
    user: AuthUser,
    req: Request,
) -> Response {
    let ip = req_ip(&req);
    if !state.config.is_admin(&user.id) {
        audit(
            &state,
            "system.purge_denied",
            AuditOpts { user_id: Some(user.id.clone()), ip: Some(ip), ..Default::default() },
        );
        return ApiError::forbidden().into_response();
    }
    let body = read_body_value(req).await;
    let (Some(alert_days), Some(journey_days)) = (
        parse_days(body.get("alertDays"), 90),
        parse_days(body.get("journeyDays"), 90),
    ) else {
        return days_error();
    };
    // Node's lazy-require 503s are unreachable here: the retention
    // module exists. Its purge never throws, so Node's 502 is too.
    let (body, result) = purge_response(&state, alert_days, journey_days).await;
    audit(
        &state,
        "system.purge",
        AuditOpts {
            user_id: Some(user.id.clone()),
            ip: Some(ip),
            meta: Some(serde_json::json!({
                "alertDays": alert_days,
                "journeyDays": journey_days,
                "alertsRounded": result.get("alertsRounded").cloned().unwrap_or(Value::Null),
                "journeysDeleted": result.get("journeysDeleted").cloned().unwrap_or(Value::Null),
            })),
            ..Default::default()
        },
    );
    ok_json(body)
}

async fn purge_retention_callback(State(state): State<AppState>, req: Request) -> Response {
    let ip = req_ip(&req);
    let signature = req
        .headers()
        .get("upstash-signature")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let body = read_body_value(req).await;
    // Auth is the Upstash-Signature alone (no HMAC body token exists
    // for this job; the body carries no ids/contacts/coords, so a
    // forged call can at worst purge already-old rows early).
    let sig = verify_qstash_signature(
        &state,
        signature.as_deref(),
        &js_stringify(&body),
        "/callbacks/purge-retention",
        &public_base_url(&state),
    );
    if !sig.ok && !sig.skipped {
        audit(
            &state,
            "system.purge_denied",
            AuditOpts {
                ip: Some(ip),
                meta: Some(serde_json::json!({ "reason": sig.reason })),
                ..Default::default()
            },
        );
        return json_response(
            StatusCode::UNAUTHORIZED,
            serde_json::json!({ "success": false, "error": "Invalid QStash signature" }),
        );
    }
    // Node code defaults journeyDays to 90 here too (the route comment
    // says 90/30; the code is the contract).
    let (Some(alert_days), Some(journey_days)) = (
        parse_days(body.get("alertDays"), 90),
        parse_days(body.get("journeyDays"), 90),
    ) else {
        return days_error();
    };
    let (body, result) = purge_response(&state, alert_days, journey_days).await;
    audit(
        &state,
        "system.purge",
        AuditOpts {
            ip: Some(ip),
            meta: Some(serde_json::json!({
                "via": "qstash-schedule",
                "alertDays": alert_days,
                "journeyDays": journey_days,
                "alertsRounded": result.get("alertsRounded").cloned().unwrap_or(Value::Null),
                "journeysDeleted": result.get("journeysDeleted").cloned().unwrap_or(Value::Null),
                "memoryAlertsRounded": result.get("memoryAlertsRounded").cloned().unwrap_or(Value::Null),
                "memoryJourneysDeleted": result.get("memoryJourneysDeleted").cloned().unwrap_or(Value::Null),
            })),
            ..Default::default()
        },
    );
    ok_json(body)
}

pub fn router(state: AppState) -> Router {
    let system = Router::new()
        .route("/version", get(version))
        .route("/system/purge-retention", post(purge_retention_admin))
        .route_layer(middleware::rate_limit_layer(state.clone(), limits::SYSTEM));
    let callbacks = Router::new()
        .route("/callbacks/purge-retention", post(purge_retention_callback))
        .route_layer(middleware::rate_limit_layer(state.clone(), limits::CALLBACK));
    Router::new().merge(system).merge(callbacks).with_state(state)
}
