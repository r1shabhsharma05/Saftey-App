//! JS/Express semantics the routes lean on: lib/validate.js checks,
//! Number()/String() coercions, Date.parse (ISO subset the app sends),
//! query/body shapes. Records travel as serde_json::Value — the JS
//! object is the contract, so shapes stay byte-close to Node.

use serde_json::Value;

use crate::time::days_from_civil;

// --- lib/validate.js ---

pub fn is_finite_number(v: &Value) -> bool {
    match v {
        Value::Number(n) => n.as_f64().map(|f| f.is_finite()).unwrap_or(false),
        Value::String(s) if !s.trim().is_empty() => js_number(s).is_finite(),
        _ => false,
    }
}

/// toNumber: call only after the matching isValid* check passed.
pub fn to_number(v: &Value) -> f64 {
    match v {
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) => js_number(s.trim()),
        _ => f64::NAN,
    }
}

pub fn is_valid_latitude(v: &Value) -> bool {
    is_finite_number(v) && (-90.0..=90.0).contains(&to_number(v))
}

pub fn is_valid_longitude(v: &Value) -> bool {
    is_finite_number(v) && (-180.0..=180.0).contains(&to_number(v))
}

/// sanitizeText: numbers stringify JS-style; control chars + U+2028/29
/// stripped; trimmed; capped. JS caps by UTF-16 units — chars here
/// (astral-plane text can differ by a unit; noted in unit report).
pub fn sanitize_text(v: &Value, max_len: usize) -> String {
    let s = match v {
        Value::Number(n) => match n.as_f64() {
            Some(f) if f.is_finite() => js_num_str(f),
            _ => return String::new(),
        },
        Value::String(s) => s.clone(),
        _ => return String::new(),
    };
    let cleaned: String = s
        .chars()
        .filter(|c| {
            let cp = *c as u32;
            !(cp <= 0x1f || cp == 0x7f || cp == 0x2028 || cp == 0x2029)
        })
        .collect();
    cleaned.trim().chars().take(max_len).collect()
}

// --- JS coercions ---

/// Number(string): trim, "" -> 0, hex/octal/binary, Infinity, decimal.
/// Anything else NaN. (Number("12abc") is NaN, unlike parseFloat.)
pub fn js_number(s: &str) -> f64 {
    let t = s.trim();
    if t.is_empty() {
        return 0.0;
    }
    match t {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    if let Some(hex) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
        return u64::from_str_radix(hex, 16).map(|v| v as f64).unwrap_or(f64::NAN);
    }
    if let Some(oct) = t.strip_prefix("0o").or_else(|| t.strip_prefix("0O")) {
        return u64::from_str_radix(oct, 8).map(|v| v as f64).unwrap_or(f64::NAN);
    }
    if let Some(bin) = t.strip_prefix("0b").or_else(|| t.strip_prefix("0B")) {
        return u64::from_str_radix(bin, 2).map(|v| v as f64).unwrap_or(f64::NAN);
    }
    // Rust parse accepts "inf"/"NaN" spellings JS rejects — gate charset.
    if !t.bytes().all(|b| b.is_ascii_digit() || matches!(b, b'+' | b'-' | b'.' | b'e' | b'E')) {
        return f64::NAN;
    }
    t.parse::<f64>().unwrap_or(f64::NAN)
}

/// Number(value) for query clamps: strings via js_number, numbers as-is,
/// repeated params arrive as arrays in Express (Number(["5"])=5,
/// Number(["5","6"])=NaN, Number([])=0).
pub fn js_number_value(v: &Value) -> f64 {
    match v {
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) => js_number(s),
        Value::Array(a) => match a.len() {
            0 => 0.0,
            1 => js_number_value(&a[0]),
            _ => f64::NAN,
        },
        Value::Bool(b) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Value::Null => 0.0,
        Value::Object(_) => f64::NAN,
    }
}

