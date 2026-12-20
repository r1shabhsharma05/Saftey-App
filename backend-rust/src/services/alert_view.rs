//! Port of Backend/services/alertView.js — per-alert view token,
//! HMAC-SHA256 `expiry.mac` over `alert-view:<id>:<expiry>`, 24h TTL,
//! keyed by API_SECRET. No secret = no token minted or verified.

use super::crypto::{mint_expiry_token, verify_expiry_token};
use crate::state::AppState;

pub const VIEW_TOKEN_TTL_MS: i64 = 24 * 60 * 60 * 1000;

pub fn view_token(state: &AppState, alert_id: &str) -> Option<String> {
    view_token_at(state, alert_id, crate::time::now_unix_ms() + VIEW_TOKEN_TTL_MS)
}

pub fn view_token_at(state: &AppState, alert_id: &str, expires_at_ms: i64) -> Option<String> {
    if alert_id.is_empty() {
        return None;
    }
    mint_expiry_token(
        state.config.api_secret.as_deref(),
        &format!("alert-view:{alert_id}:{expires_at_ms}"),
        expires_at_ms,
    )
}

pub fn verify_view_token(state: &AppState, alert_id: &str, token: &str) -> bool {
    verify_expiry_token(
        state.config.api_secret.as_deref(),
        token,
        crate::time::now_unix_ms(),
        |expiry| format!("alert-view:{alert_id}:{expiry}"),
    )
}
