-- SafeLife — 2026-11-30 security fixes (M-20 code hashes + M-11 SOS dedup).
--
-- PREPARED, NOT APPLIED. Apply with the project's normal migration
-- flow (Supabase dashboard / CLI); nothing here runs itself.
--
-- ── Section A: verification-code hashes go scrypt (M-20) ──────────────
--
-- Old format (still valid for codes issued before the switch):
--   code_hash = 64 lowercase hex chars (salted SHA-256 of the 6-digit
--   code), code_salt = the per-code salt hex.
-- New format (Backend/services/codeHash.js, scrypt via Node crypto):
--   code_hash = 'scrypt$<saltHex>$<derivedHex>' (scrypt N=16384 r=8
--   p=1, keylen 64, 16-byte random salt), code_salt = NULL.
-- The format is self-describing by prefix, so verify reads
-- code_hash alone and falls back to the legacy salted-SHA-256 check
-- (with the stored code_salt) only for old rows. No data migration:
-- codes live 10 minutes, so every legacy hash expires naturally;
-- there is nothing to re-hash, and a successful legacy verify
-- consumes the code (verification is cleared), so no legacy hash
-- ever survives to be re-hashed. These COMMENTs document the
-- transition on the three code tables; the columns themselves are
-- unchanged (text, nullable salt).
--
-- The DO blocks keep this migration idempotent and safe to apply
-- even if a table was renamed/dropped in the meantime.
do $$
begin
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'guardians'
               and column_name = 'code_hash') then
    comment on column public.guardians.code_hash is
      'M-20 (2026-11-30): scrypt hash, format scrypt$<saltHex>$<derivedHex> (salt null); legacy rows are 64 hex chars of salted SHA-256 with code_salt set. Verify via Backend/services/codeHash.js.';
  end if;
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'signup_codes'
               and column_name = 'code_hash') then
    comment on column public.signup_codes.code_hash is
      'M-20 (2026-11-30): scrypt hash, format scrypt$<saltHex>$<derivedHex> (salt null); legacy rows are 64 hex chars of salted SHA-256 with code_salt set. Verify via Backend/services/codeHash.js.';
  end if;
  if exists (select 1 from information_schema.columns
             where table_schema = 'public' and table_name = 'login_codes'
               and column_name = 'code_hash') then
    comment on column public.login_codes.code_hash is
      'M-20 (2026-11-30): scrypt hash, format scrypt$<saltHex>$<derivedHex> (salt null); legacy rows are 64 hex chars of salted SHA-256 with code_salt set. Verify via Backend/services/codeHash.js.';
  end if;
end $$;

-- ── Section B: SOS idempotency key (M-11) ─────────────────────────────
--
-- client_alert_id is the app's idempotency key for one SOS
-- attempt-set (a UUID string, one per SOS attempt-set; the mobile
-- client sends it as `clientAlertId`). The server dedups per owner
-- within 24 h in memory first; this column + unique index make the
-- same guarantee hold across instances once the Postgres mirror is
-- the shared store. NULL for alerts created before the field
-- existed (and for any alert whose client sent none) — the partial
-- index only covers non-NULL keys, so legacy rows never collide.
alter table public.sos_alerts
  add column if not exists client_alert_id text;

create unique index if not exists sos_alerts_owner_client_alert_id_idx
  on public.sos_alerts (owner_id, client_alert_id)
  where client_alert_id is not null;

comment on column public.sos_alerts.client_alert_id is
  'M-11 (2026-11-30): client idempotency key for one SOS attempt-set (UUID string, field name clientAlertId). Second POST with the same key returns the existing alert. NULL for pre-field alerts.';
