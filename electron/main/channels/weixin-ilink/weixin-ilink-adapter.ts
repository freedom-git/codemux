// ============================================================================
// WeChat iLink Channel Adapter
// Connects a WeChat personal-account bot (via iLink API) to CodeMux.
//
// Architecture:
//   - All chats are P2P (private). iLink does not expose group APIs.
//   - HTTP long-poll for inbound messages (35s server hold).
//   - HTTP POST for outbound messages, requires per-message context_token.
//   - No message edit / delete / rich content → batch streaming mode.
//   - No rate limiter (long-poll naturally throttles).
//   - QR auth flow happens out-of-band (see weixin-ilink-qr-flow.ts + IPC).
// ============================================================================

import {
  ChannelAdapter,
  type ChannelConfig,
  type ChannelInfo,
  type ChannelCapabilities,
  type ChannelStatus,
} from "../channel-adapter";
import { GatewayWsClient } from "../gateway-ws-client";
import { StreamingController } from "../streaming/streaming-controller";
import { BaseSessionMapper } from "../base-session-mapper";
import { createStreamingSession } from "../streaming/streaming-types";
import { WeixinIlinkTransport } from "./weixin-ilink-transport";
import { WeixinIlinkRenderer } from "./weixin-ilink-renderer";
import {
  WeixinSessionNotifier,
  type InteractiveNotificationPrompt,
} from "./weixin-ilink-notifier";
import { didConfigValuesChange, mergeDefinedConfig } from "../config-utils";
import { parseCommand } from "../shared/command-parser";
import { P2P_CAPABILITIES } from "../shared/command-types";
import { buildHelpText } from "../shared/help-text-builder";
import {
  buildProjectListText,
  buildSessionListText,
  buildQuestionText,
  buildSessionNotification,
  groupAndSortSessions,
} from "../shared/list-builders";
import { handleSessionOpsCommand, type SessionContext } from "../shared/session-commands";
import {
  DEFAULT_WEIXIN_ILINK_CONFIG,
  TEMP_SESSION_TTL_MS,
  type WeixinIlinkConfig,
  type WeixinIlinkTempSession,
  type WeixinIlinkPendingSelection,
  type WeixinMessage,
} from "./weixin-ilink-types";
import type {
  EngineType,
  UnifiedPart,
  UnifiedMessage,
  UnifiedPermission,
  UnifiedQuestion,
} from "../../../../src/types/unified";
import { channelLog } from "../../services/logger";

const LOG_PREFIX = "[WeixinIlink]";

// Long-poll reconnect tuning
const RECONNECT_BASE_DELAY_MS = 2_000;
const RECONNECT_MAX_DELAY_MS = 30_000;
const MAX_RECONNECT_ATTEMPTS = 100;

// ============================================================================
// Session Mapper — P2P only (no group bindings used).
// ============================================================================

class WeixinIlinkSessionMapper extends BaseSessionMapper {
  constructor() {
    super("weixin-ilink");
  }
}

// ============================================================================
// Adapter
// ============================================================================

export class WeixinIlinkAdapter extends ChannelAdapter {
  readonly channelType = "weixin-ilink";

  // --- State ---
  private status: ChannelStatus = "stopped";
  private error?: string;
  private config: WeixinIlinkConfig = { ...DEFAULT_WEIXIN_ILINK_CONFIG };

  // --- Internal ---
  private gatewayClient: GatewayWsClient | null = null;
  private sessionMapper = new WeixinIlinkSessionMapper();

  // --- Streaming ---
  private transport: WeixinIlinkTransport | null = null;
  private renderer = new WeixinIlinkRenderer();
  private streamingController: StreamingController | null = null;
  private notifier: WeixinSessionNotifier | null = null;
  private pendingPrompts = new Map<string, InteractiveNotificationPrompt>();

  // --- Long-poll loop ---
  private pollingActive = false;
  private pollingGeneration = 0;
  private pollAbortController: AbortController | null = null;
  private pollingLoopPromise: Promise<void> | null = null;
  private updatesBuf = "";
  private reconnectAttempts = 0;
  private connected = false;

  /**
   * iLink capabilities — no edit, no delete, no rich content.
   * → StreamingController operates in batch mode.
   */
  private static readonly CAPABILITIES: ChannelCapabilities = {
    supportsMessageUpdate: false,
    supportsMessageDelete: false,
    supportsRichContent: false,
    maxMessageBytes: 4096,
  };

  private isAbortError(error: unknown): boolean {
    if (typeof error !== "object" || error === null) return false;
    const name = (error as { name?: unknown }).name;
    const msg = (error as { message?: unknown }).message;
    return name === "AbortError" || msg === "Aborted";
  }

  // ============================================================================
  // Lifecycle
  // ============================================================================

