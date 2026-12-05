// ============================================================================
// Web Push Notification Service
// Manages local VAPID keys, per-device PushSubscription persistence, and
// end-to-end encrypted push delivery (Apple APNs / Google FCM / WNS / Mozilla)
// when CodeMux sessions finish, error, or request human input.
// ============================================================================

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { EngineManager } from "../gateway/engine-manager";
import {
  WeixinSessionNotifier,
  type StructuredSessionNotification,
} from "../channels/weixin-ilink/weixin-ilink-notifier";
import { getUserDataPath } from "./app-paths";
import { mainLog } from "./logger";
import {
  buildVapidAuthorizationHeader,
  encryptWebPushPayload,
  generateVapidKeys,
  type PushSubscriptionKeys,
  type VapidKeySet,
} from "./web-push-crypto";
import type {
  EngineCatalogSnapshot,
  UnifiedMessage,
  UnifiedPart,
  UnifiedPermission,
  UnifiedQuestion,
  UnifiedSession,
  WebPushStatusResult,
  WebPushSubscribeRequest,
  WebPushTestResult,
} from "../../../src/types/unified";

const LOG_PREFIX = "[WebPush]";
const STORE_FILENAME = "web-push.json";
const MAX_PAYLOAD_TEXT_CHARS = 220;
const PUSH_TIMEOUT_MS = 12_000;

export interface StoredPushSubscription {
  endpoint: string;
  keys: PushSubscriptionKeys;
  deviceId?: string;
  userAgent?: string;
  createdAt: number;
  updatedAt: number;
}

interface PersistedWebPushStore {
  version: 1;
  vapid: VapidKeySet;
  subscriptions: StoredPushSubscription[];
}

export interface WebPushNotificationPayload {
  title: string;
  body: string;
  tag: string;
  url: string;
  sessionId?: string;
  kind: "completed" | "error" | "question" | "permission" | "test";
  timestamp: number;
}

