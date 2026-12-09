import { describe, expect, it, vi } from "vitest";
import {
  clearWorkerAppBadge,
  createPwaCacheManager,
  handleWorkerNotificationClick,
  handleWorkerPushEvent,
  requestPwaClientVersion,
} from "../../../../src/web/pwa-cache-worker";

const current = "a".repeat(32);
const old = "b".repeat(32);
const unused = "c".repeat(32);
const origin = "https://codemux.example";
const cacheName = (version: string) => `codemux-web-${version}-precache-v2-${origin}/`;

function fixture() {
  const stored = new Map<string, Map<string, Response>>([
    [cacheName(current), new Map()],
    [cacheName(old), new Map([[`${origin}/assets/Settings-AbCd1234.js`, new Response("old chunk")]])],
    [cacheName(unused), new Map()],
    ["another-app", new Map()],
  ]);
  const clients = [{ id: "new-tab", postMessage: vi.fn() }, { id: "old-tab", postMessage: vi.fn() }];
  const environment = {
    origin,
    scope: `${origin}/`,
    caches: {
      keys: vi.fn(async () => [...stored.keys()]),
      delete: vi.fn(async (name: string) => stored.delete(name)),
      open: vi.fn(async (name: string) => ({ match: async (request: Request) => stored.get(name)?.get(request.url) }) as Cache),
    },
    clients: vi.fn(async () => clients),
    clientVersion: vi.fn(async (client: { id: string }): Promise<string | undefined> => client.id === "new-tab" ? current : old),
    activeVersion: vi.fn(async (): Promise<string | undefined> => current),
    updatePending: vi.fn(() => false),
    fetch: vi.fn(async () => new Response("network")),
  };
  return { stored, clients, environment, manager: createPwaCacheManager(current, environment) };
}

describe("createPwaCacheManager", () => {
  it("keeps chunks needed by a live old tab and collects unused versions", async () => {
    const { manager, environment } = fixture();
    await manager.cleanup();
    expect(environment.caches.delete.mock.calls).toEqual([[cacheName(unused)]]);
    expect(await (await manager.asset(new Request(`${origin}/assets/Settings-AbCd1234.js`))).text()).toBe("old chunk");
    expect(environment.fetch).not.toHaveBeenCalled();
  });

  it("collects an old version after its last client is gone", async () => {
    const { manager, clients, environment } = fixture();
    clients.pop();
    await manager.cleanup();
    expect(environment.caches.delete.mock.calls).toEqual([[cacheName(old)], [cacheName(unused)]]);
  });

  it("retains all versions when a suspended client cannot identify its build", async () => {
    const { manager, environment } = fixture();
    environment.clientVersion.mockResolvedValueOnce(current).mockResolvedValueOnce(undefined);
    await manager.cleanup();
    expect(environment.caches.delete).not.toHaveBeenCalled();
  });

  it("retains all versions if a new client appears during collection", async () => {
    const { manager, clients, environment } = fixture();
    environment.clients.mockResolvedValueOnce([...clients]).mockResolvedValueOnce([...clients, { id: "arriving", postMessage: vi.fn() }]);
    await manager.cleanup();
    expect(environment.caches.delete).not.toHaveBeenCalled();
  });

  it.each(["pending", "new-active", "unknown-active"])("does not collect while another worker is %s", async (state) => {
    const { manager, environment } = fixture();
    if (state === "pending") environment.updatePending.mockReturnValue(true);
    else environment.activeVersion.mockResolvedValue(state === "new-active" ? old : undefined);
    await manager.cleanup();
    expect(environment.caches.delete).not.toHaveBeenCalled();
  });

  it("stops collecting if a new worker activates during client discovery", async () => {
    const { manager, environment } = fixture();
    environment.activeVersion.mockResolvedValueOnce(current).mockResolvedValue(old);
    await manager.cleanup();
    expect(environment.caches.delete).not.toHaveBeenCalled();
  });

  it.each([
    `${origin}/api/settings/shared`, `${origin}/chat`, `${origin}/assets/logo.png`,
    `${origin}/assets/plain.js`, `${origin}/assets/Settings-AbCd1234.js?query=1`,
    "https://other.example/assets/Settings-AbCd1234.js",
  ])("never reads version caches for %s", async (url) => {
    const { manager, environment } = fixture();
    expect(await (await manager.asset(new Request(url))).text()).toBe("network");
    expect(environment.caches.open).not.toHaveBeenCalled();
  });

  it("uses the network for an absent chunk or non-GET request", async () => {
    const { manager, environment } = fixture();
    await manager.asset(new Request(`${origin}/assets/missing-AbCd1234.css`));
    await manager.asset(new Request(`${origin}/assets/Settings-AbCd1234.js`, { method: "POST" }));
    expect(environment.fetch).toHaveBeenCalledTimes(2);
  });
});

describe("requestPwaClientVersion", () => {
  it("reads a client's compiled version over a dedicated message port", async () => {
    const client = { postMessage: (_message: unknown, ports: Transferable[]) => (ports[0] as MessagePort).postMessage({ buildId: old }) };
    expect(await requestPwaClientVersion(client)).toBe(old);
  });

  it("treats a client that cannot respond as unknown", async () => {
    expect(await requestPwaClientVersion({ postMessage: vi.fn() }, 1)).toBeUndefined();
    expect(await requestPwaClientVersion({ postMessage: () => { throw new Error("closed"); } })).toBeUndefined();
  });
});

