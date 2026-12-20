//! Port of Backend/services/journeyEscalation.js — timer scheduling,
//! the escalate decision, and fan-out. Job bodies carry ids + token
//! only; contacts are re-read from the stored record by the callback.

use serde_json::{json, Value};

use super::crypto::{hex, hmac_sha256};
use super::journey_view::{mint_journey_token, verify_expiry_token};
use super::journey_watch::watch_status;
use super::jsutil::js_num_str;
use super::local_channels::deliver_alert;
use super::local_platform::{public_base_url, publish_delayed};
use crate::state::AppState;
use crate::time::now_unix_ms;

pub const JOURNEY_ESCALATION_KINDS: [&str; 2] = ["overdue-escalate", "checkin-escalate"];
const JOURNEY_ESCALATION_TOKEN_TTL_MS: i64 = 60 * 60 * 1000;

pub fn journey_escalation_token(
    secret: Option<&str>,
    journey_id: &str,
    kind: &str,
    expires_at_ms: i64,
) -> Option<String> {
    let secret = secret.filter(|s| !s.is_empty())?;
    if journey_id.is_empty() || !JOURNEY_ESCALATION_KINDS.contains(&kind) {
        return None;
    }
    let mac = hmac_sha256(
        secret.as_bytes(),
        format!("journey-escalation:{journey_id}:{kind}:{expires_at_ms}").as_bytes(),
    );
    Some(format!("{expires_at_ms}.{}", hex(&mac)))
}

pub fn verify_journey_escalation_token(
    secret: Option<&str>,
    journey_id: &str,
    kind: &str,
    token: &str,
) -> bool {
    verify_expiry_token(token, |expires| {
        journey_escalation_token(secret, journey_id, kind, expires)
    })
}

/// Contacts message built from the record, capped at 4000 chars
/// (JS slice by UTF-16 units; chars here).
pub fn escalation_message(journey: &Value, reason: &str, view_url: Option<&str>) -> String {
    let label = journey
        .pointer("/destination/label")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("their destination");
    let name = journey
        .get("userName")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("A SafeLife user");
    let lat = journey.get("lat").and_then(|v| v.as_f64());
    let lng = journey.get("lng").and_then(|v| v.as_f64());
    // JS template interpolation of a missing/null pin in the link.
    let js_coord = |v: Option<&Value>| match v {
        Some(Value::Number(n)) => js_num_str(n.as_f64().unwrap_or(f64::NAN)),
        Some(Value::Null) => "null".to_string(),
        Some(other) => other.to_string(),
        None => "undefined".to_string(),
    };
    let at = journey
        .get("locationAt")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| journey.get("updatedAt").and_then(|v| v.as_str()))
        .unwrap_or("");
    let pin = match (lat, lng) {
        (Some(lat), Some(lng)) => {
            format!("Last location: {}, {} at {at}.", js_num_str(lat), js_num_str(lng))
        }
        _ => "No location fix is available.".into(),
    };
    let link = match view_url {
        Some(url) => format!("Follow the live trip: {url}"),
        None => format!(
            "Open the last pin: https://maps.google.com/?q={},{}",
            js_coord(journey.get("lat")),
            js_coord(journey.get("lng"))
        ),
    };
    format!("SafeLife: {name} has not checked in — trip to {label} is {reason}. {pin} {link}")
        .chars()
        .take(4000)
        .collect()
}

/// scheduleJourneyEscalation -> {kind, delaySeconds, queued, reason?}
pub async fn schedule_journey_escalation(
    state: &AppState,
    journey: &Value,
    kind: &str,
    delay_seconds: i64,
    asked_at: Option<&str>,
) -> Value {
    let base_shape = |queued: bool, reason: Option<&str>| {
        let mut v = json!({ "kind": kind, "delaySeconds": delay_seconds, "queued": queued });
        if let Some(reason) = reason {
            v["reason"] = json!(reason);
        }
        v
    };
    if !JOURNEY_ESCALATION_KINDS.contains(&kind) {
        return base_shape(false, Some("invalid-kind"));
    }
    let journey_id = journey.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let Some(token) = journey_escalation_token(
        state.config.api_secret.as_deref(),
        journey_id,
        kind,
        now_unix_ms() + JOURNEY_ESCALATION_TOKEN_TTL_MS,
    ) else {
        return base_shape(false, Some("no-signing-secret"));
    };
    let base = public_base_url(state);
    if base.is_empty() {
        return base_shape(false, Some("no-public-url"));
    }
    let mut body = json!({ "journeyId": journey_id, "kind": kind, "token": token });
    if let Some(asked_at) = asked_at.filter(|a| !a.is_empty()) {
        body["askedAt"] = json!(asked_at);
    }
    let dedupe = format!(
        "journey-escalation:{journey_id}:{kind}:{}",
        asked_at.filter(|a| !a.is_empty()).unwrap_or("eta")
    );
    let (queued, reason) = publish_delayed(
        state,
        &format!("{base}/journey-escalate"),
        body,
        delay_seconds,
        Some(&dedupe),
    )
    .await;
    if queued {
        base_shape(true, None)
    } else {
        base_shape(false, Some(reason.as_deref().unwrap_or("publish-failed")))
    }
}

pub struct EscalationDecision {
    pub escalate: bool,
    pub reason: String,
}

/// shouldEscalateJourney: live + off-pattern + not freshly OK;
/// overdue jobs require actually-overdue; check-in jobs require the
/// prompt they answer to still be the live one.
pub fn should_escalate_journey(
    journey: &Value,
    kind: &str,
    asked_at: Option<&str>,
    now_ms: i64,
) -> EscalationDecision {
    let no = |reason: &str| EscalationDecision { escalate: false, reason: reason.into() };
    if journey.get("state").and_then(|v| v.as_str()) != Some("active") {
        return no("not-active");
    }
    let watch = watch_status(journey, now_ms);
    let Some(reason) = watch.reason else {
        return no("all-clear");
    };
    if kind == "overdue-escalate" && reason != "overdue" {
        return no("not-overdue");
    }
    if kind == "checkin-escalate" {
        let live_asked = journey.pointer("/checkIn/askedAt").and_then(|v| v.as_str());
        if live_asked.is_none() || live_asked != asked_at {
            return no("stale-checkin");
        }
    }
    if !watch.needs_check_in {
        return no("answered-ok");
    }
    EscalationDecision { escalate: true, reason: reason.into() }
}

pub struct EscalationRun {
    pub sent: i64,
    pub failed: i64,
    pub receipts: Vec<Value>,
}

/// runJourneyEscalation: mint share link when possible, fan out.
pub async fn run_journey_escalation(
    state: &AppState,
    journey: &Value,
    reason: &str,
    contacts: &[Value],
) -> EscalationRun {
    let view_base = public_base_url(state);
    let journey_id = journey.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let token = mint_journey_token(state.config.api_secret.as_deref(), journey_id);
    let view_url = match (view_base.is_empty(), token) {
        (false, Some(token)) => Some(format!("{view_base}/journey/{journey_id}/view?token={token}")),
        _ => None,
    };
    let message = escalation_message(journey, reason, view_url.as_deref());
    let receipts = deliver_alert(state, &message, contacts).await;
    let sent = receipts.iter().map(|r| r["sent"].as_i64().unwrap_or(0)).sum();
    let failed = receipts.iter().map(|r| r["failed"].as_i64().unwrap_or(0)).sum();
    EscalationRun { sent, failed, receipts }
}
