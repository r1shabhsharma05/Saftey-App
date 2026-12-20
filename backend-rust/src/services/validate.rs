//! LOCAL DUPLICATE of Backend/lib/validate.js (another unit may own
//! lib/; coordinator dedupe). JS semantics preserved: numeric strings
//! accepted, booleans/null/arrays/objects rejected, sanitize strips
//! control chars + U+2028/29, trims, caps length (JS slices UTF-16
//! code units; here chars — differs only for astral-plane text at the
//! cap boundary).

use serde_json::Value;

/// JS Number(string): trims, "" -> 0, hex 0x, binary 0b, octal 0o,
/// Infinity, decimal/exponent. None = NaN.
pub fn js_number_str(s: &str) -> Option<f64> {
    let t = s.trim();
    if t.is_empty() {
        return Some(0.0);
    }
    if let Some(hex) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
        return i64::from_str_radix(hex, 16).ok().map(|v| v as f64);
    }
    if let Some(bin) = t.strip_prefix("0b").or_else(|| t.strip_prefix("0B")) {
        return i64::from_str_radix(bin, 2).ok().map(|v| v as f64);
    }
    if let Some(oct) = t.strip_prefix("0o").or_else(|| t.strip_prefix("0O")) {
        return i64::from_str_radix(oct, 8).ok().map(|v| v as f64);
    }
    match t {
        "Infinity" | "+Infinity" => return Some(f64::INFINITY),
        "-Infinity" => return Some(f64::NEG_INFINITY),
        _ => {}
    }
    // Rust parses "inf"/"NaN" which JS Number() rejects.
    if t.eq_ignore_ascii_case("inf") || t.eq_ignore_ascii_case("nan") {
        return None;
    }
    t.parse::<f64>().ok()
}

/// JS Number(value) for JSON values: null->0, bool->1/0, string parsed,
/// missing/array/object -> NaN (None here). Arrays in JS coerce via
/// join; alert fields are never arrays in practice — treated NaN.
pub fn js_number(v: Option<&Value>) -> Option<f64> {
    match v {
        None => None,
        Some(Value::Null) => Some(0.0),
        Some(Value::Bool(b)) => Some(if *b { 1.0 } else { 0.0 }),
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => js_number_str(s),
        Some(_) => None,
    }
}

/// lib/validate isFiniteNumber.
pub fn is_finite_number(v: Option<&Value>) -> bool {
    match v {
        Some(Value::Number(n)) => n.as_f64().map(|f| f.is_finite()).unwrap_or(false),
        Some(Value::String(s)) if !s.trim().is_empty() => {
            js_number_str(s).map(|f| f.is_finite()).unwrap_or(false)
        }
        _ => false,
    }
}

