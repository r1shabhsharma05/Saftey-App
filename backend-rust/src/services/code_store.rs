//! services/codeStore.js (store factory) + the issue/verify code math
//! from services/guardian.js (issueCode/verifyCode — LOCAL DUPLICATE,
//! dedupe with the guardians unit at integration).
//!
//! Memory is the fast path, Postgres the shared truth. The row holds
//! ONLY the salted hash. Ledger (code_requests) and, for signup, the
//! proof hash are mirrored. save() races the mirror at 1.5s so a dead
//! DB cannot stall signup; unconfigured DB = memory-only, not failure.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use rand::Rng;
use serde_json::{json, Value};

use super::code_hash::{hash_code, verify_code_hash};
use super::parse_iso_ms;
use super::sms::normalize_phone_opt as normalize_phone;
use crate::supabase::Supabase;
use crate::time::iso_from_unix_ms;

pub const MAX_PHONES: usize = 1000;
const MIRROR_TIMEOUT_MS: u64 = 1500;

pub const CODE_TTL_MS: i64 = 10 * 60 * 1000;
pub const MAX_CODE_ATTEMPTS: i64 = 5;
pub const MAX_CODES_PER_HOUR: usize = 3;
const CODE_REQUEST_WINDOW_MS: i64 = 60 * 60 * 1000;

#[derive(Clone, Debug)]
pub struct Verification {
    pub hash: String,
    pub salt: Option<String>,
    pub expires_at: Option<String>,
    pub attempts: i64,
}

#[derive(Clone, Debug)]
pub struct ProofRecord {
    pub hash: String,
    pub expires_at: Option<String>,
}

#[derive(Clone, Debug)]
pub struct CodeRecord {
    pub phone: String,
    pub verification: Option<Verification>,
    pub code_requests: Vec<i64>,
    pub proof: Option<ProofRecord>,
    pub updated_at: Option<String>,
}

impl CodeRecord {
    pub fn new(phone: &str) -> Self {
        Self { phone: phone.into(), verification: None, code_requests: Vec::new(), proof: None, updated_at: None }
    }
}

/// guardian.js issueCode: prune ledger, enforce 3/hr, mint 6-digit code.
/// Returns the PLAIN code only for the SMS adapter. Err = Node throw msg.
pub fn issue_code(rec: &mut CodeRecord, now_ms: i64) -> Result<String, String> {
    let window_start = now_ms - CODE_REQUEST_WINDOW_MS;
    rec.code_requests.retain(|t| *t > window_start);
    if rec.code_requests.len() >= MAX_CODES_PER_HOUR {
        return Err("Too many verification codes requested — try again later".into());
    }
    rec.code_requests.push(now_ms);
    let code = format!("{:06}", rand::thread_rng().gen_range(0..1_000_000u32));
    rec.verification = Some(Verification {
        hash: hash_code(&code),
        salt: None,
        expires_at: Some(iso_from_unix_ms(now_ms + CODE_TTL_MS)),
        attempts: 0,
    });
    rec.updated_at = Some(iso_from_unix_ms(now_ms));
    Ok(code)
}

/// guardian.js verifyCode: expiry clears, wrong guess counts, 5th kill
/// clears, success clears. Err = Node throw msg (route genericizes).
pub fn verify_code(rec: &mut CodeRecord, code: &str, now_ms: i64) -> Result<(), String> {
    let v = match &rec.verification {
        Some(v) => v.clone(),
        None => return Err("No verification code pending".into()),
    };
    // Date.parse(expiresAt) <= now; unparseable = NaN, NaN <= now false.
    if let Some(exp) = v.expires_at.as_deref().and_then(parse_iso_ms) {
        if exp <= now_ms {
            rec.verification = None;
            rec.updated_at = Some(iso_from_unix_ms(now_ms));
            return Err("Verification code expired — request a new code".into());
        }
    }
    let result = verify_code_hash(code, Some(&v.hash), v.salt.as_deref());
    if !result.matched {
        let attempts = v.attempts + 1;
        if attempts >= MAX_CODE_ATTEMPTS {
            rec.verification = None;
            rec.updated_at = Some(iso_from_unix_ms(now_ms));
            return Err("Too many attempts — request a new code".into());
        }
        if let Some(cur) = &mut rec.verification {
            cur.attempts = attempts;
        }
        rec.updated_at = Some(iso_from_unix_ms(now_ms));
        return Err(format!("Invalid verification code ({} attempts left)", MAX_CODE_ATTEMPTS - attempts));
    }
    rec.verification = None;
    rec.updated_at = Some(iso_from_unix_ms(now_ms));
    Ok(())
}

struct Memory {
    map: HashMap<String, CodeRecord>,
    order: Vec<String>, // insertion order for MAX_PHONES eviction
}

pub struct CodeStore {
    pub table: &'static str,
    with_proof: bool,
    memory: Mutex<Memory>,
}

/// Process-global stores, like Node's module-level Maps (per instance).
pub fn signup_store() -> &'static CodeStore {
    static STORE: OnceLock<CodeStore> = OnceLock::new();
    STORE.get_or_init(|| CodeStore::new("signup_codes", true))
}

pub fn login_store() -> &'static CodeStore {
    static STORE: OnceLock<CodeStore> = OnceLock::new();
    STORE.get_or_init(|| CodeStore::new("login_codes", false))
}

impl CodeStore {
    pub fn new(table: &'static str, with_proof: bool) -> Self {
        Self { table, with_proof, memory: Mutex::new(Memory { map: HashMap::new(), order: Vec::new() }) }
    }

