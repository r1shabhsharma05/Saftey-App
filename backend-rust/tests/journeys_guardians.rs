//! Journeys/guardians unit: pure-logic tests pinned to Node-produced
//! literals (services run under node v24, 2026-12-20) + dummy-env
//! HTTP probes through the full router with a stub Supabase Auth/REST
//! (no real SMS/Telegram/QStash: those envs stay unset).

use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::routing::get;
use axum::Router;
use serde_json::{json, Value};
use tower::ServiceExt;

use safelife_backend_rust::config::Config;
use safelife_backend_rust::routes::journeys::{escape_html, render_journey_page};
use safelife_backend_rust::routes::router;
use safelife_backend_rust::services::crypto::{hex, hmac_sha256, scrypt, sha256, unhex};
use safelife_backend_rust::services::guardian::{
    create_guardian, issue_code, set_available, verify_code,
};
use safelife_backend_rust::services::guardian_match::{rank_candidates, score_guardian, Candidate};
use safelife_backend_rust::services::journey::{
    create_journey, is_overdue, transition, CreateJourney,
};
use safelife_backend_rust::services::journey_escalation::{
    escalation_message, journey_escalation_token, should_escalate_journey,
};
use safelife_backend_rust::services::journey_view::{journey_token, verify_journey_token};
use safelife_backend_rust::services::journey_watch::{deviation_m, haversine_km, watch_status};
use safelife_backend_rust::services::local_platform::{normalize_phone, verify_code_hash};
use safelife_backend_rust::state::AppState;
use safelife_backend_rust::time::{iso_from_unix_ms, now_unix_ms};

const NOW: i64 = 1_767_225_600_000; // 2026-01-01T00:00:00Z-ish anchor

fn journey_fixture() -> Value {
    json!({
        "id": "j1", "state": "active", "ownerId": "user-1", "userName": "R",
        "origin": { "lat": 28.6, "lng": 77.2 },
        "destination": { "lat": 28.7, "lng": 77.3, "label": "Home" },
        "expectedArrivalAt": iso_from_unix_ms(NOW + 3_600_000),
        "createdAt": iso_from_unix_ms(NOW), "updatedAt": iso_from_unix_ms(NOW),
        "lat": 28.65, "lng": 77.28, "locationAt": iso_from_unix_ms(NOW),
        "lastMovedAt": iso_from_unix_ms(NOW),
        "checkIn": null, "lastOkAt": null, "lastOkReason": null,
        "escalation": { "scheduled": [], "runs": [] },
        "contacts": [], "route": [], "history": [],
    })
}