/// lib/validate toNumber — call only after is_finite_number passed.
pub fn to_number(v: Option<&Value>) -> f64 {
    match v {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => js_number_str(s.trim()).unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}

pub fn is_valid_latitude(v: Option<&Value>) -> bool {
    is_finite_number(v) && (-90.0..=90.0).contains(&to_number(v))
}

pub fn is_valid_longitude(v: Option<&Value>) -> bool {
    is_finite_number(v) && (-180.0..=180.0).contains(&to_number(v))
}

/// JS String(number): integers without ".0", exponent form outside
/// [1e-6, 1e21). Coordinates/battery are the only callers.
pub fn js_num(n: f64) -> String {
    if n == 0.0 {
        return "0".to_string();
    }
    if !n.is_finite() {
        return if n.is_nan() {
            "NaN".into()
        } else if n > 0.0 {
            "Infinity".into()
        } else {
            "-Infinity".into()
        };
    }
    let abs = n.abs();
    if abs >= 1e21 || abs < 1e-6 {
        // Rust {:e} gives "1e21"/"1.5e-7"; JS wants "1e+21"/"1.5e-7".
        let s = format!("{n:e}");
        return match s.split_once('e') {
            Some((m, e)) if !e.starts_with('-') => format!("{m}e+{e}"),
            _ => s,
        };
    }
    if n.fract() == 0.0 {
        return format!("{}", n as i64);
    }
    format!("{n}")
}

/// lib/validate sanitizeText(v, maxLen).
pub fn sanitize_text(v: Option<&Value>, max_len: usize) -> String {
    let s = match v {
        Some(Value::Number(n)) => match n.as_f64() {
            Some(f) if f.is_finite() => js_num(f),
            _ => return String::new(),
        },
        Some(Value::String(s)) => s.clone(),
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

/// Date.parse for ISO strings our store/DB emit
/// (YYYY-MM-DDTHH:MM:SS(.fff)?(Z|±HH:MM)). None = NaN.
pub fn parse_iso_ms(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || (b[10] != b'T' && b[10] != b' ') {
        return None;
    }
    let num = |a: usize, z: usize| -> Option<i64> { s.get(a..z)?.parse().ok() };
    let (y, mo, d) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
    let (hh, mm, ss) = (num(11, 13)?, num(14, 16)?, num(17, 19)?);
    let mut idx = 19;
    let mut ms = 0i64;
    if b.get(idx) == Some(&b'.') {
        let start = idx + 1;
        let mut end = start;
        while b.get(end).map(|c| c.is_ascii_digit()).unwrap_or(false) {
            end += 1;
        }
        let frac = &s[start..end];
        if frac.is_empty() {
            return None;
        }
        let mut digits = frac.to_string();
        while digits.len() < 3 {
            digits.push('0');
        }
        ms = digits[..3].parse().ok()?;
        idx = end;
    }
    let mut offset_ms = 0i64;
    match b.get(idx) {
        Some(b'Z') | None => {}
        Some(sign @ (b'+' | b'-')) => {
            let oh = num(idx + 1, idx + 3)?;
            let om = if b.get(idx + 3) == Some(&b':') {
                num(idx + 4, idx + 6)?
            } else {
                num(idx + 3, idx + 5)?
            };
            offset_ms = (oh * 60 + om) * 60_000;
            if *sign == b'-' {
                offset_ms = -offset_ms;
            }
        }
        _ => return None,
    }
    let days = crate::time::days_from_civil(y, mo as u32, d as u32);
    Some(days * 86_400_000 + (hh * 3600 + mm * 60 + ss) * 1000 + ms - offset_ms)
}

/// JS `when.toLocaleTimeString('en-US', {hour:'2-digit',minute:'2-digit',hour12:true})`
/// + `toLocaleDateString('en-GB')`, in UTC (Vercel default TZ; a TZ env
/// on the host is NOT honored here — flagged in the unit report).
pub fn js_time_date(ms: i64) -> (String, String) {
    let days = ms.div_euclid(86_400_000);
    let day_ms = ms.rem_euclid(86_400_000);
    let (y, mo, d) = crate::time::civil_from_days(days);
    let hh = day_ms / 3_600_000;
    let mm = (day_ms / 60_000) % 60;
    let (h12, ampm) = match hh {
        0 => (12, "AM"),
        1..=11 => (hh, "AM"),
        12 => (12, "PM"),
        _ => (hh - 12, "PM"),
    };
    (
        format!("{h12:02}:{mm:02} {ampm}"),
        format!("{d:02}/{mo:02}/{y:04}"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn finite_number_js_semantics() {
        assert!(is_finite_number(Some(&json!(12.5))));
        assert!(is_finite_number(Some(&json!(" 12 "))));
        assert!(is_finite_number(Some(&json!("0x10"))));
        assert!(!is_finite_number(Some(&json!(""))));
        assert!(!is_finite_number(Some(&json!("12abc"))));
        assert!(!is_finite_number(Some(&json!(true))));
        assert!(!is_finite_number(Some(&json!(null))));
        assert!(!is_finite_number(None));
        assert_eq!(to_number(Some(&json!("0x10"))), 16.0);
    }

    #[test]
    fn sanitize_strips_controls_and_caps() {
        assert_eq!(sanitize_text(Some(&json!("  a\u{0007}b\nc  ")), 10), "abc");
        assert_eq!(sanitize_text(Some(&json!(85)), 10), "85");
        assert_eq!(sanitize_text(Some(&json!(true)), 10), "");
        assert_eq!(sanitize_text(Some(&json!("abcdef")), 3), "abc");
    }

    #[test]
    fn iso_parse() {
        assert_eq!(parse_iso_ms("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(parse_iso_ms("1970-01-01T05:30:00+05:30"), Some(0));
        assert_eq!(parse_iso_ms("garbage"), None);
    }
}
