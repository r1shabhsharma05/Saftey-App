//! routes/auth.js — signup/login phone verification + account deletion.
//! Parity notes (Node is the contract):
//! - Every verify failure: one 400 + "Invalid or expired code" (R1i).
//! - Per-phone ledger refusal on request-code: indistinguishable
//!   {success:true,sent:true} (R1b). SMS unconfigured: 503, NO code.
//! - forgot-password: identical generic success hit or miss (2.3).
//! - Auth identity is the derived <digits>@phone.safelife.app (C1);
//!   `email` in signup/complete is contact-only.
//! - DELETE /auth/account uses the DEFAULT (SOS) age gate, not strict
//!   (M-18 in Node: strict would lock DOB-less users out of deletion).
//! - Rate-limit stacks run in Node order; phone/reset keying needs the
//!   parsed body, so those tiers are checked in-handler (body parser
//!   already ran in middleware, same as Express). Tracking-only routes
//!   use the scaffold IP layer. First tier's headers win (L-11/L-24).

use std::net::SocketAddr;

use axum::body::Bytes;
use axum::extract::{ConnectInfo, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::Response;
use axum::routing::{delete, post};
use axum::Router;
use serde_json::{json, Value};

use crate::error::json_response;
use crate::middleware::{self, limits, AuthUser, RateDecision, RateLimitSpec};
use crate::services::audit::audit_ip_meta as audit;
use crate::services::code_store::{login_store, signup_store};
use crate::services::login_precheck::{check_login_precheck, record_failed_login};
use crate::services::mailer::{is_valid_email, send_password_reset_link};
use crate::services::phone_code::{
    issue_login_code, issue_signup_code, verify_login_code, verify_signup_code,
};
use crate::services::signup_proof::verify_signup_proof;
use crate::services::sms::{normalize_phone_opt as normalize_phone, send_sms, sms_status};
use crate::services::strikes::record_strike;
use crate::services::supabase_auth::{
    admin_create_user, admin_delete_user, admin_update_user, admin_update_user_email,
    auth_configured, delete_avatar_object, generate_recovery_link, phone_to_auth_email,
    recover_password, sign_in_with_password,
};
use crate::services::turnstile::verify_turnstile;
use crate::services::parse_iso_ms;
use crate::state::AppState;
use crate::time::{now_iso, now_unix_ms};

const VERIFY_FAILED: &str = "Invalid or expired code";

// ---------- body / field helpers (Express req.body semantics) ----------

/// JSON object bodies pass through; urlencoded bodies become string
/// fields (repeated keys -> array, querystring-style); anything else
/// is {} — body-parser already rejected malformed/oversized JSON.
fn parse_body(headers: &HeaderMap, bytes: &Bytes) -> Value {
    let ct = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if ct == "application/json" || (ct.starts_with("application/") && ct.ends_with("+json")) {
        return match serde_json::from_slice::<Value>(bytes) {
            Ok(v @ Value::Object(_)) => v,
            _ => json!({}),
        };
    }
    if ct == "application/x-www-form-urlencoded" {
        let mut obj = serde_json::Map::new();
        for pair in String::from_utf8_lossy(bytes).split('&') {
            if pair.is_empty() {
                continue;
            }
            let (k, v) = match pair.split_once('=') {
                Some((k, v)) => (url_decode(k), url_decode(v)),
                None => (url_decode(pair), String::new()),
            };
            match obj.get_mut(&k) {
                Some(Value::Array(a)) => a.push(json!(v)),
                Some(existing) => {
                    let first = existing.take();
                    *existing = json!([first, v]);
                }
                None => {
                    obj.insert(k, json!(v));
                }
            }
        }
        return Value::Object(obj);
    }
    json!({})
}

fn url_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b'+' => out.push(b' '),
            b'%' if i + 2 < b.len() => {
                let hex = std::str::from_utf8(&b[i + 1..i + 3]).unwrap_or("");
                match u8::from_str_radix(hex, 16) {
                    Ok(v) => {
                        out.push(v);
                        i += 2;
                    }
                    Err(_) => out.push(b[i]),
                }
            }
            c => out.push(c),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn str_field<'a>(body: &'a Value, key: &str) -> Option<&'a str> {
    body.get(key).and_then(Value::as_str)
}

