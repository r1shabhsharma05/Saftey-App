//! services/safePlaces.js — Overpass proxy: 4 mirrors raced
//! Promise.any-style, ~100 m grid cache 5 min (memory tier; Upstash
//! delta in cache.rs), stale cell served up to 1 h when every mirror
//! fails, elements annotated per request with distanceKm / openNow /
//! safety. Response keeps Overpass's {elements:[...]} shape.

use std::sync::OnceLock;
use std::time::Duration;

use serde_json::{Map, Value};

use super::cache::LruCache;
use super::js::{grid_key, js_coerce_number, js_num, js_num_str, round2};
use super::safety_score::{category_from_tags, score_place};
use super::tz;
use crate::state::AppState;

const CACHE_TTL: Duration = Duration::from_secs(5 * 60);
const STALE_MAX: Duration = Duration::from_secs(60 * 60);
const OVERPASS_TIMEOUT: Duration = Duration::from_secs(6);

pub const MIRRORS: [&str; 4] = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
    "https://overpass.nchc.org.tw/api/interpreter",
];

fn cache() -> &'static LruCache<Value> {
    static CACHE: OnceLock<LruCache<Value>> = OnceLock::new();
    CACHE.get_or_init(|| LruCache::new(1000))
}

/// Test seam, Node _reset*Cache equivalent.
pub fn reset_cache() {
    cache().clear();
}

/// getCacheStats entries count (upstashConfigured is the system
/// unit's redis status; not reported from here).
pub fn cache_entries() -> usize {
    cache().len()
}

pub fn haversine_km(lat1: f64, lng1: f64, lat2: f64, lng2: f64) -> f64 {
    let rad = |d: f64| d * std::f64::consts::PI / 180.0;
    let d_lat = rad(lat2 - lat1);
    let d_lng = rad(lng2 - lng1);
    let a = (d_lat / 2.0).sin().powi(2)
        + rad(lat1).cos() * rad(lat2).cos() * (d_lng / 2.0).sin().powi(2);
    6371.0 * 2.0 * a.sqrt().asin()
}

// ---------------------------------------------------------------------
// isOpenNow — minimal OSM opening_hours reader, ported rule for rule.
// true / false / null (unknown: no tag, no tz, or unreadable hours).
// ---------------------------------------------------------------------

const DAY_INDEX: [(&str, usize); 7] = [
    ("Su", 0), ("Mo", 1), ("Tu", 2), ("We", 3), ("Th", 4), ("Fr", 5), ("Sa", 6),
];

fn day_index(token: &str) -> Option<usize> {
    DAY_INDEX.iter().find(|(n, _)| *n == token).map(|(_, i)| *i)
}

fn parse_days(spec: &str) -> [bool; 7] {
    let mut days = [false; 7];
    for part in spec.split(',') {
        let token = part.trim();
        if let Some(i) = day_index(token) {
            days[i] = true;
            continue;
        }
        // /^([A-Z][a-z])-([A-Z][a-z])$/
        let b = token.as_bytes();
        if b.len() == 5
            && b[0].is_ascii_uppercase()
            && b[1].is_ascii_lowercase()
            && b[2] == b'-'
            && b[3].is_ascii_uppercase()
            && b[4].is_ascii_lowercase()
        {
            if let (Some(start), Some(end)) = (day_index(&token[0..2]), day_index(&token[3..5])) {
                let mut i = start;
                loop {
                    days[i] = true;
                    if i == end {
                        break;
                    }
                    i = (i + 1) % 7;
                }
            }
        }
    }
    days
}

fn parse_minutes(t: &str) -> Option<i64> {
    // /^(\d{1,2}):(\d{2})$/
    let (h, m) = t.split_once(':')?;
    if h.is_empty() || h.len() > 2 || m.len() != 2 {
        return None;
    }
    if !h.bytes().all(|c| c.is_ascii_digit()) || !m.bytes().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let mins: i64 = h.parse::<i64>().ok()? * 60 + m.parse::<i64>().ok()?;
    (0..=1440).contains(&mins).then_some(mins)
}

fn in_interval(t: i64, start: i64, end: i64) -> bool {
    if end > start {
        t >= start && t < end
    } else {
        t >= start || t < end
    }
}

/// Strip `"..."` quoted comments (Node replace(/"[^"]*"/g, "")).
fn strip_quoted(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '"' {
            // Consume to the closing quote; an unterminated quote is
            // not matched by the regex and stays literal.
            let mut inner = String::new();
            let mut closed = false;
            for c2 in chars.by_ref() {
                if c2 == '"' {
                    closed = true;
                    break;
                }
                inner.push(c2);
            }
            if !closed {
                out.push('"');
                out.push_str(&inner);
            }
        } else {
            out.push(c);
        }
    }
    out
}

