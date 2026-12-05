import type { SupabaseClient } from 'npm:@supabase/supabase-js@2.49.4';
import {
  DISTRICT_ZONE_MAP,
  getCorsHeaders,
  getSupabaseAdmin,
  getValidatedVapidConfig,
  isValidDeviceId,
  isValidDeviceToken,
  jsonResponse,
  verifyDeviceOwnership,
} from '../_shared/security.ts';

const MIN_DELAY_SECONDS = 60;
const MAX_DELAY_SECONDS = 900;
const DEFAULT_DELAY_SECONDS = 120;
const JOB_VALIDITY_WINDOW_MS = 5 * 60 * 1000;

async function checkRateLimitFailClosed(
  supabase: SupabaseClient,
  rateKey: string,
  windowSeconds: number,
  maxRequests: number
): Promise<{ allowed: boolean; unavailable: boolean }> {
  const { data, error } = await supabase.rpc('check_and_increment_rate_limit', {
    p_key: rateKey,
    p_window_seconds: windowSeconds,
    p_max_requests: maxRequests,
  });

  if (error) {
    console.error('[schedule-test-push] Rate limit verification RPC error:', error.message);
    return { allowed: false, unavailable: true };
  }

  return { allowed: data === true, unavailable: false };
}

function isMissingPushTestJobsTable(err: { code?: string; message?: string } | null): boolean {
  if (!err) return false;
  return (
    err.code === '42P01' ||
    err.code === 'PGRST205' ||
    /push_test_jobs/i.test(err.message ?? '')
  );
}