/// Socket peer when served with connect-info; None under oneshot tests.
pub struct PeerIp(Option<SocketAddr>);

impl axum::extract::FromRequestParts<AppState> for PeerIp {
    type Rejection = std::convert::Infallible;
    async fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        _state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        Ok(PeerIp(parts.extensions.get::<ConnectInfo<SocketAddr>>().map(|c| c.0)))
    }
}

fn client_ip(headers: &HeaderMap, peer: &PeerIp) -> String {
    middleware::client_ip(headers, peer.0)
}

// ---------- validation (routes/auth.js) ----------

/// L6 name rule: Unicode letters/marks, hyphen, apostrophe, spaces.
/// Rust is_alphabetic ≈ \p{L} plus Other_Alphabetic (most \p{M});
/// length counted in UTF-16 units like JS .length.
fn is_valid_name(name: &str) -> bool {
    let t = name.trim();
    let len = t.encode_utf16().count();
    len > 0
        && len <= 100
        && t.chars().all(|c| c.is_alphabetic() || matches!(c, '\'' | '’' | '-' | ' '))
}

fn is_code_format(code: Option<&str>) -> bool {
    matches!(code, Some(c) if c.len() == 6 && c.bytes().all(|b| b.is_ascii_digit()))
}

// ---------- rate limiting (in-handler tiers) ----------
// NOTE: too_many/apply headers replicate middleware's private helpers;
// coordinator may pub them and delete these copies at integration.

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

fn limit(state: &AppState, spec: RateLimitSpec, key: &str) -> Result<RateDecision, Response> {
    let d = state.rate_limiter.hit(&spec, key);
    if d.allowed {
        return Ok(d);
    }
    let mut res = json_response(
        StatusCode::TOO_MANY_REQUESTS,
        json!({ "success": false, "error": "Too many requests — please try again shortly." }),
    );
    res.headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from_str(&d.reset_secs.to_string()).unwrap());
    apply_rate_headers(&mut res, &spec, &d);
    Err(res)
}

/// Attach the FIRST tier's headers to a finished response (L-11/L-24).
fn with_first_headers(mut res: Response, spec: RateLimitSpec, d: &RateDecision) -> Response {
    apply_rate_headers(&mut res, &spec, d);
    res
}

fn err(status: StatusCode, body: Value) -> Response {
    json_response(status, body)
}

fn bad(error: &str) -> Response {
    err(StatusCode::BAD_REQUEST, json!({ "success": false, "error": error }))
}

/// checkTurnstile: hard 400 when configured and token bad; fail-open
/// while the secret is unset (services/turnstile.rs).
async fn check_turnstile(state: &AppState, body: &Value, ip: &str) -> Result<(), Response> {
    if verify_turnstile(state, str_field(body, "turnstileToken")).await {
        Ok(())
    } else {
        audit(state, "turnstile.denied", ip, None);
        Err(bad("Human verification failed — please try again"))
    }
}

// ---------- shared request-code (signup + login) ----------

enum CodeKind {
    Signup,
    Login,
}

