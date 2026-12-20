//! Hand-rolled middleware mirroring Node semantics exactly:
//! - security headers: helmet defaults + API CSP (server.js), skipped CSP
//!   on the two HTML view pages, which set their own per response.
//! - CORS: middleware/cors.js (allowlist; unset = no CORS headers at all).
//! - body cap: express.json/urlencoded 32kb, strict-JSON parse errors.
//! - rate limiting: middleware/rateLimit.js tiers + draft-7 headers.
//! - auth: middleware/requireUser.js (Supabase JWT + DOB age gate).
//!
//! Layer order in routes::router mirrors server.js: security headers
//! outermost (even parse errors carry them), then body parsing (parse
//! errors carry NO CORS headers — body parser runs before cors in Node),
//! then CORS, then routes (rate limiters mount per route, as in Node).

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::{ConnectInfo, FromRequestParts, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};

use crate::error::{json_response, ApiError};
use crate::state::AppState;
use crate::supabase::VerifiedUser;

// ---------------------------------------------------------------------
// Security headers (helmet({contentSecurityPolicy:false}) + apiCsp +
// Permissions-Policy). Values verified against the live Node app.
// ---------------------------------------------------------------------

/// Helmet's CSP with useDefaults: server.js sets default-src/frame-
/// ancestors/base-uri 'none'; helmet merges its remaining defaults in.
/// This is the exact header Node emits.
pub const API_CSP: &str = "default-src 'none';base-uri 'none';font-src 'self' https: data:;form-action 'self';frame-ancestors 'none';img-src 'self' data:;object-src 'none';script-src 'self';script-src-attr 'none';style-src 'self' https: 'unsafe-inline';upgrade-insecure-requests";

const HELMET_HEADERS: [(&str, &str); 11] = [
    ("cross-origin-opener-policy", "same-origin"),
    ("cross-origin-resource-policy", "same-origin"),
    ("origin-agent-cluster", "?1"),
    ("referrer-policy", "no-referrer"),
    ("strict-transport-security", "max-age=31536000; includeSubDomains"),
    ("x-content-type-options", "nosniff"),
    ("x-dns-prefetch-control", "off"),
    ("x-download-options", "noopen"),
    ("x-frame-options", "SAMEORIGIN"),
    ("x-permitted-cross-domain-policies", "none"),
    ("x-xss-protection", "0"),
];

/// server.js skips the API CSP on the two contacts-side HTML pages
/// (/alert/:id/view, /journey/:id/view) — they set their own single CSP
/// (alert: + form-action 'self'; journey: without it). Later units that
/// implement those pages MUST set Referrer-Policy + their CSP themselves
/// and will get no API CSP from here.
fn is_view_page(path: &str) -> bool {
    let mut parts = path.split('/').filter(|s| !s.is_empty());
    matches!(
        (parts.next(), parts.next(), parts.next(), parts.next()),
        (Some("alert" | "journey"), Some(_), Some("view"), None)
    ) && path.matches('/').count() == 3
}

pub async fn security_headers(req: Request, next: Next) -> Response {
    let view = is_view_page(req.uri().path());
    let mut res = next.run(req).await;
    let headers = res.headers_mut();
    for (name, value) in HELMET_HEADERS {
        headers.insert(name, HeaderValue::from_static(value));
    }
    headers.insert(
        "permissions-policy",
        HeaderValue::from_static("camera=(), microphone=(), geolocation=()"),
    );
    if !view {
        headers.insert("content-security-policy", HeaderValue::from_static(API_CSP));
    }
    res
}

// ---------------------------------------------------------------------
// Body cap + parse (express.json({limit:"32kb"}) + urlencoded 32kb).
// Runs before routing in Node: malformed JSON / oversized bodies are
// rejected even on unknown paths, with the generic error-handler shape.
// ---------------------------------------------------------------------

pub const BODY_LIMIT: usize = 32 * 1024;

