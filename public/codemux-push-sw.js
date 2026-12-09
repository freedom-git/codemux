/* CodeMux lightweight Web Push Service Worker (used when VitePWA sw.js is not active, e.g. dev server). */
const BADGE_CACHE_NAME = "codemux-app-badge-v1";
const BADGE_STATE_URL = "https://codemux.badge/state";
let badgeQueue = Promise.resolve();

function enqueueBadge(fn) {
  const next = badgeQueue.then(fn, fn);
  badgeQueue = next.then(() => undefined, () => undefined);
  return next;
}

async function readBadgeCount() {
  if (typeof caches === "undefined" || !caches.open) return 0;
  try {
    const cache = await caches.open(BADGE_CACHE_NAME);
    const res = await cache.match(BADGE_STATE_URL);
    if (!res) return 0;
    const parsed = await res.json();
    return typeof parsed?.count === "number" && Number.isFinite(parsed.count) && parsed.count > 0
      ? Math.floor(parsed.count)
      : 0;
  } catch {
    return 0;
  }
}

async function writeBadgeCount(count) {
  if (typeof caches === "undefined" || !caches.open) return;
  try {
    const cache = await caches.open(BADGE_CACHE_NAME);
    await cache.put(
      BADGE_STATE_URL,
      new Response(JSON.stringify({ count }), { headers: { "Content-Type": "application/json" } }),
    );
  } catch {
    // Ignore storage errors
  }
}

function incrementAppBadge() {
  return enqueueBadge(async () => {
    const nextCount = (await readBadgeCount()) + 1;
    await writeBadgeCount(nextCount);
    if (self.navigator && typeof self.navigator.setAppBadge === "function") {
      await self.navigator.setAppBadge(nextCount).catch(() => {});
    }
    return nextCount;
  });
}

function clearAppBadge() {
  return enqueueBadge(async () => {
    await writeBadgeCount(0);
    if (self.navigator && typeof self.navigator.clearAppBadge === "function") {
      await self.navigator.clearAppBadge().catch(() => {});
    }
  });
}

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "CODEMUX_CLEAR_BADGE") {
    event.waitUntil(clearAppBadge());
  }
});

self.addEventListener("push", (event) => {
  let payload = {};
  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === "object") payload = parsed;
    } catch {
      payload = { body: event.data.text() };
    }
  }
  const title = (payload.title && String(payload.title).trim()) || "CodeMux";
  const body = (payload.body && String(payload.body).trim()) || "";
  const url = payload.url || (payload.sessionId ? `/chat?session=${encodeURIComponent(payload.sessionId)}` : "/chat");
  const iconUrl = self.location && /\.devtunnels\.ms$/i.test(self.location.hostname)
    ? "https://gcore.jsdelivr.net/gh/freedom-git/codemux@release/public/assets/favicon-192.png"
    : "/assets/favicon-192.png";
  event.waitUntil(
    Promise.all([
      self.registration.showNotification(title, {
        body,
        icon: iconUrl,
        badge: iconUrl,
        tag: payload.tag || "codemux-notification",
        renotify: true,
        data: { url, sessionId: payload.sessionId },
      }),
      incrementAppBadge(),
    ]),
  );
});

self.addEventListener("notificationclick", (event) => {
  const notification = event.notification;
  if (!notification) return;
  notification.close();
  const data = notification.data || {};
  const relUrl = data.url || (data.sessionId ? `/chat?session=${encodeURIComponent(data.sessionId)}` : "/chat");
  const targetUrl = new URL(relUrl, self.location.origin).href;
  event.waitUntil(
    (async () => {
      await clearAppBadge();
      const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of clients) {
        if (client.url && new URL(client.url).origin === self.location.origin) {
          try {
            client.postMessage({ type: "CODEMUX_OPEN_SESSION", sessionId: data.sessionId, url: relUrl });
          } catch {
            // Ignore
          }
          if (typeof client.focus === "function") {
            await client.focus().catch(() => {});
          }
          return;
        }
      }
      await self.clients.openWindow(targetUrl);
    })(),
  );
});