/// String(number): shortest round-trip, integers bare, exponential
/// only outside [1e-6, 1e21). -0 -> "0".
pub fn js_num_str(f: f64) -> String {
    if f == 0.0 {
        return "0".into();
    }
    if !f.is_finite() {
        return if f.is_nan() {
            "NaN".into()
        } else if f > 0.0 {
            "Infinity".into()
        } else {
            "-Infinity".into()
        };
    }
    let a = f.abs();
    if !(1e-6..1e21).contains(&a) {
        // Rust {:e} gives "1e-7" / "1e21"; JS wants "1e-7" / "1e+21",
        // mantissa shortest (Rust lower-exp is shortest too).
        let s = format!("{f:e}");
        return match s.split_once('e') {
            Some((m, e)) if !e.starts_with('-') => format!("{m}e+{e}"),
            _ => s,
        };
    }
    if f == f.trunc() && a < 1e16 {
        return format!("{}", f as i64);
    }
    format!("{f}")
}

/// JSON number the way JSON.stringify emits it: integral floats bare
/// (serde_json would print 28.0; JS prints 28).
pub fn num(f: f64) -> Value {
    if f.is_finite() && f == f.trunc() && f.abs() < 9.007_199_254_740_992e15 {
        Value::from(f as i64)
    } else {
        serde_json::Number::from_f64(f).map(Value::Number).unwrap_or(Value::Null)
    }
}

/// Math.round: half rounds toward +inf (not away from zero).
pub fn js_round(f: f64) -> f64 {
    (f + 0.5).floor()
}

/// JS string length = UTF-16 code units.
pub fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// encodeURIComponent.
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~' | b'*'
            | b'\'' | b'(' | b')' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

// --- Date.parse (ISO 8601 subset) ---

/// Parses the ISO shapes the app/DB emit: date-only (UTC midnight),
/// YYYY-MM-DD[T| ]HH:MM[:SS[.frac]] with Z or ±HH[:MM|MM] offset.
/// Naive datetimes read as UTC (Vercel runs UTC; JS would use local).
/// Anything else -> None (JS NaN). Also accepts the Postgres
/// timestamptz rendering "2026-12-20T00:00:00+00:00" / fractional secs.
pub fn parse_date_ms(s: &str) -> Option<i64> {
    let s = s.trim();
    let b = s.as_bytes();
    if b.len() < 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let year: i64 = s.get(0..4)?.parse().ok()?;
    let month: u32 = s.get(5..7)?.parse().ok()?;
    let day: u32 = s.get(8..10)?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let days = days_from_civil(year, month, day);
    // Reject overflow dates JS rejects (2026-02-31): round-trip check.
    if crate::time::civil_from_days(days) != (year, month, day) {
        return None;
    }
    let mut ms = days * 86_400_000;
    if b.len() == 10 {
        return Some(ms);
    }
    if b[10] != b'T' && b[10] != b' ' {
        return None;
    }
    let rest = &s[11..];
    // Split trailing zone: Z, or last + / - after the time part.
    let (time_part, offset_min) = if let Some(t) = rest.strip_suffix('Z').or_else(|| rest.strip_suffix('z')) {
        (t, 0i64)
    } else if let Some(idx) = rest.rfind(['+', '-']) {
        if idx == 0 {
            return None;
        }
        let (t, zone) = rest.split_at(idx);
        let sign = if zone.starts_with('-') { -1 } else { 1 };
        let z = &zone[1..];
        let (zh, zm) = if let Some((h, m)) = z.split_once(':') {
            (h.parse::<i64>().ok()?, m.parse::<i64>().ok()?)
        } else if z.len() == 4 {
            (z[..2].parse().ok()?, z[2..].parse().ok()?)
        } else if z.len() == 2 {
            (z.parse().ok()?, 0)
        } else {
            return None;
        };
        if zh > 23 || zm > 59 {
            return None;
        }
        (t, sign * (zh * 60 + zm))
    } else {
        (rest, 0)
    };
    let mut parts = time_part.split(':');
    let hh: i64 = parts.next()?.parse().ok()?;
    let mm: i64 = parts.next().unwrap_or("0").parse().ok()?;
    let (ss, frac_ms) = match parts.next() {
        None => (0i64, 0i64),
        Some(sec) => {
            let (sec, frac) = match sec.split_once('.') {
                Some((sec, frac)) => {
                    if frac.is_empty() || !frac.bytes().all(|c| c.is_ascii_digit()) {
                        return None;
                    }
                    let mut f = frac.to_string();
                    while f.len() < 3 {
                        f.push('0');
                    }
                    (sec, f[..3].parse::<i64>().ok()?)
                }
                None => (sec, 0),
            };
            (sec.parse::<i64>().ok()?, frac)
        }
    };
    if parts.next().is_some() || hh > 24 || mm > 59 || ss > 60 {
        return None;
    }
    ms += ((hh * 60 + mm - offset_min) * 60 + ss) * 1000 + frac_ms;
    Some(ms)
}