async fn request_code(state: &AppState, body: &Value, ip: &str, kind: CodeKind) -> Response {
    let (action, sms_text): (&str, fn(&str) -> String) = match kind {
        CodeKind::Signup => ("signup", |code| {
            format!("SafeLife verification code: {code}. It expires in 10 minutes. If you did not ask for this, ignore it.")
        }),
        CodeKind::Login => ("login", |code| {
            format!("SafeLife login code: {code}. It expires in 10 minutes. If you did not ask for this, ignore it.")
        }),
    };
    let phone = match normalize_phone(str_field(body, "phone")) {
        Some(p) => p,
        None => return bad("Invalid phone number"),
    };
    if !sms_status(state).configured {
        audit(state, &format!("{action}.code_denied"), ip, Some(json!({ "reason": "channel-not-configured" })));
        return err(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({
                "success": false,
                "sent": false,
                "reason": "channel-not-configured",
                "error": "SMS verification is not configured yet — the code cannot be sent",
            }),
        );
    }
    if let Err(res) = check_turnstile(state, body, ip).await {
        return res;
    }
    let issued = match kind {
        CodeKind::Signup => issue_signup_code(state, &phone).await,
        CodeKind::Login => issue_login_code(state, &phone).await,
    };
    let code = match issued {
        Ok(c) => c,
        Err(msg) if msg.contains("Too many verification codes") => {
            // R1b: indistinguishable from a fresh send.
            audit(state, &format!("{action}.code_denied"), ip, Some(json!({ "reason": "per-phone-cap" })));
            return json_response(StatusCode::OK, json!({ "success": true, "sent": true }));
        }
        Err(msg) if msg.contains("could-not-persist-code") => {
            return err(
                StatusCode::BAD_GATEWAY,
                json!({
                    "success": false,
                    "sent": false,
                    "error": "The verification code could not be saved — please try again",
                }),
            );
        }
        Err(msg) => {
            return err(StatusCode::BAD_REQUEST, json!({ "success": false, "sent": false, "error": msg }));
        }
    };
    // Code stays issued even if SMS fails; response says so honestly.
    let sent = send_sms(state, &phone, &sms_text(&code)).await;
    audit(state, &format!("{action}.code_requested"), ip, Some(json!({ "sent": sent.sent })));
    if sent.sent == 0 {
        return err(
            StatusCode::BAD_GATEWAY,
            json!({
                "success": false,
                "sent": false,
                "reason": sent.reason.as_deref().unwrap_or("sms-failed"),
                "error": "The verification code could not be sent — please try again",
            }),
        );
    }
    json_response(StatusCode::OK, json!({ "success": true, "sent": true }))
}

// ---------- handlers ----------

async fn signup_request_code(
    State(state): State<AppState>,
    headers: HeaderMap,
    peer: PeerIp,
    bytes: Bytes,
) -> Response {
    let body = parse_body(&headers, &bytes);
    let ip = client_ip(&headers, &peer);
    let phone = normalize_phone(str_field(&body, "phone"));
    let first = match limit(&state, limits::PHONE_CODE, &middleware::phone_code_key(phone.as_deref(), None, &ip)) {
        Ok(d) => d,
        Err(res) => return res,
    };
    if let Err(res) = limit(&state, limits::CODE, &ip) {
        return res;
    }
    with_first_headers(request_code(&state, &body, &ip, CodeKind::Signup).await, limits::PHONE_CODE, &first)
}

async fn login_request_code(
    State(state): State<AppState>,
    headers: HeaderMap,
    peer: PeerIp,
    bytes: Bytes,
) -> Response {
    let body = parse_body(&headers, &bytes);
    let ip = client_ip(&headers, &peer);
    let phone = normalize_phone(str_field(&body, "phone"));
    let first = match limit(&state, limits::PHONE_CODE, &middleware::phone_code_key(phone.as_deref(), None, &ip)) {
        Ok(d) => d,
        Err(res) => return res,
    };
    if let Err(res) = limit(&state, limits::CODE, &ip) {
        return res;
    }
    with_first_headers(request_code(&state, &body, &ip, CodeKind::Login).await, limits::PHONE_CODE, &first)
}

/// phoneCodeLimiter -> trackingLimiter prelude for verify/legacy routes.
fn phone_then_tracking(
    state: &AppState,
    body: &Value,
    ip: &str,
) -> Result<RateDecision, Response> {
    let phone = normalize_phone(str_field(body, "phone"));
    let first = limit(state, limits::PHONE_CODE, &middleware::phone_code_key(phone.as_deref(), None, ip))?;
    limit(state, limits::TRACKING, ip)?;
    Ok(first)
}

async fn signup_verify_code(
    State(state): State<AppState>,
    headers: HeaderMap,
    peer: PeerIp,
    bytes: Bytes,
) -> Response {
    let body = parse_body(&headers, &bytes);
    let ip = client_ip(&headers, &peer);
    let first = match phone_then_tracking(&state, &body, &ip) {
        Ok(d) => d,
        Err(res) => return res,
    };
    let res = signup_verify_inner(&state, &body, &ip).await;
    with_first_headers(res, limits::PHONE_CODE, &first)
}