function computeExpiresAtIso(scheduledAtIso: string): string {
  const scheduledMs = new Date(scheduledAtIso).getTime();
  return new Date(scheduledMs + JOB_VALIDITY_WINDOW_MS).toISOString();
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: getCorsHeaders(req) });
  }

  if (req.method !== 'POST') {
    return jsonResponse(req, { error: 'Method not allowed.' }, 405);
  }

  try {
    const supabase = getSupabaseAdmin();

    // Strict JSON object parsing & validation
    let parsedRaw: unknown;
    try {
      parsedRaw = await req.json();
    } catch {
      return jsonResponse(req, { error: 'Invalid JSON request body.' }, 400);
    }

    if (parsedRaw === null || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
      return jsonResponse(req, { error: 'Request body must be a JSON object.' }, 400);
    }

    const body = parsedRaw as Record<string, unknown>;
    const deviceId = body.deviceId;
    const headerToken = req.headers.get('x-device-token');
    const bodyToken = typeof body.deviceToken === 'string' ? body.deviceToken : null;

    if (headerToken !== null && bodyToken !== null && headerToken !== bodyToken) {
      return jsonResponse(req, { error: 'Conflicting device token credentials.' }, 400);
    }

    const deviceToken = headerToken ?? bodyToken;

    if (!isValidDeviceId(deviceId) || !isValidDeviceToken(deviceToken)) {
      return jsonResponse(req, { error: 'Invalid deviceId or deviceToken.' }, 400);
    }

    if (
      body.action !== undefined &&
      body.action !== 'schedule' &&
      body.action !== 'cancel'
    ) {
      return jsonResponse(req, { error: 'Unsupported action parameter.' }, 400);
    }

    // Fail-closed pre-auth bucket protects verifyDeviceOwnership without blocking valid devices with separate quota
    const authGate = await checkRateLimitFailClosed(
      supabase,
      `schedule_test_auth:${deviceId}`,
      60,
      20
    );
    if (authGate.unavailable) {
      return jsonResponse(req, { error: 'Rate limit verification unavailable.' }, 503);
    }
    if (!authGate.allowed) {
      return jsonResponse(req, { error: 'Too many requests. Please wait a minute.' }, 429);
    }

    // Authenticate device BEFORE checking VAPID/backend configuration or mutating state
    const { data: dev, error: devErr } = await supabase
      .from('devices')
      .select('id, device_token_hash, district_id, zone_id')
      .eq('device_id', deviceId)
      .maybeSingle();

    if (devErr) {
      console.error('[schedule-test-push] Device lookup error (POST):', devErr.message);
      return jsonResponse(req, { error: 'Unable to verify device registration.' }, 500);
    }

    if (!dev || !(await verifyDeviceOwnership(dev.device_token_hash, deviceToken))) {
      return jsonResponse(req, { error: 'Unauthorized device token.' }, 403);
    }

    // Authenticated device action rate limit (fail closed)
    const scheduleGate = await checkRateLimitFailClosed(
      supabase,
      `schedule_test:${deviceId}`,
      60,
      10
    );
    if (scheduleGate.unavailable) {
      return jsonResponse(req, { error: 'Rate limit verification unavailable.' }, 503);
    }
    if (!scheduleGate.allowed) {
      return jsonResponse(
        req,
        { error: 'Rate limit exceeded for test scheduling (max 10 per minute).' },
        429
      );
    }

    // Handle cancellation
    if (body.action === 'cancel') {
      const { data: cancelledJobs, error: cancelErr } = await supabase
        .from('push_test_jobs')
        .update({ status: 'cancelled' })
        .eq('device_uuid', dev.id)
        .eq('status', 'pending')
        .select('id, scheduled_at, status');

      if (cancelErr) {
        if (isMissingPushTestJobsTable(cancelErr)) {
          return jsonResponse(
            req,
            { ok: false, error: 'Background test scheduling database migration has not been applied yet.' },
            503
          );
        }
        console.error('[schedule-test-push] Cancel job error:', cancelErr.message);
        return jsonResponse(req, { ok: false, error: 'Failed to cancel scheduled test push.' }, 500);
      }

      return jsonResponse(req, {
        ok: true,
        cancelled: Boolean(cancelledJobs && cancelledJobs.length > 0),
        cancelledCount: cancelledJobs?.length ?? 0,
        message: 'Pending background test push cancelled.',
      });
    }

    // Require valid ACJU district on the registered device
    if (
      typeof dev.district_id !== 'string' ||
      !Object.prototype.hasOwnProperty.call(DISTRICT_ZONE_MAP, dev.district_id)
    ) {
      return jsonResponse(
        req,
        { error: 'Device has an invalid or missing ACJU district. Re-save your district first.' },
        400
      );
    }

    // Require an active push subscription
    const { data: sub, error: subErr } = await supabase
      .from('push_subscriptions')
      .select('id, status')
      .eq('device_uuid', dev.id)
      .maybeSingle();

    if (subErr) {
      console.error('[schedule-test-push] Subscription lookup error:', subErr.message);
      return jsonResponse(req, { error: 'Unable to verify push subscription status.' }, 500);
    }

    if (!sub || sub.status !== 'active') {
      return jsonResponse(
        req,
        {
          error:
            sub?.status === 'disabled'
              ? 'Notifications are disabled on this device. Tap Enable Prayer Notifications first.'
              : sub?.status === 'expired'
              ? 'Subscription has expired. Tap Enable / Renew Subscription first.'
              : 'No active push subscription found. Tap Enable Prayer Notifications first.',
        },
        409
      );
    }

    // Validate VAPID configuration AFTER authentication, without exposing internal details
    const vapid = getValidatedVapidConfig();
    if (!vapid.configured) {
      console.error('[schedule-test-push] VAPID config error:', vapid.status);
      return jsonResponse(
        req,
        {
          ok: false,
          error: 'Push notification service is not configured on the server.',
        },
        503
      );
    }

    // Strict delay validation: supports delaySeconds (60..900), delayMinutes (1..15), or scheduledAtIso
    let delaySeconds = DEFAULT_DELAY_SECONDS;
    const hasDelaySeconds = body.delaySeconds !== undefined;
    const hasDelayMinutes = body.delayMinutes !== undefined;
    const hasScheduledAtIso = body.scheduledAtIso !== undefined;

    const providedCount = Number(hasDelaySeconds) + Number(hasDelayMinutes) + Number(hasScheduledAtIso);
    if (providedCount > 1) {
      return jsonResponse(
        req,
        { error: 'Provide only one of delaySeconds, delayMinutes, or scheduledAtIso.' },
        400
      );
    }

    if (hasDelaySeconds) {
      if (
        typeof body.delaySeconds !== 'number' ||
        !Number.isFinite(body.delaySeconds) ||
        !Number.isInteger(body.delaySeconds) ||
        body.delaySeconds < MIN_DELAY_SECONDS ||
        body.delaySeconds > MAX_DELAY_SECONDS
      ) {
        return jsonResponse(
          req,
          { error: `delaySeconds must be an integer between ${MIN_DELAY_SECONDS} and ${MAX_DELAY_SECONDS}.` },
          400
        );
      }
      delaySeconds = body.delaySeconds;
    } else if (hasDelayMinutes) {
      if (
        typeof body.delayMinutes !== 'number' ||
        !Number.isFinite(body.delayMinutes) ||
        body.delayMinutes < 1 ||
        body.delayMinutes > 15
      ) {
        return jsonResponse(
          req,
          { error: 'delayMinutes must be a finite number between 1 and 15.' },
          400
        );
      }
      delaySeconds = Math.round(body.delayMinutes * 60);
    } else if (hasScheduledAtIso) {
      if (typeof body.scheduledAtIso !== 'string' || !body.scheduledAtIso.trim()) {
        return jsonResponse(req, { error: 'scheduledAtIso must be a valid ISO timestamp string.' }, 400);
      }
      const targetTime = new Date(body.scheduledAtIso).getTime();
      const diffMs = targetTime - Date.now();
      if (
        Number.isNaN(targetTime) ||
        diffMs < MIN_DELAY_SECONDS * 1000 ||
        diffMs > MAX_DELAY_SECONDS * 1000
      ) {
        return jsonResponse(
          req,
          {
            error: `Scheduled time must be between ${MIN_DELAY_SECONDS} and ${MAX_DELAY_SECONDS} seconds in the future.`,
          },
          400
        );
      }
      delaySeconds = Math.round(diffMs / 1000);
    }

    const scheduledAtMs = Date.now() + delaySeconds * 1000;
    const scheduledAt = new Date(scheduledAtMs).toISOString();
    const expiresAt = new Date(scheduledAtMs + JOB_VALIDITY_WINDOW_MS).toISOString();

    // Cancel any existing pending jobs for this device before inserting
    const { error: preCancelErr } = await supabase
      .from('push_test_jobs')
      .update({ status: 'cancelled' })
      .eq('device_uuid', dev.id)
      .eq('status', 'pending');

    if (preCancelErr) {
      if (isMissingPushTestJobsTable(preCancelErr)) {
        return jsonResponse(
          req,
          { error: 'Background test scheduling database migration has not been applied yet.' },
          503
        );
      }
      console.error('[schedule-test-push] Pre-cancel pending jobs error:', preCancelErr.message);
      return jsonResponse(req, { error: 'Unable to clear previous pending test jobs.' }, 500);
    }

    const { data: job, error: insertErr } = await supabase
      .from('push_test_jobs')
      .insert({
        device_uuid: dev.id,
        scheduled_at: scheduledAt,
        status: 'pending',
        attempts: 0,
      })
      .select('id, scheduled_at, status, created_at')
      .single();

    if (insertErr || !job) {
      if (isMissingPushTestJobsTable(insertErr)) {
        return jsonResponse(
          req,
          { error: 'Background test scheduling database migration has not been applied yet.' },
          503
        );
      }
      console.error('[schedule-test-push] Insert job error:', insertErr?.message ?? 'Missing row');
      return jsonResponse(req, { error: 'Failed to schedule background test push.' }, 500);
    }

    // Deduplication guard against concurrent POSTs for the same device:
    // cancel any older pending rows created before this inserted job.
    const { error: dedupeErr } = await supabase
      .from('push_test_jobs')
      .update({ status: 'cancelled' })
      .eq('device_uuid', dev.id)
      .eq('status', 'pending')
      .neq('id', job.id)
      .lt('created_at', job.created_at);

    if (dedupeErr) {
      console.warn('[schedule-test-push] Post-insert dedupe warning:', dedupeErr.message);
    }

    return jsonResponse(req, {
      ok: true,
      job: {
        id: job.id,
        deviceId,
        status: job.status,
        scheduledAt: job.scheduled_at,
        expiresAt,
        delaySeconds,
        delayMinutes: Math.round(delaySeconds / 60),
        eventKey: `test-job:${job.id}`,
        createdAt: job.created_at,
      },
    });
  } catch (err) {
    console.error(
      '[schedule-test-push] Unhandled error:',
      err instanceof Error ? err.message : String(err)
    );
    return jsonResponse(
      req,
      { ok: false, error: 'Internal server error while scheduling background test push.' },
      500
    );
  }
});
