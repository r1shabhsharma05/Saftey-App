//! services/qstash.js — QStash delayed-job publishing + Upstash-Signature
//! verification (M-08). Signing keys QSTASH_CURRENT_SIGNING_KEY /
//! QSTASH_NEXT_SIGNING_KEY; until set, verification is SKIPPED with a
//! loud one-time warning and callbacks fall back to their HMAC body
//! token (PARTIAL by design — failing closed would break escalation on
//! a deploy that never set them).
//!
//! RAW-BODY CAVEAT (from Node, still true): the JWT body claim covers
//! the exact bytes QStash received; routes see the parsed body and
//! verify re-serializes it (validate::js_stringify). That reproduces
//! our publisher's bytes; if a live delivery ever fails the body check,
//! capture raw bytes on the callback routes instead.

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use hmac::{Hmac, KeyInit, Mac};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::services::validate_system::{b64url_decode, b64url_encode, timing_safe_eq};
use crate::state::AppState;
use crate::time::now_unix_ms;

pub fn qstash_configured(state: &AppState) -> bool {
    state.config.qstash_token.is_some()
}

/// { configured, hasCurrent, hasNext } — booleans only.
pub fn qstash_signing_status(state: &AppState) -> (bool, bool, bool) {
    let current = state.config.qstash_current_signing_key.is_some();
    let next = state.config.qstash_next_signing_key.is_some();
    (current && next, current, next)
}

/// delivery.js publicBaseUrl: PUBLIC_BASE_URL wins, else https://VERCEL_URL,
/// else "" (unknowable — local dev without a tunnel).
/// Local duplicate: the delivery unit owns this; dedupe on merge.
pub fn public_base_url(state: &AppState) -> String {
    if let Some(explicit) = &state.config.public_base_url {
        let trimmed = explicit.strip_suffix('/').unwrap_or(explicit);
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    match &state.config.vercel_url {
        Some(host) if !host.is_empty() => format!("https://{host}"),
        _ => String::new(),
    }
}

fn allowed_origins(state: &AppState) -> Vec<String> {
    let mut origins = Vec::new();
    if let Some(explicit) = &state.config.public_base_url {
        let trimmed = explicit.strip_suffix('/').unwrap_or(explicit);
        if !trimmed.is_empty() {
            origins.push(trimmed.to_string());
        }
    }
    if let Some(host) = &state.config.vercel_url {
        if !host.is_empty() {
            origins.push(format!("https://{host}"));
        }
    }
    origins
}

/// JS `new URL(url).origin` for http(s): scheme://host[:port], host
/// lowercased, default ports dropped. None = invalid URL.
fn url_origin(url: &str) -> Option<String> {
    let (scheme, rest) = url.split_once("://")?;
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next()?;
    let authority = authority.rsplit('@').next()?;
    if authority.is_empty() {
        return None;
    }
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) if !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()) => {
            (h, Some(p.parse::<u32>().ok()?))
        }
        _ => (authority, None),
    };
    if host.is_empty() {
        return None;
    }
    let default_port = if scheme == "https" { 443 } else { 80 };
    match port {
        Some(p) if p != default_port => Some(format!("{scheme}://{}:{p}", host.to_lowercase())),
        _ => Some(format!("{scheme}://{}", host.to_lowercase())),
    }
}

pub struct PublishResult {
    pub queued: bool,
    pub reason: Option<&'static str>,
    pub message_id: Option<Value>,
}

/// publishDelayed: queue a delayed POST to one of OUR OWN endpoints.
/// SECURITY: url must never be user input (SSRF-by-proxy) — the origin
/// is allowlisted to publicBaseUrl origins before anything is sent.
/// Err = Node's TypeError cases (bad url / delay), checked AFTER the
/// not-configured return, exactly as in Node.
pub async fn publish_delayed(
    state: &AppState,
    url: &str,
    body: &Value,
    delay_seconds: i64,
    deduplication_id: Option<&str>,
) -> Result<PublishResult, String> {
    if !qstash_configured(state) {
        return Ok(PublishResult { queued: false, reason: Some("not-configured"), message_id: None });
    }
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("publishDelayed: url must be an http(s) URL".into());
    }
    if delay_seconds <= 0 {
        return Err("publishDelayed: delaySeconds must be a positive integer".into());
    }
    let origin = url_origin(url)
        .ok_or_else(|| "publishDelayed: url must be a valid http(s) URL".to_string())?;
    if !allowed_origins(state).contains(&origin) {
        return Ok(PublishResult {
            queued: false,
            reason: Some("destination-not-allowed"),
            message_id: None,
        });
    }
    let token = state.config.qstash_token.as_deref().unwrap_or("");
    let mut req = state
        .http
        .post(format!("https://qstash.upstash.io/v2/publish/{url}"))
        .timeout(Duration::from_secs(10))
        .header("Authorization", format!("Bearer {token}"))
        .header("Upstash-Delay", format!("{delay_seconds}s"))
        .header("Content-Type", "application/json")
        .json(body);
    if let Some(id) = deduplication_id {
        req = req.header("Upstash-Deduplication-Id", id);
    }
    match req.send().await {
        Ok(resp) if resp.status().is_success() => {
            let data: Value = resp.json().await.unwrap_or(Value::Null);
            Ok(PublishResult {
                queued: true,
                reason: None,
                message_id: data.get("messageId").cloned(),
            })
        }
        Ok(resp) => {
            eprintln!("❌ QStash publish failed: Request failed with status code {}", resp.status().as_u16());
            Ok(PublishResult { queued: false, reason: Some("transport-error"), message_id: None })
        }
        Err(e) => {
            eprintln!("❌ QStash publish failed: {e}");
            Ok(PublishResult { queued: false, reason: Some("transport-error"), message_id: None })
        }
    }
}

