//! Port of Backend/services/whatsapp.js — Meta Graph API v23.0
//! template message (parameterless template by contract), per
//! distinct contact phone. 2xx = accepted, not delivered.

use std::time::Duration;

use serde_json::{json, Value};

use super::sms::{distinct_phones, normalize_phone_str};
use super::ChannelResult;
use crate::state::AppState;

fn config(state: &AppState) -> (Option<String>, String, String, String) {
    (
        state.config.whatsapp_access_token.clone(),
        state
            .config
            .whatsapp_phone_number_id
            .as_deref()
            .unwrap_or("")
            .trim()
            .to_string(),
        state
            .config
            .whatsapp_template_name
            .as_deref()
            .unwrap_or("")
            .trim()
            .to_string(),
        state.config.whatsapp_template_language().to_string(),
    )
}

pub fn whatsapp_status(state: &AppState) -> bool {
    let (token, id, template, _) = config(state);
    token.is_some() && !id.is_empty() && !template.is_empty()
}

/// Meta wants E.164 without the leading +.
pub fn whatsapp_recipient(phone: &str) -> String {
    normalize_phone_str(phone)
        .strip_prefix('+')
        .unwrap_or("")
        .to_string()
}

pub async fn send_whatsapp(state: &AppState, to: &str) -> ChannelResult {
    let (token, phone_number_id, template_name, language) = config(state);
    let Some(token) = token.filter(|_| !phone_number_id.is_empty() && !template_name.is_empty())
    else {
        return ChannelResult::failed("channel-not-configured");
    };
    let recipient = whatsapp_recipient(to);
    if recipient.is_empty() {
        return ChannelResult::failed("invalid-phone");
    }
    let resp = state
        .http
        .post(format!(
            "https://graph.facebook.com/v23.0/{}/messages",
            crate::supabase::encode_uri_component(&phone_number_id)
        ))
        .timeout(Duration::from_secs(6))
        .bearer_auth(&token)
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
        Ok(r) if r.status().is_success() => ChannelResult::sent(),
        Ok(r) => {
            println!("❌ WhatsApp rejected message: HTTP {}", r.status().as_u16());
            ChannelResult::failed("whatsapp-rejected")
        }
        Err(_) => ChannelResult::failed("whatsapp-transport-error"),
    }
}

pub async fn send_whatsapp_alert(state: &AppState, contacts: &[Value]) -> ChannelResult {
    if !whatsapp_status(state) {
        return ChannelResult::failed("channel-not-configured");
    }
    let phones = distinct_phones(contacts);
    if phones.is_empty() {
        return ChannelResult::failed("no-whatsapp-recipients");
    }
    let mut handles = Vec::new();
    for to in phones {
        let state = state.clone();
        handles.push(tokio::spawn(async move { send_whatsapp(&state, &to).await }));
    }
    let mut results = Vec::new();
    for h in handles {
        results.push(
            h.await
                .unwrap_or_else(|_| ChannelResult::failed("whatsapp-transport-error")),
        );
    }
    ChannelResult::aggregate(results, "whatsapp-failed")
}
