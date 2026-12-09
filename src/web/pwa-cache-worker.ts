interface PwaClient {
  id: string;
  postMessage(message: unknown, transfer: Transferable[]): void;
}

interface PwaCacheEnvironment {
  origin: string;
  scope: string;
  caches: Pick<CacheStorage, "keys" | "delete" | "open">;
  clients(): Promise<PwaClient[]>;
  clientVersion(client: PwaClient): Promise<string | undefined>;
  activeVersion(): Promise<string | undefined>;
  updatePending(): boolean;
  fetch(request: Request): Promise<Response>;
}

export function requestPwaClientVersion(client: Pick<PwaClient, "postMessage">, timeout = 1500): Promise<string | undefined> {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const finish = (version?: string) => {
      clearTimeout(timer);
      channel.port1.close();
      channel.port2.close();
      resolve(version);
    };
    const timer = setTimeout(() => finish(), timeout);
    channel.port1.onmessage = (event: MessageEvent<{ buildId?: unknown }>) => {
      const version = event.data?.buildId;
      finish(typeof version === "string" && /^[a-f0-9]{32}$/.test(version) ? version : undefined);
    };
    try {
      client.postMessage({ type: "CODEMUX_PWA_VERSION_REQUEST" }, [channel.port2]);
    } catch {
      finish();
    }
  });
}

export function createPwaCacheManager(buildId: string, environment: PwaCacheEnvironment) {
  const prefix = "codemux-web-";
  const suffix = `-precache-v2-${environment.scope}`;
  const cacheVersion = (name: string) => {
    if (!name.startsWith(prefix) || !name.endsWith(suffix)) return undefined;
    const version = name.slice(prefix.length, -suffix.length);
    return /^[a-f0-9]{32}$/.test(version) ? version : undefined;
  };
  let cleaning: Promise<void> | undefined;

  async function prune() {
    if (environment.updatePending() || await environment.activeVersion() !== buildId) return;
    const names = await environment.caches.keys();
    const clients = await environment.clients();
    const versions = await Promise.all(clients.map((client) => environment.clientVersion(client)));
    // Suspended, old, or not-yet-started pages may still need their cached chunks.
    if (versions.some((version) => !version)) return;
    const knownClients = new Set(clients.map((client) => client.id));
    if ((await environment.clients()).some((client) => !knownClients.has(client.id))) return;
    const retained = new Set([buildId, ...versions]);
    for (const name of names) {
      if (environment.updatePending() || await environment.activeVersion() !== buildId) return;
      const version = cacheVersion(name);
      if (version && !retained.has(version)) await environment.caches.delete(name);
    }
  }

  return {
    cleanup(): Promise<void> {
      if (!cleaning) cleaning = prune().finally(() => { cleaning = undefined; });
      return cleaning;
    },
    async asset(request: Request): Promise<Response> {
      const url = new URL(request.url);
      // Only immutable build chunks may fall back to an older app version.
      if (request.method === "GET" && url.origin === environment.origin && !url.search
        && /^\/assets\/[^/]+-[A-Za-z0-9_-]{8,}\.(?:js|css)$/.test(url.pathname)) {
        for (const name of await environment.caches.keys()) {
          if (!cacheVersion(name)) continue;
          const cached = await (await environment.caches.open(name)).match(request);
          if (cached) return cached;
        }
      }
      return environment.fetch(request);
    },
  };
}

interface PushNotificationData {
  title?: string;
  body?: string;
  tag?: string;
  url?: string;
  sessionId?: string;
}

interface PushWorkerClient extends PwaClient {
  url?: string;
  focus?(): Promise<unknown>;
  navigate?(url: string): Promise<unknown>;
}

interface PwaWorkerNavigator {
  setAppBadge?(contents?: number): Promise<void>;
  clearAppBadge?(): Promise<void>;
}

interface PwaWorkerScope {
  location: { origin: string };
  navigator?: PwaWorkerNavigator;
  registration: {
    scope: string;
    installing: unknown;
    waiting: unknown;
    active?: Pick<PwaClient, "postMessage">;
    showNotification(title: string, options?: NotificationOptions & { renotify?: boolean }): Promise<void>;
  };
  clients: {
    matchAll(options: { type: "window"; includeUncontrolled: boolean }): Promise<PushWorkerClient[]>;
    openWindow(url: string): Promise<unknown>;
  };
  caches?: Pick<CacheStorage, "open">;
  fetch(request: Request): Promise<Response>;
  codemuxCachedAsset(request: Request): Promise<Response>;
  addEventListener(type: string, listener: (event: any) => void): void;
}

const BADGE_CACHE_NAME = "codemux-app-badge-v1";
const BADGE_STATE_URL = "https://codemux.badge/state";
let badgeMutationQueue: Promise<unknown> = Promise.resolve();

function enqueueBadgeMutation<T>(fn: () => Promise<T>): Promise<T> {
  const next = badgeMutationQueue.then(fn, fn);
  badgeMutationQueue = next.then(() => undefined, () => undefined);
  return next;
}

async function readPersistedBadgeCount(worker: Pick<PwaWorkerScope, "caches">): Promise<number> {
  if (!worker.caches?.open) return 0;
  try {
    const cache = await worker.caches.open(BADGE_CACHE_NAME);
    const res = await cache.match(BADGE_STATE_URL);
    if (!res) return 0;
    const parsed = (await res.json()) as { count?: unknown };
    return typeof parsed?.count === "number" && Number.isFinite(parsed.count) && parsed.count > 0
      ? Math.floor(parsed.count)
      : 0;
  } catch {
    return 0;
  }
}

