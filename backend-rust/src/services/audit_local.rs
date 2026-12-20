//! LOCAL DUPLICATES of Backend/services/audit.js + the SOS slice of
//! featureLog.js (coordinator dedupe).
//! audit: JSON line to stdout + fire-and-forget audit_events mirror.
//! Actor = userId when present, else sha256 fingerprint prefix of the
//! presented key ("none" when absent). Never PII in meta — callers'
//! contract, as in Node.
//! feature log: anonymised ring only. The DB mirror needs
//! riskScore.js features (risk unit) — NOT faked here; flagged.

use std::sync::Mutex;

use serde_json::{json, Value};

use super::crypto::sha256_hex;
use crate::state::AppState;

pub fn fingerprint(presented_key: Option<&str>) -> String {
    match presented_key.filter(|k| !k.is_empty()) {
        None => "none".into(),
        Some(k) => sha256_hex(k)[..16].to_string(),
    }
}

pub fn audit(
    state: &AppState,
    action: &str,
    user_id: Option<&str>,
    actor_key: Option<&str>,
    ip: Option<&str>,
    meta: Option<Value>,
) {
    let actor = match user_id.filter(|u| !u.is_empty()) {
        Some(u) => u.to_string(),
        None => fingerprint(actor_key),
    };
    let mut entry = json!({
        "ts": crate::time::now_iso(),
        "audit": true,
        "action": action,
        "actor": actor,
    });
    if let Some(ip) = ip.filter(|i| !i.is_empty()) {
        super::set_field(&mut entry, "ip", json!(ip));
    }
    if let Some(meta) = &meta {
        super::set_field(&mut entry, "meta", meta.clone());
    }
    println!("{entry}");
    if state.supabase.db_configured() {
        let row = json!({
            "ts": entry["ts"],
            "action": action,
            "actor": entry["actor"],
            "ip": ip,
            "alert_id": meta.as_ref().and_then(|m| m.get("alertId")).cloned().unwrap_or(Value::Null),
            "meta": meta,
        });
        let state = state.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let _ = state.supabase.upsert("audit_events", row).await;
            });
        }
    }
}

// --- featureLog SOS slice (ring only, see header) ---

static RING: Mutex<Vec<Value>> = Mutex::new(Vec::new());
const RING_MAX: usize = 200;

pub fn coarse_cell(lat: f64, lng: f64) -> (Option<f64>, Option<f64>) {
    if !lat.is_finite() || !lng.is_finite() || !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lng) {
        return (None, None);
    }
    (
        Some((lat * 100.0).round() / 100.0),
        Some((lng * 100.0).round() / 100.0),
    )
}

/// Anonymised SOS feature row into the ring. extra allowlist:
/// triggerSource, contactsCount, routePoints. No DB mirror (risk
/// unit owns features/score) — flagged in the unit report.
pub fn log_sos_feature_event(lat: f64, lng: f64, extra: Value) {
    let (cell_lat, cell_lng) = coarse_cell(lat, lng);
    let mut safe_extra = json!({});
    for k in ["triggerSource", "contactsCount", "routePoints"] {
        if let Some(v) = extra.get(k) {
            super::set_field(&mut safe_extra, k, v.clone());
        }
    }
    let row = json!({
        "kind": "sos",
        "cellLat": cell_lat,
        "cellLng": cell_lng,
        "extra": safe_extra,
        "ts": crate::time::now_iso(),
    });
    let mut ring = RING.lock().unwrap();
    ring.push(row);
    if ring.len() > RING_MAX {
        let excess = ring.len() - RING_MAX;
        ring.drain(..excess);
    }
}
