//! Port of Backend/services/delivery.js — parallel 4-channel
//! fan-out with per-channel receipts, stored-contacts filter
//! (fail-open on DB down), retry token + QStash scheduling.

use serde_json::{json, Value};

use super::crypto::{mint_expiry_token, verify_expiry_token};
use super::qstash_local::publish_delayed;
use super::sms::normalize_phone;
use super::{push, sms, telegram, whatsapp, ChannelResult};
use crate::state::AppState;

pub const CHANNELS: [&str; 4] = ["telegram", "sms", "whatsapp", "push"];
pub const RETRY_DELAYS: [i64; 3] = [30, 120, 300];
pub const MAX_RETRIES: i64 = 3;
pub const RETRY_TOKEN_TTL_MS: i64 = 60 * 60 * 1000;

pub fn next_retry_delay(attempt: i64) -> Option<i64> {
    if attempt < 1 {
        return None;
    }
    RETRY_DELAYS.get((attempt - 1) as usize).copied()
}

fn receipt(channel: &str, r: &ChannelResult) -> Value {
    let state = if r.sent > 0 {
        if r.failed > 0 { "partial" } else { "delivered" }
    } else {
        "failed"
    };
    let mut out = json!({
        "channel": channel,
        "state": state,
        "sent": r.sent,
        "failed": r.failed,
        "attempts": 1,
    });
    if let Some(reason) = &r.reason {
        super::set_field(&mut out, "reason", json!(reason));
    }
    out
}

/// Parallel fan-out; `channels` narrows (escalation re-fire).
/// Never throws — a panicking adapter becomes a failed receipt.
pub async fn deliver_alert(
    state: &AppState,
    message: &str,
    contacts: &[Value],
    channels: Option<&[String]>,
) -> Vec<Value> {
    let wanted: Vec<&str> = CHANNELS
        .iter()
        .copied()
        .filter(|c| channels.map(|list| list.iter().any(|w| w == c)).unwrap_or(true))
        .collect();
    let mut handles = Vec::new();
    for channel in wanted {
        let state = state.clone();
        let message = message.to_string();
        let contacts = contacts.to_vec();
        handles.push((
            channel,
            tokio::spawn(async move {
                match channel {
                    "telegram" => telegram::send_telegram_message(&state, &message).await,
                    "sms" => sms::send_sms_alert(&state, &message, &contacts).await,
                    "whatsapp" => whatsapp::send_whatsapp_alert(&state, &contacts).await,
                    _ => push::send_push_alert(&state, &message, &contacts).await,
                }
            }),
        ));
    }
    let mut receipts = Vec::new();
    for (channel, handle) in handles {
        let result = handle
            .await
            .unwrap_or_else(|_| ChannelResult::failed("transport-error"));
        // Node catch shape: failed:1 reason transport-error — the
        // unwrap_or above already matches (sent 0, failed 1).
        receipts.push(receipt(channel, &result));
    }
    receipts
}

pub fn receipts_summary(receipts: &[Value]) -> (u64, u64) {
    let sum = |k: &str| {
        receipts
            .iter()
            .map(|r| r.get(k).and_then(Value::as_u64).unwrap_or(0))
            .sum()
    };
    (sum("sent"), sum("failed"))
}

/// Pure core of filterStoredContacts: keep only contacts whose
/// normalized phone is in the stored set. PushToken-only drops.
pub fn filter_contacts_by_stored(contacts: &[Value], stored_phones: &[String]) -> Vec<Value> {
    contacts
        .iter()
        .filter(|c| {
            let phone = normalize_phone(c.get("phone"));
            !phone.is_empty() && stored_phones.iter().any(|s| s == &phone)
        })
        .cloned()
        .collect()
}

pub struct StoredFilter {
    pub contacts: Vec<Value>,
    pub dropped: usize,
    pub verified: bool,
}

/// N-02: only server-stored emergency contacts receive the SOS.
/// Fail OPEN (verified:false, contacts pass through) when the DB is
/// unconfigured/unreadable — an outage must never silence an SOS.
pub async fn filter_stored_contacts(
    state: &AppState,
    user_id: &str,
    contacts: &[Value],
) -> StoredFilter {
    if contacts.is_empty() {
        return StoredFilter { contacts: Vec::new(), dropped: 0, verified: true };
    }
    let pass_through = |why: &str| {
        println!("⚠️ SOS contacts unverified — {why}, passing contacts through");
        StoredFilter {
            contacts: contacts.to_vec(),
            dropped: 0,
            verified: false,
        }
    };
    if user_id.is_empty() || !state.supabase.db_configured() {
        return pass_through("stored-contacts DB unavailable");
    }
    // dbSelectMany(emergency_contacts, user_id, userId) — Node passes
    // no order; supabase.rs select_many with empty order matches.
    let rows = match state
        .supabase
        .select_many("emergency_contacts", "user_id", user_id, "")
        .await
    {
        Ok(rows) => rows,
        Err(reason) => {
            return pass_through(&format!("emergency_contacts lookup failed: {reason}"));
        }
    };
    let stored: Vec<String> = rows
        .iter()
        .map(|r| normalize_phone(r.get("phone")))
        .filter(|p| !p.is_empty())
        .collect();
    let kept = filter_contacts_by_stored(contacts, &stored);
    StoredFilter {
        dropped: contacts.len() - kept.len(),
        contacts: kept,
        verified: true,
    }
}

