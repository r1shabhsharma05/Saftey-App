//! Behavior tests against Node semantics (probed from the live Express
//! app): CORS allow/deny/unset, helmet+CSP headers, view-page CSP skip,
//! rate limiter allow-then-block, auth 401 shape, not_configured vs
//! invalid-token, body cap / malformed JSON, health + 404 shapes.

use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::routing::get;
use axum::Router;
use tower::ServiceExt;

use safelife_backend_rust::config::Config;
use safelife_backend_rust::middleware::{self, limits, AuthUser, RateLimitSpec, StrictAuthUser};
use safelife_backend_rust::routes::router;
use safelife_backend_rust::state::AppState;

fn state_with(config: Config) -> AppState {
    AppState::new(config)
}

async fn call(app: Router, req: Request<Body>) -> (StatusCode, axum::http::HeaderMap, serde_json::Value) {
    let res = app.oneshot(req).await.unwrap();
    let status = res.status();
    let headers = res.headers().clone();
    let bytes = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
    let json = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
    (status, headers, json)
}

fn get_req(path: &str) -> Request<Body> {
    Request::builder().uri(path).body(Body::empty()).unwrap()
}

#[tokio::test]
async fn health_and_root_shapes() {
    let app = router(state_with(Config::default()));
    let (status, headers, json) = call(app.clone(), get_req("/health")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["status"], "OK");
    assert!(json["time"].as_str().unwrap().ends_with('Z'));
    assert_eq!(headers["content-type"], "application/json; charset=utf-8");
    // systemLimiter draft-7 headers, shared bucket with `/`.
    assert_eq!(headers["ratelimit-policy"], "120;w=60");
    assert!(headers["ratelimit"].to_str().unwrap().starts_with("limit=120, remaining=119, reset="));

    let (status, headers, json) = call(app, get_req("/")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json["service"], "SafeLife AI — Emergency Backend");
    assert_eq!(json["status"], "online");
    assert!(headers["ratelimit"].to_str().unwrap().contains("remaining=118"));
}

#[tokio::test]
async fn not_found_shape() {
    let app = router(state_with(Config::default()));
    let (status, _, json) = call(app, get_req("/nope")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(json, serde_json::json!({"success": false, "error": "Not found"}));
}

#[tokio::test]
async fn security_headers_and_api_csp() {
    let app = router(state_with(Config::default()));
    let (_, headers, _) = call(app.clone(), get_req("/health")).await;
    assert_eq!(headers["content-security-policy"], middleware::API_CSP);
    assert!(middleware::API_CSP.contains("default-src 'none'"));
    assert!(middleware::API_CSP.contains("frame-ancestors 'none'"));
    assert!(middleware::API_CSP.contains("base-uri 'none'"));
    assert_eq!(headers["x-content-type-options"], "nosniff");
    assert_eq!(headers["x-frame-options"], "SAMEORIGIN");
    assert_eq!(headers["referrer-policy"], "no-referrer");
    assert_eq!(headers["permissions-policy"], "camera=(), microphone=(), geolocation=()");
    assert_eq!(headers["strict-transport-security"], "max-age=31536000; includeSubDomains");
    assert!(!headers.contains_key("x-powered-by"));

    // View pages: API CSP skipped (they set their own), helmet stays.
    let (_, headers, _) = call(app, get_req("/alert/abc/view")).await;
    assert!(!headers.contains_key("content-security-policy"));
    assert_eq!(headers["x-content-type-options"], "nosniff");
}

#[tokio::test]
async fn cors_unset_emits_nothing() {
    let app = router(state_with(Config::default()));
    let req = Request::builder()
        .uri("/health")
        .header("origin", "https://app.example.com")
        .body(Body::empty())
        .unwrap();
    let (status, headers, _) = call(app, req).await;
    assert_eq!(status, StatusCode::OK);
    assert!(!headers.contains_key("access-control-allow-origin"));
    assert!(!headers.contains_key("vary"));
}

#[tokio::test]
async fn cors_allow_and_deny() {
    let mut config = Config::default();
    config.cors_allowed_origins = vec!["https://app.example.com".into()];
    let app = router(state_with(config));

    // Allowed actual request: ACAO echoes origin, Vary: Origin.
    let req = Request::builder()
        .uri("/health")
        .header("origin", "https://app.example.com")
        .body(Body::empty())
        .unwrap();
    let (status, headers, _) = call(app.clone(), req).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers["access-control-allow-origin"], "https://app.example.com");
    assert_eq!(headers["vary"], "Origin");

    // Disallowed: request still succeeds, no ACAO (never a 500).
    let req = Request::builder()
        .uri("/health")
        .header("origin", "https://evil.example")
        .body(Body::empty())
        .unwrap();
    let (status, headers, _) = call(app.clone(), req).await;
    assert_eq!(status, StatusCode::OK);
    assert!(!headers.contains_key("access-control-allow-origin"));
    assert_eq!(headers["vary"], "Origin");

    // Allowed preflight: 204 + methods/headers/max-age.
    let req = Request::builder()
        .method("OPTIONS")
        .uri("/health")
        .header("origin", "https://app.example.com")
        .header("access-control-request-method", "POST")
        .body(Body::empty())
        .unwrap();
    let (status, headers, _) = call(app.clone(), req).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(headers["access-control-allow-origin"], "https://app.example.com");
    assert_eq!(headers["access-control-allow-methods"], "GET,POST,DELETE,OPTIONS");
    assert_eq!(headers["access-control-allow-headers"], "Content-Type,Authorization");
    assert_eq!(headers["access-control-max-age"], "600");

    // Disallowed preflight: 204, methods etc. present, ACAO absent.
    let req = Request::builder()
        .method("OPTIONS")
        .uri("/health")
        .header("origin", "https://evil.example")
        .header("access-control-request-method", "POST")
        .body(Body::empty())
        .unwrap();
    let (status, headers, _) = call(app, req).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(!headers.contains_key("access-control-allow-origin"));
    assert_eq!(headers["access-control-allow-methods"], "GET,POST,DELETE,OPTIONS");
}

