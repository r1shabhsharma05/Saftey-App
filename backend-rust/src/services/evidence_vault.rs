//! services/evidenceVault.js — hash-chained evidence verification (D27).
//! chain[i] = sha256(chain[i-1] + sha256(bytes[i])), chain[-1] = "".
//! A chunk missing from the private `evidence` bucket fails the vault
//! (ok:false), never silently skipped. Without storage config: ok:false
//! reason "storage_not_configured", registry unverified, still HTTP 200.
//! M-07 bounds: ≤100 chunks/call (10 when any size unknown), 500 MB
//! ceiling on ACTUAL bytes, 60 s cache by registry fingerprint; beyond
//! a cap the vault reports truncated:true with skipped paths.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::services::evidence_store;
use crate::state::AppState;
use crate::supabase::encode_uri_component;
use crate::time::{now_iso, now_unix_ms};

pub const MAX_VERIFY_CHUNKS: usize = 100;
pub const MAX_VERIFY_CHUNKS_UNKNOWN_SIZE: usize = 10;
pub const MAX_VERIFY_BYTES: usize = 500 * 1024 * 1024;
pub const VAULT_CACHE_TTL_MS: i64 = 60 * 1000;

pub fn sha256hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// Pure chain over per-chunk SHA-256 hex strings, in vault order.
/// rootHash is None for zero chunks.
pub fn compute_chain(hashes: &[String]) -> (Vec<String>, Option<String>) {
    let mut chain = Vec::new();
    let mut prev = String::new();
    for h in hashes {
        prev = sha256hex(format!("{prev}{h}").as_bytes());
        chain.push(prev.clone());
    }
    let root = chain.last().cloned();
    (chain, root)
}

fn storage_configured(state: &AppState) -> bool {
    state.config.supabase_base().is_some() && state.config.supabase_service_role_key.is_some()
}

/// One Storage object download with the service_role key (private
/// bucket). Err(reason): "storage_not_configured" | "not_found" | msg.
async fn download_chunk_bytes(state: &AppState, storage_path: &str) -> Result<Vec<u8>, String> {
    let (Some(url), Some(key)) =
        (state.config.supabase_base(), &state.config.supabase_service_role_key)
    else {
        return Err("storage_not_configured".into());
    };
    let encoded = storage_path
        .split('/')
        .map(encode_uri_component)
        .collect::<Vec<_>>()
        .join("/");
    let resp = state
        .http
        .get(format!("{url}/storage/v1/object/evidence/{encoded}"))
        .timeout(Duration::from_secs(10))
        .header("apikey", key)
        .header("Authorization", format!("Bearer {key}"))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if resp.status().as_u16() == 404 {
        return Err("not_found".into());
    }
    if !resp.status().is_success() {
        return Err(format!("Request failed with status code {}", resp.status().as_u16()));
    }
    resp.bytes().await.map(|b| b.to_vec()).map_err(|e| e.to_string())
}

fn vault_cache() -> &'static Mutex<HashMap<String, (i64, Value)>> {
    static CACHE: OnceLock<Mutex<HashMap<String, (i64, Value)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn vault_cache_key(alert_id: &str, chunks: &[Value]) -> String {
    let fp = chunks
        .iter()
        .map(|c| {
            let path = c.get("storagePath").and_then(Value::as_str).unwrap_or("");
            let bytes = match c.get("bytes").and_then(Value::as_f64) {
                Some(b) if b.is_finite() => crate::services::validate_system::js_number_string(b),
                _ => "?".into(),
            };
            format!("{path}:{bytes}")
        })
        .collect::<Vec<_>>()
        .join("|");
    format!("{alert_id}:{}", sha256hex(fp.as_bytes()))
}

fn finish(cache_key: &str, vault: Value) -> Value {
    let mut cache = vault_cache().lock().unwrap();
    if cache.len() > 500 {
        cache.clear();
    }
    cache.insert(cache_key.to_string(), (now_unix_ms(), vault.clone()));
    vault
}

fn unverified_chunk(chunk: &Value) -> Value {
    let mut c = chunk.clone();
    c["sha256"] = Value::Null;
    c["chainHash"] = Value::Null;
    c["verified"] = Value::Bool(false);
    c
}

