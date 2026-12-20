use std::sync::Arc;

use crate::config::Config;
use crate::middleware::RateLimiterStore;
use crate::supabase::Supabase;

/// Shared app state, Clone-able for Axum (all fields are Arc/cheap).
#[derive(Clone)]
pub struct AppState {
    pub config: Arc<Config>,
    pub http: reqwest::Client,
    pub supabase: Supabase,
    pub rate_limiter: RateLimiterStore,
}

impl AppState {
    pub fn new(config: Config) -> Self {
        let config = Arc::new(config);
        let http = reqwest::Client::new();
        Self {
            supabase: Supabase::new(config.clone(), http.clone()),
            config,
            http,
            rate_limiter: RateLimiterStore::new(),
        }
    }
}
