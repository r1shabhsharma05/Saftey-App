//! Supabase over plain REST, mirroring Backend/services/supabaseDb.js
//! (PostgREST, service_role key) and the verifyUserToken half of
//! supabaseAuth.js (Auth API, anon key ONLY — L-22: the service_role key
//! never rides on the user-verification call).
//!
//! Degradation rule (same as Node): nothing here errors upward as an
//! exception — every failure is `Err(reason)` with Node's reason strings
//! ("not_configured", "not_found", "invalid-column", ...). A DB outage
//! must never fail an SOS. Per-call timeout 5s, as in Node.
//!
//! Later units own the rest of supabaseAuth.js (adminCreateUser,
//! signInWithPassword, recovery, avatar delete) — not stubbed here.

use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;

use crate::config::Config;

pub type DbResult<T> = Result<T, String>;

#[derive(Clone)]
pub struct Supabase {
    config: Arc<Config>,
    http: reqwest::Client,
}

impl Supabase {
    pub fn new(config: Arc<Config>, http: reqwest::Client) -> Self {
        Self { config, http }
    }

    /// dbStatus(): configured iff URL + service_role key present.
    pub fn db_configured(&self) -> bool {
        self.config.supabase_base().is_some()
            && self.config.supabase_service_role_key.is_some()
    }

    /// authConfigured() export: URL + service_role (admin actions).
    pub fn auth_configured(&self) -> bool {
        self.db_configured()
    }

    fn db_base(&self) -> DbResult<(String, String)> {
        match (self.config.supabase_base(), &self.config.supabase_service_role_key) {
            (Some(url), Some(key)) => Ok((url, key.clone())),
            _ => Err("not_configured".into()),
        }
    }

    /// One PostgREST call. Node's axios transport throws on non-2xx, so a
    /// non-2xx becomes Err("Request failed with status code N") — the
    /// exact err.message Node callers see as `reason`.
    async fn rest(
        &self,
        method: reqwest::Method,
        url: String,
        prefer: Option<&str>,
        body: Option<Value>,
    ) -> DbResult<Value> {
        let (_, key) = self.db_base()?;
        let mut req = self
            .http
            .request(method, &url)
            .timeout(Duration::from_secs(5))
            .header("apikey", &key)
            .header("Authorization", format!("Bearer {key}"))
            .header("Content-Type", "application/json");
        if let Some(p) = prefer {
            req = req.header("Prefer", p);
        }
        if let Some(b) = body {
            req = req.json(&b);
        }
        let resp = req.send().await.map_err(|e| e.to_string())?;
        let status = resp.status();
        if !status.is_success() {
            return Err(format!("Request failed with status code {}", status.as_u16()));
        }
        let text = resp.text().await.map_err(|e| e.to_string())?;
        if text.is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_str(&text).map_err(|e| e.to_string())
    }

    /// dbUpsert: merge-duplicates; on_conflict=id only when the row
    /// carries an id (identity-PK rows are plain inserts).
    pub async fn upsert(&self, table: &str, row: Value) -> DbResult<()> {
        let (url, _) = self.db_base()?;
        let suffix = if row.get("id").map(|v| !v.is_null()).unwrap_or(false) {
            "?on_conflict=id"
        } else {
            ""
        };
        self.rest(
            reqwest::Method::POST,
            format!("{url}/rest/v1/{table}{suffix}"),
            Some("resolution=merge-duplicates,return=minimal"),
            Some(row),
        )
        .await
        .map(|_| ())
        .map_err(|e| log_fail("upsert", table, e))
    }

    /// dbSelectOne: by id.
    pub async fn select_one(&self, table: &str, id: &str) -> DbResult<Value> {
        let (url, _) = self.db_base()?;
        let data = self
            .rest(
                reqwest::Method::GET,
                format!("{url}/rest/v1/{table}?id=eq.{}&select=*", encode_uri_component(id)),
                None,
                None,
            )
            .await
            .map_err(|e| log_fail("select", table, e))?;
        first_row(data)
    }

    /// dbSelectBy: one row by a non-id column (bare-identifier allowlist —
    /// the column is interpolated into the query string).
    pub async fn select_by(&self, table: &str, column: &str, value: &str) -> DbResult<Value> {
        if !is_bare_ident(column) {
            return Err("invalid-column".into());
        }
        let (url, _) = self.db_base()?;
        let data = self
            .rest(
                reqwest::Method::GET,
                format!(
                    "{url}/rest/v1/{table}?{column}=eq.{}&select=*",
                    encode_uri_component(value)
                ),
                None,
                None,
            )
            .await
            .map_err(|e| log_fail("select", table, e))?;
        first_row(data)
    }

