//! services/retention.js — location retention purge (N-05).
//! Rules: alerts only state closed/failed older than alertDays are
//! rounded to the 2 dp cell (~1.1 km); live states never rounded.
//! Journeys only finished (arrived/cancelled) older than journeyDays
//! are deleted; active never. Never throws: unconfigured DB = honest
//! zero counts, failed calls log and return what was managed. Only
//! rows whose rounded value changes are PATCHed/counted (idempotent).
//!
//! Memory first (Node order): alert_store::round_stale_closed +
//! journey_store::delete_stale_finished purge in-memory copies so a
//! stale in-memory alert can't re-upsert precise coords.

use std::time::Duration;

use serde_json::Value;

use crate::state::AppState;
use crate::supabase::encode_uri_component;
use crate::time::{iso_from_unix_ms, now_unix_ms};

pub const DEFAULT_ALERT_DAYS: f64 = 90.0;
pub const DEFAULT_JOURNEY_DAYS: f64 = 30.0;
const PAGE_SIZE: usize = 1000;

/// Same 2 dp cell as featureLog.js coarseCell. JS Math.round is
/// round-half-up (toward +inf): Math.round(-0.5) = -0, so this is
/// floor(x*100 + 0.5)/100, NOT Rust f64::round (half away from zero).
pub fn round_to_cell(value: f64) -> Option<f64> {
    if !value.is_finite() {
        return None;
    }
    Some((value * 100.0 + 0.5).floor() / 100.0)
}

/// Days must be a positive finite number, else the default.
pub fn valid_days(value: Option<f64>, fallback: f64) -> f64 {
    match value {
        Some(v) if v.is_finite() && v > 0.0 => v,
        _ => fallback,
    }
}

fn cutoff_iso(days: f64) -> String {
    iso_from_unix_ms(now_unix_ms() - (days * 24.0 * 60.0 * 60.0 * 1000.0) as i64)
}

pub struct PurgeResult {
    pub alerts_rounded: usize,
    pub journeys_deleted: usize,
    pub memory_alerts_rounded: usize,
    pub memory_journeys_deleted: usize,
}

impl PurgeResult {
    /// Node result object, key order preserved for the route spread.
    pub fn to_json(&self) -> Value {
        serde_json::json!({
            "alertsRounded": self.alerts_rounded,
            "journeysDeleted": self.journeys_deleted,
            "memoryAlertsRounded": self.memory_alerts_rounded,
            "memoryJourneysDeleted": self.memory_journeys_deleted,
        })
    }
}

struct Db {
    url: String,
    key: String,
}

impl Db {
    fn from_state(state: &AppState) -> Option<Self> {
        match (state.config.supabase_base(), &state.config.supabase_service_role_key) {
            (Some(url), Some(key)) => Some(Self { url, key: key.clone() }),
            _ => None,
        }
    }

    async fn call(
        &self,
        state: &AppState,
        method: reqwest::Method,
        url: String,
        prefer: Option<&str>,
        body: Option<Value>,
    ) -> Result<Value, String> {
        let mut req = state
            .http
            .request(method, &url)
            .timeout(Duration::from_secs(5))
            .header("apikey", &self.key)
            .header("Authorization", format!("Bearer {}", self.key))
            .header("Content-Type", "application/json");
        if let Some(p) = prefer {
            req = req.header("Prefer", p);
        }
        if let Some(b) = body {
            req = req.json(&b);
        }
        let resp = req.send().await.map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!("Request failed with status code {}", resp.status().as_u16()));
        }
        let text = resp.text().await.map_err(|e| e.to_string())?;
        if text.is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_str(&text).map_err(|e| e.to_string())
    }
}

async fn purge_old_alerts(state: &AppState, db: &Db, alert_days: f64) -> usize {
    let cutoff = cutoff_iso(alert_days);
    let mut rounded = 0;
    let mut offset = 0;
    loop {
        let url = format!(
            "{}/rest/v1/sos_alerts?select=id,lat,lng&state=in.(closed,failed)\
             &created_at=lt.{}&order=created_at.asc&limit={PAGE_SIZE}&offset={offset}",
            db.url,
            encode_uri_component(&cutoff)
        );
        let rows = match db.call(state, reqwest::Method::GET, url, None, None).await {
            Ok(Value::Array(rows)) => rows,
            Ok(_) => Vec::new(),
            Err(e) => {
                eprintln!("❌ Retention alert scan failed: {e}");
                return rounded;
            }
        };
        for row in &rows {
            let (Some(lat_raw), Some(lng_raw)) = (
                row.get("lat").and_then(Value::as_f64),
                row.get("lng").and_then(Value::as_f64),
            ) else {
                continue;
            };
            let (Some(lat), Some(lng)) = (round_to_cell(lat_raw), round_to_cell(lng_raw)) else {
                continue;
            };
            if lat == lat_raw && lng == lng_raw {
                continue;
            }
            let id = row.get("id").map(|v| match v {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            });
            let Some(id) = id else { continue };
            let url = format!(
                "{}/rest/v1/sos_alerts?id=eq.{}",
                db.url,
                encode_uri_component(&id)
            );
            match db
                .call(
                    state,
                    reqwest::Method::PATCH,
                    url,
                    Some("return=minimal"),
                    Some(serde_json::json!({ "lat": lat, "lng": lng })),
                )
                .await
            {
                Ok(_) => rounded += 1,
                Err(e) => eprintln!("❌ Retention alert round {id} failed: {e}"),
            }
        }
        if rows.len() < PAGE_SIZE {
            break;
        }
        offset += rows.len();
    }
    rounded
}

async fn purge_old_journeys(state: &AppState, db: &Db, journey_days: f64) -> usize {
    let cutoff = cutoff_iso(journey_days);
    let url = format!(
        "{}/rest/v1/journeys?state=in.(arrived,cancelled)&created_at=lt.{}",
        db.url,
        encode_uri_component(&cutoff)
    );
    match db
        .call(state, reqwest::Method::DELETE, url, Some("return=representation"), None)
        .await
    {
        Ok(Value::Array(rows)) => rows.len(),
        Ok(_) => 0,
        Err(e) => {
            eprintln!("❌ Retention journey purge failed: {e}");
            0
        }
    }
}

/// purgeOldLocationData({ alertDays, journeyDays }). Memory first;
/// Postgres pass runs when configured.
pub async fn purge_old_location_data(
    state: &AppState,
    alert_days: Option<f64>,
    journey_days: Option<f64>,
) -> PurgeResult {
    // Memory pass first, even when DB unconfigured (Node order).
    let now_ms = now_unix_ms();
    let memory_alerts_rounded = crate::services::alert_store::round_stale_closed(
        valid_days(alert_days, DEFAULT_ALERT_DAYS), now_ms);
    let memory_journeys_deleted = crate::services::journey_store::delete_stale_finished(
        valid_days(journey_days, DEFAULT_JOURNEY_DAYS), now_ms);
    let Some(db) = Db::from_state(state) else {
        return PurgeResult {
            alerts_rounded: 0,
            journeys_deleted: 0,
            memory_alerts_rounded,
            memory_journeys_deleted,
        };
    };
    let alerts_rounded =
        purge_old_alerts(state, &db, valid_days(alert_days, DEFAULT_ALERT_DAYS)).await;
    let journeys_deleted =
        purge_old_journeys(state, &db, valid_days(journey_days, DEFAULT_JOURNEY_DAYS)).await;
    PurgeResult { alerts_rounded, journeys_deleted, memory_alerts_rounded, memory_journeys_deleted }
}
