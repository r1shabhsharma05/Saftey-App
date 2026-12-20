//! Port of Backend/services/journeyStore.js — bounded in-memory store
//! (500, oldest finished evicted, live never evicted -> save refuses)
//! + fire-and-forget Postgres mirror. Module-level map = Node's
//! per-instance Map; DB reads do not seed memory (Node parity).

use std::sync::{Mutex, OnceLock};

use serde_json::{json, Value};

use crate::state::AppState;

pub const MAX_JOURNEYS: usize = 500;

fn memory() -> &'static Mutex<Vec<Value>> {
    static MEMORY: OnceLock<Mutex<Vec<Value>>> = OnceLock::new();
    MEMORY.get_or_init(|| Mutex::new(Vec::new()))
}

pub fn to_row(journey: &Value) -> Value {
    let get = |k: &str| journey.get(k).cloned().unwrap_or(Value::Null);
    json!({
        "id": get("id"),
        "state": get("state"),
        "owner_id": get("ownerId"),
        "user_name": journey.get("userName").and_then(|v| v.as_str()).unwrap_or(""),
        "origin_lat": journey.pointer("/origin/lat").cloned().unwrap_or(Value::Null),
        "origin_lng": journey.pointer("/origin/lng").cloned().unwrap_or(Value::Null),
        "dest_lat": journey.pointer("/destination/lat").cloned().unwrap_or(Value::Null),
        "dest_lng": journey.pointer("/destination/lng").cloned().unwrap_or(Value::Null),
        "destination_label": journey.pointer("/destination/label").cloned().unwrap_or(Value::Null),
        "expected_arrival_at": get("expectedArrivalAt"),
        "last_lat": get("lat"),
        "last_lng": get("lng"),
        "location_at": get("locationAt"),
        "last_moved_at": journey.get("lastMovedAt").filter(|v| !v.is_null())
            .or_else(|| journey.get("locationAt").filter(|v| !v.is_null()))
            .cloned().unwrap_or_else(|| get("createdAt")),
        "contacts": journey.get("contacts").filter(|v| v.is_array()).cloned().unwrap_or(json!([])),
        "check_in": get("checkIn"),
        "last_ok_at": get("lastOkAt"),
        "last_ok_reason": get("lastOkReason"),
        "escalation": journey.get("escalation").filter(|v| !v.is_null())
            .cloned().unwrap_or(json!({ "scheduled": [], "runs": [] })),
        "route": journey.get("route").filter(|v| v.is_array()).cloned().unwrap_or(json!([])),
        "created_at": get("createdAt"),
        "updated_at": get("updatedAt"),
    })
}

pub fn from_row(row: &Value) -> Value {
    let get = |k: &str| row.get(k).cloned().unwrap_or(Value::Null);
    json!({
        "id": get("id"),
        "state": get("state"),
        "ownerId": get("owner_id"),
        "userName": row.get("user_name").and_then(|v| v.as_str()).unwrap_or(""),
        "origin": { "lat": get("origin_lat"), "lng": get("origin_lng") },
        "destination": { "lat": get("dest_lat"), "lng": get("dest_lng"), "label": get("destination_label") },
        "expectedArrivalAt": get("expected_arrival_at"),
        "createdAt": get("created_at"),
        "updatedAt": get("updated_at"),
        "history": [],
        "lat": get("last_lat"),
        "lng": get("last_lng"),
        "locationAt": get("location_at"),
        "lastMovedAt": row.get("last_moved_at").filter(|v| !v.is_null())
            .or_else(|| row.get("location_at").filter(|v| !v.is_null()))
            .cloned().unwrap_or_else(|| get("created_at")),
        "checkIn": get("check_in"),
        "lastOkAt": get("last_ok_at"),
        "lastOkReason": get("last_ok_reason"),
        "escalation": row.get("escalation").filter(|v| !v.is_null())
            .cloned().unwrap_or(json!({ "scheduled": [], "runs": [] })),
        "contacts": row.get("contacts").filter(|v| v.is_array()).cloned().unwrap_or(json!([])),
        "route": row.get("route").filter(|v| v.is_array()).cloned().unwrap_or(json!([])),
    })
}

fn save_memory_locked(mem: &mut Vec<Value>, journey: &Value) -> bool {
    let id = journey.get("id").and_then(|v| v.as_str()).unwrap_or("");
    if let Some(slot) = mem.iter_mut().find(|j| j.get("id").and_then(|v| v.as_str()) == Some(id)) {
        *slot = journey.clone();
        return true;
    }
    if mem.len() >= MAX_JOURNEYS {
        // Evict oldest finished first; never a live journey (M7).
        let mut i = 0;
        while mem.len() >= MAX_JOURNEYS && i < mem.len() {
            if mem[i].get("state").and_then(|v| v.as_str()) != Some("active") {
                mem.remove(i);
            } else {
                i += 1;
            }
        }
        if mem.len() >= MAX_JOURNEYS {
            return false;
        }
    }
    mem.push(journey.clone());
    true
}

fn spawn_mirror(state: &AppState, journey: &Value) {
    if !state.supabase.db_configured() {
        return;
    }
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        let supabase = state.supabase.clone();
        let row = to_row(journey);
        handle.spawn(async move {
            let _ = supabase.upsert("journeys", row).await;
        });
    }
}

