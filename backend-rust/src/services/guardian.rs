//! Port of Backend/services/guardian.js — lifecycle + phone
//! verification. Pure, no I/O; code hashing is local_platform's
//! codeHash port (auth unit owns the canonical one — dedupe).

use serde_json::{json, Value};

use super::crypto::{random_code, random_uuid};
use super::jsutil::{js_len, parse_date_ms};
use super::local_platform::{hash_code, normalize_phone, verify_code_hash};
use crate::time::iso_from_unix_ms;

pub const GUARDIAN_ROLES: [&str; 4] = ["family", "friend", "volunteer", "security"];
pub const CODE_LENGTH: usize = 6;
pub const CODE_TTL_MS: i64 = 10 * 60 * 1000;
pub const MAX_CODE_ATTEMPTS: i64 = 5;
pub const MAX_CODES_PER_HOUR: usize = 3;
const CODE_REQUEST_WINDOW_MS: i64 = 60 * 60 * 1000;

pub fn create_guardian(
    user_id: &str,
    name: &str,
    phone: &str,
    role: &str,
    now_ms: i64,
) -> Result<Value, String> {
    let uid = user_id.trim();
    if uid.is_empty() || js_len(uid) > 128 {
        return Err("Invalid guardian user".into());
    }
    let clean_name = name.trim();
    if clean_name.is_empty() || js_len(clean_name) > 100 {
        return Err("Invalid guardian name".into());
    }
    let clean_phone = normalize_phone(phone);
    if clean_phone.is_empty() {
        return Err("Invalid phone number".into());
    }
    if !GUARDIAN_ROLES.contains(&role) {
        return Err("Invalid guardian role".into());
    }
    let created_at = iso_from_unix_ms(now_ms);
    Ok(json!({
        "id": random_uuid(),
        "userId": uid,
        "name": clean_name,
        "phone": clean_phone,
        "role": role,
        "state": "pending",
        "available": false,
        "verifiedAt": null,
        "createdAt": created_at,
        "updatedAt": created_at,
        "verification": null,
        "codeRequests": [],
    }))
}

/// issueCode: replaces any pending code; Err at the 3/hour cap.
/// Returns the plain code for the SMS adapter only — never a response.
pub fn issue_code(guardian: &mut Value, now_ms: i64) -> Result<String, String> {
    let window_start = now_ms - CODE_REQUEST_WINDOW_MS;
    let kept: Vec<Value> = guardian
        .get("codeRequests")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter(|t| t.as_f64().map(|f| f > window_start as f64).unwrap_or(false))
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    if kept.len() >= MAX_CODES_PER_HOUR {
        guardian["codeRequests"] = Value::Array(kept);
        return Err("Too many verification codes requested — try again later".into());
    }
    let mut kept = kept;
    kept.push(json!(now_ms));
    guardian["codeRequests"] = Value::Array(kept);
    let code = random_code(CODE_LENGTH);
    guardian["verification"] = json!({
        "hash": hash_code(&code),
        "salt": null,
        "expiresAt": iso_from_unix_ms(now_ms + CODE_TTL_MS),
        "attempts": 0,
    });
    guardian["updatedAt"] = json!(iso_from_unix_ms(now_ms));
    Ok(code)
}

/// verifyCode: wrong guesses count; 5th kills; expired/exhausted
/// cleared. Err messages are Node's (route maps all to one generic).
pub fn verify_code(guardian: &mut Value, code: &str, now_ms: i64) -> Result<(), String> {
    let verification = guardian.get("verification").cloned().unwrap_or(Value::Null);
    let Some(hash) = verification.get("hash").and_then(|v| v.as_str()).map(|s| s.to_string()) else {
        return Err("No verification code pending".into());
    };
    let expires = verification
        .get("expiresAt")
        .and_then(|v| v.as_str())
        .and_then(parse_date_ms);
    // Node: Date.parse(v.expiresAt) <= nowMs; NaN <= now is false.
    if expires.map(|e| e <= now_ms).unwrap_or(false) {
        guardian["verification"] = Value::Null;
        guardian["updatedAt"] = json!(iso_from_unix_ms(now_ms));
        return Err("Verification code expired — request a new code".into());
    }
    let salt = verification.get("salt").and_then(|v| v.as_str());
    if !verify_code_hash(code, &hash, salt) {
        let attempts = verification.get("attempts").and_then(|v| v.as_i64()).unwrap_or(0) + 1;
        if attempts >= MAX_CODE_ATTEMPTS {
            guardian["verification"] = Value::Null;
            guardian["updatedAt"] = json!(iso_from_unix_ms(now_ms));
            return Err("Too many attempts — request a new code".into());
        }
        guardian["verification"]["attempts"] = json!(attempts);
        guardian["updatedAt"] = json!(iso_from_unix_ms(now_ms));
        return Err(format!(
            "Invalid verification code ({} attempts left)",
            MAX_CODE_ATTEMPTS - attempts
        ));
    }
    guardian["state"] = json!("verified");
    guardian["verifiedAt"] = json!(iso_from_unix_ms(now_ms));
    guardian["verification"] = Value::Null;
    guardian["updatedAt"] = json!(iso_from_unix_ms(now_ms));
    Ok(())
}

pub fn set_available(guardian: &mut Value, available: bool, now_ms: i64) -> Result<(), String> {
    if guardian.get("state").and_then(|v| v.as_str()) != Some("verified") {
        return Err("Guardian must be verified before going available".into());
    }
    guardian["available"] = json!(available);
    guardian["updatedAt"] = json!(iso_from_unix_ms(now_ms));
    Ok(())
}

/// Owner-visible shape — code material never leaves the server.
pub fn to_public(guardian: &Value) -> Value {
    let get = |k: &str| guardian.get(k).cloned().unwrap_or(Value::Null);
    json!({
        "id": get("id"),
        "userId": get("userId"),
        "name": get("name"),
        "phone": get("phone"),
        "role": get("role"),
        "state": get("state"),
        "available": get("available"),
        "verifiedAt": get("verifiedAt"),
        "createdAt": get("createdAt"),
        "updatedAt": get("updatedAt"),
    })
}