    /// dbSelectBySuffix: match by last-10-digits phone suffix
    /// (PostgREST like.*suffix, limit 1, first match wins).
    pub async fn select_by_suffix(
        &self,
        table: &str,
        column: &str,
        suffix: &str,
    ) -> DbResult<Value> {
        if !is_bare_ident(table) || !is_bare_ident(column) {
            return Err("invalid-table-or-column".into());
        }
        if suffix.is_empty() || !suffix.bytes().all(|b| b.is_ascii_digit()) {
            return Err("invalid-suffix".into());
        }
        let (url, _) = self.db_base()?;
        let data = self
            .rest(
                reqwest::Method::GET,
                format!(
                    "{url}/rest/v1/{table}?{column}=like.{}&select=*&limit=1",
                    encode_uri_component(&format!("*{suffix}"))
                ),
                None,
                None,
            )
            .await
            .map_err(|e| log_fail("select", table, e))?;
        first_row(data)
    }

    /// dbListRecent: N most recent rows, newest first (order=ts.desc),
    /// limit clamped 1..=100, default 50.
    pub async fn list_recent(&self, table: &str, limit: Option<i64>) -> DbResult<Vec<Value>> {
        if !is_bare_ident(table) {
            return Err("invalid-table".into());
        }
        let (url, _) = self.db_base()?;
        let n = limit.map(|l| l.clamp(1, 100)).unwrap_or(50);
        let data = self
            .rest(
                reqwest::Method::GET,
                format!("{url}/rest/v1/{table}?order=ts.desc&limit={n}&select=*"),
                None,
                None,
            )
            .await
            .map_err(|e| log_fail("list", table, e))?;
        match data {
            Value::Array(rows) => Ok(rows),
            _ => Err("unexpected-response".into()),
        }
    }

    /// dbDelete: rows by allowlisted column.
    pub async fn delete(&self, table: &str, column: &str, value: &str) -> DbResult<()> {
        if !is_bare_ident(table) || !is_bare_ident(column) {
            return Err("invalid-table-or-column".into());
        }
        let (url, _) = self.db_base()?;
        self.rest(
            reqwest::Method::DELETE,
            format!("{url}/rest/v1/{table}?{column}=eq.{}", encode_uri_component(value)),
            Some("return=minimal"),
            None,
        )
        .await
        .map(|_| ())
        .map_err(|e| log_fail("delete", table, e))
    }

    /// dbConditionalUpdate: one atomic PATCH whose WHERE is the claim.
    /// Filters are (column, op, value), ops allowlisted; returns matched
    /// rows (zero rows = already consumed by another instance).
    pub async fn conditional_update(
        &self,
        table: &str,
        filters: &[(&str, &str, String)],
        patch: Value,
    ) -> DbResult<Vec<Value>> {
        if !is_bare_ident(table) {
            return Err("invalid-table".into());
        }
        if filters.is_empty() {
            return Err("invalid-filters".into());
        }
        const OPS: [&str; 6] = ["eq", "neq", "lt", "lte", "gt", "gte"];
        for (column, op, _) in filters {
            if !is_bare_ident(column) || !OPS.contains(op) {
                return Err("invalid-filter".into());
            }
        }
        let (url, _) = self.db_base()?;
        let where_clause = filters
            .iter()
            .map(|(c, op, v)| format!("{c}={op}.{}", encode_uri_component(v)))
            .collect::<Vec<_>>()
            .join("&");
        let data = self
            .rest(
                reqwest::Method::PATCH,
                format!("{url}/rest/v1/{table}?{where_clause}"),
                Some("return=representation"),
                Some(patch),
            )
            .await
            .map_err(|e| log_fail("conditional update", table, e))?;
        Ok(match data {
            Value::Array(rows) => rows,
            _ => Vec::new(),
        })
    }

    /// dbSelectMany: every row matching one column, caller-chosen order
    /// ("col.asc|desc" pairs, comma-joined; allowlisted).
    pub async fn select_many(
        &self,
        table: &str,
        column: &str,
        value: &str,
        order: &str,
    ) -> DbResult<Vec<Value>> {
        if !is_bare_ident(table) || !is_bare_ident(column) {
            return Err("invalid-table-or-column".into());
        }
        let mut order_parts = Vec::new();
        if !order.is_empty() {
            for part in order.split(',') {
                let mut it = part.splitn(2, '.');
                match (it.next(), it.next()) {
                    (Some(col), Some(dir))
                        if is_bare_ident(col) && (dir == "asc" || dir == "desc") =>
                    {
                        order_parts.push(format!("{col}.{dir}"))
                    }
                    _ => return Err("invalid-order".into()),
                }
            }
        }
        let (url, _) = self.db_base()?;
        let order_query = if order_parts.is_empty() {
            String::new()
        } else {
            format!("&order={}", order_parts.join(","))
        };
        let data = self
            .rest(
                reqwest::Method::GET,
                format!(
                    "{url}/rest/v1/{table}?{column}=eq.{}&select=*{order_query}",
                    encode_uri_component(value)
                ),
                None,
                None,
            )
            .await
            .map_err(|e| log_fail("select", table, e))?;
        match data {
            Value::Array(rows) => Ok(rows),
            _ => Err("unexpected-response".into()),
        }
    }