/// Node save(): false only when full of live journeys; mirror is
/// fire-and-forget and its result is never awaited by journey routes.
pub fn save(state: &AppState, journey: &Value) -> bool {
    let ok = save_memory_locked(&mut memory().lock().unwrap(), journey);
    if ok {
        spawn_mirror(state, journey);
    }
    ok
}

pub async fn get(state: &AppState, id: &str) -> Option<Value> {
    if let Some(j) = memory()
        .lock()
        .unwrap()
        .iter()
        .find(|j| j.get("id").and_then(|v| v.as_str()) == Some(id))
    {
        return Some(j.clone());
    }
    if !state.supabase.db_configured() {
        return None;
    }
    state.supabase.select_one("journeys", id).await.ok().map(|row| from_row(&row))
}

/// M6 reservation, atomic under the store lock: if a run with `key`
/// already exists (in-progress or done) -> None (already-ran).
/// Otherwise the reservation lands on the memory copy (seeding it
/// from the caller's snapshot when DB-loaded) and the updated record
/// is returned. When the store is full of live trips the memory
/// write is refused exactly as Node's ignored save() — the caller
/// still escalates from its snapshot, and a redelivery may re-run
/// (Node-identical residual).
pub fn try_reserve(state: &AppState, snapshot: &Value, reservation: Value) -> Option<Value> {
    let key = reservation.get("key").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let id = snapshot.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let mut mem = memory().lock().unwrap();
    let mut record = match mem.iter().find(|j| j.get("id").and_then(|v| v.as_str()) == Some(id.as_str())) {
        Some(existing) => existing.clone(),
        None => snapshot.clone(),
    };
    ensure_watch_fields(&mut record);
    let runs = record["escalation"]["runs"].as_array().cloned().unwrap_or_default();
    if runs.iter().any(|r| r.get("key").and_then(|v| v.as_str()) == Some(key.as_str())) {
        return None;
    }
    record["escalation"]["runs"].as_array_mut().unwrap().push(reservation);
    let stored = save_memory_locked(&mut mem, &record);
    drop(mem);
    if stored {
        spawn_mirror(state, &record);
    }
    Some(record)
}

/// Replace/remove a run by key on the memory copy (falling back to
/// the caller's snapshot when memory has no copy), mirror, and
/// return the resulting record.
pub fn settle_run(state: &AppState, snapshot: &Value, key: &str, run: Option<Value>) -> Value {
    let id = snapshot.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
    let mut mem = memory().lock().unwrap();
    let mut record = match mem.iter().find(|j| j.get("id").and_then(|v| v.as_str()) == Some(id.as_str())) {
        Some(existing) => existing.clone(),
        None => snapshot.clone(),
    };
    ensure_watch_fields(&mut record);
    let runs = record["escalation"]["runs"].as_array_mut().unwrap();
    match runs.iter().position(|r| r.get("key").and_then(|v| v.as_str()) == Some(key)) {
        Some(idx) => match run {
            Some(run) => runs[idx] = run,
            None => {
                runs.remove(idx);
            }
        },
        None => {
            if let Some(run) = run {
                runs.push(run);
            }
        }
    }
    let stored = save_memory_locked(&mut mem, &record);
    drop(mem);
    if stored {
        spawn_mirror(state, &record);
    }
    record
}

/// routes/journeys.js ensureWatchFields: pre-D17 records defensively.
pub fn ensure_watch_fields(journey: &mut Value) {
    if !journey.get("escalation").map(|e| e.is_object()).unwrap_or(false) {
        journey["escalation"] = json!({ "scheduled": [], "runs": [] });
    }
    if !journey["escalation"].get("scheduled").map(|v| v.is_array()).unwrap_or(false) {
        journey["escalation"]["scheduled"] = json!([]);
    }
    if !journey["escalation"].get("runs").map(|v| v.is_array()).unwrap_or(false) {
        journey["escalation"]["runs"] = json!([]);
    }
    if !journey.get("contacts").map(|v| v.is_array()).unwrap_or(false) {
        journey["contacts"] = json!([]);
    }
}

pub fn delete_by_owner(owner_id: &str) -> usize {
    if owner_id.is_empty() {
        return 0;
    }
    let mut mem = memory().lock().unwrap();
    let before = mem.len();
    mem.retain(|j| j.get("ownerId").and_then(|v| v.as_str()) != Some(owner_id));
    before - mem.len()
}

pub fn delete_stale_finished(journey_days: f64, now_ms: i64) -> usize {
    let days = if journey_days.is_finite() && journey_days > 0.0 {
        journey_days
    } else {
        30.0
    };
    let cutoff = now_ms - (days * 24.0 * 60.0 * 60.0 * 1000.0) as i64;
    let mut mem = memory().lock().unwrap();
    let before = mem.len();
    mem.retain(|j| {
        let state = j.get("state").and_then(|v| v.as_str()).unwrap_or("");
        if state != "arrived" && state != "cancelled" {
            return true;
        }
        match j.get("createdAt").and_then(|v| v.as_str()).and_then(super::jsutil::parse_date_ms) {
            Some(created) => created >= cutoff,
            None => true,
        }
    });
    before - mem.len()
}

// Test seams (Node _clearMemory/_size/_has equivalents).
pub fn clear_memory() {
    memory().lock().unwrap().clear();
}
pub fn size() -> usize {
    memory().lock().unwrap().len()
}