async fn signup_verify_inner(state: &AppState, body: &Value, ip: &str) -> Response {
    let phone = match normalize_phone(str_field(body, "phone")) {
        Some(p) => p,
        None => return bad("Invalid phone number"),
    };
    let code = str_field(body, "code");
    if !is_code_format(code) {
        return bad("Invalid verification code");
    }
    match verify_signup_code(state, &phone, code.unwrap()).await {
        Ok(proof) => {
            audit(state, "signup.verified", ip, None);
            json_response(StatusCode::OK, json!({ "success": true, "verified": true, "proof": proof }))
        }
        Err(msg) => {
            if msg.contains("Too many attempts") {
                record_strike(&format!("ip:{ip}"), "code-brute-force");
            }
            audit(state, "signup.verify_denied", ip, None);
            bad(VERIFY_FAILED)
        }
    }
}

async fn signup_complete(
    State(state): State<AppState>,
    headers: HeaderMap,
    peer: PeerIp,
    bytes: Bytes,
) -> Response {
    let body = parse_body(&headers, &bytes);
    let ip = client_ip(&headers, &peer);
    let phone = normalize_phone(str_field(&body, "phone"));
    let proof = str_field(&body, "proof").unwrap_or("");
    let contact_email = str_field(&body, "email").unwrap_or("").trim();
    let password = str_field(&body, "password").unwrap_or("");
    let name = str_field(&body, "name").unwrap_or("").trim();
    let first_name = str_field(&body, "firstName").unwrap_or("").trim();
    let last_name = str_field(&body, "lastName").unwrap_or("").trim();
    let date_of_birth = str_field(&body, "dateOfBirth").unwrap_or("");
    // H3: server password minimum 8 (JS length = UTF-16 units).
    if phone.is_none()
        || proof.is_empty()
        || !is_valid_email(contact_email)
        || password.encode_utf16().count() < 8
        || !is_valid_name(name)
    {
        return bad("Invalid signup details");
    }
    if (!first_name.is_empty() && !is_valid_name(first_name))
        || (!last_name.is_empty() && !is_valid_name(last_name))
    {
        return bad("Invalid signup details");
    }
    let phone = phone.unwrap();
    // H15: DOB checked BEFORE the proof is consumed.
    match middleware::age_years_from_dob(date_of_birth) {
        None => return bad("A valid date of birth (YYYY-MM-DD) is required"),
        Some(age) if age < 13 => return bad("You must be at least 13 years old to use SafeLife"),
        _ => {}
    }
    let mut rec = match signup_store().load(&state.supabase, &phone).await {
        Some(rec) if verify_signup_proof(&state.config, &phone, proof, &rec, now_unix_ms()) => rec,
        _ => {
            audit(&state, "signup.complete_denied", &ip, None);
            return bad("Invalid or expired proof — please verify your phone again");
        }
    };
    // Single-use: consume BEFORE creating the account.
    rec.proof = None;
    rec.updated_at = Some(now_iso());
    let _ = signup_store().save(&state.supabase, &rec).await;
    // M-16 duplicate-phone pre-check (suffix); only a positive hit
    // blocks, DB miss/error fails open to the Admin create backstop.
    let digits: String = phone.chars().filter(|c| c.is_ascii_digit()).collect();
    if digits.len() >= 10 {
        let suffix = &digits[digits.len() - 10..];
        if state.supabase.select_by_suffix("profiles", "phone", suffix).await.is_ok() {
            return bad("Could not create account — please try again");
        }
    }
    let auth_email = phone_to_auth_email(&phone);
    let created = admin_create_user(&state, &auth_email, password, name, &phone, date_of_birth, contact_email).await;
    let user_id = match created {
        Ok(id) => id,
        Err(reason) if reason == "not_configured" => {
            return err(
                StatusCode::SERVICE_UNAVAILABLE,
                json!({ "success": false, "error": "Account creation is not configured yet" }),
            );
        }
        Err(reason) => {
            eprintln!("❌ signup complete failed: {reason}");
            return bad("Could not create account — please try again");
        }
    };
    audit(&state, "signup.completed", &ip, None);
    // M1: DOB into the server-owned profiles column, best-effort.
    if let Some(id) = user_id {
        let saved = state
            .supabase
            .upsert(
                "profiles",
                json!({
                    "id": id,
                    "first_name": name,
                    "last_name": "",
                    "email": contact_email,
                    "phone": phone,
                    "date_of_birth": date_of_birth,
                }),
            )
            .await;
        if let Err(reason) = saved {
            eprintln!("❌ signup complete: profiles DOB write failed: {reason}");
        }
    }
    json_response(StatusCode::OK, json!({ "success": true }))
}

