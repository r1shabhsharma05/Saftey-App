//! Alerts unit probes: Node shapes for auth/validation/callbacks,
//! view page HTML+CSP, ACK counting, escalation skip, retry
//! single-use, stored-contacts filtering, dedup. Dummy env only —
//! every external channel is unconfigured and fails safe; Supabase
//! is a local fake HTTP server (auth + PostgREST shapes).

use std::io::{Read, Write};
use std::net::TcpListener;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::Router;
use serde_json::{json, Value};
use tower::ServiceExt;

use safelife_backend_rust::config::Config;
use safelife_backend_rust::routes::router;
use safelife_backend_rust::services::alert_lifecycle::{ack_key_for, create_alert, transition};
use safelife_backend_rust::services::alert_view::view_token;
use safelife_backend_rust::services::delivery::retry_token;
use safelife_backend_rust::services::escalation::escalation_token;
use safelife_backend_rust::services::{alert_store, set_field};
use safelife_backend_rust::state::AppState;

// --- fake Supabase: /auth/v1/user + PostgREST reads/writes ---
fn fake_supabase() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            std::thread::spawn(move || {
                let mut buf = [0u8; 16384];
                let n = stream.read(&mut buf).unwrap_or(0);
                let text = String::from_utf8_lossy(&buf[..n]).into_owned();
                let first = text.lines().next().unwrap_or("").to_string();
                let body = if first.contains("/auth/v1/user") {
                    // Bearer <user-id> -> that user (test isolation).
                    let user = text
                        .lines()
                        .find(|l| l.to_ascii_lowercase().starts_with("authorization:"))
                        .and_then(|l| l.split("Bearer ").nth(1))
                        .map(|s| s.trim().to_string())
                        .unwrap_or_else(|| "user-1".into());
                    json!({ "id": user, "email": "a@b.c" }).to_string()
                } else if first.contains("/rest/v1/profiles") {
                    json!([{ "id": "x", "date_of_birth": "2000-01-01" }]).to_string()
                } else if first.contains("/rest/v1/emergency_contacts") {
                    json!([{ "phone": "+919876543210" }]).to_string()
                } else if first.contains("/rest/v1/guardians") && first.contains("guardian-1") {
                    json!([{
                        "id": "guardian-1", "user_id": "guardian-user", "name": "G",
                        "phone": "+919876543211", "role": "guardian",
                        "state": "verified", "available": true
                    }])
                    .to_string()
                } else {
                    "[]".to_string()
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            });
        }
    });
    format!("http://{addr}")
}

fn dummy_config() -> Config {
    Config {
        supabase_url: Some(fake_supabase()),
        supabase_anon_key: Some("dummy-anon".into()),
        supabase_service_role_key: Some("dummy-service".into()),
        api_secret: Some("dummy-secret".into()),
        ..Config::default()
    }
}

fn app_with(config: Config) -> (AppState, Router) {
    let state = AppState::new(config);
    let app = router(state.clone());
    (state, app)
}

