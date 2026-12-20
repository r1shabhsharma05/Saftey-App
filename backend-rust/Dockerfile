# SafeLife backend (Rust) — build definition for a later Render deploy.
# Multi-stage: cargo release build, slim runtime, non-root.
# PORT env is read by the binary (config.rs, default 5000).

FROM rust:1-bookworm AS builder
WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo build --release --locked && cp target/release/safelife-backend-rust /usr/local/bin/

FROM debian:bookworm-slim
# ca-certificates: outbound HTTPS (Supabase/httpSMS/Telegram/...).
# tzdata: places unit reads system zoneinfo for local-time risk scoring.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates tzdata \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --no-create-home safelife
COPY --from=builder /usr/local/bin/safelife-backend-rust /usr/local/bin/safelife-backend-rust
USER safelife
EXPOSE 5000
CMD ["/usr/local/bin/safelife-backend-rust"]