async fn profile_dob(
    State(state): State<AppState>,
    user: AuthUser,
    headers: HeaderMap,
    peer: PeerIp,
    bytes: Bytes,
) -> Response {
    let body = parse_body(&headers, &bytes);
    let ip = client_ip(&headers, &peer);
    let date_of_birth = str_field(&body, "dateOfBirth").unwrap_or("");
    match middleware::age_years_from_dob(date_of_birth) {
        None => return bad("A valid date of birth (YYYY-MM-DD) is required"),
        Some(age) if age < 13 => return bad("You must be at least 13 years old to use SafeLife"),
        _ => {}
    }
    // N-06: server-owned profiles column wins; metadata only as
    // fallback when no column value exists.
    let profile = state.supabase.select_one("profiles", &user.id).await;
    let existing = match &profile {
        Ok(row) => match row.get("date_of_birth").and_then(Value::as_str) {
            Some(dob) if !dob.is_empty() => Some(dob.to_string()),
            _ => user.date_of_birth.clone(),
        },
        Err(_) => user.date_of_birth.clone(),
    };
    if let Some(existing) = existing.filter(|e| !e.is_empty()) {
        if existing == date_of_birth {
            return json_response(StatusCode::OK, json!({ "ok": true }));
        }
        return bad("Date of birth is already set and cannot be changed");
    }
    match admin_update_user(&state, &user.id, json!({ "date_of_birth": date_of_birth })).await {
        Ok(()) => {}
        Err(reason) if reason == "not_configured" => {
            return err(
                StatusCode::SERVICE_UNAVAILABLE,
                json!({ "success": false, "error": "Date of birth cannot be saved yet — please try again" }),
            );
        }
        Err(reason) => {
            eprintln!("❌ profile dob update failed: {reason}");
            return err(
                StatusCode::BAD_GATEWAY,
                json!({ "success": false, "error": "Could not save your date of birth — please try again" }),
            );
        }
    }
    let saved = state
        .supabase
        .upsert("profiles", json!({ "id": user.id, "date_of_birth": date_of_birth }))
        .await;
    if let Err(reason) = saved {
        eprintln!("❌ profile dob: profiles DOB write failed: {reason}");
    }
    audit(&state, "profile.dob_set", &ip, None);
    json_response(StatusCode::OK, json!({ "ok": true }))
}

fn retry_after(mut res: Response, secs: i64) -> Response {
    if let Ok(v) = HeaderValue::from_str(&secs.to_string()) {
        res.headers_mut().insert(header::RETRY_AFTER, v);
    }
    res
}

async fn login_precheck(State(state): State<AppState>, headers: HeaderMap, bytes: Bytes) -> Response {
    let body = parse_body(&headers, &bytes);
    let email = str_field(&body, "email").unwrap_or("").trim();
    if !is_valid_email(email) {
        return bad("Invalid email");
    }
    let (allowed, retry) = check_login_precheck(&state, email).await;
    if !allowed {
        return retry_after(
            err(StatusCode::TOO_MANY_REQUESTS, json!({ "allowed": false, "retryAfterSeconds": retry })),
            retry,
        );
    }
    json_response(StatusCode::OK, json!({ "allowed": true }))
}

async fn login_failed(
    State(state): State<AppState>,
    headers: HeaderMap,
    peer: PeerIp,
    bytes: Bytes,
) -> Response {
    let body = parse_body(&headers, &bytes);
    let ip = client_ip(&headers, &peer);
    let email = str_field(&body, "email").unwrap_or("").trim();
    if !is_valid_email(email) {
        return bad("Invalid email");
    }
    if let Err(res) = check_turnstile(&state, &body, &ip).await {
        return res;
    }
    let (allowed, retry) = record_failed_login(&state, email).await;
    if !allowed {
        return retry_after(
            err(
                StatusCode::TOO_MANY_REQUESTS,
                json!({ "success": false, "allowed": false, "retryAfterSeconds": retry }),
            ),
            retry,
        );
    }
    json_response(StatusCode::OK, json!({ "success": true, "allowed": true }))
}

