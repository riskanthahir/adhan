-- ============================================================================
-- Migration 005: Security, Privilege, Index & Consistency Hardening for
--                public.push_test_jobs and public.claim_due_test_push_jobs()
--
-- Addresses findings from database migration audit without modifying
-- historical migrations:
--   1. Explicitly revokes table privileges on public.push_test_jobs from
--      PUBLIC, anon, and authenticated (in addition to RLS), and grants
--      required privileges to service_role.
--   2. Grants missing EXECUTE privilege on public.claim_due_test_push_jobs(int)
--      to service_role while keeping PUBLIC, anon, and authenticated revoked.
--   3. Adds event_key (UNIQUE), expires_at (CHECK > scheduled_at), updated_at
--      trigger, and bounded attempts CHECK (0 <= attempts <= 10) safely with
--      backward-compatible defaults via BEFORE INSERT trigger so existing
--      schedule-test-push inserts continue working unchanged.
--   4. Adds partial indexes for processing-lease recovery and pending expiry.
--   5. Hardens claim_due_test_push_jobs() with pg_catalog, public search_path,
--      bounded p_limit clamping, expiry filtering, and FOR UPDATE SKIP LOCKED.
-- ============================================================================

-- 1. Enforce RLS and strict role privileges on public.push_test_jobs
ALTER TABLE public.push_test_jobs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.push_test_jobs FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.push_test_jobs TO service_role;

-- 2. Add unique event_key, expires_at, and updated_at safely (non-breaking)
ALTER TABLE public.push_test_jobs
  ADD COLUMN IF NOT EXISTS event_key text,
  ADD COLUMN IF NOT EXISTS expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

UPDATE public.push_test_jobs
SET
  event_key = COALESCE(NULLIF(trim(event_key), ''), 'test-job:' || id::text),
  expires_at = COALESCE(expires_at, scheduled_at + interval '5 minutes'),
  updated_at = COALESCE(updated_at, created_at, now())
WHERE event_key IS NULL
   OR trim(event_key) = ''
   OR expires_at IS NULL;

ALTER TABLE public.push_test_jobs
  ALTER COLUMN event_key SET NOT NULL,
  ALTER COLUMN expires_at SET NOT NULL;

CREATE OR REPLACE FUNCTION public.set_push_test_jobs_defaults()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.id IS NULL THEN
    NEW.id := gen_random_uuid();
  END IF;

  IF NEW.event_key IS NULL OR trim(NEW.event_key) = '' THEN
    NEW.event_key := 'test-job:' || NEW.id::text;
  END IF;

  IF NEW.expires_at IS NULL THEN
    NEW.expires_at := NEW.scheduled_at + interval '5 minutes';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.set_push_test_jobs_defaults() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_push_test_jobs_defaults ON public.push_test_jobs;
CREATE TRIGGER trg_push_test_jobs_defaults
  BEFORE INSERT ON public.push_test_jobs
  FOR EACH ROW EXECUTE FUNCTION public.set_push_test_jobs_defaults();

DROP TRIGGER IF EXISTS trg_push_test_jobs_updated_at ON public.push_test_jobs;
CREATE TRIGGER trg_push_test_jobs_updated_at
  BEFORE UPDATE ON public.push_test_jobs
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- 3. Add uniqueness, expiry, and attempt-bound constraints idempotently
DO $constraints$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'uq_push_test_jobs_event_key'
      AND conrelid = 'public.push_test_jobs'::regclass
  ) THEN
    ALTER TABLE public.push_test_jobs
      ADD CONSTRAINT uq_push_test_jobs_event_key UNIQUE (event_key);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_push_test_jobs_attempts'
      AND conrelid = 'public.push_test_jobs'::regclass
  ) THEN
    ALTER TABLE public.push_test_jobs
      ADD CONSTRAINT chk_push_test_jobs_attempts
      CHECK (attempts >= 0 AND attempts <= 10);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'chk_push_test_jobs_expiry_after_schedule'
      AND conrelid = 'public.push_test_jobs'::regclass
  ) THEN
    ALTER TABLE public.push_test_jobs
      ADD CONSTRAINT chk_push_test_jobs_expiry_after_schedule
      CHECK (expires_at > scheduled_at);
  END IF;
END;
$constraints$;

-- 4. Indexes for expired processing leases and pending expiry sweeps
CREATE INDEX IF NOT EXISTS idx_push_test_jobs_processing_lease
  ON public.push_test_jobs (scheduled_at, expires_at)
  WHERE status = 'processing';

CREATE INDEX IF NOT EXISTS idx_push_test_jobs_pending_expires
  ON public.push_test_jobs (expires_at)
  WHERE status = 'pending';

-- 5. Harden claim_due_test_push_jobs() and grant EXECUTE to service_role
CREATE OR REPLACE FUNCTION public.claim_due_test_push_jobs(p_limit int DEFAULT 20)
RETURNS SETOF public.push_test_jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_limit int := LEAST(GREATEST(COALESCE(p_limit, 20), 1), 100);
BEGIN
  RETURN QUERY
  WITH due_jobs AS (
    SELECT j_sel.id
    FROM public.push_test_jobs AS j_sel
    WHERE j_sel.status = 'pending'
      AND j_sel.scheduled_at <= now()
      AND j_sel.expires_at > now()
      AND j_sel.attempts < 3
    ORDER BY j_sel.scheduled_at ASC
    LIMIT v_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE public.push_test_jobs AS j
  SET status = 'processing',
      attempts = j.attempts + 1
  FROM due_jobs
  WHERE j.id = due_jobs.id
  RETURNING j.*;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_due_test_push_jobs(int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_due_test_push_jobs(int) TO service_role;
