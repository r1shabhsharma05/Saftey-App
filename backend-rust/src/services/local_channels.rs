//! LOCAL minimal ports of the alert fan-out channels (alerts unit
//! owns the canonical ones — dedupe at merge): sms.js, telegram.js,
//! whatsapp.js, push.js, delivery.deliverAlert. Receipt shapes and
//! reason strings mirror Node exactly; unconfigured channels report
//! failed, never fake success. Push cannot mint its RS256 FCM token
//! without an RSA signer, so a configured push channel honestly
//! reports push-auth-failed until the alerts unit lands.

use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde_json::{json, Value};

use super::jsutil::encode_uri_component;
use super::local_platform::{normalize_phone, normalize_phone_value};
use crate::state::AppState;
use crate::time::now_unix_ms;

pub struct ChannelResult {
    pub sent: i64,
    pub failed: i64,
    pub reason: Option<String>,
}

fn failed(reason: &str) -> ChannelResult {
    ChannelResult { sent: 0, failed: 1, reason: Some(reason.into()) }
}

// --- sms.js ---

fn sms_config(state: &AppState) -> (String, String) {
    (
        state.config.httpsms_api_key.clone().unwrap_or_default(),
        state.config.httpsms_from.clone().unwrap_or_default().trim().to_string(),
    )
}

struct SmsStatus {
    configured: bool,
    at_ms: i64,
}

fn sms_status_cache() -> &'static Mutex<Option<SmsStatus>> {
    static CACHE: OnceLock<Mutex<Option<SmsStatus>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

const SMS_STATUS_CACHE_MS: i64 = 5 * 60 * 1000;

/// refreshSmsStatus probe (L-06): only a positive "no gateway phone"
/// or "invalid key" closes the gate; unknown fails open.
async fn refresh_sms_status(state: &AppState) -> bool {
    let (api_key, from) = sms_config(state);
    if api_key.is_empty() || from.is_empty() {
        *sms_status_cache().lock().unwrap() =
            Some(SmsStatus { configured: false, at_ms: now_unix_ms() });
        return false;
    }
    let configured = match state
        .http
        .get("https://api.httpsms.com/v1/phones")
        .timeout(Duration::from_secs(5))
        .header("x-api-key", &api_key)
        .send()
        .await
    {
        Ok(resp) if resp.status().as_u16() == 401 || resp.status().as_u16() == 403 => false,
        Ok(resp) if !resp.status().is_success() => true, // unreachable: fail open
        Ok(resp) => match resp.json::<Value>().await {
            Ok(data) => {
                let phones = data
                    .as_array()
                    .cloned()
                    .or_else(|| data.get("data").and_then(|d| d.as_array()).cloned());
                match phones {
                    Some(phones) => !phones.is_empty(),
                    None => true, // unknown shape: fail open
                }
            }
            Err(_) => true,
        },
        Err(_) => true, // unreachable: fail open
    };
    *sms_status_cache().lock().unwrap() =
        Some(SmsStatus { configured, at_ms: now_unix_ms() });
    configured
}

/// smsStatus().configured, sync: cache, else fail-open unknown with a
/// background probe kicked off (Node parity).
pub fn sms_configured(state: &AppState) -> bool {
    let (api_key, from) = sms_config(state);
    if api_key.is_empty() || from.is_empty() {
        return false;
    }
    {
        let cache = sms_status_cache().lock().unwrap();
        if let Some(status) = cache.as_ref() {
            if now_unix_ms() - status.at_ms < SMS_STATUS_CACHE_MS {
                return status.configured;
            }
        }
    }
    static PROBE_IN_FLIGHT: OnceLock<Mutex<bool>> = OnceLock::new();
    let in_flight = PROBE_IN_FLIGHT.get_or_init(|| Mutex::new(false));
    let should_probe = {
        let mut flag = in_flight.lock().unwrap();
        if *flag {
            false
        } else {
            *flag = true;
            true
        }
    };
    if should_probe {
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let state = state.clone();
            handle.spawn(async move {
                refresh_sms_status(&state).await;
                *in_flight.lock().unwrap() = false;
            });
        } else {
            *in_flight.lock().unwrap() = false;
        }
    }
    sms_status_cache()
        .lock()
        .unwrap()
        .as_ref()
        .map(|s| s.configured)
        .unwrap_or(true)
}

