import { isElectron } from "./platform";
import { gateway } from "./gateway-api";
import { gatewayClient } from "./gateway-client";
import type { WebPushStatusResult } from "../types/unified";

export type WebPushClientSupport =
  | "desktop-host"
  | "supported"
  | "ios-needs-install"
  | "insecure-context"
  | "permission-denied"
  | "unsupported";

export const WEB_PUSH_DISABLED_KEY = "codemux:web-push-disabled";
export const WEB_PUSH_BANNER_DISMISSED_KEY = "codemux:web-push-banner-dismissed";

export function isWebPushUserDisabled(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(WEB_PUSH_DISABLED_KEY) === "1";
  } catch {
    return false;
  }
}

export function setWebPushUserDisabled(disabled: boolean): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (disabled) {
      localStorage.setItem(WEB_PUSH_DISABLED_KEY, "1");
    } else {
      localStorage.removeItem(WEB_PUSH_DISABLED_KEY);
    }
  } catch {
    // Ignore storage failures in restricted browsing modes.
  }
}

export function isWebPushBannerDismissed(): boolean {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(WEB_PUSH_BANNER_DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function setWebPushBannerDismissed(dismissed: boolean): void {
  try {
    if (typeof localStorage === "undefined") return;
    if (dismissed) {
      localStorage.setItem(WEB_PUSH_BANNER_DISMISSED_KEY, "1");
    } else {
      localStorage.removeItem(WEB_PUSH_BANNER_DISMISSED_KEY);
    }
  } catch {
    // Ignore storage failures in restricted browsing modes.
  }
}

export function isLoopbackHostname(hostname: string): boolean {
  return /^(?:localhost|127\.0\.0\.1|\[::1\]|::1)$/i.test(hostname.trim());
}

export function isIosBrowser(): boolean {
  if (typeof navigator === "undefined") return false;
  return (
    /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}

export function isStandalonePwa(): boolean {
  if (typeof window === "undefined") return false;
  return (
    window.matchMedia?.("(display-mode: standalone)")?.matches === true
    || Boolean((navigator as Navigator & { standalone?: boolean }).standalone)
  );
}

export function detectWebPushSupport(): WebPushClientSupport {
  if (isElectron()) return "desktop-host";
  if (typeof window === "undefined" || typeof navigator === "undefined") return "unsupported";
  if (!window.isSecureContext) return "insecure-context";
  const hasPush =
    "serviceWorker" in navigator
    && "PushManager" in window
    && "Notification" in window;
  if (!hasPush) {
    if (isIosBrowser() && !isStandalonePwa()) {
      return "ios-needs-install";
    }
    return "unsupported";
  }
  if (Notification.permission === "denied") {
    return "permission-denied";
  }
  return "supported";
}

/**
 * Returns true when the top opt-in banner should be shown in Chat:
 * remote / mobile / installed PWA sessions where permission has not yet been decided.
 */
export function shouldOfferWebPushBanner(): boolean {
  if (detectWebPushSupport() !== "supported") return false;
  if (typeof Notification === "undefined" || Notification.permission !== "default") return false;
  if (isWebPushUserDisabled() || isWebPushBannerDismissed()) return false;
  if (typeof window === "undefined") return false;
  return isStandalonePwa() || !isLoopbackHostname(window.location.hostname);
}

/**
 * Must be invoked synchronously at the start of a user click/tap handler before
 * any network/WebSocket awaits so iOS WebKit preserves transient user activation.
 */
export function requestWebPushPermissionFromGesture(): Promise<NotificationPermission> {
  if (typeof Notification === "undefined") {
    return Promise.resolve("denied");
  }
  if (Notification.permission === "default") {
    return Notification.requestPermission();
  }
  return Promise.resolve(Notification.permission);
}

export function urlBase64ToUint8Array(base64Url: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64Url.length % 4)) % 4);
  const base64 = (base64Url + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const buffer = new ArrayBuffer(raw.length);
  const out = new Uint8Array(buffer);
  for (let i = 0; i < raw.length; i++) {
    out[i] = raw.charCodeAt(i);
  }
  return out;
}

function arrayBufferToBase64Url(buf: ArrayBuffer | null): string {
  if (!buf) return "";
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export async function ensurePushServiceWorker(): Promise<ServiceWorkerRegistration> {
  const existing = await navigator.serviceWorker.getRegistration("/");
  if (existing) {
    void existing.update?.().catch(() => {});
    await navigator.serviceWorker.ready;
    return existing;
  }
  const registered = await navigator.serviceWorker.register("/codemux-push-sw.js", { scope: "/" });
  await navigator.serviceWorker.ready;
  return registered;
}

/**
 * Clears the OS Home Screen / Dock app icon badge and resets the Service Worker's
 * persisted unread push counter whenever the user opens or returns to CodeMux.
 */
export function clearWebPushAppBadge(): void {
  if (isElectron() || typeof navigator === "undefined") return;
  const nav = navigator as Navigator & { clearAppBadge?: () => Promise<void> };
  try {
    void nav.clearAppBadge?.().catch(() => {});
  } catch {
    // Ignore unsupported browsers
  }
  if ("serviceWorker" in navigator) {
    try {
      navigator.serviceWorker.controller?.postMessage({ type: "CODEMUX_CLEAR_BADGE" });
      void navigator.serviceWorker.getRegistration?.("/")?.then((reg) => {
        reg?.active?.postMessage({ type: "CODEMUX_CLEAR_BADGE" });
      }).catch(() => {});
    } catch {
      // Ignore detached worker context
    }
  }
}

export async function getLocalPushSubscription(): Promise<PushSubscription | null> {
  if (isElectron() || typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
    return null;
  }
  try {
    const reg = await navigator.serviceWorker.getRegistration("/");
    if (!reg || !reg.pushManager) return null;
    return await reg.pushManager.getSubscription();
  } catch {
    return null;
  }
}

export async function subscribeCurrentBrowserToWebPush(vapidPublicKey: string): Promise<WebPushStatusResult> {
  // IMPORTANT: requestPermission MUST run directly in the user tap flow on iOS Safari.
  if (Notification.permission === "default") {
    const perm = await Notification.requestPermission();
    if (perm !== "granted") {
      throw new Error(perm === "denied" ? "PERMISSION_DENIED" : "PERMISSION_DISMISSED");
    }
  } else if (Notification.permission === "denied") {
    throw new Error("PERMISSION_DENIED");
  }

  const reg = await ensurePushServiceWorker();
  const desiredKey = urlBase64ToUint8Array(vapidPublicKey);
  let sub = await reg.pushManager.getSubscription();

  if (sub) {
    const currentKey = sub.options?.applicationServerKey
      ? new Uint8Array(sub.options.applicationServerKey)
      : null;
    const keyMismatch =
      !currentKey
      || currentKey.byteLength !== desiredKey.byteLength
      || currentKey.some((b, idx) => b !== desiredKey[idx]);
    if (keyMismatch) {
      await sub.unsubscribe().catch(() => {});
      sub = null;
    }
  }

  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: desiredKey,
    });
  }

  const json = sub.toJSON();
  const p256dh = json.keys?.p256dh || arrayBufferToBase64Url(sub.getKey("p256dh"));
  const auth = json.keys?.auth || arrayBufferToBase64Url(sub.getKey("auth"));
  if (!sub.endpoint || !p256dh || !auth) {
    throw new Error("Browser returned an incomplete PushSubscription");
  }

  const result = await gateway.subscribeWebPush({
    endpoint: sub.endpoint,
    keys: { p256dh, auth },
    userAgent: navigator.userAgent,
  });
  setWebPushUserDisabled(false);
  setWebPushBannerDismissed(false);
  return result;
}

