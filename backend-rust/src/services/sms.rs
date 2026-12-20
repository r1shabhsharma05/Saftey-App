//! Port of Backend/services/sms.js (httpSMS gateway).
//! normalizePhone is shared by other units (guardians/auth) — keep the
//! name/signature stable for the coordinator.
//! Config comes from AppState.config (read once at startup; Node reads
//! per call — restart picks up rotation, same observable contract as
//! config.rs documents).

use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Value};

use super::ChannelResult;
use crate::state::AppState;

const HTTPSMS_URL: &str = "https://api.httpsms.com/v1/messages/send";
const HTTPSMS_PHONES_URL: &str = "https://api.httpsms.com/v1/phones";
const SMS_STATUS_CACHE_MS: i64 = 5 * 60 * 1000;

/// Valid ONLY with explicit country code: +E.164 passes, 91-prefixed
/// 12-digit becomes +91..., bare 10-digit / 0-trunk rejected ("").
pub fn normalize_phone(phone: Option<&Value>) -> String {
    let Some(Value::String(s)) = phone else {
        return String::new();
    };
    normalize_phone_str(s)
}

/// Auth-unit call shape: Option in, None = invalid (Node "").
pub fn normalize_phone_opt(phone: Option<&str>) -> Option<String> {
    let p = normalize_phone_str(phone?);
    if p.is_empty() { None } else { Some(p) }
}

pub fn normalize_phone_str(phone: &str) -> String {
    let cleaned: String = phone
        .chars()
        .filter(|c| !matches!(c, ' ' | '\t' | '\n' | '\r' | '\x0b' | '\x0c' | '-' | '(' | ')'))
        .collect();
    // JS \s also covers unicode spaces; the filter above covers the
    // realistic set. Regex: ^\+?\d{10,15}$
    let digits = cleaned.strip_prefix('+').unwrap_or(&cleaned);
    if digits.len() < 10 || digits.len() > 15 || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return String::new();
    }
    if cleaned.starts_with('+') {
        return cleaned;
    }
    if digits.len() == 12 && digits.starts_with("91") {
        return format!("+{digits}");
    }
    String::new()
}

fn sms_config(state: &AppState) -> (Option<String>, String) {
    (
        state.config.httpsms_api_key.clone(),
        state
            .config
            .httpsms_from
            .as_deref()
            .unwrap_or("")
            .trim()
            .to_string(),
    )
}

#[derive(Clone)]
pub struct SmsStatus {
    pub configured: bool,
    pub gateway_phone: Option<bool>,
    pub checked_at: Option<String>,
    pub probe: &'static str,
}

impl SmsStatus {
    pub fn to_json(&self) -> Value {
        json!({
            "configured": self.configured,
            "gatewayPhone": self.gateway_phone,
            "checkedAt": self.checked_at,
            "probe": self.probe,
        })
    }
}

struct Cache {
    at_ms: i64,
    status: Option<SmsStatus>,
    probe_in_flight: bool,
}

static CACHE: Mutex<Cache> = Mutex::new(Cache {
    at_ms: 0,
    status: None,
    probe_in_flight: false,
});

fn set_cache(status: SmsStatus) -> SmsStatus {
    let mut c = CACHE.lock().unwrap();
    c.at_ms = crate::time::now_unix_ms();
    c.status = Some(status.clone());
    status
}

/// services/sms.js refreshSmsStatus: probe the phones list; fail OPEN
/// (configured:true, gatewayPhone:null) on transient failure — only a
/// positive no-phone / invalid-key closes the gate.
pub async fn refresh_sms_status(state: &AppState) -> SmsStatus {
    let (api_key, from) = sms_config(state);
    let Some(api_key) = api_key.filter(|_| !from.is_empty()) else {
        return set_cache(SmsStatus {
            configured: false,
            gateway_phone: None,
            checked_at: None,
            probe: "not-configured",
        });
    };
    let now = crate::time::now_iso();
    let resp = state
        .http
        .get(HTTPSMS_PHONES_URL)
        .timeout(Duration::from_secs(5))
        .header("x-api-key", &api_key)
        .send()
        .await;
    let resp = match resp {
        Ok(r) => r,
        Err(_) => {
            return set_cache(SmsStatus {
                configured: true,
                gateway_phone: None,
                checked_at: Some(now),
                probe: "unreachable",
            })
        }
    };
    let status = resp.status().as_u16();
    if status == 401 || status == 403 {
        return set_cache(SmsStatus {
            configured: false,
            gateway_phone: None,
            checked_at: Some(now),
            probe: "invalid-key",
        });
    }
    if !resp.status().is_success() {
        return set_cache(SmsStatus {
            configured: true,
            gateway_phone: None,
            checked_at: Some(now),
            probe: "unreachable",
        });
    }
    let data: Option<Value> = resp.json().await.ok();
    let phones_len = match &data {
        Some(Value::Array(a)) => Some(a.len()),
        Some(v) => v.get("data").and_then(Value::as_array).map(|a| a.len()),
        None => None,
    };
    match phones_len {
        None => set_cache(SmsStatus {
            configured: true,
            gateway_phone: None,
            checked_at: Some(now),
            probe: "unknown",
        }),
        Some(n) => set_cache(SmsStatus {
            configured: n > 0,
            gateway_phone: Some(n > 0),
            checked_at: Some(now),
            probe: if n > 0 { "ok" } else { "no-gateway-phone" },
        }),
    }
}

