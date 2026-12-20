//! routes/safePlaces.js + route.js + police.js + risk.js — all
//! deliberately UNAUTHENTICATED (public map data / pure computation),
//! bounded by their Node rate-limit tiers:
//!   GET  /safe-places         safePlacesLimiter (30/min)
//!   GET  /safe-places/predict predictLimiter    (30/min, Node
//!                             failClosed on Upstash outage — scaffold
//!                             limiter is in-memory; see cache.rs delta)
//!   GET  /route               routeLimiter      (30/min)
//!   GET  /police/nearest      safePlacesLimiter (shared bucket)
//!   POST /risk-score          routeLimiter      (shared bucket)

use axum::body::Body;
use axum::extract::{RawQuery, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::Response;
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Map, Value};

use crate::error::json_response;
use crate::middleware::{self, limits};
use crate::services::js::js_parse_float;
use crate::services::places_prediction::predict_nearest_safe_place;
use crate::services::police::{nearest_police_station, EMERGENCY_NUMBER};
use crate::services::risk_score::{score_risk, RiskInput, AREA_TYPES};
use crate::services::route::{get_walking_route, RouteError};
use crate::services::safe_places::{haversine_km, lookup_safe_places};
use crate::services::{feature_log, tz};
use crate::state::AppState;

// ---------------------------------------------------------------------
// Query parsing with Express/qs semantics that matter here: repeated
// keys become arrays (typeof !== "string"), + is space, %XX decoded.
// ---------------------------------------------------------------------

struct Query(Vec<(String, String)>);

impl Query {
    fn parse(raw: Option<&str>) -> Query {
        let mut pairs = Vec::new();
        if let Some(raw) = raw {
            for part in raw.split('&') {
                if part.is_empty() {
                    continue;
                }
                let (k, v) = match part.split_once('=') {
                    Some((k, v)) => (k, v),
                    None => (part, ""),
                };
                pairs.push((url_decode(k), url_decode(v)));
            }
        }
        Query(pairs)
    }

    /// Value only when the key occurs exactly once (string in Node);
    /// repeated -> array -> None here.
    fn single(&self, key: &str) -> Option<&str> {
        let mut found = self.0.iter().filter(|(k, _)| k == key);
        match (found.next(), found.next()) {
            (Some((_, v)), None) => Some(v),
            _ => None,
        }
    }

    /// Node parseFloat(req.query.x): missing -> NaN; repeated key is
    /// an array, coerced to "a,b" — parseFloat reads the first number.
    fn parse_float(&self, key: &str) -> f64 {
        match self.0.iter().find(|(k, _)| k == key) {
            Some((_, v)) => js_parse_float(v),
            None => f64::NAN,
        }
    }
}

fn url_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => out.push(b' '),
            b'%' if i + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
                match u8::from_str_radix(hex, 16) {
                    Ok(b) => {
                        out.push(b);
                        i += 2;
                    }
                    Err(_) => out.push(b'%'),
                }
            }
            b => out.push(b),
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// routes/safePlaces.js parseCoordinates: strict decimal strings only.
fn parse_coordinates(q: &Query) -> Option<(f64, f64)> {
    let lat_text = q.single("lat")?.trim();
    let lng_text = q.single("lng")?.trim();
    if !is_decimal(lat_text) || !is_decimal(lng_text) {
        return None;
    }
    let lat: f64 = lat_text.parse().ok()?;
    let lng: f64 = lng_text.parse().ok()?;
    if !lat.is_finite() || !lng.is_finite() || !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lng) {
        return None;
    }
    Some((lat, lng))
}

/// /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i
fn is_decimal(s: &str) -> bool {
    let b = s.as_bytes();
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
        let mut frac = false;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
            frac = true;
        }
        if !digits && !frac {
            return false;
        }
        digits = true;
    }
    if !digits {
        return false;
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
            return false;
        }
    }
    i == b.len()
}

/// parseTimeZone: valid IANA zone or undefined (ignored, not an error).
fn parse_time_zone(q: &Query) -> Option<String> {
    let v = q.single("tz")?;
    if v.is_empty() || v.len() > 64 {
        return None;
    }
    tz::valid_zone(v).then(|| v.to_string())
}

