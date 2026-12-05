import { Show, Switch, Match, createEffect, createSignal, onMount } from "solid-js";
import { formatMessage, useI18n } from "../lib/i18n";
import { gateway, gatewayConnected } from "../lib/gateway-api";
import { gatewayClient } from "../lib/gateway-client";
import {
  detectWebPushSupport,
  getLocalPushSubscription,
  requestWebPushPermissionFromGesture,
  subscribeCurrentBrowserToWebPush,
  unsubscribeCurrentBrowserFromWebPush,
  type WebPushClientSupport,
} from "../lib/web-push";

export function WebPushSettings() {
  const { t } = useI18n();
  const [support, setSupport] = createSignal<WebPushClientSupport>(detectWebPushSupport());
  const [vapidPublicKey, setVapidPublicKey] = createSignal("");
  const [subscribed, setSubscribed] = createSignal(false);
  const [subscriptionCount, setSubscriptionCount] = createSignal(0);
  const [localEndpoint, setLocalEndpoint] = createSignal<string | undefined>(undefined);
  const [busy, setBusy] = createSignal(false);
  const [testing, setTesting] = createSignal(false);
  const [feedback, setFeedback] = createSignal<{ kind: "ok" | "error"; text: string } | null>(null);

  const refreshStatus = async () => {
    setSupport(detectWebPushSupport());
    try {
      await gatewayClient.ensureConnected();
      const localSub = await getLocalPushSubscription();
      const endpoint = localSub?.endpoint;
      setLocalEndpoint(endpoint);
      const status = await gateway.getWebPushStatus(endpoint);
      setVapidPublicKey(status.vapidPublicKey);
      setSubscriptionCount(status.subscriptionCount);
      setSubscribed(Boolean(endpoint && status.subscribed));
    } catch {
      // Gateway may still be connecting; user toggle will retry.
    }
  };

  createEffect(() => {
    if (gatewayConnected()) {
      void refreshStatus();
    }
  });

  onMount(() => {
    void refreshStatus();
  });

  const handleToggle = async () => {
    if (busy()) return;
    const currentlySubscribed = subscribed();
    // Request permission synchronously inside the user tap before any async WS waits.
    const permPromise = !currentlySubscribed ? requestWebPushPermissionFromGesture() : null;
    setBusy(true);
    setFeedback(null);
    try {
      if (currentlySubscribed) {
        await gatewayClient.ensureConnected();
        const status = await unsubscribeCurrentBrowserFromWebPush();
        setSubscribed(false);
        setLocalEndpoint(undefined);
        setSubscriptionCount(status.subscriptionCount);
      } else {
        const perm = await permPromise;
        if (perm !== "granted") {
          throw new Error(perm === "denied" ? "PERMISSION_DENIED" : "PERMISSION_DISMISSED");
        }
        await gatewayClient.ensureConnected();
        let key = vapidPublicKey();
        if (!key) {
          const status = await gateway.getWebPushStatus();
          key = status.vapidPublicKey;
          setVapidPublicKey(key);
        }
        const status = await subscribeCurrentBrowserToWebPush(key);
        const localSub = await getLocalPushSubscription();
        setLocalEndpoint(localSub?.endpoint);
        setSubscribed(status.subscribed);
        setSubscriptionCount(status.subscriptionCount);
        setSupport(detectWebPushSupport());
      }
    } catch (err) {
      setSupport(detectWebPushSupport());
      const code = err instanceof Error ? err.message : String(err);
      if (code === "PERMISSION_DENIED") {
        setFeedback({ kind: "error", text: t().webPush.permissionDeniedHint });
      } else if (code !== "PERMISSION_DISMISSED") {
        setFeedback({
          kind: "error",
          text: formatMessage(t().webPush.subscribeFailed, { message: code, error: code }),
        });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleSendTest = async () => {
    if (testing()) return;
    setTesting(true);
    setFeedback(null);
    try {
      await gatewayClient.ensureConnected();
      const targetEndpoint = support() === "desktop-host" ? undefined : localEndpoint();
      const result = await gateway.testWebPush(targetEndpoint);
      if (result.ok) {
        setFeedback({
          kind: "ok",
          text: formatMessage(t().webPush.testSentSuccess, { count: result.sent }),
        });
      } else {
        setFeedback({
          kind: "error",
          text: formatMessage(t().webPush.testSentFailed, {
            error: result.error || `HTTP ${result.statusCode ?? "error"}`,
          }),
        });
      }
      await refreshStatus();
    } catch (err) {
      setFeedback({
        kind: "error",
        text: formatMessage(t().webPush.testSentFailed, {
          error: err instanceof Error ? err.message : String(err),
        }),
      });
    } finally {
      setTesting(false);
    }
  };

  const canSendTest = () =>
    support() === "desktop-host" ? subscriptionCount() > 0 : subscribed();

  return (
    <section id="section-push">
      <h2 class="cm-eyebrow !text-[11px] mb-3 px-1">
        {t().webPush.sectionTitle}
      </h2>
      <div class="bg-[var(--cm-surface)] dark:bg-white/[0.025] rounded-xl border border-[var(--cm-hairline-strong)] shadow-[var(--cm-shadow-sm)] overflow-hidden">
        <div class="p-4 sm:p-6">
          <div class="flex items-start justify-between gap-4">
            <div class="flex items-start gap-3 min-w-0">
              <div class="w-9 h-9 rounded-lg bg-indigo-100 dark:bg-indigo-900/30 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shrink-0 mt-0.5">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
                  <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
                </svg>
              </div>
              <div class="min-w-0">
                <div class="flex items-center gap-2 flex-wrap">
                  <h3 class="text-base font-medium text-gray-900 dark:text-white">
                    {t().webPush.cardTitle}
                  </h3>
                  <span class="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-indigo-100 text-indigo-800 dark:bg-indigo-900/30 dark:text-indigo-300">
                    {t().webPush.badge}
                  </span>
                </div>
                <p class="text-sm text-gray-500 dark:text-gray-400 mt-1 leading-relaxed">
                  {t().webPush.cardDesc}
                </p>
              </div>
            </div>

            <Show when={support() === "supported"}>
              <button
                type="button"
                role="switch"
                aria-checked={subscribed()}
                aria-label={t().webPush.cardTitle}
                disabled={busy()}
                onClick={() => void handleToggle()}
                class={`relative inline-flex h-6 w-11 flex-shrink-0 items-center rounded-full transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--cm-accent)] disabled:opacity-50 ${
                  subscribed() ? "bg-blue-600 cursor-pointer" : "bg-gray-300 dark:bg-slate-600 cursor-pointer"
                }`}
              >
                <span
                  class={`inline-block h-4 w-4 rounded-full bg-white shadow-sm transition-transform ${
                    subscribed() ? "translate-x-6" : "translate-x-1"
                  }`}
                />
              </button>
            </Show>
          </div>

          {/* Status & guidance footer */}
          <div class="mt-4 pt-3 border-t border-[var(--cm-hairline)] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div class="text-xs leading-relaxed">
              <Switch>
                <Match when={support() === "desktop-host"}>
                  <div class="flex items-center gap-1.5 text-gray-700 dark:text-gray-300 font-medium">
                    <span class={`w-2 h-2 rounded-full shrink-0 ${subscriptionCount() > 0 ? "bg-emerald-500" : "bg-gray-400 dark:bg-slate-500"}`} />
                    <span>
                      {subscriptionCount() > 0
                        ? formatMessage(t().webPush.desktopSubscribedCount, { count: subscriptionCount() })
                        : t().webPush.desktopNoneSubscribed}
                    </span>
                  </div>
                  <p class="mt-1 text-gray-500 dark:text-gray-400">
                    {t().webPush.desktopGuide}
                  </p>
                </Match>

                <Match when={support() === "ios-needs-install"}>
                  <p class="text-amber-700 dark:text-amber-400 font-medium">
                    {t().webPush.iosInstallHint}
                  </p>
                </Match>

                <Match when={support() === "insecure-context"}>
                  <p class="text-amber-700 dark:text-amber-400">
                    {t().webPush.insecureContextHint}
                  </p>
                </Match>

                <Match when={support() === "permission-denied"}>
                  <p class="text-red-600 dark:text-red-400">
                    {t().webPush.permissionDeniedHint}
                  </p>
                </Match>

                <Match when={support() === "unsupported"}>
                  <p class="text-gray-500 dark:text-gray-400">
                    {t().webPush.unsupportedHint}
                  </p>
                </Match>

                <Match when={support() === "supported"}>
                  <div class="flex items-center gap-1.5">
                    <span class={`w-2 h-2 rounded-full shrink-0 ${subscribed() ? "bg-emerald-500" : "bg-gray-400 dark:bg-slate-500"}`} />
                    <span class={subscribed() ? "text-emerald-700 dark:text-emerald-400 font-medium" : "text-gray-500 dark:text-gray-400"}>
                      {subscribed() ? t().webPush.enabledOnDevice : t().webPush.disabledOnDevice}
                    </span>
                  </div>
                </Match>
              </Switch>
            </div>

            <Show when={canSendTest()}>
              <button
                type="button"
                disabled={testing()}
                onClick={() => void handleSendTest()}
                class="self-start sm:self-auto shrink-0 px-3 py-1.5 rounded-lg border border-[var(--cm-hairline-strong)] bg-[var(--cm-surface-2)] hover:bg-gray-100 dark:hover:bg-slate-700/70 text-xs font-medium text-gray-700 dark:text-gray-200 transition-colors disabled:opacity-50"
              >
                {testing() ? t().webPush.sendingTest : t().webPush.sendTest}
              </button>
            </Show>
          </div>

          <Show when={feedback()}>
            {(fb) => (
              <p
                role="status"
                class={`mt-2.5 text-xs ${
                  fb().kind === "ok"
                    ? "text-emerald-600 dark:text-emerald-400"
                    : "text-red-600 dark:text-red-400"
                }`}
              >
                {fb().text}
              </p>
            )}
          </Show>
        </div>
      </div>
    </section>
  );
}