#[test]
fn crypto_matches_node_vectors() {
    assert_eq!(
        hex(&sha256(b"abc")),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    assert_eq!(
        hex(&hmac_sha256(b"key", b"journey-view:abc:123")),
        "4146f62533ba5a2404b00da126f6815e8098ca908ce8c79191be942f0345ab4b"
    );
    // crypto.scryptSync("123456", salt, 64, {N:16384,r:8,p:1})
    let derived = scrypt(
        b"123456",
        &unhex("00112233445566778899aabbccddeeff"),
        16384,
        8,
        1,
        64,
    );
    assert_eq!(
        hex(&derived),
        "420c5c75bf7dc6971b80e3f7599bcbd7b97f6f42f1d943d308085c746c34435d6ee1e8c47ac2c8b9607bc9b4b7d1cbe4217e8b4cc89c5d03050a06521d18d14f"
    );
    // Legacy salted SHA-256 code hash.
    assert!(verify_code_hash(
        "123456",
        "d4762b84c6f7199b1009cc6fc7a11c9df7d371c27facc8b4f6afb8a8230cec60",
        Some("salt123")
    ));
    assert!(!verify_code_hash("000000", "d4762b84c6f7199b1009cc6fc7a11c9df7d371c27facc8b4f6afb8a8230cec60", Some("salt123")));
}

#[test]
fn phone_normalization_matches_node() {
    assert_eq!(normalize_phone("+91 98765-43210"), "+919876543210");
    assert_eq!(normalize_phone("919876543210"), "+919876543210");
    assert_eq!(normalize_phone("9876543210"), ""); // bare 10-digit rejected
    assert_eq!(normalize_phone("09876543210"), ""); // 0-trunk rejected
    assert_eq!(normalize_phone("+1 (415) 555-0132"), "+14155550132");
    assert_eq!(normalize_phone("garbage"), "");
}

#[test]
fn journey_create_eta_window_and_transitions() {
    let base = |eta: String| CreateJourney {
        origin_lat: 28.6,
        origin_lng: 77.2,
        dest_lat: 28.7,
        dest_lng: 77.3,
        destination_label: "Home".into(),
        expected_arrival_at: eta,
        user_name: "R".into(),
        owner_id: Some("user-1".into()),
        contacts: vec![],
        route: Value::Null,
    };
    // 30 s in the past: inside the 60 s grace.
    assert!(create_journey(base(iso_from_unix_ms(NOW - 30_000)), NOW).is_ok());
    // 61 s past / >12 h future / garbage: invalid.
    for eta in [
        iso_from_unix_ms(NOW - 61_000),
        iso_from_unix_ms(NOW + 12 * 3_600_000 + 1),
        "not-a-date".to_string(),
    ] {
        assert_eq!(
            create_journey(base(eta), NOW).unwrap_err(),
            "Invalid expected arrival time"
        );
    }
    let mut j = create_journey(base(iso_from_unix_ms(NOW + 3_600_000)), NOW).unwrap();
    assert_eq!(j["state"], "active");
    assert_eq!(j["lat"], 28.6);
    transition(&mut j, "arrived", Some("traveller arrived"), NOW).unwrap();
    assert_eq!(
        transition(&mut j, "cancelled", None, NOW).unwrap_err(),
        "Illegal journey transition arrived -> cancelled"
    );
    // Overdue: active past ETA only (Node fixture).
    let mut overdue = journey_fixture();
    overdue["expectedArrivalAt"] = json!(iso_from_unix_ms(NOW - 1));
    assert!(is_overdue(&overdue, NOW));
    overdue["state"] = json!("arrived");
    assert!(!is_overdue(&overdue, NOW));
}

#[test]
fn watch_deviation_stopped_and_cooldown() {
    // Node: deviationM 2200.3111496420306, watch deviated/2200.
    let j = journey_fixture();
    assert!((deviation_m(&j) - 2200.3111496420306).abs() < 1e-6);
    let w = watch_status(&j, NOW);
    assert!(w.deviated && !w.overdue && !w.stopped);
    assert_eq!(w.deviation_m, 2200.0);
    assert_eq!(w.reason, Some("deviated"));
    assert!(w.needs_check_in);
    // On-polyline pin: deviation 0 (Node fixture).
    let mut routed = journey_fixture();
    routed["route"] = json!([
        { "lat": 28.6, "lng": 77.2 },
        { "lat": 28.65, "lng": 77.28 },
        { "lat": 28.7, "lng": 77.3 }
    ]);
    assert_eq!(deviation_m(&routed), 0.0);
    // Stopped: on-route pin, no move for 11 min, far from dest.
    let mut stopped = routed.clone();
    stopped["lat"] = json!(28.62);
    stopped["lng"] = json!(77.22);
    stopped["route"] = json!([{ "lat": 28.62, "lng": 77.22 }]);
    stopped["lastMovedAt"] = json!(iso_from_unix_ms(NOW - 11 * 60_000));
    let w = watch_status(&stopped, NOW);
    assert_eq!(w.reason, Some("stopped"));
    assert_eq!(w.stopped_for_ms, 11 * 60_000);
    // OK answer suppresses same reason for 10 min, not another reason.
    let mut ok = journey_fixture();
    ok["lastOkAt"] = json!(iso_from_unix_ms(NOW - 60_000));
    ok["lastOkReason"] = json!("deviated");
    assert!(!watch_status(&ok, NOW).needs_check_in);
    ok["expectedArrivalAt"] = json!(iso_from_unix_ms(NOW - 1));
    let w = watch_status(&ok, NOW);
    assert_eq!(w.reason, Some("overdue"));
    assert!(w.needs_check_in);
    assert!((haversine_km(28.6, 77.2, 28.7, 77.3) - 14.79402321569367).abs() < 1e-9);
}

#[test]
fn escalation_decisions() {
    let j = journey_fixture(); // deviated, not overdue
    let d = should_escalate_journey(&j, "overdue-escalate", None, NOW);
    assert!(!d.escalate && d.reason == "not-overdue"); // Node fixture
    let mut overdue = journey_fixture();
    overdue["expectedArrivalAt"] = json!(iso_from_unix_ms(NOW - 600_000));
    let d = should_escalate_journey(&overdue, "overdue-escalate", None, NOW);
    assert!(d.escalate && d.reason == "overdue"); // Node fixture
    // Arrived stands down; all-clear stands down.
    let mut arrived = overdue.clone();
    arrived["state"] = json!("arrived");
    assert_eq!(should_escalate_journey(&arrived, "overdue-escalate", None, NOW).reason, "not-active");
    let mut clear = journey_fixture();
    clear["route"] = json!([{ "lat": 28.65, "lng": 77.28 }]);
    assert_eq!(should_escalate_journey(&clear, "checkin-escalate", None, NOW).reason, "all-clear");
    // Check-in job: stale prompt stands down, live prompt escalates.
    let mut prompted = journey_fixture();
    prompted["checkIn"] = json!({
        "reason": "deviated",
        "askedAt": iso_from_unix_ms(NOW),
        "dueAt": iso_from_unix_ms(NOW + 300_000),
    });
    assert_eq!(
        should_escalate_journey(&prompted, "checkin-escalate", Some("stale"), NOW).reason,
        "stale-checkin"
    );
    let d = should_escalate_journey(
        &prompted,
        "checkin-escalate",
        Some(&iso_from_unix_ms(NOW)),
        NOW,
    );
    assert!(d.escalate && d.reason == "deviated");
    // Answered OK: needsCheckIn false -> answered-ok.
    prompted["lastOkAt"] = json!(iso_from_unix_ms(NOW - 1000));
    prompted["lastOkReason"] = json!("deviated");
    assert_eq!(
        should_escalate_journey(&prompted, "checkin-escalate", Some(&iso_from_unix_ms(NOW)), NOW)
            .reason,
        "answered-ok"
    );
    // Message fixture from Node.
    assert_eq!(
        escalation_message(&journey_fixture(), "overdue", None),
        "SafeLife: R has not checked in — trip to Home is overdue. Last location: 28.65, 77.28 at 2026-01-01T00:00:00.000Z. Open the last pin: https://maps.google.com/?q=28.65,77.28"
            .replace("2026-01-01T00:00:00.000Z", &iso_from_unix_ms(NOW))
    );
}

#[test]
fn view_token_round_trip_and_domain_separation() {
    let token = journey_token(Some("s3cret"), "j1", NOW + 86_400_000).unwrap();
    assert!(token.starts_with(&format!("{}.", NOW + 86_400_000)));
    // Expired token (minted in the past) never verifies.
    let expired = journey_token(Some("s3cret"), "j1", 1_000).unwrap();
    assert!(!verify_journey_token(Some("s3cret"), "j1", &expired));
    // No secret: no mint, no verify.
    assert!(journey_token(None, "j1", NOW).is_none());
    assert!(!verify_journey_token(None, "j1", &token));
    // Escalation token cannot open the view (domain separation).
    let esc = journey_escalation_token(Some("s3cret"), "j1", "overdue-escalate", now_unix_ms() + 3_600_000).unwrap();
    assert!(!verify_journey_token(Some("s3cret"), "j1", &esc));
}

#[test]
fn view_html_escaping() {
    assert_eq!(
        escape_html("<b>&\"x\"</b>"),
        "&lt;b&gt;&amp;&quot;x&quot;&lt;/b&gt;"
    );
    let mut j = journey_fixture();
    j["destination"]["label"] = json!("<script>alert(1)</script>");
    let page = render_journey_page(&j, NOW);
    assert!(page.contains("&lt;script&gt;alert(1)&lt;/script&gt;"));
    assert!(!page.contains("<script>alert"));
    assert!(page.contains("SafeLife live journey"));
}

#[test]
fn guardian_code_lifecycle() {
    let mut g = create_guardian("user-1", "G", "+919876543210", "family", NOW).unwrap();
    assert_eq!(g["state"], "pending");
    // Availability gate while pending.
    assert_eq!(
        set_available(&mut g, true, NOW).unwrap_err(),
        "Guardian must be verified before going available"
    );
    let code = issue_code(&mut g, NOW).unwrap();
    assert_eq!(code.len(), 6);
    // Wrong guesses count; message carries attempts left.
    let wrong = if code == "000000" { "111111" } else { "000000" };
    assert_eq!(
        verify_code(&mut g, wrong, NOW).unwrap_err(),
        "Invalid verification code (4 attempts left)"
    );
    // Correct code verifies and clears.
    verify_code(&mut g, &code, NOW).unwrap();
    assert_eq!(g["state"], "verified");
    assert!(g["verification"].is_null());
    set_available(&mut g, true, NOW).unwrap();

    // Five wrong guesses kill the code.
    let mut g2 = create_guardian("user-1", "G", "+919876543211", "friend", NOW).unwrap();
    let code2 = issue_code(&mut g2, NOW).unwrap();
    let wrong2 = if code2 == "000000" { "111111" } else { "000000" };
    for _ in 0..4 {
        let _ = verify_code(&mut g2, wrong2, NOW);
    }
    assert_eq!(
        verify_code(&mut g2, wrong2, NOW).unwrap_err(),
        "Too many attempts — request a new code"
    );
    assert_eq!(
        verify_code(&mut g2, &code2, NOW).unwrap_err(),
        "No verification code pending"
    );
    // Expired code clears.
    let code3 = issue_code(&mut g2, NOW).unwrap();
    assert_eq!(
        verify_code(&mut g2, &code3, NOW + 10 * 60_000).unwrap_err(),
        "Verification code expired — request a new code"
    );
    // 3/hour cap (g2 issued at NOW twice + once more, 4th refused).
    let _ = issue_code(&mut g2, NOW);
    assert!(issue_code(&mut g2, NOW).is_err());
}

#[test]
fn guardian_ranking_matches_node_fixture() {
    assert_eq!(score_guardian(0.5, 2.0), 0.75);
    assert_eq!(score_guardian(3.0, 2.0), 0.0);
    assert_eq!(score_guardian(1.26, 2.0), 0.37);
    let cand = |id: &str, state: &str, available: bool, lat: f64, lng: f64, age_ms: i64| Candidate {
        guardian: json!({ "id": id, "name": id, "role": "family", "state": state, "available": available }),
        lat: json!(lat),
        lng: json!(lng),
        updated_at: json!(iso_from_unix_ms(NOW - age_ms)),
        distance_km: None,
    };
    let ranked = rank_candidates(
        vec![
            cand("g1", "verified", true, 28.61, 77.21, 0),
            cand("g2", "verified", true, 28.65, 77.25, 0), // ~6.8 km: outside 5
            cand("g3", "pending", true, 28.6, 77.2, 0),
            cand("g4", "verified", false, 28.6, 77.2, 0), // off duty
            cand("g5", "verified", true, 28.6, 77.2, 11 * 60_000), // stale pin
        ],
        28.6,
        77.2,
        5.0,
        NOW,
    )
    .unwrap();
    // Node fixture: only g1, coarsened 1.5 km, score 0.7.
    assert_eq!(ranked.len(), 1);
    assert_eq!(ranked[0]["id"], "g1");
    assert_eq!(ranked[0]["distanceKm"], 1.5);
    assert_eq!(ranked[0]["score"], 0.7);
    assert!(ranked[0].get("lat").is_none());
}

// --- HTTP probes (dummy env, stub Supabase) ---

async fn stub_state() -> AppState {
    let stub = Router::new()
        .route(
            "/auth/v1/user",
            get(|headers: axum::http::HeaderMap| async move {
                let auth = headers
                    .get("authorization")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_string();
                let id = if auth.contains("tok2") { "user-2" } else { "user-1" };
                axum::Json(json!({ "id": id, "email": "u@example.com" }))
            }),
        )
        .route(
            "/rest/v1/{table}",
            get(|| async { "[]" })
                .post(|| async { (StatusCode::CREATED, "") })
                .patch(|| async { "[{}]" }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, stub).await.unwrap() });
    let mut config = Config::default();
    config.supabase_url = Some(format!("http://{addr}"));
    config.supabase_anon_key = Some("dummy-anon".into());
    config.supabase_service_role_key = Some("dummy-service".into());
    config.api_secret = Some("test-secret".into());
    config.public_base_url = Some("https://example.test".into());
    // SMS / Telegram / WhatsApp / push / QStash / Turnstile: unset.
    AppState::new(config)
}

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<Value>,
    ip: &str,
) -> (StatusCode, axum::http::HeaderMap, Value, String) {
    let mut req = Request::builder()
        .method(method)
        .uri(path)
        .header("x-forwarded-for", ip);
    if let Some(token) = token {
        req = req.header("authorization", format!("Bearer {token}"));
    }
    let req = match body {
        Some(body) => req
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap(),
        None => req.body(Body::empty()).unwrap(),
    };
    let res = app.clone().oneshot(req).await.unwrap();
    let status = res.status();
    let headers = res.headers().clone();
    let bytes = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
    let text = String::from_utf8_lossy(&bytes).into_owned();
    let json = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    (status, headers, json, text)
}