pub async fn send_sms(state: &AppState, to: &str, content: &str) -> ChannelResult {
    let (api_key, from) = sms_config(state);
    if api_key.is_empty() || from.is_empty() {
        return failed("channel-not-configured");
    }
    let recipient = normalize_phone(to);
    if recipient.is_empty() {
        return failed("invalid-phone");
    }
    if content.is_empty() {
        return failed("empty-content");
    }
    let resp = state
        .http
        .post("https://api.httpsms.com/v1/messages/send")
        .timeout(Duration::from_secs(6))
        .header("x-api-key", &api_key)
        .header("Content-Type", "application/json")
        .json(&json!({ "from": from, "to": recipient, "content": content }))
        .send()
        .await;
    match resp {
        Ok(r) if r.status().is_success() => ChannelResult { sent: 1, failed: 0, reason: None },
        Ok(r) => {
            println!("❌ httpSMS rejected message: HTTP {}", r.status().as_u16());
            failed("sms-rejected")
        }
        Err(_) => {
            println!("❌ httpSMS send failed: transport-error");
            failed("sms-transport-error")
        }
    }
}

fn distinct_phones(contacts: &[Value]) -> Vec<String> {
    let mut phones: Vec<String> = Vec::new();
    for c in contacts.iter().take(10) {
        let phone = normalize_phone_value(c.get("phone").unwrap_or(&Value::Null));
        if !phone.is_empty() && !phones.contains(&phone) {
            phones.push(phone);
        }
    }
    phones
}

async fn fan_out<F, Fut>(targets: Vec<String>, send: F) -> ChannelResult
where
    F: Fn(String) -> Fut,
    Fut: std::future::Future<Output = ChannelResult> + Send + 'static,
{
    let results = futures_join(targets.into_iter().map(send).collect()).await;
    let sent: i64 = results.iter().map(|r| r.sent).sum();
    let failed_count: i64 = results.iter().map(|r| r.failed).sum();
    let reason = if sent == 0 {
        results.first().and_then(|r| r.reason.clone())
    } else {
        None
    };
    ChannelResult { sent, failed: failed_count, reason }
}

/// Promise.all without a futures crate: spawn each, collect in order.
async fn futures_join<Fut>(futs: Vec<Fut>) -> Vec<ChannelResult>
where
    Fut: std::future::Future<Output = ChannelResult> + Send + 'static,
{
    let mut handles = Vec::new();
    for fut in futs {
        handles.push(tokio::spawn(fut));
    }
    let mut out = Vec::new();
    for handle in handles {
        out.push(handle.await.unwrap_or_else(|_| failed("transport-error")));
    }
    out
}

async fn send_sms_alert(state: &AppState, message: &str, contacts: &[Value]) -> ChannelResult {
    if !sms_configured(state) {
        return failed("channel-not-configured");
    }
    let phones = distinct_phones(contacts);
    if phones.is_empty() {
        return failed("no-sms-recipients");
    }
    let state = state.clone();
    let message = message.to_string();
    let result = fan_out(phones, move |to| {
        let state = state.clone();
        let message = message.clone();
        async move { send_sms(&state, &to, &message).await }
    })
    .await;
    if result.sent == 0 && result.reason.is_none() {
        return ChannelResult { reason: Some("sms-failed".into()), ..result };
    }
    result
}

// --- telegram.js ---

async fn send_telegram(state: &AppState, message: &str) -> ChannelResult {
    let token = state.config.telegram_bot_token.clone().unwrap_or_default();
    let chat_ids = &state.config.telegram_chat_ids;
    if token.is_empty() || chat_ids.is_empty() {
        println!("⚠️ Telegram disabled — set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_IDS.");
        return ChannelResult { sent: 0, failed: 1, reason: None };
    }
    let state = state.clone();
    let message = message.to_string();
    let results = futures_join(
        chat_ids
            .iter()
            .map(|chat_id| {
                let state = state.clone();
                let message = message.clone();
                let token = token.clone();
                let chat_id = chat_id.clone();
                async move {
                    // Bot API mandates the token in the URL; never logged.
                    let resp = state
                        .http
                        .post(format!("https://api.telegram.org/bot{token}/sendMessage"))
                        .timeout(Duration::from_secs(6))
                        .json(&json!({ "chat_id": chat_id, "text": message }))
                        .send()
                        .await;
                    match resp {
                        Ok(r) => {
                            let ok = r
                                .json::<Value>()
                                .await
                                .map(|d| d.get("ok").and_then(|v| v.as_bool()).unwrap_or(false))
                                .unwrap_or(false);
                            if ok {
                                ChannelResult { sent: 1, failed: 0, reason: None }
                            } else {
                                ChannelResult { sent: 0, failed: 1, reason: None }
                            }
                        }
                        Err(_) => ChannelResult { sent: 0, failed: 1, reason: None },
                    }
                }
            })
            .collect(),
    )
    .await;
    ChannelResult {
        sent: results.iter().map(|r| r.sent).sum(),
        failed: results.iter().map(|r| r.failed).sum(),
        reason: None,
    }
}

// --- whatsapp.js ---