  async start(config: ChannelConfig): Promise<void> {
    if (this.status === "running") {
      channelLog.warn(`${LOG_PREFIX} Adapter already running, stopping first`);
      await this.stop();
    }

    this.status = "starting";
    this.error = undefined;
    this.emit("status.changed", this.status);

    this.config = mergeDefinedConfig(
      DEFAULT_WEIXIN_ILINK_CONFIG,
      config.options as Partial<WeixinIlinkConfig> | undefined,
    );

    if (!this.config.botToken) {
      this.status = "error";
      this.error = "Missing botToken — please complete QR login first";
      this.emit("status.changed", this.status);
      throw new Error("WeChat iLink botToken is required (complete QR login)");
    }

    try {
      this.transport = new WeixinIlinkTransport(
        this.config.botToken,
        this.config.baseUrl,
        this.config.accountId,
      );
      if (this.config.notifyUserId && this.config.notifyContextToken) {
        this.transport.setContextToken(this.config.notifyUserId, this.config.notifyContextToken);
      }
      this.streamingController = new StreamingController(
        this.transport,
        this.renderer,
        { throttleMs: 1500 },
        WeixinIlinkAdapter.CAPABILITIES,
      );
      this.notifier = new WeixinSessionNotifier({
        isEnabled: () => this.config.sessionNotifications === true,
        isOwnedByWeixinChat: (sessionId) =>
          Boolean(this.sessionMapper.findP2PChatByTempConversation(sessionId)),
        sendNotification: (text) => this.sendProactiveNotification(text),
        fetchSession: (sessionId) =>
          this.gatewayClient ? this.gatewayClient.getSession(sessionId).catch(() => null) : Promise.resolve(null),
        fetchLatestAssistantMessage: async (sessionId) => {
          if (!this.gatewayClient) return null;
          const msgs = await this.gatewayClient.listMessages(sessionId).catch(() => []);
          for (let i = msgs.length - 1; i >= 0; i--) {
            if (msgs[i].role === "assistant") return msgs[i];
          }
          return null;
        },
        onInteractivePrompt: (prompt) => {
          const recipient = this.getNotificationRecipient();
          if (recipient) {
            this.pendingPrompts.set(recipient.userId, prompt);
          }
        },
        onInteractivePromptResolved: (kind, id) => {
          for (const [chatId, prompt] of this.pendingPrompts.entries()) {
            if (prompt.kind === kind && prompt.id === id) {
              this.pendingPrompts.delete(chatId);
            }
          }
        },
        onSessionPromptsCleared: (sessionId) => {
          for (const [chatId, prompt] of this.pendingPrompts.entries()) {
            if (prompt.sessionId === sessionId) {
              this.pendingPrompts.delete(chatId);
            }
          }
        },
      });

      this.gatewayClient = new GatewayWsClient(this.config.gatewayUrl);
      await this.gatewayClient.connect();
      channelLog.info(`${LOG_PREFIX} Gateway WS client connected`);

      this.subscribeGatewayEvents();
      void this.seedNotifierSessions();

      await this.startLongPolling();

      this.status = "running";
      this.emit("status.changed", this.status);
      this.emit("connected");
      channelLog.info(`${LOG_PREFIX} Adapter started successfully`);
    } catch (err) {
      this.status = "error";
      this.error = err instanceof Error ? err.message : String(err);
      this.emit("status.changed", this.status);
      channelLog.error(`${LOG_PREFIX} Failed to start adapter:`, err);
      const savedStatus = this.status;
      const savedError = this.error;
      await this.stop().catch(() => {});
      this.status = savedStatus;
      this.error = savedError;
      this.emit("status.changed", this.status);
      throw err;
    }
  }

  async stop(): Promise<void> {
    channelLog.info(`${LOG_PREFIX} Stopping adapter...`);

    await this.stopPolling();

    this.sessionMapper.cleanup();

    if (this.gatewayClient) {
      this.gatewayClient.disconnect();
      this.gatewayClient = null;
    }

    this.notifier?.dispose();
    this.notifier = null;
    this.pendingPrompts.clear();
    this.transport = null;
    this.streamingController = null;
    this.updatesBuf = "";
    this.reconnectAttempts = 0;
    this.connected = false;

    this.status = "stopped";
    this.error = undefined;
    this.emit("status.changed", this.status);
    this.emit("disconnected", "stopped");
    channelLog.info(`${LOG_PREFIX} Adapter stopped`);
  }

  /**
   * Forget the currently logged-in WeChat account: stop polling, drop all
   * persisted session bindings, and wipe in-memory credentials. The caller
   * (manager / IPC handler) is responsible for persisting the cleared
   * credentials to disk via channelManager.updateConfig.
   */
  async logout(): Promise<void> {
    channelLog.info(`${LOG_PREFIX} Logging out (clearing credentials + bindings)`);
    if (this.status === "running" || this.status === "starting") {
      await this.stop();
    }
    this.sessionMapper.clearAllBindings();
    this.config = {
      ...this.config,
      botToken: "",
      accountId: "",
      notifyUserId: "",
      notifyContextToken: "",
    };
  }

  /** Options patch the manager should persist after logout / auth-expired. */
  static readonly CLEARED_CREDENTIALS: Record<string, unknown> = {
    botToken: "",
    accountId: "",
    notifyUserId: "",
    notifyContextToken: "",
  };

  /**
   * Token was rejected by iLink (-14). Tear down everything, then notify the
   * manager to persist the wipe and disable the channel. The error string is
   * left visible on the channel card for the user.
   */
  private async handleSessionExpired(): Promise<void> {
    try {
      await this.logout();
    } catch (err) {
      channelLog.error(`${LOG_PREFIX} logout() during session expiry failed:`, err);
    }
    this.status = "error";
    this.error = "WeChat session expired — please scan the QR code again to re-login.";
    this.emit("status.changed", this.status);
    this.emit("auth.expired", {
      reason: this.error,
      clearOptions: WeixinIlinkAdapter.CLEARED_CREDENTIALS,
    });
  }

  getInfo(): ChannelInfo {
    const recipient = this.getNotificationRecipient();
    return {
      type: this.channelType,
      name: "WeChat iLink Bot",
      status: this.status,
      error: this.error,
      stats: {
        accountId: this.config.accountId,
        connected: this.connected,
        mode: "long-poll",
        sessionNotifications: this.config.sessionNotifications === true,
        notificationReady: Boolean(recipient),
      },
    };
  }

  private getNotificationRecipient(): { userId: string; contextToken: string } | null {
    const userId = this.config.notifyUserId?.trim();
    if (!userId) return null;
    const contextToken =
      this.transport?.getContextToken?.(userId) || this.config.notifyContextToken?.trim() || "";
    if (!contextToken) return null;
    return { userId, contextToken };
  }

