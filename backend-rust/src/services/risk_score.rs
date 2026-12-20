//! services/riskScore.js (D29) — route RISK, high = riskier. Pure.
//! Incident density has no wired source: null, known:false, weight 0,
//! named in unknownFactors — never scored as safety evidence.

use serde_json::{json, Map, Value};

use super::js::{js_num, js_round};
use super::tz;

pub const MODEL_VERSION: &str = "rules-v1";
pub const AREA_TYPES: [&str; 6] = ["police", "hospital", "university", "hostel", "crowd", "other"];

fn area_risk(area: &str) -> i64 {
    match area {
        "police" => 5,
        "hospital" => 15,
        "university" => 20,
        "hostel" => 25,
        "crowd" => 30,
        _ => 45, // other
    }
}

pub fn band_for_risk(score: i64) -> &'static str {
    if score >= 65 {
        "HIGH"
    } else if score >= 40 {
        "MODERATE"
    } else {
        "LOW"
    }
}

/// Caller input after routes/risk.js numOrUndef/enum filtering.
#[derive(Clone, Default)]
pub struct RiskInput {
    pub local_hour: Option<f64>,
    pub tz: Option<String>,
    pub area_type: Option<String>,
    pub route_duration_s: Option<f64>,
    pub route_distance_m: Option<f64>,
    pub deviation_m: Option<f64>,
    pub incident_density: Option<f64>,
}

fn finite(v: Option<f64>) -> Option<f64> {
    v.filter(|n| n.is_finite())
}

/// Explicit localHour wins; else derive from a valid IANA tz; else
/// unknown — server time is never passed off as the user's.
fn local_hour_of(input: &RiskInput, now_ms: i64) -> Option<i64> {
    if let Some(h) = finite(input.local_hour) {
        if (0.0..=23.0).contains(&h) {
            return Some(h.floor() as i64);
        }
    }
    if let Some(tz) = &input.tz {
        if !tz.is_empty() && tz.len() <= 64 {
            return tz::zoned_hour(now_ms, tz);
        }
    }
    None
}

pub struct Features {
    pub hour: Option<i64>,
    pub is_night: Option<bool>,
    pub area_type: String,
    pub area_known: bool,
    pub route_duration_s: Option<f64>,
    pub route_distance_m: Option<f64>,
    pub deviation_m: Option<f64>,
    pub incident_density: Option<f64>,
}

impl Features {
    /// Fixed-order feature vector (FEATURE_ORDER in Node).
    pub fn to_json(&self) -> Value {
        let mut m = Map::new();
        m.insert("hourOfDay".into(), self.hour.map(Value::from).unwrap_or(Value::Null));
        m.insert("isNight".into(), self.is_night.map(Value::from).unwrap_or(Value::Null));
        m.insert("areaType".into(), Value::from(self.area_type.clone()));
        m.insert("routeDurationS".into(), self.route_duration_s.map(js_num).unwrap_or(Value::Null));
        m.insert("routeDistanceM".into(), self.route_distance_m.map(js_num).unwrap_or(Value::Null));
        m.insert("deviationM".into(), self.deviation_m.map(js_num).unwrap_or(Value::Null));
        m.insert("incidentDensity".into(), self.incident_density.map(js_num).unwrap_or(Value::Null));
        Value::Object(m)
    }
}

/// extractFeatures: every value clamped once, here.
pub fn extract_features(input: &RiskInput, now_ms: i64) -> Features {
    let hour = local_hour_of(input, now_ms);
    let area_known = input
        .area_type
        .as_deref()
        .map(|a| AREA_TYPES.contains(&a))
        .unwrap_or(false);
    let clamp = |v: Option<f64>, max: f64| finite(v).map(|n| n.max(0.0).min(max));
    Features {
        hour,
        is_night: hour.map(|h| h >= 22 || h < 5),
        area_type: if area_known {
            input.area_type.clone().unwrap()
        } else {
            "other".into()
        },
        area_known,
        route_duration_s: clamp(input.route_duration_s, 86400.0),
        route_distance_m: clamp(input.route_distance_m, 100000.0),
        deviation_m: clamp(input.deviation_m, 50000.0),
        incident_density: finite(input.incident_density),
    }
}

/// scoreRisk(input) -> {score, band, reasons, features,
/// unknownFactors, modelVersion}
pub fn score_risk(input: &RiskInput, now_ms: i64) -> Value {
    let f = extract_features(input, now_ms);
    let mut reasons: Vec<String> = Vec::new();
    let mut unknown: Vec<&str> = Vec::new();
    let mut score = area_risk(&f.area_type) as f64;
    reasons.push(format!("Area: {}", f.area_type));

    match f.hour {
        Some(h) => {
            if f.is_night == Some(true) {
                score += 25.0; // WEIGHTS.night
                reasons.push("Night hours".into());
            } else if h >= 18 {
                score += 10.0; // WEIGHTS.evening
                reasons.push("Evening hours".into());
            } else {
                reasons.push("Daytime".into());
            }
        }
        None => unknown.push("time-of-day"),
    }

    match f.route_duration_s {
        Some(d) => {
            // min(durationCap, floor(d/600) * durationPer10Min)
            score += ((d / 600.0).floor() * 4.0).min(20.0);
            reasons.push(format!("{} min walk", (js_round(d / 60.0) as i64).max(1)));
        }
        None => unknown.push("route-duration"),
    }

    if let Some(dev) = f.deviation_m {
        if dev > 0.0 {
            // min(deviationCap, floor(dev/100) * deviationPer100m)
            score += ((dev / 100.0).floor() * 3.0).min(25.0);
            reasons.push(format!("{} m off route", js_round(dev) as i64));
        }
    }

    unknown.push("incident-density");
    let score = (js_round(score) as i64).clamp(0, 100);
    json!({
        "score": score,
        "band": band_for_risk(score),
        "reasons": reasons,
        "features": f.to_json(),
        "unknownFactors": unknown,
        "modelVersion": MODEL_VERSION,
    })
}