static WARNED_NO_SIGNING_KEYS: AtomicBool = AtomicBool::new(false);

fn warn_no_signing_keys() {
    if WARNED_NO_SIGNING_KEYS.swap(true, Ordering::SeqCst) {
        return;
    }
    println!(
        "⚠️ QStash signing keys NOT configured (QSTASH_CURRENT_SIGNING_KEY / QSTASH_NEXT_SIGNING_KEY) — \
         callback signature verification is SKIPPED; callbacks authenticate by HMAC body token only. \
         Set the keys in the hosting dashboard for the full check."
    );
}

#[derive(Debug, PartialEq)]
pub struct VerifyResult {
    pub ok: bool,
    pub skipped: bool,
    pub reason: Option<String>,
}

fn fail(reason: &str) -> VerifyResult {
    VerifyResult { ok: false, skipped: false, reason: Some(reason.into()) }
}

/// verifyJwtWithKey: HS256 signature (timing-safe), then claims —
/// iss=Upstash, sub=url (when known), exp/nbf with 30 s tolerance
/// (only when numeric, as Node), body=base64url(sha256(body)) (only
/// when the claim is a string, as Node).
pub fn verify_jwt_with_key(
    signature: &str,
    key: &str,
    body: &str,
    url: Option<&str>,
    now_sec: i64,
) -> VerifyResult {
    if key.is_empty() {
        return fail("no-key-or-signature");
    }
    let parts: Vec<&str> = signature.split('.').collect();
    if parts.len() != 3 {
        return fail("malformed-signature");
    }
    let (header_b64, payload_b64, sig_b64) = (parts[0], parts[1], parts[2]);
    let header: Value = match serde_json::from_slice(&b64url_decode(header_b64)) {
        Ok(v) => v,
        Err(_) => return fail("malformed-signature"),
    };
    let payload: Value = match serde_json::from_slice(&b64url_decode(payload_b64)) {
        Ok(v) => v,
        Err(_) => return fail("malformed-signature"),
    };
    if header.get("alg").and_then(Value::as_str) != Some("HS256")
        || header.get("typ").and_then(Value::as_str) != Some("JWT")
    {
        return fail("wrong-alg");
    }
    let mut mac = Hmac::<Sha256>::new_from_slice(key.as_bytes()).expect("HMAC any key size");
    mac.update(format!("{header_b64}.{payload_b64}").as_bytes());
    let expected = mac.finalize().into_bytes();
    let presented = b64url_decode(sig_b64);
    if !timing_safe_eq(&presented, &expected) {
        return fail("bad-signature");
    }
    if payload.get("iss").and_then(Value::as_str) != Some("Upstash") {
        return fail("wrong-issuer");
    }
    if let Some(url) = url {
        if payload.get("sub").and_then(Value::as_str) != Some(url) {
            return fail("wrong-subject");
        }
    }
    let tolerance = 30;
    if let Some(exp) = payload.get("exp").and_then(Value::as_f64) {
        if now_sec as f64 > exp + tolerance as f64 {
            return fail("expired");
        }
    }
    if let Some(nbf) = payload.get("nbf").and_then(Value::as_f64) {
        if (now_sec as f64) < nbf - tolerance as f64 {
            return fail("not-yet-valid");
        }
    }
    if let Some(claim) = payload.get("body").and_then(Value::as_str) {
        let body_hash = b64url_encode(&Sha256::digest(body.as_bytes()));
        if body_hash != claim.trim_end_matches('=') {
            return fail("body-mismatch");
        }
    }
    VerifyResult { ok: true, skipped: false, reason: None }
}

/// verifyQstashSignature: skipped=true when no signing keys configured;
/// ok=false = present-but-invalid (or missing while keys configured) —
/// the route must 401. `body` is the re-serialized callback body,
/// `path`+`base` form the expected sub claim.
pub fn verify_qstash_signature(
    state: &AppState,
    signature: Option<&str>,
    body: &str,
    path: &str,
    base: &str,
) -> VerifyResult {
    let current = state.config.qstash_current_signing_key.as_deref();
    let next = state.config.qstash_next_signing_key.as_deref();
    if current.is_none() && next.is_none() {
        warn_no_signing_keys();
        return VerifyResult {
            ok: true,
            skipped: true,
            reason: Some("signing-keys-not-configured".into()),
        };
    }
    let signature = match signature {
        Some(s) if !s.is_empty() => s,
        _ => return fail("missing-signature"),
    };
    let url = if !base.is_empty() && !path.is_empty() {
        Some(format!("{}{path}", base.strip_suffix('/').unwrap_or(base)))
    } else {
        None
    };
    let now_sec = now_unix_ms() / 1000;
    let mut last_reason = "bad-signature".to_string();
    for key in [current, next].into_iter().flatten() {
        let res = verify_jwt_with_key(signature, key, body, url.as_deref(), now_sec);
        if res.ok {
            return VerifyResult { ok: true, skipped: false, reason: None };
        }
        last_reason = res.reason.unwrap_or_default();
    }
    VerifyResult { ok: false, skipped: false, reason: Some(last_reason) }
}