#[tokio::test]
async fn http_probes_dummy_env() {
    let state = stub_state().await;
    let app = router(state.clone());
    let ip = "203.0.113.7";

    // Auth-guarded endpoints: 401 Node shape without a token.
    for (method, path) in [
        ("POST", "/journeys"),
        ("GET", "/journey/x"),
        ("POST", "/journey/x/location"),
        ("POST", "/journey/x/arrived"),
        ("POST", "/journey/x/cancel"),
        ("POST", "/journey/x/checkin"),
        ("POST", "/guardians"),
        ("POST", "/guardians/x/request-code"),
        ("POST", "/guardians/x/verify"),
        ("POST", "/guardians/x/availability"),
        ("POST", "/guardians/x/location"),
        ("GET", "/guardians/nearby"),
        ("GET", "/guardians/x/alerts"),
        ("GET", "/guardian/x"),
    ] {
        let (status, _, json, _) = call(&app, method, path, None, Some(json!({})), ip).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {path}");
        assert_eq!(json, json!({ "success": false, "error": "Unauthorized" }), "{method} {path}");
    }
    // Token-gated / callback endpoints without credentials.
    let (status, _, json, _) = call(&app, "GET", "/journey/x/view", None, None, ip).await;
    assert_eq!((status, &json["error"]), (StatusCode::UNAUTHORIZED, &json!("Invalid or missing view token")));
    let (status, _, _json, _) = call(&app, "GET", "/journey/x/location", None, None, ip).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _, json, _) =
        call(&app, "POST", "/journey-escalate", None, Some(json!({})), ip).await;
    assert_eq!((status, &json["error"]), (StatusCode::BAD_REQUEST, &json!("Invalid journey escalation job")));
    let (status, _, json, _) = call(
        &app,
        "POST",
        "/journey-escalate",
        None,
        Some(json!({ "journeyId": "x", "kind": "overdue-escalate", "token": "bad" })),
        ip,
    )
    .await;
    assert_eq!((status, &json["error"]), (StatusCode::UNAUTHORIZED, &json!("Invalid escalation token")));

    // Journey validation errors match Node.
    let eta = iso_from_unix_ms(now_unix_ms() + 3_600_000);
    let (status, _, json, _) = call(
        &app, "POST", "/journeys", Some("tok1"),
        Some(json!({ "originLat": 999, "originLng": 77.2, "destLat": 28.7, "destLng": 77.3,
                     "destinationLabel": "Home", "expectedArrivalAt": eta })),
        ip,
    ).await;
    assert_eq!((status, &json["error"]), (StatusCode::BAD_REQUEST, &json!("Invalid journey coordinates")));
    let (status, _, json, _) = call(
        &app, "POST", "/journeys", Some("tok1"),
        Some(json!({ "originLat": 28.6, "originLng": 77.2, "destLat": 28.7, "destLng": 77.3,
                     "destinationLabel": "  ", "expectedArrivalAt": eta })),
        ip,
    ).await;
    assert_eq!(json["error"], "Invalid destination label");
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _, json, _) = call(
        &app, "POST", "/journeys", Some("tok1"),
        Some(json!({ "originLat": 28.6, "originLng": 77.2, "destLat": 28.7, "destLng": 77.3,
                     "destinationLabel": "Home", "expectedArrivalAt": "2020-01-01T00:00:00Z" })),
        ip,
    ).await;
    assert_eq!(json["error"], "Invalid expected arrival time");
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (_, _, json, _) = call(
        &app, "POST", "/journeys", Some("tok1"),
        Some(json!({ "originLat": 28.6, "originLng": 77.2, "destLat": 28.7, "destLng": 77.3,
                     "destinationLabel": "Home", "expectedArrivalAt": eta, "route": "nope" })),
        ip,
    ).await;
    assert_eq!(json["error"], "Invalid journey route");

    // Create (label needs escaping; body contact dropped: not stored).
    let (status, _, json, _) = call(
        &app, "POST", "/journeys", Some("tok1"),
        Some(json!({ "originLat": 28.6, "originLng": 77.2, "destLat": 28.7, "destLng": 77.3,
                     "destinationLabel": "<b>Home</b>", "expectedArrivalAt": eta,
                     "userName": "R",
                     "contacts": [{ "phone": "+919876543210" }] })),
        ip,
    ).await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["success"], true);
    assert_eq!(json["journey"]["state"], "active");
    assert_eq!(json["journey"]["watch"]["status"], "ok");
    assert!(json["journey"]["checkIn"].is_null());
    assert!(json["journey"].get("contacts").is_none());
    // QStash unconfigured: honest queued:false.
    assert_eq!(json["scheduled"][0]["queued"], false);
    assert_eq!(json["scheduled"][0]["reason"], "not-configured");
    assert_eq!(json["scheduled"][0]["kind"], "overdue-escalate");
    let journey_id = json["journey"]["id"].as_str().unwrap().to_string();
    let view_url = json["viewUrl"].as_str().unwrap().to_string();
    let view_token = view_url.split("token=").nth(1).unwrap().to_string();

    // Owner read, foreign 403, unknown 404.
    let (status, _, json, _) =
        call(&app, "GET", &format!("/journey/{journey_id}"), Some("tok1"), None, ip).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["journey"]["id"], journey_id);
    let (status, _, json, _) =
        call(&app, "GET", &format!("/journey/{journey_id}"), Some("tok2"), None, ip).await;
    assert_eq!((status, &json["error"]), (StatusCode::FORBIDDEN, &json!("Forbidden")));
    let (status, _, json, _) =
        call(&app, "GET", "/journey/nope", Some("tok1"), None, ip).await;
    assert_eq!((status, &json["error"]), (StatusCode::NOT_FOUND, &json!("Journey not found")));

    // Deviated location post asks a check-in; OK answer clears it.
    let (status, _, json, _) = call(
        &app, "POST", &format!("/journey/{journey_id}/location"), Some("tok1"),
        Some(json!({ "lat": 28.65, "lng": 77.28 })), ip,
    ).await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["journey"]["watch"]["status"], "deviated");
    assert_eq!(json["journey"]["checkIn"]["reason"], "deviated");
    let (status, _, json, _) = call(
        &app, "POST", &format!("/journey/{journey_id}/checkin"), Some("tok1"),
        Some(json!({ "ok": "yes" })), ip,
    ).await;
    assert_eq!((status, &json["error"]), (StatusCode::BAD_REQUEST, &json!("Invalid check-in answer")));
    let (status, _, json, _) = call(
        &app, "POST", &format!("/journey/{journey_id}/checkin"), Some("tok1"),
        Some(json!({ "ok": true })), ip,
    ).await;
    assert_eq!(status, StatusCode::OK);
    assert!(json["journey"]["checkIn"].is_null());
    // No pending prompt now: 409.
    let (status, _, json, _) = call(
        &app, "POST", &format!("/journey/{journey_id}/checkin"), Some("tok1"),
        Some(json!({ "ok": false })), ip,
    ).await;
    assert_eq!((status, &json["error"]), (StatusCode::CONFLICT, &json!("No check-in pending")));

    // Contacts view: HTML + own CSP (no form-action), label escaped.
    let (status, headers, _, text) = call(
        &app, "GET", &format!("/journey/{journey_id}/view?token={view_token}"),
        None, None, ip,
    ).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        headers.get("content-security-policy").unwrap().to_str().unwrap(),
        "default-src 'none'; style-src 'unsafe-inline'; frame-src https://www.openstreetmap.org; base-uri 'none'"
    );
    assert_eq!(headers.get("referrer-policy").unwrap().to_str().unwrap(), "no-referrer");
    assert!(text.contains("&lt;b&gt;Home&lt;/b&gt;"), "{text}");
    assert!(text.contains("28.65, 77.28"));
    let (status, _, json, _) = call(
        &app, "GET", &format!("/journey/{journey_id}/location?token={view_token}"),
        None, None, ip,
    ).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["journeyId"], journey_id);
    assert_eq!(json["lat"], 28.65);
    assert_eq!(json["watch"]["status"], "deviated");

    // Arrived ends it: view 410, second arrive 409, location 409.
    let (status, _, json, _) = call(
        &app, "POST", &format!("/journey/{journey_id}/arrived"), Some("tok1"),
        Some(json!({})), ip,
    ).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["journey"]["state"], "arrived");
    let (status, _, json, _) = call(
        &app, "GET", &format!("/journey/{journey_id}/view?token={view_token}"),
        None, None, ip,
    ).await;
    assert_eq!((status, &json["error"]), (StatusCode::GONE, &json!("This journey has ended")));
    let (status, _, json, _) = call(
        &app, "POST", &format!("/journey/{journey_id}/cancel"), Some("tok1"),
        Some(json!({})), ip,
    ).await;
    assert_eq!((status, &json["error"]), (StatusCode::CONFLICT, &json!("Journey is not active")));

    // Overdue journey + escalation callback: fan-out honestly fails
    // (no channel configured), redelivery stands down already-ran.
    let past_eta = iso_from_unix_ms(now_unix_ms() - 30_000);
    let (_, _, json, _) = call(
        &app, "POST", "/journeys", Some("tok1"),
        Some(json!({ "originLat": 28.6, "originLng": 77.2, "destLat": 28.7, "destLng": 77.3,
                     "destinationLabel": "Home", "expectedArrivalAt": past_eta })),
        ip,
    ).await;
    let overdue_id = json["journey"]["id"].as_str().unwrap().to_string();
    assert_eq!(json["journey"]["overdue"], true);
    let token = journey_escalation_token(
        Some("test-secret"), &overdue_id, "overdue-escalate", now_unix_ms() + 3_600_000,
    ).unwrap();
    let job = json!({ "journeyId": overdue_id, "kind": "overdue-escalate", "token": token });
    let (status, _, json, _) =
        call(&app, "POST", "/journey-escalate", None, Some(job.clone()), ip).await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["reason"], "overdue");
    assert_eq!(json["sent"], 0);
    assert_eq!(json["failed"], 4); // telegram+sms+whatsapp+push all unconfigured
    assert_eq!(json["escalation"]["runs"][0]["receipts"][0]["channel"], "telegram");
    let (status, _, json, _) =
        call(&app, "POST", "/journey-escalate", None, Some(job), ip).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["ignored"], true);
    assert_eq!(json["reason"], "already-ran");

    // Guardians: register, dedupe, foreign-phone generic 400.
    let (status, _, json, _) = call(
        &app, "POST", "/guardians", Some("tok1"),
        Some(json!({ "name": "G One", "phone": "+91 98765 43210", "role": "family" })), ip,
    ).await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["guardian"]["state"], "pending");
    assert_eq!(json["guardian"]["phone"], "+919876543210");
    assert!(json["guardian"].get("verification").is_none());
    let guardian_id = json["guardian"]["id"].as_str().unwrap().to_string();
    let (status, _, json, _) = call(
        &app, "POST", "/guardians", Some("tok1"),
        Some(json!({ "name": "G Renamed", "phone": "919876543210", "role": "friend" })), ip,
    ).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["guardian"]["id"], guardian_id);
    assert_eq!(json["guardian"]["name"], "G Renamed");
    let (status, _, json, _) = call(
        &app, "POST", "/guardians", Some("tok2"),
        Some(json!({ "name": "Claim", "phone": "+919876543210", "role": "family" })), ip,
    ).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        json["error"],
        "Could not register this guardian — please check the details and try again"
    );
    for (body, error) in [
        (json!({ "name": "", "phone": "+919876543210", "role": "family" }), "Invalid guardian name"),
        (json!({ "name": "G", "phone": "9876543210", "role": "family" }), "Invalid phone number"),
        (json!({ "name": "G", "phone": "+919876543299", "role": "boss" }), "Invalid guardian role"),
    ] {
        let (status, _, json, _) = call(&app, "POST", "/guardians", Some("tok1"), Some(body), ip).await;
        assert_eq!((status, &json["error"]), (StatusCode::BAD_REQUEST, &json!(error)));
    }

    // request-code: SMS unconfigured -> honest 503, no code issued.
    let (status, headers, json, _) = call(
        &app, "POST", &format!("/guardians/{guardian_id}/request-code"), Some("tok1"),
        Some(json!({})), ip,
    ).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(json["sent"], false);
    assert_eq!(json["reason"], "channel-not-configured");
    // phone-code limiter is first: its draft-7 headers ride along.
    assert!(headers.get("ratelimit").unwrap().to_str().unwrap().starts_with("limit=5"));

    // Pending gates.
    let (status, _, json, _) = call(
        &app, "POST", &format!("/guardians/{guardian_id}/availability"), Some("tok1"),
        Some(json!({ "available": true })), ip,
    ).await;
    assert_eq!(
        (status, &json["error"]),
        (StatusCode::CONFLICT, &json!("Guardian must be verified before going available"))
    );
    let (status, _, json, _) = call(
        &app, "POST", &format!("/guardians/{guardian_id}/location"), Some("tok1"),
        Some(json!({ "lat": 28.6, "lng": 77.2 })), ip,
    ).await;
    assert_eq!(
        (status, &json["error"]),
        (StatusCode::CONFLICT, &json!("Guardian must be verified before sharing location"))
    );
    let (status, _, json, _) = call(
        &app, "POST", &format!("/guardians/{guardian_id}/verify"), Some("tok1"),
        Some(json!({ "code": "12" })), ip,
    ).await;
    assert_eq!((status, &json["error"]), (StatusCode::BAD_REQUEST, &json!("Invalid verification code")));

    // Issue a code through the service (SMS path is 503-blocked),
    // then verify over HTTP: wrong generic, right verifies.
    let mut stored = safelife_backend_rust::services::guardian_store::get(&state, &guardian_id)
        .await
        .unwrap();
    let code = issue_code(&mut stored, now_unix_ms()).unwrap();
    safelife_backend_rust::services::guardian_store::save(&state, &stored);
    let wrong = if code == "000000" { "111111" } else { "000000" };
    let (status, _, json, _) = call(
        &app, "POST", &format!("/guardians/{guardian_id}/verify"), Some("tok1"),
        Some(json!({ "code": wrong })), ip,
    ).await;
    assert_eq!((status, &json["error"]), (StatusCode::BAD_REQUEST, &json!("Invalid or expired code")));
    let (status, _, json, _) = call(
        &app, "POST", &format!("/guardians/{guardian_id}/verify"), Some("tok1"),
        Some(json!({ "code": code })), ip,
    ).await;
    assert_eq!(status, StatusCode::OK, "{json}");
    assert_eq!(json["guardian"]["state"], "verified");
    // Verified: request-code 409, availability + location open.
    let (status, _, json, _) = call(
        &app, "POST", &format!("/guardians/{guardian_id}/request-code"), Some("tok1"),
        Some(json!({})), ip,
    ).await;
    assert_eq!((status, &json["error"]), (StatusCode::CONFLICT, &json!("Guardian is already verified")));
    let (status, _, json, _) = call(
        &app, "POST", &format!("/guardians/{guardian_id}/availability"), Some("tok1"),
        Some(json!({ "available": true })), ip,
    ).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["guardian"]["available"], true);
    let (status, _, json, _) = call(
        &app, "POST", &format!("/guardians/{guardian_id}/location"), Some("tok1"),
        Some(json!({ "lat": 28.61, "lng": 77.21 })), ip,
    ).await;
    assert_eq!(status, StatusCode::OK);
    assert!(json["locationUpdatedAt"].is_string());
    assert!(json["guardian"].get("lat").is_none());

    // Nearby anchoring (M-05): client coords never anchor.
    let (status, _, json, _) = call(
        &app, "GET", "/guardians/nearby?lat=28.6&lng=77.2", Some("tok1"), None, ip,
    ).await;
    assert_eq!(
        (status, &json["error"]),
        (StatusCode::BAD_REQUEST, &json!("An active SOS alert is required — pass alertId"))
    );
    let (status, _, json, _) = call(
        &app, "GET", "/guardians/nearby?alertId=nope&radiusKm=99&limit=0", Some("tok1"), None, ip,
    ).await;
    assert_eq!(
        (status, &json["error"]),
        (StatusCode::NOT_FOUND, &json!("Alert not found or not active"))
    );

    // My alerts (none) + guardian read ownership.
    let (status, _, json, _) = call(
        &app, "GET", &format!("/guardians/{guardian_id}/alerts"), Some("tok1"), None, ip,
    ).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["alerts"], json!([]));
    assert_eq!(json["limit"], 20);
    let (status, _, json, _) =
        call(&app, "GET", &format!("/guardian/{guardian_id}"), Some("tok2"), None, ip).await;
    assert_eq!((status, &json["error"]), (StatusCode::FORBIDDEN, &json!("Forbidden")));
    let (status, _, json, _) =
        call(&app, "GET", "/guardian/nope", Some("tok1"), None, ip).await;
    assert_eq!((status, &json["error"]), (StatusCode::NOT_FOUND, &json!("Guardian not found")));
}
