// ============================================================================
// WeChat Session Notifier
// Observes global Gateway session/message/question/permission events and sends
// concise WeChat notifications when non-WeChat sessions complete, fail, or
// pause waiting for human input.
// ============================================================================

import type {
  EngineCatalogSnapshot,
  TextPart,
  UnifiedMessage,
  UnifiedPart,
  UnifiedPermission,
  UnifiedQuestion,
  UnifiedSession,
} from "../../../../src/types/unified";

const MAX_SNIPPET_CHARS = 180;
const MAX_DEDUP_IDS = 500;
const FALLBACK_IDLE_DELAY_MS = 450;

export type InteractiveNotificationPrompt =
  | {
      kind: "question";
      id: string;
      sessionId: string;
      optionLabels: string[];
    }
  | {
      kind: "permission";
      id: string;
      sessionId: string;
      options: Array<{ id: string; label: string }>;
    };

export interface SessionMetaSummary {
  title: string;
  projectName?: string;
  engineType?: string;
}

export interface StructuredSessionNotification {
  kind: "completed" | "error" | "question" | "permission";
  sessionId: string;
  title: string;
  body: string;
  tag: string;
}

export interface WeixinSessionNotifierDeps {
  isEnabled: () => boolean;
  isOwnedByWeixinChat: (sessionId: string) => boolean;
  sendNotification?: (text: string) => Promise<boolean>;
  sendStructuredNotification?: (notification: StructuredSessionNotification) => Promise<boolean>;
  fetchSession?: (sessionId: string) => Promise<UnifiedSession | null>;
  fetchLatestAssistantMessage?: (sessionId: string) => Promise<UnifiedMessage | null>;
  onInteractivePrompt?: (prompt: InteractiveNotificationPrompt) => void;
  onInteractivePromptResolved?: (kind: "question" | "permission", id: string) => void;
  onSessionPromptsCleared?: (sessionId: string) => void;
  idleFallbackDelayMs?: number;
}

interface ActiveRunState {
  startedAt: number;
  latestMessageId?: string;
  textBuffer: string;
  completionTimer?: ReturnType<typeof setTimeout>;
}