async fn login_legacy(
    State(state): State<AppState>,
    headers: HeaderMap,
    peer: PeerIp,
    bytes: Bytes,
) -> Response {
    let body = parse_body(&headers, &bytes);
    let ip = client_ip(&headers, &peer);
    let first = match phone_then_tracking(&state, &body, &ip) {
        Ok(d) => d,
        Err(res) => return res,
    };
    let res = login_legacy_inner(&state, &body, &ip).await;
    with_first_headers(res, limits::PHONE_CODE, &first)
}

async fn login_legacy_inner(state: &AppState, body: &Value, ip: &str) -> Response {
    // One generic failure for everything (no existence oracle).
    let generic = || bad("Invalid phone number or password");
    let phone = match normalize_phone(str_field(body, "phone")) {
        Some(p) => p,
        None => return generic(),
    };
    let password = str_field(body, "password").unwrap_or("");
    if password.is_empty() || !state.supabase.db_configured() {
        return generic();
    }
    let found = match state.supabase.select_by("profiles", "phone", &phone).await {
        Ok(row) => row,
        Err(_) => return generic(),
    };
    let legacy_email = match found.get("email").and_then(Value::as_str) {
        Some(e) if e.contains('@') => e.to_string(),
        _ => return generic(),
    };
    let auth_email = phone_to_auth_email(&phone);
    if legacy_email.to_lowercase() == auth_email.to_lowercase() {
        return generic();
    }
    let checked = match sign_in_with_password(state, &legacy_email, password).await {
        Ok(c) if c.user.get("id").and_then(Value::as_str).is_some() => c,
        _ => {
            audit(state, "login.legacy_denied", ip, None);
            return generic();
        }
    };
    let user_id = checked.user["id"].as_str().unwrap().to_string();
    if let Err(reason) = admin_update_user_email(state, &user_id, &auth_email).await {
        eprintln!("❌ legacy login: email migration failed: {reason}");
        return err(
            StatusCode::BAD_GATEWAY,
            json!({ "success": false, "error": "Could not complete sign-in — please try again" }),
        );
    }
    audit(state, "login.legacy_migrated", ip, None);
    json_response(
        StatusCode::OK,
        json!({
            "success": true,
            "accessToken": checked.access_token,
            "refreshToken": checked.refresh_token,
            "user": checked.user,
        }),
    )
}

async fn login_verify_code(
    State(state): State<AppState>,
    headers: HeaderMap,
    peer: PeerIp,
    bytes: Bytes,
) -> Response {
    let body = parse_body(&headers, &bytes);
    let ip = client_ip(&headers, &peer);
    let first = match phone_then_tracking(&state, &body, &ip) {
        Ok(d) => d,
        Err(res) => return res,
    };
    let res = login_verify_inner(&state, &body, &ip).await;
    with_first_headers(res, limits::PHONE_CODE, &first)
}

async fn login_verify_inner(state: &AppState, body: &Value, ip: &str) -> Response {
    let phone = match normalize_phone(str_field(body, "phone")) {
        Some(p) => p,
        None => return bad("Invalid phone number"),
    };
    let code = str_field(body, "code");
    if !is_code_format(code) {
        return bad("Invalid verification code");
    }
    if let Err(msg) = verify_login_code(state, &phone, code.unwrap()).await {
        if msg.contains("Too many attempts") {
            record_strike(&format!("ip:{ip}"), "code-brute-force");
        }
        audit(state, "login.verify_denied", ip, None);
        return bad(VERIFY_FAILED);
    }
    if !state.supabase.db_configured() {
        return err(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({ "success": false, "error": "Login by phone is not configured yet" }),
        );
    }
    let found = state.supabase.select_by("profiles", "phone", &phone).await;
    let row = match found {
        Ok(row) if row.get("email").and_then(Value::as_str).map(|e| e.contains('@')).unwrap_or(false) => row,
        Ok(_) => {
            audit(state, "login.verify_denied", ip, None);
            return bad(VERIFY_FAILED);
        }
        Err(reason) => {
            if reason != "not_found" {
                eprintln!("❌ login email lookup failed: {reason}");
            }
            audit(state, "login.verify_denied", ip, None);
            return bad(VERIFY_FAILED);
        }
    };
    let _ = row;
    audit(state, "login.verified", ip, None);
    // M3: derived auth email, never the contact email.
    json_response(StatusCode::OK, json!({ "success": true, "email": phone_to_auth_email(&phone) }))
}

