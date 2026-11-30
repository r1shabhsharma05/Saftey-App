-- Auth fixes, 30 Nov 2026 (audit step 1: H2 / L8 / M1).
--
-- 1. profiles.date_of_birth (M1): the server-owned age-gate column.
--    The DOB lived only in user_metadata, which the user can rewrite
--    via updateUser — so the server gate (requireUser) reads this
--    column instead. NO backfill from user_metadata: that value is
--    self-attested, and copying it here would launder a user's own
--    claim into the server-owned column (hunt N-06). Rows with no
--    DOB stay NULL and the gate allows them until the DOB is
--    recorded through a server-checked path (signup/complete,
--    /auth/profile/dob, or the app's ensureProfile on first login).
--    A DOB under 13 can never be written at all: the age-gate
--    trigger in §2 rejects it at the DB layer, so even a direct
--    PostgREST UPDATE by the row owner cannot self-attest an adult
--    DOB (N-06). NULL stays allowed — the gate fail-opens on NULL
--    by owner decision (M-18), and this migration must not lock
--    legitimate users out of SOS.
-- 2. Triggers: immutability (once set, never changes) + age gate
--    (age >= 13 on every insert/update). Only NULL -> value is
--    allowed. A wrong DOB on record needs a manual fix: drop the
--    triggers, correct the value, re-create the triggers.
-- 3. Unique constraint on profiles.phone (H2/L8): re-registering
--    the same phone used to create a duplicate identity. This is
--    applied ONLY when no duplicate phones exist — if they do, the
--    migration reports them with a WARNING and skips the index
--    (check-first pattern, same as profiles_unique_id_idx): merge /
--    dedupe those rows first, then re-run. Do NOT apply blindly.
--    Enforcement note (M-16): this index is the second line of
--    defence, not the first. The first is the server pre-check in
--    signup/complete (Backend/routes/auth.js), which rejects a phone
--    that already has a profile before any Auth user is created —
--    the index alone cannot stop a duplicate, because owner-RLS
--    lets any authenticated user INSERT their own profiles row
--    directly via PostgREST. Apply order: (1) duplicate-cleanup
--    pass on live (owner step — see §3), (2) this migration,
--    (3) confirm the server pre-check is live; only then is a
--    phone truly unique.
--
-- APPLY: Supabase Dashboard → SQL Editor → paste → Run
-- (project: safelife / xkfrsjtfbylhhrvibmxk, ap-south-1).
-- PREPARED, NOT APPLIED — this file has not been run against live.
-- IDEMPOTENT: safe to re-run. ADD COLUMN IF NOT EXISTS + the
-- duplicate check + CREATE OR REPLACE FUNCTION + DROP TRIGGER IF
-- EXISTS are all no-ops when the live state already matches. No
-- data is deleted and no DOB is copied from user_metadata: rows
-- with no DOB stay NULL until a server-checked path records one.
-- VERIFY (after apply):
--   select column_name, data_type, is_nullable
--     from information_schema.columns
--     where table_schema = 'public' and table_name = 'profiles'
--     and column_name in ('date_of_birth', 'phone');
--   select indexname from pg_indexes
--     where schemaname = 'public' and tablename = 'profiles'
--     and indexname = 'profiles_phone_unique_idx';
--   select tgname from pg_trigger
--     where tgrelid = 'public.profiles'::regclass
--     and tgname in ('profiles_dob_immutable_trigger', 'profiles_dob_age_gate_trigger');
--   -- age gate live-check (must raise): insert a row with
--   -- date_of_birth = current_date - interval '10 years' into a
--   -- throwaway profile, expect 'date_of_birth must be at least 13 years ago'.

-- ── 1. date_of_birth column ──────────────────────────────────────────
alter table public.profiles
  add column if not exists date_of_birth date;

-- No backfill (N-06): auth.users.raw_user_meta_data is user-writable
-- via updateUser, so copying it here would freeze a self-attested
-- DOB into the server-owned column. DOBs enter this column only
-- through server-checked paths (signup/complete, /auth/profile/dob).

-- ── 2. immutability trigger ──────────────────────────────────────────
create or replace function public.profiles_dob_immutable()
returns trigger
language plpgsql
as $$
begin
  -- Once set, the DOB can never change. Only NULL -> value is
  -- allowed; an identical re-set is a no-op and passes.
  if old.date_of_birth is not null
     and new.date_of_birth is distinct from old.date_of_birth then
    raise exception 'profiles.date_of_birth is immutable once set';
  end if;
  return new;
end;
$$;

drop trigger if exists profiles_dob_immutable_trigger on public.profiles;
create trigger profiles_dob_immutable_trigger
  before update of date_of_birth on public.profiles
  for each row execute function public.profiles_dob_immutable();

-- ── 2b. age-gate trigger (N-06): age >= 13 at the DB layer ─────────────
-- A CHECK constraint cannot do this: current_date is not immutable,
-- and Postgres forbids non-immutable expressions in CHECK. A trigger
-- fires for every role (user, app, service_role), so no path —
-- server route, ensureProfile, or direct PostgREST UPDATE by the
-- row owner — can write a sub-13 DOB. NULL is allowed: the gate
-- fail-opens on NULL by owner decision (M-18).
create or replace function public.profiles_dob_age_gate()
returns trigger
language plpgsql
as $$
begin
  if new.date_of_birth is not null
     and new.date_of_birth > current_date - interval '13 years' then
    raise exception 'profiles.date_of_birth must be at least 13 years ago';
  end if;
  return new;
end;
$$;

drop trigger if exists profiles_dob_age_gate_trigger on public.profiles;
create trigger profiles_dob_age_gate_trigger
  before insert or update of date_of_birth on public.profiles
  for each row execute function public.profiles_dob_age_gate();

-- ── 3. unique constraint on phone (H2/L8) ───────────────────────────
-- Applied only when the existing rows allow it — duplicates would
-- fail the whole migration, so check first; a collision is
-- reported, not papered over.
do $$
begin
  if not exists (
    select 1 from pg_indexes
    where schemaname = 'public' and indexname = 'profiles_phone_unique_idx'
  ) and not exists (
    select phone from public.profiles
    where phone is not null and phone <> ''
    group by phone having count(*) > 1
  ) then
    create unique index profiles_phone_unique_idx
      on public.profiles (phone);
  elsif exists (
    select phone from public.profiles
    where phone is not null and phone <> ''
    group by phone having count(*) > 1
  ) then
    raise warning 'profiles_phone_unique_idx NOT created: duplicate phones exist — dedupe first: select phone, count(*) from public.profiles group by phone having count(*) > 1;';
  end if;
end $$;
