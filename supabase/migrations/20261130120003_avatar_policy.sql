-- SafeLife — avatar size/MIME enforced in Storage policies (hunt D11 / L-21, Low).
--
-- WHY: avatar size (5 MB) and type (JPEG/PNG/GIF/WebP) were enforced
-- only by bucket metadata (migration 20261115120001_avatars_storage_limits.sql)
-- and by magic-byte checks in the app (mobile-app/app/(tabs)/explore.tsx,
-- utils/mediaValidation.ts). The owner-folder policies in
-- 20261022120000_rls_owner_only.sql never looked at what was uploaded,
-- so a tampered client holding its own valid session could store
-- arbitrary bytes in its own avatar slot. This migration recreates
-- those two policies with the same limits as WITH CHECK conditions,
-- so the database enforces them too. (Note: the bucket-level UPDATE
-- in 20261115120001 is live, not commented out — the hunt's wording
-- notwithstanding — so this file adds the policy layer on top of it
-- and re-asserts the bucket values idempotently.)
--
-- HOW: Storage populates storage.objects.metadata (mimetype, size)
-- from the upload; the policy reads it back. The app always uploads
-- with an explicit contentType from detectImageMime
-- (explore.tsx:231), so metadata is present on the legitimate path.
-- The existing owner-folder checks are preserved verbatim; only the
-- size/MIME conditions are added. SELECT/DELETE are unchanged —
-- reads need no type check, and the size limit is a write concern.
--
-- APPLY: Supabase Dashboard → SQL Editor → paste → Run
-- (project: safelife / xkfrsjtfbylhhrvibmxk, ap-south-1).
-- IDEMPOTENT: safe to re-run (bucket upsert + drop-then-create policies).
-- VERIFY (after apply — OWNER-STEP, live):
--   -- one real avatar upload from the app must still succeed, and
--   -- an upload of a >5 MB or non-image file to the caller's own
--   -- folder must 403. If the legitimate upload 403s, the Storage
--   -- API is not populating metadata at policy-check time on this
--   -- project: drop these two policies and re-create them from
--   -- 20261022120000_rls_owner_only.sql (folder check only), and
--   -- rely on the bucket file_size_limit / allowed_mime_types.

-- ── 1. Re-assert bucket limits (same values as 20261115120001) ───────────
update storage.buckets
set file_size_limit = 5242880,
    allowed_mime_types = array['image/jpeg', 'image/png', 'image/gif', 'image/webp']
where id = 'avatars';

-- ── 2. Insert: own folder + image MIME + <= 5 MB ─────────────────────────
drop policy if exists "avatars_owner_insert" on storage.objects;
create policy "avatars_owner_insert" on storage.objects
  for insert
  with check (
    bucket_id = 'avatars'
    and (storage.foldername(name))[1] = auth.uid()::text
    and (metadata ->> 'mimetype') in ('image/jpeg', 'image/png', 'image/gif', 'image/webp')
    and (metadata ->> 'size')::bigint <= 5242880
  );

-- ── 3. Update: same checks on the new row ────────────────────────────────
drop policy if exists "avatars_owner_update" on storage.objects;
create policy "avatars_owner_update" on storage.objects
  for update
  using (
    bucket_id = 'avatars'
    and (storage.foldername(name))[1] = auth.uid()::text
  )
  with check (
    bucket_id = 'avatars'
    and (storage.foldername(name))[1] = auth.uid()::text
    and (metadata ->> 'mimetype') in ('image/jpeg', 'image/png', 'image/gif', 'image/webp')
    and (metadata ->> 'size')::bigint <= 5242880
  );
