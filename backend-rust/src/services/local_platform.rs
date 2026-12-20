//! LOCAL minimal ports of services owned by other units — dedupe at
//! merge: sms.normalizePhone + codeHash (auth), qstash + turnstile +
//! audit + featureLog/riskScore + strikes (platform/alerts),
//! delivery.publicBaseUrl/filterStoredContacts (alerts), alertStore
//! read + guardianAlert summary-messages (alerts). Behavior mirrors
//! Node; nothing here fakes a success Node would not report.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde_json::{json, Value};

use super::crypto::{b64_decode, b64url_encode, hex, hmac_sha256, random_bytes, scrypt, sha256, timing_safe_eq, unhex};
use super::jsutil::js_round;
use crate::state::AppState;
use crate::time::now_iso;

// --- sms.js normalizePhone ---

/// Explicit country code only: +E.164 passes, 91-prefixed 12-digit
/// becomes +91, bare 10-digit / 0-trunk rejected ("").
pub fn normalize_phone(phone: &str) -> String {
    let cleaned: String = phone
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-' && *c != '(' && *c != ')')
        .collect();
    let digits = cleaned.strip_prefix('+').unwrap_or(&cleaned);
    if !(10..=15).contains(&digits.len()) || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return String::new();
    }
    if cleaned.starts_with('+') {
        return cleaned;
    }
    if cleaned.len() == 12 && cleaned.starts_with("91") {
        return format!("+{cleaned}");
    }
    String::new()
}

pub fn normalize_phone_value(v: &Value) -> String {
    v.as_str().map(normalize_phone).unwrap_or_default()
}

// --- codeHash.js ---

pub fn hash_code(code: &str) -> String {
    let salt = random_bytes(16);
    let derived = scrypt(code.as_bytes(), &salt, 16384, 8, 1, 64);
    format!("scrypt${}${}", hex(&salt), hex(&derived))
}

pub fn verify_code_hash(code: &str, stored: &str, legacy_salt: Option<&str>) -> bool {
    if stored.is_empty() {
        return false;
    }
    if let Some(rest) = stored.strip_prefix("scrypt$") {
        let parts: Vec<&str> = rest.split('$').collect();
        if parts.len() != 2 {
            return false;
        }
        let derived = scrypt(code.as_bytes(), &unhex(parts[0]), 16384, 8, 1, 64);
        return timing_safe_eq(&derived, &unhex(parts[1]));
    }
    // Legacy salted SHA-256 hex: sha256("<salt>:<code>").
    let Some(salt) = legacy_salt.filter(|s| !s.is_empty()) else {
        return false;
    };
    let attempt = sha256(format!("{salt}:{code}").as_bytes());
    timing_safe_eq(&attempt, &unhex(stored))
}

// --- delivery.js publicBaseUrl + filterStoredContacts ---

pub fn public_base_url(state: &AppState) -> String {
    if let Some(explicit) = &state.config.public_base_url {
        let stripped = explicit.strip_suffix('/').unwrap_or(explicit);
        if !stripped.is_empty() {
            return stripped.to_string();
        }
    }
    if let Some(vercel) = &state.config.vercel_url {
        if !vercel.is_empty() {
            return format!("https://{vercel}");
        }
    }
    String::new()
}

pub struct StoredContacts {
    pub contacts: Vec<Value>,
    pub dropped: usize,
}

/// N-02: only server-stored emergency contacts survive; fail OPEN
/// (pass through, logged) when the DB is unconfigured/unreadable.
pub async fn filter_stored_contacts(
    state: &AppState,
    user_id: &str,
    contacts: Vec<Value>,
) -> StoredContacts {
    if contacts.is_empty() {
        return StoredContacts { contacts, dropped: 0 };
    }
    if user_id.is_empty() || !state.supabase.db_configured() {
        println!("⚠️ SOS contacts unverified — stored-contacts DB unavailable, passing contacts through");
        return StoredContacts { contacts, dropped: 0 };
    }
    let rows = match state
        .supabase
        .select_many("emergency_contacts", "user_id", user_id, "")
        .await
    {
        Ok(rows) => rows,
        Err(reason) => {
            println!("⚠️ SOS contacts unverified — emergency_contacts lookup failed, passing contacts through: {reason}");
            return StoredContacts { contacts, dropped: 0 };
        }
    };
    let stored: Vec<String> = rows
        .iter()
        .map(|r| normalize_phone_value(r.get("phone").unwrap_or(&Value::Null)))
        .filter(|p| !p.is_empty())
        .collect();
    let total = contacts.len();
    let kept: Vec<Value> = contacts
        .into_iter()
        .filter(|c| {
            let phone = c.get("phone").and_then(|v| v.as_str()).unwrap_or("");
            !phone.is_empty() && stored.contains(&normalize_phone(phone))
        })
        .collect();
    let dropped = total - kept.len();
    StoredContacts { contacts: kept, dropped }
}

