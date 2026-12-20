//! services/turnstile.js — Cloudflare Turnstile siteverify (6.3).
//! Fail OPEN + one warning while TURNSTILE_SECRET_KEY is unset
//! (fail-closed would break all auth until keys exist). Once set, a
//! missing/invalid token or transport error is a hard failure.

use std::sync::Once;
use std::time::Duration;

use crate::state::AppState;

const SITEVERIFY_URL: &str = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

static WARNED: Once = Once::new();

/// verifyTurnstile(token) -> ok. Reason strings stay server-side; the
/// route answers one generic 400 either way.
pub async fn verify_turnstile(state: &AppState, token: Option<&str>) -> bool {
    let secret = match &state.config.turnstile_secret_key {
        Some(s) => s.clone(),
        None => {
            WARNED.call_once(|| {
                eprintln!(
                    "⚠️  TURNSTILE_SECRET_KEY is not set — code requests skip human verification (fail-open). \
                     Set it in Vercel env once the Cloudflare Turnstile keys exist."
                );
            });
            return true;
        }
    };
    let token = match token {
        Some(t) if !t.is_empty() => t,
        _ => return false,
    };
    let resp = state
        .http
        .post(SITEVERIFY_URL)
        .timeout(Duration::from_secs(10))
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(format!(
            "secret={}&response={}",
            crate::supabase::encode_uri_component(&secret),
            crate::supabase::encode_uri_component(token)
        ))
        .send()
        .await;
    match resp {
        Ok(r) => {
            let data: Option<serde_json::Value> = r.json().await.ok();
            data.and_then(|d| d.get("success").and_then(serde_json::Value::as_bool)).unwrap_or(false)
        }
        Err(_) => false,
    }
}
