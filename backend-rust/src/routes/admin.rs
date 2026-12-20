//! routes/admin.js — GET /admin/audit: recent audit events, newest
//! first. JWT + ADMIN_USER_IDS allowlist (unset = nobody, 403). Every
//! read is itself audited. Supabase unconfigured = honest 503 (the
//! trail lives only on stdout); read failure = 502 generic.

use axum::extract::{Request, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::Router;
use serde_json::Value;

use crate::error::{json_response, ok_json, ApiError};
use crate::middleware::{self, limits, AuthUser};
use crate::routes::{query_values, req_ip};
use crate::services::audit::{audit, AuditOpts};
use crate::services::validate_system::js_number;
use crate::state::AppState;

async fn audit_read(State(state): State<AppState>, user: AuthUser, req: Request) -> Response {
    let ip = req_ip(&req);
    let query = req.uri().query().unwrap_or("").to_string();
    if !state.config.is_admin(&user.id) {
        audit(
            &state,
            "admin.audit_denied",
            AuditOpts {
                user_id: Some(user.id.clone()),
                ip: Some(ip),
                meta: Some(serde_json::json!({ "userId": user.id })),
                ..Default::default()
            },
        );
        return ApiError::forbidden().into_response();
    }
    if !state.supabase.db_configured() {
        return json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            serde_json::json!({
                "success": false,
                "error": "Audit store not configured — audit events are only on stdout"
            }),
        );
    }
    // req.query.limit: string, array (repeated), or undefined. Node
    // dbListRecent: +limit, finite -> floor clamp 1..100, else 50.
    let limit_values = query_values(&query, "limit");
    let limit_value: Option<Value> = match limit_values.len() {
        0 => None,
        1 => Some(Value::String(limit_values[0].clone())),
        _ => Some(Value::Array(
            limit_values.iter().map(|s| Value::String(s.clone())).collect(),
        )),
    };
    let n = match &limit_value {
        None => 50,
        Some(v) => match js_number(v) {
            Some(f) if f.is_finite() => (f.floor() as i64).clamp(1, 100),
            _ => 50,
        },
    };
    match state.supabase.list_recent("audit_events", Some(n)).await {
        Err(reason) => {
            eprintln!("❌ Audit read failed: {reason}");
            audit(
                &state,
                "admin.audit_read_failed",
                AuditOpts {
                    user_id: Some(user.id.clone()),
                    ip: Some(ip),
                    meta: Some(serde_json::json!({ "reason": reason })),
                    ..Default::default()
                },
            );
            json_response(
                StatusCode::BAD_GATEWAY,
                serde_json::json!({
                    "success": false,
                    "error": "Audit read failed — please try again"
                }),
            )
        }
        Ok(rows) => {
            // meta { limit: req.query.limit } — undefined drops in Node.
            let meta = limit_value.map(|limit| serde_json::json!({ "limit": limit }));
            audit(
                &state,
                "admin.audit_read",
                AuditOpts {
                    user_id: Some(user.id.clone()),
                    ip: Some(ip),
                    meta,
                    ..Default::default()
                },
            );
            ok_json(serde_json::json!({
                "success": true,
                "source": "postgres",
                "events": rows,
            }))
        }
    }
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/admin/audit", get(audit_read))
        .route_layer(middleware::rate_limit_layer(state.clone(), limits::TRACKING))
        .with_state(state)
}
