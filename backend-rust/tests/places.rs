//! Places/route/police/risk parity tests. Expected values are
//! literals computed by running the Node services (2026-12-20).
//! External upstreams are local stubs only — no real API calls.

use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::routing::{get, post};
use axum::Router;
use serde_json::{json, Value};
use tower::ServiceExt;

use safelife_backend_rust::config::Config;
use safelife_backend_rust::routes::router;
use safelife_backend_rust::services::js::{grid_key, js_num, js_parse_float, js_to_fixed};
use safelife_backend_rust::services::places_prediction::{
    annotate_places, consume_budget, daily_budget, predict_with_url,
};
use safelife_backend_rust::services::police::nearest_police_station;
use safelife_backend_rust::services::risk_score::{score_risk, RiskInput};
use safelife_backend_rust::services::route::{
    get_walking_route_with_hosts, parse_osrm, route_cell_key, RouteError,
};
use safelife_backend_rust::services::safe_places::{
    haversine_km, is_open_now, lookup_with_mirrors,
};
use safelife_backend_rust::services::safety_score::{score_place, score_route};
use safelife_backend_rust::state::AppState;

// 2026-12-21T10:00:00Z (Monday; 15:30 IST, 05:00 EST)
const MON_10Z: i64 = 1_797_847_200_000;

fn state(config: Config) -> AppState {
    AppState::new(config)
}

async fn call(app: Router, req: Request<Body>) -> (StatusCode, axum::http::HeaderMap, Value) {
    let res = app.oneshot(req).await.unwrap();
    let status = res.status();
    let headers = res.headers().clone();
    let bytes = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
    (status, headers, serde_json::from_slice(&bytes).unwrap_or(Value::Null))
}

fn get_req(path: &str) -> Request<Body> {
    Request::builder().uri(path).body(Body::empty()).unwrap()
}

async fn stub(app: Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{addr}")
}

// ---------------------------------------------------------------- pure

#[test]
fn haversine_known_pairs() {
    // Node: haversineKm(28.6139,77.2090,19.0760,72.8777)
    assert!((haversine_km(28.6139, 77.2090, 19.0760, 72.8777) - 1148.0948730375997).abs() < 1e-9);
    assert!((haversine_km(0.0, 0.0, 1.0, 0.0) - 111.19492664455873).abs() < 1e-9);
    assert_eq!(haversine_km(28.6139, 77.2090, 28.6139, 77.2090), 0.0);
}

#[test]
fn grid_key_rounding_matches_to_fixed() {
    assert_eq!(grid_key(28.61355, 77.20904), "28.614,77.209"); // Node toFixed
    assert_eq!(grid_key(-0.0001, 0.125), "-0.000,0.125");
    assert_eq!(js_to_fixed(0.125, 2), "0.13"); // tie picks larger
    assert_eq!(js_to_fixed(2.5, 0), "3");
    assert_eq!(route_cell_key(28.6139, 77.209, 28.62, 77.21), "28.614,77.209>28.620,77.210");
}

#[test]
fn js_number_semantics() {
    assert_eq!(js_parse_float("28.6abc"), 28.6);
    assert_eq!(js_parse_float("0x10"), 0.0);
    assert_eq!(js_parse_float("  -3.5e2x"), -350.0);
    assert!(js_parse_float("").is_nan());
    assert_eq!(serde_json::to_string(&js_num(2.0)).unwrap(), "2"); // JS, not 2.0
    assert_eq!(serde_json::to_string(&js_num(1.2)).unwrap(), "1.2");
}

