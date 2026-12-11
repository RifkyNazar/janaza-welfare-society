self.addEventListener("install", (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

const idPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
let staffSessionRevision = 0;
const processing = new Set();
const shownCachePrefix = "jws-push-shown-";

self.addEventListener("message", (event) => {
  if (event.data !== "jws-staff-auth-change") return;
  staffSessionRevision++;
  event.waitUntil((async () => {
    for (const notification of await self.registration.getNotifications()) {
      if (notification.data?.staff || !notification.data?.id) notification.close();
    }
  })());
});

async function resolveAlert(id, click = false) {
  if (typeof id !== "string" || !idPattern.test(id)) return null;
  try {
    const response = await fetch("/api/push-subscriptions", {
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout ? AbortSignal.timeout(5000) : undefined,
      headers: { "X-JWS-Push-Id": id, ...(click ? { "X-JWS-Push-Click": "1" } : {}) },
    });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

async function notificationHistory(id) {
  const day = Math.floor(Date.now() / 86_400_000);
  const today = shownCachePrefix + day;
  const yesterday = shownCachePrefix + (day - 1);
  const key = new URL(`/jws-notification-history/${id}`, self.location.origin).href;
  try {
    const history = await caches.open(today);
    const names = await caches.keys();
    await Promise.all(names.filter((name) => name.startsWith(shownCachePrefix) && name !== today && name !== yesterday)
      .map((name) => caches.delete(name)));
    const seen = Boolean(await history.match(key) || await caches.match(key, { cacheName: yesterday }));
    return { seen, mark: () => history.put(key, new Response("")) };
  } catch {
    // A stable OS notification tag still groups retries when cache storage is unavailable.
    return { seen: false, mark: async () => {} };
  }
}

self.addEventListener("push", (event) => {
  event.waitUntil((async () => {
    let id;
    try { id = event.data?.json()?.id; } catch { return; }
    if (typeof id !== "string" || !idPattern.test(id) || processing.has(id)) return;
    processing.add(id);
    try {
      const history = await notificationHistory(id);
      if (history.seen) return;
      const revision = staffSessionRevision;
      const alert = await resolveAlert(id);
      if (!alert || (alert.staff && revision !== staffSessionRevision)) return;
      await self.registration.showNotification(alert.title, {
        body: alert.body,
        tag: id,
        data: { id, staff: alert.staff },
        icon: "/images/jws/icon-192.png",
        badge: "/images/jws/push-badge.png",
      });
      await history.mark().catch(() => {});
    } finally {
      processing.delete(id);
    }
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const alert = await resolveAlert(event.notification.data?.id, true);
    const fallback = event.notification.data?.staff ? "/employee-access" : "/track-request";
    const target = new URL(alert?.url ?? fallback, self.location.origin);
    if (target.origin !== self.location.origin) return;
    const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const matching = windows.find((client) => client.url === target.href);
    if (matching) return matching.focus();
    return self.clients.openWindow(target.href);
  })());
});