  private async sendProactiveNotification(text: string): Promise<boolean> {
    if (!this.transport) return false;
    const recipient = this.getNotificationRecipient();
    if (!recipient) {
      channelLog.warn(
        `${LOG_PREFIX} Skipping session notification: no notifyUserId/context_token activated yet`,
      );
      return false;
    }
    if (!this.transport.getContextToken?.(recipient.userId)) {
      this.transport.setContextToken?.(recipient.userId, recipient.contextToken);
    }
    let msgId = await this.transport.sendMarkdown(recipient.userId, text);
    if (!msgId && this.status === "running") {
      await new Promise<void>((resolve) => setTimeout(resolve, 800));
      if (this.transport && this.status === "running") {
        msgId = await this.transport.sendMarkdown(recipient.userId, text);
      }
    }
    return Boolean(msgId);
  }

  private async seedNotifierSessions(): Promise<void> {
    if (!this.gatewayClient || !this.notifier) return;
    try {
      const sessions = await this.gatewayClient.listAllSessions();
      for (const session of sessions) {
        this.notifier.onSessionSnapshot(session);
      }
    } catch (err) {
      channelLog.debug(`${LOG_PREFIX} Initial notifier session seed skipped:`, err);
    }
  }

  async updateConfig(config: Partial<ChannelConfig>): Promise<void> {
    const wasRunning = this.status === "running";
    const newOptions = config.options as Partial<WeixinIlinkConfig> | undefined;
    const previousConfig = { ...this.config };

    if (newOptions) {
      this.config = mergeDefinedConfig(this.config, newOptions);
      if (this.transport && this.config.notifyUserId && this.config.notifyContextToken) {
        this.transport.setContextToken(this.config.notifyUserId, this.config.notifyContextToken);
      }
    }

    const shouldRestart = wasRunning && didConfigValuesChange(
      previousConfig,
      this.config,
      ["botToken", "baseUrl", "accountId"],
    );

    if (shouldRestart) {
      channelLog.info(`${LOG_PREFIX} Credentials changed, restarting adapter`);
      await this.stop();
      const fullConfig: ChannelConfig = {
        type: "weixin-ilink",
        name: "WeChat iLink Bot",
        enabled: true,
        options: this.config as unknown as Record<string, unknown>,
      };
      await this.start(fullConfig);
    }
  }

  // ============================================================================
  // Long-Poll Loop
  // ============================================================================

  private async startLongPolling(): Promise<void> {
    if (!this.transport) return;

    this.pollingActive = true;
    this.updatesBuf = "";
    this.reconnectAttempts = 0;
    const generation = ++this.pollingGeneration;
    const abortController = new AbortController();
    this.pollAbortController = abortController;

    channelLog.info(`${LOG_PREFIX} Starting long-poll loop...`);

    const loopPromise = this.pollingLoop(generation, abortController.signal);
    const tracked = loopPromise.finally(() => {
      if (this.pollingLoopPromise === tracked) this.pollingLoopPromise = null;
      if (this.pollAbortController === abortController) this.pollAbortController = null;
    });
    this.pollingLoopPromise = tracked;
  }

  private async stopPolling(): Promise<void> {
    this.pollingActive = false;
    this.pollingGeneration += 1;
    this.pollAbortController?.abort();
    this.pollAbortController = null;

    const loopPromise = this.pollingLoopPromise;
    this.pollingLoopPromise = null;

    if (!loopPromise) return;

    try {
      await loopPromise;
    } catch (error) {
      if (!this.isAbortError(error)) {
        channelLog.warn(`${LOG_PREFIX} Polling loop exited with unexpected error during shutdown:`, error);
      }
    }
  }

  private async pollingLoop(generation: number, signal: AbortSignal): Promise<void> {
    while (this.pollingActive && this.transport && generation === this.pollingGeneration) {
      try {
        const response = await this.transport.getUpdates(this.updatesBuf, signal);

        if (!this.pollingActive || generation !== this.pollingGeneration) break;

        const ret = response.ret ?? response.errcode ?? 0;
        if (WeixinIlinkTransport.isSessionExpired(ret, response.errcode)) {
          channelLog.error(`${LOG_PREFIX} Session expired (-14) — auto-clearing credentials`);
          this.pollingActive = false;
          // Run cleanup async — we're inside the loop so don't await; the
          // logout call will tear down polling/transport/gateway and wipe
          // the session mapper. Then signal the manager to persist the wipe.
          void this.handleSessionExpired();
          break;
        }

        if (ret !== 0) {
          channelLog.warn(`${LOG_PREFIX} getupdates error ret=${ret} errcode=${response.errcode ?? "n/a"}; will retry`);
          this.connected = false;
          if (!(await this.backoffDelay(generation))) break;
          continue;
        }

        if (!this.connected) {
          this.connected = true;
          this.reconnectAttempts = 0;
          channelLog.info(`${LOG_PREFIX} Long-poll connected`);
        }

        if (response.get_updates_buf) {
          this.updatesBuf = response.get_updates_buf;
        }

        if (response.msgs && response.msgs.length > 0) {
          for (const msg of response.msgs) {
            if (!this.pollingActive || generation !== this.pollingGeneration) break;
            if (msg.message_type === 1) {
              void this.handleInboundMessage(msg).catch((err) => {
                channelLog.error(`${LOG_PREFIX} Unhandled error in handleInboundMessage:`, err);
              });
            }
          }
        }
      } catch (err) {
        if (this.isAbortError(err) || !this.pollingActive || generation !== this.pollingGeneration) break;
        channelLog.error(`${LOG_PREFIX} Poll error:`, err);
        this.connected = false;
        if (!(await this.backoffDelay(generation))) break;
      }
    }
  }