fn content_type(req: &Request) -> String {
    req.headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

pub async fn body_limit(req: Request, next: Next) -> Response {
    let ct = content_type(&req);
    // body-parser type matching: application/json and application/*+json.
    let is_json = ct == "application/json" || (ct.starts_with("application/") && ct.ends_with("+json"));
    let is_form = ct == "application/x-www-form-urlencoded";
    if !is_json && !is_form {
        return next.run(req).await;
    }
    let (parts, body) = req.into_parts();
    let bytes = match axum::body::to_bytes(body, BODY_LIMIT + 1).await {
        Ok(b) if b.len() <= BODY_LIMIT => b,
        // Oversized (or unreadable) body: 413 "Invalid request".
        _ => return ApiError::invalid_request(StatusCode::PAYLOAD_TOO_LARGE).into_response(),
    };
    if is_json && !bytes.is_empty() {
        // body-parser strict mode: only objects/arrays are valid JSON
        // bodies; primitives and malformed JSON are a 400.
        match serde_json::from_slice::<serde_json::Value>(&bytes) {
            Ok(serde_json::Value::Object(_) | serde_json::Value::Array(_)) => {}
            _ => return ApiError::invalid_request(StatusCode::BAD_REQUEST).into_response(),
        }
    }
    let req = Request::from_parts(parts, Body::from(bytes));
    next.run(req).await
}

// ---------------------------------------------------------------------
// CORS (middleware/cors.js). Allowlist from CORS_ALLOWED_ORIGINS.
// Unset/empty = fail closed: NO CORS headers at all, preflight falls
// through to the routes (native app sends no Origin, unaffected).
// Configured: Vary: Origin always; allowed origin gets
// Access-Control-Allow-Origin echoing it; disallowed gets none (never
// a 500). Preflight (OPTIONS + Origin + Access-Control-Request-Method)
// answers 204 with allow-methods/headers/max-age — even for a
// disallowed origin, which then simply lacks Allow-Origin (cors pkg
// behavior, verified against Node).
// ---------------------------------------------------------------------

pub async fn cors(State(state): State<AppState>, req: Request, next: Next) -> Response {
    let allowed = &state.config.cors_allowed_origins;
    if allowed.is_empty() {
        return next.run(req).await;
    }
    let origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let origin_allowed = origin
        .as_ref()
        .map(|o| allowed.iter().any(|a| a == o))
        .unwrap_or(false);
    let is_preflight = req.method() == Method::OPTIONS
        && origin.is_some()
        && req.headers().contains_key("access-control-request-method");

    if is_preflight {
        let mut res = Response::builder()
            .status(StatusCode::NO_CONTENT)
            .body(Body::empty())
            .unwrap();
        let h = res.headers_mut();
        h.insert(header::VARY, HeaderValue::from_static("Origin"));
        if origin_allowed {
            if let Ok(v) = HeaderValue::from_str(origin.as_deref().unwrap()) {
                h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, v);
            }
        }
        h.insert(
            header::ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("GET,POST,DELETE,OPTIONS"),
        );
        h.insert(
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static("Content-Type,Authorization"),
        );
        h.insert(header::ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("600"));
        return res;
    }

    let mut res = next.run(req).await;
    let h = res.headers_mut();
    h.insert(header::VARY, HeaderValue::from_static("Origin"));
    if origin_allowed {
        if let Ok(v) = HeaderValue::from_str(origin.as_deref().unwrap()) {
            h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, v);
        }
    }
    res
}

// ---------------------------------------------------------------------
// Rate limiting (middleware/rateLimit.js).
//
// Node: express-rate-limit, standardHeaders "draft-7"
// (RateLimit: limit=N, remaining=R, reset=S + RateLimit-Policy: N;w=W),
// no legacy X-RateLimit-*, JSON 429 + Retry-After. Fixed window per
// key; every hit counts (including blocked ones). Only the FIRST
// limiter in a stack emits headers (L-11/L-24) — tiers that are never
// first carry headers:false below; enforcement is unchanged.
//
// Store: per-instance in-memory here. Node additionally uses Upstash
// (shared across instances, namespaced per bucket) when
// UPSTASH_REDIS_REST_* is set, with failClosed only on predict.
// That shared store is NOT ported in this unit — namespaces below match
// Node's so a later unit can wire it without renaming buckets.
// ---------------------------------------------------------------------

