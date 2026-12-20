//! LOCAL DUPLICATE of Backend/services/qstash.js (coordinator
//! dedupe — journeys unit needs the same primitive).
//! publishDelayed: POST qstash.upstash.io/v2/publish/<url>, delay +
//! dedup headers, destination allowlisted to our own public origin.
//! verifyQstashSignature: HS256 JWT (iss=Upstash, sub=callback URL,
//! exp/nbf ±30s, body=base64url(sha256(re-serialized body))) against
//! current/next signing keys; skipped (loud once) when keys unset.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde_json::Value;

use super::crypto::{base64_decode, base64url_encode, hmac_sha256, sha256, timing_safe_eq};
use crate::state::AppState;

pub fn qstash_configured(state: &AppState) -> bool {
    state.config.qstash_token.is_some()
}

fn allowed_origins(state: &AppState) -> Vec<String> {
    let mut origins = Vec::new();
    if let Some(explicit) = state.config.public_base_url.as_deref() {
        let explicit = explicit.strip_suffix('/').unwrap_or(explicit);
        if !explicit.is_empty() {
            origins.push(explicit.to_string());
        }
    }
    if let Some(vercel) = state.config.vercel_url.as_deref().filter(|v| !v.is_empty()) {
        origins.push(format!("https://{vercel}"));
    }
    origins
}

fn origin_of(url: &str) -> Option<String> {
    let scheme_end = url.find("://")? + 3;
    let rest = &url[scheme_end..];
    let host_end = rest.find('/').unwrap_or(rest.len());
    Some(url[..scheme_end + host_end].to_string())
}

pub struct PublishResult {
    pub queued: bool,
    pub reason: Option<String>,
    pub message_id: Option<Value>,
}

pub async fn publish_delayed(
    state: &AppState,
    url: &str,
    body: Value,
    delay_seconds: i64,
    deduplication_id: Option<&str>,
) -> PublishResult {
    let fail = |reason: &str| PublishResult {
        queued: false,
        reason: Some(reason.into()),
        message_id: None,
    };
    let Some(token) = state.config.qstash_token.clone() else {
        return fail("not-configured");
    };
    // Node throws TypeError on bad url/delay; our callers always pass
    // valid values, so a refused job is the honest equivalent.
    if !(url.starts_with("http://") || url.starts_with("https://")) || delay_seconds <= 0 {
        return fail("invalid-job");
    }
    let Some(origin) = origin_of(url) else {
        return fail("invalid-job");
    };
    if !allowed_origins(state).contains(&origin) {
        return fail("destination-not-allowed");
    }
    let mut req = state
        .http
        .post(format!("https://qstash.upstash.io/v2/publish/{url}"))
        .timeout(Duration::from_secs(10))
        .bearer_auth(&token)
        .header("Upstash-Delay", format!("{delay_seconds}s"))
        .json(&body);
    if let Some(dedup) = deduplication_id {
        req = req.header("Upstash-Deduplication-Id", dedup);
    }
    match req.send().await {
        Ok(resp) if resp.status().is_success() => {
            let data: Option<Value> = resp.json().await.ok();
            PublishResult {
                queued: true,
                reason: None,
                message_id: data.and_then(|d| d.get("messageId").cloned()),
            }
        }
        Ok(_) => fail("transport-error"),
        Err(e) => {
            // err.message in Node carries status, never the token.
            println!("❌ QStash publish failed: {}", e.status().map(|s| s.as_u16().to_string()).unwrap_or_else(|| "transport".into()));
            fail("transport-error")
        }
    }
}

static WARNED: AtomicBool = AtomicBool::new(false);

pub struct SigResult {
    pub ok: bool,
    pub skipped: bool,
    pub reason: Option<String>,
}