// --- qstash.js ---

fn allowed_origins(state: &AppState) -> Vec<String> {
    let mut origins = Vec::new();
    if let Some(explicit) = &state.config.public_base_url {
        let stripped = explicit.strip_suffix('/').unwrap_or(explicit);
        if !stripped.is_empty() {
            origins.push(stripped.to_string());
        }
    }
    if let Some(vercel) = &state.config.vercel_url {
        if !vercel.is_empty() {
            origins.push(format!("https://{vercel}"));
        }
    }
    origins
}

fn url_origin(url: &str) -> Option<String> {
    let (scheme, rest) = url.split_once("://")?;
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next().filter(|a| !a.is_empty())?;
    Some(format!("{scheme}://{authority}"))
}

/// publishDelayed: (queued, reason). Node throws TypeError on a
/// malformed URL / non-positive delay (an unhandled rejection in
/// Express 4); here those map to queued:false "publish-failed" —
/// only reachable with a malformed PUBLIC_BASE_URL, noted in report.
pub async fn publish_delayed(
    state: &AppState,
    url: &str,
    body: Value,
    delay_seconds: i64,
    deduplication_id: Option<&str>,
) -> (bool, Option<String>) {
    let Some(token) = state.config.qstash_token.as_ref().filter(|t| !t.is_empty()) else {
        return (false, Some("not-configured".into()));
    };
    if delay_seconds <= 0 {
        return (false, Some("publish-failed".into()));
    }
    let Some(origin) = url_origin(url) else {
        return (false, Some("publish-failed".into()));
    };
    if !allowed_origins(state).contains(&origin) {
        return (false, Some("destination-not-allowed".into()));
    }
    let mut req = state
        .http
        .post(format!("https://qstash.upstash.io/v2/publish/{url}"))
        .timeout(Duration::from_secs(10))
        .header("Authorization", format!("Bearer {token}"))
        .header("Upstash-Delay", format!("{delay_seconds}s"))
        .header("Content-Type", "application/json")
        .json(&body);
    if let Some(dedupe) = deduplication_id {
        req = req.header("Upstash-Deduplication-Id", dedupe);
    }
    match req.send().await {
        Ok(resp) if resp.status().is_success() => (true, None),
        Ok(resp) => {
            println!("❌ QStash publish failed: Request failed with status code {}", resp.status().as_u16());
            (false, Some("transport-error".into()))
        }
        Err(e) => {
            println!("❌ QStash publish failed: {e}");
            (false, Some("transport-error".into()))
        }
    }
}

pub struct QstashSig {
    pub ok: bool,
    pub skipped: bool,
    pub reason: Option<String>,
}

fn verify_jwt_with_key(signature: &str, key: &str, body: &str, url: Option<&str>) -> Result<(), String> {
    if key.is_empty() {
        return Err("no-key-or-signature".into());
    }
    let parts: Vec<&str> = signature.split('.').collect();
    if parts.len() != 3 {
        return Err("malformed-signature".into());
    }
    let decode = |s: &str| b64_decode(&s.replace('-', "+").replace('_', "/"));
    let header: Value = serde_json::from_slice(&decode(parts[0]))
        .map_err(|_| "malformed-signature".to_string())?;
    let payload: Value = serde_json::from_slice(&decode(parts[1]))
        .map_err(|_| "malformed-signature".to_string())?;
    if header.get("alg").and_then(|v| v.as_str()) != Some("HS256")
        || header.get("typ").and_then(|v| v.as_str()) != Some("JWT")
    {
        return Err("wrong-alg".into());
    }
    let expected = hmac_sha256(key.as_bytes(), format!("{}.{}", parts[0], parts[1]).as_bytes());
    if !timing_safe_eq(&decode(parts[2]), &expected) {
        return Err("bad-signature".into());
    }
    if payload.get("iss").and_then(|v| v.as_str()) != Some("Upstash") {
        return Err("wrong-issuer".into());
    }
    if let Some(url) = url {
        if payload.get("sub").and_then(|v| v.as_str()) != Some(url) {
            return Err("wrong-subject".into());
        }
    }
    let now_sec = crate::time::now_unix_ms() / 1000;
    if let Some(exp) = payload.get("exp").and_then(|v| v.as_f64()) {
        if now_sec as f64 > exp + 30.0 {
            return Err("expired".into());
        }
    }
    if let Some(nbf) = payload.get("nbf").and_then(|v| v.as_f64()) {
        if (now_sec as f64) < nbf - 30.0 {
            return Err("not-yet-valid".into());
        }
    }
    if let Some(claimed) = payload.get("body").and_then(|v| v.as_str()) {
        let body_hash = b64url_encode(&sha256(body.as_bytes()));
        if body_hash != claimed.trim_end_matches('=') {
            return Err("body-mismatch".into());
        }
    }
    Ok(())
}

