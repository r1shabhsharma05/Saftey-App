//! Port of Backend/services/push.js — FCM HTTP v1. One OAuth access
//! token minted per fan-out (RS256 service-account JWT, hand-rolled
//! signing in crypto.rs), generic notification body only (13.7: no
//! name/phone/location in the push payload).

use std::time::Duration;

use serde_json::{json, Value};

use super::crypto::{base64url_encode, rsa_sha256_sign};
use super::ChannelResult;
use crate::state::AppState;

const FCM_SCOPE: &str = "https://www.googleapis.com/auth/firebase.messaging";
const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";

fn config(state: &AppState) -> (String, String, String) {
    (
        state
            .config
            .fcm_project_id
            .as_deref()
            .unwrap_or("")
            .trim()
            .to_string(),
        state
            .config
            .fcm_client_email
            .as_deref()
            .unwrap_or("")
            .trim()
            .to_string(),
        state
            .config
            .fcm_private_key
            .as_deref()
            .unwrap_or("")
            .replace("\\n", "\n")
            .trim()
            .to_string(),
    )
}

pub fn push_status(state: &AppState) -> bool {
    let (p, e, k) = config(state);
    !p.is_empty() && !e.is_empty() && !k.is_empty()
}

pub fn is_valid_push_token(token: &str) -> bool {
    !token.is_empty()
        && token.len() <= 1024
        && !token.chars().any(|c| c.is_whitespace() || (c as u32) < 0x20 || c as u32 == 0x7f)
}

/// Mint one OAuth token; None on any failure (caller reports
/// push-auth-failed, sends nothing).
pub async fn mint_access_token(state: &AppState) -> Option<String> {
    let (_, client_email, private_key) = config(state);
    let now = crate::time::now_unix_ms() / 1000;
    let header = base64url_encode(br#"{"alg":"RS256","typ":"JWT"}"#);
    let payload = base64url_encode(
        json!({
            "iss": client_email,
            "scope": FCM_SCOPE,
            "aud": TOKEN_URL,
            "iat": now,
            "exp": now + 3600,
        })
        .to_string()
        .as_bytes(),
    );
    let signing_input = format!("{header}.{payload}");
    let signature = rsa_sha256_sign(&private_key, signing_input.as_bytes())?;
    let assertion = format!("{signing_input}.{}", base64url_encode(&signature));
    let resp = state
        .http
        .post(TOKEN_URL)
        .timeout(Duration::from_secs(6))
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(format!(
            "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion={}",
            crate::supabase::encode_uri_component(&assertion)
        ))
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let data: Value = resp.json().await.ok()?;
    data.get("access_token")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

pub async fn send_push(
    state: &AppState,
    to: &str,
    title: &str,
    body: &str,
    access_token: Option<&str>,
) -> ChannelResult {
    let (project_id, _, _) = config(state);
    if project_id.is_empty() {
        return ChannelResult::failed("channel-not-configured");
    }
    if !is_valid_push_token(to) {
        return ChannelResult::failed("invalid-token");
    }
    if body.is_empty() {
        return ChannelResult::failed("empty-content");
    }
    let Some(access_token) = access_token.filter(|t| !t.is_empty()) else {
        return ChannelResult::failed("push-auth-failed");
    };
    let resp = state
        .http
        .post(format!(
            "https://fcm.googleapis.com/v1/projects/{}/messages:send",
            crate::supabase::encode_uri_component(&project_id)
        ))
        .timeout(Duration::from_secs(6))
        .bearer_auth(access_token)
        .json(&json!({
            "message": {
                "token": to,
                "notification": { "title": title, "body": body },
            },
        }))
        .send()
        .await;
    match resp {
        Ok(r) if r.status().is_success() => ChannelResult::sent(),
        Ok(r) => {
            println!("❌ FCM rejected message: HTTP {}", r.status().as_u16());
            ChannelResult::failed("push-rejected")
        }
        Err(_) => ChannelResult::failed("push-transport-error"),
    }
}

pub async fn send_push_alert(state: &AppState, message: &str, contacts: &[Value]) -> ChannelResult {
    if !push_status(state) {
        return ChannelResult::failed("channel-not-configured");
    }
    if message.is_empty() {
        return ChannelResult::failed("empty-content");
    }
    let mut tokens: Vec<String> = Vec::new();
    for c in contacts.iter().take(10) {
        if let Some(t) = c.get("pushToken").and_then(Value::as_str) {
            let t = t.trim().to_string();
            if is_valid_push_token(&t) && !tokens.contains(&t) {
                tokens.push(t);
            }
        }
    }
    if tokens.is_empty() {
        return ChannelResult::failed("no-push-recipients");
    }
    let Some(access_token) = mint_access_token(state).await else {
        return ChannelResult {
            sent: 0,
            failed: tokens.len() as u64,
            reason: Some("push-auth-failed".into()),
        };
    };
    let mut handles = Vec::new();
    for to in tokens {
        let state = state.clone();
        let access_token = access_token.clone();
        handles.push(tokio::spawn(async move {
            send_push(
                &state,
                &to,
                "🚨 SafeLife SOS Alert",
                "SafeLife SOS — open the app for details",
                Some(&access_token),
            )
            .await
        }));
    }
    let mut results = Vec::new();
    for h in handles {
        results.push(h.await.unwrap_or_else(|_| ChannelResult::failed("push-transport-error")));
    }
    ChannelResult::aggregate(results, "push-failed")
}
