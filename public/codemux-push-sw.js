/* CodeMux lightweight Web Push Service Worker (used when VitePWA sw.js is not active, e.g. dev server). */
self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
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
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: "/assets/favicon-192.png",
      badge: "/assets/favicon-192.png",
      tag: payload.tag || "codemux-notification",
      renotify: true,
      data: { url, sessionId: payload.sessionId },
    }),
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
