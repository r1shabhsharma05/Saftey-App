//! Port of Backend/services/telegram.js. Unconfigured = failed:1
//! (never a fake success). Parallel per chat, 6s timeout each.

use std::time::Duration;

use serde_json::json;

use super::ChannelResult;
use crate::state::AppState;

pub fn telegram_status(state: &AppState) -> (bool, usize) {
    (
        state.config.telegram_bot_token.is_some() && !state.config.telegram_chat_ids.is_empty(),
        state.config.telegram_chat_ids.len(),
    )
}

pub async fn send_telegram_message(state: &AppState, message: &str) -> ChannelResult {
    let (Some(token), chat_ids) = (
        state.config.telegram_bot_token.clone(),
        state.config.telegram_chat_ids.clone(),
    ) else {
        println!("⚠️ Telegram disabled — set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_IDS.");
        return ChannelResult { sent: 0, failed: 1, reason: None };
    };
    if chat_ids.is_empty() {
        println!("⚠️ Telegram disabled — set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_IDS.");
        return ChannelResult { sent: 0, failed: 1, reason: None };
    }
    let mut handles = Vec::new();
    for chat_id in chat_ids {
        let state = state.clone();
        let token = token.clone();
        let message = message.to_string();
        handles.push(tokio::spawn(async move {
            // Token rides in the URL by Bot API design; never log it.
            let resp = state
                .http
                .post(format!("https://api.telegram.org/bot{token}/sendMessage"))
                .timeout(Duration::from_secs(6))
                .json(&json!({ "chat_id": chat_id, "text": message }))
                .send()
                .await;
            match resp {
                Ok(r) => {
                    let data: Option<serde_json::Value> = r.json().await.ok();
                    let ok = data
                        .as_ref()
                        .and_then(|d| d.get("ok"))
                        .and_then(serde_json::Value::as_bool)
                        .unwrap_or(false);
                    if ok {
                        println!("✅ Message successfully sent to Telegram ID: {chat_id}");
                        (1, 0)
                    } else {
                        println!("❌ Telegram rejected message for {chat_id}");
                        (0, 1)
                    }
                }
                Err(_) => {
                    println!("❌ Failed for {chat_id}");
                    (0, 1)
                }
            }
        }));
    }
    let (mut sent, mut failed) = (0, 0);
    for h in handles {
        let (s, f) = h.await.unwrap_or((0, 1));
        sent += s;
        failed += f;
    }
    ChannelResult { sent, failed, reason: None }
}
