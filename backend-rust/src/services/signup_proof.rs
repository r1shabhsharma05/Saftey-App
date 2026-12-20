//! services/signupProof.js — single-use proof token binding a verified
//! phone to account creation (R1c). Format `expiryMs.HMAC-SHA256 hex`,
//! keyed by PROOF_SECRET (fallback API_SECRET). The stored hash is
//! cleared on first use; plain proof never logged.

use hmac::{Hmac, KeyInit, Mac};
use sha2::Sha256;

use super::code_hash::sha256_hex;
use super::{parse_iso_ms, timing_safe_eq, to_hex};
use crate::config::Config;
use crate::time::iso_from_unix_ms;

pub const PROOF_TTL_MS: i64 = 10 * 60 * 1000;

fn secret(config: &Config) -> Option<&str> {
    config.proof_secret.as_deref().or(config.api_secret.as_deref())
}

pub struct MintedProof {
    pub token: String,
    pub hash: String,
    pub expires_at: String,
}

pub fn mint_signup_proof(config: &Config, phone: &str, now_ms: i64) -> Option<MintedProof> {
    let secret = secret(config)?;
    if phone.is_empty() {
        return None;
    }
    let expires_at_ms = now_ms + PROOF_TTL_MS;
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).ok()?;
    mac.update(format!("signup-proof:{phone}:{expires_at_ms}").as_bytes());
    let token = format!("{expires_at_ms}.{}", to_hex(&mac.finalize().into_bytes()));
    Some(MintedProof {
        hash: sha256_hex(&token),
        token,
        expires_at: iso_from_unix_ms(expires_at_ms),
    })
}

/// verifySignupProof(phone, token, rec): stored proof must exist, be
/// unexpired, match the presented hash; HMAC recomputed too.
pub fn verify_signup_proof(
    config: &Config,
    phone: &str,
    token: &str,
    rec: &super::code_store::CodeRecord,
    now_ms: i64,
) -> bool {
    if secret(config).is_none() {
        return false;
    }
    let proof = match &rec.proof {
        Some(p) if !p.hash.is_empty() => p,
        _ => return false,
    };
    let dot = match token.find('.') {
        Some(d) if d > 0 => d,
        _ => return false,
    };
    let expires_at_ms: i64 = match token[..dot].parse::<f64>() {
        Ok(v) if v.is_finite() => v as i64,
        _ => return false,
    };
    if now_ms > expires_at_ms {
        return false;
    }
    if let Some(exp) = proof.expires_at.as_deref().and_then(parse_iso_ms) {
        if exp <= now_ms {
            return false;
        }
    }
    let expected = match mint_signup_proof(config, phone, expires_at_ms - PROOF_TTL_MS) {
        Some(e) => e,
        None => return false,
    };
    if !timing_safe_eq(token.as_bytes(), expected.token.as_bytes()) {
        return false;
    }
    timing_safe_eq(sha256_hex(token).as_bytes(), proof.hash.as_bytes())
}
