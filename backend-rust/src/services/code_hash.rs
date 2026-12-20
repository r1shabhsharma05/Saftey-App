//! services/codeHash.js — scrypt code hashes (M-20). Same params and
//! format as Node so stored hashes verify cross-implementation:
//! N=16384, r=8, p=1, keylen=64, 16-byte salt, `scrypt$<saltHex>$<hex>`.
//! Legacy salted-SHA-256 rows (`sha256("<salt>:<code>")`) still verify.

use rand::RngCore;
use sha2::{Digest, Sha256};

use super::{from_hex, timing_safe_eq, to_hex};

const SCRYPT_LOG_N: u8 = 14; // N = 16384
const SCRYPT_R: u32 = 8;
const SCRYPT_P: u32 = 1;
const SCRYPT_KEYLEN: usize = 64;
const SALT_BYTES: usize = 16;

fn scrypt_derive(code: &str, salt: &[u8]) -> Option<Vec<u8>> {
    let params = scrypt::Params::new(SCRYPT_LOG_N, SCRYPT_R, SCRYPT_P, SCRYPT_KEYLEN).ok()?;
    let mut out = vec![0u8; SCRYPT_KEYLEN];
    scrypt::scrypt(code.as_bytes(), salt, &params, &mut out).ok()?;
    Some(out)
}

pub fn hash_code(code: &str) -> String {
    let mut salt = [0u8; SALT_BYTES];
    rand::thread_rng().fill_bytes(&mut salt);
    // Params are compile-time constants; derivation cannot fail.
    let derived = scrypt_derive(code, &salt).expect("scrypt params valid");
    format!("scrypt${}${}", to_hex(&salt), to_hex(&derived))
}

pub fn is_scrypt_hash(stored: &str) -> bool {
    stored.starts_with("scrypt$")
}

pub struct VerifyResult {
    pub matched: bool,
    pub legacy: bool,
}

/// verifyCodeHash(code, stored, legacySalt).
pub fn verify_code_hash(code: &str, stored: Option<&str>, legacy_salt: Option<&str>) -> VerifyResult {
    let miss = VerifyResult { matched: false, legacy: false };
    let stored = match stored {
        Some(s) if !s.is_empty() => s,
        _ => return miss,
    };
    if is_scrypt_hash(stored) {
        let parts: Vec<&str> = stored.split('$').collect();
        if parts.len() != 3 {
            return miss;
        }
        let derived = match scrypt_derive(code, &from_hex(parts[1])) {
            Some(d) => d,
            None => return miss,
        };
        return VerifyResult {
            matched: timing_safe_eq(&derived, &from_hex(parts[2])),
            legacy: false,
        };
    }
    // Legacy: salted SHA-256 hex.
    let salt = match legacy_salt {
        Some(s) if !s.is_empty() => s,
        _ => return miss,
    };
    let attempt = Sha256::digest(format!("{salt}:{code}").as_bytes());
    VerifyResult { matched: timing_safe_eq(&attempt, &from_hex(stored)), legacy: true }
}

pub fn sha256_hex(data: &str) -> String {
    to_hex(&Sha256::digest(data.as_bytes()))
}