async fn forgot_password(
    State(state): State<AppState>,
    headers: HeaderMap,
    peer: PeerIp,
    bytes: Bytes,
) -> Response {
    let body = parse_body(&headers, &bytes);
    let ip = client_ip(&headers, &peer);
    // resetLimiter -> phoneCodeLimiter -> trackingLimiter (Node order).
    let phone_norm = normalize_phone(str_field(&body, "phone"));
    let first = match limit(&state, limits::RESET, &middleware::reset_key(phone_norm.as_deref(), &ip)) {
        Ok(d) => d,
        Err(res) => return res,
    };
    if let Err(res) = limit(
        &state,
        limits::PHONE_CODE,
        &middleware::phone_code_key(phone_norm.as_deref(), None, &ip),
    ) {
        return res;
    }
    if let Err(res) = limit(&state, limits::TRACKING, &ip) {
        return res;
    }
    let res = forgot_inner(&state, &body, &ip).await;
    with_first_headers(res, limits::RESET, &first)
}

async fn forgot_inner(state: &AppState, body: &Value, ip: &str) -> Response {
    // ALWAYS the same generic success, hit or miss (2.3).
    let generic = || {
        json_response(
            StatusCode::OK,
            json!({
                "success": true,
                "message": "If an account exists for this number, a password reset link has been sent.",
            }),
        )
    };
    let phone = match normalize_phone(str_field(body, "phone")) {
        Some(p) => p,
        None => return bad("Invalid phone number"),
    };
    if let Err(res) = check_turnstile(state, body, ip).await {
        return res;
    }
    if !state.supabase.db_configured() {
        eprintln!("❌ forgot-password: database not configured — reset link cannot be minted");
        return generic();
    }
    let found = match state.supabase.select_by("profiles", "phone", &phone).await {
        Ok(row) => row,
        Err(reason) => {
            if reason != "not_found" {
                eprintln!("❌ forgot-password lookup failed: {reason}");
            }
            return generic();
        }
    };
    match generate_recovery_link(state, &phone).await {
        Err(reason) => {
            eprintln!("❌ forgot-password recovery link mint failed: {reason}");
            // H2 legacy fallback: GoTrue recovery on the contact email.
            if let Some(contact) = found.get("email").and_then(Value::as_str).filter(|e| e.contains('@')) {
                if let Err(reason) = recover_password(state, contact).await {
                    eprintln!("❌ forgot-password legacy reset send failed: {reason}");
                }
            }
        }
        Ok(Some(link)) => {
            // Deliver via Brevo; the link itself is never logged.
            let to = found.get("email").and_then(Value::as_str);
            let (ok, reason) = send_password_reset_link(state, to, &link).await;
            if !ok {
                eprintln!(
                    "⚠️  forgot-password: recovery link minted but not delivered — \
                     mail reason: {}. Set BREVO_API_KEY + BREVO_SENDER_EMAIL to close H1.",
                    reason.unwrap_or("")
                );
            }
        }
        Ok(None) => {}
    }
    audit(state, "password.reset_requested", ip, None);
    generic()
}

const SESSION_FRESH_MS: i64 = 15 * 60 * 1000;

fn is_session_fresh(user: &AuthUser) -> bool {
    // M6: lastSignInAt only — token iat refresh defeats freshness.
    match user.last_sign_in_at.as_deref().and_then(parse_iso_ms) {
        Some(t) => now_unix_ms() - t < SESSION_FRESH_MS,
        None => false,
    }
}

