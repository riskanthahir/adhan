/// <reference lib="webworker" />
import { CacheableResponsePlugin } from 'workbox-cacheable-response';
import { ExpirationPlugin } from 'workbox-expiration';
import {
  cleanupOutdatedCaches,
  createHandlerBoundToURL,
  precacheAndRoute,
} from 'workbox-precaching';
import { RangeRequestsPlugin } from 'workbox-range-requests';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { CacheFirst } from 'workbox-strategies';

declare let self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: Array<{ url: string; revision: string | null } | string>;
};

const SW_META_DB = 'my_adhan_sw_meta';
const SW_META_STORE = 'kv';
const PUSH_CHANNEL_NAME = 'my-adhan-push';
const AUDIO_CACHE_NAME = 'my-adhan-audio-v1';
const DEFAULT_ADHAN_AUDIO_URL = '/assets/aistudio/Adhan_a222d363.mp3';

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = self.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i++) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function readSwMeta(key: string): Promise<unknown> {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(SW_META_DB, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(SW_META_STORE)) {
          db.createObjectStore(SW_META_STORE);
        }
      };
      req.onsuccess = () => {
        try {
          const db = req.result;
          const tx = db.transaction(SW_META_STORE, 'readonly');
          const getReq = tx.objectStore(SW_META_STORE).get(key);
          getReq.onsuccess = () => resolve(getReq.result ?? null);
          getReq.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function broadcastPushEvent(message: Record<string, unknown>): void {
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      const bc = new BroadcastChannel(PUSH_CHANNEL_NAME);
      bc.postMessage(message);
      bc.close();
    }
  } catch {
    // Ignore BroadcastChannel unavailability
  }
}

function deduplicateManifest(
  entries: Array<{ url: string; revision: string | null } | string>
): Array<{ url: string; revision: string | null } | string> {
  const seen = new Map<string, { url: string; revision: string | null } | string>();
  for (const entry of entries) {
    const url = typeof entry === 'string' ? entry : entry.url;
    const prev = seen.get(url);
    // Prefer an entry with an explicit revision hash over null if duplicates ever occur
    if (!prev || (typeof entry !== 'string' && entry.revision !== null)) {
      seen.set(url, entry);
    }
  }
  return Array.from(seen.values());
}

cleanupOutdatedCaches();
const manifestEntries = deduplicateManifest(self.__WB_MANIFEST ?? []);
precacheAndRoute(manifestEntries);

// Runtime caching for Adhan MP3 assets with iOS Safari HTTP Range request support
registerRoute(
  ({ request, url }) =>
    url.pathname.endsWith('.mp3') || request.destination === 'audio',
  new CacheFirst({
    cacheName: AUDIO_CACHE_NAME,
    plugins: [
      new CacheableResponsePlugin({ statuses: [0, 200, 206] }),
      new RangeRequestsPlugin(),
      new ExpirationPlugin({ maxEntries: 8, maxAgeSeconds: 60 * 60 * 24 * 60 }),
    ],
  })
);

const hasPrecachedIndex = manifestEntries.some((entry) => {
  const url = typeof entry === 'string' ? entry : entry.url;
  return url === '/index.html' || url === 'index.html';
});

if (hasPrecachedIndex) {
  const navHandler = createHandlerBoundToURL('/index.html');
  registerRoute(
    new NavigationRoute(navHandler, {
      denylist: [/^\/api\//],
    })
  );
}

self.addEventListener('install', () => {
  void self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      await self.clients.claim();
      // Best-effort non-blocking warm cache of default Adhan MP3 so offline playback works
      try {
        const cache = await caches.open(AUDIO_CACHE_NAME);
        const existing = await cache.match(DEFAULT_ADHAN_AUDIO_URL);
        if (!existing) {
          const res = await fetch(DEFAULT_ADHAN_AUDIO_URL);
          if (res.ok && res.status === 200) {
            await cache.put(DEFAULT_ADHAN_AUDIO_URL, res);
          }
        }
      } catch {
        // Non-blocking: ignore offline/network errors during background audio warm-up
      }
    })()
  );
});

self.addEventListener('message', (event) => {
  const data = event.data as { type?: string } | null;
  if (data?.type === 'SKIP_WAITING') {
    void self.skipWaiting();
  } else if (data?.type === 'SW_PING') {
    event.ports?.[0]?.postMessage({
      ok: true,
      swVersion: 'my-adhan-push-v2',
      precacheCount: manifestEntries.length,
      timestamp: new Date().toISOString(),
    });
  }
});