/// services/sms.js smsStatus: sync cache read; first call with a key
/// kicks a background probe. Unknown liveness fails OPEN.
pub fn sms_status(state: &AppState) -> SmsStatus {
    let (api_key, from) = sms_config(state);
    if api_key.is_none() || from.is_empty() {
        return SmsStatus {
            configured: false,
            gateway_phone: None,
            checked_at: None,
            probe: "not-configured",
        };
    }
    let now = crate::time::now_unix_ms();
    let (cached, kick) = {
        let mut c = CACHE.lock().unwrap();
        if let Some(s) = &c.status {
            if now - c.at_ms < SMS_STATUS_CACHE_MS {
                return s.clone();
            }
        }
        let kick = !c.probe_in_flight;
        if kick {
            c.probe_in_flight = true;
        }
        (c.status.clone(), kick)
    };
    if kick {
        let state = state.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                refresh_sms_status(&state).await;
                CACHE.lock().unwrap().probe_in_flight = false;
            });
        } else {
            CACHE.lock().unwrap().probe_in_flight = false;
        }
    }
    cached.unwrap_or(SmsStatus {
        configured: true,
        gateway_phone: None,
        checked_at: None,
        probe: "unknown",
    })
}

/// One SMS. Never throws; counted failure + reason.
pub async fn send_sms(state: &AppState, to: &str, content: &str) -> ChannelResult {
    let (api_key, from) = sms_config(state);
    let Some(api_key) = api_key.filter(|_| !from.is_empty()) else {
        return ChannelResult::failed("channel-not-configured");
    };
    let recipient = normalize_phone_str(to);
    if recipient.is_empty() {
        return ChannelResult::failed("invalid-phone");
    }
    if content.is_empty() {
        return ChannelResult::failed("empty-content");
    }
    let resp = state
        .http
        .post(HTTPSMS_URL)
        .timeout(Duration::from_secs(6))
        .header("x-api-key", &api_key)
        .json(&json!({ "from": from, "to": recipient, "content": content }))
        .send()
        .await;
    match resp {
        Ok(r) if r.status().is_success() => ChannelResult::sent(),
        Ok(r) => {
            println!("❌ httpSMS rejected message: HTTP {}", r.status().as_u16());
            ChannelResult::failed("sms-rejected")
        }
        Err(_) => ChannelResult::failed("sms-transport-error"),
    }
}

/// Distinct valid phones from contacts (cap 10), insertion order —
/// the dedupe every per-contact channel shares.
pub fn distinct_phones(contacts: &[Value]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for c in contacts.iter().take(10) {
        let p = normalize_phone(c.get("phone"));
        if !p.is_empty() && !out.contains(&p) {
            out.push(p);
        }
    }
    out
}

/// Fan-out: one SMS per distinct valid phone, parallel.
pub async fn send_sms_alert(state: &AppState, message: &str, contacts: &[Value]) -> ChannelResult {
    if !sms_status(state).configured {
        return ChannelResult::failed("channel-not-configured");
    }
    let phones = distinct_phones(contacts);
    if phones.is_empty() {
        return ChannelResult::failed("no-sms-recipients");
    }
    let mut handles = Vec::new();
    for to in phones {
        let state = state.clone();
        let message = message.to_string();
        handles.push(tokio::spawn(async move {
            send_sms(&state, &to, &message).await
        }));
    }
    let mut results = Vec::new();
    for h in handles {
        results.push(h.await.unwrap_or_else(|_| ChannelResult::failed("sms-transport-error")));
    }
    ChannelResult::aggregate(results, "sms-failed")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn normalize_phone_rules() {
        assert_eq!(normalize_phone(Some(&json!("+91 98765-43210"))), "+919876543210");
        assert_eq!(normalize_phone(Some(&json!("919876543210"))), "+919876543210");
        assert_eq!(normalize_phone(Some(&json!("9876543210"))), ""); // bare 10-digit rejected
        assert_eq!(normalize_phone(Some(&json!("09876543210"))), ""); // 0-trunk rejected
        assert_eq!(normalize_phone(Some(&json!("+1 (555) 123-4567"))), "+15551234567");
        assert_eq!(normalize_phone(Some(&json!(919876543210u64))), ""); // non-string
        assert_eq!(normalize_phone(None), "");
        assert_eq!(normalize_phone_str("+123"), "");
    }
}