#[test]
fn prediction_ranking_open_now_rating_cap_walk() {
    let raw = |id: &str, lat: f64, rating: Value, open: Value| {
        json!({"id": id, "name": id, "lat": lat, "lng": 77.209, "category": "other",
               "type": "pharmacy", "rating": rating, "openNow": open,
               "businessStatus": null, "distanceKm": null, "walkMinutes": null})
    };
    // Same spot (~0.11 km): closed 5.0 vs open 3.0 vs unknown unrated.
    // Within 1 m: open-now beats rating; unrated sorts last.
    let places = vec![
        raw("closed-high", 28.6149, json!(5.0), json!(false)),
        raw("open-low", 28.6149, json!(3.0), json!(true)),
        raw("unknown-unrated", 28.6149, Value::Null, Value::Null),
        raw("far-open", 28.70, json!(5.0), json!(true)),
    ];
    let (ranked, nearest) = annotate_places(&places, 28.6139, 77.209);
    let ids: Vec<&str> = ranked.iter().map(|p| p["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["open-low", "closed-high", "unknown-unrated", "far-open"]);
    assert_eq!(nearest.unwrap()["id"], "open-low");
    assert_eq!(ranked[0]["distanceKm"], json!(0.11));
    assert_eq!(ranked[0]["walkMinutes"], json!(1)); // 110m/80 -> 1

    // Cap 20.
    let many: Vec<Value> = (0..30)
        .map(|i| raw(&format!("p{i}"), 28.6139 + i as f64 * 0.001, Value::Null, Value::Null))
        .collect();
    let (ranked, _) = annotate_places(&many, 28.6139, 77.209);
    assert_eq!(ranked.len(), 20);
    assert_eq!(ranked[0]["walkMinutes"], json!(1)); // 0 km -> max(1, 0)
}

#[test]
fn daily_budget_parse_and_counting() {
    assert_eq!(daily_budget(Some("10abc")), 10); // Node parseInt
    assert_eq!(daily_budget(Some(" 25")), 25);
    assert_eq!(daily_budget(Some("0")), 100);
    assert_eq!(daily_budget(Some("-5")), 100);
    assert_eq!(daily_budget(None), 100);
    // Counting on a fake date no other test touches.
    assert_eq!(consume_budget(2, "2099-01-01"), (true, 1, 2));
    assert_eq!(consume_budget(2, "2099-01-01"), (true, 2, 2));
    assert_eq!(consume_budget(2, "2099-01-01"), (false, 3, 2));
}

#[test]
fn risk_score_node_fixtures() {
    let input = RiskInput {
        local_hour: Some(23.0),
        area_type: Some("other".into()),
        route_duration_s: Some(1800.0),
        route_distance_m: Some(2400.0),
        deviation_m: Some(350.0),
        ..Default::default()
    };
    assert_eq!(
        score_risk(&input, MON_10Z),
        json!({"score":91,"band":"HIGH","reasons":["Area: other","Night hours","30 min walk","350 m off route"],
               "features":{"hourOfDay":23,"isNight":true,"areaType":"other","routeDurationS":1800,"routeDistanceM":2400,"deviationM":350,"incidentDensity":null},
               "unknownFactors":["incident-density"],"modelVersion":"rules-v1"})
    );
    assert_eq!(
        score_risk(&RiskInput::default(), MON_10Z),
        json!({"score":45,"band":"MODERATE","reasons":["Area: other"],
               "features":{"hourOfDay":null,"isNight":null,"areaType":"other","routeDurationS":null,"routeDistanceM":null,"deviationM":null,"incidentDensity":null},
               "unknownFactors":["time-of-day","route-duration","incident-density"],"modelVersion":"rules-v1"})
    );
    let input = RiskInput {
        local_hour: Some(19.0),
        area_type: Some("crowd".into()),
        route_duration_s: Some(599.0),
        deviation_m: Some(99.0),
        ..Default::default()
    };
    let r = score_risk(&input, MON_10Z);
    assert_eq!(r["score"], 40);
    assert_eq!(r["reasons"], json!(["Area: crowd", "Evening hours", "10 min walk", "99 m off route"]));
    // tz-derived hour: 10:00Z = 15:30 IST -> daytime; 05:00 EST -> not night (hour>=5), daytime.
    let input = RiskInput { tz: Some("Asia/Kolkata".into()), ..Default::default() };
    assert_eq!(score_risk(&input, MON_10Z)["features"]["hourOfDay"], 15);
    let input = RiskInput { tz: Some("america/new_york".into()), ..Default::default() };
    assert_eq!(score_risk(&input, MON_10Z)["features"]["hourOfDay"], 5);
    let input = RiskInput { tz: Some("Invalid/Zone".into()), ..Default::default() };
    assert_eq!(score_risk(&input, MON_10Z)["features"]["hourOfDay"], Value::Null);
}

#[test]
fn safety_score_node_fixtures() {
    assert_eq!(
        score_place("police", Some(true), Some(0.4)),
        json!({"score":100,"band":"SAFE","reasons":["Police station","Open now","400 m away"]})
    );
    assert_eq!(
        score_place("other", Some(false), Some(7.25)),
        json!({"score":15,"band":"LOW","reasons":["Safe place","Closed now","7.3 km away"]})
    );
    assert_eq!(
        score_place("bogus", None, None),
        json!({"score":50,"band":"LOW","reasons":["Safe place"]})
    );
    assert_eq!(score_route(Some(1800.0)), json!({"score":55,"band":"MODERATE","reasons":["30 min walk"]}));
    assert_eq!(score_route(Some(1801.0))["score"], 40);
    assert_eq!(score_route(None), json!({"score":90,"band":"SAFE","reasons":["1 min walk"]}));
}

#[test]
fn opening_hours_node_fixtures() {
    let oh = |s: &str| Some(json!(s));
    assert_eq!(is_open_now(oh("Mo-Fr 09:00-18:00").as_ref(), MON_10Z, Some("Asia/Kolkata")), Some(true));
    assert_eq!(is_open_now(oh("Su 09:00-18:00").as_ref(), MON_10Z, Some("Asia/Kolkata")), None);
    assert_eq!(is_open_now(oh("24/7").as_ref(), MON_10Z, None), Some(true));
    assert_eq!(is_open_now(oh("Mo-Fr 09:00-18:00").as_ref(), MON_10Z, None), None);
    // Mon 01:30 IST covered by Sunday's overnight rule.
    assert_eq!(
        is_open_now(oh("Su 22:00-02:00").as_ref(), 1_797_796_800_000, Some("Asia/Kolkata")),
        Some(true)
    );
    assert_eq!(is_open_now(oh("Mo off").as_ref(), MON_10Z, Some("Asia/Kolkata")), Some(false));
    assert_eq!(is_open_now(oh("whenever").as_ref(), MON_10Z, Some("Asia/Kolkata")), None);
    assert_eq!(is_open_now(None, MON_10Z, Some("Asia/Kolkata")), None);
}

#[test]
fn police_pick_node_fixture() {
    let elements = vec![
        json!({"lat":28.62,"lon":77.21,"tags":{"amenity":"police","name":" Far PS ","phone":"+91 11 2345 6789"},"distanceKm":1.005,"openNow":true,"safety":{"score":90,"band":"SAFE","reasons":[]}}),
        json!({"lat":28.614,"lon":77.209,"tags":{"amenity":"hospital","name":"H"},"distanceKm":0.1}),
        json!({"center":{"lat":28.615,"lon":77.210},"tags":{"amenity":"police","name":"Near PS","contact:phone":"call-me"},"openNow":false,"safety":{"score":60,"band":"MODERATE","reasons":[]}}),
    ];
    assert_eq!(
        nearest_police_station(&elements, 28.6139, 77.209).unwrap(),
        Some(json!({"name":"Near PS","phone":null,"lat":28.615,"lng":77.21,"distanceKm":0.16,"openNow":false,"safety":{"score":60,"band":"MODERATE","reasons":[]}}))
    );
    assert_eq!(nearest_police_station(&[], 28.6139, 77.209).unwrap(), None);
}

#[test]
fn osrm_parse_shapes() {
    let ok = json!({"code":"Ok","routes":[{"distance":1234.6,"duration":900.4,
        "geometry":{"coordinates":[[77.209,28.6139],[77.21,28.62]]}}]});
    assert_eq!(
        parse_osrm(&ok).unwrap(),
        json!({"distanceM":1235,"durationS":900,
               "coordinates":[[77.209,28.6139],[77.21,28.62]],
               "safety":{"score":70,"band":"MODERATE","reasons":["15 min walk"]}})
    );
    assert_eq!(parse_osrm(&json!({"code":"NoRoute","routes":[]})), Err(RouteError::NoRoute));
    assert_eq!(parse_osrm(&json!({"code":"Ok","routes":[]})), Err(RouteError::Upstream));
    assert_eq!(parse_osrm(&json!({"code":"Ok","routes":[{"distance":1,"duration":1,"geometry":{"coordinates":[[0,0]]}}]})), Err(RouteError::Upstream));
}

// ------------------------------------------------------------- endpoints

#[tokio::test]
async fn predict_without_key_node_shape() {
    let app = router(state(Config::default()));
    let (status, headers, body) = call(app.clone(), get_req("/safe-places/predict?lat=28.6139&lng=77.209")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body,
        json!({"places":[],"nearest":null,"source":"google-places","cached":false,"reason":"places-not-configured"})
    );
    assert_eq!(headers["ratelimit-policy"], "30;w=60");
    let (status, _, body) = call(app, get_req("/safe-places/predict?lat=abc&lng=77")).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body, json!({"success":false,"error":"Invalid coordinates"}));
}

#[tokio::test]
async fn validation_shapes() {
    let app = router(state(Config::default()));
    for (path, error) in [
        ("/safe-places?lat=28.6", "Invalid coordinates"),
        ("/safe-places?lat=28.6&lat=28.7&lng=77.2", "Invalid coordinates"), // array in Node
        ("/safe-places?lat=91&lng=77.2", "Invalid coordinates"),
        ("/route?fromLat=28.6&fromLng=77.2&toLat=x&toLng=77.3", "Invalid coordinates"),
        ("/route?fromLat=28.6&fromLng=77.2&toLat=29.6&toLng=77.2", "Route distance exceeds 25 km"),
        ("/police/nearest?lat=&lng=77.2", "Invalid coordinates"),
    ] {
        let (status, _, body) = call(app.clone(), get_req(path)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{path}");
        assert_eq!(body, json!({"success":false,"error":error}), "{path}");
    }
}

#[tokio::test]
async fn risk_score_endpoint() {
    let app = router(state(Config::default()));
    let req = Request::builder()
        .method("POST")
        .uri("/risk-score")
        .header("content-type", "application/json")
        .body(Body::from(
            r#"{"localHour":23,"areaType":"other","routeDurationS":1800,"routeDistanceM":2400,"deviationM":350,"lat":28.6139,"lng":77.209,"bogus":"ignored"}"#,
        ))
        .unwrap();
    let (status, headers, body) = call(app.clone(), req).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["success"], true);
    assert_eq!(body["score"], 91);
    assert_eq!(body["band"], "HIGH");
    assert_eq!(headers["ratelimit-policy"], "30;w=60");
    // Empty JSON body -> all unknown, still 200 (Node).
    let req = Request::builder()
        .method("POST")
        .uri("/risk-score")
        .header("content-type", "application/json")
        .body(Body::from("{}"))
        .unwrap();
    let (status, _, body) = call(app, req).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["score"], 45);
}

