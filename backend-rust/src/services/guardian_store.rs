//! Port of Backend/services/guardianStore.js — bounded in-memory
//! store (1000, oldest pending evicted, verified never evicted)
//! keyed by id + phone, Postgres mirror (code hash + request ledger
//! included). save() awaited-ness differs per route in Node, so both
//! forms exist here: `save` (fire-and-forget mirror) and
//! `save_awaited` (mirror result the code routes branch on).

use std::sync::{Mutex, OnceLock};

use serde_json::{json, Value};

use super::local_platform::normalize_phone;
use crate::state::AppState;

pub const MAX_GUARDIANS: usize = 1000;

fn memory() -> &'static Mutex<Vec<Value>> {
    static MEMORY: OnceLock<Mutex<Vec<Value>>> = OnceLock::new();
    MEMORY.get_or_init(|| Mutex::new(Vec::new()))
}

pub fn to_row(guardian: &Value) -> Value {
    let get = |k: &str| guardian.get(k).cloned().unwrap_or(Value::Null);
    let verification = guardian.get("verification").cloned().unwrap_or(Value::Null);
    json!({
        "id": get("id"),
        "user_id": guardian.get("userId").and_then(|v| v.as_str()).unwrap_or(""),
        "name": guardian.get("name").and_then(|v| v.as_str()).unwrap_or(""),
        "phone": get("phone"),
        "role": get("role"),
        "state": get("state"),
        "available": get("available"),
        "verified_at": get("verifiedAt"),
        "code_hash": verification.get("hash").cloned().unwrap_or(Value::Null),
        "code_salt": verification.get("salt").cloned().unwrap_or(Value::Null),
        "code_expires_at": verification.get("expiresAt").cloned().unwrap_or(Value::Null),
        "code_attempts": verification.get("attempts").cloned().unwrap_or(json!(0)),
        "code_requests": guardian.get("codeRequests").filter(|v| v.is_array()).cloned().unwrap_or(json!([])),
        "created_at": get("createdAt"),
        "updated_at": get("updatedAt"),
    })
}

pub fn from_row(row: &Value) -> Value {
    let get = |k: &str| row.get(k).cloned().unwrap_or(Value::Null);
    let verification = match row.get("code_hash").filter(|v| !v.is_null()) {
        Some(hash) => json!({
            "hash": hash.clone(),
            "salt": row.get("code_salt").filter(|v| !v.is_null()).cloned().unwrap_or(json!("")),
            "expiresAt": get("code_expires_at"),
            "attempts": row.get("code_attempts").filter(|v| !v.is_null()).cloned().unwrap_or(json!(0)),
        }),
        None => Value::Null,
    };
    json!({
        "id": get("id"),
        "userId": row.get("user_id").and_then(|v| v.as_str()).unwrap_or(""),
        "name": row.get("name").and_then(|v| v.as_str()).unwrap_or(""),
        "phone": get("phone"),
        "role": get("role"),
        "state": get("state"),
        "available": row.get("available").map(|v| v.as_bool().unwrap_or(false)).unwrap_or(false),
        "verifiedAt": get("verified_at"),
        "createdAt": get("created_at"),
        "updatedAt": get("updated_at"),
        "verification": verification,
        "codeRequests": row.get("code_requests").filter(|v| v.is_array()).cloned().unwrap_or(json!([])),
    })
}

fn save_memory_locked(mem: &mut Vec<Value>, guardian: &Value) -> bool {
    let id = guardian.get("id").and_then(|v| v.as_str()).unwrap_or("");
    if let Some(slot) = mem.iter_mut().find(|g| g.get("id").and_then(|v| v.as_str()) == Some(id)) {
        *slot = guardian.clone();
        return true;
    }
    if mem.len() >= MAX_GUARDIANS {
        let mut i = 0;
        while mem.len() >= MAX_GUARDIANS && i < mem.len() {
            if mem[i].get("state").and_then(|v| v.as_str()) != Some("verified") {
                mem.remove(i);
            } else {
                i += 1;
            }
        }
        if mem.len() >= MAX_GUARDIANS {
            return false;
        }
    }
    mem.push(guardian.clone());
    true
}

