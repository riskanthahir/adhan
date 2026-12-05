import {
  getColomboNowParts,
  getCorsHeaders,
  getSupabaseAdmin,
  getValidatedVapidConfig,
  jsonResponse,
  resolveDistrictAndZone,
  sendEncryptedPush,
  verifyCronSecret,
} from '../_shared/security.ts';

const CLAIM_BATCH_SIZE = 10;
const CONCURRENCY_LIMIT = 5;
const PUSH_SEND_TIMEOUT_MS = 12_000;
const JOB_VALIDITY_WINDOW_MS = 5 * 60 * 1000; // Matches schedule-test-push 5-minute expiresAt window
const STALE_PROCESSING_LEASE_MS = 3 * 60 * 1000; // Strictly > max invocation time (~30s) so active workers are never preempted
const MAX_ATTEMPTS = 3;
const RETRY_MIN_REMAINING_MS = 65_000; // Needs >1 minute before expiry for the next pg_cron tick
const MAX_TEST_PUSH_TTL_SECONDS = 300;

const PERMANENT_HTTP_STATUSES = new Set([400, 401, 403, 405, 406, 412, 413, 414, 415, 422, 431]);
const RETRYABLE_HTTP_STATUSES = new Set([408, 425, 429]);

interface ClaimedTestPushJob {
  id: string;
  device_uuid: string;
  scheduled_at: string;
  status: 'pending' | 'processing' | 'sent' | 'failed' | 'cancelled';
  created_at: string;
  sent_at: string | null;
  error_message: string | null;
  attempts: number;
}

interface PushSendResult {
  ok: boolean;
  statusCode: number | null;
  error: string | null;
  expired: boolean;
  uncertain: boolean;
}

function logStructured(
  level: 'info' | 'warn' | 'error' | 'critical',
  event: string,
  meta: Record<string, unknown> = {}
): void {
  const entry = JSON.stringify({
    ts: new Date().toISOString(),
    service: 'dispatch-test-push',
    level,
    event,
    ...meta,
  });
  if (level === 'critical' || level === 'error') {
    console.error(entry);
  } else if (level === 'warn') {
    console.warn(entry);
  } else {
    console.info(entry);
  }
}