export async function unsubscribeCurrentBrowserFromWebPush(): Promise<WebPushStatusResult> {
  setWebPushUserDisabled(true);
  const sub = await getLocalPushSubscription();
  const endpoint = sub?.endpoint;
  if (sub) {
    await sub.unsubscribe().catch(() => {});
  }
  if (endpoint) {
    return gateway.unsubscribeWebPush(endpoint);
  }
  return gateway.getWebPushStatus();
}

let autoSubscribeInFlight: Promise<boolean> | null = null;

/**
 * When notification permission was already granted on this device (and the user
 * has not explicitly turned the toggle off in Settings), silently ensures the
 * browser PushSubscription exists and is registered with the CodeMux host.
 */
export function ensureAutoSubscribedToWebPush(): Promise<boolean> {
  if (detectWebPushSupport() !== "supported") return Promise.resolve(false);
  if (typeof Notification === "undefined" || Notification.permission !== "granted") {
    return Promise.resolve(false);
  }
  if (isWebPushUserDisabled()) return Promise.resolve(false);
  if (autoSubscribeInFlight) return autoSubscribeInFlight;

  autoSubscribeInFlight = (async () => {
    try {
      await gatewayClient.ensureConnected();
      const localSub = await getLocalPushSubscription();
      const status = await gateway.getWebPushStatus(localSub?.endpoint);
      if (!status.vapidPublicKey) return false;

      if (localSub && status.subscribed) {
        const desiredKey = urlBase64ToUint8Array(status.vapidPublicKey);
        const currentKey = localSub.options?.applicationServerKey
          ? new Uint8Array(localSub.options.applicationServerKey)
          : null;
        const matches =
          currentKey
          && currentKey.byteLength === desiredKey.byteLength
          && currentKey.every((b, idx) => b === desiredKey[idx]);
        if (matches) return true;
      }

      const updated = await subscribeCurrentBrowserToWebPush(status.vapidPublicKey);
      return updated.subscribed;
    } catch {
      return false;
    } finally {
      autoSubscribeInFlight = null;
    }
  })();

  return autoSubscribeInFlight;
}
