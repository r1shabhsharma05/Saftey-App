//! services/redis.js — Upstash Redis over REST (one POST per command).
//! Degradation rule, whole file: primitives NEVER throw upward — without
//! config or on transport error they log and return their empty value.
//! Callers that need a verdict fail open (rate-limit store), except the
//! opt-in failClosed store (predict), which errors so the request 500s
//! instead of burning paid quota unthrottled.

use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;

use crate::config::Config;
use crate::services::validate_system::js_number_string;
use crate::state::AppState;
use crate::supabase::encode_uri_component;
use crate::time::now_unix_ms;

#[derive(Clone)]
pub struct Redis {
    config: Arc<Config>,
    http: reqwest::Client,
}

impl Redis {
    pub fn from_state(state: &AppState) -> Self {
        Self { config: state.config.clone(), http: state.http.clone() }
    }

    pub fn configured(&self) -> bool {
        self.config.upstash_redis_rest_url.is_some()
            && self.config.upstash_redis_rest_token.is_some()
    }

    /// Production transport: POST {url}/{COMMAND}/{arg}/... Bearer token.
    /// Upstash answers { result } or { error }; non-2xx is axios's
    /// "Request failed with status code N" in Node.
    async fn transport(&self, command: &str, args: &[String]) -> Result<Value, String> {
        let url = self
            .config
            .upstash_redis_rest_url
            .as_deref()
            .unwrap_or("")
            .strip_suffix('/')
            .unwrap_or(self.config.upstash_redis_rest_url.as_deref().unwrap_or(""));
        let token = self.config.upstash_redis_rest_token.as_deref().unwrap_or("");
        let path = std::iter::once(command.to_string())
            .chain(args.iter().map(|a| encode_uri_component(a)))
            .collect::<Vec<_>>()
            .join("/");
        let resp = self
            .http
            .post(format!("{url}/{path}"))
            .timeout(Duration::from_secs(5))
            .header("Authorization", format!("Bearer {token}"))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!("Request failed with status code {}", resp.status().as_u16()));
        }
        let data: Value = resp.json().await.map_err(|e| e.to_string())?;
        if let Some(err) = data.get("error").and_then(Value::as_str) {
            return Err(format!("Upstash error: {err}"));
        }
        Ok(data.get("result").cloned().unwrap_or(Value::Null))
    }

    /// cacheGet: JSON values round-trip; a foreign non-JSON string is
    /// returned raw. Missing/unconfigured/error = None (Node null).
    pub async fn cache_get(&self, key: &str) -> Option<Value> {
        if !self.configured() {
            return None;
        }
        match self.transport("get", &[key.to_string()]).await {
            Ok(Value::Null) => None,
            Ok(Value::String(s)) => {
                Some(serde_json::from_str(&s).unwrap_or(Value::String(s)))
            }
            Ok(other) => Some(other),
            Err(e) => {
                eprintln!("❌ Upstash cacheGet failed: {e}");
                None
            }
        }
    }

    pub async fn cache_set(&self, key: &str, value: &Value, ttl_sec: i64) -> bool {
        if !self.configured() {
            return false;
        }
        let args = [
            key.to_string(),
            serde_json::to_string(value).unwrap_or_default(),
            "ex".into(),
            ttl_sec.to_string(),
        ];
        match self.transport("set", &args).await {
            Ok(_) => true,
            Err(e) => {
                eprintln!("❌ Upstash cacheSet failed: {e}");
                false
            }
        }
    }

    pub async fn geo_add(&self, key: &str, lng: f64, lat: f64, member: &str) -> i64 {
        if !self.configured() {
            return 0;
        }
        let args = [key.into(), js_number_string(lng), js_number_string(lat), member.into()];
        match self.transport("geoadd", &args).await {
            Ok(v) => v.as_i64().unwrap_or(0),
            Err(e) => {
                eprintln!("❌ Upstash geoAdd failed: {e}");
                0
            }
        }
    }

    /// geoSearch: members, or (member, distanceKm) pairs with withDist.
    pub async fn geo_search(
        &self,
        key: &str,
        lng: f64,
        lat: f64,
        radius_km: f64,
        with_dist: bool,
    ) -> Vec<(String, Option<f64>)> {
        if !self.configured() {
            return Vec::new();
        }
        let mut args = vec![
            key.to_string(),
            "fromlonlat".into(),
            js_number_string(lng),
            js_number_string(lat),
            "byradius".into(),
            js_number_string(radius_km),
            "km".into(),
        ];
        if with_dist {
            args.push("withdist".into());
        }
        match self.transport("geosearch", &args).await {
            Ok(Value::Array(rows)) => {
                if !with_dist {
                    return rows
                        .iter()
                        .filter_map(|r| r.as_str().map(|s| (s.to_string(), None)))
                        .collect();
                }
                rows.iter()
                    .filter_map(|row| {
                        let row = row.as_array()?;
                        if row.len() < 2 {
                            return None;
                        }
                        let member = row[0].as_str()?.to_string();
                        let dist = row[1]
                            .as_str()
                            .and_then(|s| s.parse::<f64>().ok())
                            .or_else(|| row[1].as_f64())
                            .unwrap_or(f64::NAN);
                        Some((member, Some(dist)))
                    })
                    .collect()
            }
            Ok(_) => Vec::new(),
            Err(e) => {
                eprintln!("❌ Upstash geoSearch failed: {e}");
                Vec::new()
            }
        }
    }

    pub async fn geo_rem(&self, key: &str, member: &str) -> i64 {
        if !self.configured() {
            return 0;
        }
        match self.transport("zrem", &[key.into(), member.into()]).await {
            Ok(v) => v.as_i64().unwrap_or(0),
            Err(e) => {
                eprintln!("❌ Upstash geoRem failed: {e}");
                0
            }
        }
    }

    /// Fixed-window counter: atomic INCR; only the caller seeing 1 sets
    /// the TTL (retried once, then DEL so the bucket can't wedge). A key
    /// that survived without TTL (ttl = -1) self-heals on later hits.
    /// None = unconfigured/backend error (Node null) — callers fail open.
    pub async fn check_rate_limit(
        &self,
        key: &str,
        limit: i64,
        window_sec: i64,
    ) -> Option<(bool, i64)> {
        if !self.configured() {
            return None;
        }
        let count = match self.transport("incr", &[key.into()]).await {
            Ok(v) => v.as_i64()?,
            Err(e) => {
                eprintln!("❌ Upstash checkRateLimit failed: {e}");
                return None;
            }
        };
        if count == 1 {
            let expire = [key.to_string(), window_sec.to_string()];
            if self.transport("expire", &expire).await.is_err()
                && self.transport("expire", &expire).await.is_err()
            {
                if let Err(del_err) = self.transport("del", &[key.into()]).await {
                    eprintln!(
                        "❌ Upstash checkRateLimit: EXPIRE failed twice and DEL failed — key may be wedged without TTL: {key} {del_err}"
                    );
                }
                return None;
            }
        } else {
            // Best-effort TTL probe; failure must not fail the verdict.
            if let Ok(ttl) = self.transport("ttl", &[key.into()]).await {
                if ttl.as_i64() == Some(-1) {
                    let _ = self
                        .transport("expire", &[key.into(), window_sec.to_string()])
                        .await;
                }
            }
        }
        Some((count <= limit, count))
    }
}

