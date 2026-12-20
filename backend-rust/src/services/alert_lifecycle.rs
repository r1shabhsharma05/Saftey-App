//! Port of Backend/services/alertLifecycle.js — the D3 state machine
//! over a JSON alert record (Value, mirroring the JS object shape
//! field-for-field; alertStore mirrors it to Postgres columns).
//! States: created → dispatching → delivered → acked → closed, plus
//! failed (dispatching→failed, failed→dispatching on retry).

use serde_json::{json, Value};

use super::crypto::{random_uuid, sha256_hex};
use super::{get_str, set_field};

pub const ALERT_STATES: [&str; 6] =
    ["created", "dispatching", "delivered", "acked", "closed", "failed"];

fn allowed(from: &str) -> &'static [&'static str] {
    match from {
        "created" => &["dispatching"],
        "dispatching" => &["delivered", "failed"],
        "delivered" => &["acked", "closed"],
        "acked" => &["closed"],
        "failed" => &["dispatching"],
        _ => &[],
    }
}

pub fn create_alert(
    contacts_count: usize,
    lat: f64,
    lng: f64,
    owner_id: Option<&str>,
    client_alert_id: Option<&str>,
) -> Value {
    let now = crate::time::now_iso();
    let mut alert = json!({
        "id": random_uuid(),
        "ownerId": owner_id,
        "clientAlertId": client_alert_id,
        "state": "created",
        "sent": 0,
        "failed": 0,
        "contacts": contacts_count,
        "createdAt": now,
        "updatedAt": now,
        "acks": [],
        "history": [{ "state": "created", "at": now }],
    });
    if lat.is_finite() && lng.is_finite() {
        set_field(&mut alert, "lat", json!(lat));
        set_field(&mut alert, "lng", json!(lng));
        set_field(&mut alert, "locationAt", json!(now));
    }
    alert
}

pub fn set_alert_location(alert: &mut Value, lat: f64, lng: f64) {
    let now = crate::time::now_iso();
    set_field(alert, "lat", json!(lat));
    set_field(alert, "lng", json!(lng));
    set_field(alert, "locationAt", json!(now));
    set_field(alert, "updatedAt", json!(now));
}

/// Throws (Err) on illegal transition — callers must not silently
/// record a state the machine cannot be in.
pub fn transition(alert: &mut Value, to: &str, note: Option<&str>) -> Result<(), String> {
    let from = get_str(alert, "state").unwrap_or("").to_string();
    if !allowed(&from).contains(&to) {
        return Err(format!("Illegal alert transition {from} -> {to}"));
    }
    let now = crate::time::now_iso();
    set_field(alert, "state", json!(to));
    set_field(alert, "updatedAt", json!(now));
    let mut entry = json!({ "state": to, "at": now });
    if let Some(note) = note.filter(|n| !n.is_empty()) {
        set_field(&mut entry, "note", json!(note));
    }
    if let Some(history) = alert.get_mut("history").and_then(Value::as_array_mut) {
        history.push(entry);
    } else {
        set_field(alert, "history", json!([entry]));
    }
    Ok(())
}

/// One-way ACK identity: truncated SHA-256 of the cleaned phone
/// ([\s\-()] stripped, ^\+?\d{10,15}$), else `token:<pushToken>`,
/// else the single "anonymous" slot.
pub fn ack_key_for(phone: &str, push_token: &str) -> String {
    let cleaned: String = phone
        .chars()
        .filter(|c| !c.is_whitespace() && !matches!(c, '-' | '(' | ')'))
        .collect();
    let digits = cleaned.strip_prefix('+').unwrap_or(&cleaned);
    let id = if (10..=15).contains(&digits.len()) && digits.bytes().all(|b| b.is_ascii_digit()) {
        cleaned
    } else if !push_token.trim().is_empty() {
        format!("token:{}", push_token.trim())
    } else {
        "anonymous".to_string()
    };
    sha256_hex(&id)[..32].to_string()
}

pub fn anonymous_key() -> String {
    ack_key_for("", "")
}