#[tokio::test]
async fn body_cap_and_malformed_json() {
    let app = router(state_with(Config::default()));

    // Malformed JSON -> 400 Invalid request (even on unknown path).
    let req = Request::builder()
        .method("POST")
        .uri("/whatever")
        .header("content-type", "application/json")
        .body(Body::from("{bad"))
        .unwrap();
    let (status, headers, json) = call(app.clone(), req).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(json, serde_json::json!({"success": false, "error": "Invalid request"}));
    assert!(headers.contains_key("content-security-policy")); // helmet still on

    // Strict mode: JSON primitive body -> 400.
    let req = Request::builder()
        .method("POST")
        .uri("/whatever")
        .header("content-type", "application/json")
        .body(Body::from("5"))
        .unwrap();
    let (status, _, _) = call(app.clone(), req).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Oversized -> 413 Invalid request.
    let big = format!("{{\"x\":\"{}\"}}", "a".repeat(40_000));
    let req = Request::builder()
        .method("POST")
        .uri("/whatever")
        .header("content-type", "application/json")
        .body(Body::from(big))
        .unwrap();
    let (status, _, json) = call(app.clone(), req).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(json["error"], "Invalid request");

    // Valid JSON passes the parser (404 from routing, not 400).
    let req = Request::builder()
        .method("POST")
        .uri("/whatever")
        .header("content-type", "application/json")
        .body(Body::from("{\"ok\":true}"))
        .unwrap();
    let (status, _, _) = call(app, req).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn rate_limiter_allow_then_block() {
    let state = state_with(Config::default());
    let spec = RateLimitSpec {
        namespace: "test-tier",
        window: Duration::from_secs(60),
        limit: 2,
        headers: true,
    };
    let app = Router::new()
        .route("/x", get(|| async { "ok" }))
        .route_layer(middleware::rate_limit_layer(state.clone(), spec))
        .with_state(state);

    for remaining in ["1", "0"] {
        let (status, headers, _) = call(app.clone(), get_req("/x")).await;
        assert_eq!(status, StatusCode::OK);
        assert!(headers["ratelimit"]
            .to_str()
            .unwrap()
            .contains(&format!("remaining={remaining}")));
    }
    let (status, headers, json) = call(app, get_req("/x")).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        json,
        serde_json::json!({"success": false, "error": "Too many requests — please try again shortly."})
    );
    assert!(headers.contains_key("retry-after"));
    assert!(headers["ratelimit"].to_str().unwrap().contains("remaining=0"));
    assert!(!headers.contains_key("x-ratelimit-limit")); // no legacy headers
}

#[test]
fn rate_limit_tiers_match_node() {
    // (namespace, window secs, limit, headers) from rateLimit.js.
    let tiers = [
        (limits::SOS, "", 900, 30, true),
        (limits::SOS_USER, "sos-user", 900, 30, false),
        (limits::CALLBACK, "callbacks", 60, 60, true),
        (limits::TRACKING, "tracking", 60, 60, false),
        (limits::TEST, "test", 3600, 10, true),
        (limits::CODE, "code", 3600, 10, false),
        (limits::SAFE_PLACES, "safe-places", 60, 30, true),
        (limits::PREDICT, "predict", 60, 30, true),
        (limits::ROUTE, "route", 60, 30, true),
        (limits::SYSTEM, "system", 60, 120, true),
        (limits::PHONE_CODE, "phone-code", 60, 5, true),
        (limits::VOICE, "voice", 60, 10, true),
        (limits::RESET, "reset", 86400, 10, true),
    ];
    for (spec, ns, window, limit, headers) in tiers {
        assert_eq!(spec.namespace, ns);
        assert_eq!(spec.window.as_secs(), window);
        assert_eq!(spec.limit, limit);
        assert_eq!(spec.headers, headers);
    }
}

