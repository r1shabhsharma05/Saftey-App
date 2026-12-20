//! SafeLife backend, Rust rewrite. Foundation unit: config, state,
//! error shape, middleware (CORS / security headers / body cap / rate
//! limiting / Supabase-JWT auth), Supabase REST client, system routes.
//! API parity with Backend/ (Express) is the contract.

pub mod config;
pub mod error;
pub mod middleware;
pub mod routes;
pub mod services;
pub mod state;
pub mod supabase;
pub mod time;
