//! All unit services merged (ports of Backend/services/*).
//! Collision resolutions at integration: sms = alerts superset
//! (auth call shape via normalize_phone_opt), audit = system superset
//! (auth call shape via audit_ip_meta), strikes = alerts superset
//! (identical record_strike, one shared store), crypto = alerts base
//! + journeys uniques (unhex/b64*/random_*/scrypt), validate =
//! alerts, validate_system = system (js_number semantics differ).
//! *_local / local_* duplicates kept as-is per unit reports.

pub mod alert_lifecycle;
pub mod alert_store;
pub mod alert_view;
pub mod audit;
pub mod audit_local;
pub mod battery;
pub mod battery_thresholds;
pub mod cache;
pub mod code_hash;
pub mod code_store;
pub mod crypto;
pub mod delivery;
pub mod escalation;
pub mod evidence_store;
pub mod evidence_vault;
pub mod feature_log;
pub mod guardian;
pub mod guardian_alert;
pub mod guardian_local;
pub mod guardian_match;
pub mod guardian_store;
pub mod journey;
pub mod journey_escalation;
pub mod journey_store;
pub mod journey_view;
pub mod journey_watch;
pub mod js;
pub mod jsutil;
pub mod local_channels;
pub mod local_platform;
pub mod login_precheck;
pub mod mailer;
pub mod phone_code;
pub mod places_prediction;
pub mod police;
pub mod push;
pub mod qstash;
pub mod qstash_local;
pub mod redis;
pub mod retention;
pub mod risk_score;
pub mod route;
pub mod safe_places;
pub mod safety_score;
pub mod signup_proof;
pub mod sms;
pub mod sos;
pub mod strikes;
pub mod supabase_auth;
pub mod telegram;
pub mod turnstile;
pub mod tz;
pub mod validate;
pub mod validate_system;
pub mod voice;
pub mod whatsapp;

use serde_json::Value;

/// Per-channel send outcome — Node's {sent, failed, reason?} shape.
#[derive(Clone, Debug)]
pub struct ChannelResult {
    pub sent: u64,
    pub failed: u64,
    pub reason: Option<String>,
}

impl ChannelResult {
    pub fn sent() -> Self {
        Self { sent: 1, failed: 0, reason: None }
    }
    pub fn failed(reason: &str) -> Self {
        Self {
            sent: 0,
            failed: 1,
            reason: Some(reason.into()),
        }
    }
    /// Fan-out aggregate: reason surfaces only when sent==0 (first
    /// result's reason, else the channel fallback) — sms/whatsapp/push.
    pub fn aggregate(results: Vec<ChannelResult>, fallback_reason: &str) -> Self {
        let sent: u64 = results.iter().map(|r| r.sent).sum();
        let failed: u64 = results.iter().map(|r| r.failed).sum();
        let reason = if sent == 0 {
            Some(
                results
                    .first()
                    .and_then(|r| r.reason.clone())
                    .unwrap_or_else(|| fallback_reason.into()),
            )
        } else {
            None
        };
        Self { sent, failed, reason }
    }
}

/// JS object field read helpers over Value records.
pub fn get_str<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

pub fn set_field(v: &mut Value, key: &str, value: Value) {
    if let Some(obj) = v.as_object_mut() {
        obj.insert(key.to_string(), value);
    }
}

/// Parse an ISO-8601 timestamp to epoch ms (JS `Date.parse` subset the
/// backend itself writes/reads: `YYYY-MM-DDTHH:MM:SS(.fff)?(Z|±HH:MM)`).
/// None = JS NaN — callers replicate NaN comparison semantics.
pub fn parse_iso_ms(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 20 || b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' || b[16] != b':' {
        return None;
    }
    let num = |a: usize, z: usize| -> Option<i64> {
        let t = &s[a..z];
        if t.bytes().all(|c| c.is_ascii_digit()) { t.parse().ok() } else { None }
    };
    let (y, mo, d) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
    let (hh, mm, ss) = (num(11, 13)?, num(14, 16)?, num(17, 19)?);
    if !(1..=12).contains(&mo) || hh > 23 || mm > 59 || ss > 60 {
        return None;
    }
    let days = crate::time::days_from_civil(y, mo as u32, d as u32);
    if crate::time::civil_from_days(days) != (y, mo as u32, d as u32) {
        return None;
    }
    let mut rest = &s[19..];
    let mut frac_ms: i64 = 0;
    if let Some(r) = rest.strip_prefix('.') {
        let digits: String = r.chars().take_while(|c| c.is_ascii_digit()).collect();
        if digits.is_empty() {
            return None;
        }
        let mut f = digits.clone();
        while f.len() < 3 {
            f.push('0');
        }
        frac_ms = f[..3].parse().ok()?;
        rest = &r[digits.len()..];
    }
    let offset_ms: i64 = if rest == "Z" || rest.is_empty() {
        0
    } else if rest.len() == 6 && (rest.starts_with('+') || rest.starts_with('-')) && rest.as_bytes()[3] == b':' {
        let oh: i64 = rest[1..3].parse().ok()?;
        let om: i64 = rest[4..6].parse().ok()?;
        let v = (oh * 60 + om) * 60_000;
        if rest.starts_with('-') { -v } else { v }
    } else {
        return None;
    };
    Some(days * 86_400_000 + (hh * 3600 + mm * 60 + ss) * 1000 + frac_ms - offset_ms)
}

/// Constant-time equality (Node crypto.timingSafeEqual call sites check
/// length first; length itself is not secret).
pub fn timing_safe_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for i in 0..a.len() {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

pub fn to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Node Buffer.from(hex, "hex"): stops at first invalid pair, odd
/// trailing nibble dropped.
pub fn from_hex(s: &str) -> Vec<u8> {
    let b = s.as_bytes();
    let val = |c: u8| -> Option<u8> {
        match c {
            b'0'..=b'9' => Some(c - b'0'),
            b'a'..=b'f' => Some(c - b'a' + 10),
            b'A'..=b'F' => Some(c - b'A' + 10),
            _ => None,
        }
    };
    let mut out = Vec::with_capacity(b.len() / 2);
    let mut i = 0;
    while i + 1 < b.len() {
        match (val(b[i]), val(b[i + 1])) {
            (Some(hi), Some(lo)) => out.push(hi * 16 + lo),
            _ => break,
        }
        i += 2;
    }
    out
}