pub fn is_open_now(opening_hours: Option<&Value>, now_ms: i64, time_zone: Option<&str>) -> Option<bool> {
    let opening_hours = opening_hours.and_then(Value::as_str)?;
    if opening_hours.is_empty() {
        return None;
    }
    let cleaned = strip_quoted(opening_hours).trim().to_string();
    if cleaned == "24/7" {
        return Some(true);
    }
    let time_zone = time_zone?;
    let (day, mins) = tz::zoned_day_minutes(now_ms, time_zone)?;
    let prev_day = (day + 6) % 7;
    let mut today_covered = false;
    let mut today_open = false;
    let mut overnight_open = false;
    for raw_rule in cleaned.split(';') {
        let rule = raw_rule.trim();
        if rule.is_empty() {
            continue;
        }
        if rule == "24/7" {
            return Some(true);
        }
        // /^([A-Za-z,-]+)\s+(.+)$/ with a day-ish first token, else a
        // rule starting with a digit applies to every day, else skip.
        let (days, rest): ([bool; 7], &str) = {
            let mut split = rule.splitn(2, |c: char| c.is_whitespace());
            let first = split.next().unwrap_or("");
            let remainder = split.next().map(str::trim_start);
            let dayish = !first.is_empty()
                && first.bytes().all(|b| b.is_ascii_alphabetic() || b == b',' || b == b'-')
                && (day_index(first).is_some() || first.contains('-') || first.contains(','));
            if dayish {
                match remainder {
                    Some(r) if !r.is_empty() => (parse_days(first), r),
                    _ => continue,
                }
            } else if rule.as_bytes()[0].is_ascii_digit() {
                ([true; 7], rule)
            } else {
                continue;
            }
        };
        if !days.iter().any(|d| *d) {
            continue;
        }
        if rest == "off" {
            if days[day] {
                today_covered = true;
            }
            continue;
        }
        let mut ranges = Vec::new();
        let mut malformed = false;
        for token in rest.split(',') {
            let mut it = token.trim().split('-');
            let (a, b) = (it.next(), it.next());
            match (a.and_then(parse_minutes), b.and_then(parse_minutes)) {
                (Some(s), Some(e)) => ranges.push((s, e)),
                _ => {
                    malformed = true;
                    break;
                }
            }
        }
        if malformed || ranges.is_empty() {
            continue;
        }
        if days[day] {
            today_covered = true;
            if ranges.iter().any(|(s, e)| in_interval(mins, *s, *e)) {
                today_open = true;
            }
        } else if days[prev_day] {
            if ranges.iter().any(|(s, e)| e <= s && mins < *e) {
                overnight_open = true;
            }
        }
    }
    if today_open || overnight_open {
        Some(true)
    } else if today_covered {
        Some(false)
    } else {
        None
    }
}

// ---------------------------------------------------------------------
// Annotate + lookup
// ---------------------------------------------------------------------

/// el.lat !== undefined ? el.lat : el.center && el.center.lat
/// (None = undefined; Some(null) keeps JS null-coercion downstream).
fn element_coord<'a>(el: &'a Value, direct: &str, center_key: &str) -> Option<&'a Value> {
    if let Some(v) = el.get(direct) {
        return Some(v);
    }
    match el.get("center") {
        None => None,
        Some(Value::Null) => Some(&Value::Null),
        Some(center) => center.get(center_key),
    }
}

/// Annotate a fresh copy; cache stays raw. Err(()) where Node throws
/// (categoryFromTags on a truthy non-string tag) -> route 500.
pub fn annotate(raw: &Value, lat: f64, lng: f64, now_ms: i64, time_zone: Option<&str>) -> Result<Value, ()> {
    let mut out: Map<String, Value> = raw.as_object().cloned().unwrap_or_default();
    let elements = raw
        .get("elements")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut annotated = Vec::with_capacity(elements.len());
    for el in &elements {
        let el_lat = element_coord(el, "lat", "lat");
        let el_lng = element_coord(el, "lon", "lon");
        let distance_km = match (el_lat, el_lng) {
            (Some(a), Some(b)) => Some(round2(haversine_km(
                lat,
                lng,
                js_coerce_number(a),
                js_coerce_number(b),
            ))),
            _ => None,
        };
        let open_now = is_open_now(
            el.get("tags").and_then(|t| t.get("opening_hours")),
            now_ms,
            time_zone,
        );
        let category = category_from_tags(el.get("tags"))?;
        let mut obj: Map<String, Value> = el.as_object().cloned().unwrap_or_default();
        obj.insert(
            "distanceKm".into(),
            distance_km.map(js_num).unwrap_or(Value::Null),
        );
        obj.insert(
            "openNow".into(),
            open_now.map(Value::from).unwrap_or(Value::Null),
        );
        obj.insert("safety".into(), score_place(category, open_now, distance_km));
        annotated.push(Value::Object(obj));
    }
    out.insert("elements".into(), Value::Array(annotated));
    Ok(Value::Object(out))
}

