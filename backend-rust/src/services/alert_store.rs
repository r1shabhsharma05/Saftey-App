//! Port of Backend/services/alertStore.js — bounded in-memory Map
//! (500, oldest finished evicted first) + Postgres mirror
//! (fire-and-forget upsert; get falls back to DB, history: []).
//! Global static mirrors the Node module-level Map.

use std::collections::HashMap;
use std::sync::Mutex;

use serde_json::{json, Value};

use super::alert_lifecycle::counting_acks;
use super::guardian_alert::guardian_alert_summary;
use super::validate::parse_iso_ms;
use super::get_str;
use crate::state::AppState;

pub const MAX_ALERTS: usize = 500;
pub const CLIENT_ALERT_DEDUP_MS: i64 = 24 * 60 * 60 * 1000;

struct Memory {
    map: HashMap<String, Value>,
    order: Vec<String>, // insertion order (JS Map iteration)
}

static MEMORY: Mutex<Option<Memory>> = Mutex::new(None);

fn with_memory<T>(f: impl FnOnce(&mut Memory) -> T) -> T {
    let mut guard = MEMORY.lock().unwrap();
    let mem = guard.get_or_insert_with(|| Memory {
        map: HashMap::new(),
        order: Vec::new(),
    });
    f(mem)
}

fn evict_if_needed(mem: &mut Memory) {
    while mem.map.len() >= MAX_ALERTS {
        let victim = mem
            .order
            .iter()
            .find(|id| {
                mem.map.get(*id).map(|a| {
                    let state = get_str(a, "state");
                    state == Some("closed")
                        || (state == Some("failed")
                            && a.get("retry")
                                .and_then(|r| r.get("queued"))
                                .and_then(Value::as_bool)
                                != Some(true))
                }).unwrap_or(false)
            })
            .cloned()
            .or_else(|| mem.order.first().cloned());
        let Some(victim) = victim else { return };
        mem.map.remove(&victim);
        mem.order.retain(|id| id != &victim);
    }
}

pub fn to_row(alert: &Value) -> Value {
    let field = |k: &str| alert.get(k).cloned().unwrap_or(Value::Null);
    let or_empty = |k: &str| match alert.get(k) {
        Some(v) if !v.is_null() => v.clone(),
        _ => json!([]),
    };
    json!({
        "id": field("id"),
        "state": field("state"),
        "owner_id": field("ownerId"),
        "sent": field("sent"),
        "failed": field("failed"),
        "contacts_count": field("contacts"),
        "created_at": field("createdAt"),
        "updated_at": field("updatedAt"),
        "delivery": or_empty("delivery"),
        "retry": field("retry"),
        "acks": or_empty("acks"),
        "escalation": field("escalation"),
        "lat": field("lat"),
        "lng": field("lng"),
        "location_at": field("locationAt"),
        "contact_keys": or_empty("contactKeys"),
        "sos_message": field("sosMessage"),
        "sos_contacts": or_empty("sosContacts"),
        "retry_consumed": or_empty("retryConsumed"),
        "client_alert_id": field("clientAlertId"),
        "guardians": field("guardians"),
    })
}

pub fn from_row(row: &Value) -> Value {
    let field = |k: &str| row.get(k).cloned().unwrap_or(Value::Null);
    let or_empty = |k: &str| match row.get(k) {
        Some(v) if !v.is_null() => v.clone(),
        _ => json!([]),
    };
    json!({
        "id": field("id"),
        "state": field("state"),
        "ownerId": field("owner_id"),
        "sent": field("sent"),
        "failed": field("failed"),
        "contacts": field("contacts_count"),
        "createdAt": field("created_at"),
        "updatedAt": field("updated_at"),
        "history": [],
        "delivery": or_empty("delivery"),
        "retry": field("retry"),
        "acks": or_empty("acks"),
        "escalation": field("escalation"),
        "lat": field("lat"),
        "lng": field("lng"),
        "locationAt": field("location_at"),
        "contactKeys": or_empty("contact_keys"),
        "sosMessage": field("sos_message"),
        "sosContacts": or_empty("sos_contacts"),
        "retryConsumed": or_empty("retry_consumed"),
        "clientAlertId": field("client_alert_id"),
        "guardians": field("guardians"),
    })
}

/// GET /alert/:id public shape — ackCount only, never ack keys.
pub fn to_public(alert: &Value) -> Value {
    let field = |k: &str| alert.get(k).cloned().unwrap_or(Value::Null);
    let or_empty = |k: &str| match alert.get(k) {
        Some(v) if !v.is_null() => v.clone(),
        _ => json!([]),
    };
    json!({
        "id": field("id"),
        "state": field("state"),
        "triggerSource": alert.get("triggerSource").cloned().unwrap_or_else(|| json!("button")),
        "sent": field("sent"),
        "failed": field("failed"),
        "contacts": field("contacts"),
        "createdAt": field("createdAt"),
        "updatedAt": field("updatedAt"),
        "delivery": or_empty("delivery"),
        "retry": field("retry"),
        "ackCount": counting_acks(alert).len(),
        "escalation": field("escalation"),
        "lat": field("lat"),
        "lng": field("lng"),
        "locationAt": field("locationAt"),
        "guardians": match alert.get("guardians") {
            Some(g) if !g.is_null() => guardian_alert_summary(g, alert.get("lat"), alert.get("lng")),
            _ => Value::Null,
        },
    })
}

