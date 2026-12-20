//! services/supabaseAuth.js remainder (verifyUserToken already lives in
//! src/supabase.rs): Admin API create/update/delete, password sign-in,
//! recovery link mint + recover, avatar delete. Nothing throws: every
//! failure is Err(reason) with Node's reason strings. No direct-signUp
//! path exists here — account creation is admin-only behind the OTP
//! proof (bypass stays closed).

use std::time::Duration;

use serde_json::{json, Map, Value};

use crate::state::AppState;
use crate::supabase::encode_uri_component;

/// C1/H1: derived auth identity `<digits>@phone.safelife.app`, computed
/// server-side from the verified phone — never a client claim.
/// Empty string when the phone has no digits (Node "").
pub fn phone_to_auth_email(phone: &str) -> String {
    let digits: String = phone.chars().filter(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        String::new()
    } else {
        format!("{digits}@phone.safelife.app")
    }
}

/// authConfigured(): URL + service_role key.
pub fn auth_configured(state: &AppState) -> bool {
    state.supabase.auth_configured()
}

struct Call {
    status: u16,
    data: Value,
}

/// One Auth/Storage REST call, 5s timeout, any status returned
/// (Node validateStatus: () => true). Transport error = Err(message).
async fn transport(
    state: &AppState,
    method: reqwest::Method,
    url: String,
    key: &str,
    body: Option<Value>,
) -> Result<Call, String> {
    let mut req = state
        .http
        .request(method, &url)
        .timeout(Duration::from_secs(5))
        .header("apikey", key)
        .header("Authorization", format!("Bearer {key}"))
        .header("Content-Type", "application/json");
    if let Some(b) = body {
        req = req.json(&b);
    }
    let resp = req.send().await.map_err(|e| e.to_string())?;
    let status = resp.status().as_u16();
    let text = resp.text().await.map_err(|e| e.to_string())?;
    let data = if text.is_empty() {
        Value::Null
    } else {
        serde_json::from_str(&text).unwrap_or(Value::Null)
    };
    Ok(Call { status, data })
}

fn service(state: &AppState) -> Result<(String, String), String> {
    match (state.config.supabase_base(), &state.config.supabase_service_role_key) {
        (Some(url), Some(key)) => Ok((url, key.clone())),
        _ => Err("not_configured".into()),
    }
}

fn anon(state: &AppState) -> Result<(String, String), String> {
    match (state.config.supabase_base(), &state.config.supabase_anon_key) {
        (Some(url), Some(key)) => Ok((url, key.clone())),
        _ => Err("not_configured".into()),
    }
}

/// adminCreateUser: email_confirm true (phone already proven), contact
/// email in user_metadata only. Returns created user id when string.
pub async fn admin_create_user(
    state: &AppState,
    email: &str,
    password: &str,
    name: &str,
    phone: &str,
    date_of_birth: &str,
    contact_email: &str,
) -> Result<Option<String>, String> {
    let (url, key) = service(state)?;
    let mut meta = Map::new();
    meta.insert("full_name".into(), json!(name));
    meta.insert("phone".into(), json!(phone));
    meta.insert("date_of_birth".into(), json!(date_of_birth));
    if !contact_email.is_empty() {
        meta.insert("contact_email".into(), json!(contact_email));
    }
    let call = transport(
        state,
        reqwest::Method::POST,
        format!("{url}/auth/v1/admin/users"),
        &key,
        Some(json!({
            "email": email,
            "password": password,
            "email_confirm": true,
            "user_metadata": Value::Object(meta),
        })),
    )
    .await?;
    if call.status != 200 && call.status != 201 {
        return Err(format!("admin-create-{}", call.status));
    }
    Ok(call.data.get("id").and_then(Value::as_str).map(str::to_string))
}

/// adminUpdateUser: metadata merge (profile/dob).
pub async fn admin_update_user(state: &AppState, user_id: &str, metadata: Value) -> Result<(), String> {
    let (url, key) = service(state)?;
    if user_id.is_empty() {
        return Err("invalid-user".into());
    }
    let call = transport(
        state,
        reqwest::Method::PUT,
        format!("{url}/auth/v1/admin/users/{}", encode_uri_component(user_id)),
        &key,
        Some(json!({ "user_metadata": metadata })),
    )
    .await?;
    if call.status != 200 {
        return Err(format!("admin-update-{}", call.status));
    }
    Ok(())
}

pub struct SignIn {
    pub access_token: String,
    pub refresh_token: Option<String>,
    /// {id, email} with undefined keys dropped, as Node/JSON does.
    pub user: Value,
}