fn filter_open(data: Value) -> Value {
    let mut obj: Map<String, Value> = data.as_object().cloned().unwrap_or_default();
    if let Some(elements) = obj.get("elements").and_then(Value::as_array) {
        let kept: Vec<Value> = elements
            .iter()
            .filter(|el| el.get("openNow") != Some(&Value::Bool(false)))
            .cloned()
            .collect();
        obj.insert("elements".into(), Value::Array(kept));
    }
    Value::Object(obj)
}

#[derive(Debug)]
pub struct Lookup {
    pub data: Value,
    pub cached: bool,
    /// "memory" | "live" | "memory-stale" (Node also has "upstash" —
    /// see cache.rs delta).
    pub source: &'static str,
}

/// Err(status): 502 = every mirror failed and no stale cell (Node
/// staleErr.status); 500 = annotate threw (Node TypeError path).
pub async fn lookup_safe_places(
    state: &AppState,
    lat: f64,
    lng: f64,
    open_now: bool,
    time_zone: Option<&str>,
) -> Result<Lookup, u16> {
    lookup_with_mirrors(state, lat, lng, open_now, time_zone, &MIRRORS).await
}

/// Test seam: same flow against stub mirrors (Node tests stub axios).
pub async fn lookup_with_mirrors(
    state: &AppState,
    lat: f64,
    lng: f64,
    open_now: bool,
    time_zone: Option<&str>,
    mirrors: &[&str],
) -> Result<Lookup, u16> {
    let now_ms = crate::time::now_unix_ms();
    let key = grid_key(lat, lng);
    let hit = cache().peek(&key);
    if let Some((data, age)) = &hit {
        if *age < CACHE_TTL {
            cache().touch(&key);
            let data = annotate(data, lat, lng, now_ms, time_zone).map_err(|_| 500u16)?;
            return Ok(Lookup {
                data: if open_now { filter_open(data) } else { data },
                cached: true,
                source: "memory",
            });
        }
    }
    let query = format!(
        "[out:json][timeout:6];(nwr[\"amenity\"=\"police\"](around:20000,{lat},{lng});\
         nwr[\"amenity\"~\"hospital|clinic|mall|cafe|bank|pharmacy|university|college\"](around:10000,{lat},{lng});\
         nwr[\"tourism\"~\"hostel|hotel\"](around:10000,{lat},{lng});\
         nwr[\"shop\"~\"mall|supermarket|department_store\"](around:10000,{lat},{lng}););out center 200;",
        lat = js_num_str(lat),
        lng = js_num_str(lng),
    );
    match race_mirrors(state, mirrors, &query).await {
        Ok(data) => {
            cache().set(key, data.clone());
            let annotated = annotate(&data, lat, lng, now_ms, time_zone).map_err(|_| 500u16)?;
            Ok(Lookup {
                data: if open_now { filter_open(annotated) } else { annotated },
                cached: false,
                source: "live",
            })
        }
        Err(msgs) => {
            eprintln!("❌ SAFE-PLACES ERROR: {msgs}");
            if let Some((data, age)) = &hit {
                if *age < STALE_MAX {
                    let data = annotate(data, lat, lng, now_ms, time_zone).map_err(|_| 500u16)?;
                    return Ok(Lookup {
                        data: if open_now { filter_open(data) } else { data },
                        cached: true,
                        source: "memory-stale",
                    });
                }
            }
            Err(502)
        }
    }
}

/// Promise.any over mirrors: first good answer wins, losers keep
/// running detached (same as Node). All fail -> joined messages.
async fn race_mirrors(state: &AppState, mirrors: &[&str], query: &str) -> Result<Value, String> {
    let (tx, mut rx) = tokio::sync::mpsc::channel::<Result<Value, String>>(mirrors.len().max(1));
    for base in mirrors {
        let tx = tx.clone();
        let http = state.http.clone();
        let url = format!("{base}?data={}", crate::supabase::encode_uri_component(query));
        tokio::spawn(async move {
            let result = async {
                // axios: non-2xx throws; shape checked after.
                let resp = http
                    .get(&url)
                    .timeout(OVERPASS_TIMEOUT)
                    .header("User-Agent", "SafeLifeAI/1.0 (personal safety app)")
                    .header("Accept", "application/json")
                    .send()
                    .await
                    .map_err(|e| e.to_string())?;
                let status = resp.status();
                if !status.is_success() {
                    return Err(format!("Request failed with status code {}", status.as_u16()));
                }
                let data: Value = resp.json().await.map_err(|e| e.to_string())?;
                if data.get("elements").map(Value::is_array).unwrap_or(false) {
                    Ok(data)
                } else {
                    Err("Unexpected Overpass response shape".to_string())
                }
            }
            .await;
            let _ = tx.send(result).await;
        });
    }
    drop(tx);
    let mut errors = Vec::new();
    while let Some(result) = rx.recv().await {
        match result {
            Ok(data) => return Ok(data),
            Err(e) => errors.push(e),
        }
    }
    Err(errors.join(" | "))
}
