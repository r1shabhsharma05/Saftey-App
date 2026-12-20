//! services/phoneCode.js + signupCode.js + loginCode.js — shared
//! issue/verify over a code store; signup namespace additionally mints
//! the proof token on verify. Separate stores: a login code can never
//! verify a signup and vice versa.

use super::code_store::{issue_code, login_store, signup_store, verify_code, CodeRecord, CodeStore, ProofRecord};
use super::signup_proof::mint_signup_proof;
use super::sms::normalize_phone_opt as normalize_phone;
use crate::state::AppState;
use crate::time::{now_iso, now_unix_ms};

/// issuePhoneCode: durable BEFORE the SMS leaves. Throws
/// "could-not-persist-code" when the DB is configured but the mirror
/// failed (route 502s, no SMS). Returns the plain code for SMS only.
async fn issue_phone_code(state: &AppState, store: &CodeStore, phone: &str) -> Result<String, String> {
    let clean = normalize_phone(Some(phone)).ok_or("Invalid phone number")?;
    let mut rec = store.load(&state.supabase, &clean).await.unwrap_or_else(|| CodeRecord::new(&clean));
    let prev_verification = rec.verification.clone();
    // A fresh code retires any unspent proof.
    rec.proof = None;
    let code = match issue_code(&mut rec, now_unix_ms()) {
        Ok(c) => c,
        Err(e) => {
            // Node mutates the in-memory record in place, so the proof
            // retirement is visible even when the cap throws. Mirror
            // that memory-only (no DB write, as in Node).
            store.put_memory_only(&rec);
            return Err(e);
        }
    };
    rec.updated_at = Some(now_iso());
    let (ok, reason) = store.save(&state.supabase, &rec).await;
    if !ok && reason.as_deref() != Some("not_configured") {
        // Roll the un-persisted code back out; the ledger push stays.
        rec.verification = prev_verification;
        store.put_memory_only(&rec);
        eprintln!("❌ code mirror save failed ({}) — code NOT issued", reason.as_deref().unwrap_or(""));
        return Err("could-not-persist-code".into());
    }
    Ok(code)
}

/// verifyPhoneCode: outcome persisted; success atomically consumed
/// cross-instance (R1e); mirror retry once, then direct row delete
/// (R1j) so a stale hash can never revive a consumed/killed code.
async fn verify_phone_code(
    state: &AppState,
    store: &CodeStore,
    phone: &str,
    code: &str,
) -> Result<CodeRecord, String> {
    let clean = normalize_phone(Some(phone)).ok_or("Invalid phone number")?;
    let mut rec = store
        .load(&state.supabase, &clean)
        .await
        .ok_or("No verification code pending")?;
    let old = rec.verification.clone();
    if let Err(e) = verify_code(&mut rec, code, now_unix_ms()) {
        rec.updated_at = Some(now_iso());
        let (ok, reason) = store.save(&state.supabase, &rec).await;
        if !ok && reason.as_deref() != Some("not_configured") {
            eprintln!(
                "❌ code mirror save failed ({}) — attempts may not persist cross-instance",
                reason.as_deref().unwrap_or("")
            );
        }
        return Err(e);
    }
    if state.supabase.db_configured() {
        if let Some(old_v) = &old {
            let (ok, consumed, reason) =
                store.consume(&state.supabase, &clean, &old_v.hash, old_v.attempts).await;
            if ok && !consumed {
                // Another instance already consumed it; restore in
                // memory only (the winner owns the row), fail generic.
                rec.verification = old.clone();
                store.put_memory_only(&rec);
                return Err("Invalid or expired code".into());
            }
            if !ok {
                eprintln!(
                    "❌ code atomic consume failed ({}) — continuing with mirror save",
                    reason.as_deref().unwrap_or("")
                );
            }
        }
    }
    rec.updated_at = Some(now_iso());
    let (ok, reason) = store.save(&state.supabase, &rec).await;
    if !ok && reason.as_deref() != Some("not_configured") {
        eprintln!("❌ code mirror save failed ({}) — retrying once", reason.as_deref().unwrap_or(""));
        let (ok2, reason2) = store.save(&state.supabase, &rec).await;
        if !ok2 && reason2.as_deref() != Some("not_configured") {
            eprintln!(
                "❌ code mirror save failed again ({}) — deleting Postgres row directly",
                reason2.as_deref().unwrap_or("")
            );
            let _ = state.supabase.delete(store.table, "phone", &clean).await;
        }
    }
    Ok(rec)
}

pub async fn issue_signup_code(state: &AppState, phone: &str) -> Result<String, String> {
    issue_phone_code(state, signup_store(), phone).await
}

pub async fn issue_login_code(state: &AppState, phone: &str) -> Result<String, String> {
    issue_phone_code(state, login_store(), phone).await
}

/// verifySignupCode: on success mint + persist the proof (R1c).
/// Proof is None only when no signing secret is configured.
pub async fn verify_signup_code(
    state: &AppState,
    phone: &str,
    code: &str,
) -> Result<Option<String>, String> {
    let clean = normalize_phone(Some(phone)).ok_or("Invalid phone number")?;
    let mut record = verify_phone_code(state, signup_store(), &clean, code).await?;
    let proof = mint_signup_proof(&state.config, &clean, now_unix_ms());
    if let Some(p) = &proof {
        record.proof = Some(ProofRecord { hash: p.hash.clone(), expires_at: Some(p.expires_at.clone()) });
        let (ok, reason) = signup_store().save(&state.supabase, &record).await;
        if !ok && reason.as_deref() != Some("not_configured") {
            eprintln!(
                "❌ signup proof mirror save failed ({}) — proof is memory-only on this instance",
                reason.as_deref().unwrap_or("")
            );
        }
    }
    Ok(proof.map(|p| p.token))
}

pub async fn verify_login_code(state: &AppState, phone: &str, code: &str) -> Result<(), String> {
    verify_phone_code(state, login_store(), phone, code).await.map(|_| ())
}