    /// verifyUserToken: GET /auth/v1/user with the caller's JWT, apikey =
    /// anon key ONLY. Distinguishes not_configured (URL/anon key/token
    /// missing) from invalid-token (non-200 or no string id); transport
    /// failure carries the error message, as Node does. requireUser maps
    /// every failure to the same 401 — the distinction is server-side.
    pub async fn verify_user_token(&self, token: &str) -> Result<VerifiedUser, String> {
        let (url, anon) = match (self.config.supabase_base(), &self.config.supabase_anon_key) {
            (Some(u), Some(k)) if !token.is_empty() => (u, k.clone()),
            _ => return Err("not_configured".into()),
        };
        let resp = self
            .http
            .get(format!("{url}/auth/v1/user"))
            .timeout(Duration::from_secs(5))
            .header("apikey", &anon)
            .header("Authorization", format!("Bearer {token}"))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if resp.status().as_u16() != 200 {
            return Err("invalid-token".into());
        }
        let data: Value = resp.json().await.map_err(|e| e.to_string())?;
        let id = match data.get("id").and_then(Value::as_str) {
            Some(id) => id.to_string(),
            None => return Err("invalid-token".into()),
        };
        let meta = data.get("user_metadata");
        let meta_str = |k: &str| {
            meta.and_then(|m| m.get(k))
                .and_then(Value::as_str)
                .map(str::to_string)
        };
        Ok(VerifiedUser {
            id,
            email: data
                .get("email")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            phone: meta_str("phone"),
            date_of_birth: meta_str("date_of_birth"),
            last_sign_in_at: data
                .get("last_sign_in_at")
                .and_then(Value::as_str)
                .map(str::to_string),
            token_iat: decode_jwt_iat(token),
        })
    }
}

/// verifyUserToken success shape: user {id,email} + session signals.
#[derive(Debug, Clone)]
pub struct VerifiedUser {
    pub id: String,
    pub email: String,
    pub phone: Option<String>,
    pub date_of_birth: Option<String>,
    pub last_sign_in_at: Option<String>,
    pub token_iat: Option<i64>,
}

fn first_row(data: Value) -> DbResult<Value> {
    match data {
        Value::Array(mut rows) if !rows.is_empty() => Ok(rows.remove(0)),
        _ => Err("not_found".into()),
    }
}

fn log_fail(op: &str, table: &str, reason: String) -> String {
    // Node logs every DB failure; not_configured is checked before the
    // call there, so it never reaches the log. Same here.
    if reason != "not_configured" {
        eprintln!("❌ Supabase {op} {table} failed: {reason}");
    }
    reason
}

/// /^[a-z_]+$/ — Node's identifier allowlist.
pub fn is_bare_ident(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
}

/// JS encodeURIComponent: unreserved = A-Za-z0-9 - _ . ! ~ * ' ( )
pub fn encode_uri_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'!' | b'~'
            | b'*' | b'\'' | b'(' | b')' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// JWT iat, decoded AFTER Auth verified the token (Node decodeJwtIat).
fn decode_jwt_iat(token: &str) -> Option<i64> {
    let payload = token.split('.').nth(1)?;
    let bytes = base64url_decode(payload)?;
    let json: Value = serde_json::from_slice(&bytes).ok()?;
    json.get("iat").and_then(Value::as_i64)
}

fn base64url_decode(s: &str) -> Option<Vec<u8>> {
    fn val(c: u8) -> Option<u32> {
        match c {
            b'A'..=b'Z' => Some((c - b'A') as u32),
            b'a'..=b'z' => Some((c - b'a' + 26) as u32),
            b'0'..=b'9' => Some((c - b'0' + 52) as u32),
            b'-' | b'+' => Some(62),
            b'_' | b'/' => Some(63),
            _ => None,
        }
    }
    let s = s.trim_end_matches('=');
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let mut acc: u32 = 0;
    let mut bits = 0;
    for c in s.bytes() {
        acc = (acc << 6) | val(c)?;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    Some(out)
}