  private async backoffDelay(generation: number): Promise<boolean> {
    if (this.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
      channelLog.error(`${LOG_PREFIX} Max reconnect attempts reached, stopping`);
      this.pollingActive = false;
      return false;
    }
    const delay = Math.min(
      RECONNECT_BASE_DELAY_MS * Math.pow(2, this.reconnectAttempts),
      RECONNECT_MAX_DELAY_MS,
    );
    this.reconnectAttempts++;
    channelLog.info(`${LOG_PREFIX} Backing off ${delay}ms (attempt ${this.reconnectAttempts})`);
    await new Promise<void>((resolve) => setTimeout(resolve, delay));
    return this.pollingActive && generation === this.pollingGeneration;
  }

  // ============================================================================
  // Inbound Message Handling
  // ============================================================================

  private async handleInboundMessage(msg: WeixinMessage): Promise<void> {
    const userId = msg.from_user_id;
    if (!userId) return;

    // Deduplicate: prefer numeric message_id, fall back to context composite
    const dedupKey = msg.message_id != null
      ? `wx:${msg.message_id}`
      : `wx:${userId}:${msg.context_token ?? Date.now()}`;
    if (this.sessionMapper.isDuplicate(dedupKey)) {
      channelLog.verbose(`${LOG_PREFIX} Duplicate message skipped: ${dedupKey}`);
      return;
    }

    // Cache & persist context_token (per-message, no expiry) so proactive
    // session notifications survive CodeMux restarts.
    const wasNotificationReady = Boolean(this.getNotificationRecipient());
    if (msg.context_token && this.transport) {
      this.transport.setContextToken(userId, msg.context_token);
      if (
        this.config.notifyUserId !== userId ||
        this.config.notifyContextToken !== msg.context_token
      ) {
        this.config = {
          ...this.config,
          notifyUserId: userId,
          notifyContextToken: msg.context_token,
        };
        this.emit("options.updated", {
          notifyUserId: userId,
          notifyContextToken: msg.context_token,
        });
      }
    }

    const text = this.extractText(msg);
    const hasImage = (msg.item_list ?? []).some((it) => it.type === 2);
    if (!text && !hasImage) {
      channelLog.verbose(`${LOG_PREFIX} Inbound msg from ${userId} had no text`);
      return;
    }

    // If sessionNotifications was already turned on in Settings and this is the
    // very first message activating context_token, confirm activation cleanly
    // when the user sends a short greeting/ping instead of spawning a surprise AI session.
    if (
      !wasNotificationReady &&
      Boolean(this.getNotificationRecipient()) &&
      this.config.sessionNotifications &&
      text &&
      !text.startsWith("/") &&
      !this.sessionMapper.getTempSession(userId) &&
      !this.pendingPrompts.has(userId) &&
      text.length <= 16
    ) {
      await this.transport?.sendMarkdown(
        userId,
        "🔔 微信会话通知已激活！当任意会话运行完成、出错或需要你确认问题时，都会在这里提醒你。（发送 `/help` 可查看对话命令）",
      );
      return;
    }

    if (hasImage) {
      // iLink is a private protocol — no public download API for inbound images.
      // Inform the sender so they switch to the WebUI for screenshots.
      if (this.transport) {
        await this.transport.sendText(
          userId,
          "⚠️ 微信渠道暂不支持图片转发，请在 WebUI 中上传图片",
        );
      }
      if (!text) return;
    }

    channelLog.info(`${LOG_PREFIX} Inbound from ${userId}: ${text.slice(0, 100)}`);

    // chatId == userId for iLink (P2P only)
    const chatId = userId;
    const p2p = this.sessionMapper.getOrCreateP2PChat(chatId, userId);
    p2p.userId = userId;
    this.sessionMapper.setUserIdMapping(userId, chatId);

    await this.handleP2PMessage(chatId, userId, text);
  }

  private extractText(msg: WeixinMessage): string {
    const items = msg.item_list ?? [];
    const parts: string[] = [];
    for (const item of items) {
      switch (item.type) {
        case 1:
          if (item.text_item?.text) parts.push(item.text_item.text);
          break;
        case 2:
          // Image — handled separately with an "unsupported" notice in the
          // inbound dispatcher; do not insert a placeholder here.
          break;
        case 3:
          if (item.voice_item?.text) parts.push(item.voice_item.text);
          else parts.push("[Voice]");
          break;
        case 4:
          parts.push(`[File: ${item.file_item?.filename ?? "unknown"}]`);
          break;
        case 5:
          parts.push("[Video]");
          break;
        default:
          parts.push(`[Unknown message type: ${item.type}]`);
      }
    }
    return parts.join("\n").trim();
  }

  // ============================================================================
  // P2P Message Routing
  // ============================================================================

