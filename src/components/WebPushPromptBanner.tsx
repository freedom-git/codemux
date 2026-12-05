import { Show, createEffect, createSignal, onCleanup, onMount } from "solid-js";
import { useI18n } from "../lib/i18n";
import { gateway, gatewayConnected } from "../lib/gateway-api";
import { gatewayClient } from "../lib/gateway-client";
import {
  ensureAutoSubscribedToWebPush,
  requestWebPushPermissionFromGesture,
  setWebPushBannerDismissed,
  shouldOfferWebPushBanner,
  subscribeCurrentBrowserToWebPush,
} from "../lib/web-push";

/**
 * Lightweight top opt-in banner for mobile / remote / installed PWA clients,
 * plus silent background subscription renewal when permission is already granted.
 */
export function WebPushPromptBanner() {
  const { t } = useI18n();
  const [visible, setVisible] = createSignal(false);
  const [enabling, setEnabling] = createSignal(false);
  const [cachedVapidKey, setCachedVapidKey] = createSignal("");

  const syncPushState = async () => {
    if (typeof Notification !== "undefined" && Notification.permission === "granted") {
      setVisible(false);
      if (gatewayConnected()) {
        void ensureAutoSubscribedToWebPush();
      }
      return;
    }

    const shouldShow = shouldOfferWebPushBanner();
    setVisible(shouldShow);

    if (shouldShow && gatewayConnected() && !cachedVapidKey()) {
      try {
        const status = await gateway.getWebPushStatus();
        if (status.vapidPublicKey) {
          setCachedVapidKey(status.vapidPublicKey);
        }
      } catch {
        // Ignore; handleEnable will fetch after permission grant if needed.
      }
    }
  };

  createEffect(() => {
    if (gatewayConnected()) {
      void syncPushState();
    }
  });

  onMount(() => {
    void syncPushState();
    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        void syncPushState();
      }
    };
    document.addEventListener("visibilitychange", handleVisibility);
    onCleanup(() => document.removeEventListener("visibilitychange", handleVisibility));
  });

  const handleEnable = async () => {
    if (enabling()) return;
    // CRITICAL on iOS WebKit: invoke requestPermission synchronously on tap!
    const permPromise = requestWebPushPermissionFromGesture();
    setEnabling(true);
    try {
      const perm = await permPromise;
      if (perm === "denied") {
        setVisible(false);
        return;
      }
      if (perm !== "granted") {
        return;
      }
      await gatewayClient.ensureConnected();
      let key = cachedVapidKey();
      if (!key) {
        const status = await gateway.getWebPushStatus();
        key = status.vapidPublicKey;
        setCachedVapidKey(key);
      }
      await subscribeCurrentBrowserToWebPush(key);
      setVisible(false);
    } catch {
      // Keep unobtrusive; user can retry or use Settings.
    } finally {
      setEnabling(false);
    }
  };

  const handleDismiss = () => {
    setWebPushBannerDismissed(true);
    setVisible(false);
  };

  return (
    <Show when={visible()}>
      <div
        role="region"
        aria-label={t().webPush.sectionTitle}
        data-testid="chat-web-push-banner"
        class="w-full flex-shrink-0 px-3 py-2 border-b border-indigo-500/20 bg-indigo-500/[0.08] dark:bg-indigo-500/[0.12] flex items-center justify-between gap-2.5 text-xs text-indigo-950 dark:text-indigo-100"
      >
        <div class="flex items-center gap-2 min-w-0">
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            class="shrink-0 text-indigo-600 dark:text-indigo-400"
            aria-hidden="true"
          >
            <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
            <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
          </svg>
          <span class="min-w-0 leading-snug text-pretty">
            {t().webPush.bannerPrompt}
          </span>
        </div>

        <div class="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            data-testid="chat-web-push-enable"
            disabled={enabling()}
            onClick={() => void handleEnable()}
            class="px-2.5 py-1 rounded-md font-medium bg-indigo-600 hover:bg-indigo-700 text-white transition-colors disabled:opacity-50 cursor-pointer"
          >
            {enabling() ? t().webPush.bannerEnabling : t().webPush.bannerEnable}
          </button>
          <button
            type="button"
            data-testid="chat-web-push-dismiss"
            aria-label={t().webPush.bannerDismiss}
            onClick={handleDismiss}
            class="p-1 rounded-md text-indigo-700/70 dark:text-indigo-200/70 hover:bg-indigo-500/15 hover:text-indigo-900 dark:hover:text-white transition-colors cursor-pointer"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </button>
        </div>
      </div>
    </Show>
  );
}