interface IncomingPushData {
  title?: string;
  body?: string;
  prayer?: string;
  prayerTimeHHMM?: string;
  advanceMinutes?: number;
  dateISO?: string;
  zoneId?: number;
  zoneName?: string;
  eventKey?: string;
  url?: string;
  sentAt?: string;
  isTest?: boolean;
  isBackgroundTest?: boolean;
}

self.addEventListener('push', (event: PushEvent) => {
  event.waitUntil(
    (async () => {
      let parsed: IncomingPushData = {};
      try {
        if (event.data) {
          const text = event.data.text();
          try {
            parsed = JSON.parse(text) as IncomingPushData;
          } catch {
            parsed = { body: text };
          }
        }
      } catch {
        parsed = {};
      }

      const title =
        typeof parsed.title === 'string' && parsed.title.trim()
          ? parsed.title.trim().slice(0, 120)
          : 'My Adhan · Prayer Reminder';

      const body =
        typeof parsed.body === 'string' && parsed.body.trim()
          ? parsed.body.trim().slice(0, 240)
          : 'Tap to open My Adhan and play Adhan (Asia/Colombo)';

      const eventKey =
        typeof parsed.eventKey === 'string' && parsed.eventKey
          ? parsed.eventKey
          : `adhan-push-${Date.now()}`;

      const prayer = typeof parsed.prayer === 'string' ? parsed.prayer : null;
      const prayerTimeHHMM =
        typeof parsed.prayerTimeHHMM === 'string' ? parsed.prayerTimeHHMM : null;
      const advanceMinutes =
        typeof parsed.advanceMinutes === 'number' && Number.isFinite(parsed.advanceMinutes)
          ? parsed.advanceMinutes
          : 0;
      const isTest = Boolean(parsed.isTest || parsed.isBackgroundTest || prayer === 'test');

      const defaultUrl = `/?fromPush=1${prayer ? `&prayer=${encodeURIComponent(prayer)}` : ''}${
        prayerTimeHHMM ? `&time=${encodeURIComponent(prayerTimeHHMM)}` : ''
      }&offset=${advanceMinutes}${isTest ? '&isTest=1' : ''}&eventKey=${encodeURIComponent(
        eventKey
      )}`;

      const targetUrl =
        typeof parsed.url === 'string' && parsed.url.startsWith('/')
          ? parsed.url
          : defaultUrl;

      // IMPORTANT FOR APPLE iOS 16.4+: Always display a visible notification on every push
      await self.registration.showNotification(title, {
        body,
        icon: '/pwa-192x192.png',
        badge: '/pwa-192x192.png',
        tag: eventKey,
        requireInteraction: true,
        data: {
          url: targetUrl,
          prayer,
          prayerTimeHHMM,
          advanceMinutes,
          eventKey,
          receivedAt: new Date().toISOString(),
          isTest,
          isBackgroundTest: Boolean(parsed.isBackgroundTest),
        },
      });

      const pushMsg = {
        type: 'PUSH_RECEIVED',
        title,
        body,
        eventKey,
        prayer,
        prayerTimeHHMM,
        advanceMinutes,
        isTest,
        isBackgroundTest: Boolean(parsed.isBackgroundTest),
        receivedAt: new Date().toISOString(),
      };

      broadcastPushEvent(pushMsg);

      try {
        const allClients = await self.clients.matchAll({
          type: 'window',
          includeUncontrolled: true,
        });
        for (const client of allClients) {
          client.postMessage(pushMsg);
        }
      } catch {
        // Ignore client postMessage failures
      }
    })()
  );
});