/// verifyQstashSignature: skipped (ok) only while no signing keys.
pub fn verify_qstash_signature(
    state: &AppState,
    signature: Option<&str>,
    body: &Value,
    path: &str,
    base: &str,
) -> QstashSig {
    let current = state.config.qstash_current_signing_key.as_deref().unwrap_or("");
    let next = state.config.qstash_next_signing_key.as_deref().unwrap_or("");
    if current.is_empty() && next.is_empty() {
        static WARNED: OnceLock<()> = OnceLock::new();
        WARNED.get_or_init(|| {
            println!("⚠️ QStash signing keys NOT configured (QSTASH_CURRENT_SIGNING_KEY / QSTASH_NEXT_SIGNING_KEY) — callback signature verification is SKIPPED; callbacks authenticate by HMAC body token only. Set the keys in the hosting dashboard for the full check.");
        });
        return QstashSig { ok: true, skipped: true, reason: Some("signing-keys-not-configured".into()) };
    }
    let Some(signature) = signature.filter(|s| !s.is_empty()) else {
        return QstashSig { ok: false, skipped: false, reason: Some("missing-signature".into()) };
    };
    // Re-serialized body, insertion order preserved (serde preserve_order).
    let body_str = serde_json::to_string(body).unwrap_or_default();
    let url = if !base.is_empty() && !path.is_empty() {
        Some(format!("{}{}", base.strip_suffix('/').unwrap_or(base), path))
    } else {
        None
    };
    let mut last_reason = "bad-signature".to_string();
    for key in [current, next].into_iter().filter(|k| !k.is_empty()) {
        match verify_jwt_with_key(signature, key, &body_str, url.as_deref()) {
            Ok(()) => return QstashSig { ok: true, skipped: false, reason: None },
            Err(reason) => last_reason = reason,
        }
    }
    QstashSig { ok: false, skipped: false, reason: Some(last_reason) }
}

// --- turnstile.js ---

/// Fail-open while TURNSTILE_SECRET_KEY unset (warned once).
pub async fn verify_turnstile(state: &AppState, token: Option<&str>) -> bool {
    let Some(secret) = state.config.turnstile_secret_key.as_ref().filter(|s| !s.is_empty()) else {
        static WARNED: OnceLock<()> = OnceLock::new();
        WARNED.get_or_init(|| {
            eprintln!("⚠️  TURNSTILE_SECRET_KEY is not set — code requests skip human verification (fail-open). Set it in Vercel env once the Cloudflare Turnstile keys exist.");
        });
        return true;
    };
    let Some(token) = token.filter(|t| !t.is_empty()) else {
        return false;
    };
    let form = format!(
        "secret={}&response={}",
        super::jsutil::encode_uri_component(secret),
        super::jsutil::encode_uri_component(token)
    );
    // URLSearchParams encodes space as '+'; encodeURIComponent as %20 —
    // both decode identically at Cloudflare.
    let resp = state
        .http
        .post("https://challenges.cloudflare.com/turnstile/v0/siteverify")
        .timeout(Duration::from_secs(10))
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(form)
        .send()
        .await;
    match resp {
        Ok(r) => r
            .json::<Value>()
            .await
            .map(|d| d.get("success").and_then(|v| v.as_bool()).unwrap_or(false))
            .unwrap_or(false),
        Err(_) => false,
    }
}

// --- audit.js ---