/// Memory write always; Postgres upsert fire-and-forget (spawned —
/// the SOS response must never wait on the DB).
pub fn save(state: &AppState, alert: &Value) {
    let Some(id) = get_str(alert, "id").map(str::to_string) else {
        return;
    };
    with_memory(|mem| {
        if !mem.map.contains_key(&id) {
            evict_if_needed(mem);
            mem.order.push(id.clone());
        }
        mem.map.insert(id, alert.clone());
    });
    if state.supabase.db_configured() {
        let state = state.clone();
        let row = to_row(alert);
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let _ = state.supabase.upsert("sos_alerts", row).await;
            });
        }
    }
}

pub fn get_memory(id: &str) -> Option<Value> {
    with_memory(|mem| mem.map.get(id).cloned())
}

/// Atomic in-memory mutation (escalation reservation / retry
/// single-use). None = not in memory (DB-only alert; caller falls
/// back to its fetched copy, same cross-instance caveat as Node).
pub fn mutate_memory<T>(id: &str, f: impl FnOnce(&mut Value) -> T) -> Option<T> {
    with_memory(|mem| mem.map.get_mut(id).map(f))
}

pub async fn get(state: &AppState, id: &str) -> Option<Value> {
    if let Some(a) = get_memory(id) {
        return Some(a);
    }
    if !state.supabase.db_configured() {
        return None;
    }
    match state.supabase.select_one("sos_alerts", id).await {
        Ok(row) => Some(from_row(&row)),
        Err(_) => None,
    }
}

/// M-11 dedup lookup, 24h window, memory then Postgres mirror.
pub async fn find_by_client_alert_id(
    state: &AppState,
    owner_id: &str,
    client_alert_id: &str,
    now_ms: i64,
) -> Option<Value> {
    if owner_id.is_empty() || client_alert_id.is_empty() {
        return None;
    }
    let found = with_memory(|mem| {
        mem.order.iter().find_map(|id| {
            let a = mem.map.get(id)?;
            if get_str(a, "ownerId") != Some(owner_id)
                || get_str(a, "clientAlertId") != Some(client_alert_id)
            {
                return None;
            }
            let created = get_str(a, "createdAt").and_then(parse_iso_ms)?;
            if now_ms - created > CLIENT_ALERT_DEDUP_MS {
                return None;
            }
            Some(a.clone())
        })
    });
    if found.is_some() {
        return found;
    }
    if !state.supabase.db_configured() {
        return None;
    }
    let row = state
        .supabase
        .select_by("sos_alerts", "client_alert_id", client_alert_id)
        .await
        .ok()?;
    let alert = from_row(&row);
    if get_str(&alert, "ownerId") != Some(owner_id) {
        return None;
    }
    let created = get_str(&alert, "createdAt").and_then(parse_iso_ms)?;
    if now_ms - created > CLIENT_ALERT_DEDUP_MS {
        return None;
    }
    Some(alert)
}

/// Live alerts one guardian was notified about (guardian poll —
/// guardians unit consumes this; kept for parity).
pub fn find_alerts_for_guardian(guardian_id: &str) -> Vec<Value> {
    if guardian_id.is_empty() {
        return Vec::new();
    }
    with_memory(|mem| {
        mem.order
            .iter()
            .filter_map(|id| mem.map.get(id))
            .filter(|a| matches!(get_str(a, "state"), Some("delivered" | "acked" | "failed")))
            .filter(|a| {
                a.get("guardians")
                    .and_then(|g| g.get("responses"))
                    .and_then(|r| r.get(guardian_id))
                    .is_some()
            })
            .cloned()
            .collect()
    })
}

pub fn delete_by_owner(owner_id: &str) -> usize {
    if owner_id.is_empty() {
        return 0;
    }
    with_memory(|mem| {
        let victims: Vec<String> = mem
            .order
            .iter()
            .filter(|id| {
                mem.map
                    .get(*id)
                    .map(|a| get_str(a, "ownerId") == Some(owner_id))
                    .unwrap_or(false)
            })
            .cloned()
            .collect();
        for id in &victims {
            mem.map.remove(id);
        }
        mem.order.retain(|id| !victims.contains(id));
        victims.len()
    })
}

/// Retention: round stale closed/failed coords to 2dp cell.
pub fn round_stale_closed(alert_days: f64, now_ms: i64) -> usize {
    let days = if alert_days.is_finite() && alert_days > 0.0 {
        alert_days
    } else {
        90.0
    };
    let cutoff = now_ms - (days * 86_400_000.0) as i64;
    with_memory(|mem| {
        let mut rounded = 0;
        for a in mem.map.values_mut() {
            if !matches!(get_str(a, "state"), Some("closed" | "failed")) {
                continue;
            }
            let Some(created) = get_str(a, "createdAt").and_then(parse_iso_ms) else {
                continue;
            };
            if created >= cutoff {
                continue;
            }
            let (Some(lat), Some(lng)) = (
                a.get("lat").and_then(Value::as_f64),
                a.get("lng").and_then(Value::as_f64),
            ) else {
                continue;
            };
            let (rlat, rlng) = ((lat * 100.0).round() / 100.0, (lng * 100.0).round() / 100.0);
            if rlat == lat && rlng == lng {
                continue;
            }
            super::set_field(a, "lat", json!(rlat));
            super::set_field(a, "lng", json!(rlng));
            rounded += 1;
        }
        rounded
    })
}
