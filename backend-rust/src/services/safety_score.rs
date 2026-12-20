//! services/safetyScore.js (D15) — place/route safety, high = safe.
//! Pure; fixture values are the parity contract with the app mirror.

use serde_json::{json, Value};

use super::js::{js_round, js_to_fixed, js_truthy};

fn place_base(category: &str) -> Option<(i64, &'static str)> {
    Some(match category {
        "police" => (90, "Police station"),
        "hospital" => (80, "Hospital"),
        "university" => (75, "University"),
        "hostel" => (70, "Hostel"),
        "crowd" => (60, "Public place"),
        "other" => (50, "Safe place"),
        _ => return None,
    })
}

pub fn band_for(score: i64) -> &'static str {
    if score >= 80 {
        "SAFE"
    } else if score >= 55 {
        "MODERATE"
    } else {
        "LOW"
    }
}

/// categoryFromTags. Err(()) where Node throws: a truthy non-string
/// amenity/tourism/shop has no .includes — the route turns that into
/// its 500 shape, same as Node's TypeError path.
pub fn category_from_tags(tags: Option<&Value>) -> Result<&'static str, ()> {
    let field = |name: &str| -> Result<String, ()> {
        // (tags && tags.amenity) || ""
        let v = tags.and_then(|t| t.get(name));
        if !js_truthy(v) {
            return Ok(String::new());
        }
        match v {
            Some(Value::String(s)) => Ok(s.clone()),
            _ => Err(()),
        }
    };
    let amenity = field("amenity")?;
    let tourism = field("tourism")?;
    let shop = field("shop")?;
    Ok(if amenity.contains("police") {
        "police"
    } else if amenity.contains("university") || amenity.contains("college") {
        "university"
    } else if amenity.contains("hospital") || amenity.contains("clinic") {
        "hospital"
    } else if tourism.contains("hostel") || tourism.contains("hotel") {
        "hostel"
    } else if amenity.contains("mall")
        || amenity.contains("cafe")
        || amenity.contains("bank")
        || amenity.contains("pharmacy")
        || !shop.is_empty()
    {
        "crowd"
    } else {
        "other"
    })
}

fn distance_label(distance_km: Option<f64>) -> Option<String> {
    let d = distance_km?;
    Some(if d < 1.0 {
        format!("{} m away", js_round(d * 1000.0) as i64)
    } else {
        format!("{} km away", js_to_fixed(d, 1))
    })
}

/// scorePlace({category, openNow, distanceKm}) -> {score, band, reasons}
pub fn score_place(category: &str, open_now: Option<bool>, distance_km: Option<f64>) -> Value {
    let (base, label) = place_base(category).unwrap_or((50, "Safe place"));
    let mut score = base;
    let mut reasons = vec![label.to_string()];
    match open_now {
        Some(true) => {
            score += 10;
            reasons.push("Open now".into());
        }
        Some(false) => {
            score -= 25;
            reasons.push("Closed now".into());
        }
        None => {}
    }
    if let Some(d) = distance_km.filter(|d| d.is_finite()) {
        score += if d <= 1.0 {
            5
        } else if d <= 3.0 {
            0
        } else if d <= 5.0 {
            -5
        } else if d <= 10.0 {
            -10
        } else {
            -15
        };
    }
    if let Some(label) = distance_label(distance_km) {
        reasons.push(label);
    }
    let score = score.clamp(0, 100);
    json!({ "score": score, "band": band_for(score), "reasons": reasons })
}

/// scoreRoute({durationS}) — walking-time exposure bands only.
pub fn score_route(duration_s: Option<f64>) -> Value {
    let duration_s = duration_s
        .filter(|d| d.is_finite())
        .map(|d| d.max(0.0))
        .unwrap_or(0.0);
    let score = if duration_s <= 300.0 {
        90
    } else if duration_s <= 600.0 {
        80
    } else if duration_s <= 900.0 {
        70
    } else if duration_s <= 1800.0 {
        55
    } else {
        40
    };
    let minutes = (js_round(duration_s / 60.0) as i64).max(1);
    json!({ "score": score, "band": band_for(score), "reasons": [format!("{minutes} min walk")] })
}