fn spawn_mirror(state: &AppState, guardian: &Value) {
    if !state.supabase.db_configured() {
        return;
    }
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        let supabase = state.supabase.clone();
        let row = to_row(guardian);
        handle.spawn(async move {
            let _ = supabase.upsert("guardians", row).await;
        });
    }
}

/// Node save() un-awaited: false = full of verified; mirror spawned.
pub fn save(state: &AppState, guardian: &Value) -> bool {
    let ok = save_memory_locked(&mut memory().lock().unwrap(), guardian);
    if ok {
        spawn_mirror(state, guardian);
    }
    ok
}

pub enum SaveOutcome {
    /// Store full of verified guardians (Node save() === false).
    Full,
    /// DB unconfigured (Node save() === undefined — routes proceed).
    NotConfigured,
    MirrorOk,
    MirrorFailed(String),
}

/// Node save() awaited: memory first, then the mirror result.
pub async fn save_awaited(state: &AppState, guardian: &Value) -> SaveOutcome {
    if !save_memory_locked(&mut memory().lock().unwrap(), guardian) {
        return SaveOutcome::Full;
    }
    if !state.supabase.db_configured() {
        return SaveOutcome::NotConfigured;
    }
    match state.supabase.upsert("guardians", to_row(guardian)).await {
        Ok(()) => SaveOutcome::MirrorOk,
        Err(reason) => SaveOutcome::MirrorFailed(reason),
    }
}

pub async fn get(state: &AppState, id: &str) -> Option<Value> {
    if let Some(g) = memory()
        .lock()
        .unwrap()
        .iter()
        .find(|g| g.get("id").and_then(|v| v.as_str()) == Some(id))
    {
        return Some(g.clone());
    }
    if !state.supabase.db_configured() {
        return None;
    }
    state.supabase.select_one("guardians", id).await.ok().map(|row| from_row(&row))
}

pub async fn get_by_phone(state: &AppState, phone: &str) -> Option<Value> {
    let clean = normalize_phone(phone);
    if clean.is_empty() {
        return None;
    }
    if let Some(g) = memory()
        .lock()
        .unwrap()
        .iter()
        .find(|g| g.get("phone").and_then(|v| v.as_str()) == Some(clean.as_str()))
    {
        return Some(g.clone());
    }
    if !state.supabase.db_configured() {
        return None;
    }
    let row = state.supabase.select_by("guardians", "phone", &clean).await.ok()?;
    let guardian = from_row(&row);
    // Seed memory, never evicting for a seed.
    let mut mem = memory().lock().unwrap();
    if mem.len() < MAX_GUARDIANS
        && !mem.iter().any(|g| g.get("id") == guardian.get("id"))
    {
        mem.push(guardian.clone());
    }
    Some(guardian)
}

/// consumeCode: atomic conditional PATCH (id + code_hash +
/// code_attempts < 5). Returns (ok, consumed, reason).
pub async fn consume_code(
    state: &AppState,
    guardian_id: &str,
    expected_hash: &str,
    attempts: i64,
) -> (bool, bool, Option<String>) {
    if !state.supabase.db_configured() {
        return (false, false, Some("not_configured".into()));
    }
    let filters = [
        ("id", "eq", guardian_id.to_string()),
        ("code_hash", "eq", expected_hash.to_string()),
        ("code_attempts", "lt", "5".to_string()),
    ];
    let patch = json!({
        "code_hash": null,
        "code_expires_at": null,
        "code_attempts": attempts,
    });
    match state.supabase.conditional_update("guardians", &filters, patch).await {
        Ok(rows) => (true, !rows.is_empty(), None),
        Err(reason) => (false, false, Some(reason)),
    }
}

pub fn delete_by_owner(user_id: &str) -> usize {
    if user_id.is_empty() {
        return 0;
    }
    let mut mem = memory().lock().unwrap();
    let before = mem.len();
    mem.retain(|g| g.get("userId").and_then(|v| v.as_str()) != Some(user_id));
    before - mem.len()
}

pub fn clear_memory() {
    memory().lock().unwrap().clear();
}
pub fn size() -> usize {
    memory().lock().unwrap().len()
}