async fn send_whatsapp_alert(state: &AppState, contacts: &[Value]) -> ChannelResult {
    let access_token = state.config.whatsapp_access_token.clone().unwrap_or_default();
    let phone_number_id = state
        .config
        .whatsapp_phone_number_id
        .clone()
        .unwrap_or_default()
        .trim()
        .to_string();
    let template_name = state
        .config
        .whatsapp_template_name
        .clone()
        .unwrap_or_default()
        .trim()
        .to_string();
    if access_token.is_empty() || phone_number_id.is_empty() || template_name.is_empty() {
        return failed("channel-not-configured");
    }
    let phones = distinct_phones(contacts);
    if phones.is_empty() {
        return failed("no-whatsapp-recipients");
    }
    let language = state.config.whatsapp_template_language().to_string();
    let state = state.clone();
    let result = fan_out(phones, move |to| {
        let state = state.clone();
        let access_token = access_token.clone();
        let phone_number_id = phone_number_id.clone();
        let template_name = template_name.clone();
        let language = language.clone();
        async move {
            let recipient = normalize_phone(&to).trim_start_matches('+').to_string();
            if recipient.is_empty() {
                return failed("invalid-phone");
            }
            let resp = state
                .http
                .post(format!(
                    "https://graph.facebook.com/v23.0/{}/messages",
                    encode_uri_component(&phone_number_id)
                ))
                .timeout(Duration::from_secs(6))
                .header("Authorization", format!("Bearer {access_token}"))
                .header("Content-Type", "application/json")
                .json(&json!({
                    "messaging_product": "whatsapp",
                    "recipient_type": "individual",
                    "to": recipient,
                    "type": "template",
                    "template": {
                        "name": template_name,
                        "language": { "code": language, "policy": "deterministic" },
                    },
                }))
                .send()
                .await;
            match resp {
                Ok(r) if r.status().is_success() => {
                    ChannelResult { sent: 1, failed: 0, reason: None }
                }
                Ok(r) => {
                    println!("❌ WhatsApp rejected message: HTTP {}", r.status().as_u16());
                    failed("whatsapp-rejected")
                }
                Err(_) => failed("whatsapp-transport-error"),
            }
        }
    })
    .await;
    if result.sent == 0 && result.reason.is_none() {
        return ChannelResult { reason: Some("whatsapp-failed".into()), ..result };
    }
    result
}

// --- push.js (honest local subset; see file header) ---

fn is_valid_push_token(token: &str) -> bool {
    !token.is_empty()
        && token.len() <= 1024
        && !token.chars().any(|c| c.is_whitespace() || (c as u32) <= 0x1f || c as u32 == 0x7f)
}

async fn send_push_alert(state: &AppState, message: &str, contacts: &[Value]) -> ChannelResult {
    let configured = [&state.config.fcm_project_id, &state.config.fcm_client_email, &state.config.fcm_private_key]
        .iter()
        .all(|v| v.as_ref().map(|s| !s.trim().is_empty()).unwrap_or(false));
    if !configured {
        return failed("channel-not-configured");
    }
    if message.is_empty() {
        return failed("empty-content");
    }
    let mut tokens: Vec<String> = Vec::new();
    for c in contacts.iter().take(10) {
        let token = c
            .get("pushToken")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().to_string())
            .unwrap_or_default();
        if is_valid_push_token(&token) && !tokens.contains(&token) {
            tokens.push(token);
        }
    }
    if tokens.is_empty() {
        return failed("no-push-recipients");
    }
    // RS256 service-account minting is the alerts unit's; until it
    // lands this channel fails honestly instead of faking a send.
    ChannelResult {
        sent: 0,
        failed: tokens.len() as i64,
        reason: Some("push-auth-failed".into()),
    }
}

// --- delivery.js deliverAlert ---

/// Parallel fan-out over telegram/sms/whatsapp/push; receipts in
/// CHANNELS order with Node's state/reason rules. Never throws.
pub async fn deliver_alert(state: &AppState, message: &str, contacts: &[Value]) -> Vec<Value> {
    let contacts_owned: Vec<Value> = contacts.to_vec();
    let (telegram, sms, whatsapp, push) = tokio::join!(
        send_telegram(state, message),
        send_sms_alert(state, message, &contacts_owned),
        send_whatsapp_alert(state, &contacts_owned),
        send_push_alert(state, message, &contacts_owned),
    );
    [
        ("telegram", telegram),
        ("sms", sms),
        ("whatsapp", whatsapp),
        ("push", push),
    ]
    .into_iter()
    .map(|(channel, r)| {
        let mut receipt = json!({
            "channel": channel,
            "state": if r.sent > 0 {
                if r.failed > 0 { "partial" } else { "delivered" }
            } else {
                "failed"
            },
            "sent": r.sent,
            "failed": r.failed,
            "attempts": 1,
        });
        if let Some(reason) = r.reason {
            receipt["reason"] = json!(reason);
        }
        receipt
    })
    .collect()
}

