import {
  For,
  Index,
  Show,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  onMount,
} from "solid-js";
import { Portal } from "solid-js/web";
import { Part } from "./share/part";
import { ContentError } from "./share/content-error";
import { UserTextContent } from "./share/UserTextContent";
import { ToolActivityGroup } from "./ToolActivityGroup";
import { Spinner } from "./Spinner";
import { groupCompactTurnParts, type TurnPart } from "../lib/message-parts";
import { useI18n } from "../lib/i18n";
import type {
  TextPart,
  UnifiedBackgroundTask,
  UnifiedMessage,
  UnifiedSubagentPreview,
} from "../types/unified";
import "./conversation.css";

interface SubagentTurn {
  userMessage: UnifiedMessage;
  assistantMessages: UnifiedMessage[];
}

function groupSubagentTurns(messages: UnifiedMessage[]): SubagentTurn[] {
  const turns: SubagentTurn[] = [];
  let current: SubagentTurn | null = null;
  for (const msg of messages) {
    if (msg.role === "user") {
      if (current) turns.push(current);
      current = { userMessage: msg, assistantMessages: [] };
    } else if (msg.role === "assistant") {
      if (!current) {
        current = {
          userMessage: {
            id: `${msg.id}-synthetic-user`,
            sessionId: msg.sessionId,
            role: "user",
            parts: [],
            time: { created: msg.time.created },
          },
          assistantMessages: [msg],
        };
      } else {
        current.assistantMessages.push(msg);
      }
    }
  }
  if (current) turns.push(current);
  return turns;
}

export interface SessionSubagentPreviewModalProps {
  task: UnifiedBackgroundTask | null;
  tasks: UnifiedBackgroundTask[];
  loadPreview: (taskId: string) => Promise<UnifiedSubagentPreview>;
  onSelectTask: (task: UnifiedBackgroundTask) => void;
  onClose: () => void;
}

