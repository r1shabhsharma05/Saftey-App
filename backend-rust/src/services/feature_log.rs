//! services/featureLog.js — anonymised feature rows (kind + ~1.1 km
//! cell + exact feature vector; never an identifier). Fire-and-forget:
//! a failed write costs only the log row. In-memory ring of 200 for
//! read-back. NOTE for coordinator: alerts/journeys units also call
//! logFeatureEvent in Node — dedupe this module at merge time.

use std::collections::VecDeque;
use std::sync::{Mutex, OnceLock};

use serde_json::{json, Map, Value};

use super::js::js_round;
use super::risk_score::{extract_features, score_risk, RiskInput, MODEL_VERSION};
use crate::state::AppState;

const KINDS: [&str; 3] = ["sos", "journey", "risk_score"];
const RING_MAX: usize = 200;
const EXTRA_KEYS: [&str; 3] = ["triggerSource", "contactsCount", "routePoints"];

fn ring() -> &'static Mutex<VecDeque<Value>> {
    static RING: OnceLock<Mutex<VecDeque<Value>>> = OnceLock::new();
    RING.get_or_init(|| Mutex::new(VecDeque::new()))
}

/// ~1.1 km grid cell; invalid coords -> (null, null).
pub fn coarse_cell(lat: Option<f64>, lng: Option<f64>) -> (Value, Value) {
    let ok = |v: Option<f64>, max: f64| v.filter(|n| n.is_finite() && *n >= -max && *n <= max);
    match (ok(lat, 90.0), ok(lng, 180.0)) {
        (Some(la), Some(ln)) => (
            super::js::js_num(js_round(la * 100.0) / 100.0),
            super::js::js_num(js_round(ln * 100.0) / 100.0),
        ),
        _ => (Value::Null, Value::Null),
    }
}

pub fn build_feature_row(
    kind: &str,
    lat: Option<f64>,
    lng: Option<f64>,
    input: &RiskInput,
    extra: &Map<String, Value>,
    now_ms: i64,
) -> Value {
    let features = extract_features(input, now_ms);
    let scored = score_risk(input, now_ms);
    let (cell_lat, cell_lng) = coarse_cell(lat, lng);
    let mut safe_extra = Map::new();
    for k in EXTRA_KEYS {
        if let Some(v) = extra.get(k) {
            safe_extra.insert(k.into(), v.clone());
        }
    }
    let mut m = Map::new();
    m.insert(
        "kind".into(),
        json!(if KINDS.contains(&kind) { kind } else { "risk_score" }),
    );
    m.insert("cellLat".into(), cell_lat);
    m.insert("cellLng".into(), cell_lng);
    m.insert("features".into(), features.to_json());
    m.insert("extra".into(), Value::Object(safe_extra));
    m.insert("score".into(), scored["score"].clone());
    m.insert("band".into(), scored["band"].clone());
    m.insert("modelVersion".into(), json!(MODEL_VERSION));
    m.insert("ts".into(), json!(crate::time::iso_from_unix_ms(now_ms)));
    Value::Object(m)
}

/// Synchronous ring write + fire-and-forget DB mirror when configured.
/// Never awaited by the caller path.
pub fn log_feature_event(
    state: &AppState,
    kind: &str,
    lat: Option<f64>,
    lng: Option<f64>,
    input: &RiskInput,
    extra: &Map<String, Value>,
) -> Value {
    let row = build_feature_row(kind, lat, lng, input, extra, crate::time::now_unix_ms());
    {
        let mut ring = ring().lock().unwrap();
        ring.push_back(row.clone());
        while ring.len() > RING_MAX {
            ring.pop_front();
        }
    }
    if state.supabase.db_configured() {
        let mut features = row["features"].as_object().cloned().unwrap_or_default();
        if let Some(extra) = row["extra"].as_object() {
            for (k, v) in extra {
                features.insert(k.clone(), v.clone());
            }
        }
        let db_row = json!({
            "kind": row["kind"],
            "cell_lat": row["cellLat"],
            "cell_lng": row["cellLng"],
            "features": features,
            "score": row["score"],
            "band": row["band"],
            "model_version": row["modelVersion"],
            "ts": row["ts"],
        });
        let supabase = state.supabase.clone();
        tokio::spawn(async move {
            let _ = supabase.upsert("feature_events", db_row).await;
        });
    }
    row
}

/// Read-back for tests; not exposed over HTTP.
pub fn recent_feature_events() -> Vec<Value> {
    ring().lock().unwrap().iter().cloned().collect()
}