fn err(status: StatusCode, message: &str) -> Response {
    json_response(status, json!({ "success": false, "error": message }))
}

fn with_headers(mut res: Response, headers: &[(&'static str, &str)]) -> Response {
    for (name, value) in headers {
        if let Ok(v) = HeaderValue::from_str(value) {
            res.headers_mut().insert(*name, v);
        }
    }
    res
}

// ---------------------------------------------------------------------
// GET /safe-places (+ Google fallback when Overpass 502s)
// ---------------------------------------------------------------------

const GOOGLE_AMENITIES: [&str; 4] = ["police", "hospital", "fire_station", "pharmacy"];

fn to_google_fallback_elements(places: &[Value]) -> Vec<Value> {
    let mut out = Vec::new();
    for (index, place) in places.iter().enumerate() {
        let (Some(lat), Some(lng)) = (
            place.get("lat").and_then(Value::as_f64),
            place.get("lng").and_then(Value::as_f64),
        ) else {
            continue;
        };
        if !lat.is_finite() || !(-90.0..=90.0).contains(&lat) || !lng.is_finite() || !(-180.0..=180.0).contains(&lng) {
            continue;
        }
        let id = match place.get("id").and_then(Value::as_str) {
            Some(id) if !id.is_empty() => format!("google:{id}"),
            _ => format!("google:{index}"),
        };
        let name = place
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Safe place");
        let ptype = place.get("type").and_then(Value::as_str).unwrap_or("");
        let amenity = if GOOGLE_AMENITIES.contains(&ptype) {
            ptype
        } else {
            match place.get("category").and_then(Value::as_str) {
                Some("police") => "police",
                Some("hospital") => "hospital",
                _ => "pharmacy",
            }
        };
        let mut el = Map::new();
        el.insert("type".into(), json!("node"));
        el.insert("id".into(), json!(id));
        el.insert("lat".into(), crate::services::js::js_num(lat));
        el.insert("lon".into(), crate::services::js::js_num(lng));
        if let Some(d) = place.get("distanceKm").and_then(Value::as_f64).filter(|d| d.is_finite()) {
            el.insert("distanceKm".into(), crate::services::js::js_num(d));
        }
        if let Some(open) = place.get("openNow").and_then(Value::as_bool) {
            el.insert("openNow".into(), json!(open));
        }
        el.insert("tags".into(), json!({ "name": name, "amenity": amenity }));
        out.push(Value::Object(el));
    }
    out
}

async fn safe_places(State(state): State<AppState>, RawQuery(raw): RawQuery) -> Response {
    let q = Query::parse(raw.as_deref());
    let Some((lat, lng)) = parse_coordinates(&q) else {
        return err(StatusCode::BAD_REQUEST, "Invalid coordinates");
    };
    let open_now = matches!(q.single("openNow"), Some("1") | Some("true"));
    let time_zone = parse_time_zone(&q);
    match lookup_safe_places(&state, lat, lng, open_now, time_zone.as_deref()).await {
        Ok(lookup) => {
            let mut body = lookup.data.as_object().cloned().unwrap_or_default();
            body.insert("cached".into(), json!(lookup.cached));
            body.insert("provider".into(), json!("overpass"));
            with_headers(
                json_response(StatusCode::OK, Value::Object(body)),
                &[
                    ("x-safeplaces-cache", lookup.source),
                    ("x-safeplaces-source", "overpass"),
                ],
            )
        }
        Err(status) => {
            if status == 502 {
                let prediction = predict_nearest_safe_place(&state, lat, lng).await;
                let elements: Vec<Value> = to_google_fallback_elements(&prediction.places)
                    .into_iter()
                    .filter(|el| !open_now || el.get("openNow") != Some(&Value::Bool(false)))
                    .collect();
                if !elements.is_empty() {
                    return with_headers(
                        json_response(
                            StatusCode::OK,
                            json!({
                                "elements": elements,
                                "cached": prediction.cached,
                                "provider": "google-places",
                            }),
                        ),
                        &[
                            (
                                "x-safeplaces-cache",
                                if prediction.cached { "google-cache" } else { "google-live" },
                            ),
                            ("x-safeplaces-source", "google-places"),
                        ],
                    );
                }
            }
            err(
                StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
                "Safe places lookup failed",
            )
        }
    }
}

// ---------------------------------------------------------------------
// GET /safe-places/predict
// ---------------------------------------------------------------------

async fn safe_places_predict(State(state): State<AppState>, RawQuery(raw): RawQuery) -> Response {
    let q = Query::parse(raw.as_deref());
    let Some((lat, lng)) = parse_coordinates(&q) else {
        return err(StatusCode::BAD_REQUEST, "Invalid coordinates");
    };
    let result = predict_nearest_safe_place(&state, lat, lng).await;
    if result.reason == Some("places-budget-exhausted") {
        return err(StatusCode::TOO_MANY_REQUESTS, "Places daily budget exhausted");
    }
    let mut body = Map::new();
    body.insert("places".into(), Value::Array(result.places));
    body.insert("nearest".into(), result.nearest.unwrap_or(Value::Null));
    body.insert("source".into(), json!("google-places"));
    body.insert("cached".into(), json!(result.cached));
    if let Some(reason) = result.reason {
        body.insert("reason".into(), json!(reason));
    }
    json_response(StatusCode::OK, Value::Object(body))
}

// ---------------------------------------------------------------------
// GET /route
// ---------------------------------------------------------------------

async fn route(State(state): State<AppState>, RawQuery(raw): RawQuery) -> Response {
    let q = Query::parse(raw.as_deref());
    let (from_lat, from_lng, to_lat, to_lng) = (
        q.parse_float("fromLat"),
        q.parse_float("fromLng"),
        q.parse_float("toLat"),
        q.parse_float("toLng"),
    );
    if [from_lat, from_lng, to_lat, to_lng].iter().any(|v| !v.is_finite())
        || !(-90.0..=90.0).contains(&from_lat)
        || !(-90.0..=90.0).contains(&to_lat)
        || !(-180.0..=180.0).contains(&from_lng)
        || !(-180.0..=180.0).contains(&to_lng)
    {
        return err(StatusCode::BAD_REQUEST, "Invalid coordinates");
    }
    if haversine_km(from_lat, from_lng, to_lat, to_lng) > 25.0 {
        return err(StatusCode::BAD_REQUEST, "Route distance exceeds 25 km");
    }
    match get_walking_route(&state, from_lat, from_lng, to_lat, to_lng).await {
        Ok(route) => {
            let mut body = Map::new();
            body.insert("success".into(), json!(true));
            if let Some(obj) = route.as_object() {
                for (k, v) in obj {
                    body.insert(k.clone(), v.clone());
                }
            }
            json_response(StatusCode::OK, Value::Object(body))
        }
        Err(RouteError::NoRoute) => err(StatusCode::BAD_GATEWAY, "No walking route found"),
        Err(RouteError::Upstream) => err(StatusCode::BAD_GATEWAY, "Route lookup failed"),
    }
}

// ---------------------------------------------------------------------
// GET /police/nearest
// ---------------------------------------------------------------------

async fn police_nearest(State(state): State<AppState>, RawQuery(raw): RawQuery) -> Response {
    let q = Query::parse(raw.as_deref());
    let lat = q.parse_float("lat");
    let lng = q.parse_float("lng");
    if !lat.is_finite() || !lng.is_finite() || !(-90.0..=90.0).contains(&lat) || !(-180.0..=180.0).contains(&lng) {
        return err(StatusCode::BAD_REQUEST, "Invalid coordinates");
    }
    let time_zone = parse_time_zone(&q);
    match lookup_safe_places(&state, lat, lng, false, time_zone.as_deref()).await {
        Ok(lookup) => {
            let elements = lookup
                .data
                .get("elements")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let station = match nearest_police_station(&elements, lat, lng) {
                Ok(s) => s,
                Err(()) => return err(StatusCode::INTERNAL_SERVER_ERROR, "Safe places lookup failed"),
            };
            let mut body = Map::new();
            body.insert("station".into(), station.clone().unwrap_or(Value::Null));
            body.insert("emergencyNumber".into(), json!(EMERGENCY_NUMBER));
            body.insert("cached".into(), json!(lookup.cached));
            if station.is_none() {
                body.insert("reason".into(), json!("no-police-station-nearby"));
            }
            with_headers(
                json_response(StatusCode::OK, Value::Object(body)),
                &[("x-safeplaces-cache", lookup.source)],
            )
        }
        Err(status) => err(
            StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            "Safe places lookup failed",
        ),
    }
}

// ---------------------------------------------------------------------
// POST /risk-score
// ---------------------------------------------------------------------

/// numOrUndef: number as-is, string via parseFloat, else undefined.
fn num_or_undef(v: Option<&Value>) -> Option<f64> {
    let n = match v {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => js_parse_float(s),
        _ => f64::NAN,
    };
    n.is_finite().then_some(n)
}

async fn risk_score(State(state): State<AppState>, headers: HeaderMap, body: Body) -> Response {
    // express.json/urlencoded already capped+validated by body_limit;
    // a non-JSON/form content type leaves req.body = {} in Node.
    let ct = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let bytes = axum::body::to_bytes(body, usize::MAX).await.unwrap_or_default();
    let parsed: Value = if ct == "application/json" || (ct.starts_with("application/") && ct.ends_with("+json")) {
        if bytes.is_empty() {
            json!({})
        } else {
            serde_json::from_slice(&bytes).unwrap_or(json!({}))
        }
    } else if ct == "application/x-www-form-urlencoded" {
        // qs flat parse; repeated keys become arrays (numOrUndef and
        // the tz/areaType string checks then reject them, as Node).
        let q = Query::parse(Some(&String::from_utf8_lossy(&bytes)));
        let mut map = Map::new();
        for (k, v) in &q.0 {
            match map.get_mut(k) {
                Some(Value::Array(arr)) => arr.push(json!(v)),
                Some(existing) => {
                    let first = existing.take();
                    *existing = Value::Array(vec![first, json!(v)]);
                }
                None => {
                    map.insert(k.clone(), json!(v));
                }
            }
        }
        Value::Object(map)
    } else {
        json!({})
    };
    // req.body && typeof req.body === "object" ? req.body : {}
    let body_obj = if parsed.is_object() || parsed.is_array() {
        parsed
    } else {
        json!({})
    };
    let get = |k: &str| body_obj.get(k);
    let input = RiskInput {
        local_hour: num_or_undef(get("localHour")),
        tz: get("tz")
            .and_then(Value::as_str)
            .map(|s| s.chars().take(64).collect()),
        area_type: get("areaType")
            .and_then(Value::as_str)
            .filter(|a| AREA_TYPES.contains(a))
            .map(str::to_string),
        route_duration_s: num_or_undef(get("routeDurationS")),
        route_distance_m: num_or_undef(get("routeDistanceM")),
        deviation_m: num_or_undef(get("deviationM")),
        incident_density: None, // route never forwards it
    };
    let result = score_risk(&input, crate::time::now_unix_ms());
    feature_log::log_feature_event(
        &state,
        "risk_score",
        num_or_undef(get("lat")),
        num_or_undef(get("lng")),
        &input,
        &Map::new(),
    );
    let mut body = Map::new();
    body.insert("success".into(), json!(true));
    if let Some(obj) = result.as_object() {
        for (k, v) in obj {
            body.insert(k.clone(), v.clone());
        }
    }
    json_response(StatusCode::OK, Value::Object(body))
}

// ---------------------------------------------------------------------

pub fn router(state: AppState) -> Router<AppState> {
    // safePlacesLimiter bucket is shared by /safe-places and
    // /police/nearest in Node (same middleware instance); routeLimiter
    // likewise by /route and /risk-score. One layer per shared bucket.
    let safe_places_bucket = Router::new()
        .route("/safe-places", get(safe_places))
        .route("/police/nearest", get(police_nearest))
        .route_layer(middleware::rate_limit_layer(state.clone(), limits::SAFE_PLACES));
    let predict = Router::new()
        .route("/safe-places/predict", get(safe_places_predict))
        .route_layer(middleware::rate_limit_layer(state.clone(), limits::PREDICT));
    let route_bucket = Router::new()
        .route("/route", get(route))
        .route("/risk-score", post(risk_score))
        .route_layer(middleware::rate_limit_layer(state.clone(), limits::ROUTE));
    Router::new()
        .merge(safe_places_bucket)
        .merge(predict)
        .merge(route_bucket)
}