/// express-rate-limit Store backed by the primitive above
/// (createUpstashStore). Keys prefixed rl:[namespace:] so buckets never
/// collide. Coordinator: middleware's in-memory limiter is the current
/// wiring; this is the shared-store half Node uses when Upstash is set.
pub struct UpstashStore {
    redis: Redis,
    prefix: String,
    limit: i64,
    window_ms: i64,
    fail_closed: bool,
}

impl UpstashStore {
    pub fn new(redis: Redis, namespace: &str, fail_closed: bool) -> Self {
        let prefix = if namespace.is_empty() {
            "rl:".into()
        } else {
            format!("rl:{namespace}:")
        };
        Self { redis, prefix, limit: 0, window_ms: 0, fail_closed }
    }

    /// Library init(options): bucket parameters arrive here.
    pub fn init(&mut self, limit: i64, window_ms: i64) {
        self.limit = limit;
        self.window_ms = window_ms;
    }

    /// Ok((total_hits, reset_time_ms)); Err only when fail_closed.
    /// Fail-open returns totalHits 0 (under any limit).
    pub async fn increment(&self, key: &str) -> Result<(i64, i64), String> {
        if self.limit == 0 || self.window_ms == 0 {
            if self.fail_closed {
                return Err("Upstash rate-limit store not initialized".into());
            }
            return Ok((0, now_unix_ms()));
        }
        let window_sec = (self.window_ms as f64 / 1000.0).ceil() as i64;
        match self
            .redis
            .check_rate_limit(&format!("{}{key}", self.prefix), self.limit, window_sec)
            .await
        {
            Some((_, count)) => Ok((count, now_unix_ms() + self.window_ms)),
            None => {
                if self.fail_closed {
                    Err("Upstash rate-limit backend unavailable".into())
                } else {
                    Ok((0, now_unix_ms() + self.window_ms))
                }
            }
        }
    }

    pub async fn decrement(&self, key: &str) {
        let _ = self.redis.transport("decr", &[format!("{}{key}", self.prefix)]).await;
    }

    pub async fn reset_key(&self, key: &str) {
        let _ = self.redis.transport("del", &[format!("{}{key}", self.prefix)]).await;
    }
}