  private async handleP2PMessage(chatId: string, _userId: string, text: string): Promise<void> {
    const command = parseCommand(text);
    if (command) {
      this.sessionMapper.clearPendingSelection(chatId);
      await this.handleP2PCommand(chatId, command);
      return;
    }

    const pendingPrompt = this.pendingPrompts.get(chatId);
    if (pendingPrompt && this.gatewayClient) {
      const trimmed = text.trim();
      if (pendingPrompt.kind === "permission") {
        const num = parseInt(trimmed, 10);
        if (!isNaN(num) && num >= 1 && num <= pendingPrompt.options.length) {
          const chosen = pendingPrompt.options[num - 1];
          this.pendingPrompts.delete(chatId);
          try {
            await this.gatewayClient.replyPermission({
              permissionId: pendingPrompt.id,
              optionId: chosen.id,
            });
            await this.transport?.sendMarkdown(chatId, `✅ 已确认权限：${chosen.label}`);
            channelLog.info(`${LOG_PREFIX} Replied to permission ${pendingPrompt.id} with ${chosen.id}`);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            channelLog.warn(`${LOG_PREFIX} Failed to reply to permission ${pendingPrompt.id}: ${msg}`);
            await this.transport?.sendMarkdown(
              chatId,
              /INTERACTION_ALREADY_RESOLVED|No engine binding/i.test(msg)
                ? "ℹ️ 该权限请求已在其他端处理完成。"
                : `⚠️ 权限回复失败：${msg}`,
            );
          }
          return;
        }
      } else if (pendingPrompt.kind === "question") {
        this.pendingPrompts.delete(chatId);
        const num = parseInt(trimmed, 10);
        const answer =
          !isNaN(num) && num >= 1 && num <= pendingPrompt.optionLabels.length
            ? pendingPrompt.optionLabels[num - 1]
            : trimmed;
        try {
          await this.gatewayClient.replyQuestion({
            questionId: pendingPrompt.id,
            answers: [[answer]],
          });
          await this.transport?.sendMarkdown(chatId, `✅ 已提交回复：${answer}`);
          channelLog.info(`${LOG_PREFIX} Replied to notification question ${pendingPrompt.id}`);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          channelLog.warn(`${LOG_PREFIX} Failed to reply to notification question ${pendingPrompt.id}: ${msg}`);
          await this.transport?.sendMarkdown(
            chatId,
            /INTERACTION_ALREADY_RESOLVED|No engine binding/i.test(msg)
              ? "ℹ️ 该问题已在其他端处理完成。"
              : `⚠️ 回复提交失败：${msg}`,
          );
        }
        return;
      }
    }

    const pendingQ = this.sessionMapper.getPendingQuestion(chatId);
    if (pendingQ && this.gatewayClient) {
      this.sessionMapper.clearPendingQuestion(chatId);
      try {
        await this.gatewayClient.replyQuestion({
          questionId: pendingQ.questionId,
          answers: [[text]],
        });
        channelLog.info(`${LOG_PREFIX} Replied to question ${pendingQ.questionId} with freeform answer`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        channelLog.warn(`${LOG_PREFIX} Failed to reply to P2P question ${pendingQ.questionId}: ${msg}`);
        await this.transport?.sendMarkdown(
          chatId,
          /INTERACTION_ALREADY_RESOLVED|No engine binding/i.test(msg)
            ? "ℹ️ 该问题已在其他端处理完成。"
            : `⚠️ 回复提交失败：${msg}`,
        );
      }
      return;
    }

    const pending = this.sessionMapper.getPendingSelection(chatId);
    if (pending) {
      const handled = await this.handlePendingSelection(chatId, text, pending as WeixinIlinkPendingSelection);
      if (handled) return;
    }

    const tempSession = this.sessionMapper.getTempSession(chatId) as WeixinIlinkTempSession | undefined;
    if (tempSession && !this.isTempSessionExpired(tempSession)) {
      await this.enqueueP2PMessage(chatId, text);
      return;
    }

    const p2pState = this.sessionMapper.getP2PChat(chatId);
    if (p2pState?.lastSelectedProject && this.gatewayClient) {
      if (tempSession) await this.cleanupExpiredTempSession(chatId);
      await this.createTempSessionAndSend(chatId, p2pState.lastSelectedProject, text);
      return;
    }

    // 6. No project → use default workspace as fallback
    if (this.gatewayClient) {
      const allProjects = await this.gatewayClient.listAllProjects();
      const defaultProject = allProjects.find(p => p.isDefault);
      if (defaultProject) {
        if (this.sessionMapper.getTempSession(chatId)) {
          await this.cleanupExpiredTempSession(chatId);
        }
        const defaultRef = {
          directory: defaultProject.directory,
          engineType: defaultProject.engineType,
          projectId: defaultProject.id,
        };
        await this.createTempSessionAndSend(chatId, defaultRef, text, "默认工作区");
        return;
      }
    }

    // 7. Fallback: show project list
    await this.showProjectList(chatId);
  }

  private async handleP2PCommand(
    chatId: string,
    command: ReturnType<typeof parseCommand>,
  ): Promise<void> {
    if (!command || !this.transport) return;

    // Try shared Class-B session-ops first (cancel/status/mode/model/effort/history)
    if (this.gatewayClient) {
      const handled = await handleSessionOpsCommand(command, {
        sendText: (text) => this.transport!.sendMarkdown(chatId, text),
        gatewayClient: this.gatewayClient,
        getContext: (): SessionContext | null => {
          const t = this.sessionMapper.getTempSession(chatId);
          if (!t) return null;
          return {
            conversationId: t.conversationId,
            engineType: t.engineType,
            directory: t.directory,
          };
        },
      });
      if (handled) return;
    }

    switch (command.command) {
      case "help":
      case "start":
        await this.transport.sendMarkdown(chatId, buildHelpText(P2P_CAPABILITIES));
        break;

      case "project":
        await this.showProjectList(chatId);
        break;

      case "new":
        await this.handleNewCommand(chatId);
        break;

      case "switch":
        await this.handleSwitchCommand(chatId);
        break;

      case "notify":
        await this.handleNotifyCommand(chatId, command.args);
        break;

      default:
        await this.transport.sendMarkdown(
          chatId,
          `📋 未知命令：\`/${command.command}\`。使用 \`/help\` 查看可用命令。`,
        );
    }
  }

  /** /notify [on|off] — inspect or toggle proactive session notifications from WeChat. */
  private async handleNotifyCommand(chatId: string, args: string[]): Promise<void> {
    if (!this.transport) return;
    const sub = args[0]?.toLowerCase();
    if (sub === "on" || sub === "enable" || sub === "1") {
      this.config = { ...this.config, sessionNotifications: true };
      this.emit("options.updated", { sessionNotifications: true });
      await this.transport.sendMarkdown(
        chatId,
        "🔔 已开启微信会话通知！当任意会话完成、报错或需要你回答问题时将在此提醒。",
      );
      return;
    }
    if (sub === "off" || sub === "disable" || sub === "0") {
      this.config = { ...this.config, sessionNotifications: false };
      this.emit("options.updated", { sessionNotifications: false });
      await this.transport.sendMarkdown(chatId, "🔕 已关闭微信会话通知。");
      return;
    }
    const statusLabel = this.config.sessionNotifications ? "已开启 🔔" : "已关闭 🔕";
    await this.transport.sendMarkdown(
      chatId,
      `📋 微信会话通知当前状态：**${statusLabel}**\n\n可用命令：\n- \`/notify on\` 开启通知\n- \`/notify off\` 关闭通知`,
    );
  }

  /** /new — create a new session under the last selected project. */
  private async handleNewCommand(chatId: string): Promise<void> {
    if (!this.transport) return;
    const p2pState = this.sessionMapper.getP2PChat(chatId);
    if (!p2pState?.lastSelectedProject) {
      await this.transport.sendMarkdown(
        chatId,
        "📋 当前未选择项目。请先使用 `/project` 选择项目。",
      );
      return;
    }
    const project = p2pState.lastSelectedProject;
    const projectName = project.directory.split(/[\\/]/).pop() || project.directory;
    // Cleanup any prior temp session
    if (this.sessionMapper.getTempSession(chatId)) {
      await this.cleanupExpiredTempSession(chatId);
    }
    await this.createNewSessionForProject(chatId, project, projectName);
  }

  /** /switch — list existing sessions in the last selected project. */
  private async handleSwitchCommand(chatId: string): Promise<void> {
    if (!this.transport) return;
    const p2pState = this.sessionMapper.getP2PChat(chatId);
    if (!p2pState?.lastSelectedProject) {
      await this.transport.sendMarkdown(
        chatId,
        "📋 当前未选择项目。请先使用 `/project` 选择项目。",
      );
      return;
    }
    const project = p2pState.lastSelectedProject;
    const projectName = project.directory.split(/[\\/]/).pop() || project.directory;
    await this.showSessionListForProject(chatId, project, projectName);
  }

  // ============================================================================
  // Selection State Machine
  // ============================================================================

  private async showProjectList(chatId: string): Promise<void> {
    if (!this.gatewayClient || !this.transport) return;

    const allProjects = await this.gatewayClient.listAllProjects();
    const projects = allProjects.filter(p => !p.isDefault);

    if (projects.length > 0) {
      await this.transport.sendMarkdown(chatId, buildProjectListText(projects));
      this.sessionMapper.setPendingSelection(chatId, {
        type: "project",
        projects,
      });
    } else {
      const defaultProject = allProjects.find(p => p.isDefault);
      if (defaultProject) {
        await this.transport.sendMarkdown(chatId, buildProjectListText([]));
      } else {
        await this.transport.sendMarkdown(chatId, buildProjectListText([]));
        this.sessionMapper.setPendingSelection(chatId, {
          type: "project",
          projects: [],
        });
      }
    }
  }

  private async showSessionListForProject(
    chatId: string,
    project: { directory: string; engineType?: EngineType; projectId: string },
    projectName: string,
  ): Promise<void> {
    if (!this.gatewayClient || !this.transport) return;
    const sessions = await this.gatewayClient.listAllSessions();
    const filtered = sessions.filter((s) => s.projectId === project.projectId);
    const sorted = groupAndSortSessions(filtered);
    await this.transport.sendMarkdown(chatId, buildSessionListText(sorted, projectName));
    this.sessionMapper.setPendingSelection(chatId, {
      type: "session",
      sessions: sorted,
      engineType: project.engineType,
      directory: project.directory,
      projectId: project.projectId,
      projectName,
    });
  }

  private async createNewSessionForProject(
    chatId: string,
    project: { directory: string; engineType?: EngineType; projectId: string },
    projectName: string,
  ): Promise<void> {
    if (!this.gatewayClient || !this.transport) return;
    try {
      const session = await this.gatewayClient.createSession({
        engineType: project.engineType,
        directory: project.directory,
      });

      const tempSession: WeixinIlinkTempSession = {
        conversationId: session.id,
        engineType: session.engineType,
        directory: project.directory,
        projectId: project.projectId,
        lastActiveAt: Date.now(),
        messageQueue: [],
        processing: false,
      };

      this.sessionMapper.setTempSession(chatId, tempSession);
      await this.transport.sendMarkdown(
        chatId,
        buildSessionNotification(projectName, session.engineType, session.id),
      );
    } catch (err) {
      await this.transport.sendMarkdown(
        chatId,
        `📋 创建会话失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async handlePendingSelection(
    chatId: string,
    text: string,
    pending: WeixinIlinkPendingSelection,
  ): Promise<boolean> {
    if (pending.type === "project") return this.handleProjectSelection(chatId, text, pending);
    if (pending.type === "session") return this.handleSessionSelection(chatId, text, pending);
    return false;
  }

  private async handleProjectSelection(
    chatId: string,
    text: string,
    pending: WeixinIlinkPendingSelection,
  ): Promise<boolean> {
    // Empty project list — clear stale pending state before re-fetching
    if (!pending.projects || pending.projects.length === 0) {
      this.sessionMapper.clearPendingSelection(chatId);
      await this.showProjectList(chatId);
      return true;
    }

    const num = parseInt(text.trim(), 10);
    if (isNaN(num) || num < 1 || num > pending.projects.length) {
      return false;
    }
    const project = pending.projects[num - 1];
    const projectName = project.name || project.directory.split(/[\\/]/).pop() || project.directory;
    const projectRef = {
      directory: project.directory,
      engineType: project.engineType,
      projectId: project.id,
    };
    this.sessionMapper.setP2PLastProject(chatId, projectRef);
    await this.showSessionListForProject(chatId, projectRef, projectName);
    return true;
  }

  private async handleSessionSelection(
    chatId: string,
    text: string,
    pending: WeixinIlinkPendingSelection,
  ): Promise<boolean> {
    if (!this.transport) return false;
    const trimmed = text.trim().toLowerCase();
    if (!pending.directory || !pending.projectId) return false;

    // To create a new session, use /new — keyword "new" is no longer accepted here
    const num = parseInt(trimmed, 10);
    if (isNaN(num) || num < 1 || !pending.sessions || num > pending.sessions.length) {
      return false;
    }

    const session = pending.sessions[num - 1];
    this.sessionMapper.clearPendingSelection(chatId);

    const tempSession: WeixinIlinkTempSession = {
      conversationId: session.id,
      engineType: session.engineType,
      directory: pending.directory,
      projectId: pending.projectId,
      lastActiveAt: Date.now(),
      messageQueue: [],
      processing: false,
    };
    this.sessionMapper.setTempSession(chatId, tempSession);
    await this.transport.sendMarkdown(
      chatId,
      buildSessionNotification(pending.projectName || pending.directory || "unknown", session.engineType, session.id),
    );
    return true;
  }

  // ============================================================================
  // Temp Session Methods
  // ============================================================================

  private isTempSessionExpired(temp: WeixinIlinkTempSession): boolean {
    return Date.now() - temp.lastActiveAt > TEMP_SESSION_TTL_MS;
  }

  private async createTempSessionAndSend(
    chatId: string,
    project: { directory: string; engineType?: EngineType; projectId: string },
    text: string,
    projectName?: string,
  ): Promise<void> {
    if (!this.gatewayClient || !this.transport) return;

    try {
      const session = await this.gatewayClient.createSession({
        engineType: project.engineType,
        directory: project.directory,
      });
      const tempSession: WeixinIlinkTempSession = {
        conversationId: session.id,
        engineType: session.engineType,
        directory: project.directory,
        projectId: project.projectId,
        lastActiveAt: Date.now(),
        messageQueue: [],
        processing: false,
      };
      this.sessionMapper.setTempSession(chatId, tempSession);
      const name = projectName || project.directory.split(/[\\/]/).pop() || project.directory;
      await this.transport.sendMarkdown(chatId, buildSessionNotification(name, session.engineType, session.id));
      await this.enqueueP2PMessage(chatId, text);
    } catch (err) {
      await this.transport.sendMarkdown(
        chatId,
        `📋 创建临时会话失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async enqueueP2PMessage(chatId: string, text: string): Promise<void> {
    const temp = this.sessionMapper.getTempSession(chatId) as WeixinIlinkTempSession | undefined;
    if (!temp) return;
    temp.messageQueue.push(text);
    if (!temp.processing) await this.processP2PQueue(chatId);
  }

  private async processP2PQueue(chatId: string): Promise<void> {
    const temp = this.sessionMapper.getTempSession(chatId) as WeixinIlinkTempSession | undefined;
    if (!temp || temp.messageQueue.length === 0) {
      if (temp) temp.processing = false;
      return;
    }
    temp.processing = true;
    const text = temp.messageQueue.shift()!;
    await this.sendToEngineP2P(chatId, temp, text);
  }

  private async sendToEngineP2P(
    chatId: string,
    tempSession: WeixinIlinkTempSession,
    text: string,
  ): Promise<void> {
    if (!this.gatewayClient || !this.transport || !this.streamingController) {
      tempSession.processing = false;
      channelLog.error(`${LOG_PREFIX} Gateway client not connected, cannot send P2P message`);
      return;
    }

    tempSession.lastActiveAt = Date.now();

    // Batch mode: do NOT send a placeholder. StreamingController will sendText
    // when finalize() is called.
    const streaming = createStreamingSession(chatId, tempSession.conversationId, "");
    tempSession.streamingSession = streaming;

    const sendPromise = this.gatewayClient.sendMessage({
      sessionId: tempSession.conversationId,
      content: [{ type: "text", text }],
    });

    sendPromise
      .then((msg) => {
        streaming.messageId = msg.id;
      })
      .catch(async (err) => {
        channelLog.error(`${LOG_PREFIX} P2P sendMessage failed:`, err);
        tempSession.streamingSession = undefined;
        await this.transport!.sendText(
          chatId,
          `⚠️ 错误：${err instanceof Error ? err.message : String(err)}`,
        );
        const p2pState = this.sessionMapper.getP2PChat(chatId);
        if (p2pState?.lastSelectedProject) {
          await this.cleanupExpiredTempSession(chatId);
        }
        await this.processP2PQueue(chatId);
      });
  }

  private async cleanupExpiredTempSession(chatId: string): Promise<void> {
    const temp = this.sessionMapper.getTempSession(chatId);
    if (!temp) return;
    if (temp.streamingSession?.patchTimer) {
      clearTimeout(temp.streamingSession.patchTimer);
    }
    try {
      await this.gatewayClient?.deleteSession(temp.conversationId);
      channelLog.info(`${LOG_PREFIX} Deleted expired temp session: ${temp.conversationId}`);
    } catch {
      // Ignore deletion failures for temp sessions
    }
    this.sessionMapper.clearTempSession(chatId);
  }

  // ============================================================================
  // Gateway Event Subscriptions
  // ============================================================================

  private subscribeGatewayEvents(): void {
    if (!this.gatewayClient) return;

    this.gatewayClient.on("message.part.updated", (data) => {
      channelLog.verbose(`${LOG_PREFIX} <gw> message.part.updated session=${data.sessionId} part.type=${data.part.type}`);
      this.handlePartUpdated(data.sessionId, data.part);
      this.notifier?.onPartUpdated(data.sessionId, data.part);
    });
    this.gatewayClient.on("message.updated", (data) => {
      channelLog.verbose(`${LOG_PREFIX} <gw> message.updated session=${data.sessionId} role=${data.message.role} completed=${data.message.time?.completed ?? "n/a"} hasError=${!!data.message.error}`);
      this.handleMessageCompleted(data.sessionId, data.message);
      this.notifier?.onMessageUpdated(data.sessionId, data.message);
    });
    this.gatewayClient.on("session.created", (data) => {
      this.notifier?.onSessionSnapshot(data.session);
    });
    this.gatewayClient.on("session.updated", (data) => {
      this.notifier?.onSessionSnapshot(data.session);
    });
    this.gatewayClient.on("catalog.updated", (snapshot) => {
      this.notifier?.onCatalogUpdated(snapshot);
    });
    this.gatewayClient.on("permission.asked", (data) => {
      this.handlePermissionAsked(data.permission);
      this.notifier?.onPermissionAsked(data.permission);
    });
    this.gatewayClient.on("permission.replied", (data) => {
      this.notifier?.onPermissionReplied(data.permissionId);
    });
    this.gatewayClient.on("question.asked", (data) => {
      this.handleQuestionAsked(data.question);
      this.notifier?.onQuestionAsked(data.question);
    });
    this.gatewayClient.on("question.replied", (data) => {
      this.notifier?.onQuestionReplied(data.questionId);
    });
  }

  private handleMessageCompleted(conversationId: string, message: UnifiedMessage): void {
    if (message.role !== "assistant" || !message.time?.completed) {
      channelLog.verbose(`${LOG_PREFIX} handleMessageCompleted skipped: role=${message.role} completed=${message.time?.completed ?? "n/a"}`);
      return;
    }
    const p2pChatId = this.sessionMapper.findP2PChatByTempConversation(conversationId);
    if (!p2pChatId) {
      channelLog.verbose(`${LOG_PREFIX} handleMessageCompleted: no P2P chat mapped for conversation=${conversationId}`);
      return;
    }
    channelLog.verbose(`${LOG_PREFIX} handleMessageCompleted: routing to P2P chat=${p2pChatId}`);
    void this.finalizeP2PStreaming(p2pChatId, message);
  }

  private async finalizeP2PStreaming(chatId: string, message: UnifiedMessage): Promise<void> {
    const tempSession = this.sessionMapper.getTempSession(chatId) as WeixinIlinkTempSession | undefined;
    if (!tempSession?.streamingSession || !this.streamingController) {
      channelLog.warn(`${LOG_PREFIX} finalizeP2PStreaming aborted: hasTemp=${!!tempSession} hasStream=${!!tempSession?.streamingSession} hasController=${!!this.streamingController}`);
      return;
    }

    const streaming = tempSession.streamingSession;
    channelLog.verbose(`${LOG_PREFIX} finalize chat=${chatId} bufLen=${streaming.textBuffer?.length ?? 0} hasError=${!!message.error}`);
    this.streamingController.finalize(streaming, message);

    tempSession.lastActiveAt = Date.now();
    tempSession.streamingSession = undefined;

    await this.processP2PQueue(chatId);
  }

  private handlePartUpdated(conversationId: string, part: UnifiedPart): void {
    if (!this.streamingController) return;
    const p2pChatId = this.sessionMapper.findP2PChatByTempConversation(conversationId);
    if (!p2pChatId) return;
    const tempSession = this.sessionMapper.getTempSession(p2pChatId) as WeixinIlinkTempSession | undefined;
    if (tempSession?.streamingSession && !tempSession.streamingSession.completed) {
      this.streamingController.applyPart(tempSession.streamingSession, part);
    }
  }

  private handlePermissionAsked(permission: UnifiedPermission): void {
    const targetChatId = this.sessionMapper.findP2PChatByTempConversation(permission.sessionId);
    if (!targetChatId || !this.transport) return;

    if (this.config.autoApprovePermissions && this.gatewayClient) {
      const acceptOption = permission.options?.find(
        (o: any) =>
          o.type?.includes("accept") ||
          o.type?.includes("allow") ||
          o.label?.toLowerCase().includes("allow"),
      );
      if (acceptOption) {
        channelLog.info(`${LOG_PREFIX} Auto-approving permission: ${permission.id}`);
        this.gatewayClient.replyPermission({
          permissionId: permission.id,
          optionId: acceptOption.id,
        });
        return;
      }
    }

    if (!permission.options || permission.options.length === 0) return;
    const lines: string[] = ["🔐 权限请求", permission.title || permission.id, ""];
    for (let i = 0; i < permission.options.length; i++) {
      lines.push(`  ${i + 1}. ${permission.options[i].label || permission.options[i].id}`);
    }
    lines.push("");
    lines.push("回复对应数字以选择。");
    void this.transport.sendMarkdown(targetChatId, lines.join("\n"));
  }

  private handleQuestionAsked(question: UnifiedQuestion): void {
    const targetChatId = this.sessionMapper.findP2PChatByTempConversation(question.sessionId);
    if (!targetChatId || !this.transport) return;

    if (question.questions && question.questions.length > 0) {
      const q = question.questions[0];
      const options = q.options.map((o, i) => ({ id: String(i), label: o.label || o.description }));
      const questionText = buildQuestionText(q.question || "Agent 有一个问题：", options);
      void this.transport.sendMarkdown(targetChatId, questionText);
      this.sessionMapper.setPendingQuestion(targetChatId, {
        questionId: question.id,
        sessionId: question.sessionId,
      });
    } else {
      void this.transport.sendMarkdown(targetChatId, "📋 Agent 提问（无选项）");
    }
  }
}