fn verify_jwt_with_key(
    signature: &str,
    key: &str,
    body: &str,
    url: Option<&str>,
    now_sec: i64,
) -> Result<(), &'static str> {
    if key.is_empty() || signature.is_empty() {
        return Err("no-key-or-signature");
    }
    let parts: Vec<&str> = signature.split('.').collect();
    if parts.len() != 3 {
        return Err("malformed-signature");
    }
    let parse = |s: &str| -> Option<Value> {
        serde_json::from_slice(&base64_decode(s)?).ok()
    };
    let header = parse(parts[0]).ok_or("malformed-signature")?;
    let payload = parse(parts[1]).ok_or("malformed-signature")?;
    if header.get("alg").and_then(Value::as_str) != Some("HS256")
        || header.get("typ").and_then(Value::as_str) != Some("JWT")
    {
        return Err("wrong-alg");
    }
    let expected = hmac_sha256(key.as_bytes(), format!("{}.{}", parts[0], parts[1]).as_bytes());
    let presented = base64_decode(parts[2]).unwrap_or_default();
    if !timing_safe_eq(&presented, &expected) {
        return Err("bad-signature");
    }
    if payload.get("iss").and_then(Value::as_str) != Some("Upstash") {
        return Err("wrong-issuer");
    }
    if let Some(url) = url {
        if payload.get("sub").and_then(Value::as_str) != Some(url) {
            return Err("wrong-subject");
        }
    }
    let tolerance = 30;
    if let Some(exp) = payload.get("exp").and_then(Value::as_f64) {
        if now_sec as f64 > exp + tolerance as f64 {
            return Err("expired");
        }
    }
    if let Some(nbf) = payload.get("nbf").and_then(Value::as_f64) {
        if (now_sec as f64) < nbf - tolerance as f64 {
            return Err("not-yet-valid");
        }
    }
    if let Some(claimed) = payload.get("body").and_then(Value::as_str) {
        let body_hash = base64url_encode(&sha256(body.as_bytes()));
        if body_hash != claimed.trim_end_matches('=') {
            return Err("body-mismatch");
        }
    }
    Ok(())
}

/// `body_json` is the re-serialized parsed body (Node caveat: exact
/// for bodies our publisher sent). `base` = publicBaseUrl().
pub fn verify_qstash_signature(
    state: &AppState,
    signature: Option<&str>,
    body_json: &str,
    path: &str,
    base: &str,
) -> SigResult {
    let current = state.config.qstash_current_signing_key.as_deref().unwrap_or("");
    let next = state.config.qstash_next_signing_key.as_deref().unwrap_or("");
    if current.is_empty() && next.is_empty() {
        if !WARNED.swap(true, Ordering::SeqCst) {
            println!(
                "⚠️ QStash signing keys NOT configured (QSTASH_CURRENT_SIGNING_KEY / QSTASH_NEXT_SIGNING_KEY) — callback signature verification is SKIPPED; callbacks authenticate by HMAC body token only. Set the keys in the hosting dashboard for the full check."
            );
        }
        return SigResult {
            ok: true,
            skipped: true,
            reason: Some("signing-keys-not-configured".into()),
        };
    }
    let Some(signature) = signature.filter(|s| !s.is_empty()) else {
        return SigResult {
            ok: false,
            skipped: false,
            reason: Some("missing-signature".into()),
        };
    };
    let url = if !base.is_empty() && !path.is_empty() {
        Some(format!("{}{}", base.strip_suffix('/').unwrap_or(base), path))
    } else {
        None
    };
    let now_sec = crate::time::now_unix_ms() / 1000;
    let mut last_reason = "bad-signature";
    for key in [current, next].into_iter().filter(|k| !k.is_empty()) {
        match verify_jwt_with_key(signature, key, body_json, url.as_deref(), now_sec) {
            Ok(()) => {
                return SigResult { ok: true, skipped: false, reason: None };
            }
            Err(reason) => last_reason = reason,
        }
    }
    SigResult {
        ok: false,
        skipped: false,
        reason: Some(last_reason.into()),
    }
}
