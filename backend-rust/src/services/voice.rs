//! services/voice.js — Gnani Vachana speech (Timbre TTS + Prisma STT).
//! TTS: POST https://api.vachana.ai/api/v1/tts/inference (X-API-Key-ID,
//! X-API-Request-ID) -> raw audio bytes. STT: POST /stt/v3 multipart
//! (audio_file + language_code/format/model) -> {transcript, ...}.
//! Without GNANI_API_KEY every call reports channel-not-configured.
//! Vachana has no telephony leg: send_voice_alert honestly reports
//! voice-call-not-supported instead of faking a call. Transcripts and
//! synthesised text are never logged.
//!
//! Daily quota (50/account/day, L-03 ladder): Upstash atomic INCR ->
//! Postgres gnani_daily_usage (read-then-write, not atomic) -> memory
//! (fail-open, per-instance). Check peeks, record increments.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::services::redis::Redis;
use crate::services::validate_system::js_number;
use crate::state::AppState;
use crate::time::{now_iso, now_unix_ms};

const TTS_URL: &str = "https://api.vachana.ai/api/v1/tts/inference";
const STT_URL: &str = "https://api.vachana.ai/stt/v3";
const TTS_MODEL: &str = "timbre-v2.5";
const TTS_VOICE: &str = "Nalini";
const TTS_LANGUAGE: &str = "hi-IN";
const STT_MODEL: &str = "prisma-v3.0";
const STT_LANGUAGE: &str = "indic-auto";
pub const MAX_AUDIO_BYTES: usize = 2 * 1024 * 1024;
pub const GNANI_DAILY_CAP: i64 = 50;

pub fn voice_configured(state: &AppState) -> bool {
    state.config.gnani_api_key.is_some()
}

// --- daily quota ------------------------------------------------------

fn daily_counts() -> &'static Mutex<HashMap<String, i64>> {
    static COUNTS: OnceLock<Mutex<HashMap<String, i64>>> = OnceLock::new();
    COUNTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn today() -> String {
    now_iso()[..10].to_string()
}

fn day_key(key: &str) -> String {
    format!("{key}:{}", today())
}

/// gnaniQuotaKey: user id when JWT present, else IP (routes are
/// JWT-only; IP branch is the fallback).
pub fn gnani_quota_key(user_id: Option<&str>, ip: Option<&str>) -> String {
    match user_id {
        Some(id) if !id.is_empty() => format!("user:{id}"),
        _ => format!("ip:{}", ip.unwrap_or("unknown")),
    }
}

fn memory_quota(key: &str) -> i64 {
    let mut counts = daily_counts().lock().unwrap();
    if counts.len() > 5000 {
        let today = today();
        counts.retain(|k, _| k.ends_with(&today));
    }
    counts.get(&day_key(key)).copied().unwrap_or(0)
}

#[derive(Debug)]
pub struct Quota {
    pub allowed: bool,
    pub used: i64,
    pub remaining: i64,
    pub shared: bool,
    pub atomic: bool,
}

fn quota(used: i64, shared: bool, atomic: bool, record: bool) -> Quota {
    Quota {
        // Check: used < cap. Record (after increment): used <= cap.
        allowed: if record { used <= GNANI_DAILY_CAP } else { used < GNANI_DAILY_CAP },
        used,
        remaining: (GNANI_DAILY_CAP - used).max(0),
        shared,
        atomic,
    }
}

pub async fn check_gnani_quota(state: &AppState, key: &str) -> Quota {
    let redis = Redis::from_state(state);
    if redis.configured() {
        // Plain GET peek, no increment. cache_get logs + returns None
        // on error — Node then falls through; a Redis miss also reads
        // as 0 in Node (Number(null) || 0) and returns shared. The two
        // are indistinguishable through cache_get, so a miss/error
        // both answer used=0 shared here (Node: miss shared, error
        // falls through — delta only when Redis is down AND a lower
        // rung holds a count).
        let raw = redis.cache_get(&format!("gnani:{}", day_key(key))).await;
        let used = raw
            .as_ref()
            .and_then(js_number)
            .filter(|n| n.is_finite())
            .map(|n| n as i64)
            .unwrap_or(0);
        return quota(used, true, true, false);
    }
    if state.supabase.db_configured() {
        match state.supabase.select_one("gnani_daily_usage", &day_key(key)).await {
            Ok(row) => {
                let used = row
                    .get("count")
                    .and_then(js_number)
                    .filter(|n| n.is_finite())
                    .map(|n| n as i64)
                    .unwrap_or(0);
                return quota(used, true, false, false);
            }
            Err(reason) if reason == "not_found" => return quota(0, true, false, false),
            Err(reason) => {
                eprintln!("❌ Gnani quota read failed, failing open to memory: {reason}");
            }
        }
    }
    quota(memory_quota(key), false, false, false)
}