describe("Web Push worker handlers", () => {
  it("shows system notifications from encrypted push JSON and opens or focuses the target session on click", async () => {
    const showNotification = vi.fn(async () => {});
    const openWindow = vi.fn(async () => null);
    const focus = vi.fn(async () => null);
    const postMessage = vi.fn();

    const workerNoClients: any = {
      location: { origin },
      registration: { scope: `${origin}/`, showNotification },
      clients: {
        matchAll: vi.fn(async () => []),
        openWindow,
      },
    };

    await handleWorkerPushEvent(workerNoClients, {
      json: () => ({ title: "✅ Architecture Lab", body: "会话已完成", sessionId: "conv_123", tag: "tag-1" }),
      text: () => "",
    });
    expect(showNotification).toHaveBeenCalledWith("✅ Architecture Lab", expect.objectContaining({
      body: "会话已完成",
      tag: "tag-1",
      data: { url: "/chat?session=conv_123", sessionId: "conv_123" },
    }));

    const close1 = vi.fn();
    await handleWorkerNotificationClick(workerNoClients, {
      close: close1,
      data: { url: "/chat?session=conv_123", sessionId: "conv_123" },
    });
    expect(close1).toHaveBeenCalledOnce();
    expect(openWindow).toHaveBeenCalledWith(`${origin}/chat?session=conv_123`);

    const workerWithOpenClient: any = {
      location: { origin },
      registration: { scope: `${origin}/`, showNotification },
      clients: {
        matchAll: vi.fn(async () => [{ id: "win-1", url: `${origin}/chat`, postMessage, focus }]),
        openWindow,
      },
    };
    const close2 = vi.fn();
    await handleWorkerNotificationClick(workerWithOpenClient, {
      close: close2,
      data: { url: "/chat?session=conv_123", sessionId: "conv_123" },
    });
    expect(postMessage).toHaveBeenCalledWith(
      { type: "CODEMUX_OPEN_SESSION", sessionId: "conv_123", url: "/chat?session=conv_123" },
      [],
    );
    expect(focus).toHaveBeenCalledOnce();
  });

  it("increments persisted app badge count across pushes (1, 2, 3) and clears back to 0 on click or clear", async () => {
    const badgeStorage = new Map<string, Response>();
    const setAppBadge = vi.fn(async () => {});
    const clearAppBadge = vi.fn(async () => {});
    const showNotification = vi.fn(async () => {});

    const makeWorkerInstance = (): any => ({
      location: { origin },
      navigator: { setAppBadge, clearAppBadge },
      registration: { scope: `${origin}/`, showNotification },
      caches: {
        open: vi.fn(async () => ({
          match: vi.fn(async (url: string) => badgeStorage.get(url)?.clone()),
          put: vi.fn(async (url: string, res: Response) => {
            badgeStorage.set(url, res.clone());
          }),
        })),
      },
      clients: {
        matchAll: vi.fn(async () => []),
        openWindow: vi.fn(async () => null),
      },
    });

    // Push #1 on worker isolate 1 -> badge 1
    await handleWorkerPushEvent(makeWorkerInstance(), {
      json: () => ({ title: "Done 1", sessionId: "s1" }),
      text: () => "",
    });
    // Push #2 & #3 on freshly restarted worker isolates -> badge 2, then 3
    await handleWorkerPushEvent(makeWorkerInstance(), {
      json: () => ({ title: "Done 2", sessionId: "s2" }),
      text: () => "",
    });
    await handleWorkerPushEvent(makeWorkerInstance(), {
      json: () => ({ title: "Done 3", sessionId: "s3" }),
      text: () => "",
    });

    expect(setAppBadge.mock.calls.map((c) => c[0])).toEqual([1, 2, 3]);

    // Clicking a notification clears badge and resets counter to 0
    await handleWorkerNotificationClick(makeWorkerInstance(), {
      close: vi.fn(),
      data: { sessionId: "s3" },
    });
    expect(clearAppBadge).toHaveBeenCalledTimes(1);

    // Next push starts cleanly from 1 again
    await handleWorkerPushEvent(makeWorkerInstance(), {
      json: () => ({ title: "Done 4", sessionId: "s4" }),
      text: () => "",
    });
    expect(setAppBadge).toHaveBeenLastCalledWith(1);

    // Foreground CODEMUX_CLEAR_BADGE helper also resets to 0
    await clearWorkerAppBadge(makeWorkerInstance());
    expect(clearAppBadge).toHaveBeenCalledTimes(2);
  });

  it("uses cookie-free public icon URL on private devtunnels.ms origins and local asset path otherwise", async () => {
    const showNotification = vi.fn(async () => {});
    const makeWorker = (workerOrigin: string): any => ({
      location: { origin: workerOrigin },
      registration: { scope: `${workerOrigin}/`, showNotification },
      clients: {
        matchAll: vi.fn(async () => []),
        openWindow: vi.fn(async () => null),
      },
    });

    await handleWorkerPushEvent(makeWorker("https://codemux.example"), {
      json: () => ({ title: "Local" }),
      text: () => "",
    });
    expect(showNotification).toHaveBeenLastCalledWith("Local", expect.objectContaining({
      icon: "/assets/favicon-192.png",
      badge: "/assets/favicon-192.png",
    }));

    await handleWorkerPushEvent(makeWorker("https://spv8g8tp-8233.jpe1.devtunnels.ms"), {
      json: () => ({ title: "Tunnel" }),
      text: () => "",
    });
    expect(showNotification).toHaveBeenLastCalledWith("Tunnel", expect.objectContaining({
      icon: "https://gcore.jsdelivr.net/gh/freedom-git/codemux@release/public/assets/favicon-192.png",
      badge: "https://gcore.jsdelivr.net/gh/freedom-git/codemux@release/public/assets/favicon-192.png",
    }));
  });
});

