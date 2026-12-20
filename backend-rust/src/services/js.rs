//! JS number semantics the places/route/police/risk services rely on:
//! Math.round, Number#toFixed, parseFloat/parseInt, Number(string)
//! coercion, and JSON number rendering (JS prints 2, serde prints 2.0).

use serde_json::Value;

/// Math.round: floor(x + 0.5), NaN/Infinity pass through.
pub fn js_round(x: f64) -> f64 {
    (x + 0.5).floor()
}

/// Math.round(x * 100) / 100 — Node's distanceKm rounding, same f64 ops.
pub fn round2(x: f64) -> f64 {
    js_round(x * 100.0) / 100.0
}

/// Number#toFixed(digits) for the small magnitudes used here (grid
/// keys, distance labels): ties pick the larger n, sign kept even when
/// the result is zero ("-0.000").
pub fn js_to_fixed(x: f64, digits: u32) -> String {
    if !x.is_finite() {
        return if x.is_nan() {
            "NaN".into()
        } else if x > 0.0 {
            "Infinity".into()
        } else {
            "-Infinity".into()
        };
    }
    let sign = if x < 0.0 { "-" } else { "" };
    let scale = 10f64.powi(digits as i32);
    let n = js_round(x.abs() * scale) as u64;
    let int = n / scale as u64;
    if digits == 0 {
        return format!("{sign}{int}");
    }
    let frac = n % scale as u64;
    format!("{sign}{int}.{frac:0width$}", width = digits as usize)
}

/// `${lat.toFixed(3)},${lng.toFixed(3)}` — the ~100 m grid cell key
/// shared by safePlaces / placesPrediction.
pub fn grid_key(lat: f64, lng: f64) -> String {
    format!("{},{}", js_to_fixed(lat, 3), js_to_fixed(lng, 3))
}

/// JS Number(string): trimmed, "" -> 0, hex/binary/octal prefixes,
/// "Infinity", else full-string decimal or NaN.
pub fn js_number_str(s: &str) -> f64 {
    let t = s.trim();
    if t.is_empty() {
        return 0.0;
    }
    if let Some(hex) = t.strip_prefix("0x").or_else(|| t.strip_prefix("0X")) {
        return i64::from_str_radix(hex, 16).map(|v| v as f64).unwrap_or(f64::NAN);
    }
    if let Some(bin) = t.strip_prefix("0b").or_else(|| t.strip_prefix("0B")) {
        return i64::from_str_radix(bin, 2).map(|v| v as f64).unwrap_or(f64::NAN);
    }
    if let Some(oct) = t.strip_prefix("0o").or_else(|| t.strip_prefix("0O")) {
        return i64::from_str_radix(oct, 8).map(|v| v as f64).unwrap_or(f64::NAN);
    }
    match t {
        "Infinity" | "+Infinity" => f64::INFINITY,
        "-Infinity" => f64::NEG_INFINITY,
        _ => parse_decimal_full(t).unwrap_or(f64::NAN),
    }
}

/// Strict decimal grammar (JS StrDecimalLiteral), whole string.
fn parse_decimal_full(t: &str) -> Option<f64> {
    let b = t.as_bytes();
    let mut i = 0;
    if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
        i += 1;
    }
    let mut digits = false;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
        digits = true;
    }
    if i < b.len() && b[i] == b'.' {
        i += 1;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
            digits = true;
        }
    }
    if !digits {
        return None;
    }
    if i < b.len() && (b[i] == b'e' || b[i] == b'E') {
        i += 1;
        if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
            i += 1;
        }
        let start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == start {
            return None;
        }
    }
    if i != b.len() {
        return None;
    }
    t.parse().ok()
}