pub async fn record_gnani_call(state: &AppState, key: &str) -> Quota {
    let redis = Redis::from_state(state);
    if redis.configured() {
        match redis
            .check_rate_limit(&format!("gnani:{}", day_key(key)), GNANI_DAILY_CAP, 24 * 60 * 60)
            .await
        {
            Some((allowed, count)) => {
                return Quota {
                    allowed,
                    used: count,
                    remaining: (GNANI_DAILY_CAP - count).max(0),
                    shared: true,
                    atomic: true,
                };
            }
            None => {
                eprintln!("❌ Gnani quota Redis increment failed, falling through to Postgres/memory");
            }
        }
    }
    if state.supabase.db_configured() {
        let current = check_gnani_quota(state, key).await;
        let count = current.used + 1;
        let row = serde_json::json!({
            "id": day_key(key),
            "user_key": key,
            "day": today(),
            "count": count,
            "updated_at": now_iso(),
        });
        match state.supabase.upsert("gnani_daily_usage", row).await {
            Ok(()) => return quota(count, true, false, true),
            Err(reason) => {
                eprintln!("❌ Gnani quota write failed, counting in memory: {reason}");
            }
        }
    }
    let used = {
        let mut counts = daily_counts().lock().unwrap();
        let entry = counts.entry(day_key(key)).or_insert(0);
        *entry += 1;
        *entry
    };
    quota(used, false, false, true)
}

/// Test seam (Node _clearGnaniQuota).
pub fn clear_gnani_quota() {
    daily_counts().lock().unwrap().clear();
}

// --- synthesis / transcription ----------------------------------------