async fn delete_account(State(state): State<AppState>, user: AuthUser) -> Response {
    let user_id = user.id.clone();
    if !is_session_fresh(&user) {
        return err(StatusCode::UNAUTHORIZED, json!({ "success": false, "error": "REAUTH_REQUIRED" }));
    }
    let profile = state.supabase.select_one("profiles", &user_id).await;
    let phone = profile
        .ok()
        .and_then(|row| row.get("phone").and_then(Value::as_str).map(str::to_string))
        .filter(|p| !p.is_empty())
        .or_else(|| user.phone.clone().filter(|p| !p.is_empty()));
    // Unconfigured auth cannot delete — say so BEFORE wiping.
    if !auth_configured(&state) {
        return err(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({ "success": false, "error": "Account deletion is not configured yet" }),
        );
    }
    // WIPES FIRST (F-12.3R), auth user LAST. Node runs these in
    // parallel; sequential here — same failed-list order, same
    // all-attempted semantics, only latency differs.
    let mut wipes: Vec<(&str, Result<(), String>)> = Vec::new();
    wipes.push(("profiles", state.supabase.delete("profiles", "id", &user_id).await));
    wipes.push(("emergency_contacts", state.supabase.delete("emergency_contacts", "user_id", &user_id).await));
    wipes.push(("guardians", state.supabase.delete("guardians", "user_id", &user_id).await));
    wipes.push(("journeys", state.supabase.delete("journeys", "owner_id", &user_id).await));
    wipes.push(("sos_alerts", state.supabase.delete("sos_alerts", "owner_id", &user_id).await));
    wipes.push((
        "gnani_daily_usage",
        state.supabase.delete("gnani_daily_usage", "user_key", &format!("user:{user_id}")).await,
    ));
    if let Some(phone) = &phone {
        wipes.push(("signup_codes", state.supabase.delete("signup_codes", "phone", phone).await));
        wipes.push(("login_codes", state.supabase.delete("login_codes", "phone", phone).await));
    }
    wipes.push(("avatar", delete_avatar_object(&state, &user_id).await));
    let failed: Vec<&str> = wipes.iter().filter(|(_, r)| r.is_err()).map(|(name, _)| *name).collect();
    // In-memory rows wiped regardless of DB outcome (Node
    // deleteByOwner on alert/journey/guardian stores + code rows).
    crate::services::alert_store::delete_by_owner(&user_id);
    crate::services::journey_store::delete_by_owner(&user_id);
    crate::services::guardian_store::delete_by_owner(&user_id);
    if let Some(phone) = &phone {
        login_store().drop_phone(phone);
        signup_store().drop_phone(phone);
    }
    if !failed.is_empty() {
        eprintln!("❌ account wipe partial — failed tables: {}", failed.join(", "));
        return err(
            StatusCode::BAD_GATEWAY,
            json!({ "success": false, "error": "delete-partial", "failed": failed }),
        );
    }
    match admin_delete_user(&state, &user_id).await {
        Ok(()) => json_response(StatusCode::OK, json!({ "success": true })),
        Err(reason) if reason == "not_configured" => err(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({ "success": false, "error": "Account deletion is not configured yet" }),
        ),
        Err(reason) => {
            eprintln!("❌ account delete failed after wipe: {reason}");
            err(
                StatusCode::BAD_GATEWAY,
                json!({ "success": false, "error": "Could not delete account — please try again" }),
            )
        }
    }
}

pub fn router(state: AppState) -> Router<AppState> {
    // Tracking-only routes: IP layer (headers:false tier, as in Node).
    let tracked = Router::new()
        .route("/auth/signup/complete", post(signup_complete))
        .route("/auth/profile/dob", post(profile_dob))
        .route("/auth/login/precheck", post(login_precheck))
        .route("/auth/login/failed", post(login_failed))
        .route("/auth/account", delete(delete_account))
        .route_layer(middleware::rate_limit_layer(state.clone(), limits::TRACKING));

    // Phone/reset-keyed routes: tiers checked in-handler (parsed body).
    let keyed = Router::new()
        .route("/auth/signup/request-code", post(signup_request_code))
        .route("/auth/signup/verify-code", post(signup_verify_code))
        .route("/auth/login/legacy", post(login_legacy))
        .route("/auth/login/request-code", post(login_request_code))
        .route("/auth/login/verify-code", post(login_verify_code))
        .route("/auth/forgot-password", post(forgot_password));

    Router::new().merge(tracked).merge(keyed)
}

