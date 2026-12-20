//! Router assembly — mirrors Backend/server.js mounting order.
//! Unit 1 ships the system status routes (routes/system.js `/` and
//! `/health`, sharing the systemLimiter bucket exactly as in Node) plus
//! the JSON 404 fallback. All five route units are merged here.
//!
//! Shared request helpers (body/query/IP) live here for route modules:
//! Node handlers read req.body ({} when no parser matched), req.query
//! (repeated keys = arrays), req.ip (trust proxy 1).

pub mod admin;
pub mod alerts;
pub mod auth;
pub mod evidence;
pub mod guardians;
pub mod journeys;
pub mod places;
pub mod system;
pub mod voice;

use std::net::SocketAddr;

use axum::extract::{ConnectInfo, Request, State};
use axum::http::HeaderMap;
use axum::response::Response;
use axum::routing::get;
use axum::Router;
use serde_json::Value;

use crate::error::{ok_json, ApiError};
use crate::middleware::{self, limits};
use crate::state::AppState;
use crate::time::now_iso;

async fn root() -> Response {
    // routes/system.js GET / — no endpoint map (free reconnaissance).
    ok_json(serde_json::json!({
        "service": "SafeLife AI — Emergency Backend",
        "status": "online",
        "time": now_iso(),
    }))
}

async fn health() -> Response {
    // routes/system.js GET /health — up/down only, no config oracle.
    ok_json(serde_json::json!({ "status": "OK", "time": now_iso() }))
}

async fn not_found() -> ApiError {
    ApiError::not_found()
}

pub fn router(state: AppState) -> Router {
    // `/` and `/health` share ONE systemLimiter instance in Node (same
    // bucket) — one layer over both routes reproduces that. The store
    // is namespace-keyed, so system::router's SYSTEM layer lands in
    // the same bucket as these.
    let system_status = Router::new()
        .route("/", get(root))
        .route("/health", get(health))
        .route_layer(middleware::rate_limit_layer(state.clone(), limits::SYSTEM));

    Router::new()
        .merge(system_status)
        // All units merged, server.js order: system (rest), alerts,
        // safePlaces/police/route/risk (places), journeys, guardians,
        // auth, admin, voice, evidence. auth + places return
        // Router<AppState> (state applied at merge); the rest return
        // Router with state already applied inside.
        .merge(system::router(state.clone()))
        .merge(alerts::router(state.clone()))
        .merge(places::router(state.clone()).with_state(state.clone()))
        .merge(journeys::router(state.clone()))
        .merge(guardians::router(state.clone()))
        .merge(auth::router(state.clone()).with_state(state.clone()))
        .merge(admin::router(state.clone()))
        .merge(voice::router(state.clone()))
        .merge(evidence::router(state.clone()))
        .fallback(not_found)
        // server.js order, outermost last: helmet/CSP -> body parser ->
        // CORS -> routes. Axum layers wrap inside-out, so CORS is added
        // first, security headers last.
        .layer(axum::middleware::from_fn_with_state(state.clone(), middleware::cors))
        .layer(axum::middleware::from_fn(middleware::body_limit))
        .layer(axum::middleware::from_fn(middleware::security_headers))
}

// State extractor re-exported for route modules in later units.
pub type SharedState = State<AppState>;

// ---------------------------------------------------------------------
// Shared request helpers for route modules.
// ---------------------------------------------------------------------

/// req.ip (trust proxy 1) — same resolution as the rate limiter.
pub(crate) fn req_ip(req: &Request) -> String {
    let peer = req.extensions().get::<ConnectInfo<SocketAddr>>().map(|c| c.0);
    middleware::client_ip(req.headers(), peer)
}

/// Bare content type, lowercased, parameters stripped.
pub(crate) fn content_type(headers: &HeaderMap) -> String {
    headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => out.push(b' '),
            b'%' if i + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
                match u8::from_str_radix(hex, 16) {
                    Ok(b) => {
                        out.push(b);
                        i += 2;
                    }
                    Err(_) => out.push(bytes[i]),
                }
            }
            b => out.push(b),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Flat key=value pairs (querystring / urlencoded body), repeated keys
/// kept in order. Node's query parser is qs (nested keys), but every
/// param these routes read is flat; a[b]=1 stays a literal key here.
fn parse_pairs(s: &str) -> Vec<(String, String)> {
    s.split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| match pair.split_once('=') {
            Some((k, v)) => (percent_decode(k), percent_decode(v)),
            None => (percent_decode(pair), String::new()),
        })
        .collect()
}

/// All values for one query key (repeated param = array in Node).
pub(crate) fn query_values(query: &str, key: &str) -> Vec<String> {
    parse_pairs(query)
        .into_iter()
        .filter(|(k, _)| k == key)
        .map(|(_, v)| v)
        .collect()
}

/// Query value only when it is a single string (Node typeof check:
/// repeated param is an array, treated as undefined by the routes).
pub(crate) fn query_param(query: &str, key: &str) -> Option<String> {
    let values = query_values(query, key);
    if values.len() == 1 {
        Some(values.into_iter().next().unwrap())
    } else {
        None
    }
}

/// req.body as Node's global parsers leave it: JSON object/array for
/// application/json (+json), flat object for urlencoded (repeated keys
/// = arrays), {} for anything else / empty. The body_limit middleware
/// already enforced the 32kb cap + strict-JSON rule for parsed types.
pub(crate) async fn read_body_value(req: Request) -> Value {
    let ct = content_type(req.headers());
    let is_json = ct == "application/json" || (ct.starts_with("application/") && ct.ends_with("+json"));
    let is_form = ct == "application/x-www-form-urlencoded";
    if !is_json && !is_form {
        return Value::Object(Default::default());
    }
    let (_, body) = req.into_parts();
    let bytes = axum::body::to_bytes(body, middleware::BODY_LIMIT + 1)
        .await
        .unwrap_or_default();
    if bytes.is_empty() {
        return Value::Object(Default::default());
    }
    if is_json {
        return serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::Object(Default::default()));
    }
    let text = String::from_utf8_lossy(&bytes);
    let mut map = serde_json::Map::new();
    for (k, v) in parse_pairs(&text) {
        match map.remove(&k) {
            None => {
                map.insert(k, Value::String(v));
            }
            Some(Value::Array(mut arr)) => {
                arr.push(Value::String(v));
                map.insert(k, Value::Array(arr));
            }
            Some(first) => {
                map.insert(k, Value::Array(vec![first, Value::String(v)]));
            }
        }
    }
    Value::Object(map)
}
