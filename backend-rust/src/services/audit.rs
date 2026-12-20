//! services/audit.js — structured JSON audit lines on stdout + Postgres
//! mirror (fire-and-forget). Never delays or fails the request path.
//! Actor is the verified user id when present, else a sha256 fingerprint
//! prefix of the presented key ("none" when absent). No PII in meta —
//! callers pass ids/counts only, exactly as in Node.

use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::state::AppState;
use crate::time::now_iso;

#[derive(Default)]
pub struct AuditOpts {
    pub actor_key: Option<String>,
    pub user_id: Option<String>,
    pub ip: Option<String>,
    pub meta: Option<Value>,
}

/// One-way fingerprint of a presented API key (16 hex chars).
pub fn fingerprint(presented_key: Option<&str>) -> String {
    match presented_key {
        None | Some("") => "none".into(),
        Some(key) => {
            let digest = Sha256::digest(key.as_bytes());
            digest.iter().take(8).map(|b| format!("{b:02x}")).collect()
        }
    }
}

pub fn audit(state: &AppState, action: &str, opts: AuditOpts) {
    let actor = match &opts.user_id {
        Some(id) if !id.is_empty() => id.clone(),
        _ => fingerprint(opts.actor_key.as_deref()),
    };
    let ts = now_iso();
    let mut entry = serde_json::json!({
        "ts": ts,
        "audit": true,
        "action": action,
        "actor": actor,
    });
    if let Some(ip) = &opts.ip {
        entry["ip"] = Value::String(ip.clone());
    }
    if let Some(meta) = &opts.meta {
        entry["meta"] = meta.clone();
    }
    // Stdout sink (Node writeSink): a failed write must not break the
    // request it observes — println! panics on broken pipe, so write
    // through a locked handle and ignore errors.
    use std::io::Write;
    let _ = writeln!(std::io::stdout().lock(), "{entry}");

    // Postgres mirror: fire-and-forget insert, same row shape as Node.
    if state.supabase.db_configured() {
        let supabase = state.supabase.clone();
        let alert_id = opts
            .meta
            .as_ref()
            .and_then(|m| m.get("alertId"))
            .cloned()
            .unwrap_or(Value::Null);
        let row = serde_json::json!({
            "ts": ts,
            "action": action,
            "actor": actor,
            "ip": opts.ip,
            "alert_id": alert_id,
            "meta": opts.meta,
        });
        tokio::spawn(async move {
            let _ = supabase.upsert("audit_events", row).await;
        });
    }
}

/// Auth-unit call shape audit(action, {ip, meta}): actor "none",
/// empty ip omitted (auth duplicate's exact entry shape).
pub fn audit_ip_meta(state: &AppState, action: &str, ip: &str, meta: Option<Value>) {
    audit(state, action, AuditOpts {
        ip: if ip.is_empty() { None } else { Some(ip.to_string()) },
        meta,
        ..Default::default()
    });
}
