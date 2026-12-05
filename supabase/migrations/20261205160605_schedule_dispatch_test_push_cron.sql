-- ============================================================================
-- Migration 004: Idempotently Schedule Background Test-Push Dispatcher Cron Job
--
-- Schedules ONLY:
--   jobname  : my_adhan_dispatch_test_push
--   schedule : * * * * * (every minute)
--   command  : SELECT public.invoke_my_adhan_edge_function('dispatch-test-push');
--
-- Preserves existing production cron jobs untouched:
--   - my_adhan_dispatch_prayer_push
--   - my_adhan_cleanup_subscriptions
--
-- Relies on the existing Vault-backed helper created in migration
-- 20261127000002_pg_cron_scheduler.sql (project_url + cron_secret in Vault).
-- ============================================================================

DO $do$
DECLARE
  v_existing_job record;
BEGIN
  IF to_regclass('cron.job') IS NULL THEN
    RAISE EXCEPTION
      'pg_cron extension (cron.job) is not available. Apply migration 20261127000002_pg_cron_scheduler.sql first.';
  END IF;

  IF to_regprocedure('public.invoke_my_adhan_edge_function(text)') IS NULL THEN
    RAISE EXCEPTION
      'Helper function public.invoke_my_adhan_edge_function(text) is missing. Apply migration 20261127000002_pg_cron_scheduler.sql first.';
  END IF;

  -- Remove any existing job(s) with this exact name to prevent duplicates,
  -- without touching my_adhan_dispatch_prayer_push or my_adhan_cleanup_subscriptions.
  FOR v_existing_job IN
    SELECT jobid
    FROM cron.job
    WHERE jobname = 'my_adhan_dispatch_test_push'
  LOOP
    PERFORM cron.unschedule(v_existing_job.jobid);
  END LOOP;

  PERFORM cron.schedule(
    'my_adhan_dispatch_test_push',
    '* * * * *',
    $cron$SELECT public.invoke_my_adhan_edge_function('dispatch-test-push');$cron$
  );
END;
$do$;