pub fn fingerprint(presented_key: Option<&str>) -> String {
    match presented_key.filter(|k| !k.is_empty()) {
        None => "none".into(),
        Some(key) => hex(&sha256(key.as_bytes()))[..16].to_string(),
    }
}

/// audit(): stdout JSON line + fire-and-forget Postgres mirror.
/// Never delays or fails the request it observes.
pub fn audit(
    state: &AppState,
    action: &str,
    actor_key: Option<&str>,
    user_id: Option<&str>,
    ip: Option<&str>,
    meta: Option<Value>,
) {
    let actor = match user_id.filter(|u| !u.is_empty()) {
        Some(uid) => uid.to_string(),
        None => fingerprint(actor_key),
    };
    let mut entry = json!({ "ts": now_iso(), "audit": true, "action": action, "actor": actor });
    if let Some(ip) = ip.filter(|i| !i.is_empty()) {
        entry["ip"] = json!(ip);
    }
    if let Some(meta) = &meta {
        entry["meta"] = meta.clone();
    }
    println!("{}", serde_json::to_string(&entry).unwrap_or_default());
    if state.supabase.db_configured() {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let supabase = state.supabase.clone();
            let row = json!({
                "ts": entry["ts"].clone(),
                "action": action,
                "actor": entry["actor"].clone(),
                "ip": ip.filter(|i| !i.is_empty()),
                "alert_id": meta.as_ref()
                    .and_then(|m| m.get("alertId"))
                    .filter(|v| !v.is_null() && v.as_str() != Some(""))
                    .cloned()
                    .unwrap_or(Value::Null),
                "meta": meta,
            });
            handle.spawn(async move {
                let _ = supabase.upsert("audit_events", row).await;
            });
        }
    }
}

// --- strikes.js recordStrike (only what guardians verify needs) ---

fn strikes() -> &'static Mutex<HashMap<String, Vec<(String, i64)>>> {
    static STRIKES: OnceLock<Mutex<HashMap<String, Vec<(String, i64)>>>> = OnceLock::new();
    STRIKES.get_or_init(|| Mutex::new(HashMap::new()))
}

pub fn record_strike(actor: &str, reason: &str, now_ms: i64) -> usize {
    if actor.is_empty() {
        return 0;
    }
    let mut map = strikes().lock().unwrap();
    let list = map.entry(actor.to_string()).or_default();
    list.retain(|(_, at)| *at > now_ms - 24 * 60 * 60 * 1000);
    list.push((reason.to_string(), now_ms));
    list.len()
}

// --- featureLog.js + riskScore.js (journey input slice) ---

fn feature_ring() -> &'static Mutex<Vec<Value>> {
    static RING: OnceLock<Mutex<Vec<Value>>> = OnceLock::new();
    RING.get_or_init(|| Mutex::new(Vec::new()))
}

/// Anonymised journey feature row, fire-and-forget. localHour is the
/// only input the journey route passes besides tz; the tz->hour
/// fallback (Intl) has no Rust equivalent here, so a tz-only input
/// records hourOfDay null (unknown) instead of Node's computed hour.
pub fn log_journey_feature_event(
    state: &AppState,
    lat: f64,
    lng: f64,
    local_hour: &Value,
    contacts_count: usize,
    route_points: usize,
) {
    let hour = local_hour
        .as_f64()
        .filter(|h| h.is_finite() && (0.0..=23.0).contains(h))
        .map(|h| h.floor());
    let is_night = hour.map(|h| h >= 22.0 || h < 5.0);
    // scoreRisk with areaType "other" (45) and no duration/deviation.
    let mut score = 45.0;
    if let (Some(h), Some(night)) = (hour, is_night) {
        if night {
            score += 25.0;
        } else if h >= 18.0 {
            score += 10.0;
        }
    }
    let score = js_round(score).clamp(0.0, 100.0);
    let band = if score >= 65.0 {
        "HIGH"
    } else if score >= 40.0 {
        "MODERATE"
    } else {
        "LOW"
    };
    let coarse = |v: f64, min: f64, max: f64| {
        if v.is_finite() && v >= min && v <= max {
            json!(js_round(v * 100.0) / 100.0)
        } else {
            Value::Null
        }
    };
    let features = json!({
        "hourOfDay": hour.map(|h| json!(h as i64)).unwrap_or(Value::Null),
        "isNight": is_night.map(|n| json!(n)).unwrap_or(Value::Null),
        "areaType": "other",
        "routeDurationS": null,
        "routeDistanceM": null,
        "deviationM": null,
        "incidentDensity": null,
    });
    let row = json!({
        "kind": "journey",
        "cellLat": coarse(lat, -90.0, 90.0),
        "cellLng": coarse(lng, -180.0, 180.0),
        "features": features,
        "extra": { "contactsCount": contacts_count, "routePoints": route_points },
        "score": score as i64,
        "band": band,
        "modelVersion": "rules-v1",
        "ts": now_iso(),
    });
    {
        let mut ring = feature_ring().lock().unwrap();
        ring.push(row.clone());
        if ring.len() > 200 {
            let excess = ring.len() - 200;
            ring.drain(..excess);
        }
    }
    if state.supabase.db_configured() {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let supabase = state.supabase.clone();
            let mut merged = row["features"].clone();
            merged["contactsCount"] = json!(contacts_count);
            merged["routePoints"] = json!(route_points);
            let db_row = json!({
                "kind": "journey",
                "cell_lat": row["cellLat"].clone(),
                "cell_lng": row["cellLng"].clone(),
                "features": merged,
                "score": row["score"].clone(),
                "band": band,
                "model_version": "rules-v1",
                "ts": row["ts"].clone(),
            });
            handle.spawn(async move {
                let _ = supabase.upsert("feature_events", db_row).await;
            });
        }
    }
}

