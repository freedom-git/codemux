import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const gatewayMocks = vi.hoisted(() => ({
  getWebPushStatus: vi.fn(),
  subscribeWebPush: vi.fn(),
  unsubscribeWebPush: vi.fn(),
  ensureConnected: vi.fn(async () => {}),
}));

vi.mock("../../../../src/lib/gateway-api", () => ({
  gateway: {
    getWebPushStatus: gatewayMocks.getWebPushStatus,
    subscribeWebPush: gatewayMocks.subscribeWebPush,
    unsubscribeWebPush: gatewayMocks.unsubscribeWebPush,
  },
}));

vi.mock("../../../../src/lib/gateway-client", () => ({
  gatewayClient: {
    ensureConnected: gatewayMocks.ensureConnected,
  },
}));

import {
  ensureAutoSubscribedToWebPush,
  isWebPushBannerDismissed,
  isWebPushUserDisabled,
  requestWebPushPermissionFromGesture,
  setWebPushBannerDismissed,
  setWebPushUserDisabled,
  shouldOfferWebPushBanner,
  unsubscribeCurrentBrowserFromWebPush,
} from "../../../../src/lib/web-push";

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (idx: number) => Array.from(map.keys())[idx] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
  };
}

describe("web-push client helpers", () => {
  const originalWindow = globalThis.window;
  const originalNavigator = globalThis.navigator;
  const originalNotification = globalThis.Notification;
  const originalLocalStorage = globalThis.localStorage;

  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: createMemoryStorage(),
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow });
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: originalNavigator });
    Object.defineProperty(globalThis, "Notification", { configurable: true, value: originalNotification });
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: originalLocalStorage });
  });

  function setupBrowserEnv(options: {
    hostname?: string;
    standalone?: boolean;
    permission?: NotificationPermission;
    requestPermissionImpl?: () => Promise<NotificationPermission>;
    existingSub?: PushSubscription | null;
    newSub?: PushSubscription;
  }) {
    const subToReturn = options.newSub ?? ({
      endpoint: "https://web.push.apple.com/Q123",
      options: { applicationServerKey: new Uint8Array(65).fill(4).buffer },
      getKey: () => new Uint8Array([1, 2, 3, 4]).buffer,
      toJSON: () => ({
        endpoint: "https://web.push.apple.com/Q123",
        keys: { p256dh: "cDI1NmRo", auth: "YXV0aA" },
      }),
      unsubscribe: vi.fn(async () => true),
    } as unknown as PushSubscription);

    const pushManager = {
      getSubscription: vi.fn(async () => options.existingSub ?? null),
      subscribe: vi.fn(async () => subToReturn),
    };

    const reg = {
      scope: "https://spv8g8tp-8233.jpe1.devtunnels.ms/",
      pushManager,
    } as unknown as ServiceWorkerRegistration;

    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        isSecureContext: true,
        PushManager: function PushManager() {},
        Notification: function Notification() {},
        location: { hostname: options.hostname ?? "spv8g8tp-8233.jpe1.devtunnels.ms" },
        matchMedia: vi.fn().mockReturnValue({ matches: Boolean(options.standalone) }),
      },
    });

    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X)",
        platform: "iPhone",
        maxTouchPoints: 5,
        standalone: Boolean(options.standalone),
        serviceWorker: {
          ready: Promise.resolve(reg),
          getRegistration: vi.fn(async () => reg),
          register: vi.fn(async () => reg),
        },
      },
    });

    Object.defineProperty(globalThis, "Notification", {
      configurable: true,
      value: {
        permission: options.permission ?? "default",
        requestPermission: options.requestPermissionImpl ?? vi.fn(async () => "granted" as NotificationPermission),
      },
    });

    return { pushManager, reg };
  }

  describe("shouldOfferWebPushBanner", () => {
    it("offers banner on remote or standalone PWA origins when permission is default", () => {
      setupBrowserEnv({ hostname: "spv8g8tp-8233.jpe1.devtunnels.ms", permission: "default" });
      expect(shouldOfferWebPushBanner()).toBe(true);

      setWebPushBannerDismissed(true);
      expect(isWebPushBannerDismissed()).toBe(true);
      expect(shouldOfferWebPushBanner()).toBe(false);
    });

    it("skips banner on plain localhost tabs unless installed as standalone PWA", () => {
      setupBrowserEnv({ hostname: "localhost", standalone: false, permission: "default" });
      expect(shouldOfferWebPushBanner()).toBe(false);

      setupBrowserEnv({ hostname: "localhost", standalone: true, permission: "default" });
      expect(shouldOfferWebPushBanner()).toBe(true);
    });
  });

  describe("requestWebPushPermissionFromGesture", () => {
    it("invokes Notification.requestPermission synchronously when permission is default", async () => {
      const reqSpy = vi.fn(async () => "granted" as NotificationPermission);
      setupBrowserEnv({ permission: "default", requestPermissionImpl: reqSpy });
      const promise = requestWebPushPermissionFromGesture();
      expect(reqSpy).toHaveBeenCalledTimes(1);
      await expect(promise).resolves.toBe("granted");
    });
  });

  describe("ensureAutoSubscribedToWebPush", () => {
    it("silently registers push subscription when permission is already granted and not user-disabled", async () => {
      setupBrowserEnv({ permission: "granted", existingSub: null });
      // 65-byte uncompressed P-256 test public key base64url
      const fakeVapid = Buffer.alloc(65, 4).toString("base64url");
      gatewayMocks.getWebPushStatus.mockResolvedValue({
        vapidPublicKey: fakeVapid,
        subscriptionCount: 0,
        subscribed: false,
      });
      gatewayMocks.subscribeWebPush.mockResolvedValue({
        vapidPublicKey: fakeVapid,
        subscriptionCount: 1,
        subscribed: true,
      });

      const ok = await ensureAutoSubscribedToWebPush();
      expect(ok).toBe(true);
      expect(gatewayMocks.subscribeWebPush).toHaveBeenCalledTimes(1);
    });

    it("does not re-subscribe if the user explicitly toggled notifications off in Settings", async () => {
      setupBrowserEnv({ permission: "granted" });
      gatewayMocks.getWebPushStatus.mockResolvedValue({
        vapidPublicKey: "key",
        subscriptionCount: 0,
        subscribed: false,
      });
      await unsubscribeCurrentBrowserFromWebPush();
      expect(isWebPushUserDisabled()).toBe(true);

      const ok = await ensureAutoSubscribedToWebPush();
      expect(ok).toBe(false);
      expect(gatewayMocks.subscribeWebPush).not.toHaveBeenCalled();

      setWebPushUserDisabled(false);
      expect(isWebPushUserDisabled()).toBe(false);
    });
  });
});
