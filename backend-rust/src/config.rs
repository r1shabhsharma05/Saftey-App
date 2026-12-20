//! Env config. Variable NAMES match the Node backend exactly; values are
//! read once at startup (Node reads some per request — a redeploy/restart
//! picks new values up either way, which is the observable contract).
//! Never log or serialize secret values.

fn env(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.is_empty())
}

fn env_list(name: &str) -> Vec<String> {
    // Node pattern everywhere: split(","), trim, drop empties.
    env(name)
        .map(|v| {
            v.split(',')
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

#[derive(Clone, Default)]
pub struct Config {
    pub admin_user_ids: Vec<String>, // ADMIN_USER_IDS
    pub api_secret: Option<String>,
    pub app_reset_url: Option<String>,
    pub brevo_api_key: Option<String>,
    pub brevo_sender_email: Option<String>,
    pub cors_allowed_origins: Vec<String>, // CORS_ALLOWED_ORIGINS
    pub enable_test_alert: Option<String>,
    pub fcm_client_email: Option<String>,
    pub fcm_private_key: Option<String>,
    pub fcm_project_id: Option<String>,
    pub gnani_api_key: Option<String>,
    pub google_places_api_key: Option<String>,
    pub httpsms_api_key: Option<String>,
    pub httpsms_from: Option<String>,
    pub latest_app_version: Option<String>,
    pub min_supported_app_version: Option<String>,
    pub places_daily_budget: Option<String>,
    pub port: u16, // PORT, default 5000 (server.js)
    pub proof_secret: Option<String>,
    pub public_base_url: Option<String>,
    pub qstash_current_signing_key: Option<String>,
    pub qstash_next_signing_key: Option<String>,
    pub qstash_token: Option<String>,
    pub supabase_anon_key: Option<String>,
    pub supabase_service_role_key: Option<String>,
    pub supabase_url: Option<String>,
    pub telegram_bot_token: Option<String>,
    pub telegram_chat_ids: Vec<String>, // TELEGRAM_CHAT_IDS
    pub turnstile_secret_key: Option<String>,
    pub upstash_redis_rest_token: Option<String>,
    pub upstash_redis_rest_url: Option<String>,
    pub whatsapp_access_token: Option<String>,
    pub whatsapp_phone_number_id: Option<String>,
    pub whatsapp_template_language: Option<String>,
    pub whatsapp_template_name: Option<String>,
    pub node_env: Option<String>,
    pub vercel_url: Option<String>, // VERCEL_URL (delivery/qstash fallback)
}

impl Config {
    pub fn from_env() -> Self {
        Self {
            admin_user_ids: env_list("ADMIN_USER_IDS"),
            api_secret: env("API_SECRET"),
            app_reset_url: env("APP_RESET_URL"),
            brevo_api_key: env("BREVO_API_KEY"),
            brevo_sender_email: env("BREVO_SENDER_EMAIL"),
            cors_allowed_origins: env_list("CORS_ALLOWED_ORIGINS"),
            enable_test_alert: env("ENABLE_TEST_ALERT"),
            fcm_client_email: env("FCM_CLIENT_EMAIL"),
            fcm_private_key: env("FCM_PRIVATE_KEY"),
            fcm_project_id: env("FCM_PROJECT_ID"),
            gnani_api_key: env("GNANI_API_KEY"),
            google_places_api_key: env("GOOGLE_PLACES_API_KEY"),
            httpsms_api_key: env("HTTPSMS_API_KEY"),
            httpsms_from: env("HTTPSMS_FROM"),
            latest_app_version: env("LATEST_APP_VERSION"),
            min_supported_app_version: env("MIN_SUPPORTED_APP_VERSION"),
            places_daily_budget: env("PLACES_DAILY_BUDGET"),
            port: env("PORT").and_then(|v| v.parse().ok()).unwrap_or(5000),
            proof_secret: env("PROOF_SECRET"),
            public_base_url: env("PUBLIC_BASE_URL"),
            qstash_current_signing_key: env("QSTASH_CURRENT_SIGNING_KEY"),
            qstash_next_signing_key: env("QSTASH_NEXT_SIGNING_KEY"),
            qstash_token: env("QSTASH_TOKEN"),
            supabase_anon_key: env("SUPABASE_ANON_KEY"),
            supabase_service_role_key: env("SUPABASE_SERVICE_ROLE_KEY"),
            supabase_url: env("SUPABASE_URL"),
            telegram_bot_token: env("TELEGRAM_BOT_TOKEN"),
            telegram_chat_ids: env_list("TELEGRAM_CHAT_IDS"),
            turnstile_secret_key: env("TURNSTILE_SECRET_KEY"),
            upstash_redis_rest_token: env("UPSTASH_REDIS_REST_TOKEN"),
            upstash_redis_rest_url: env("UPSTASH_REDIS_REST_URL"),
            whatsapp_access_token: env("WHATSAPP_ACCESS_TOKEN"),
            whatsapp_phone_number_id: env("WHATSAPP_PHONE_NUMBER_ID"),
            whatsapp_template_language: env("WHATSAPP_TEMPLATE_LANGUAGE"),
            whatsapp_template_name: env("WHATSAPP_TEMPLATE_NAME"),
            node_env: env("NODE_ENV"),
            vercel_url: env("VERCEL_URL"),
        }
    }

    /// Node default (services/supabaseAuth.js APP_RESET_URL).
    pub fn app_reset_url(&self) -> &str {
        self.app_reset_url
            .as_deref()
            .unwrap_or("https://safelife-ai.vercel.app/reset-password")
    }

    /// Node strips ONE trailing slash from SUPABASE_URL per use.
    pub fn supabase_base(&self) -> Option<String> {
        self.supabase_url
            .as_ref()
            .map(|u| u.strip_suffix('/').unwrap_or(u).to_string())
    }

    /// routes/alerts.js test-alert gate: exactly "1" enables.
    pub fn test_alert_enabled(&self) -> bool {
        self.enable_test_alert.as_deref() == Some("1")
    }

    /// services/placesPrediction.js: positive int, else default 100.
    pub fn places_daily_budget(&self) -> u64 {
        self.places_daily_budget
            .as_deref()
            .and_then(|v| v.trim().parse::<i64>().ok())
            .filter(|n| *n > 0)
            .map(|n| n as u64)
            .unwrap_or(100)
    }

    /// services/whatsapp.js: trimmed, default "en_US".
    pub fn whatsapp_template_language(&self) -> &str {
        match self.whatsapp_template_language.as_deref().map(str::trim) {
            Some(v) if !v.is_empty() => v,
            _ => "en_US",
        }
    }

    /// routes/system.js /version shape defaults.
    pub fn min_supported_version(&self) -> &str {
        self.min_supported_app_version.as_deref().unwrap_or("1.0.0")
    }
    pub fn latest_version(&self) -> &str {
        self.latest_app_version
            .as_deref()
            .unwrap_or_else(|| self.min_supported_version())
    }

    pub fn is_admin(&self, user_id: &str) -> bool {
        self.admin_user_ids.iter().any(|id| id == user_id)
    }
}
