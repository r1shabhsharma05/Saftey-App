//! services/police.js — pure nearest-station pick over the annotated
//! safe-places payload. No network, no storage.

use serde_json::{Map, Value};

use super::js::{finite_number, js_num, round2};
use super::safe_places::haversine_km;
use super::safety_score::category_from_tags;

/// India's single emergency number — a constant, not a lookup.
pub const EMERGENCY_NUMBER: &str = "112";

/// /^\+?[0-9][0-9\s\-()]{5,18}$/ — OSM phone allowlist, so a URL or
/// USSD code can never reach tel:. (\s here: ASCII whitespace + the
/// JS unicode spaces are not expected in OSM phone tags.)
fn phone_ok(phone: &str) -> bool {
    let b = phone.as_bytes();
    let mut i = 0;
    if i < b.len() && b[i] == b'+' {
        i += 1;
    }
    if i >= b.len() || !b[i].is_ascii_digit() {
        return false;
    }
    i += 1;
    let rest = &phone[i..];
    let count = rest.chars().count();
    (5..=18).contains(&count)
        && rest
            .chars()
            .all(|c| c.is_ascii_digit() || c.is_whitespace() || c == '-' || c == '(' || c == ')')
}

pub fn extract_station_phone(tags: Option<&Value>) -> Option<String> {
    let tags = tags?;
    // tags.phone || tags["contact:phone"] — falsy falls through.
    let raw = match tags.get("phone") {
        Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
        Some(v)
            if !matches!(v, Value::Null | Value::Bool(false))
                && v.as_f64() != Some(0.0)
                && v.as_str() != Some("") =>
        {
            // Truthy non-string: Node typeof check -> null.
            return None;
        }
        _ => tags.get("contact:phone").and_then(Value::as_str).map(str::to_string),
    }?;
    let phone = raw.trim();
    phone_ok(phone).then(|| phone.to_string())
}

/// Number.isFinite coords only (no JS coercion here, unlike annotate).
fn element_coords(el: &Value) -> Option<(f64, f64)> {
    let lat = match el.get("lat") {
        Some(v) => finite_number(Some(v)),
        None => el.get("center").and_then(|c| finite_number(c.get("lat"))),
    }?;
    let lng = match el.get("lon") {
        Some(v) => finite_number(Some(v)),
        None => el.get("center").and_then(|c| finite_number(c.get("lon"))),
    }?;
    Some((lat, lng))
}

/// Nearest police station or None — never a fake one. Ties: open
/// first, then higher safety score. Err(()) where Node throws
/// (categoryFromTags non-string tag) -> route 500.
pub fn nearest_police_station(elements: &[Value], lat: f64, lng: f64) -> Result<Option<Value>, ()> {
    let mut best: Option<Map<String, Value>> = None;
    for el in elements {
        if !el.is_object() {
            continue;
        }
        if category_from_tags(el.get("tags"))? != "police" {
            continue;
        }
        let Some((clat, clng)) = element_coords(el) else { continue };
        let distance_km = match finite_number(el.get("distanceKm")) {
            Some(d) => round2(d),
            None => round2(haversine_km(lat, lng, clat, clng)),
        };
        let name = el
            .get("tags")
            .and_then(|t| t.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let open_now = match el.get("openNow") {
            Some(Value::Bool(b)) => Some(*b),
            _ => None,
        };
        let safety = el
            .get("safety")
            .filter(|s| s.is_object())
            .cloned()
            .unwrap_or(Value::Null);
        let mut candidate = Map::new();
        candidate.insert("name".into(), name.map(Value::from).unwrap_or(Value::Null));
        candidate.insert(
            "phone".into(),
            extract_station_phone(el.get("tags")).map(Value::from).unwrap_or(Value::Null),
        );
        candidate.insert("lat".into(), js_num(clat));
        candidate.insert("lng".into(), js_num(clng));
        candidate.insert("distanceKm".into(), js_num(distance_km));
        candidate.insert("openNow".into(), open_now.map(Value::from).unwrap_or(Value::Null));
        candidate.insert("safety".into(), safety);

        let Some(current) = &best else {
            best = Some(candidate);
            continue;
        };
        let best_dist = current["distanceKm"].as_f64().unwrap_or(f64::INFINITY);
        if distance_km < best_dist - 1e-9 {
            best = Some(candidate);
            continue;
        }
        if (distance_km - best_dist).abs() <= 1e-9 {
            let cand_open = candidate["openNow"].as_bool();
            let best_open = current["openNow"].as_bool();
            if cand_open == Some(true) && best_open != Some(true) {
                best = Some(candidate);
                continue;
            }
            if cand_open == best_open {
                let cs = candidate["safety"].get("score").and_then(Value::as_f64);
                let bs = current["safety"].get("score").and_then(Value::as_f64);
                if let Some(cs) = cs {
                    if bs.map(|b| cs > b).unwrap_or(true) {
                        best = Some(candidate);
                    }
                }
            }
        }
    }
    Ok(best.map(Value::Object))
}
