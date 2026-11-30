-- SafeLife — `evidence` Storage bucket + owner-bound policies (hunt N-04, High).
--
-- WHY: the app uploads SOS audio/video chunks to bucket `evidence`
-- with the publishable anon key (mobile-app/utils/evidenceQueue.ts:126),
-- but no migration ever created the bucket or any policy for it —
-- the whole Evidence Vault trust model rested on a dashboard-only
-- configuration invisible in the repo. If the bucket was public or
-- permissive, any anon-key holder could read other victims' SOS
-- recordings; if no policy existed, uploads 403'd and evidence
-- silently never landed.
--
-- Paths (mobile-app/utils/evidenceChunks.ts): `<alertId>/<kind>-NNNN.(m4a|mp4|mov)`,
-- alertId a UUID. The first folder segment is the alert id, NOT the
-- user id, so the avatars foldername = auth.uid() check cannot apply
-- directly. Ownership is proven through the alert row instead: the
-- SECURITY DEFINER helper below reads public.sos_alerts (owner_id
-- column, migration 20261115080000_run2_owner_proof_ledger.sql),
-- bypassing that table's deny-all RLS — a plain policy query from
-- the authenticated role could never see the row. A chunk can only
-- be written/read under an alert the caller owns, and only at a
-- well-formed chunk path (no traversal, no nesting, no overwrite
-- of another alert's folder).
--
-- Limits mirror the app (evidenceChunks.ts): 25 MB per chunk
-- (EVIDENCE_MAX_CHUNK_BYTES) and the three MIME types the uploader
-- actually sends (evidenceQueue.ts mimeFor): audio/mp4, video/mp4,
-- video/quicktime. Bucket-level file_size_limit / allowed_mime_types
-- are the enforcement the Storage API applies; the policies add the
-- ownership + path-shape checks.
--
-- The backend vault reads chunks with the service_role key
-- (Backend/services/evidenceVault.js), which bypasses storage RLS,
-- so these policies cannot break vault verification.
--
-- APPLY: Supabase Dashboard → SQL Editor → paste → Run
-- (project: safelife / xkfrsjtfbylhhrvibmxk, ap-south-1).
-- IDEMPOTENT: safe to re-run (bucket upsert + drop-then-create policies).
-- VERIFY (after apply — OWNER-STEP U2, live state):
--   select id, public, file_size_limit, allowed_mime_types
--     from storage.buckets where id = 'evidence';
--   select policyname, cmd from pg_policies
--     where schemaname = 'storage' and tablename = 'objects'
--     and policyname like 'evidence_%';
--   -- and confirm an anon-key upload to another user's alert 403s,
--   -- while the owning app's own chunk upload still succeeds.

-- ── 1. Bucket (private, 25 MB, audio/video only) ────────────────────────
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'evidence',
  'evidence',
  false,
  26214400,
  array['audio/mp4', 'video/mp4', 'video/quicktime']
)
on conflict (id) do update set
  public = false,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

-- ── 2. Ownership helper (SECURITY DEFINER: reads past sos_alerts RLS) ───
-- Returns false for anything that is not a UUID-shaped alert id, so a
-- malformed folder segment can never throw inside a policy check.
create or replace function public.user_owns_alert(p_alert_id text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.sos_alerts
    where p_alert_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      and id = p_alert_id::uuid
      and owner_id = auth.uid()::text
  );
$$;

-- ── 3. Policies: owner-only, well-formed chunk paths only ────────────────
-- Path shape enforced in every policy: <alert-uuid>/<audio|video>-NNNN.(m4a|mp4|mov)
-- (matches isValidEvidencePath in mobile-app/utils/evidenceChunks.ts).

drop policy if exists "evidence_owner_insert" on storage.objects;
create policy "evidence_owner_insert" on storage.objects
  for insert
  with check (
    bucket_id = 'evidence'
    and name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/(audio|video)-[0-9]{4}\.(m4a|mp4|mov)$'
    and public.user_owns_alert((storage.foldername(name))[1])
  );

drop policy if exists "evidence_owner_select" on storage.objects;
create policy "evidence_owner_select" on storage.objects
  for select
  using (
    bucket_id = 'evidence'
    and public.user_owns_alert((storage.foldername(name))[1])
  );

drop policy if exists "evidence_owner_update" on storage.objects;
create policy "evidence_owner_update" on storage.objects
  for update
  using (
    bucket_id = 'evidence'
    and public.user_owns_alert((storage.foldername(name))[1])
  )
  with check (
    bucket_id = 'evidence'
    and name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/(audio|video)-[0-9]{4}\.(m4a|mp4|mov)$'
    and public.user_owns_alert((storage.foldername(name))[1])
  );

drop policy if exists "evidence_owner_delete" on storage.objects;
create policy "evidence_owner_delete" on storage.objects
  for delete
  using (
    bucket_id = 'evidence'
    and public.user_owns_alert((storage.foldername(name))[1])
  );
