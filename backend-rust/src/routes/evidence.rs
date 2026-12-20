//! routes/evidence.js — chunk registry + vault (D26/D27).
//! Guard matrix: JWT (requireUser) + owner-only (owns) + trackingLimiter
//! (60/min). Validation is strict: the registry is the hash-chain input.
//! Re-registering the same chunk is 200 with the stored row.
//!
//! Owner check loads via alert_store::get (memory first, Postgres
//! second), exactly Node's alertStore.get.

use axum::extract::{Path, Request, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use serde_json::Value;

use crate::error::{json_response, ok_json, ApiError};
use crate::middleware::{self, limits, owns, AuthUser};
use crate::routes::{read_body_value, req_ip};
use crate::services::audit::{audit, AuditOpts};
use crate::services::evidence_store::{self, MAX_CHUNKS_PER_ALERT};
use crate::services::evidence_vault;
use crate::services::validate_system::{finite_number, sanitize_text};
use crate::state::AppState;

const MAX_CHUNK_BYTES: i64 = 25 * 1024 * 1024;

/// loadOwnedAlert: 404 unknown, 403 not yours. Returns the alert id
/// as stored (Node validates the storage path against alert.id).
async fn load_owned_alert(
    state: &AppState,
    user: &AuthUser,
    id: &str,
) -> Result<String, Response> {
    let row = crate::services::alert_store::get(state, id).await;
    let Some(row) = row else {
        return Err(json_response(
            StatusCode::NOT_FOUND,
            serde_json::json!({ "success": false, "error": "Alert not found" }),
        ));
    };
    let owner_id = row.get("ownerId").and_then(Value::as_str);
    if !owns(user, owner_id) {
        return Err(json_response(
            StatusCode::FORBIDDEN,
            serde_json::json!({ "success": false, "error": "Not your alert" }),
        ));
    }
    Ok(row
        .get("id")
        .and_then(Value::as_str)
        .unwrap_or(id)
        .to_string())
}

/// <alertId>/<kind>-NNNN.(m4a|mp4|mov) — re-checked server-side so a
/// crafted path can never point the vault at another alert's folder.
fn is_valid_evidence_path(path: &str, alert_id: &str, kind: &str, index: i64) -> bool {
    if alert_id.is_empty()
        || !alert_id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return false;
    }
    let prefix = format!("{alert_id}/{kind}-{index:04}.");
    let Some(ext) = path.strip_prefix(&prefix) else { return false };
    if kind == "audio" {
        ext == "m4a"
    } else {
        ext == "mp4" || ext == "mov"
    }
}

fn bad(message: &str) -> Response {
    ApiError::bad_request(message).into_response()
}

async fn register_chunk(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
    req: Request,
) -> Response {
    let ip = req_ip(&req);
    let alert_id = match load_owned_alert(&state, &user, &id).await {
        Ok(alert_id) => alert_id,
        Err(res) => return res,
    };
    let body = read_body_value(req).await;
    let kind = body.get("kind").and_then(Value::as_str).unwrap_or("");
    let index = finite_number(body.get("index")).unwrap_or(f64::NAN);
    let storage_path = sanitize_text(body.get("storagePath"), 200);
    let bytes = finite_number(body.get("bytes")).unwrap_or(f64::NAN);
    let mime = body.get("mime").and_then(Value::as_str).unwrap_or("");

    if kind != "audio" && kind != "video" {
        return bad("kind must be audio or video");
    }
    if index.fract() != 0.0 || index < 0.0 || index >= MAX_CHUNKS_PER_ALERT as f64 {
        return bad("index must be an integer in range");
    }
    let index = index as i64;
    if !is_valid_evidence_path(&storage_path, &alert_id, kind, index) {
        return bad("storagePath does not match this alert and chunk");
    }
    if bytes.fract() != 0.0 || bytes < 1.0 || bytes > MAX_CHUNK_BYTES as f64 {
        return bad("bytes must be a positive integer within the chunk cap");
    }
    if !matches!(mime, "audio/mp4" | "video/mp4" | "video/quicktime") {
        return bad("mime is not an evidence type");
    }

    let result = evidence_store::register(
        &state,
        &alert_id,
        kind,
        index,
        &storage_path,
        bytes as i64,
        mime,
    );
    if result.full {
        return json_response(
            StatusCode::TOO_MANY_REQUESTS,
            serde_json::json!({
                "success": false,
                "error": "Evidence registry is full for this alert"
            }),
        );
    }
    let chunk = result.chunk.expect("chunk present when not full");
    if result.created {
        audit(
            &state,
            "evidence.chunk.registered",
            AuditOpts {
                user_id: Some(user.id.clone()),
                ip: Some(ip),
                meta: Some(serde_json::json!({
                    "alertId": alert_id, "kind": kind, "index": index, "bytes": bytes as i64
                })),
                ..Default::default()
            },
        );
    }
    ok_json(serde_json::json!({
        "success": true,
        "created": result.created,
        "chunk": chunk.to_public(),
    }))
}

async fn list_chunks(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
) -> Response {
    let alert_id = match load_owned_alert(&state, &user, &id).await {
        Ok(alert_id) => alert_id,
        Err(res) => return res,
    };
    ok_json(serde_json::json!({
        "success": true,
        "chunks": evidence_store::list(&state, &alert_id).await,
    }))
}

async fn vault(State(state): State<AppState>, user: AuthUser, Path(id): Path<String>) -> Response {
    let alert_id = match load_owned_alert(&state, &user, &id).await {
        Ok(alert_id) => alert_id,
        Err(res) => return res,
    };
    ok_json(serde_json::json!({
        "success": true,
        "vault": evidence_vault::verify_alert(&state, &alert_id).await,
    }))
}

async fn vault_export(
    State(state): State<AppState>,
    user: AuthUser,
    Path(id): Path<String>,
) -> Response {
    let alert_id = match load_owned_alert(&state, &user, &id).await {
        Ok(alert_id) => alert_id,
        Err(res) => return res,
    };
    let vault = evidence_vault::verify_alert(&state, &alert_id).await;
    ok_json(serde_json::json!({
        "success": true,
        "proof": evidence_vault::build_proof(&vault),
    }))
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/alert/{id}/evidence/chunks", post(register_chunk).get(list_chunks))
        .route("/alert/{id}/evidence/vault", get(vault))
        .route("/alert/{id}/evidence/vault/export", get(vault_export))
        .route_layer(middleware::rate_limit_layer(state.clone(), limits::TRACKING))
        .with_state(state)
}
