//! services/mailer.js — Brevo transactional mail (H1 reset delivery).
//! Unset key/sender = not configured: honest {ok:false}, never throws,
//! never logs the body (it may carry a reset link).

use std::time::Duration;

use crate::state::AppState;

const BREVO_URL: &str = "https://api.brevo.com/v3/smtp/email";

/// mailer.js isValidEmail — same rule as routes/auth.js.
pub fn is_valid_email(email: &str) -> bool {
    // /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/ on the trimmed value.
    let e = email.trim();
    if e.chars().any(|c| c.is_whitespace()) {
        return false;
    }
    let mut parts = e.split('@');
    let (local, domain) = match (parts.next(), parts.next(), parts.next()) {
        (Some(l), Some(d), None) => (l, d),
        _ => return false,
    };
    if local.is_empty() {
        return false;
    }
    // [^\s@]+\.[^\s@]{2,}: a dot with >=1 char before, >=2 after.
    domain.char_indices().any(|(i, c)| c == '.' && i >= 1 && domain.len() - i - 1 >= 2)
}

fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// sendMail -> (ok, reason). Reasons: not-configured |
/// invalid-recipient | transport-error.
pub async fn send_mail(state: &AppState, to: Option<&str>, subject: &str, html: &str) -> (bool, Option<&'static str>) {
    let (api_key, sender) = match (&state.config.brevo_api_key, &state.config.brevo_sender_email) {
        (Some(k), Some(s)) => (k.clone(), s.clone()),
        _ => return (false, Some("not-configured")),
    };
    let to = match to {
        Some(t) if is_valid_email(t) && !subject.is_empty() && !html.is_empty() => t.trim(),
        _ => return (false, Some("invalid-recipient")),
    };
    let resp = state
        .http
        .post(BREVO_URL)
        .timeout(Duration::from_secs(10))
        .header("api-key", &api_key)
        .header("Accept", "application/json")
        .json(&serde_json::json!({
            "sender": { "email": sender },
            "to": [{ "email": to }],
            "subject": subject,
            "htmlContent": html,
        }))
        .send()
        .await;
    match resp {
        // axios throws on non-2xx in Node -> transport-error.
        Ok(r) if r.status().is_success() => (true, None),
        Ok(r) => {
            eprintln!("❌ Brevo send failed: Request failed with status code {}", r.status().as_u16());
            (false, Some("transport-error"))
        }
        Err(e) => {
            eprintln!("❌ Brevo send failed: {e}");
            (false, Some("transport-error"))
        }
    }
}

/// sendPasswordResetLink: subject + minimal HTML carrying the link.
pub async fn send_password_reset_link(state: &AppState, to: Option<&str>, link: &str) -> (bool, Option<&'static str>) {
    if !link.starts_with("http") {
        return (false, Some("invalid-link"));
    }
    let html = format!(
        "<p>You asked to reset your SafeLife password.</p>\
         <p><a href=\"{}\">Reset password</a></p>\
         <p>If you did not ask for this, ignore this email — your password has not changed.</p>",
        escape_html(link)
    );
    send_mail(state, to, "Reset your SafeLife password", &html).await
}