async fn call(
    app: Router,
    method: &str,
    path: &str,
    ip: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (StatusCode, axum::http::HeaderMap, Value, String) {
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header("x-forwarded-for", ip);
    if let Some(t) = token {
        builder = builder.header("authorization", format!("Bearer {t}"));
    }
    let req = match body {
        Some(b) => builder
            .header("content-type", "application/json")
            .body(Body::from(b.to_string()))
            .unwrap(),
        None => builder.body(Body::empty()).unwrap(),
    };
    let res = app.oneshot(req).await.unwrap();
    let status = res.status();
    let headers = res.headers().clone();
    let bytes = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
    let text = String::from_utf8_lossy(&bytes).into_owned();
    let json = serde_json::from_str(&text).unwrap_or(Value::Null);
    (status, headers, json, text)
}

#[tokio::test]
async fn unauthenticated_shapes() {
    let (_s, app) = app_with(Config::default());
    for (method, path) in [
        ("POST", "/alert"),
        ("POST", "/battery-alert"),
        ("GET", "/alert/abc"),
        ("POST", "/alert/abc/close"),
        ("POST", "/alert/abc/message"),
        ("POST", "/location-update"),
    ] {
        let (status, _h, json, _) = call(
            app.clone(),
            method,
            path,
            "10.0.0.1",
            None,
            Some(json!({ "lat": 999, "lng": 0 })),
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {path}");
        assert_eq!(json, json!({ "success": false, "error": "Unauthorized" }));
    }
    // SOS limiter headers ride the 401 (limiter runs before auth).
    let (_st, headers, _j, _) = call(app, "POST", "/alert", "10.0.0.2", None, Some(json!({}))).await;
    assert_eq!(headers["ratelimit-policy"], "30;w=900");
}

#[tokio::test]
async fn test_alert_gate_order() {
    // Disabled: 404 before auth. Enabled: auth 401.
    let (_s, app) = app_with(Config::default());
    let (status, _h, json, _) = call(app, "POST", "/test-alert", "10.0.1.1", None, Some(json!({}))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json, json!({ "success": false, "error": "Not found" }));

    let (_s, app) = app_with(Config {
        enable_test_alert: Some("1".into()),
        ..Config::default()
    });
    let (status, headers, json, _) =
        call(app, "POST", "/test-alert", "10.0.1.2", None, Some(json!({}))).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "Unauthorized");
    assert_eq!(headers["ratelimit-policy"], "10;w=3600");
}

#[tokio::test]
async fn callback_validation_and_token_shapes() {
    let (_s, app) = app_with(dummy_config());
    let (status, _h, json, _) =
        call(app.clone(), "POST", "/escalate", "10.0.2.1", None, Some(json!({}))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Invalid escalation job");

    let (status, _h, json, _) = call(
        app.clone(),
        "POST",
        "/escalate",
        "10.0.2.1",
        None,
        Some(json!({ "alertId": "x", "step": 1, "token": "bad" })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "Invalid escalation token");

    let (status, _h, json, _) = call(
        app.clone(),
        "POST",
        "/delivery-retry",
        "10.0.2.1",
        None,
        Some(json!({ "alertId": "x", "attempt": 9 })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Invalid retry job");

    let (status, _h, json, _) = call(
        app,
        "POST",
        "/delivery-retry",
        "10.0.2.1",
        None,
        Some(json!({ "alertId": "x", "attempt": 1, "token": "bad" })),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "Invalid retry token");
}

fn seeded_delivered(state: &AppState, owner: &str) -> Value {
    let mut alert = create_alert(1, 28.6139, 77.209, Some(owner), None);
    set_field(&mut alert, "contactKeys", json!([ack_key_for("+919876543210", "")]));
    set_field(&mut alert, "sosMessage", json!("SOS text"));
    set_field(
        &mut alert,
        "sosContacts",
        json!([{ "name": "Mom", "phone": "+919876543210", "pushToken": "" }]),
    );
    set_field(
        &mut alert,
        "delivery",
        json!([{ "channel": "telegram", "state": "delivered", "sent": 1, "failed": 0, "attempts": 1 }]),
    );
    transition(&mut alert, "dispatching", None).unwrap();
    transition(&mut alert, "delivered", None).unwrap();
    alert_store::save(state, &alert);
    alert
}

#[tokio::test]
async fn view_page_html_csp_and_escaping() {
    let (state, app) = app_with(dummy_config());
    let alert = seeded_delivered(&state, "view-owner");
    let id = alert["id"].as_str().unwrap().to_string();
    let token = view_token(&state, &id).unwrap();

    // No token: 401 JSON, and NO CSP (view path skips API CSP).
    let (status, headers, json, _) =
        call(app.clone(), "GET", &format!("/alert/{id}/view"), "10.0.3.1", None, None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "Invalid or missing view token");
    assert!(!headers.contains_key("content-security-policy"));

    let (status, headers, _j, text) = call(
        app.clone(),
        "GET",
        &format!("/alert/{id}/view?token={token}"),
        "10.0.3.1",
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        headers["content-security-policy"],
        "default-src 'none'; style-src 'unsafe-inline'; frame-src https://www.openstreetmap.org; form-action 'self'; base-uri 'none'"
    );
    assert_eq!(headers["referrer-policy"], "no-referrer");
    assert!(headers["content-type"].to_str().unwrap().starts_with("text/html"));
    assert!(text.contains("SafeLife live alert"));
    assert!(text.contains("28.6139, 77.209"));
    assert!(text.contains("openstreetmap.org/export/embed.html"));
    assert!(text.contains("I received this alert"));

    // Location JSON twin.
    let (status, _h, json, _) = call(
        app.clone(),
        "GET",
        &format!("/alert/{id}/location?token={token}"),
        "10.0.3.1",
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["lat"], 28.6139);
    assert_eq!(json["state"], "delivered");

    // Escaping: hostile state string is escaped, never raw.
    let mut evil = seeded_delivered(&state, "view-owner");
    set_field(&mut evil, "state", json!("<script>alert(1)</script>"));
    alert_store::save(&state, &evil);
    let evil_id = evil["id"].as_str().unwrap();
    let evil_token = view_token(&state, evil_id).unwrap();
    let (_s, _h, _j, text) = call(
        app,
        "GET",
        &format!("/alert/{evil_id}/view?token={evil_token}"),
        "10.0.3.2",
        None,
        None,
    )
    .await;
    assert!(!text.contains("<script>alert(1)</script>"));
    assert!(text.contains("&lt;script&gt;"));
}

#[tokio::test]
async fn ack_via_view_token_and_unknown_contact() {
    let (state, app) = app_with(dummy_config());
    let alert = seeded_delivered(&state, "ack-owner");
    let id = alert["id"].as_str().unwrap().to_string();
    let token = view_token(&state, &id).unwrap();

    // Unknown contact identifier: rejected 400.
    let (status, _h, json, _) = call(
        app.clone(),
        "POST",
        &format!("/alert/{id}/ack?token={token}"),
        "10.0.4.1",
        None,
        Some(json!({ "contact": "+919999999999" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(json["error"].as_str().unwrap().starts_with("Unknown contact"));

    // Bound contact counts; state delivered -> acked.
    let (status, _h, json, _) = call(
        app.clone(),
        "POST",
        &format!("/alert/{id}/ack?token={token}"),
        "10.0.4.1",
        None,
        Some(json!({ "contact": "+919876543210" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["ackCount"], 1);
    assert_eq!(json["acked"], true);
    assert_eq!(json["state"], "acked");

    // Repeat: not new.
    let (_s, _h, json, _) = call(
        app.clone(),
        "POST",
        &format!("/alert/{id}/ack?token={token}"),
        "10.0.4.1",
        None,
        Some(json!({ "contact": "+919876543210" })),
    )
    .await;
    assert_eq!(json["acked"], false);
    assert_eq!(json["ackCount"], 1);

    // Form post redirects back to the view page.
    let req = Request::builder()
        .method("POST")
        .uri(format!("/alert/{id}/ack?token={token}"))
        .header("x-forwarded-for", "10.0.4.2")
        .header("content-type", "application/x-www-form-urlencoded")
        .body(Body::from("contact="))
        .unwrap();
    let res = app.oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::SEE_OTHER);
    assert_eq!(
        res.headers()["location"],
        format!("/alert/{id}/view?token={token}").as_str()
    );
}

#[tokio::test]
async fn escalate_voice_step_skipped_and_idempotent() {
    let (state, app) = app_with(dummy_config());
    let alert = seeded_delivered(&state, "esc-owner");
    let id = alert["id"].as_str().unwrap().to_string();
    let token = escalation_token(&state, &id, 3).unwrap();
    let body = json!({ "alertId": id, "step": 3, "token": token });

    let (status, _h, json, _) =
        call(app.clone(), "POST", "/escalate", "10.0.5.1", None, Some(body.clone())).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["escalation"]["runs"][0]["action"], "voice-call");
    assert!(json["escalation"]["runs"][0]["note"]
        .as_str()
        .unwrap()
        .contains("skipped"));

    // Redelivery: ignored, no re-fire.
    let (status, _h, json, _) =
        call(app, "POST", "/escalate", "10.0.5.1", None, Some(body)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["ignored"], true);
}

#[tokio::test]
async fn delivery_retry_failed_alert_and_single_use() {
    let (state, app) = app_with(dummy_config());
    let mut alert = create_alert(0, 28.6, 77.2, Some("retry-owner"), None);
    set_field(&mut alert, "sosMessage", json!("SOS text"));
    set_field(&mut alert, "sosContacts", json!([]));
    transition(&mut alert, "dispatching", None).unwrap();
    transition(&mut alert, "failed", None).unwrap();
    alert_store::save(&state, &alert);
    let id = alert["id"].as_str().unwrap().to_string();
    let token = retry_token(&state, &id, 1).unwrap();
    let body = json!({ "alertId": id, "attempt": 1, "token": token });

    // Dummy env: all channels fail -> back to failed, retry attempt 2
    // not queued (no public URL).
    let (status, _h, json, _) =
        call(app.clone(), "POST", "/delivery-retry", "10.0.6.1", None, Some(body.clone())).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["state"], "failed");
    assert_eq!(json["retry"]["queued"], false);
    assert_eq!(json["retry"]["reason"], "no-public-url");
    assert_eq!(json["delivery"].as_array().unwrap().len(), 4);

    // Same attempt replay: 409 single-use.
    let (status, _h, json, _) =
        call(app, "POST", "/delivery-retry", "10.0.6.1", None, Some(body)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(json["error"], "Retry attempt already used");
}

#[tokio::test]
async fn sos_flow_stored_contacts_dedup_and_validation() {
    let (_state, app) = app_with(dummy_config());
    let user = "sos-user-1";

    // Validation error shape (authenticated).
    let (status, _h, json, _) = call(
        app.clone(),
        "POST",
        "/alert",
        "10.0.7.1",
        Some(user),
        Some(json!({ "lat": 999, "lng": 0 })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json, json!({ "success": false, "error": "Invalid location data" }));

    let cid = "123e4567-e89b-12d3-a456-426614174000";
    let body = json!({
        "lat": 28.6139, "lng": 77.209, "name": "Test", "clientAlertId": cid,
        "contacts": [
            { "name": "Mom", "phone": "+919876543210" },
            { "name": "Stranger", "phone": "+919999999999" },
            { "name": "PushOnly", "pushToken": "tok123" }
        ]
    });
    let (status, _h, json, _) =
        call(app.clone(), "POST", "/alert", "10.0.7.1", Some(user), Some(body.clone())).await;
    // Dummy channels all fail: honest 502, receipts for 4 channels.
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(json["success"], false);
    assert_eq!(json["state"], "failed");
    assert_eq!(json["delivery"].as_array().unwrap().len(), 4);
    assert_eq!(json["retry"]["queued"], false);
    assert_eq!(json["guardians"]["notified"], 0);
    let alert_id = json["alertId"].as_str().unwrap().to_string();

    // Only the stored contact survived filtering.
    let stored = alert_store::get_memory(&alert_id).unwrap();
    assert_eq!(stored["sosContacts"].as_array().unwrap().len(), 1);
    assert_eq!(stored["sosContacts"][0]["phone"], "+919876543210");

    // Dedup: same clientAlertId returns the original, no second SOS.
    let (status, _h, json, _) =
        call(app.clone(), "POST", "/alert", "10.0.7.1", Some(user), Some(body)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["duplicate"], true);
    assert_eq!(json["alertId"], alert_id);

    // Owner read; foreign read forbidden.
    let (status, _h, json, _) =
        call(app.clone(), "GET", &format!("/alert/{alert_id}"), "10.0.7.2", Some(user), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["alert"]["state"], "failed");
    assert_eq!(json["alert"]["ackCount"], 0);
    let (status, _h, json, _) = call(
        app,
        "GET",
        &format!("/alert/{alert_id}"),
        "10.0.7.3",
        Some("other-user"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], "Forbidden");
}

#[tokio::test]
async fn battery_validation_shapes() {
    let (_state, app) = app_with(dummy_config());
    let user = "battery-user-1";
    let cases = [
        (json!({ "lat": 28.6, "lng": 77.2, "kind": "bogus", "battery": 10 }), "Invalid battery alert kind"),
        (json!({ "lat": 28.6, "lng": 77.2, "kind": "low", "battery": "x" }), "Invalid battery level"),
        (json!({ "lat": 28.6, "lng": 77.2, "kind": "low", "battery": 90 }), "Battery level does not match alert kind"),
        (json!({ "lat": 28.6, "lng": 77.2, "kind": "final", "battery": 4 }), "A final battery alert needs a live alertId"),
        (json!({ "lat": 28.6, "lng": 77.2, "kind": "low", "battery": 10, "alertId": "x" }), "A low battery alert must not name an alert"),
    ];
    for (body, error) in cases {
        let (status, _h, json, _) =
            call(app.clone(), "POST", "/battery-alert", "10.0.8.1", Some(user), Some(body)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{error}");
        assert_eq!(json["error"], error);
    }
    // Valid low: dummy channels fail -> 502 with receipts.
    let (status, _h, json, _) = call(
        app,
        "POST",
        "/battery-alert",
        "10.0.8.1",
        Some(user),
        Some(json!({ "lat": 28.6, "lng": 77.2, "kind": "low", "battery": 12, "contacts": [] })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(json["error"], "Battery alert could not be delivered.");
}

#[tokio::test]
async fn guardian_and_message_flow() {
    let (state, app) = app_with(dummy_config());
    let mut alert = seeded_delivered(&state, "msg-owner");
    set_field(
        &mut alert,
        "guardians",
        json!({
            "responses": {
                "guardian-1": {
                    "guardianId": "guardian-1", "name": "G", "role": "guardian",
                    "state": "notified", "distanceKm": 0.5, "score": 0.75,
                    "notifiedAt": safelife_backend_rust::time::now_iso(),
                    "respondedAt": null
                }
            },
            "locations": {},
            "messages": [],
            "notifiedAt": safelife_backend_rust::time::now_iso()
        }),
    );
    alert_store::save(&state, &alert);
    let id = alert["id"].as_str().unwrap().to_string();

    // Victim preset message.
    let (status, _h, json, _) = call(
        app.clone(),
        "POST",
        &format!("/alert/{id}/message"),
        "10.0.9.1",
        Some("msg-owner"),
        Some(json!({ "sender": "victim", "key": "please-hurry" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["message"]["text"], "Please hurry");

    // Unknown key 400; wrong-role key 400 too.
    let (status, _h, json, _) = call(
        app.clone(),
        "POST",
        &format!("/alert/{id}/message"),
        "10.0.9.1",
        Some("msg-owner"),
        Some(json!({ "sender": "victim", "key": "on-my-way" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json["error"], "Unknown message");

    // Guardian accepts (self only), repeat idempotent.
    let (status, _h, json, _) = call(
        app.clone(),
        "POST",
        &format!("/alert/{id}/guardian/guardian-1/accept"),
        "10.0.9.2",
        Some("guardian-user"),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["state"], "accepted");
    assert_eq!(json["already"], false);
    let (_s, _h, json, _) = call(
        app.clone(),
        "POST",
        &format!("/alert/{id}/guardian/guardian-1/accept"),
        "10.0.9.2",
        Some("guardian-user"),
        Some(json!({})),
    )
    .await;
    assert_eq!(json["already"], true);

    // Decline after accept: 409.
    let (status, _h, json, _) = call(
        app.clone(),
        "POST",
        &format!("/alert/{id}/guardian/guardian-1/decline"),
        "10.0.9.2",
        Some("guardian-user"),
        Some(json!({})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(json["error"], "Response already accepted");

    // Guardian location pin + distance.
    let (status, _h, json, _) = call(
        app.clone(),
        "POST",
        &format!("/alert/{id}/guardian/guardian-1/location"),
        "10.0.9.2",
        Some("guardian-user"),
        Some(json!({ "lat": 28.62, "lng": 77.21 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(json["distanceKm"].as_f64().unwrap() > 0.0);

    // Owner close -> closed; view then 410.
    let (status, _h, json, _) = call(
        app.clone(),
        "POST",
        &format!("/alert/{id}/close"),
        "10.0.9.1",
        Some("msg-owner"),
        Some(json!({ "reason": "resolved" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["state"], "closed");
    let token = view_token(&state, &id).unwrap();
    let (status, _h, json, _) = call(
        app,
        "GET",
        &format!("/alert/{id}/view?token={token}"),
        "10.0.9.3",
        None,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::GONE);
    assert_eq!(json["error"], "This alert is closed");
}

#[tokio::test]
async fn location_update_ownership_and_dummy_telegram() {
    let (state, app) = app_with(dummy_config());
    let alert = seeded_delivered(&state, "loc-owner");
    let id = alert["id"].as_str().unwrap().to_string();

    // Foreign alertId: 403, nothing broadcast.
    let (status, _h, json, _) = call(
        app.clone(),
        "POST",
        "/location-update",
        "10.0.10.1",
        Some("someone-else"),
        Some(json!({ "lat": 28.7, "lng": 77.3, "alertId": id })),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(json["error"], "Forbidden");

    // Own alert: pin moves, Telegram dummy fails -> honest 502.
    let (status, _h, json, _) = call(
        app,
        "POST",
        "/location-update",
        "10.0.10.1",
        Some("loc-owner"),
        Some(json!({ "lat": 28.7, "lng": 77.3, "alertId": id })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(json["error"], "Location update could not be delivered.");
    let stored = alert_store::get_memory(&id).unwrap();
    assert_eq!(stored["lat"], 28.7);
}