/// verifyAlert: always returns a vault object, never throws.
pub async fn verify_alert(state: &AppState, alert_id: &str) -> Value {
    let chunks = evidence_store::list(state, alert_id).await;
    let verified_at = now_iso();
    if chunks.is_empty() {
        return serde_json::json!({
            "alertId": alert_id, "ok": true, "verified": false, "reason": null,
            "chunks": [], "rootHash": null, "missing": [], "skipped": [],
            "totalChunks": 0, "verifiedChunks": 0, "truncated": false,
            "verifiedAt": verified_at,
        });
    }
    let cache_key = vault_cache_key(alert_id, &chunks);
    {
        let cache = vault_cache().lock().unwrap();
        if let Some((at, vault)) = cache.get(&cache_key) {
            if now_unix_ms() - at < VAULT_CACHE_TTL_MS {
                return vault.clone();
            }
        }
    }
    if !storage_configured(state) {
        return finish(
            &cache_key,
            serde_json::json!({
                "alertId": alert_id, "ok": false, "verified": false,
                "reason": "storage_not_configured",
                "chunks": chunks.iter().map(unverified_chunk).collect::<Vec<_>>(),
                "rootHash": null,
                "missing": chunks.iter()
                    .map(|c| c.get("storagePath").cloned().unwrap_or(Value::Null))
                    .collect::<Vec<_>>(),
                "skipped": [], "totalChunks": chunks.len(), "verifiedChunks": 0,
                "truncated": false, "verifiedAt": verified_at,
            }),
        );
    }
    let unknown_size = chunks.iter().any(|c| {
        c.get("bytes").and_then(Value::as_f64).map(|b| !b.is_finite() || b <= 0.0).unwrap_or(true)
    });
    let chunk_cap = if unknown_size { MAX_VERIFY_CHUNKS_UNKNOWN_SIZE } else { MAX_VERIFY_CHUNKS };
    let mut hashes: Vec<String> = Vec::new();
    let mut verified_chunks: Vec<Value> = Vec::new();
    let mut missing: Vec<Value> = Vec::new();
    let mut skipped: Vec<Value> = Vec::new();
    let mut total_bytes = 0usize;
    let mut truncated = false;
    let mut truncate_reason: Option<&str> = None;
    let mut i = 0;
    while i < chunks.len() {
        let chunk = &chunks[i];
        let path = chunk.get("storagePath").and_then(Value::as_str).unwrap_or("");
        if i >= chunk_cap {
            truncated = true;
            truncate_reason = Some("chunk_cap_exceeded");
            skipped.push(Value::String(path.to_string()));
            verified_chunks.push(unverified_chunk(chunk));
            i += 1;
            continue;
        }
        let bytes = match download_chunk_bytes(state, path).await {
            Ok(b) => b,
            Err(_) => {
                missing.push(Value::String(path.to_string()));
                verified_chunks.push(unverified_chunk(chunk));
                i += 1;
                continue;
            }
        };
        if total_bytes + bytes.len() > MAX_VERIFY_BYTES {
            truncated = true;
            truncate_reason = Some("byte_ceiling_exceeded");
            for rest in &chunks[i..] {
                skipped.push(rest.get("storagePath").cloned().unwrap_or(Value::Null));
                verified_chunks.push(unverified_chunk(rest));
            }
            break;
        }
        total_bytes += bytes.len();
        let hash = sha256hex(&bytes);
        hashes.push(hash.clone());
        let mut vc = chunk.clone();
        vc["sha256"] = Value::String(hash);
        vc["chainHash"] = Value::Null;
        vc["verified"] = Value::Bool(true);
        verified_chunks.push(vc);
        i += 1;
    }
    let (chain, root_hash) = compute_chain(&hashes);
    let mut chain_i = 0;
    for vc in verified_chunks.iter_mut() {
        if vc.get("verified").and_then(Value::as_bool) == Some(true) {
            vc["chainHash"] = Value::String(chain[chain_i].clone());
            chain_i += 1;
        }
    }
    let ok = missing.is_empty() && !truncated;
    finish(
        &cache_key,
        serde_json::json!({
            "alertId": alert_id,
            "ok": ok,
            "verified": ok && !chunks.is_empty(),
            "reason": if !missing.is_empty() {
                Value::String("chunks_missing_from_storage".into())
            } else {
                truncate_reason.map(|r| Value::String(r.into())).unwrap_or(Value::Null)
            },
            "chunks": verified_chunks,
            "rootHash": root_hash,
            "missing": missing,
            "skipped": skipped,
            "totalChunks": chunks.len(),
            "verifiedChunks": hashes.len(),
            "truncated": truncated,
            "verifiedAt": verified_at,
        }),
    )
}

/// buildProof: the shareable integrity proof (export shape).
pub fn build_proof(vault: &Value) -> Value {
    let chunks = vault.get("chunks").and_then(Value::as_array).cloned().unwrap_or_default();
    let get = |k: &str| vault.get(k).cloned().unwrap_or(Value::Null);
    serde_json::json!({
        "version": 1,
        "alertId": get("alertId"),
        "exportedAt": now_iso(),
        "verified": get("verified"),
        "rootHash": get("rootHash"),
        "verifiedAt": get("verifiedAt"),
        "truncated": vault.get("truncated").cloned().unwrap_or(Value::Bool(false)),
        "reason": get("reason"),
        "totalChunks": vault.get("totalChunks").cloned()
            .unwrap_or_else(|| Value::from(chunks.len())),
        "verifiedChunks": vault.get("verifiedChunks").cloned().unwrap_or_else(|| {
            Value::from(chunks.iter()
                .filter(|c| c.get("verified").and_then(Value::as_bool) == Some(true))
                .count())
        }),
        "chunks": chunks.iter().map(|c| serde_json::json!({
            "kind": c.get("kind").cloned().unwrap_or(Value::Null),
            "index": c.get("index").cloned().unwrap_or(Value::Null),
            "storagePath": c.get("storagePath").cloned().unwrap_or(Value::Null),
            "bytes": c.get("bytes").cloned().unwrap_or(Value::Null),
            "mime": c.get("mime").cloned().unwrap_or(Value::Null),
            "uploadedAt": c.get("uploadedAt").cloned().unwrap_or(Value::Null),
            "sha256": c.get("sha256").cloned().unwrap_or(Value::Null),
            "chainHash": c.get("chainHash").cloned().unwrap_or(Value::Null),
            "verified": c.get("verified").cloned().unwrap_or(Value::Null),
        })).collect::<Vec<_>>(),
    })
}

/// Test seam (Node _clearVaultCache).
pub fn clear_vault_cache() {
    vault_cache().lock().unwrap().clear();
}
