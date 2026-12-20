//! Node-identical error bodies: every error is
//! `{"success":false,"error":"<message>"}` (server.js error handler,
//! requireUser, route handlers). 4xx client errors keep their status;
//! unexpected failures are a plain 500 "Internal server error" — details
//! go to the server log only, never the client.

use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};

#[derive(Debug, Clone)]
pub struct ApiError {
    pub status: StatusCode,
    pub message: String,
}

impl ApiError {
    pub fn new(status: StatusCode, message: impl Into<String>) -> Self {
        Self { status, message: message.into() }
    }
    /// requireUser: missing/invalid token, age gate — one generic 401.
    pub fn unauthorized() -> Self {
        Self::new(StatusCode::UNAUTHORIZED, "Unauthorized")
    }
    pub fn forbidden() -> Self {
        Self::new(StatusCode::FORBIDDEN, "Forbidden")
    }
    /// server.js 404 handler.
    pub fn not_found() -> Self {
        Self::new(StatusCode::NOT_FOUND, "Not found")
    }
    /// server.js error handler: any 4xx from body parsing etc.
    pub fn invalid_request(status: StatusCode) -> Self {
        Self::new(status, "Invalid request")
    }
    pub fn bad_request(message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, message)
    }
    pub fn internal() -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        json_response(
            self.status,
            serde_json::json!({ "success": false, "error": self.message }),
        )
    }
}

/// JSON response with Express's exact content type
/// (`application/json; charset=utf-8`; axum's Json omits the charset).
pub fn json_response(status: StatusCode, body: serde_json::Value) -> Response {
    let bytes = serde_json::to_vec(&body).unwrap_or_default();
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .body(axum::body::Body::from(bytes))
        .unwrap()
}

pub fn ok_json(body: serde_json::Value) -> Response {
    json_response(StatusCode::OK, body)
}