// --- Express request shapes ---

/// req.body: JSON object/array as parsed; urlencoded (extended:false)
/// as flat string map, repeated keys -> array; anything else {}.
pub fn parse_body(content_type: &str, bytes: &[u8]) -> Value {
    let ct = content_type.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    if ct == "application/json" || (ct.starts_with("application/") && ct.ends_with("+json")) {
        if bytes.is_empty() {
            return Value::Object(Default::default());
        }
        return serde_json::from_slice(bytes).unwrap_or(Value::Object(Default::default()));
    }
    if ct == "application/x-www-form-urlencoded" {
        return parse_pairs(&String::from_utf8_lossy(bytes));
    }
    Value::Object(Default::default())
}

/// req.query: repeated keys -> array (qs), single -> string.
pub fn parse_query(raw: Option<&str>) -> Value {
    match raw {
        Some(q) if !q.is_empty() => parse_pairs(q),
        _ => Value::Object(Default::default()),
    }
}

fn parse_pairs(s: &str) -> Value {
    let mut map = serde_json::Map::new();
    for pair in s.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = match pair.split_once('=') {
            Some((k, v)) => (percent_decode(k), percent_decode(v)),
            None => (percent_decode(pair), String::new()),
        };
        match map.get_mut(&k) {
            Some(Value::Array(a)) => a.push(Value::String(v)),
            Some(existing) => {
                let first = existing.take();
                *existing = Value::Array(vec![first, Value::String(v)]);
            }
            None => {
                map.insert(k, Value::String(v));
            }
        }
    }
    Value::Object(map)
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hi = (bytes[i + 1] as char).to_digit(16);
                let lo = (bytes[i + 2] as char).to_digit(16);
                match (hi, lo) {
                    (Some(hi), Some(lo)) => {
                        out.push((hi * 16 + lo) as u8);
                        i += 3;
                    }
                    _ => {
                        out.push(bytes[i]);
                        i += 1;
                    }
                }
            }
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

// --- Value accessors (JS property reads) ---

pub fn get_str<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(|x| x.as_str())
}

pub fn get_f64(v: &Value, key: &str) -> Option<f64> {
    v.get(key).and_then(|x| x.as_f64())
}

/// `x ?? null` for a possibly-absent field, numbers JS-formatted.
pub fn field_or_null(v: &Value, key: &str) -> Value {
    match v.get(key) {
        None | Some(Value::Null) => Value::Null,
        Some(Value::Number(n)) => n.as_f64().map(num).unwrap_or(Value::Null),
        Some(other) => other.clone(),
    }
}

/// Deep-normalize numbers in a stored sub-object (origin/destination)
/// so integral floats print bare like JSON.stringify.
pub fn normalize_numbers(v: &Value) -> Value {
    match v {
        Value::Number(n) => n.as_f64().map(num).unwrap_or(Value::Null),
        Value::Array(a) => Value::Array(a.iter().map(normalize_numbers).collect()),
        Value::Object(o) => Value::Object(
            o.iter()
                .map(|(k, x)| (k.clone(), normalize_numbers(x)))
                .collect(),
        ),
        other => other.clone(),
    }
}

/// Optional socket peer (ConnectInfo extension) — axum has no
/// Option<ConnectInfo> extractor; audit/strike IPs need req.ip parity.
pub struct PeerIp(pub Option<std::net::SocketAddr>);

impl axum::extract::FromRequestParts<crate::state::AppState> for PeerIp {
    type Rejection = std::convert::Infallible;
    async fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        _state: &crate::state::AppState,
    ) -> Result<Self, Self::Rejection> {
        Ok(PeerIp(
            parts
                .extensions
                .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
                .map(|c| c.0),
        ))
    }
}