pub enum SynthesizeResult {
    Ok { audio: Vec<u8>, content_type: &'static str },
    Err(&'static str),
}

pub enum TranscribeResult {
    Ok { transcript: String, language_code: String },
    Err(&'static str),
}

/// Same request-id shape as the Python client (req_<12 hex>).
fn new_request_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let seed = format!("{}:{}:{}", now_unix_ms(), std::process::id(), n);
    let hex: String = Sha256::digest(seed.as_bytes())
        .iter()
        .take(6)
        .map(|b| format!("{b:02x}"))
        .collect();
    format!("req_{hex}")
}

fn trimmed_str(v: Option<&Value>) -> Option<&str> {
    v.and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
}

/// synthesizeSpeech: allowlist voice/language (only what this code
/// already uses) rejected before any Gnani call. Never throws.
pub async fn synthesize_speech(
    state: &AppState,
    text: &str,
    voice: Option<&Value>,
    language: Option<&Value>,
) -> SynthesizeResult {
    let Some(api_key) = &state.config.gnani_api_key else {
        return SynthesizeResult::Err("channel-not-configured");
    };
    if text.is_empty() {
        return SynthesizeResult::Err("empty-content");
    }
    if let Some(v) = trimmed_str(voice) {
        if v != TTS_VOICE {
            return SynthesizeResult::Err("unsupported-voice");
        }
    }
    if let Some(l) = trimmed_str(language) {
        if l != TTS_LANGUAGE {
            return SynthesizeResult::Err("unsupported-language");
        }
    }
    let body = serde_json::json!({
        "text": text.chars().take(1000).collect::<String>(),
        "model": TTS_MODEL,
        "voice": trimmed_str(voice).unwrap_or(TTS_VOICE),
        "language": trimmed_str(language).unwrap_or(TTS_LANGUAGE),
        "speed": 1.0,
        "audio_config": {
            "sample_rate": 44100,
            "encoding": "linear_pcm",
            "num_channels": 1,
            "sample_width": 2,
            "container": "wav",
        },
    });
    let resp = state
        .http
        .post(TTS_URL)
        .timeout(Duration::from_secs(30))
        .header("X-API-Key-ID", api_key)
        .header("X-API-Request-ID", new_request_id())
        .header("Content-Type", "application/json")
        .json(&body)
        .send()
        .await;
    match resp {
        Ok(resp) if resp.status().is_success() => match resp.bytes().await {
            Ok(audio) => SynthesizeResult::Ok { audio: audio.to_vec(), content_type: "audio/wav" },
            Err(_) => SynthesizeResult::Err("voice-transport-error"),
        },
        Ok(resp) => {
            eprintln!("❌ Gnani TTS rejected synthesis: HTTP {}", resp.status().as_u16());
            SynthesizeResult::Err("voice-rejected")
        }
        Err(e) => {
            eprintln!("❌ Gnani TTS failed: {}", if e.is_timeout() { "TimeoutError" } else { "transport-error" });
            SynthesizeResult::Err("voice-transport-error")
        }
    }
}

fn audio_extension(filename: &str) -> String {
    match filename.rsplit_once('.') {
        Some((_, ext)) if !ext.is_empty() && ext.bytes().all(|b| b.is_ascii_alphanumeric()) => {
            format!(".{}", ext.to_lowercase())
        }
        _ => String::new(),
    }
}

fn stt_mime(ext: &str) -> Option<&'static str> {
    match ext {
        ".wav" => Some("audio/wav"),
        ".mp3" => Some("audio/mpeg"),
        ".flac" => Some("audio/flac"),
        ".ogg" => Some("audio/ogg"),
        ".m4a" => Some("audio/mp4"),
        ".aac" => Some("audio/aac"),
        _ => None,
    }
}

/// transcribeAudio: filename only decides multipart name + validated
/// extension, never trusted as a path. Never throws.
pub async fn transcribe_audio(
    state: &AppState,
    audio: &[u8],
    filename: Option<&str>,
    language_code: Option<&str>,
) -> TranscribeResult {
    let Some(api_key) = &state.config.gnani_api_key else {
        return TranscribeResult::Err("channel-not-configured");
    };
    if audio.is_empty() {
        return TranscribeResult::Err("invalid-audio");
    }
    if audio.len() > MAX_AUDIO_BYTES {
        return TranscribeResult::Err("audio-too-large");
    }
    let name = filename.map(str::trim).filter(|s| !s.is_empty()).unwrap_or("clip.wav");
    let ext = audio_extension(name);
    let Some(mime) = stt_mime(&ext) else {
        return TranscribeResult::Err("unsupported-audio-format");
    };
    let language = language_code
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(STT_LANGUAGE);
    if language != STT_LANGUAGE {
        return TranscribeResult::Err("unsupported-language");
    }
    let part = reqwest::multipart::Part::bytes(audio.to_vec())
        .file_name(name.to_string())
        .mime_str(mime)
        .expect("static mime");
    let form = reqwest::multipart::Form::new()
        .text("language_code", language.to_string())
        .text("format", "verbatim")
        .text("model", STT_MODEL)
        .part("audio_file", part);
    let resp = state
        .http
        .post(STT_URL)
        .timeout(Duration::from_secs(30))
        .header("X-API-Key-ID", api_key)
        .header("X-API-Request-ID", new_request_id())
        .multipart(form)
        .send()
        .await;
    match resp {
        Ok(resp) if resp.status().is_success() => {
            let data: Value = resp.json().await.unwrap_or(Value::Null);
            match data.get("transcript").and_then(Value::as_str) {
                Some(transcript) => TranscribeResult::Ok {
                    transcript: transcript.to_string(),
                    language_code: data
                        .get("detected_language_code")
                        .and_then(Value::as_str)
                        .unwrap_or(STT_LANGUAGE)
                        .to_string(),
                },
                None => TranscribeResult::Err("voice-bad-response"),
            }
        }
        Ok(resp) => {
            eprintln!("❌ Gnani STT rejected transcription: HTTP {}", resp.status().as_u16());
            TranscribeResult::Err("voice-rejected")
        }
        Err(e) => {
            eprintln!("❌ Gnani STT failed: {}", if e.is_timeout() { "TimeoutError" } else { "transport-error" });
            TranscribeResult::Err("voice-transport-error")
        }
    }
}

// --- voice alert fan-out (no telephony leg) ----------------------------

/// services/sms.js normalizePhone. Local duplicate: the sms unit owns
/// this; dedupe on merge.
fn normalize_phone(phone: Option<&str>) -> String {
    let Some(phone) = phone else { return String::new() };
    let cleaned: String = phone.chars().filter(|c| !matches!(c, ' ' | '\t' | '\n' | '\r' | '-' | '(' | ')')).collect();
    let digits = cleaned.strip_prefix('+').unwrap_or(&cleaned);
    if digits.len() < 10 || digits.len() > 15 || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return String::new();
    }
    if cleaned.starts_with('+') {
        return cleaned;
    }
    if cleaned.len() == 12 && cleaned.starts_with("91") {
        return format!("+{cleaned}");
    }
    String::new()
}

/// sendVoiceAlert: counted shape callers expect, every target a failed
/// call with the honest reason. Contacts capped at 10, deduped by
/// normalized phone; full numbers never leave this module.
pub fn send_voice_alert(
    state: &AppState,
    message: &str,
    contact_phones: &[Option<String>],
) -> Value {
    if !voice_configured(state) {
        return serde_json::json!({ "sent": 0, "failed": 1, "reason": "channel-not-configured" });
    }
    if message.is_empty() {
        return serde_json::json!({ "sent": 0, "failed": 1, "reason": "empty-content" });
    }
    let mut targets: Vec<String> = Vec::new();
    for phone in contact_phones.iter().take(10) {
        let normalized = normalize_phone(phone.as_deref());
        if !normalized.is_empty() && !targets.contains(&normalized) {
            targets.push(normalized);
        }
    }
    if targets.is_empty() {
        return serde_json::json!({ "sent": 0, "failed": 1, "reason": "no-voice-recipients" });
    }
    serde_json::json!({ "sent": 0, "failed": targets.len(), "reason": "voice-call-not-supported" })
}