#[derive(Clone, Copy)]
pub struct RateLimitSpec {
    pub namespace: &'static str,
    pub window: Duration,
    pub limit: u32,
    pub headers: bool,
}

const fn spec(namespace: &'static str, window_secs: u64, limit: u32, headers: bool) -> RateLimitSpec {
    RateLimitSpec { namespace, window: Duration::from_secs(window_secs), limit, headers }
}

/// All 13 Node tiers. Keying: IP unless noted.
pub mod limits {
    use super::{spec, RateLimitSpec};
    pub const SOS: RateLimitSpec = spec("", 15 * 60, 30, true); // bare namespace (Node)
    pub const SOS_USER: RateLimitSpec = spec("sos-user", 15 * 60, 30, false); // key user:<id>, after auth
    pub const CALLBACK: RateLimitSpec = spec("callbacks", 60, 60, true);
    pub const TRACKING: RateLimitSpec = spec("tracking", 60, 60, false);
    pub const TEST: RateLimitSpec = spec("test", 3600, 10, true);
    pub const CODE: RateLimitSpec = spec("code", 3600, 10, false);
    pub const SAFE_PLACES: RateLimitSpec = spec("safe-places", 60, 30, true);
    pub const PREDICT: RateLimitSpec = spec("predict", 60, 30, true); // Node: failClosed on Upstash
    pub const ROUTE: RateLimitSpec = spec("route", 60, 30, true);
    pub const SYSTEM: RateLimitSpec = spec("system", 60, 120, true);
    pub const PHONE_CODE: RateLimitSpec = spec("phone-code", 60, 5, true); // key phone:/guardian:/phone:invalid:<ip>
    pub const VOICE: RateLimitSpec = spec("voice", 60, 10, true);
    pub const RESET: RateLimitSpec = spec("reset", 24 * 3600, 10, true); // key phone:/reset:invalid:<ip>
}

#[derive(Clone, Default)]
pub struct RateLimiterStore {
    inner: Arc<Mutex<HashMap<(String, String), (u32, Instant)>>>,
}

pub struct RateDecision {
    pub allowed: bool,
    pub remaining: u32,
    pub reset_secs: u64,
}

impl RateLimiterStore {
    pub fn new() -> Self {
        Self::default()
    }

    /// Fixed-window hit. Success path first: allowed while count<=limit.
    pub fn hit(&self, spec: &RateLimitSpec, key: &str) -> RateDecision {
        let now = Instant::now();
        let mut map = self.inner.lock().unwrap();
        let entry = map
            .entry((spec.namespace.to_string(), key.to_string()))
            .or_insert((0, now + spec.window));
        if now >= entry.1 {
            *entry = (0, now + spec.window);
        }
        entry.0 += 1;
        let count = entry.0;
        let reset_secs = entry.1.saturating_duration_since(now).as_secs().max(1);
        RateDecision {
            allowed: count <= spec.limit,
            remaining: spec.limit.saturating_sub(count),
            reset_secs,
        }
    }
}

/// Client IP with Node's `trust proxy 1`: the RIGHTMOST X-Forwarded-For
/// entry (Vercel overwrites XFF with the real client IP), else the
/// socket peer. Never trust entries left of the rightmost.
pub fn client_ip(headers: &HeaderMap, peer: Option<SocketAddr>) -> String {
    if let Some(xff) = headers.get("x-forwarded-for").and_then(|v| v.to_str().ok()) {
        if let Some(last) = xff.rsplit(',').next().map(str::trim).filter(|s| !s.is_empty()) {
            return last.to_string();
        }
    }
    peer.map(|p| p.ip().to_string()).unwrap_or_else(|| "unknown".into())
}

fn peer_of(req: &Request) -> Option<SocketAddr> {
    req.extensions().get::<ConnectInfo<SocketAddr>>().map(|c| c.0)
}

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

fn too_many(spec: &RateLimitSpec, d: &RateDecision) -> Response {
    let mut res = json_response(
        StatusCode::TOO_MANY_REQUESTS,
        serde_json::json!({
            "success": false,
            "error": "Too many requests — please try again shortly."
        }),
    );
    res.headers_mut().insert(
        header::RETRY_AFTER,
        HeaderValue::from_str(&d.reset_secs.to_string()).unwrap(),
    );
    apply_rate_headers(&mut res, spec, d);
    res
}

