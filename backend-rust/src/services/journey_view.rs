//! Port of Backend/services/journeyView.js — per-journey view tokens:
//! `<expiresAtMs>.<hex HMAC-SHA256("journey-view:<id>:<expiresAtMs>")>`
//! keyed by API_SECRET, 24 h TTL, timing-safe verify. No secret ->
//! no token can mint or verify (401 for every request, never open).

use super::crypto::{hex, hmac_sha256, timing_safe_eq};
use super::jsutil::js_number;
use crate::time::now_unix_ms;

pub const JOURNEY_VIEW_TOKEN_TTL_MS: i64 = 24 * 60 * 60 * 1000;

pub fn journey_token(secret: Option<&str>, journey_id: &str, expires_at_ms: i64) -> Option<String> {
    let secret = secret.filter(|s| !s.is_empty())?;
    if journey_id.is_empty() {
        return None;
    }
    let mac = hmac_sha256(
        secret.as_bytes(),
        format!("journey-view:{journey_id}:{expires_at_ms}").as_bytes(),
    );
    Some(format!("{expires_at_ms}.{}", hex(&mac)))
}

pub fn mint_journey_token(secret: Option<&str>, journey_id: &str) -> Option<String> {
    journey_token(secret, journey_id, now_unix_ms() + JOURNEY_VIEW_TOKEN_TTL_MS)
}

pub fn verify_journey_token(secret: Option<&str>, journey_id: &str, token: &str) -> bool {
    verify_expiry_token(token, |expires| journey_token(secret, journey_id, expires))
}

/// Shared `<expiry>.<mac>` verify (journeyView + journeyEscalation):
/// expiry is JS Number() of the prefix; the whole presented string is
/// compared timing-safe against the re-minted token, so a non-canonical
/// expiry spelling ("0123.…") never verifies, exactly as in Node.
pub fn verify_expiry_token(token: &str, mint: impl Fn(i64) -> Option<String>) -> bool {
    let Some(dot) = token.find('.') else {
        return false;
    };
    if dot == 0 {
        return false;
    }
    let expires = js_number(&token[..dot]);
    if !expires.is_finite() || now_unix_ms() as f64 > expires {
        return false;
    }
    // Node mints with the float expiry interpolated; only integral
    // expiries can match a canonical mint, others fail the compare.
    if expires.fract() != 0.0 || expires.abs() > 9.007_199_254_740_992e15 {
        return false;
    }
    let Some(expected) = mint(expires as i64) else {
        return false;
    };
    timing_safe_eq(token.as_bytes(), expected.as_bytes())
}
