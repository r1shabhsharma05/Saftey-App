// 🎙️ Voice speech service — Gnani Vachana (Prisma STT + Timbre TTS).
// Replaces the Day 10 Bolna adapter (2026-11-14, Gnani challenge:
// the project must be built on Gnani's own speech models).
//
// Provider facts, verified against the official gnani-vachana Python
// client (~/workspace/tmp-work/gnani-venv, v0.9.0) — NOT docs hearsay:
//   TTS: POST https://api.vachana.ai/api/v1/tts/inference, headers
//        X-API-Key-ID + Content-Type: application/json +
//        X-API-Request-ID, body {text, model, voice, language, speed,
//        audio_config}. 200 -> raw audio bytes.
//   STT: POST https://api.vachana.ai/stt/v3, multipart form, file field
//        "audio_file" + fields language_code / format / model.
//        200 -> JSON {success, request_id, transcript, ...}.
// The key is GNANI_API_KEY (the client itself falls back to it).
//
// What Vachana is NOT: it has no phone-call / telephony endpoint —
// the package ships only stt + tts, and no Gnani outbound-call REST
// API is documented anywhere public (Gnani Agents is a console
// builder product). So the old sendVoiceCall phone leg CANNOT be
// re-pointed at Gnani: it honestly reports voice-call-not-supported
// instead of faking a call or guessing a calls URL. The escalation
// ladder already treats a failed voice step as a counted failure and
// continues, so this is honest telemetry, not a silent no-op. The
// outbound-call leg needs the Agent Builder console agent + its calls
// API — a separate, unverified piece. What this adapter DOES give the
// app, live: Timbre TTS for the spoken SOS message, and Prisma STT
// for the voice-trigger SOS (distress-phrase detection, Phase 1) —
// both exposed as thin routes in routes/voice.js.
//
// Config (server-side only, never in the app): GNANI_API_KEY. Without
// it, every call honestly reports channel-not-configured. Phones are
// validated, deduplicated, and never logged in full; transcripts and
// synthesised text are never logged either.
const { normalizePhone } = require("./sms");

const GNANI_BASE_URL = "https://api.vachana.ai";
const TTS_URL = `${GNANI_BASE_URL}/api/v1/tts/inference`;
const STT_URL = `${GNANI_BASE_URL}/stt/v3`;

// Live-verified 2026-11-14: Hindi TTS, timbre-v2.5, voice Nalini.
const TTS_MODEL = "timbre-v2.5";
const TTS_VOICE = "Nalini";
const TTS_LANGUAGE = "hi-IN";
const TTS_AUDIO_CONFIG = {
  sample_rate: 44100,
  encoding: "linear_pcm",
  num_channels: 1,
  sample_width: 2,
  container: "wav",
};

// Prisma v3.0 + indic-auto: the multilingual model, right for
// Hinglish distress phrases ("help me" / "mujhe bachao"). Audio is
// limited to 30 s per request — 2 MB decoded is a generous cap for
// a 30 s clip at telephony rates.
const STT_MODEL = "prisma-v3.0";
const STT_LANGUAGE = "indic-auto";
const MAX_AUDIO_BYTES = 2 * 1024 * 1024;
const STT_EXTENSIONS = new Set([".wav", ".mp3", ".flac", ".ogg", ".m4a", ".aac"]);
const STT_MIME = {
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
};

// Run-2 5.1: server-side allowlist for voice/language — ONLY the
// voices/languages this code already uses. Anything else is rejected
// before any Gnani call, so a caller cannot steer synthesis at an
// arbitrary voice or language.
const TTS_VOICES = new Set([TTS_VOICE]);
const TTS_LANGUAGES = new Set([TTS_LANGUAGE]);
const STT_LANGUAGES = new Set([STT_LANGUAGE]);