fn bound_keys(alert: &Value) -> Option<Vec<String>> {
    let keys = alert.get("contactKeys").and_then(Value::as_array)?;
    if keys.is_empty() {
        return None;
    }
    Some(
        keys.iter()
            .filter_map(|k| k.as_str().map(str::to_string))
            .collect(),
    )
}

/// ACKs that count toward the 2-ack stop. Legacy alerts (no
/// contactKeys) count every ack, as Node does.
pub fn counting_acks(alert: &Value) -> Vec<Value> {
    let acks = alert
        .get("acks")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    match bound_keys(alert) {
        None => acks,
        Some(bound) => acks
            .into_iter()
            .filter(|a| {
                a.get("key")
                    .and_then(Value::as_str)
                    .map(|k| bound.iter().any(|b| b == k))
                    .unwrap_or(false)
            })
            .collect(),
    }
}

pub struct AckOutcome {
    pub is_new: bool,
    pub counts: bool,
    pub rejected: bool,
}

/// Record one ACK. Anonymous: recorded once, never counts (when
/// bound). Identifier outside contactKeys: rejected, not recorded.
pub fn record_ack(alert: &mut Value, phone: &str, push_token: &str) -> AckOutcome {
    if !alert.get("acks").map(Value::is_array).unwrap_or(false) {
        set_field(alert, "acks", json!([]));
    }
    let key = ack_key_for(phone, push_token);
    let already = alert["acks"]
        .as_array()
        .map(|acks| {
            acks.iter()
                .any(|a| a.get("key").and_then(Value::as_str) == Some(key.as_str()))
        })
        .unwrap_or(false);
    if already {
        return AckOutcome { is_new: false, counts: false, rejected: false };
    }
    let bound = bound_keys(alert);
    if key == anonymous_key() {
        push_ack(alert, &key);
        return AckOutcome { is_new: true, counts: false, rejected: false };
    }
    if let Some(bound) = bound {
        if !bound.iter().any(|b| b == &key) {
            return AckOutcome { is_new: false, counts: false, rejected: true };
        }
    }
    push_ack(alert, &key);
    AckOutcome { is_new: true, counts: true, rejected: false }
}

fn push_ack(alert: &mut Value, key: &str) {
    let now = crate::time::now_iso();
    if let Some(acks) = alert.get_mut("acks").and_then(Value::as_array_mut) {
        acks.push(json!({ "key": key, "at": now }));
    }
    set_field(alert, "updatedAt", json!(now));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn delivered_with_contacts() -> Value {
        let mut a = create_alert(2, 28.6, 77.2, Some("u1"), None);
        set_field(
            &mut a,
            "contactKeys",
            json!([ack_key_for("+919876543210", ""), ack_key_for("+919876543211", "")]),
        );
        transition(&mut a, "dispatching", None).unwrap();
        transition(&mut a, "delivered", None).unwrap();
        a
    }

    #[test]
    fn ack_threshold_two_distinct_bound_contacts() {
        let mut a = delivered_with_contacts();
        let o1 = record_ack(&mut a, "+91 98765 43210", "");
        assert!(o1.is_new && o1.counts);
        // Repeat from same contact: no second vote.
        let o2 = record_ack(&mut a, "+919876543210", "");
        assert!(!o2.is_new);
        assert_eq!(counting_acks(&a).len(), 1);
        let o3 = record_ack(&mut a, "+919876543211", "");
        assert!(o3.is_new && o3.counts);
        assert_eq!(counting_acks(&a).len(), 2);
    }

    #[test]
    fn ack_unknown_contact_rejected_anonymous_never_counts() {
        let mut a = delivered_with_contacts();
        let o = record_ack(&mut a, "+919999999999", "");
        assert!(o.rejected && !o.is_new);
        let anon = record_ack(&mut a, "", "");
        assert!(anon.is_new && !anon.counts);
        assert_eq!(counting_acks(&a).len(), 0);
    }

    #[test]
    fn illegal_transition_throws() {
        let mut a = create_alert(0, 0.0, 0.0, None, None);
        assert!(transition(&mut a, "delivered", None).is_err());
        assert!(transition(&mut a, "dispatching", None).is_ok());
    }
}