// -------------------------------------------------------- stub upstreams

#[tokio::test]
async fn predict_stub_rank_cache_and_budget() {
    let places_stub = Router::new().route(
        "/",
        post(|axum::Json(body): axum::Json<Value>| async move {
            let t = body["includedTypes"][0].as_str().unwrap_or("");
            let places = match t {
                "police" => json!([{"id":"ps1","displayName":{"text":"PS One"},
                    "location":{"latitude":10.002,"longitude":20.001},"rating":4.5,
                    "businessStatus":"OPERATIONAL","currentOpeningHours":{"openNow":true}}]),
                "hospital" => json!([{"id":"h1","displayName":{"text":"Hosp"},
                    "location":{"latitude":10.005,"longitude":20.001}}]),
                _ => json!([]),
            };
            axum::Json(json!({ "places": places }))
        }),
    );
    let base = stub(places_stub).await;
    let mut config = Config::default();
    config.google_places_api_key = Some("dummy-key".into());
    let st = state(config);
    let r = predict_with_url(&st, 10.001, 20.001, &base).await;
    assert_eq!(r.reason, None);
    assert!(!r.cached);
    assert_eq!(r.places.len(), 2);
    assert_eq!(r.nearest.as_ref().unwrap()["id"], "ps1");
    assert_eq!(r.places[0]["category"], "police");
    assert_eq!(r.places[0]["distanceKm"], json!(0.11));
    // Second call same cell: grid cache, no budget spent.
    let r = predict_with_url(&st, 10.0012, 20.0012, &base).await;
    assert!(r.cached);
    assert_eq!(r.places.len(), 2);

    // Budget exhausted (limit 1, pre-consumed for today) -> reason.
    let today = safelife_backend_rust::time::now_iso()[..10].to_string();
    consume_budget(1, &today);
    consume_budget(1, &today);
    let mut config = Config::default();
    config.google_places_api_key = Some("dummy-key".into());
    config.places_daily_budget = Some("1".into());
    let r = predict_with_url(&state(config), 30.001, 40.001, &base).await;
    assert_eq!(r.reason, Some("places-budget-exhausted"));
    assert!(r.places.is_empty());
}