export function SessionSubagentPreviewModal(props: SessionSubagentPreviewModalProps) {
  const { t } = useI18n();
  const [preview, setPreview] = createSignal<UnifiedSubagentPreview | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [expandedGroups, setExpandedGroups] = createSignal<Record<string, boolean>>({});

  let requestSeq = 0;

  const previewableTasks = createMemo(() =>
    props.tasks.filter((item) => item.kind === "subagent" && item.previewable),
  );

  const currentIndex = createMemo(() => {
    const active = props.task;
    if (!active) return -1;
    return previewableTasks().findIndex((item) => item.id === active.id);
  });

  const hasPrev = createMemo(() => currentIndex() > 0);
  const hasNext = createMemo(() => {
    const idx = currentIndex();
    return idx >= 0 && idx < previewableTasks().length - 1;
  });

  const handlePrev = () => {
    const idx = currentIndex();
    if (idx > 0) props.onSelectTask(previewableTasks()[idx - 1]);
  };

  const handleNext = () => {
    const idx = currentIndex();
    const list = previewableTasks();
    if (idx >= 0 && idx < list.length - 1) props.onSelectTask(list[idx + 1]);
  };

  const fetchTranscript = (taskId: string, seq: number, silent = false) => {
    if (!silent) {
      setLoading(true);
      setError(null);
    }
    void props.loadPreview(taskId).then(
      (loaded) => {
        if (seq !== requestSeq) return;
        setPreview(loaded);
        setLoading(false);
        setError(null);
      },
      (err) => {
        if (seq !== requestSeq) return;
        if (!silent) {
          setError(
            err instanceof Error && err.message
              ? err.message
              : t().sessionWorkspace.subagentLoadFailed,
          );
          setLoading(false);
        }
      },
    );
  };

  createEffect(
    on(
      () => props.task?.id,
      (taskId) => {
        const seq = ++requestSeq;
        setExpandedGroups({});
        if (!taskId) {
          setPreview(null);
          setLoading(false);
          setError(null);
          return;
        }
        setPreview(null);
        fetchTranscript(taskId, seq, false);
      },
    ),
  );

  // Poll live updates while the subagent is still running
  createEffect(() => {
    const activeTask = props.task;
    const currentPreview = preview();
    const isRunning = currentPreview
      ? currentPreview.status === "running"
      : activeTask?.status === "running";
    if (!activeTask || !isRunning) return;
    const seq = requestSeq;
    const timer = setInterval(() => {
      if (props.task?.id === activeTask.id && seq === requestSeq) {
        fetchTranscript(activeTask.id, seq, true);
      }
    }, 2000);
    onCleanup(() => clearInterval(timer));
  });

  onMount(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!props.task) return;
      if (e.key === "Escape") {
        e.preventDefault();
        props.onClose();
      } else if (e.altKey && e.key === "ArrowLeft" && hasPrev()) {
        e.preventDefault();
        handlePrev();
      } else if (e.altKey && e.key === "ArrowRight" && hasNext()) {
        e.preventDefault();
        handleNext();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    onCleanup(() => document.removeEventListener("keydown", handleKeyDown));
  });

  const turns = createMemo(() => groupSubagentTurns(preview()?.messages ?? []));

  const isGroupExpanded = (id: string, defaultOpen: boolean) => {
    const map = expandedGroups();
    return Object.prototype.hasOwnProperty.call(map, id) ? map[id] : defaultOpen;
  };

  const toggleGroupExpanded = (id: string, defaultOpen: boolean) => {
    setExpandedGroups((prev) => ({
      ...prev,
      [id]: !(Object.prototype.hasOwnProperty.call(prev, id) ? prev[id] : defaultOpen),
    }));
  };

  const effectiveStatus = createMemo(() => preview()?.status ?? props.task?.status ?? "completed");

  return (
    <Show when={props.task}>
      {(activeTask) => (
        <Portal>
          <div
            class="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/55 backdrop-blur-[2px] p-0 sm:p-4"
            onClick={(e) => {
              if (e.target === e.currentTarget) props.onClose();
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-label={preview()?.title || activeTask().label}
              class="flex flex-col w-full sm:max-w-4xl h-[90dvh] sm:h-[82vh] rounded-t-2xl sm:rounded-xl border border-gray-200 dark:border-slate-700/80 bg-white dark:bg-slate-900 shadow-2xl overflow-hidden"
            >
              {/* Header */}
              <div class="flex items-start sm:items-center justify-between gap-2 px-3.5 py-2.5 border-b border-gray-200 dark:border-slate-800 bg-gray-50/80 dark:bg-slate-900/90 shrink-0">
                <div class="flex items-start sm:items-center gap-2.5 min-w-0 flex-1">
                  <span class="mt-0.5 sm:mt-0 w-7 h-7 rounded-lg bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 inline-flex items-center justify-center shrink-0">
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M12 8V4H8" />
                      <rect width="16" height="12" x="4" y="8" rx="2" />
                      <path d="M2 14h2" />
                      <path d="M20 14h2" />
                      <path d="M15 13v2" />
                      <path d="M9 13v2" />
                    </svg>
                  </span>
                  <div class="min-w-0 flex-1">
                    <div class="flex items-center gap-1.5 flex-wrap min-w-0">
                      <span class="font-medium text-sm text-gray-900 dark:text-slate-100 break-words sm:truncate">
                        {preview()?.title || activeTask().label}
                      </span>
                      <span class="shrink-0 px-1.5 py-0.5 rounded bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 text-[10px] font-medium">
                        {t().sessionWorkspace.subagentBadge}
                      </span>
                      <span class="shrink-0 px-1.5 py-0.5 rounded bg-gray-500/10 text-gray-600 dark:text-slate-300 text-[10px] font-medium">
                        {t().sessionWorkspace.readOnlyBadge}
                      </span>
                      <Show when={effectiveStatus() === "running"}>
                        <span class="shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 text-[10px] font-medium">
                          <span class="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                          {t().sessionWorkspace.runningBadge}
                        </span>
                      </Show>
                      <Show when={effectiveStatus() === "error"}>
                        <span class="shrink-0 px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-600 dark:text-rose-400 text-[10px] font-medium">
                          {t().sessionWorkspace.errorBadge}
                        </span>
                      </Show>
                      <Show when={effectiveStatus() === "completed"}>
                        <span class="shrink-0 px-1.5 py-0.5 rounded bg-gray-500/10 text-gray-500 dark:text-slate-400 text-[10px] font-medium">
                          {t().sessionWorkspace.completedBadge}
                        </span>
                      </Show>
                    </div>
                    <Show when={preview()?.modelId}>
                      <div class="text-[11px] font-mono text-gray-500 dark:text-slate-400 truncate">
                        {preview()!.modelId}
                      </div>
                    </Show>
                  </div>
                </div>

                {/* Controls */}
                <div class="flex items-center gap-1.5 shrink-0">
                  <Show when={previewableTasks().length > 1}>
                    <div class="inline-flex items-center rounded-lg border border-gray-200 dark:border-slate-700">
                      <button
                        type="button"
                        disabled={!hasPrev()}
                        onClick={handlePrev}
                        title={t().sessionWorkspace.prevSubagent}
                        aria-label={t().sessionWorkspace.prevSubagent}
                        class="p-1.5 text-gray-600 dark:text-slate-300 hover:bg-gray-100 dark:hover:bg-slate-800 disabled:opacity-35 rounded-l-lg"
                      >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                          <path d="m15 18-6-6 6-6" />
                        </svg>
                      </button>
                      <button
                        type="button"
                        disabled={!hasNext()}
                        onClick={handleNext}
                        title={t().sessionWorkspace.nextSubagent}
                        aria-label={t().sessionWorkspace.nextSubagent}
                        class="p-1.5 text-gray-600 dark:text-slate-300 hover:bg-gray-100 dark:hover:bg-slate-800 disabled:opacity-35 rounded-r-lg border-l border-gray-200 dark:border-slate-700"
                      >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                          <path d="m9 18 6-6-6-6" />
                        </svg>
                      </button>
                    </div>
                  </Show>

                  <button
                    type="button"
                    onClick={() => props.onClose()}
                    aria-label={t().common.cancel}
                    class="p-1.5 rounded-lg text-gray-500 dark:text-slate-400 hover:text-gray-900 dark:hover:text-slate-100 hover:bg-gray-100 dark:hover:bg-slate-800"
                  >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M18 6 6 18" />
                      <path d="m6 6 12 12" />
                    </svg>
                  </button>
                </div>
              </div>

              {/* Body */}
              <div class="conversation flex-1 overflow-y-auto px-4 sm:px-6 py-4 space-y-6 bg-[var(--cm-surface)]">
                <Show when={loading()}>
                  <div class="flex items-center justify-center gap-2 py-16 text-sm text-gray-500 dark:text-slate-400">
                    <Spinner class="w-4 h-4" />
                    <span>{t().steps.loadingSteps}</span>
                  </div>
                </Show>

                <Show when={!loading() && error()}>
                  <div class="py-8">
                    <ContentError>{error()}</ContentError>
                  </div>
                </Show>

                <Show when={!loading() && !error() && turns().length === 0}>
                  <div class="py-16 text-center text-sm text-gray-400 dark:text-slate-500">
                    {t().sessionWorkspace.subagentEmpty}
                  </div>
                </Show>

                <Show when={!loading() && !error() && turns().length > 0}>
                  <Index each={turns()}>
                    {(turn, turnIdx) => {
                      const isLastTurn = () => turnIdx === turns().length - 1;
                      const turnWorking = () => isLastTurn() && effectiveStatus() === "running";
                      const userTextParts = createMemo(() =>
                        (turn().userMessage.parts ?? []).filter(
                          (p): p is TextPart => p.type === "text" && Boolean((p.displayText ?? p.text)?.trim()),
                        ),
                      );
                      const assistantSegments = createMemo(() => {
                        const items: TurnPart[] = [];
                        for (const msg of turn().assistantMessages) {
                          const parts = msg.parts ?? [];
                          parts.forEach((part, index) => {
                            if (part.type === "step-start" || part.type === "step-finish" || part.type === "snapshot" || part.type === "patch") {
                              return;
                            }
                            items.push({ message: msg, part, index });
                          });
                        }
                        return groupCompactTurnParts(items);
                      });
                      const assistantErrors = createMemo(() =>
                        turn().assistantMessages
                          .map((msg) => msg.error)
                          .filter((err): err is string => Boolean(err)),
                      );

                      return (
                        <div class="space-y-3">
                          <Show when={userTextParts().length > 0}>
                            <div class="rounded-xl border border-gray-200/80 dark:border-slate-800 bg-gray-50/90 dark:bg-slate-800/50 px-3.5 py-2.5 text-sm text-gray-800 dark:text-slate-200">
                              <For each={userTextParts()}>
                                {(part) => (
                                  <UserTextContent
                                    part={part}
                                    workingDirectory={turn().userMessage.workingDirectory}
                                  />
                                )}
                              </For>
                            </div>
                          </Show>

                          <div class="space-y-2.5">
                            <For each={assistantSegments()}>
                              {(seg) => {
                                if (seg.kind === "activity") {
                                  const defaultOpen = turnWorking();
                                  return (
                                    <ToolActivityGroup
                                      id={seg.id}
                                      items={seg.items}
                                      expanded={isGroupExpanded(seg.id, defaultOpen)}
                                      working={turnWorking()}
                                      onToggle={() => toggleGroupExpanded(seg.id, defaultOpen)}
                                      renderReasoning={(item) => (
                                        <Part
                                          part={item().part}
                                          index={item().index}
                                          message={item().message}
                                          last={false}
                                          isStreaming={turnWorking()}
                                        />
                                      )}
                                    />
                                  );
                                }
                                return (
                                  <Part
                                    part={seg.item.part}
                                    index={seg.item.index}
                                    message={seg.item.message}
                                    last={isLastTurn()}
                                    isStreaming={turnWorking()}
                                  />
                                );
                              }}
                            </For>

                            <For each={assistantErrors()}>
                              {(errText) => <ContentError>{errText}</ContentError>}
                            </For>
                          </div>
                        </div>
                      );
                    }}
                  </Index>
                </Show>
              </div>
            </div>
          </div>
        </Portal>
      )}
    </Show>
  );
}