/// parseFloat: leading whitespace, sign, "Infinity", or the longest
/// decimal prefix; NaN when no digits. Hex is NOT parsed ("0x10" -> 0).
pub fn js_parse_float(s: &str) -> f64 {
    let t = s.trim_start();
    let (sign, rest) = match t.strip_prefix('-') {
        Some(r) => (-1.0, r),
        None => (1.0, t.strip_prefix('+').unwrap_or(t)),
    };
    if rest.starts_with("Infinity") {
        return sign * f64::INFINITY;
    }
    let b = rest.as_bytes();
    let mut i = 0;
    let mut digits = false;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
        digits = true;
    }
    if i < b.len() && b[i] == b'.' {
        let mut j = i + 1;
        let mut frac = false;
        while j < b.len() && b[j].is_ascii_digit() {
            j += 1;
            frac = true;
        }
        if digits || frac {
            i = j;
            digits = digits || frac;
        }
    }
    if !digits {
        return f64::NAN;
    }
    if i < b.len() && (b[i] == b'e' || b[i] == b'E') {
        let mut j = i + 1;
        if j < b.len() && (b[j] == b'+' || b[j] == b'-') {
            j += 1;
        }
        let start = j;
        while j < b.len() && b[j].is_ascii_digit() {
            j += 1;
        }
        if j > start {
            i = j;
        }
    }
    sign * rest[..i].parse::<f64>().unwrap_or(f64::NAN)
}

/// parseInt(s, 10): leading integer prefix, NaN when none.
pub fn js_parse_int(s: &str) -> f64 {
    let t = s.trim_start();
    let (sign, rest) = match t.strip_prefix('-') {
        Some(r) => (-1.0, r),
        None => (1.0, t.strip_prefix('+').unwrap_or(t)),
    };
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        return f64::NAN;
    }
    sign * digits.parse::<f64>().unwrap_or(f64::NAN)
}

/// JS arithmetic coercion of a JSON value (null -> 0, true -> 1,
/// string -> Number(string), object/array -> NaN except [] -> 0 and
/// [x] -> Number(x); only the scalar cases occur in annotate paths).
pub fn js_coerce_number(v: &Value) -> f64 {
    match v {
        Value::Null => 0.0,
        Value::Bool(b) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::String(s) => js_number_str(s),
        Value::Array(a) if a.len() == 1 => js_coerce_number(&a[0]),
        Value::Array(a) if a.is_empty() => 0.0,
        _ => f64::NAN,
    }
}

/// typeof v === "number" && Number.isFinite(v), as an Option.
pub fn finite_number(v: Option<&Value>) -> Option<f64> {
    v.and_then(Value::as_f64).filter(|n| n.is_finite())
}

/// A computed f64 as a JSON value with JS rendering: integral values
/// print without ".0"; NaN/Infinity become null (JSON.stringify).
pub fn js_num(x: f64) -> Value {
    if !x.is_finite() {
        return Value::Null;
    }
    if x == x.trunc() && x.abs() < 9.007_199_254_740_992e15 {
        Value::from(x as i64)
    } else {
        serde_json::Number::from_f64(x).map(Value::Number).unwrap_or(Value::Null)
    }
}

/// JS String(number) for URL interpolation (Overpass/OSRM coords).
/// Shortest round-trip; exponent form only outside [1e-6, 1e21).
pub fn js_num_str(x: f64) -> String {
    if x == 0.0 {
        return "0".into();
    }
    if x.is_nan() {
        return "NaN".into();
    }
    if x.is_infinite() {
        return if x > 0.0 { "Infinity".into() } else { "-Infinity".into() };
    }
    let ax = x.abs();
    if (1e-6..1e21).contains(&ax) {
        // Rust Display is shortest round-trip without exponent.
        return format!("{x}");
    }
    // Exponent form: JS "1e-7" / "1e+21", mantissa shortest.
    let s = format!("{x:e}"); // e.g. "1e-7", "1.5e21"
    match s.split_once('e') {
        Some((m, e)) => {
            let e: i32 = e.parse().unwrap_or(0);
            if e >= 0 {
                format!("{m}e+{e}")
            } else {
                format!("{m}e{e}")
            }
        }
        None => s,
    }
}

/// JS truthiness of a JSON value.
pub fn js_truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().map(|x| x != 0.0 && !x.is_nan()).unwrap_or(false),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}