#[tokio::test]
async fn overpass_stub_annotate_cache_and_failure() {
    let overpass = Router::new().route(
        "/api/interpreter",
        get(|| async {
            axum::Json(json!({"elements":[
                {"type":"node","id":1,"lat":11.112,"lon":22.222,
                 "tags":{"amenity":"police","name":"PS","opening_hours":"24/7","phone":"1122334455"}},
                {"type":"way","id":2,"center":{"lat":11.120,"lon":22.230},
                 "tags":{"amenity":"hospital","name":"H"}}
            ]}))
        }),
    );
    let base = stub(overpass).await;
    let mirror = format!("{base}/api/interpreter");
    let st = state(Config::default());
    let r = lookup_with_mirrors(&st, 11.111, 22.222, false, None, &[&mirror])
        .await
        .unwrap();
    assert_eq!(r.source, "live");
    assert!(!r.cached);
    let els = r.data["elements"].as_array().unwrap();
    assert_eq!(els[0]["openNow"], true); // 24/7 needs no tz
    assert_eq!(els[0]["distanceKm"], json!(0.11));
    assert_eq!(els[0]["safety"]["score"], 100); // 90+10 open+5 near, clamped
    assert_eq!(els[1]["openNow"], Value::Null); // no hours tag
    let station = nearest_police_station(els, 11.111, 22.222).unwrap().unwrap();
    assert_eq!(station["name"], "PS");
    assert_eq!(station["phone"], "1122334455");
    // Cached second lookup, same cell.
    let r = lookup_with_mirrors(&st, 11.1112, 22.2222, false, None, &[&mirror])
        .await
        .unwrap();
    assert_eq!(r.source, "memory");
    assert!(r.cached);

    // Every mirror fails + no stale cell -> 502.
    let failing = Router::new().route(
        "/api/interpreter",
        get(|| async { StatusCode::INTERNAL_SERVER_ERROR }),
    );
    let base = stub(failing).await;
    let mirror = format!("{base}/api/interpreter");
    let err = lookup_with_mirrors(&st, 33.333, 44.444, false, None, &[&mirror])
        .await
        .unwrap_err();
    assert_eq!(err, 502);
}