self.addEventListener('notificationclick', (event: NotificationEvent) => {
  event.notification.close();

  const notifData = (event.notification.data ?? {}) as {
    url?: string;
    eventKey?: string;
    prayer?: string | null;
    prayerTimeHHMM?: string | null;
    advanceMinutes?: number;
    isTest?: boolean;
  };
  const targetPath =
    typeof notifData.url === 'string' && notifData.url.startsWith('/')
      ? notifData.url
      : '/?fromPush=1';

  event.waitUntil(
    (async () => {
      const clickMsg = {
        type: 'NOTIFICATION_CLICKED',
        eventKey: notifData.eventKey ?? null,
        prayer: notifData.prayer ?? null,
        prayerTimeHHMM: notifData.prayerTimeHHMM ?? null,
        advanceMinutes: typeof notifData.advanceMinutes === 'number' ? notifData.advanceMinutes : 0,
        isTest: Boolean(notifData.isTest),
        url: targetPath,
        clickedAt: new Date().toISOString(),
      };

      broadcastPushEvent(clickMsg);

      // Notify backend that notification click handling succeeded
      try {
        const deviceMeta = (await readSwMeta('device_registration')) as {
          deviceId?: string;
          deviceToken?: string;
          supabaseUrl?: string | null;
          supabaseAnonKey?: string | null;
        } | null;
        if (deviceMeta?.deviceId && deviceMeta?.deviceToken) {
          const isSupabase = Boolean(deviceMeta.supabaseUrl);
          const verifyUrl = isSupabase
            ? `${deviceMeta.supabaseUrl}/functions/v1/register-device`
            : '/api/push/verify-click';
          const headers: Record<string, string> = {
            'Content-Type': 'application/json',
            'X-Device-Token': deviceMeta.deviceToken,
          };
          if (isSupabase && deviceMeta.supabaseAnonKey) {
            headers.apikey = deviceMeta.supabaseAnonKey;
            headers.Authorization = `Bearer ${deviceMeta.supabaseAnonKey}`;
          }
          await fetch(verifyUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              action: 'verify-click',
              deviceId: deviceMeta.deviceId,
              deviceToken: deviceMeta.deviceToken,
              eventKey: notifData.eventKey ?? null,
            }),
          });
        }
      } catch {
        // Non-blocking best-effort click verification
      }

      const fullTargetUrl = new URL(targetPath, self.location.origin).toString();
      const windowClients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });

      for (const client of windowClients) {
        if (client.url.startsWith(self.location.origin) && 'focus' in client) {
          await client.focus();
          client.postMessage(clickMsg);
          return;
        }
      }

      if (self.clients.openWindow) {
        await self.clients.openWindow(fullTargetUrl);
      }
    })()
  );
});

self.addEventListener('pushsubscriptionchange', (event) => {
  const pushChangeEvent = event as ExtendableEvent & {
    oldSubscription?: PushSubscription;
    newSubscription?: PushSubscription;
  };

  pushChangeEvent.waitUntil(
    (async () => {
      try {
        const deviceMeta = (await readSwMeta('device_registration')) as {
          deviceId?: string;
          deviceToken?: string;
          districtId?: string;
          perPrayerEnabled?: Record<string, boolean>;
          advanceMinutes?: Record<string, number>;
          vapidPublicKey?: string;
          supabaseUrl?: string | null;
          supabaseAnonKey?: string | null;
        } | null;

        if (!deviceMeta?.deviceId || !deviceMeta?.deviceToken) return;
        const isSupabase = Boolean(deviceMeta.supabaseUrl);
        const baseHeaders: Record<string, string> = {
          'Content-Type': 'application/json',
          'X-Device-Token': deviceMeta.deviceToken,
        };
        if (isSupabase && deviceMeta.supabaseAnonKey) {
          baseHeaders.apikey = deviceMeta.supabaseAnonKey;
          baseHeaders.Authorization = `Bearer ${deviceMeta.supabaseAnonKey}`;
        }

        let newSub = pushChangeEvent.newSubscription;
        if (!newSub) {
          let vapidPublicKey = deviceMeta.vapidPublicKey;
          if (!vapidPublicKey) {
            const keyUrl = isSupabase
              ? `${deviceMeta.supabaseUrl}/functions/v1/register-device?action=vapid-public-key`
              : '/api/push/vapid-public-key';
            const keyRes = await fetch(keyUrl, { headers: baseHeaders });
            if (keyRes.ok) {
              const keyJson = (await keyRes.json()) as { publicKey?: string };
              vapidPublicKey = keyJson.publicKey;
            }
          }
          if (!vapidPublicKey) return;

          newSub = await self.registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
          });
        }

        const subJson = newSub.toJSON();
        const subscribeUrl = isSupabase
          ? `${deviceMeta.supabaseUrl}/functions/v1/register-device`
          : '/api/push/subscribe';

        await fetch(subscribeUrl, {
          method: 'POST',
          headers: baseHeaders,
          body: JSON.stringify({
            deviceId: deviceMeta.deviceId,
            deviceToken: deviceMeta.deviceToken,
            subscription: subJson,
            districtId: deviceMeta.districtId ?? 'colombo',
            perPrayerEnabled: deviceMeta.perPrayerEnabled,
            advanceMinutes: deviceMeta.advanceMinutes,
          }),
        });

        broadcastPushEvent({
          type: 'SUBSCRIPTION_RENEWED',
          renewedAt: new Date().toISOString(),
        });
      } catch {
        // Subscription renewal will be retried when app opens
      }
    })()
  );
});