    fn to_row(&self, rec: &CodeRecord) -> Value {
        let mut row = json!({
            "id": rec.phone,
            "phone": rec.phone,
            "code_hash": rec.verification.as_ref().map(|v| v.hash.clone()),
            "code_salt": rec.verification.as_ref().and_then(|v| v.salt.clone()),
            "code_expires_at": rec.verification.as_ref().and_then(|v| v.expires_at.clone()),
            "code_attempts": rec.verification.as_ref().map(|v| v.attempts).unwrap_or(0),
            "code_requests": rec.code_requests,
        });
        if self.with_proof {
            row["proof_hash"] = json!(rec.proof.as_ref().map(|p| p.hash.clone()));
            row["proof_expires_at"] = json!(rec.proof.as_ref().and_then(|p| p.expires_at.clone()));
        }
        row["updated_at"] = json!(rec.updated_at.clone().unwrap_or_else(crate::time::now_iso));
        row
    }

    fn from_row(&self, row: &Value) -> CodeRecord {
        let s = |k: &str| row.get(k).and_then(Value::as_str).map(str::to_string);
        CodeRecord {
            phone: s("phone").unwrap_or_default(),
            verification: s("code_hash").map(|hash| Verification {
                hash,
                salt: s("code_salt"),
                expires_at: s("code_expires_at"),
                attempts: row.get("code_attempts").and_then(Value::as_i64).unwrap_or(0),
            }),
            code_requests: row
                .get("code_requests")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f as i64))).collect())
                .unwrap_or_default(),
            proof: if self.with_proof {
                s("proof_hash").map(|hash| ProofRecord { hash, expires_at: s("proof_expires_at") })
            } else {
                None
            },
            updated_at: s("updated_at"),
        }
    }

    fn put_memory(&self, rec: &CodeRecord, evict: bool) {
        let mut mem = self.memory.lock().unwrap();
        if !mem.map.contains_key(&rec.phone) {
            if evict && mem.map.len() >= MAX_PHONES {
                // Drop entries with no pending verification until room.
                let mut i = 0;
                while mem.map.len() >= MAX_PHONES && i < mem.order.len() {
                    let p = mem.order[i].clone();
                    if mem.map.get(&p).map(|r| r.verification.is_none()).unwrap_or(false) {
                        mem.map.remove(&p);
                        mem.order.remove(i);
                    } else {
                        i += 1;
                    }
                }
            }
            if evict || mem.map.len() < MAX_PHONES {
                mem.order.push(rec.phone.clone());
                mem.map.insert(rec.phone.clone(), rec.clone());
            }
        } else {
            mem.map.insert(rec.phone.clone(), rec.clone());
        }
    }

    /// Memory-only write (Node mutates the loaded record in place; this
    /// is how callers make such mutations visible without a mirror).
    pub fn put_memory_only(&self, rec: &CodeRecord) {
        self.put_memory(rec, true);
    }

    /// save(): memory immediately; mirror unless DB unconfigured; race
    /// at 1.5s. Returns (ok, reason) like Node's {ok, reason}.
    pub async fn save(&self, db: &Supabase, rec: &CodeRecord) -> (bool, Option<String>) {
        self.put_memory(rec, true);
        if !db.db_configured() {
            return (false, Some("not_configured".into()));
        }
        let (db2, table, row) = (db.clone(), self.table, self.to_row(rec));
        // Spawned so a timeout leaves the mirror running (Promise.race).
        let task = tokio::spawn(async move { db2.upsert(table, row).await });
        match tokio::time::timeout(Duration::from_millis(MIRROR_TIMEOUT_MS), task).await {
            Ok(Ok(Ok(()))) => (true, None),
            Ok(Ok(Err(reason))) => (false, Some(reason)),
            Ok(Err(_)) => (false, Some("mirror-error".into())),
            Err(_) => (false, Some("mirror-timeout".into())),
        }
    }

    /// load(): memory first, then Postgres; seed memory on DB hit.
    pub async fn load(&self, db: &Supabase, phone: &str) -> Option<CodeRecord> {
        let clean = normalize_phone(Some(phone))?;
        if let Some(rec) = self.memory.lock().unwrap().map.get(&clean).cloned() {
            return Some(rec);
        }
        if !db.db_configured() {
            return None;
        }
        let row = db.select_by(self.table, "phone", &clean).await.ok()?;
        let rec = self.from_row(&row);
        self.put_memory(&rec, false);
        Some(rec)
    }

    /// consume(): atomic conditional PATCH (R1e). (ok, consumed, reason)
    pub async fn consume(
        &self,
        db: &Supabase,
        phone: &str,
        expected_hash: &str,
        attempts: i64,
    ) -> (bool, bool, Option<String>) {
        let clean = match normalize_phone(Some(phone)) {
            Some(c) => c,
            None => return (false, false, Some("invalid-phone".into())),
        };
        if !db.db_configured() {
            return (false, false, Some("not_configured".into()));
        }
        let filters: [(&str, &str, String); 3] = [
            ("phone", "eq", clean),
            ("code_hash", "eq", expected_hash.to_string()),
            ("code_attempts", "lt", "5".to_string()),
        ];
        let patch = json!({ "code_hash": null, "code_expires_at": null, "code_attempts": attempts });
        match db.conditional_update(self.table, &filters, patch).await {
            Ok(rows) => (true, !rows.is_empty(), None),
            Err(reason) => (false, false, Some(reason)),
        }
    }

    /// drop(): account deletion wipes the in-memory record.
    pub fn drop_phone(&self, phone: &str) {
        if let Some(clean) = normalize_phone(Some(phone)) {
            let mut mem = self.memory.lock().unwrap();
            mem.map.remove(&clean);
            mem.order.retain(|p| p != &clean);
        }
    }
}