// --- alertStore read + guardianAlert summary (alerts unit owns) ---

fn alert_from_row(row: &Value) -> Value {
    let get = |k: &str| row.get(k).cloned().unwrap_or(Value::Null);
    json!({
        "id": get("id"),
        "state": get("state"),
        "ownerId": get("owner_id"),
        "createdAt": get("created_at"),
        "updatedAt": get("updated_at"),
        "lat": get("lat"),
        "lng": get("lng"),
        "locationAt": get("location_at"),
        "guardians": get("guardians"),
    })
}

/// alertStore.get, DB half only: the alerts unit's in-memory store is
/// not visible from here, so an unconfigured DB reads as not-found
/// (Node same-instance memory would find it — dedupe at merge).
pub async fn get_alert(state: &AppState, id: &str) -> Option<Value> {
    if !state.supabase.db_configured() {
        return None;
    }
    state.supabase.select_one("sos_alerts", id).await.ok().map(|row| alert_from_row(&row))
}

/// findAlertsForGuardian: Node scans memory only; here the DB mirror
/// is queried per live state (superset across instances, empty when
/// unconfigured — same as a fresh Node instance). Oldest first,
/// approximating Node's insertion order.
pub async fn find_alerts_for_guardian(state: &AppState, guardian_id: &str) -> Vec<Value> {
    if guardian_id.is_empty() || !state.supabase.db_configured() {
        return Vec::new();
    }
    let mut found = Vec::new();
    for alert_state in ["delivered", "acked", "failed"] {
        if let Ok(rows) = state
            .supabase
            .select_many("sos_alerts", "state", alert_state, "created_at.asc")
            .await
        {
            for row in rows {
                let alert = alert_from_row(&row);
                let has_response = alert
                    .get("guardians")
                    .and_then(|g| g.get("responses"))
                    .and_then(|r| r.get(guardian_id))
                    .map(|r| !r.is_null())
                    .unwrap_or(false);
                if has_response {
                    found.push(alert);
                }
            }
        }
    }
    found.sort_by(|a, b| {
        a.get("createdAt").and_then(|v| v.as_str()).unwrap_or("")
            .cmp(b.get("createdAt").and_then(|v| v.as_str()).unwrap_or(""))
    });
    found
}

/// guardianAlertSummary(...).messages — the only summary field the
/// guardians route reads.
pub fn guardian_alert_messages(guardians: &Value) -> Value {
    let messages = guardians
        .get("messages")
        .and_then(|m| m.as_array())
        .cloned()
        .unwrap_or_default();
    Value::Array(
        messages
            .into_iter()
            .map(|mut m| {
                let from = m.get("from").and_then(|v| v.as_str()).unwrap_or("").to_string();
                let name = if from == "victim" {
                    Value::Null
                } else {
                    guardians
                        .get("responses")
                        .and_then(|r| r.get(&from))
                        .and_then(|r| r.get("name"))
                        .cloned()
                        .unwrap_or(Value::Null)
                };
                if m.is_object() {
                    m["name"] = name;
                }
                m
            })
            .collect(),
    )
}
