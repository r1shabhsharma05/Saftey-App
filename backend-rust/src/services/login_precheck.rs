//! services/loginPrecheck.js — per-email failed-login budget
//! (10 / 15 min). checkLoginPrecheck is READ-ONLY (M2); strikes are
//! recorded only by recordFailedLogin behind Turnstile. Bucket key is
//! SHA-256 of the normalized email — raw email never in keys/logs.
//! Shared Upstash bucket when configured, else per-instance memory;
//! store errors fail OPEN. The Upstash primitives (cacheGet /
//! checkRateLimit from services/redis.js) are a LOCAL DUPLICATE —
//! dedupe with the infra/redis unit at integration.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde_json::Value;

use super::code_hash::sha256_hex;
use crate::state::AppState;
use crate::supabase::encode_uri_component;
use crate::time::now_unix_ms;

pub const LOGIN_PRECHECK_LIMIT: i64 = 10;
pub const LOGIN_PRECHECK_WINDOW_SEC: i64 = 15 * 60;

fn email_key(email: &str) -> String {
    let clean = email.trim().to_lowercase();
    if clean.is_empty() {
        String::new()
    } else {
        sha256_hex(&clean)
    }
}

// ---- in-memory fallback: hash -> (count, reset_at_ms) ----
fn buckets() -> &'static Mutex<HashMap<String, (i64, i64)>> {
    static MAP: OnceLock<Mutex<HashMap<String, (i64, i64)>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

fn memory_count(key: &str) -> i64 {
    let now = now_unix_ms();
    match buckets().lock().unwrap().get(key) {
        Some((count, reset)) if *reset > now => *count,
        _ => 0,
    }
}

fn memory_record(key: &str) -> (bool, i64) {
    let now = now_unix_ms();
    let mut map = buckets().lock().unwrap();
    match map.get_mut(key) {
        Some((count, reset)) if *reset > now => {
            *count += 1;
            if *count > LOGIN_PRECHECK_LIMIT {
                (false, ((*reset - now) as f64 / 1000.0).ceil().max(1.0) as i64)
            } else {
                (true, 0)
            }
        }
        _ => {
            map.insert(key.to_string(), (1, now + LOGIN_PRECHECK_WINDOW_SEC * 1000));
            (true, 0)
        }
    }
}

// ---- Upstash REST primitives (redis.js subset) ----
fn redis_config(state: &AppState) -> Option<(String, String)> {
    let url = state.config.upstash_redis_rest_url.as_ref()?;
    let token = state.config.upstash_redis_rest_token.as_ref()?;
    Some((url.strip_suffix('/').unwrap_or(url).to_string(), token.clone()))
}

async fn redis_cmd(state: &AppState, parts: &[&str]) -> Result<Value, String> {
    let (url, token) = redis_config(state).ok_or("not_configured")?;
    let path = parts.iter().map(|p| encode_uri_component(p)).collect::<Vec<_>>().join("/");
    let resp = state
        .http
        .post(format!("{url}/{path}"))
        .timeout(Duration::from_secs(5))
        .header("Authorization", format!("Bearer {token}"))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    // axios throws on non-2xx in Node.
    if !resp.status().is_success() {
        return Err(format!("Request failed with status code {}", resp.status().as_u16()));
    }
    let data: Value = resp.json().await.map_err(|e| e.to_string())?;
    if let Some(err) = data.get("error").and_then(Value::as_str) {
        return Err(format!("Upstash error: {err}"));
    }
    Ok(data.get("result").cloned().unwrap_or(Value::Null))
}

/// cacheGet: JSON values parsed, foreign values raw, errors -> None.
async fn cache_get(state: &AppState, key: &str) -> Option<Value> {
    if redis_config(state).is_none() {
        return None;
    }
    match redis_cmd(state, &["get", key]).await {
        Ok(Value::Null) => None,
        Ok(Value::String(s)) => Some(serde_json::from_str(&s).unwrap_or(Value::String(s))),
        Ok(v) => Some(v),
        Err(e) => {
            eprintln!("❌ Upstash cacheGet failed: {e}");
            None
        }
    }
}

/// checkRateLimit: atomic INCR; first caller sets TTL (retry once,
/// then DEL); TTL probe self-heals a wedged key. None = unconfigured
/// or transport failure (caller falls back to memory).
async fn check_rate_limit(state: &AppState, key: &str, limit: i64, window_sec: i64) -> Option<(bool, i64)> {
    if redis_config(state).is_none() {
        return None;
    }
    let window = window_sec.to_string();
    let count = match redis_cmd(state, &["incr", key]).await {
        Ok(v) => v.as_i64()?,
        Err(e) => {
            eprintln!("❌ Upstash checkRateLimit failed: {e}");
            return None;
        }
    };
    if count == 1 {
        if redis_cmd(state, &["expire", key, &window]).await.is_err()
            && redis_cmd(state, &["expire", key, &window]).await.is_err()
        {
            if let Err(del_err) = redis_cmd(state, &["del", key]).await {
                eprintln!(
                    "❌ Upstash checkRateLimit: EXPIRE failed twice and DEL failed — key may be wedged without TTL: {key} {del_err}"
                );
            }
            return None;
        }
    } else if let Ok(ttl) = redis_cmd(state, &["ttl", key]).await {
        if ttl.as_i64() == Some(-1) {
            let _ = redis_cmd(state, &["expire", key, &window]).await;
        }
    }
    Some((count <= limit, count))
}

/// checkLoginPrecheck(email) -> (allowed, retry_after_seconds).
/// Read-only; never reveals existence; fails open.
pub async fn check_login_precheck(state: &AppState, email: &str) -> (bool, i64) {
    let key = email_key(email);
    if key.is_empty() {
        return (true, 0);
    }
    if let Some(stored) = cache_get(state, &format!("login-precheck:{key}")).await {
        // Counter holds a plain integer; unparseable = unknown, fall
        // through to memory (Node Number(stored) finite check).
        let count = match &stored {
            Value::Number(n) => n.as_f64(),
            Value::String(s) => s.parse::<f64>().ok(),
            Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
            _ => None,
        };
        if let Some(count) = count.filter(|c| c.is_finite()) {
            let allowed = count < LOGIN_PRECHECK_LIMIT as f64;
            return (allowed, if allowed { 0 } else { LOGIN_PRECHECK_WINDOW_SEC });
        }
    }
    let count = memory_count(&key);
    if count < LOGIN_PRECHECK_LIMIT {
        (true, 0)
    } else {
        let reset = buckets().lock().unwrap().get(&key).map(|(_, r)| *r).unwrap_or_else(now_unix_ms);
        (false, (((reset - now_unix_ms()) as f64) / 1000.0).ceil().max(1.0) as i64)
    }
}

/// recordFailedLogin(email): counts ONE failed attempt.
pub async fn record_failed_login(state: &AppState, email: &str) -> (bool, i64) {
    let key = email_key(email);
    if key.is_empty() {
        return (true, 0);
    }
    if let Some((allowed, _count)) =
        check_rate_limit(state, &format!("login-precheck:{key}"), LOGIN_PRECHECK_LIMIT, LOGIN_PRECHECK_WINDOW_SEC)
            .await
    {
        return (allowed, if allowed { 0 } else { LOGIN_PRECHECK_WINDOW_SEC });
    }
    memory_record(&key)
}