/// IP-keyed limiter: a tower layer for one tier, IP-keyed.
/// `.route_layer(rate_limit_layer(state.clone(), limits::SYSTEM))`
pub fn rate_limit_layer(
    state: AppState,
    spec: RateLimitSpec,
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
                let key = client_ip(req.headers(), peer_of(&req));
                let decision = state.rate_limiter.hit(&spec, &key);
                if !decision.allowed {
                    return too_many(&spec, &decision);
                }
                let mut res = next.run(req).await;
                apply_rate_headers(&mut res, &spec, &decision);
                res
            }) as std::pin::Pin<Box<dyn std::future::Future<Output = Response> + Send>>
        },
    )
}

/// Keyed variant (sosUserLimiter: `user:<id>` after auth; phone/reset
/// limiters via the helpers below). Key closure sees headers/uri/
/// extensions — not the body.
pub fn rate_limit_keyed_layer<F>(
    state: AppState,
    spec: RateLimitSpec,
    key_fn: F,
) -> axum::middleware::FromFnLayer<
    impl Fn(State<AppState>, Request, Next) -> std::pin::Pin<Box<dyn std::future::Future<Output = Response> + Send>>
        + Clone,
    AppState,
    (State<AppState>, Request),
>
where
    F: Fn(&Request) -> String + Clone + Send + Sync + 'static,
{
    axum::middleware::from_fn_with_state(
        state,
        move |State(state): State<AppState>, req: Request, next: Next| {
            let key_fn = key_fn.clone();
            Box::pin(async move {
                let key = key_fn(&req);
                let decision = state.rate_limiter.hit(&spec, &key);
                if !decision.allowed {
                    return too_many(&spec, &decision);
                }
                let mut res = next.run(req).await;
                apply_rate_headers(&mut res, &spec, &decision);
                res
            }) as std::pin::Pin<Box<dyn std::future::Future<Output = Response> + Send>>
        },
    )
}

/// phoneCodeLimiter key (Node): normalized phone, else guardian id,
/// else per-IP invalid bucket. Phone normalization itself lives in
/// services/sms.js — a later unit ports it; pass the normalized value.
pub fn phone_code_key(normalized_phone: Option<&str>, guardian_id: Option<&str>, ip: &str) -> String {
    if let Some(p) = normalized_phone.filter(|p| !p.is_empty()) {
        return format!("phone:{p}");
    }
    if let Some(g) = guardian_id.filter(|g| !g.is_empty()) {
        return format!("guardian:{g}");
    }
    format!("phone:invalid:{ip}")
}

/// resetLimiter key (Node).
pub fn reset_key(normalized_phone: Option<&str>, ip: &str) -> String {
    match normalized_phone.filter(|p| !p.is_empty()) {
        Some(p) => format!("phone:{p}"),
        None => format!("reset:invalid:{ip}"),
    }
}

// ---------------------------------------------------------------------
// Auth (middleware/requireUser.js). Bearer Supabase JWT verified via
// Auth API; then the M1 age gate on profiles.date_of_birth (server-owned
// column, NOT user_metadata). Two gates:
// - Sos (plain requireUser): NULL DOB / DB error FAIL OPEN — a DB outage
//   never locks anyone out of SOS. Set DOB with age <13 still rejects.
// - Strict (requireUser({dobGate:'strict'}), e.g. DELETE /auth/account):
//   NULL DOB / DB error FAIL CLOSED (401).
// Every failure is the same 401 {"success":false,"error":"Unauthorized"}
// — not_configured vs invalid-token never leaks to the client.
// Node has NO optional-auth pattern (grep-verified); none is invented.
// ---------------------------------------------------------------------

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum DobGate {
    Sos,
    Strict,
}

/// Authenticated user + session signals (Node req.user + req.authSession).
#[derive(Clone, Debug)]
pub struct AuthUser {
    pub id: String,
    pub email: String,
    pub phone: Option<String>,
    pub date_of_birth: Option<String>,
    pub last_sign_in_at: Option<String>,
    pub token_iat: Option<i64>,
}

