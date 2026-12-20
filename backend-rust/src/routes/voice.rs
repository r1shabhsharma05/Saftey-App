//! routes/voice.js — thin HTTP seam over services/voice.js (Gnani).
//! JWT-only + voiceLimiter (10/min/IP) + per-account daily Gnani quota
//! (50/day, checked BEFORE the provider call and before validation).
//! Reason -> HTTP: channel-not-configured 503; empty-content /
//! invalid-audio / unsupported-* / audio-too-large 400; rest 502.
//!
//! Parity note: Node's countIfSpent is only reached on success (the
//! failure branch returns first), so a provider-rejected call does NOT
//! count against the quota despite the route comment. Replicated.

use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::Router;

use crate::error::{json_response, ok_json, ApiError};
use crate::middleware::{self, limits, AuthUser};
use crate::routes::{content_type, query_param, read_body_value, req_ip};
use crate::services::voice::{
    check_gnani_quota, gnani_quota_key, record_gnani_call, synthesize_speech, transcribe_audio,
    SynthesizeResult, TranscribeResult, MAX_AUDIO_BYTES,
};
use crate::state::AppState;

fn failure_status(reason: &str) -> StatusCode {
    match reason {
        "channel-not-configured" => StatusCode::SERVICE_UNAVAILABLE,
        "empty-content" | "invalid-audio" | "unsupported-audio-format" | "audio-too-large"
        | "unsupported-voice" | "unsupported-language" => StatusCode::BAD_REQUEST,
        _ => StatusCode::BAD_GATEWAY,
    }
}

fn failure(reason: &str) -> Response {
    json_response(
        failure_status(reason),
        serde_json::json!({
            "success": false,
            "error": if reason == "channel-not-configured" {
                "Voice not configured — GNANI_API_KEY is not set"
            } else {
                reason
            },
        }),
    )
}

/// Returns the quota key, or the 429 response when exhausted.
async fn check_quota(state: &AppState, user: &AuthUser, ip: &str) -> Result<String, Response> {
    let key = gnani_quota_key(Some(&user.id), Some(ip));
    if check_gnani_quota(state, &key).await.allowed {
        Ok(key)
    } else {
        Err(json_response(
            StatusCode::TOO_MANY_REQUESTS,
            serde_json::json!({
                "success": false,
                "error": "Daily voice quota reached — please try again tomorrow"
            }),
        ))
    }
}

async fn synthesize(State(state): State<AppState>, user: AuthUser, req: Request) -> Response {
    let ip = req_ip(&req);
    let quota_key = match check_quota(&state, &user, &ip).await {
        Ok(key) => key,
        Err(res) => return res,
    };
    let body = read_body_value(req).await;
    let text = body.get("text").and_then(|v| v.as_str()).unwrap_or("");
    match synthesize_speech(&state, text, body.get("voice"), body.get("language")).await {
        SynthesizeResult::Err(reason) => failure(reason),
        SynthesizeResult::Ok { audio, content_type } => {
            record_gnani_call(&state, &quota_key).await;
            Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, content_type)
                .header(header::CONTENT_LENGTH, audio.len())
                .body(Body::from(audio))
                .unwrap()
        }
    }
}

async fn transcribe(State(state): State<AppState>, user: AuthUser, req: Request) -> Response {
    let ip = req_ip(&req);
    let query = req.uri().query().unwrap_or("").to_string();
    // express.raw({limit:"2mb", type:["audio/*","application/octet-stream"]})
    // runs after auth, before the handler: oversized raw body is a 413
    // "Invalid request" before the quota check; a non-matching content
    // type leaves req.body = {} and the handler sees no audio.
    let ct = content_type(req.headers());
    let is_raw = ct.starts_with("audio/") || ct == "application/octet-stream";
    let audio: Vec<u8> = if is_raw {
        let (_, body) = req.into_parts();
        match axum::body::to_bytes(body, MAX_AUDIO_BYTES + 1).await {
            Ok(bytes) if bytes.len() <= MAX_AUDIO_BYTES => bytes.to_vec(),
            _ => return ApiError::invalid_request(StatusCode::PAYLOAD_TOO_LARGE).into_response(),
        }
    } else {
        Vec::new()
    };
    let quota_key = match check_quota(&state, &user, &ip).await {
        Ok(key) => key,
        Err(res) => return res,
    };
    // Query values: string only (repeated param = array in Node -> undefined).
    let filename = query_param(&query, "filename");
    let language_code = query_param(&query, "languageCode");
    match transcribe_audio(&state, &audio, filename.as_deref(), language_code.as_deref()).await {
        TranscribeResult::Err(reason) => failure(reason),
        TranscribeResult::Ok { transcript, language_code } => {
            record_gnani_call(&state, &quota_key).await;
            ok_json(serde_json::json!({
                "success": true,
                "transcript": transcript,
                "languageCode": language_code,
            }))
        }
    }
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/voice/synthesize", post(synthesize))
        .route("/voice/transcribe", post(transcribe))
        .route_layer(middleware::rate_limit_layer(state.clone(), limits::VOICE))
        .with_state(state)
}