/// signInWithPassword: GoTrue token endpoint, anon key (H2 legacy).
pub async fn sign_in_with_password(state: &AppState, email: &str, password: &str) -> Result<SignIn, String> {
    let (url, key) = anon(state)?;
    if email.is_empty() || password.is_empty() {
        return Err("invalid-credentials".into());
    }
    let call = transport(
        state,
        reqwest::Method::POST,
        format!("{url}/auth/v1/token?grant_type=password"),
        &key,
        Some(json!({ "email": email, "password": password })),
    )
    .await?;
    let access = call.data.get("access_token").and_then(Value::as_str);
    if call.status != 200 || access.is_none() {
        return Err(format!("token-{}", call.status));
    }
    let mut user = Map::new();
    if let Some(u) = call.data.get("user") {
        if let Some(id) = u.get("id") {
            if !id.is_null() {
                user.insert("id".into(), id.clone());
            }
        }
        if let Some(em) = u.get("email") {
            if !em.is_null() {
                user.insert("email".into(), em.clone());
            }
        }
    }
    Ok(SignIn {
        access_token: access.unwrap().to_string(),
        refresh_token: call.data.get("refresh_token").and_then(Value::as_str).map(str::to_string),
        user: Value::Object(user),
    })
}

/// adminUpdateUserEmail: legacy migration to the derived email (H2).
pub async fn admin_update_user_email(state: &AppState, user_id: &str, email: &str) -> Result<(), String> {
    let (url, key) = service(state)?;
    if user_id.is_empty() {
        return Err("invalid-user".into());
    }
    if email.is_empty() {
        return Err("invalid-email".into());
    }
    let call = transport(
        state,
        reqwest::Method::PUT,
        format!("{url}/auth/v1/admin/users/{}", encode_uri_component(user_id)),
        &key,
        Some(json!({ "email": email, "email_confirm": true })),
    )
    .await?;
    if call.status != 200 {
        return Err(format!("admin-update-email-{}", call.status));
    }
    Ok(())
}

pub async fn admin_delete_user(state: &AppState, user_id: &str) -> Result<(), String> {
    let (url, key) = service(state)?;
    if user_id.is_empty() {
        return Err("invalid-user".into());
    }
    let call = transport(
        state,
        reqwest::Method::DELETE,
        format!("{url}/auth/v1/admin/users/{}", encode_uri_component(user_id)),
        &key,
        None,
    )
    .await?;
    if call.status != 200 && call.status != 204 {
        return Err(format!("admin-delete-{}", call.status));
    }
    Ok(())
}

/// generateRecoveryLink: Admin generate_link (type=recovery) for the
/// derived auth user, redirect_to = APP_RESET_URL (config default
/// https://safelife-ai.vercel.app/reset-password). The link is NEVER
/// logged — it resets the password.
pub async fn generate_recovery_link(state: &AppState, phone: &str) -> Result<Option<String>, String> {
    let auth_email = phone_to_auth_email(phone);
    let (url, key) = match service(state) {
        Ok(v) if !auth_email.is_empty() => v,
        _ => return Err("not_configured".into()),
    };
    let call = transport(
        state,
        reqwest::Method::POST,
        format!("{url}/auth/v1/admin/generate_link"),
        &key,
        Some(json!({
            "type": "recovery",
            "email": auth_email,
            "redirect_to": state.config.app_reset_url(),
        })),
    )
    .await?;
    if call.status != 200 && call.status != 201 {
        return Err(format!("generate-link-{}", call.status));
    }
    Ok(call.data.get("action_link").and_then(Value::as_str).map(str::to_string))
}

/// recoverPassword: GoTrue /recover for legacy real-email accounts.
/// apiKey = anon || service (Node order).
pub async fn recover_password(state: &AppState, email: &str) -> Result<(), String> {
    let (url, key) = match (
        state.config.supabase_base(),
        state.config.supabase_anon_key.clone().or_else(|| state.config.supabase_service_role_key.clone()),
    ) {
        (Some(u), Some(k)) => (u, k),
        _ => return Err("not_configured".into()),
    };
    let call = transport(
        state,
        reqwest::Method::POST,
        format!("{url}/auth/v1/recover"),
        &key,
        Some(json!({ "email": email, "redirect_to": state.config.app_reset_url() })),
    )
    .await?;
    if call.status == 200 {
        Ok(())
    } else {
        Err(format!("recover-{}", call.status))
    }
}

/// deleteAvatarObject: missing object still success — Storage answers
/// 400 (not 404) for nonexistent, so 400 counts as already gone.
pub async fn delete_avatar_object(state: &AppState, user_id: &str) -> Result<(), String> {
    let (url, key) = service(state)?;
    if user_id.is_empty() {
        return Err("invalid-user".into());
    }
    let call = transport(
        state,
        reqwest::Method::DELETE,
        format!("{url}/storage/v1/object/avatars/{}/avatar.jpg", encode_uri_component(user_id)),
        &key,
        None,
    )
    .await?;
    if [200, 204, 404, 400].contains(&call.status) {
        Ok(())
    } else {
        Err(format!("avatar-delete-{}", call.status))
    }
}