impl From<VerifiedUser> for AuthUser {
    fn from(v: VerifiedUser) -> Self {
        Self {
            id: v.id,
            email: v.email,
            phone: v.phone,
            date_of_birth: v.date_of_birth,
            last_sign_in_at: v.last_sign_in_at,
            token_iat: v.token_iat,
        }
    }
}

/// Strict-gate variant: `user: StrictAuthUser` in a handler signature.
#[derive(Clone, Debug)]
pub struct StrictAuthUser(pub AuthUser);

fn bearer_token(headers: &HeaderMap) -> String {
    // Node: /^Bearer\s+(.+)$/ then trim. Case-sensitive "Bearer".
    let h = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    match h.strip_prefix("Bearer") {
        Some(rest) if rest.starts_with(|c: char| c.is_whitespace()) => rest.trim().to_string(),
        _ => String::new(),
    }
}

async fn authenticate(state: &AppState, headers: &HeaderMap, gate: DobGate) -> Result<AuthUser, ApiError> {
    let token = bearer_token(headers);
    if token.is_empty() {
        return Err(ApiError::unauthorized());
    }
    let verified = state
        .supabase
        .verify_user_token(&token)
        .await
        .map_err(|_| ApiError::unauthorized())?;
    let user: AuthUser = verified.into();

    let profile = state.supabase.select_one("profiles", &user.id).await;
    match profile {
        Err(_) => {
            if gate == DobGate::Strict {
                Err(ApiError::unauthorized())
            } else {
                Ok(user) // fail open (SOS)
            }
        }
        Ok(row) => match row.get("date_of_birth").and_then(|v| v.as_str()) {
            Some(dob) => match age_years_from_dob(dob) {
                Some(age) if age < 13 => Err(ApiError::unauthorized()),
                _ => Ok(user),
            },
            None => {
                if gate == DobGate::Strict {
                    Err(ApiError::unauthorized())
                } else {
                    Ok(user)
                }
            }
        },
    }
}

impl FromRequestParts<AppState> for AuthUser {
    type Rejection = ApiError;
    async fn from_request_parts(parts: &mut axum::http::request::Parts, state: &AppState) -> Result<Self, Self::Rejection> {
        authenticate(state, &parts.headers, DobGate::Sos).await
    }
}

impl FromRequestParts<AppState> for StrictAuthUser {
    type Rejection = ApiError;
    async fn from_request_parts(parts: &mut axum::http::request::Parts, state: &AppState) -> Result<Self, Self::Rejection> {
        authenticate(state, &parts.headers, DobGate::Strict).await.map(StrictAuthUser)
    }
}

/// owns() helper: a JWT user may touch a record only when owner matches;
/// missing/null owner denies everyone.
pub fn owns(user: &AuthUser, owner_id: Option<&str>) -> bool {
    !user.id.is_empty() && matches!(owner_id, Some(o) if !o.is_empty() && o == user.id)
}

/// services/ageFromDob.js: UTC age from ISO YYYY-MM-DD; None when not a
/// valid past date. Birthday must have occurred this year to count.
pub fn age_years_from_dob(dob: &str) -> Option<i64> {
    age_years_from_dob_at(dob, crate::time::now_unix_ms())
}

pub fn age_years_from_dob_at(dob: &str, now_ms: i64) -> Option<i64> {
    let b = dob.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let num = |s: &str| -> Option<i64> {
        if s.bytes().all(|c| c.is_ascii_digit()) { s.parse().ok() } else { None }
    };
    let (y, m, d) = (num(&dob[0..4])?, num(&dob[5..7])?, num(&dob[8..10])?);
    // Real-date check via civil round-trip (rejects 2026-02-30 etc.).
    let days = crate::time::days_from_civil(y, m as u32, d as u32);
    if crate::time::civil_from_days(days) != (y, m as u32, d as u32) {
        return None;
    }
    let (ny, nm, nd) = crate::time::civil_from_days(now_ms.div_euclid(86_400_000));
    let mut age = ny - y;
    let had_birthday = nm as i64 > m || (nm as i64 == m && nd as i64 >= d);
    if !had_birthday {
        age -= 1;
    }
    if age < 0 { None } else { Some(age) }
}
