//! services/evidenceStore.js — evidence chunk registry (D26/D27).
//! Memory is the fast path (instance-local, like Node's Map); register
//! also upserts the evidence_chunks mirror fire-and-forget, and list
//! falls back to Postgres when memory is empty. A chunk is keyed by
//! alert + kind + index: re-registering returns the stored row
//! (created:false) — resume is idempotent by construction.
//!
//! The registry lives in a process-global, mirroring Node's module-level
//! Map (AppState has no slot for it in the Unit 1 scaffold).

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use serde_json::Value;

use crate::state::AppState;
use crate::time::now_iso;

pub const MAX_CHUNKS_PER_ALERT: i64 = 2000;
const MAX_ALERTS: usize = 500;

#[derive(Clone)]
pub struct Chunk {
    pub alert_id: String,
    pub kind: String,
    pub index: i64,
    pub storage_path: String,
    pub bytes: i64,
    pub mime: String,
    pub uploaded_at: String,
}

impl Chunk {
    /// toPublic shape/key order.
    pub fn to_public(&self) -> Value {
        serde_json::json!({
            "kind": self.kind,
            "index": self.index,
            "storagePath": self.storage_path,
            "bytes": self.bytes,
            "mime": self.mime,
            "uploadedAt": self.uploaded_at,
        })
    }

    fn to_row(&self) -> Value {
        serde_json::json!({
            "id": format!("{}:{}:{}", self.alert_id, self.kind, self.index),
            "alert_id": self.alert_id,
            "kind": self.kind,
            "chunk_index": self.index,
            "storage_path": self.storage_path,
            "bytes": self.bytes,
            "mime": self.mime,
            "uploaded_at": self.uploaded_at,
        })
    }
}

/// alertId -> ("kind:index" -> chunk), insertion-ordered alert list for
/// oldest-first eviction (Node Map semantics).
#[derive(Default)]
struct Registry {
    order: Vec<String>,
    per_alert: HashMap<String, HashMap<String, Chunk>>,
}

fn registry() -> &'static Mutex<Registry> {
    static REGISTRY: OnceLock<Mutex<Registry>> = OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(Registry::default()))
}

pub struct RegisterResult {
    pub chunk: Option<Chunk>,
    pub created: bool,
    pub full: bool,
}

pub fn register(
    state: &AppState,
    alert_id: &str,
    kind: &str,
    index: i64,
    storage_path: &str,
    bytes: i64,
    mime: &str,
) -> RegisterResult {
    let chunk = {
        let mut reg = registry().lock().unwrap();
        if !reg.per_alert.contains_key(alert_id) {
            if reg.per_alert.len() >= MAX_ALERTS {
                // Oldest alert's registry goes first (insertion order).
                if let Some(oldest) = reg.order.first().cloned() {
                    reg.order.remove(0);
                    reg.per_alert.remove(&oldest);
                }
            }
            reg.order.push(alert_id.to_string());
            reg.per_alert.insert(alert_id.to_string(), HashMap::new());
        }
        let per_alert = reg.per_alert.get_mut(alert_id).unwrap();
        let key = format!("{kind}:{index}");
        if let Some(existing) = per_alert.get(&key) {
            return RegisterResult { chunk: Some(existing.clone()), created: false, full: false };
        }
        if per_alert.len() as i64 >= MAX_CHUNKS_PER_ALERT {
            return RegisterResult { chunk: None, created: false, full: true };
        }
        let chunk = Chunk {
            alert_id: alert_id.to_string(),
            kind: kind.to_string(),
            index,
            storage_path: storage_path.to_string(),
            bytes,
            mime: mime.to_string(),
            uploaded_at: now_iso(),
        };
        per_alert.insert(key, chunk.clone());
        chunk
    };
    // D27 mirror: fire-and-forget; a failed write never fails register.
    if state.supabase.db_configured() {
        let supabase = state.supabase.clone();
        let row = chunk.to_row();
        tokio::spawn(async move {
            let _ = supabase.upsert("evidence_chunks", row).await;
        });
    }
    RegisterResult { chunk: Some(chunk), created: true, full: false }
}

fn public_from_row(row: &Value) -> Value {
    serde_json::json!({
        "kind": row.get("kind").cloned().unwrap_or(Value::Null),
        "index": row.get("chunk_index").cloned().unwrap_or(Value::Null),
        "storagePath": row.get("storage_path").cloned().unwrap_or(Value::Null),
        "bytes": row.get("bytes").cloned().unwrap_or(Value::Null),
        "mime": row.get("mime").cloned().unwrap_or(Value::Null),
        "uploadedAt": row.get("uploaded_at").cloned().unwrap_or(Value::Null),
    })
}

/// list: memory first (audio, then video, each by index — vault order);
/// Postgres mirror when this instance's memory is empty; [] on DB error.
pub async fn list(state: &AppState, alert_id: &str) -> Vec<Value> {
    {
        let reg = registry().lock().unwrap();
        if let Some(per_alert) = reg.per_alert.get(alert_id) {
            if !per_alert.is_empty() {
                let mut chunks: Vec<&Chunk> = per_alert.values().collect();
                chunks.sort_by(|a, b| {
                    if a.kind == b.kind {
                        a.index.cmp(&b.index)
                    } else {
                        a.kind.cmp(&b.kind)
                    }
                });
                return chunks.iter().map(|c| c.to_public()).collect();
            }
        }
    }
    match state
        .supabase
        .select_many("evidence_chunks", "alert_id", alert_id, "kind.asc,chunk_index.asc")
        .await
    {
        Ok(rows) => rows.iter().map(public_from_row).collect(),
        Err(_) => Vec::new(),
    }
}

pub fn count(alert_id: &str) -> usize {
    registry()
        .lock()
        .unwrap()
        .per_alert
        .get(alert_id)
        .map(|m| m.len())
        .unwrap_or(0)
}

/// Test seam (Node _clearMemory).
pub fn clear_memory() {
    let mut reg = registry().lock().unwrap();
    reg.order.clear();
    reg.per_alert.clear();
}
