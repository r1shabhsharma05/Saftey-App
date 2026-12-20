//! JS value semantics the ported routes depend on (Backend/lib/validate.js
//! plus Number()/String()/JSON.stringify coercions Node applies inline).
//! Local to this unit — dedupe against whichever unit ports lib/validate.js.

use serde_json::Value;

/// JS `Number(v)` for JSON-shaped values. None = NaN.
pub fn js_number(v: &Value) -> Option<f64> {
    match v {
        Value::Null => Some(0.0),
        Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        Value::Number(n) => n.as_f64(),
        Value::String(s) => js_number_str(s),
        // Number([]) = 0, Number([x]) = Number(String(x)), longer = NaN
        // (comma-joined string never parses), Number([null]) = 0.
        Value::Array(a) => match a.len() {
            0 => Some(0.0),
            1 => match &a[0] {
                Value::Null => Some(0.0),
                other => js_number_str(&js_string(other)),
            },
            _ => None,
        },
        Value::Object(_) => None,
    }
}

/// JS `Number(string)`: trimmed, "" = 0, hex/octal/binary prefixes,
/// Infinity spellings, else decimal grammar (Rust parse is close; the
/// guards reject Rust-only forms like "inf"/"NaN"/underscores).
pub fn js_number_str(s: &str) -> Option<f64> {
    let t = s.trim();
    if t.is_empty() {
        return Some(0.0);
    }
    match t {
        "Infinity" | "+Infinity" => return Some(f64::INFINITY),
        "-Infinity" => return Some(f64::NEG_INFINITY),
        _ => {}
    }
    for (prefix, radix) in [("0x", 16), ("0X", 16), ("0o", 8), ("0O", 8), ("0b", 2), ("0B", 2)] {
        if let Some(rest) = t.strip_prefix(prefix) {
            return i64::from_str_radix(rest, radix).ok().map(|n| n as f64);
        }
    }
    if t.contains('_') || t.eq_ignore_ascii_case("inf") || t.eq_ignore_ascii_case("nan") {
        return None;
    }
    t.parse::<f64>().ok()
}

/// JS `String(v)` for JSON-shaped values (numbers via js_number_string).
pub fn js_string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.as_f64().map(js_number_string).unwrap_or_default(),
        Value::String(s) => s.clone(),
        Value::Array(a) => a
            .iter()
            .map(|e| if e.is_null() { String::new() } else { js_string(e) })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// JS Number -> string: integers without ".0", -0 = "0", shortest
/// round-trip decimal otherwise (Rust Display matches for the ranges
/// this API carries; exponent formatting differs past 1e21, unused here).
pub fn js_number_string(n: f64) -> String {
    if n == 0.0 {
        return "0".into();
    }
    if n.fract() == 0.0 && n.abs() < 1e21 {
        return format!("{}", n as i64);
    }
    format!("{n}")
}

/// lib/validate.js isFiniteNumber + toNumber, fused: Some(n) iff Node
/// would accept and coerce. Numbers and numeric strings only.
pub fn finite_number(v: Option<&Value>) -> Option<f64> {
    match v {
        Some(Value::Number(n)) => n.as_f64().filter(|n| n.is_finite()),
        Some(Value::String(s)) if !s.trim().is_empty() => {
            js_number_str(s).filter(|n| n.is_finite())
        }
        _ => None,
    }
}

/// lib/validate.js sanitizeText: numbers stringify, non-strings = "",
/// control chars + U+2028/U+2029 stripped, trimmed, capped (JS slices
/// UTF-16 units; chars here — identical for the ASCII paths it guards).
pub fn sanitize_text(v: Option<&Value>, max_len: usize) -> String {
    let s = match v {
        Some(Value::Number(n)) => match n.as_f64() {
            Some(f) if f.is_finite() => js_number_string(f),
            _ => return String::new(),
        },
        Some(Value::String(s)) => s.clone(),
        _ => return String::new(),
    };
    let cleaned: String = s
        .chars()
        .filter(|c| !matches!(c, '\u{0}'..='\u{1f}' | '\u{7f}' | '\u{2028}' | '\u{2029}'))
        .collect();
    cleaned.trim().chars().take(max_len).collect()
}

/// JSON.stringify of a parsed body, as Node re-serializes it for the
/// QStash body-hash claim: compact, insertion order (preserve_order),
/// integral floats lose ".0" (1e2 -> "100"), -0 -> "0".
pub fn js_stringify(v: &Value) -> String {
    serde_json::to_string(&normalize(v)).unwrap_or_default()
}

fn normalize(v: &Value) -> Value {
    match v {
        Value::Number(n) => match n.as_f64() {
            Some(f) if f.fract() == 0.0 && f.abs() <= 9_007_199_254_740_991.0 => {
                Value::from(f as i64)
            }
            _ => v.clone(),
        },
        Value::Array(a) => Value::Array(a.iter().map(normalize).collect()),
        Value::Object(o) => {
            Value::Object(o.iter().map(|(k, val)| (k.clone(), normalize(val))).collect())
        }
        _ => v.clone(),
    }
}

/// Base64url encode without padding (Node b64urlEncode).
pub fn b64url_encode(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(ALPHABET[(n >> 18) as usize & 63] as char);
        out.push(ALPHABET[(n >> 12) as usize & 63] as char);
        if chunk.len() > 1 {
            out.push(ALPHABET[(n >> 6) as usize & 63] as char);
        }
        if chunk.len() > 2 {
            out.push(ALPHABET[n as usize & 63] as char);
        }
    }
    out
}

/// Node Buffer.from(s, "base64") leniency: non-alphabet bytes ignored,
/// both alphabets accepted, padding optional.
pub fn b64url_decode(s: &str) -> Vec<u8> {
    fn val(c: u8) -> Option<u32> {
        match c {
            b'A'..=b'Z' => Some((c - b'A') as u32),
            b'a'..=b'z' => Some((c - b'a' + 26) as u32),
            b'0'..=b'9' => Some((c - b'0' + 52) as u32),
            b'-' | b'+' => Some(62),
            b'_' | b'/' => Some(63),
            _ => None,
        }
    }
    let mut out = Vec::new();
    let mut acc: u32 = 0;
    let mut bits = 0;
    for c in s.bytes() {
        let Some(v) = val(c) else { continue };
        acc = (acc << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    out
}

/// crypto.timingSafeEqual equivalent (length checked by caller parity:
/// Node compares lengths first, then constant-time).
pub fn timing_safe_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b) {
        diff |= x ^ y;
    }
    diff == 0
}