#[tokio::test]
async fn osrm_stub_race_and_no_route() {
    let ok_host = Router::new().route(
        "/route/{*rest}",
        get(|| async {
            axum::Json(json!({"code":"Ok","routes":[{"distance":500.0,"duration":360.0,
                "geometry":{"coordinates":[[20.001,10.001],[20.002,10.002]]}}]}))
        }),
    );
    let bad_host = Router::new().route("/route/{*rest}", get(|| async { StatusCode::BAD_REQUEST }));
    let ok_base = format!("{}/route", stub(ok_host).await);
    let bad_base = format!("{}/route", stub(bad_host).await);
    let st = state(Config::default());
    // One host 400s (axios throw), other answers: route wins.
    let r = get_walking_route_with_hosts(&st, 10.001, 20.001, 10.002, 20.002, &[&bad_base, &ok_base])
        .await
        .unwrap();
    assert_eq!(r["distanceM"], 500);
    assert_eq!(r["safety"]["score"], 80);
    // Both 400 -> UPSTREAM, not NO_ROUTE (axios parity).
    let err = get_walking_route_with_hosts(&st, 12.001, 22.001, 12.002, 22.002, &[&bad_base, &bad_base])
        .await
        .unwrap_err();
    assert_eq!(err, RouteError::Upstream);
    // 2xx NoRoute from every host -> NO_ROUTE.
    let nr_host = Router::new().route(
        "/route/{*rest}",
        get(|| async { axum::Json(json!({"code":"NoRoute","routes":[]})) }),
    );
    let nr_base = format!("{}/route", stub(nr_host).await);
    let err = get_walking_route_with_hosts(&st, 13.001, 23.001, 13.002, 23.002, &[&nr_base, &nr_base])
        .await
        .unwrap_err();
    assert_eq!(err, RouteError::NoRoute);
}