function addBounded(set: Set<string>, id: string): boolean {
  if (set.has(id)) return false;
  set.add(id);
  if (set.size > MAX_DEDUP_IDS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  return true;
}

export function formatDurationCompact(ms: number): string {
  if (!Number.isFinite(ms) || ms < 2_000) return "";
  const totalSec = Math.round(ms / 1_000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return secs > 0 ? `${mins}m${secs}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h${remMins}m` : `${hours}h`;
}

function summarizeText(raw: string, maxChars = MAX_SNIPPET_CHARS): string {
  const normalized = raw
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!normalized) return "";
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars).trimEnd()}…`;
}

function extractMessageText(message: UnifiedMessage): string {
  const texts: string[] = [];
  for (const part of message.parts ?? []) {
    if (part.type === "text" && (part as TextPart).text?.trim()) {
      texts.push((part as TextPart).text.trim());
    }
  }
  return texts.join("\n\n");
}

function isUserCancellationError(error?: string): boolean {
  if (!error) return false;
  return /^(cancel+ed|aborted|request aborted|user aborted|operation cancel+ed)$/i.test(error.trim());
}

function deriveProjectName(directory?: string): string | undefined {
  if (!directory) return undefined;
  const trimmed = directory.replace(/[\\/]+$/, "");
  if (!trimmed || trimmed === "." || /[\\/]\.copilot[\\/]chats[\\/]/i.test(trimmed)) {
    return undefined;
  }
  const leaf = trimmed.split(/[\\/]/).pop();
  return leaf || undefined;
}

export class WeixinSessionNotifier {
  private readonly sessions = new Map<string, UnifiedSession>();
  private readonly activeRuns = new Map<string, ActiveRunState>();
  private readonly notifiedMessageIds = new Set<string>();
  private readonly notifiedQuestionIds = new Set<string>();
  private readonly notifiedPermissionIds = new Set<string>();

  constructor(private readonly deps: WeixinSessionNotifierDeps) {}

  dispose(): void {
    for (const run of this.activeRuns.values()) {
      if (run.completionTimer) clearTimeout(run.completionTimer);
    }
    this.activeRuns.clear();
    this.sessions.clear();
    this.notifiedMessageIds.clear();
    this.notifiedQuestionIds.clear();
    this.notifiedPermissionIds.clear();
  }

  onCatalogUpdated(snapshot: EngineCatalogSnapshot): void {
    for (const session of snapshot.sessions ?? []) {
      this.onSessionSnapshot(session);
    }
  }

  onSessionSnapshot(session: UnifiedSession): void {
    if (!session?.id) return;
    this.sessions.set(session.id, session);

    if (this.deps.isOwnedByWeixinChat(session.id)) {
      this.cancelActiveRun(session.id);
      return;
    }

    const status = session.activityStatus;
    if (status === "running") {
      const run = this.ensureActiveRun(session.id);
      if (run.completionTimer) {
        clearTimeout(run.completionTimer);
        run.completionTimer = undefined;
      }
      return;
    }

    if (status === "waiting") {
      // Paused waiting for question/permission — keep run tracked, don't fire completion.
      const existing = this.activeRuns.get(session.id);
      if (existing?.completionTimer) {
        clearTimeout(existing.completionTimer);
        existing.completionTimer = undefined;
      }
      return;
    }

    if (status === "idle" || status === "error") {
      this.deps.onSessionPromptsCleared?.(session.id);
      const run = this.activeRuns.get(session.id);
      if (!run || run.completionTimer) return;
      const delay = this.deps.idleFallbackDelayMs ?? FALLBACK_IDLE_DELAY_MS;
      run.completionTimer = setTimeout(() => {
        void this.handleFallbackRunSettled(session.id, status === "error");
      }, delay);
      run.completionTimer.unref?.();
    }
  }

  onPartUpdated(sessionId: string, part: UnifiedPart): void {
    if (!sessionId || this.deps.isOwnedByWeixinChat(sessionId)) return;
    const run = this.ensureActiveRun(sessionId);
    if (run.completionTimer) {
      clearTimeout(run.completionTimer);
      run.completionTimer = undefined;
    }
    if (part.messageId) run.latestMessageId = part.messageId;
    if (part.type === "text" && part.text) {
      run.textBuffer = part.text;
    }
  }

  onMessageUpdated(sessionId: string, message: UnifiedMessage): void {
    if (!sessionId || !message || message.role !== "assistant") return;
    if (this.deps.isOwnedByWeixinChat(sessionId)) {
      this.cancelActiveRun(sessionId);
      return;
    }

    if (!message.time?.completed) {
      const run = this.ensureActiveRun(sessionId, message.time?.created);
      if (run.completionTimer) {
        clearTimeout(run.completionTimer);
        run.completionTimer = undefined;
      }
      run.latestMessageId = message.id;
      const partial = extractMessageText(message);
      if (partial) run.textBuffer = partial;
      return;
    }

    // Completed assistant message: only notify if we observed this session actively running
    // (prevents spamming notifications when historical sessions are loaded/attached).
    this.deps.onSessionPromptsCleared?.(sessionId);
    const run = this.activeRuns.get(sessionId);
    if (!run) return;
    if (!addBounded(this.notifiedMessageIds, message.id)) {
      this.cancelActiveRun(sessionId);
      return;
    }

    const startedAt = message.time.created || run.startedAt;
    const completedAt = message.time.completed || Date.now();
    this.cancelActiveRun(sessionId);

    if (isUserCancellationError(message.error)) return;
    if (!this.deps.isEnabled()) return;

    void this.notifyTurnCompleted(sessionId, {
      durationMs: completedAt - startedAt,
      error: message.error,
    });
  }

  onQuestionAsked(question: UnifiedQuestion): void {
    if (!question?.id || !question.sessionId) return;
    if (this.deps.isOwnedByWeixinChat(question.sessionId)) return;

    const existingRun = this.activeRuns.get(question.sessionId);
    if (existingRun?.completionTimer) {
      clearTimeout(existingRun.completionTimer);
      existingRun.completionTimer = undefined;
    }

    if (!addBounded(this.notifiedQuestionIds, question.id)) return;
    if (!this.deps.isEnabled()) return;

    void this.notifyQuestion(question);
  }

  onQuestionReplied(questionId: string): void {
    this.deps.onInteractivePromptResolved?.("question", questionId);
  }

  onPermissionAsked(permission: UnifiedPermission): void {
    if (!permission?.id || !permission.sessionId) return;
    if (this.deps.isOwnedByWeixinChat(permission.sessionId)) return;

    const existingRun = this.activeRuns.get(permission.sessionId);
    if (existingRun?.completionTimer) {
      clearTimeout(existingRun.completionTimer);
      existingRun.completionTimer = undefined;
    }

    if (!addBounded(this.notifiedPermissionIds, permission.id)) return;
    if (!this.deps.isEnabled()) return;

    void this.notifyPermission(permission);
  }

  onPermissionReplied(permissionId: string): void {
    this.deps.onInteractivePromptResolved?.("permission", permissionId);
  }

  // --- Internal helpers ---

  private ensureActiveRun(sessionId: string, createdAt?: number): ActiveRunState {
    let run = this.activeRuns.get(sessionId);
    if (!run) {
      run = {
        startedAt: createdAt && Number.isFinite(createdAt) ? createdAt : Date.now(),
        textBuffer: "",
      };
      this.activeRuns.set(sessionId, run);
    }
    return run;
  }

  private cancelActiveRun(sessionId: string): void {
    const run = this.activeRuns.get(sessionId);
    if (run?.completionTimer) {
      clearTimeout(run.completionTimer);
    }
    this.activeRuns.delete(sessionId);
  }

  private async handleFallbackRunSettled(sessionId: string, isError: boolean): Promise<void> {
    const run = this.activeRuns.get(sessionId);
    if (!run) return;
    const durationMs = Date.now() - run.startedAt;
    this.cancelActiveRun(sessionId);

    if (!this.deps.isEnabled()) return;

    let errorText: string | undefined;
    if (this.deps.fetchLatestAssistantMessage) {
      const latest = await this.deps.fetchLatestAssistantMessage(sessionId).catch(() => null);
      if (latest) {
        if (latest.id && !addBounded(this.notifiedMessageIds, latest.id)) return;
        if (isUserCancellationError(latest.error)) return;
        errorText = latest.error;
      }
    }

    await this.notifyTurnCompleted(sessionId, {
      durationMs,
      error: errorText ?? (isError ? "会话异常中断，请打开 CodeMux 查看详情。" : undefined),
    });
  }

  private async resolveMeta(sessionId: string): Promise<SessionMetaSummary> {
    let cached = this.sessions.get(sessionId);
    if ((!cached || !cached.title) && this.deps.fetchSession) {
      const fetched = await this.deps.fetchSession(sessionId).catch(() => null);
      if (fetched) {
        this.sessions.set(sessionId, fetched);
        cached = fetched;
      }
    }
    const title = cached?.title?.trim() || `Session ${sessionId.slice(0, 8)}`;
    const projectName = deriveProjectName(cached?.directory);
    return { title, projectName, engineType: cached?.engineType };
  }

  private formatHeaderLine(meta: SessionMetaSummary): string {
    const suffix = meta.projectName ? `（${meta.projectName}）` : "";
    return `📌 ${meta.title}${suffix}`;
  }

  private async notifyTurnCompleted(
    sessionId: string,
    info: { durationMs: number; error?: string },
  ): Promise<void> {
    const meta = await this.resolveMeta(sessionId);
    const projectSuffix = meta.projectName ? ` · ${meta.projectName}` : "";
    const lines: string[] = [];
    if (info.error) {
      const errSummary = summarizeText(info.error, 200);
      lines.push("❌ 会话执行出错");
      lines.push(this.formatHeaderLine(meta));
      lines.push("");
      lines.push(`⚠️ ${errSummary}`);
      if (this.deps.sendStructuredNotification) {
        await this.deps.sendStructuredNotification({
          kind: "error",
          sessionId,
          title: `❌ ${meta.title}`,
          body: `会话执行出错${projectSuffix}\n${errSummary}`,
          tag: `codemux-session-${sessionId}`,
        });
      }
    } else {
      const dur = formatDurationCompact(info.durationMs);
      lines.push(dur ? `✅ 会话已完成（耗时 ${dur}）` : "✅ 会话已完成");
      lines.push(this.formatHeaderLine(meta));
      if (this.deps.sendStructuredNotification) {
        await this.deps.sendStructuredNotification({
          kind: "completed",
          sessionId,
          title: `✅ ${meta.title}`,
          body: `${dur ? `会话已完成（耗时 ${dur}）` : "会话已完成"}${projectSuffix}`,
          tag: `codemux-session-${sessionId}`,
        });
      }
    }
    if (this.deps.sendNotification) {
      await this.deps.sendNotification(lines.join("\n"));
    }
  }

  private async notifyQuestion(question: UnifiedQuestion): Promise<void> {
    const meta = await this.resolveMeta(question.sessionId);
    const projectSuffix = meta.projectName ? ` · ${meta.projectName}` : "";
    const lines: string[] = ["❓ 会话需要你回答问题", this.formatHeaderLine(meta), ""];

    const firstQuestion = question.questions?.[0];
    const optionLabels: string[] = [];
    if (firstQuestion) {
      lines.push(firstQuestion.question || "请确认以下问题：");
      const opts = firstQuestion.options ?? [];
      if (opts.length > 0) {
        lines.push("");
        for (let i = 0; i < opts.length; i++) {
          const label = opts[i].label || opts[i].description || `选项 ${i + 1}`;
          optionLabels.push(label);
          const desc = opts[i].description && opts[i].label && opts[i].description !== opts[i].label
            ? ` — ${opts[i].description}`
            : "";
          lines.push(`${i + 1}. ${label}${desc}`);
        }
      }
      if ((question.questions?.length ?? 0) > 1) {
        lines.push("");
        lines.push(`（共 ${question.questions.length} 个问题，多题表单请前往 CodeMux 查看）`);
      } else {
        lines.push("");
        lines.push(
          optionLabels.length > 0
            ? "💡 可直接在此回复对应数字或文字作答。"
            : "💡 可直接在此回复文字作答。",
        );
      }
    } else {
      lines.push("请前往 CodeMux 查看并回复该问题。");
    }

    if (this.deps.sendStructuredNotification) {
      const promptSnippet = summarizeText(firstQuestion?.question || question.message || "点击打开会话并确认", 140);
      await this.deps.sendStructuredNotification({
        kind: "question",
        sessionId: question.sessionId,
        title: `❓ ${meta.title}`,
        body: `等待你回答问题${projectSuffix}\n${promptSnippet}`,
        tag: `codemux-question-${question.id}`,
      });
    }

    const sent = this.deps.sendNotification
      ? await this.deps.sendNotification(lines.join("\n"))
      : false;
    if (sent && firstQuestion && (question.questions?.length ?? 0) <= 1) {
      this.deps.onInteractivePrompt?.({
        kind: "question",
        id: question.id,
        sessionId: question.sessionId,
        optionLabels,
      });
    }
  }

  private async notifyPermission(permission: UnifiedPermission): Promise<void> {
    const meta = await this.resolveMeta(permission.sessionId);
    const projectSuffix = meta.projectName ? ` · ${meta.projectName}` : "";
    const lines: string[] = ["🔐 会话请求权限确认", this.formatHeaderLine(meta), ""];
    lines.push(permission.title || permission.id);

    const options = (permission.options ?? []).map((opt) => ({
      id: opt.id,
      label: opt.label || opt.id,
    }));
    if (options.length > 0) {
      lines.push("");
      for (let i = 0; i < options.length; i++) {
        lines.push(`${i + 1}. ${options[i].label}`);
      }
      lines.push("");
      lines.push("💡 可直接在此回复对应数字确认。");
    }

    if (this.deps.sendStructuredNotification) {
      await this.deps.sendStructuredNotification({
        kind: "permission",
        sessionId: permission.sessionId,
        title: `🔐 ${meta.title}`,
        body: `请求权限确认${projectSuffix}\n${summarizeText(permission.title || permission.id, 140)}`,
        tag: `codemux-permission-${permission.id}`,
      });
    }

    const sent = this.deps.sendNotification
      ? await this.deps.sendNotification(lines.join("\n"))
      : false;
    if (sent && options.length > 0) {
      this.deps.onInteractivePrompt?.({
        kind: "permission",
        id: permission.id,
        sessionId: permission.sessionId,
        options,
      });
    }
  }
}