// Run-3 fix round 2 (6.1/8.1): per-account DAILY Gnani counter,
// now in SHARED storage — Supabase table `gnani_daily_usage`
// (migration 20261115220000_gnani_daily_usage.sql, NOT yet applied
// to the live DB — do not rely on it until then). One row per
// (caller, day): id = `${key}:${YYYY-MM-DD}`, count = calls used.
// Keyed by the caller's user id when a JWT is present, else by IP
// (voice routes are JWT-only now, so the IP branch is a fallback).
// Cap: 50 Gnani calls per account per day.
//
// L-03 atomicity ladder (cheapest atomic primitive wins):
//   1. Upstash Redis when configured — checkRateLimit is an atomic
//      INCR (services/redis.js), so the increment is exact across
//      instances. This is the primary path.
//   2. Postgres gnani_daily_usage when the DB is configured —
//      read-then-write, NOT atomic: two concurrent calls can both
//      read N and write N+1, undercounting by one. PostgREST has no
//      increment operator (a PATCH sets literal values), so a true
//      atomic Postgres increment needs an RPC migration — NOT added
//      here; that is the follow-up if Upstash is ever removed.
//   3. In-memory Map otherwise — fails OPEN (voice must never break
//      because the quota store is down) and is per-instance; the
//      cap is then 50/day per instance. Documented, not hidden.
const { dbStatus, dbSelectOne, dbUpsert } = require("./supabaseDb");
const { redisStatus, checkRateLimit, cacheGet } = require("./redis");
const GNANI_DAILY_CAP = 50;
const gnaniDailyCounts = new Map(); // `${key}:${YYYY-MM-DD}` -> calls (fallback only)
const gnaniQuotaKey = (req) =>
  req?.user?.id ? `user:${req.user.id}` : `ip:${req?.ip || "unknown"}`;
const gnaniDayKey = (key) => `${key}:${new Date().toISOString().slice(0, 10)}`;
const gnaniRowId = (key) => gnaniDayKey(key);
const memoryQuota = (key) => {
  if (gnaniDailyCounts.size > 5000) {
    const today = new Date().toISOString().slice(0, 10);
    for (const k of [...gnaniDailyCounts.keys()]) {
      if (!k.endsWith(today)) gnaniDailyCounts.delete(k);
    }
  }
  return gnaniDailyCounts.get(gnaniDayKey(key)) || 0;
};
const checkGnaniQuota = async (key) => {
  // L-03 (1): atomic shared counter — a plain GET peek, no increment.
  if (redisStatus().configured) {
    try {
      const raw = await cacheGet(`gnani:${gnaniRowId(key)}`);
      const used = Number(raw) || 0;
      return { allowed: used < GNANI_DAILY_CAP, used, remaining: Math.max(0, GNANI_DAILY_CAP - used), shared: true, atomic: true };
    } catch (err) {
      console.log("❌ Gnani quota Redis peek failed, falling through:", err.message);
    }
  }
  if (dbStatus().configured) {
    try {
      const res = await dbSelectOne("gnani_daily_usage", gnaniRowId(key));
      const used = res.ok ? Number(res.row?.count) || 0 : 0;
      if (res.ok || res.reason === "not_found") {
        return { allowed: used < GNANI_DAILY_CAP, used, remaining: Math.max(0, GNANI_DAILY_CAP - used), shared: true, atomic: false };
      }
      console.log("❌ Gnani quota read failed, failing open to memory:", res.reason);
    } catch (err) {
      console.log("❌ Gnani quota read failed, failing open to memory:", err.message);
    }
  }
  const used = memoryQuota(key);
  return { allowed: used < GNANI_DAILY_CAP, used, remaining: Math.max(0, GNANI_DAILY_CAP - used), shared: false, atomic: false };
};
const recordGnaniCall = async (key) => {
  // L-03 (1): ONE atomic INCR decides allowed/used — no
  // read-then-write race. The rolling 24 h window starts at the
  // first call of the day-key; the key itself is calendar-day
  // scoped, so a new day is a new counter regardless.
  if (redisStatus().configured) {
    try {
      const verdict = await checkRateLimit(`gnani:${gnaniRowId(key)}`, GNANI_DAILY_CAP, 24 * 60 * 60);
      if (verdict) {
        return { allowed: verdict.allowed, used: verdict.count, remaining: Math.max(0, GNANI_DAILY_CAP - verdict.count), shared: true, atomic: true };
      }
      console.log("❌ Gnani quota Redis increment failed, falling through to Postgres/memory");
    } catch (err) {
      console.log("❌ Gnani quota Redis increment failed, falling through to Postgres/memory:", err.message);
    }
  }
  if (dbStatus().configured) {
    try {
      const current = await checkGnaniQuota(key);
      const row = {
        id: gnaniRowId(key),
        user_key: key,
        day: new Date().toISOString().slice(0, 10),
        count: (current.used || 0) + 1,
        updated_at: new Date().toISOString(),
      };
      const saved = await dbUpsert("gnani_daily_usage", row);
      if (saved.ok) return { allowed: row.count <= GNANI_DAILY_CAP, used: row.count, remaining: Math.max(0, GNANI_DAILY_CAP - row.count), shared: true, atomic: false };
      console.log("❌ Gnani quota write failed, counting in memory:", saved.reason);
    } catch (err) {
      console.log("❌ Gnani quota write failed, counting in memory:", err.message);
    }
  }
  const k = gnaniDayKey(key);
  const used = (gnaniDailyCounts.get(k) || 0) + 1;
  gnaniDailyCounts.set(k, used);
  return { allowed: used <= GNANI_DAILY_CAP, used, remaining: Math.max(0, GNANI_DAILY_CAP - used), shared: false, atomic: false };
};