fn guarded_app(state: AppState) -> Router {
    Router::new()
        .route("/me", get(|user: AuthUser| async move { user.id }))
        .route("/strict", get(|user: StrictAuthUser| async move { user.0.id }))
        .with_state(state)
}

#[tokio::test]
async fn auth_no_token_401_shape() {
    let app = guarded_app(state_with(Config::default()));
    let (status, _, json) = call(app, get_req("/me")).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json, serde_json::json!({"success": false, "error": "Unauthorized"}));
}

#[tokio::test]
async fn not_configured_vs_invalid_token() {
    // Unconfigured: no SUPABASE_URL/ANON_KEY -> not_configured, no call.
    let state = state_with(Config::default());
    assert_eq!(
        state.supabase.verify_user_token("tok").await.unwrap_err(),
        "not_configured"
    );
    assert!(!state.supabase.db_configured());

    // Configured against a local stub Auth API returning 401.
    let stub = Router::new()
        .route("/auth/v1/user", get(|| async { StatusCode::UNAUTHORIZED }))
        .route("/rest/v1/profiles", get(|| async { "[]" }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, stub).await.unwrap() });

    let mut config = Config::default();
    config.supabase_url = Some(format!("http://{addr}"));
    config.supabase_anon_key = Some("dummy-anon".into());
    config.supabase_service_role_key = Some("dummy-service".into());
    let state = state_with(config);
    assert_eq!(
        state.supabase.verify_user_token("bad-token").await.unwrap_err(),
        "invalid-token"
    );

    // Client-visible shape is the same 401 either way.
    let app = guarded_app(state);
    let req = Request::builder()
        .uri("/me")
        .header("authorization", "Bearer bad-token")
        .body(Body::empty())
        .unwrap();
    let (status, _, json) = call(app, req).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "Unauthorized");
}

#[tokio::test]
async fn auth_success_age_gate_open_and_strict_closed() {
    // Stub Auth: valid user; profiles row absent ([] -> not_found).
    let stub = Router::new()
        .route(
            "/auth/v1/user",
            get(|| async {
                axum::Json(serde_json::json!({
                    "id": "user-1",
                    "email": "u@example.com",
                    "last_sign_in_at": "2026-12-19T00:00:00Z",
                    "user_metadata": {"phone": "9999999999"}
                }))
            }),
        )
        .route("/rest/v1/profiles", get(|| async { "[]" }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, stub).await.unwrap() });

    let mut config = Config::default();
    config.supabase_url = Some(format!("http://{addr}/")); // trailing slash stripped
    config.supabase_anon_key = Some("dummy-anon".into());
    config.supabase_service_role_key = Some("dummy-service".into());
    let app = guarded_app(state_with(config));

    // SOS gate fails open with no DOB row.
    let req = Request::builder()
        .uri("/me")
        .header("authorization", "Bearer good-token")
        .body(Body::empty())
        .unwrap();
    let res = app.clone().oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let body = axum::body::to_bytes(res.into_body(), usize::MAX).await.unwrap();
    assert_eq!(&body[..], b"user-1");

    // Strict gate fails closed with no DOB row.
    let req = Request::builder()
        .uri("/strict")
        .header("authorization", "Bearer good-token")
        .body(Body::empty())
        .unwrap();
    let (status, _, json) = call(app, req).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(json["error"], "Unauthorized");
}

#[test]
fn age_gate_math() {
    use safelife_backend_rust::middleware::age_years_from_dob_at;
    // 2026-12-20T00:00:00Z
    let now = 1_797_724_800_000;
    assert_eq!(age_years_from_dob_at("2000-12-20", now), Some(26));
    assert_eq!(age_years_from_dob_at("2000-12-21", now), Some(25));
    assert_eq!(age_years_from_dob_at("2026-02-30", now), None); // not a real date
    assert_eq!(age_years_from_dob_at("2030-01-01", now), None); // future
    assert_eq!(age_years_from_dob_at("20-01-01", now), None);
}

#[test]
fn iso_time_shape() {
    use safelife_backend_rust::time::iso_from_unix_ms;
    assert_eq!(iso_from_unix_ms(0), "1970-01-01T00:00:00.000Z");
    assert_eq!(iso_from_unix_ms(1_797_724_800_123), "2026-12-20T00:00:00.123Z");
}