/// Fresh receipts replace per-channel, attempts bumped.
pub fn apply_retry_receipts(old: &[Value], fresh: &[Value]) -> Vec<Value> {
    let mut out = Vec::new();
    for channel in CHANNELS {
        let fresh_r = fresh
            .iter()
            .find(|r| r.get("channel").and_then(Value::as_str) == Some(channel));
        let old_r = old
            .iter()
            .find(|r| r.get("channel").and_then(Value::as_str) == Some(channel));
        match fresh_r {
            None => {
                if let Some(o) = old_r {
                    out.push(o.clone());
                }
            }
            Some(f) => {
                let mut merged = f.clone();
                let attempts = old_r
                    .and_then(|o| o.get("attempts"))
                    .and_then(Value::as_u64)
                    .unwrap_or(0)
                    + 1;
                super::set_field(&mut merged, "attempts", json!(attempts));
                out.push(merged);
            }
        }
    }
    out
}

pub fn retry_token(state: &AppState, alert_id: &str, attempt: i64) -> Option<String> {
    let expiry = crate::time::now_unix_ms() + RETRY_TOKEN_TTL_MS;
    mint_expiry_token(
        state.config.api_secret.as_deref(),
        &format!("delivery-retry:{alert_id}:{attempt}:{expiry}"),
        expiry,
    )
}

pub fn verify_retry_token(state: &AppState, alert_id: &str, attempt: i64, token: &str) -> bool {
    verify_expiry_token(
        state.config.api_secret.as_deref(),
        token,
        crate::time::now_unix_ms(),
        |expiry| format!("delivery-retry:{alert_id}:{attempt}:{expiry}"),
    )
}

/// PUBLIC_BASE_URL (one trailing slash stripped) else https://VERCEL_URL
/// else "" (unknowable — scheduling refuses).
pub fn public_base_url(state: &AppState) -> String {
    if let Some(explicit) = state.config.public_base_url.as_deref() {
        let explicit = explicit.strip_suffix('/').unwrap_or(explicit);
        if !explicit.is_empty() {
            return explicit.to_string();
        }
    }
    match state.config.vercel_url.as_deref().filter(|v| !v.is_empty()) {
        Some(v) => format!("https://{v}"),
        None => String::new(),
    }
}

/// Queue retry attempt N. Body carries ONLY id/attempt/token (L-07);
/// message is a liveness proof, never sent. Returns Node's shape.
pub async fn schedule_retry(state: &AppState, alert_id: &str, attempt: i64, message: &str) -> Value {
    let Some(delay) = next_retry_delay(attempt) else {
        return json!({ "queued": false, "reason": "no-more-retries" });
    };
    let Some(token) = retry_token(state, alert_id, attempt) else {
        return json!({ "queued": false, "reason": "no-signing-secret" });
    };
    let base = public_base_url(state);
    if base.is_empty() {
        return json!({ "queued": false, "reason": "no-public-url" });
    }
    if message.is_empty() {
        return json!({ "queued": false, "reason": "no-message" });
    }
    let res = publish_delayed(
        state,
        &format!("{base}/delivery-retry"),
        json!({ "alertId": alert_id, "attempt": attempt, "token": token }),
        delay,
        Some(&format!("delivery-retry:{alert_id}:{attempt}")),
    )
    .await;
    if res.queued {
        json!({ "queued": true, "attempt": attempt, "delaySeconds": delay })
    } else {
        json!({ "queued": false, "reason": res.reason.unwrap_or_else(|| "publish-failed".into()) })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stored_contacts_only() {
        let contacts = vec![
            json!({ "name": "Stored", "phone": "+919876543210", "pushToken": "" }),
            json!({ "name": "Stranger", "phone": "+919999999999", "pushToken": "" }),
            json!({ "name": "PushOnly", "phone": "", "pushToken": "tok" }),
        ];
        let kept = filter_contacts_by_stored(&contacts, &["+919876543210".into()]);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0]["name"], "Stored");
    }

    #[test]
    fn receipt_shaping_and_retry_merge() {
        let old = vec![
            json!({ "channel": "telegram", "state": "failed", "sent": 0, "failed": 1, "attempts": 1 }),
            json!({ "channel": "sms", "state": "delivered", "sent": 2, "failed": 0, "attempts": 1 }),
        ];
        let fresh = vec![
            json!({ "channel": "telegram", "state": "partial", "sent": 1, "failed": 1, "attempts": 1 }),
        ];
        let merged = apply_retry_receipts(&old, &fresh);
        assert_eq!(merged.len(), 2);
        assert_eq!(merged[0]["attempts"], 2);
        assert_eq!(merged[0]["state"], "partial");
        assert_eq!(merged[1]["attempts"], 1);
        assert_eq!(receipts_summary(&merged), (3, 1));
    }

    #[test]
    fn retry_delays() {
        assert_eq!(next_retry_delay(1), Some(30));
        assert_eq!(next_retry_delay(3), Some(300));
        assert_eq!(next_retry_delay(4), None);
    }
}
