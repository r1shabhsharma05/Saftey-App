use std::net::SocketAddr;

use safelife_backend_rust::config::Config;
use safelife_backend_rust::routes::router;
use safelife_backend_rust::state::AppState;

#[tokio::main]
async fn main() {
    let config = Config::from_env();
    let port = config.port; // PORT env, default 5000 (server.js)
    let app = router(AppState::new(config));
    let addr = SocketAddr::from(([0, 0, 0, 0], port));
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .expect("bind failed");
    println!("🚀 Server running on port {port}");
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await
    .expect("server failed");
}
