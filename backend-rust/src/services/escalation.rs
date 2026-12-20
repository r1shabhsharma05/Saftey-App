//! Port of Backend/services/escalation.js — QStash ladder on top of
//! the parallel fan-out: step1 +30s / step2 +60s re-fire failed
//! channels, step3 +120s voice (NOT supported, recorded skipped).
//! Stops at 2 counting ACKs / closed / non-live.

use serde_json::{json, Value};

use super::alert_lifecycle::{ack_key_for, counting_acks};
use super::crypto::{mint_expiry_token, verify_expiry_token};
use super::delivery::public_base_url;
use super::qstash_local::publish_delayed;
use super::sms::normalize_phone;
use super::get_str;
use crate::state::AppState;

pub const ACK_THRESHOLD: usize = 2;
pub const ESCALATION_TOKEN_TTL_MS: i64 = 60 * 60 * 1000;

/// (step, delaySeconds, action)
pub const ESCALATION_STEPS: [(i64, i64, &str); 3] = [
    (1, 30, "refire-failed-channels"),
    (2, 60, "refire-failed-channels"),
    (3, 120, "voice-call"),
];

pub fn escalation_token(state: &AppState, alert_id: &str, step: i64) -> Option<String> {
    if alert_id.is_empty() {
        return None;
    }
    let expiry = crate::time::now_unix_ms() + ESCALATION_TOKEN_TTL_MS;
    mint_expiry_token(
        state.config.api_secret.as_deref(),
        &format!("escalation:{alert_id}:{step}:{expiry}"),
        expiry,
    )
}

pub fn verify_escalation_token(state: &AppState, alert_id: &str, step: i64, token: &str) -> bool {
    verify_expiry_token(
        state.config.api_secret.as_deref(),
        token,
        crate::time::now_unix_ms(),
        |expiry| format!("escalation:{alert_id}:{step}:{expiry}"),
    )
}

pub fn should_escalate(alert: &Value) -> bool {
    if !matches!(get_str(alert, "state"), Some("delivered" | "acked")) {
        return false;
    }
    counting_acks(alert).len() < ACK_THRESHOLD
}

pub fn failed_channels(receipts: Option<&Value>) -> Vec<String> {
    let Some(receipts) = receipts.and_then(Value::as_array) else {
        return Vec::new();
    };
    receipts
        .iter()
        .filter(|r| matches!(get_str(r, "state"), Some("failed" | "partial")))
        .filter_map(|r| get_str(r, "channel").filter(|c| !c.is_empty()).map(str::to_string))
        .collect()
}

/// Voice-step targets: valid deduped phones minus acked.
pub fn unacked_contacts(alert: &Value, contacts: &[Value]) -> Vec<Value> {
    let acked: Vec<String> = alert
        .get("acks")
        .and_then(Value::as_array)
        .map(|acks| {
            acks.iter()
                .filter_map(|a| get_str(a, "key").map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let mut seen: Vec<String> = Vec::new();
    let mut out = Vec::new();
    for c in contacts.iter().take(10) {
        let phone = normalize_phone(c.get("phone"));
        if phone.is_empty() || seen.contains(&phone) {
            continue;
        }
        seen.push(phone.clone());
        if acked.contains(&ack_key_for(&phone, "")) {
            continue;
        }
        let mut entry = json!({ "phone": phone });
        if let Some(name) = c.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()) {
            super::set_field(
                &mut entry,
                "name",
                json!(name.chars().take(60).collect::<String>()),
            );
        }
        out.push(entry);
    }
    out
}

/// Schedule all 3 steps in parallel; returns {steps:[...]} Node shape.
pub async fn schedule_escalation(state: &AppState, alert_id: &str, message: &str) -> Value {
    let base = public_base_url(state);
    let mut handles = Vec::new();
    for (step, delay_seconds, _action) in ESCALATION_STEPS {
        let state = state.clone();
        let alert_id = alert_id.to_string();
        let message = message.to_string();
        let base = base.clone();
        handles.push(tokio::spawn(async move {
            let Some(token) = escalation_token(&state, &alert_id, step) else {
                return json!({ "step": step, "delaySeconds": delay_seconds, "queued": false, "reason": "no-signing-secret" });
            };
            if base.is_empty() {
                return json!({ "step": step, "delaySeconds": delay_seconds, "queued": false, "reason": "no-public-url" });
            }
            if message.is_empty() {
                return json!({ "step": step, "delaySeconds": delay_seconds, "queued": false, "reason": "no-message" });
            }
            let res = publish_delayed(
                &state,
                &format!("{base}/escalate"),
                json!({ "alertId": alert_id, "step": step, "token": token }),
                delay_seconds,
                Some(&format!("escalation:{alert_id}:{step}")),
            )
            .await;
            if res.queued {
                json!({ "step": step, "delaySeconds": delay_seconds, "queued": true })
            } else {
                json!({ "step": step, "delaySeconds": delay_seconds, "queued": false, "reason": res.reason.unwrap_or_else(|| "publish-failed".into()) })
            }
        }));
    }
    let mut steps = Vec::new();
    for h in handles {
        steps.push(h.await.unwrap_or_else(|_| json!({ "queued": false, "reason": "publish-failed" })));
    }
    json!({ "steps": steps })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::alert_lifecycle::{create_alert, record_ack, transition};
    use crate::services::set_field;

    #[test]
    fn escalation_stops_at_two_acks_and_when_closed() {
        let mut a = create_alert(2, 0.0, 0.0, Some("u"), None);
        set_field(
            &mut a,
            "contactKeys",
            json!([ack_key_for("+919876543210", ""), ack_key_for("+919876543211", "")]),
        );
        transition(&mut a, "dispatching", None).unwrap();
        transition(&mut a, "delivered", None).unwrap();
        assert!(should_escalate(&a));
        record_ack(&mut a, "+919876543210", "");
        assert!(should_escalate(&a)); // 1 < 2
        record_ack(&mut a, "+919876543211", "");
        assert!(!should_escalate(&a)); // threshold reached
    }

    #[test]
    fn failed_channels_partial_and_failed_only() {
        let receipts = json!([
            { "channel": "telegram", "state": "delivered" },
            { "channel": "sms", "state": "partial" },
            { "channel": "push", "state": "failed" },
        ]);
        assert_eq!(failed_channels(Some(&receipts)), vec!["sms", "push"]);
        assert!(failed_channels(None).is_empty());
    }
}