async function writePersistedBadgeCount(worker: Pick<PwaWorkerScope, "caches">, count: number): Promise<void> {
  if (!worker.caches?.open) return;
  try {
    const cache = await worker.caches.open(BADGE_CACHE_NAME);
    await cache.put(
      BADGE_STATE_URL,
      new Response(JSON.stringify({ count }), { headers: { "Content-Type": "application/json" } }),
    );
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

export function incrementWorkerAppBadge(worker: Pick<PwaWorkerScope, "caches" | "navigator">): Promise<number> {
  return enqueueBadgeMutation(async () => {
    const nextCount = (await readPersistedBadgeCount(worker)) + 1;
    await writePersistedBadgeCount(worker, nextCount);
    try {
      await worker.navigator?.setAppBadge?.(nextCount);
    } catch {
      // Ignore unsupported platforms.
    }
    return nextCount;
  });
}

export function clearWorkerAppBadge(worker: Pick<PwaWorkerScope, "caches" | "navigator">): Promise<void> {
  return enqueueBadgeMutation(async () => {
    await writePersistedBadgeCount(worker, 0);
    try {
      await worker.navigator?.clearAppBadge?.();
    } catch {
      // Ignore unsupported platforms.
    }
  });
}

export async function handleWorkerPushEvent(worker: PwaWorkerScope, rawData: { json(): unknown; text(): string } | undefined): Promise<void> {
  let payload: PushNotificationData = {};
  if (rawData) {
    try {
      const parsed = rawData.json();
      if (parsed && typeof parsed === "object") {
        payload = parsed as PushNotificationData;
      }
    } catch {
      payload = { body: rawData.text() };
    }
  }
  const title = payload.title?.trim() || "CodeMux";
  const body = payload.body?.trim() || "";
  const url = payload.url || (payload.sessionId ? `/chat?session=${encodeURIComponent(payload.sessionId)}` : "/chat");
  const isDevTunnel = (() => {
    try {
      return /\.devtunnels\.ms$/i.test(new URL(worker.location.origin).hostname);
    } catch {
      return false;
    }
  })();
  const iconUrl = isDevTunnel
    ? "https://gcore.jsdelivr.net/gh/freedom-git/codemux@release/public/assets/favicon-192.png"
    : "/assets/favicon-192.png";
  await Promise.all([
    worker.registration.showNotification(title, {
      body,
      icon: iconUrl,
      badge: iconUrl,
      tag: payload.tag || "codemux-notification",
      renotify: true,
      data: { url, sessionId: payload.sessionId },
    }),
    incrementWorkerAppBadge(worker),
  ]);
}

export async function handleWorkerNotificationClick(
  worker: PwaWorkerScope,
  notification: { close(): void; data?: { url?: string; sessionId?: string } },
): Promise<void> {
  notification.close();
  await clearWorkerAppBadge(worker);
  const relUrl = notification.data?.url
    || (notification.data?.sessionId ? `/chat?session=${encodeURIComponent(notification.data.sessionId)}` : "/chat");
  const targetUrl = new URL(relUrl, worker.location.origin).href;
  const clients = await worker.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (const client of clients) {
    if (client.url && new URL(client.url).origin === worker.location.origin) {
      try {
        client.postMessage(
          { type: "CODEMUX_OPEN_SESSION", sessionId: notification.data?.sessionId, url: relUrl },
          [],
        );
      } catch {
        // Ignore postMessage failure on unloaded frames
      }
      if (typeof client.focus === "function") {
        await client.focus().catch(() => {});
      }
      return;
    }
  }
  await worker.clients.openWindow(targetUrl);
}

// This file is compiled as a classic importScripts helper, not imported by pages.
if (typeof self !== "undefined" && "registration" in self) {
  const worker = self as unknown as PwaWorkerScope & { caches: CacheStorage };
  const manager = createPwaCacheManager(__PWA_BUILD_ID__, {
    origin: worker.location.origin,
    scope: worker.registration.scope,
    caches: worker.caches,
    clients: () => worker.clients.matchAll({ type: "window", includeUncontrolled: true }),
    clientVersion: requestPwaClientVersion,
    activeVersion: () => worker.registration.active
      ? requestPwaClientVersion(worker.registration.active) : Promise.resolve(undefined),
    updatePending: () => Boolean(worker.registration.installing || worker.registration.waiting),
    fetch: (request) => worker.fetch(request),
  });
  worker.codemuxCachedAsset = (request) => manager.asset(request);
  const cleanup = () => manager.cleanup().catch(() => { /* Keep caches if collection is unavailable. */ });
  worker.addEventListener("activate", (event) => event.waitUntil(cleanup()));
  worker.addEventListener("message", (event) => {
    if (event.data?.type === "CODEMUX_PWA_VERSION_REQUEST") event.ports?.[0]?.postMessage({ buildId: __PWA_BUILD_ID__ });
    if (event.data?.type === "CODEMUX_PWA_CLIENT_READY") event.waitUntil(cleanup());
    if (event.data?.type === "CODEMUX_CLEAR_BADGE") event.waitUntil(clearWorkerAppBadge(worker));
  });
  worker.addEventListener("push", (event) => {
    event.waitUntil(handleWorkerPushEvent(worker, event.data));
  });
  worker.addEventListener("notificationclick", (event) => {
    if (event.notification) {
      event.waitUntil(handleWorkerNotificationClick(worker, event.notification));
    }
  });
}