/** Validate that a push subscription endpoint is a public HTTPS URL (prevents SSRF). */
export function validatePushEndpoint(endpoint: string): URL {
  if (typeof endpoint !== "string" || !endpoint.trim() || endpoint.length > 4096) {
    throw new Error("Invalid push endpoint URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new Error("Malformed push endpoint URL");
  }
  if (parsed.protocol !== "https:") {
    throw new Error("Push endpoint must use HTTPS");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Push endpoint must not contain credentials");
  }
  const host = parsed.hostname.toLowerCase();
  if (
    !host
    || host === "localhost"
    || host.endsWith(".localhost")
    || host.endsWith(".local")
    || host.endsWith(".internal")
    || host.startsWith("[")
    || net.isIP(host) !== 0
    || !host.includes(".")
  ) {
    throw new Error("Push endpoint must be a public HTTPS domain");
  }
  return parsed;
}

function truncateText(text: string, maxChars = MAX_PAYLOAD_TEXT_CHARS): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars).trimEnd()}…`;
}

export class WebPushService {
  private store: PersistedWebPushStore | null = null;
  private notifier: WeixinSessionNotifier | null = null;
  private engineManager: EngineManager | null = null;
  private unbindEngineEvents: (() => void) | null = null;
  private customStorePath?: string;
  private customFetch?: typeof fetch;

  constructor(options?: { storePath?: string; fetchImpl?: typeof fetch }) {
    this.customStorePath = options?.storePath;
    this.customFetch = options?.fetchImpl;
  }

  private getStorePath(): string | null {
    if (this.customStorePath) return this.customStorePath;
    try {
      const dir = getUserDataPath();
      return dir ? path.join(dir, STORE_FILENAME) : null;
    } catch {
      return null;
    }
  }

  private ensureStore(): PersistedWebPushStore {
    if (this.store) return this.store;
    const filePath = this.getStorePath();
    try {
      if (filePath && fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<PersistedWebPushStore>;
        if (
          parsed
          && parsed.vapid?.publicKey
          && parsed.vapid?.privateKeyJwk
          && Array.isArray(parsed.subscriptions)
        ) {
          this.store = {
            version: 1,
            vapid: parsed.vapid,
            subscriptions: parsed.subscriptions.filter(
              (sub): sub is StoredPushSubscription =>
                Boolean(sub?.endpoint && sub?.keys?.p256dh && sub?.keys?.auth),
            ),
          };
          return this.store;
        }
      }
    } catch (err) {
      mainLog.warn(`${LOG_PREFIX} Failed to read existing store, generating fresh VAPID keys:`, err);
    }

    this.store = {
      version: 1,
      vapid: generateVapidKeys(),
      subscriptions: [],
    };
    this.persistStore();
    return this.store;
  }

  private persistStore(): void {
    if (!this.store) return;
    const filePath = this.getStorePath();
    if (!filePath) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmpPath = `${filePath}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(this.store, null, 2), { mode: 0o600 });
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      mainLog.error(`${LOG_PREFIX} Failed to persist web-push store:`, err);
    }
  }

  init(engineManager: EngineManager): void {
    this.shutdown();
    this.engineManager = engineManager;
    if (typeof engineManager?.on !== "function") return;

    this.notifier = new WeixinSessionNotifier({
      isEnabled: () => (this.store ? this.store.subscriptions.length > 0 : this.ensureStore().subscriptions.length > 0),
      isOwnedByWeixinChat: () => false,
      sendStructuredNotification: (notification) => this.broadcastSessionNotification(notification),
      fetchSession: async (sessionId) => {
        try {
          return typeof engineManager.getSession === "function"
            ? await engineManager.getSession(sessionId)
            : null;
        } catch {
          return null;
        }
      },
      fetchLatestAssistantMessage: async (sessionId) => {
        try {
          if (typeof engineManager.listMessages !== "function") return null;
          const msgs = await engineManager.listMessages(sessionId);
          for (let i = msgs.length - 1; i >= 0; i--) {
            if (msgs[i].role === "assistant") return msgs[i];
          }
          return null;
        } catch {
          return null;
        }
      },
    });

    const onCatalog = (snapshot: EngineCatalogSnapshot) => this.notifier?.onCatalogUpdated(snapshot);
    const onSessionCreated = (data: { session: UnifiedSession }) => this.notifier?.onSessionSnapshot(data.session);
    const onSessionUpdated = (data: { session: Partial<UnifiedSession> & Pick<UnifiedSession, "id" | "engineType"> }) =>
      this.notifier?.onSessionSnapshot(data.session as UnifiedSession);
    const onPartUpdated = (data: { sessionId: string; part: UnifiedPart }) =>
      this.notifier?.onPartUpdated(data.sessionId, data.part);
    const onMessageUpdated = (data: { sessionId: string; message: UnifiedMessage }) =>
      this.notifier?.onMessageUpdated(data.sessionId, data.message);
    const onQuestionAsked = (data: { question: UnifiedQuestion }) =>
      this.notifier?.onQuestionAsked(data.question);
    const onQuestionReplied = (data: { questionId: string }) =>
      this.notifier?.onQuestionReplied(data.questionId);
    const onPermissionAsked = (data: { permission: UnifiedPermission }) =>
      this.notifier?.onPermissionAsked(data.permission);
    const onPermissionReplied = (data: { permissionId: string }) =>
      this.notifier?.onPermissionReplied(data.permissionId);

    engineManager.on("catalog.updated", onCatalog);
    engineManager.on("session.created", onSessionCreated);
    engineManager.on("session.updated", onSessionUpdated);
    engineManager.on("message.part.updated", onPartUpdated);
    engineManager.on("message.updated", onMessageUpdated);
    engineManager.on("question.asked", onQuestionAsked);
    engineManager.on("question.replied", onQuestionReplied);
    engineManager.on("permission.asked", onPermissionAsked);
    engineManager.on("permission.replied", onPermissionReplied);

    this.unbindEngineEvents = () => {
      if (typeof engineManager.off !== "function") return;
      engineManager.off("catalog.updated", onCatalog);
      engineManager.off("session.created", onSessionCreated);
      engineManager.off("session.updated", onSessionUpdated);
      engineManager.off("message.part.updated", onPartUpdated);
      engineManager.off("message.updated", onMessageUpdated);
      engineManager.off("question.asked", onQuestionAsked);
      engineManager.off("question.replied", onQuestionReplied);
      engineManager.off("permission.asked", onPermissionAsked);
      engineManager.off("permission.replied", onPermissionReplied);
    };
  }

  shutdown(): void {
    this.unbindEngineEvents?.();
    this.unbindEngineEvents = null;
    this.notifier?.dispose();
    this.notifier = null;
    this.engineManager = null;
  }

  getStatus(endpoint?: string): WebPushStatusResult {
    const store = this.ensureStore();
    const subscribed = endpoint
      ? store.subscriptions.some((sub) => sub.endpoint === endpoint)
      : false;
    return {
      vapidPublicKey: store.vapid.publicKey,
      subscriptionCount: store.subscriptions.length,
      subscribed,
      hostName: os.hostname(),
    };
  }

  subscribe(req: WebPushSubscribeRequest, deviceId?: string): WebPushStatusResult {
    validatePushEndpoint(req.endpoint);
    if (!req.keys?.p256dh || !req.keys?.auth) {
      throw new Error("Push subscription keys (p256dh, auth) are required");
    }
    // Dry-run validate key format before storing
    encryptWebPushPayload("{}", req.keys);

    const store = this.ensureStore();
    const now = Date.now();
    const existingIdx = store.subscriptions.findIndex((s) => s.endpoint === req.endpoint);
    const entry: StoredPushSubscription = {
      endpoint: req.endpoint,
      keys: { p256dh: req.keys.p256dh, auth: req.keys.auth },
      ...(deviceId ? { deviceId } : {}),
      ...(req.userAgent ? { userAgent: req.userAgent.slice(0, 256) } : {}),
      createdAt: existingIdx >= 0 ? store.subscriptions[existingIdx].createdAt : now,
      updatedAt: now,
    };

    if (existingIdx >= 0) {
      store.subscriptions[existingIdx] = entry;
    } else {
      store.subscriptions.push(entry);
    }
    this.persistStore();
    mainLog.info(`${LOG_PREFIX} Registered push subscription (${store.subscriptions.length} active)`);
    return this.getStatus(req.endpoint);
  }

  unsubscribe(endpoint: string): WebPushStatusResult {
    const store = this.ensureStore();
    const before = store.subscriptions.length;
    store.subscriptions = store.subscriptions.filter((s) => s.endpoint !== endpoint);
    if (store.subscriptions.length !== before) {
      this.persistStore();
      mainLog.info(`${LOG_PREFIX} Removed push subscription (${store.subscriptions.length} remaining)`);
    }
    return this.getStatus(endpoint);
  }

  async sendTestNotification(endpoint?: string): Promise<WebPushTestResult> {
    const store = this.ensureStore();
    const targets = endpoint
      ? store.subscriptions.filter((s) => s.endpoint === endpoint)
      : store.subscriptions.slice();

    if (targets.length === 0) {
      return { ok: false, sent: 0, error: "No active Web Push subscription found." };
    }

    const hostLabel = os.hostname();
    const payload: WebPushNotificationPayload = {
      title: `🔔 CodeMux (${hostLabel})`,
      body: "系统级推送通知已连通！会话跑完或等待回答问题时将直接推送到此设备。",
      tag: `codemux-test-${Date.now()}`,
      url: "/chat",
      kind: "test",
      timestamp: Date.now(),
    };

    let sent = 0;
    let lastError: string | undefined;
    let lastStatusCode: number | undefined;

    for (const sub of targets) {
      const res = await this.deliverToSubscription(sub, payload);
      if (res.ok) {
        sent++;
      } else {
        lastError = res.error;
        lastStatusCode = res.statusCode;
      }
    }

    return {
      ok: sent > 0,
      sent,
      ...(lastStatusCode !== undefined ? { statusCode: lastStatusCode } : {}),
      ...(sent === 0 && lastError ? { error: lastError } : {}),
    };
  }

  private async broadcastSessionNotification(event: StructuredSessionNotification): Promise<boolean> {
    const store = this.ensureStore();
    if (store.subscriptions.length === 0) return false;

    const hostLabel = os.hostname();
    const payload: WebPushNotificationPayload = {
      title: truncateText(event.title, 80),
      body: truncateText(`${event.body}\n🖥 ${hostLabel}`, MAX_PAYLOAD_TEXT_CHARS),
      tag: event.tag,
      url: `/chat?session=${encodeURIComponent(event.sessionId)}`,
      sessionId: event.sessionId,
      kind: event.kind,
      timestamp: Date.now(),
    };

    const results = await Promise.all(
      store.subscriptions.map((sub) => this.deliverToSubscription(sub, payload)),
    );
    return results.some((r) => r.ok);
  }

  private async deliverToSubscription(
    sub: StoredPushSubscription,
    payload: WebPushNotificationPayload,
  ): Promise<{ ok: boolean; statusCode?: number; error?: string }> {
    const store = this.ensureStore();
    try {
      validatePushEndpoint(sub.endpoint);
      const body = encryptWebPushPayload(JSON.stringify(payload), sub.keys);
      const authHeader = buildVapidAuthorizationHeader(sub.endpoint, store.vapid);
      const fetchFn = this.customFetch ?? fetch;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), PUSH_TIMEOUT_MS);
      timer.unref?.();

      try {
        const res = await fetchFn(sub.endpoint, {
          method: "POST",
          headers: {
            "Authorization": authHeader,
            "Content-Type": "application/octet-stream",
            "Content-Encoding": "aes128gcm",
            "Content-Length": String(body.byteLength),
            "TTL": "86400",
            "Urgency": "high",
          },
          body: new Uint8Array(body),
          redirect: "error",
          signal: controller.signal,
        });

        if (res.status >= 200 && res.status < 300) {
          return { ok: true, statusCode: res.status };
        }

        const respText = await res.text().catch(() => "");
        // 404 or 410 Gone means the user revoked permission or removed the Home Screen app
        if (res.status === 404 || res.status === 410) {
          mainLog.info(`${LOG_PREFIX} Subscription expired (${res.status}), pruning endpoint`);
          this.unsubscribe(sub.endpoint);
        } else {
          mainLog.warn(
            `${LOG_PREFIX} Push delivery failed: HTTP ${res.status} ${respText.slice(0, 160)}`,
          );
        }
        return {
          ok: false,
          statusCode: res.status,
          error: `HTTP ${res.status}${respText ? `: ${respText.slice(0, 120)}` : ""}`,
        };
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      mainLog.warn(`${LOG_PREFIX} Push delivery error:`, msg);
      return { ok: false, error: msg };
    }
  }
}

export const webPushService = new WebPushService();