function sanitizeErrorMessage(input: string | null | undefined, fallback = 'Push delivery failed'): string {
  if (!input || !input.trim()) return fallback;
  return input
    .replace(/https?:\/\/([a-zA-Z0-9.-]+)\/[^\s"'`<>]+/g, 'https://$1/[redacted]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted-token]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

function isRetryableHttpFailure(statusCode: number | null): boolean {
  if (statusCode === null) {
    // Null status indicates network drop or timeout; delivery result is uncertain
    return false;
  }
  if (PERMANENT_HTTP_STATUSES.has(statusCode)) {
    return false;
  }
  return RETRYABLE_HTTP_STATUSES.has(statusCode) || (statusCode >= 500 && statusCode <= 599);
}

async function sendEncryptedPushWithTimeout(
  params: Parameters<typeof sendEncryptedPush>[0],
  timeoutMs: number
): Promise<PushSendResult> {
  let timerId: number | undefined;
  try {
    const result = await Promise.race([
      sendEncryptedPush(params),
      new Promise<never>((_, reject) => {
        timerId = setTimeout(() => {
          reject(new Error(`Push provider timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
      }),
    ]);
    return {
      ok: result.ok,
      statusCode: result.statusCode,
      error: result.error,
      expired: result.expired,
      uncertain: !result.ok && result.statusCode === null,
    };
  } catch (err) {
    return {
      ok: false,
      statusCode: null,
      error: sanitizeErrorMessage(err instanceof Error ? err.message : String(err), 'Push transport exception'),
      expired: false,
      uncertain: true,
    };
  } finally {
    if (timerId !== undefined) {
      clearTimeout(timerId);
    }
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: getCorsHeaders(req) });
  }

  if (req.method !== 'POST') {
    return jsonResponse(req, { error: 'Method not allowed.' }, 405);
  }

  if (!verifyCronSecret(req)) {
    logStructured('warn', 'unauthorized_cron_attempt');
    return jsonResponse(req, { error: 'Unauthorized cron trigger.' }, 401);
  }

  const processedAt = new Date().toISOString();

  try {
    const supabase = getSupabaseAdmin();
    const vapid = getValidatedVapidConfig();

    if (!vapid.configured) {
      logStructured('error', 'vapid_not_configured', { vapidStatus: vapid.status });
      return jsonResponse(
        req,
        { ok: false, error: 'Push notification signing keys are not configured.' },
        503
      );
    }

    let claimedCount = 0;
    let sentCount = 0;
    let failedCount = 0;
    let expiredCount = 0;

    // 1. Safe expiry handling BEFORE claiming:
    //    a) Pending jobs past scheduled_at + 5 min validity window cannot be claimed and become failed/expired.
    //    b) Processing jobs are NEVER touched while within (validity + 3 min lease), preventing expiry races
    //       with active dispatchers. Only orphaned processing jobs past lease expiry are reconciled.
    const nowMs = Date.now();
    const pendingExpiryCutoffIso = new Date(nowMs - JOB_VALIDITY_WINDOW_MS).toISOString();
    const processingLeaseCutoffIso = new Date(
      nowMs - JOB_VALIDITY_WINDOW_MS - STALE_PROCESSING_LEASE_MS
    ).toISOString();

    const { data: expiredPendingRows, error: expPendingErr } = await supabase
      .from('push_test_jobs')
      .update({
        status: 'failed',
        error_message: 'Job expired after 5-minute dispatch validity window elapsed.',
      })
      .eq('status', 'pending')
      .lte('scheduled_at', pendingExpiryCutoffIso)
      .select('id');

    if (expPendingErr) {
      logStructured('error', 'expire_pending_jobs_failed', { error: expPendingErr.message });
    } else if (expiredPendingRows && expiredPendingRows.length > 0) {
      expiredCount += expiredPendingRows.length;
      logStructured('info', 'expired_stale_pending_jobs', { count: expiredPendingRows.length });
    }

    const { data: staleProcessingRows, error: staleSelectErr } = await supabase
      .from('push_test_jobs')
      .select('id, scheduled_at')
      .eq('status', 'processing')
      .lte('scheduled_at', processingLeaseCutoffIso)
      .limit(50);

    if (staleSelectErr) {
      logStructured('error', 'select_stale_processing_jobs_failed', { error: staleSelectErr.message });
    } else if (staleProcessingRows && staleProcessingRows.length > 0) {
      const staleIds = staleProcessingRows.map((row) => row.id);
      const idempotencyKeys = staleIds.map((id) => `test-job:${id}`);
      const { data: existingLogs, error: logLookupErr } = await supabase
        .from('notification_logs')
        .select('idempotency_key, status, updated_at')
        .in('idempotency_key', idempotencyKeys);

      if (logLookupErr) {
        logStructured('error', 'stale_processing_log_lookup_failed', { error: logLookupErr.message });
      } else {
        const logMap = new Map(
          (existingLogs ?? []).map((entry) => [String(entry.idempotency_key), entry])
        );

        for (const staleJob of staleProcessingRows) {
          const matchedLog = logMap.get(`test-job:${staleJob.id}`);
          if (matchedLog?.status === 'sent') {
            const { error: reconcileErr } = await supabase
              .from('push_test_jobs')
              .update({
                status: 'sent',
                sent_at: matchedLog.updated_at ?? processedAt,
                error_message: null,
              })
              .eq('id', staleJob.id)
              .eq('status', 'processing');

            if (reconcileErr) {
              logStructured('error', 'reconcile_stale_sent_job_failed', {
                jobId: staleJob.id,
                error: reconcileErr.message,
              });
            }
          } else {
            const { data: expiredProc, error: expProcErr } = await supabase
              .from('push_test_jobs')
              .update({
                status: 'failed',
                error_message: 'Job expired after processing lease elapsed without completion.',
              })
              .eq('id', staleJob.id)
              .eq('status', 'processing')
              .select('id');

            if (expProcErr) {
              logStructured('error', 'expire_stale_processing_job_failed', {
                jobId: staleJob.id,
                error: expProcErr.message,
              });
            } else if (expiredProc && expiredProc.length > 0) {
              expiredCount += expiredProc.length;
              logStructured('warn', 'expired_orphaned_processing_job', { jobId: staleJob.id });
            }
          }
        }
      }
    }

    // 2. Atomically claim due pending jobs via PostgreSQL FOR UPDATE SKIP LOCKED RPC
    const { data: rpcJobs, error: rpcErr } = await supabase.rpc('claim_due_test_push_jobs', {
      p_limit: CLAIM_BATCH_SIZE,
    });

    if (rpcErr || !Array.isArray(rpcJobs)) {
      logStructured('error', 'claim_due_test_push_jobs_failed', {
        error: rpcErr?.message ?? 'Invalid RPC return payload',
      });
      return jsonResponse(
        req,
        { ok: false, error: 'Failed to claim due background test push jobs.' },
        500
      );
    }

    const claimedJobs = rpcJobs as ClaimedTestPushJob[];
    claimedCount = claimedJobs.length;

    const processSingleJob = async (job: ClaimedTestPushJob): Promise<void> => {
      const eventKey = `test-job:${job.id}`;
      const scheduledAtMs = new Date(job.scheduled_at).getTime();
      const expiresAtMs = scheduledAtMs + JOB_VALIDITY_WINDOW_MS;
      const attemptNowMs = Date.now();
      const colombo = getColomboNowParts(new Date(attemptNowMs));
      const attemptIso = new Date(attemptNowMs).toISOString();

      try {
        // Guard: Never process or send a job whose validity window has elapsed
        if (!Number.isFinite(scheduledAtMs) || attemptNowMs >= expiresAtMs) {
          const { error: expUpdateErr } = await supabase
            .from('push_test_jobs')
            .update({
              status: 'failed',
              error_message: 'Job expired before push dispatch.',
            })
            .eq('id', job.id)
            .eq('status', 'processing');

          if (expUpdateErr) {
            logStructured('error', 'mark_claimed_expired_failed', {
              jobId: job.id,
              error: expUpdateErr.message,
            });
            failedCount++;
          } else {
            expiredCount++;
          }
          return;
        }

        // Guard: Deduplicate against notification_logs if a prior delivery already succeeded or permanently expired
        const { data: existingLog, error: existingLogErr } = await supabase
          .from('notification_logs')
          .select('id, status, updated_at')
          .eq('idempotency_key', eventKey)
          .maybeSingle();

        if (existingLogErr) {
          logStructured('error', 'notification_log_lookup_failed', {
            jobId: job.id,
            error: existingLogErr.message,
          });
          await supabase
            .from('push_test_jobs')
            .update({
              status: 'failed',
              error_message: 'Internal delivery ledger lookup failed.',
            })
            .eq('id', job.id)
            .eq('status', 'processing');
          failedCount++;
          return;
        }

        if (existingLog?.status === 'sent') {
          const { error: syncSentErr } = await supabase
            .from('push_test_jobs')
            .update({
              status: 'sent',
              sent_at: existingLog.updated_at ?? attemptIso,
              error_message: null,
            })
            .eq('id', job.id)
            .eq('status', 'processing');

          if (syncSentErr) {
            logStructured('error', 'sync_existing_sent_job_failed', {
              jobId: job.id,
              error: syncSentErr.message,
            });
            failedCount++;
          } else {
            logStructured('info', 'skipped_duplicate_already_sent', { jobId: job.id });
          }
          return;
        }

        if (existingLog?.status === 'expired') {
          await supabase
            .from('push_test_jobs')
            .update({
              status: 'failed',
              error_message: 'Push subscription was previously reported expired.',
            })
            .eq('id', job.id)
            .eq('status', 'processing');
          failedCount++;
          return;
        }

        // Load device and push subscription with explicit error handling
        const { data: dev, error: devErr } = await supabase
          .from('devices')
          .select('id, device_id, district_id, zone_id')
          .eq('id', job.device_uuid)
          .maybeSingle();

        if (devErr) {
          logStructured('error', 'device_lookup_failed', { jobId: job.id, error: devErr.message });
          await supabase
            .from('push_test_jobs')
            .update({
              status: 'failed',
              error_message: 'Database error loading target device.',
            })
            .eq('id', job.id)
            .eq('status', 'processing');
          failedCount++;
          return;
        }

        const { data: sub, error: subErr } = await supabase
          .from('push_subscriptions')
          .select('id, endpoint, p256dh_key, auth_key, status, failure_count')
          .eq('device_uuid', job.device_uuid)
          .maybeSingle();

        if (subErr) {
          logStructured('error', 'subscription_lookup_failed', { jobId: job.id, error: subErr.message });
          await supabase
            .from('push_test_jobs')
            .update({
              status: 'failed',
              error_message: 'Database error loading push subscription.',
            })
            .eq('id', job.id)
            .eq('status', 'processing');
          failedCount++;
          return;
        }

        if (!dev || !sub || sub.status !== 'active') {
          const reason = !dev
            ? 'Registered device not found.'
            : !sub
            ? 'Push subscription record missing.'
            : `Push subscription is not active (status: ${sub.status}).`;

          const { error: failMetaErr } = await supabase
            .from('push_test_jobs')
            .update({ status: 'failed', error_message: reason })
            .eq('id', job.id)
            .eq('status', 'processing');

          if (failMetaErr) {
            logStructured('error', 'mark_inactive_sub_failed', {
              jobId: job.id,
              error: failMetaErr.message,
            });
          }
          failedCount++;
          return;
        }

        const remainingSeconds = Math.floor((expiresAtMs - Date.now()) / 1000);
        if (remainingSeconds <= 0) {
          const { error: expErr } = await supabase
            .from('push_test_jobs')
            .update({ status: 'failed', error_message: 'Job validity window expired prior to send.' })
            .eq('id', job.id)
            .eq('status', 'processing');
          if (expErr) {
            logStructured('error', 'mark_pre_send_expired_failed', { jobId: job.id, error: expErr.message });
            failedCount++;
          } else {
            expiredCount++;
          }
          return;
        }

        const ttlSeconds = Math.max(1, Math.min(MAX_TEST_PUSH_TTL_SECONDS, remainingSeconds));
        const zoneInfo = resolveDistrictAndZone(dev.district_id);
        const testTimeHHMM = colombo.formattedTime.slice(0, 5);
        // Valid RFC 8030 / APNs topic: <= 32 URL-safe characters, unique per job
        const topic = `tst-${job.id.replace(/-/g, '').slice(0, 28)}`;

        const result = await sendEncryptedPushWithTimeout(
          {
            endpoint: sub.endpoint,
            p256dhKey: sub.p256dh_key,
            authKey: sub.auth_key,
            ttlSeconds,
            topic,
            payload: {
              title: 'My Adhan — Background Test Notification',
              body: `Scheduled lock-screen push arrived for ${zoneInfo.districtName} (${zoneInfo.zoneName}). Tap to open My Adhan.`,
              prayer: 'test',
              prayerTimeHHMM: testTimeHHMM,
              advanceMinutes: 0,
              dateISO: colombo.dateISO,
              zoneId: dev.zone_id,
              zoneName: zoneInfo.zoneName,
              jobId: job.id,
              event_key: eventKey,
              eventKey,
              url: `/?fromPush=1&prayer=test&time=${encodeURIComponent(
                testTimeHHMM
              )}&isTest=1&testJobId=${encodeURIComponent(job.id)}&eventKey=${encodeURIComponent(
                eventKey
              )}`,
              isBackgroundTest: true,
              isTest: true,
              sentAt: attemptIso,
            },
          },
          PUSH_SEND_TIMEOUT_MS
        );

        const completedIso = new Date().toISOString();
        const safeError = sanitizeErrorMessage(result.error);

        if (result.ok) {
          // Only increment sentCount AFTER push_test_jobs status update succeeds
          const { data: updatedJobRows, error: jobSentErr } = await supabase
            .from('push_test_jobs')
            .update({
              status: 'sent',
              sent_at: completedIso,
              error_message: null,
            })
            .eq('id', job.id)
            .eq('status', 'processing')
            .select('id');

          if (jobSentErr || !updatedJobRows || updatedJobRows.length === 0) {
            logStructured('critical', 'push_accepted_job_update_failed', {
              jobId: job.id,
              deviceId: dev.device_id,
              httpStatus: result.statusCode,
              error: jobSentErr?.message ?? 'Job row was not in processing state during sent update',
            });
            failedCount++;
          } else {
            sentCount++;
          }

          const { error: logSentErr } = await supabase.from('notification_logs').upsert(
            {
              device_uuid: dev.id,
              subscription_id: sub.id,
              idempotency_key: eventKey,
              prayer_date: colombo.dateISO,
              prayer_name: 'test',
              prayer_time_hhmm: testTimeHHMM,
              reminder_offset_min: 0,
              scheduled_for_utc: job.scheduled_at,
              status: 'sent',
              attempt_count: job.attempts,
              http_status: result.statusCode,
              error_message: null,
            },
            { onConflict: 'idempotency_key' }
          );

          if (logSentErr) {
            logStructured('critical', 'push_accepted_notification_log_failed', {
              jobId: job.id,
              error: logSentErr.message,
            });
          }

          const { error: subSuccessErr } = await supabase
            .from('push_subscriptions')
            .update({
              last_delivery_attempt_at: completedIso,
              last_delivery_success_at: completedIso,
              last_delivery_error: null,
              failure_count: 0,
            })
            .eq('id', sub.id);

          if (subSuccessErr) {
            logStructured('error', 'subscription_success_update_failed', {
              jobId: job.id,
              subscriptionId: sub.id,
              error: subSuccessErr.message,
            });
          }
          return;
        }

        // Failure / Retry / Expiration branch
        const nowAfterSendMs = Date.now();
        const isExpiredWindow = nowAfterSendMs >= expiresAtMs;
        const canRetryTransient =
          !result.expired &&
          !result.uncertain &&
          isRetryableHttpFailure(result.statusCode) &&
          job.attempts < MAX_ATTEMPTS &&
          nowAfterSendMs + RETRY_MIN_REMAINING_MS < expiresAtMs;

        const nextJobStatus: 'pending' | 'failed' = canRetryTransient ? 'pending' : 'failed';
        const nextJobError = result.expired
          ? `Subscription expired (${safeError})`
          : canRetryTransient
          ? `Transient error (attempt ${job.attempts}/${MAX_ATTEMPTS}, retrying): ${safeError}`
          : result.uncertain
          ? `Delivery status uncertain (no retry to avoid duplicates): ${safeError}`
          : isExpiredWindow
          ? `Expired after delivery failure: ${safeError}`
          : safeError;

        const { error: jobFailErr } = await supabase
          .from('push_test_jobs')
          .update({
            status: nextJobStatus,
            error_message: sanitizeErrorMessage(nextJobError),
          })
          .eq('id', job.id)
          .eq('status', 'processing');

        if (jobFailErr) {
          logStructured('error', 'job_failure_status_update_failed', {
            jobId: job.id,
            targetStatus: nextJobStatus,
            error: jobFailErr.message,
          });
        }

        const nextLogStatus = result.expired
          ? 'expired'
          : canRetryTransient
          ? 'retrying'
          : 'failed';

        const { error: logFailErr } = await supabase.from('notification_logs').upsert(
          {
            device_uuid: dev.id,
            subscription_id: sub.id,
            idempotency_key: eventKey,
            prayer_date: colombo.dateISO,
            prayer_name: 'test',
            prayer_time_hhmm: testTimeHHMM,
            reminder_offset_min: 0,
            scheduled_for_utc: job.scheduled_at,
            status: nextLogStatus,
            attempt_count: job.attempts,
            http_status: result.statusCode,
            error_message: sanitizeErrorMessage(nextJobError),
          },
          { onConflict: 'idempotency_key' }
        );

        if (logFailErr) {
          logStructured('error', 'notification_log_failure_upsert_failed', {
            jobId: job.id,
            error: logFailErr.message,
          });
        }

        const { error: subFailErr } = await supabase
          .from('push_subscriptions')
          .update({
            status: result.expired ? 'expired' : sub.status,
            last_delivery_attempt_at: completedIso,
            last_delivery_error: safeError,
            failure_count: (sub.failure_count ?? 0) + 1,
          })
          .eq('id', sub.id);

        if (subFailErr) {
          logStructured('error', 'subscription_failure_update_failed', {
            jobId: job.id,
            subscriptionId: sub.id,
            error: subFailErr.message,
          });
        }

        if (!canRetryTransient) {
          if (isExpiredWindow && !result.expired) {
            expiredCount++;
          } else {
            failedCount++;
          }
        }
      } catch (jobErr) {
        const safeErr = sanitizeErrorMessage(
          jobErr instanceof Error ? jobErr.message : String(jobErr),
          'Unexpected job processing exception'
        );
        logStructured('error', 'job_unexpected_exception', { jobId: job.id, error: safeErr });
        await supabase
          .from('push_test_jobs')
          .update({
            status: 'failed',
            error_message: safeErr,
          })
          .eq('id', job.id)
          .eq('status', 'processing');
        failedCount++;
      }
    };

    // Process claimed jobs in bounded concurrent batches so one slow endpoint never stalls others
    for (let i = 0; i < claimedJobs.length; i += CONCURRENCY_LIMIT) {
      const chunk = claimedJobs.slice(i, i + CONCURRENCY_LIMIT);
      await Promise.allSettled(chunk.map((job) => processSingleJob(job)));
    }

    logStructured('info', 'dispatch_cycle_complete', {
      claimedCount,
      sentCount,
      failedCount,
      expiredCount,
      processedAt,
    });

    return jsonResponse(req, {
      ok: true,
      claimedCount,
      sentCount,
      failedCount,
      expiredCount,
      processedAt,
    });
  } catch (err) {
    logStructured('error', 'dispatcher_unhandled_error', {
      error: sanitizeErrorMessage(err instanceof Error ? err.message : String(err)),
    });
    return jsonResponse(
      req,
      { ok: false, error: 'Internal server error while dispatching scheduled test jobs.' },
      500
    );
  }
});