const voiceConfig = () => ({
  apiKey: process.env.GNANI_API_KEY || "",
});

// Config-status for callers — booleans only, never secret values.
const voiceStatus = () => {
  const { apiKey } = voiceConfig();
  return { configured: Boolean(apiKey) };
};

// Same request-id shape as the Python client (req_<12 hex>).
const newRequestId = () =>
  `req_${require("node:crypto").randomUUID().replace(/-/g, "").slice(0, 12)}`;

const gnaniHeaders = (apiKey) => ({
  "X-API-Key-ID": apiKey,
  "X-API-Request-ID": newRequestId(),
});

// Synthesise speech with Timbre TTS. Never throws: every failure mode
// returns a counted failure with a reason. Returns the raw audio bytes
// — the caller decides what to do with them (play, store, attach).
const synthesizeSpeech = async ({ text, voice, language, fetchImpl = fetch } = {}) => {
  const { apiKey } = voiceConfig();
  if (!apiKey) {
    return { ok: false, reason: "channel-not-configured" };
  }
  if (typeof text !== "string" || text.length === 0) {
    return { ok: false, reason: "empty-content" };
  }
  if (typeof voice === "string" && voice.trim() && !TTS_VOICES.has(voice.trim())) {
    return { ok: false, reason: "unsupported-voice" };
  }
  if (typeof language === "string" && language.trim() && !TTS_LANGUAGES.has(language.trim())) {
    return { ok: false, reason: "unsupported-language" };
  }
  try {
    const res = await fetchImpl(TTS_URL, {
      method: "POST",
      headers: {
        ...gnaniHeaders(apiKey),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        text: text.slice(0, 1000),
        model: TTS_MODEL,
        voice: typeof voice === "string" && voice.trim() ? voice.trim() : TTS_VOICE,
        language: typeof language === "string" && language.trim() ? language.trim() : TTS_LANGUAGE,
        speed: 1.0,
        audio_config: TTS_AUDIO_CONFIG,
      }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) {
      console.log("❌ Gnani TTS rejected synthesis: HTTP", res.status);
      return { ok: false, reason: "voice-rejected" };
    }
    const audio = Buffer.from(await res.arrayBuffer());
    return { ok: true, audio, contentType: "audio/wav", bytes: audio.length };
  } catch (err) {
    console.log("❌ Gnani TTS failed:", err.name || "transport-error");
    return { ok: false, reason: "voice-transport-error" };
  }
};

const audioExtension = (filename) => {
  const m = /(?:\.)([A-Za-z0-9]+)$/.exec(typeof filename === "string" ? filename : "");
  return m ? `.${m[1].toLowerCase()}` : "";
};

// Transcribe audio with Prisma STT. Never throws. `audio` is a Buffer
// (or Uint8Array); `filename` only decides the multipart file name
// and the validated extension — it is never trusted as a path.
const transcribeAudio = async ({ audio, filename, languageCode, fetchImpl = fetch } = {}) => {
  const { apiKey } = voiceConfig();
  if (!apiKey) {
    return { ok: false, reason: "channel-not-configured" };
  }
  if ((!Buffer.isBuffer(audio) && !(audio instanceof Uint8Array)) || audio.length === 0) {
    return { ok: false, reason: "invalid-audio" };
  }
  if (audio.length > MAX_AUDIO_BYTES) {
    return { ok: false, reason: "audio-too-large" };
  }
  const name = typeof filename === "string" && filename.trim() ? filename.trim() : "clip.wav";
  const ext = audioExtension(name);
  if (!STT_EXTENSIONS.has(ext)) {
    return { ok: false, reason: "unsupported-audio-format" };
  }
  const language = typeof languageCode === "string" && languageCode.trim() ? languageCode.trim() : STT_LANGUAGE;
  if (!STT_LANGUAGES.has(language)) {
    return { ok: false, reason: "unsupported-language" };
  }
  const form = new FormData();
  form.append("language_code", language);
  form.append("format", "verbatim");
  form.append("model", STT_MODEL);
  // No manual Content-Type: fetch sets the multipart boundary itself.
  form.append("audio_file", new Blob([audio], { type: STT_MIME[ext] }), name);
  try {
    const res = await fetchImpl(STT_URL, {
      method: "POST",
      headers: gnaniHeaders(apiKey),
      body: form,
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) {
      console.log("❌ Gnani STT rejected transcription: HTTP", res.status);
      return { ok: false, reason: "voice-rejected" };
    }
    const data = await res.json().catch(() => null);
    if (!data || typeof data.transcript !== "string") {
      return { ok: false, reason: "voice-bad-response" };
    }
    return {
      ok: true,
      transcript: data.transcript,
      languageCode:
        typeof data.detected_language_code === "string" ? data.detected_language_code : STT_LANGUAGE,
    };
  } catch (err) {
    console.log("❌ Gnani STT failed:", err.name || "transport-error");
    return { ok: false, reason: "voice-transport-error" };
  }
};

// Voice fan-out over the alert's emergency contacts — run-2 11.3:
// the per-contact sendVoiceCall stub is DELETED (Vachana has no
// telephony leg, so there is no call to make). This function keeps
// the counted shape callers expect but reports every target as a
// failed call with the honest reason — the escalation ladder records
// the step as skipped, never as a fake call. No full phone number
// ever leaves this module — logs carry counts only.
const sendVoiceAlert = async ({ message, contacts = [] } = {}) => {
  if (!voiceStatus().configured) {
    return { sent: 0, failed: 1, reason: "channel-not-configured" };
  }
  if (typeof message !== "string" || message.length === 0) {
    return { sent: 0, failed: 1, reason: "empty-content" };
  }
  const targets = [
    ...new Set(
      (Array.isArray(contacts) ? contacts : [])
        .slice(0, 10)
        .map((c) => normalizePhone(c?.phone))
        .filter(Boolean)
    ),
  ];
  if (targets.length === 0) {
    return { sent: 0, failed: 1, reason: "no-voice-recipients" };
  }
  return { sent: 0, failed: targets.length, reason: "voice-call-not-supported" };
};

module.exports = {
  voiceConfig,
  voiceStatus,
  synthesizeSpeech,
  transcribeAudio,
  sendVoiceAlert,
  GNANI_DAILY_CAP,
  gnaniQuotaKey,
  checkGnaniQuota,
  recordGnaniCall,
  // Test seam only.
  _clearGnaniQuota: () => gnaniDailyCounts.clear(),
};
