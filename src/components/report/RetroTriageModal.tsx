import {
  Archive,
  ArrowUpRight,
  CheckCircle2,
  Clock,
  FileText,
  Flag,
  GitBranch,
  PauseCircle,
  Play,
  RotateCcw,
  Sparkles,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api } from "../../api";
import {
  TRIAGE_SNOOZE_MS,
  type TriageQueueItem,
  type TriageSnoozeMap,
} from "../../lib/reportInsights";
import { formatTokenCount } from "../../lib/tokenHeatmap";
import type { LifecycleStage, RetroFlagItem } from "../../types";
import type { DetailTab } from "../ProjectDetailPage";

type TriageDecision = "keep_flag" | "snooze" | "pause" | "archive";

interface DecisionRecord {
  item: TriageQueueItem;
  decision: TriageDecision;
  previousStage: string;
  addedFlagId: string | null;
  addedSnooze: boolean;
}

interface RetroTriageModalProps {
  open: boolean;
  queue: TriageQueueItem[];
  snoozes: TriageSnoozeMap;
  t3HomeOverride: string | null;
  onClose: () => void;
  onUpdateSnoozes: (next: TriageSnoozeMap) => void;
  onMutated: () => void;
  onFinishWithFlags: (flags: RetroFlagItem[]) => void;
  onOpenProjectDetail?: (projectId: string) => void;
  onOpenProjectTab?: (projectId: string, tab: DetailTab) => void;
  onOpenT3Thread?: (threadId: string) => void;
  onOpenRemediation?: (projectId: string) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

function stageLabel(stage: string): string {
  switch (stage) {
    case "active":
      return "开发中";
    case "maintained":
      return "维护中";
    case "paused":
      return "已暂停";
    case "archived":
      return "已归档";
    case "idea":
      return "构想";
    case "inbox":
      return "收件箱";
    default:
      return stage;
  }
}

function reasonBadgeClass(reason: TriageQueueItem["primaryReason"]): string {
  switch (reason) {
    case "unfinished":
      return "bg-rose-500/12 text-rose-700 dark:text-rose-400";
    case "stalled":
      return "bg-amber-500/12 text-amber-700 dark:text-amber-400";
    case "uncommitted":
      return "bg-blue-500/12 text-blue-700 dark:text-blue-400";
    case "dormant_undecided":
      return "bg-[var(--surface-subtle)] text-[var(--text-secondary)]";
  }
}

export function RetroTriageModal({
  open,
  queue,
  snoozes,
  t3HomeOverride,
  onClose,
  onUpdateSnoozes,
  onMutated,
  onFinishWithFlags,
  onOpenProjectDetail,
  onOpenProjectTab,
  onOpenT3Thread,
  onOpenRemediation,
  onToast,
}: RetroTriageModalProps) {
  const [snapshotQueue, setSnapshotQueue] = useState<TriageQueueItem[]>([]);
  const [index, setIndex] = useState<number>(0);
  const [memo, setMemo] = useState<string>("");
  const [busy, setBusy] = useState<boolean>(false);
  const [history, setHistory] = useState<DecisionRecord[]>([]);
  const [collectedFlags, setCollectedFlags] = useState<RetroFlagItem[]>([]);
  const [hasProjectMutation, setHasProjectMutation] = useState<boolean>(false);

  // Snapshot queue once when opening so progress counter stays stable
  useEffect(() => {
    if (!open) return;
    setSnapshotQueue(queue);
    setIndex(0);
    setMemo("");
    setHistory([]);
    setCollectedFlags([]);
    setHasProjectMutation(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const currentItem =
    index >= 0 && index < snapshotQueue.length ? snapshotQueue[index] : null;
  const isCompleted = snapshotQueue.length > 0 && index >= snapshotQueue.length;

  const handleClose = useCallback(() => {
    if (hasProjectMutation) {
      onMutated();
    }
    onClose();
  }, [hasProjectMutation, onMutated, onClose]);

  const applyDecision = useCallback(
    async (decision: TriageDecision) => {
      if (!currentItem || busy) return;
      setBusy(true);
      const trimmedMemo = memo.trim();
      let addedFlagId: string | null = null;
      let addedSnooze = false;
      let mutatedProject = false;

      try {
        if (decision === "keep_flag") {
          if (currentItem.stage !== "active") {
            await api.updateProject({
              id: currentItem.projectId,
              stage: "active",
            });
            mutatedProject = true;
          }
          const flagId = `triage:${currentItem.projectId}`;
          const flagText = trimmedMemo
            ? `${currentItem.projectName}：${trimmedMemo}`
            : `${currentItem.projectName}：${currentItem.reasonDetail}`;
          setCollectedFlags((prev) => [
            ...prev.filter((f) => f.id !== flagId),
            {
              id: flagId,
              projectId: currentItem.projectId,
              projectName: currentItem.projectName,
              text: flagText,
              done: false,
              doneAt: null,
            },
          ]);
          addedFlagId = flagId;
          onUpdateSnoozes({
            ...snoozes,
            [currentItem.projectId]: {
              snoozedUntilMs: Date.now() + TRIAGE_SNOOZE_MS,
              dirtyCountAtSnooze: currentItem.dirtyCount,
            },
          });
          addedSnooze = true;
        } else if (decision === "snooze") {
          onUpdateSnoozes({
            ...snoozes,
            [currentItem.projectId]: {
              snoozedUntilMs: Date.now() + TRIAGE_SNOOZE_MS,
              dirtyCountAtSnooze: currentItem.dirtyCount,
            },
          });
          addedSnooze = true;
        } else if (decision === "pause") {
          await api.updateProject({
            id: currentItem.projectId,
            stage: "paused",
          });
          mutatedProject = true;
        } else if (decision === "archive") {
          await api.updateProject({
            id: currentItem.projectId,
            stage: "archived",
          });
          mutatedProject = true;
        }

        if (trimmedMemo) {
          await api.addProgressEntry(currentItem.projectId, trimmedMemo);
          mutatedProject = true;
        }

        if (mutatedProject) {
          setHasProjectMutation(true);
        }

        setHistory((prev) => [
          ...prev,
          {
            item: currentItem,
            decision,
            previousStage: currentItem.stage,
            addedFlagId,
            addedSnooze,
          },
        ]);
        setMemo("");
        setIndex((i) => i + 1);
      } catch (err) {
        onToast(`操作失败: ${String(err)}`, "error");
      } finally {
        setBusy(false);
      }
    },
    [currentItem, busy, memo, snoozes, onUpdateSnoozes, onToast]
  );

  const handleUndo = useCallback(async () => {
    if (history.length === 0 || busy) return;
    const last = history[history.length - 1];
    setBusy(true);
    try {
      if (
        (last.decision === "pause" ||
          last.decision === "archive" ||
          (last.decision === "keep_flag" && last.previousStage !== "active")) &&
        last.previousStage
      ) {
        await api.updateProject({
          id: last.item.projectId,
          stage: last.previousStage as LifecycleStage,
        });
        setHasProjectMutation(true);
      }
      if (last.addedFlagId) {
        setCollectedFlags((prev) =>
          prev.filter((f) => f.id !== last.addedFlagId)
        );
      }
      if (last.addedSnooze) {
        const nextSnoozes = { ...snoozes };
        delete nextSnoozes[last.item.projectId];
        onUpdateSnoozes(nextSnoozes);
      }
      setHistory((prev) => prev.slice(0, -1));
      setIndex((i) => Math.max(0, i - 1));
      setMemo("");
    } catch (err) {
      onToast(`撤销失败: ${String(err)}`, "error");
    } finally {
      setBusy(false);
    }
  }, [history, busy, snoozes, onUpdateSnoozes, onToast]);

  // Keyboard shortcuts: 1-4 for verdicts, ArrowLeft to undo, Esc to close
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        handleClose();
        return;
      }
      const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
      if (tag === "input" || tag === "textarea") return;

      if (!currentItem || busy) return;
      if (e.key === "1") {
        e.preventDefault();
        void applyDecision("keep_flag");
      } else if (e.key === "2") {
        e.preventDefault();
        void applyDecision("snooze");
      } else if (e.key === "3") {
        e.preventDefault();
        void applyDecision("pause");
      } else if (e.key === "4") {
        e.preventDefault();
        void applyDecision("archive");
      } else if (e.key === "ArrowLeft" && history.length > 0) {
        e.preventDefault();
        void handleUndo();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, currentItem, busy, history.length, applyDecision, handleUndo, handleClose]);

  if (!open) return null;

  const handleResumeSession = async (item: TriageQueueItem) => {
    const s = item.topSession;
    if (!s) return;
    try {
      if (s.engine === "t3" && s.t3ThreadId) {
        if (onOpenT3Thread) onOpenT3Thread(s.t3ThreadId);
        else await api.focusT3AppWindow(t3HomeOverride, s.projectPath, s.t3ThreadId);
        onToast(`已聚焦 T3 线程：${s.title}`, "success");
        return;
      }
      if (!s.projectPath || !s.sessionId) return;
      if (s.engine === "claude") {
        await api.openClaudeSessionSmart(s.projectPath, s.sessionId, null);
      } else if (s.engine === "codex") {
        await api.openCodexResumeTerminal(s.projectPath, s.sessionId);
      } else if (s.engine === "agy") {
        await api.openAgyResumeTerminal(s.projectPath, s.sessionId);
      }
      onToast(`已唤起会话：${s.title}`, "success");
    } catch (err) {
      onToast(String(err), "error");
    }
  };

  const progressPct =
    snapshotQueue.length > 0
      ? Math.min(100, Math.round((index / snapshotQueue.length) * 100))
      : 100;

  const countByDecision = {
    keep_flag: history.filter((h) => h.decision === "keep_flag").length,
    snooze: history.filter((h) => h.decision === "snooze").length,
    pause: history.filter((h) => h.decision === "pause").length,
    archive: history.filter((h) => h.decision === "archive").length,
  };

  return (
    <div
      data-testid="retro-triage-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) handleClose();
      }}
    >
      <div className="flex w-[min(640px,94vw)] flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--surface-panel)] shadow-2xl">
        {/* Top Progress Header */}
        <div className="border-b border-[var(--border-hairline)] px-6 py-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <h2 className="text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">
                3 分钟复盘过筛
              </h2>
              {snapshotQueue.length > 0 && (
                <span className="font-mono text-xs tabular-nums text-[var(--text-muted)]">
                  {Math.min(index + 1, snapshotQueue.length)} /{" "}
                  {snapshotQueue.length}
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              {history.length > 0 && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleUndo()}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-45"
                >
                  <RotateCcw className="h-3 w-3" />
                  撤销
                </button>
              )}
              <button
                type="button"
                onClick={handleClose}
                aria-label="关闭过筛窗口"
                className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          {snapshotQueue.length > 0 && (
            <div className="mt-3 h-1 w-full overflow-hidden rounded-full bg-[var(--surface-subtle)]">
              <div
                className="h-full rounded-full bg-[var(--accent)] transition-all duration-200"
                style={{ width: `${progressPct}%` }}
              />
            </div>
          )}
        </div>

        {/* Body */}
        {snapshotQueue.length === 0 ? (
          <div className="space-y-4 px-8 py-12 text-center">
            <CheckCircle2 className="mx-auto h-10 w-10 text-emerald-500" />
            <div>
              <h3 className="text-base font-semibold text-[var(--text-primary)]">
                当前全部项目状态清晰
              </h3>
              <p className="mt-1 text-xs text-[var(--text-muted)]">
                没有未收尾脏现场、半途搁置、仅聊未落盘或沉睡未表态的待决项目。
              </p>
            </div>
            <button
              type="button"
              onClick={handleClose}
              className="rounded-lg bg-[var(--accent-solid)] px-4 py-2 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)]"
            >
              回到总览
            </button>
          </div>
        ) : isCompleted ? (
          <div
            data-testid="triage-complete-view"
            className="space-y-5 px-6 py-7 text-xs"
          >
            <div className="flex items-center gap-3">
              <CheckCircle2 className="h-8 w-8 shrink-0 text-emerald-500" />
              <div>
                <h3 className="text-[15px] font-semibold text-[var(--text-primary)]">
                  本轮复盘过筛已清零
                </h3>
                <p className="mt-0.5 text-[var(--text-muted)]">
                  共拍板 {history.length} 个项目 · 立下 {countByDecision.keep_flag}{" "}
                  条 Flag · 保持现状 {countByDecision.snooze} 个 · 暂停{" "}
                  {countByDecision.pause} 个 · 归档 {countByDecision.archive} 个
                </p>
              </div>
            </div>

            {collectedFlags.length > 0 && (
              <div className="space-y-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)]/60 p-4">
                <div className="text-[11px] font-medium text-[var(--text-muted)]">
                  本轮立下的下期必接续 Flag ({collectedFlags.length})
                </div>
                <ul className="space-y-1.5 text-xs text-[var(--text-primary)]">
                  {collectedFlags.map((f) => (
                    <li key={f.id} className="flex items-center gap-2">
                      <Flag className="h-3 w-3 shrink-0 text-[var(--accent)]" />
                      <span>{f.text}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={handleClose}
                className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2 font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                完成并返回
              </button>
              <button
                type="button"
                data-testid="triage-open-retro-with-flags"
                onClick={() => {
                  if (hasProjectMutation) onMutated();
                  onFinishWithFlags(collectedFlags);
                }}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-4 py-2 font-medium text-white hover:bg-[var(--accent-solid-hover)]"
              >
                <FileText className="h-3.5 w-3.5" />
                {collectedFlags.length > 0
                  ? `带着 ${collectedFlags.length} 条 Flag 生成复盘`
                  : "顺手生成本期复盘"}
              </button>
            </div>
          </div>
        ) : (
          currentItem && (
            <div className="space-y-5 px-6 py-5 text-xs">
              {/* Reason Banner + Identity */}
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className={`rounded-md px-2 py-0.5 text-[11px] font-medium ${reasonBadgeClass(
                        currentItem.primaryReason
                      )}`}
                    >
                      {currentItem.reasonLabel}
                    </span>
                    <span className="font-mono text-[11px] text-[var(--text-secondary)]">
                      {currentItem.reasonDetail}
                    </span>
                  </div>
                  {onOpenProjectDetail && (
                    <button
                      type="button"
                      onClick={() => {
                        handleClose();
                        onOpenProjectDetail(currentItem.projectId);
                      }}
                      className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--accent)]"
                    >
                      详情页
                      <ArrowUpRight className="h-3 w-3" />
                    </button>
                  )}
                </div>

                <div className="flex flex-wrap items-baseline gap-2.5">
                  <h3 className="text-lg font-semibold tracking-tight text-[var(--text-primary)]">
                    {currentItem.projectName}
                  </h3>
                  {currentItem.groupName && (
                    <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[11px] text-[var(--text-muted)]">
                      {currentItem.groupName}
                    </span>
                  )}
                  <span className="rounded border border-[var(--border-hairline)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-muted)]">
                    {stageLabel(currentItem.stage)}
                  </span>
                  {currentItem.branch && (
                    <span className="font-mono text-[11px] text-[var(--text-muted)]">
                      {currentItem.branch}
                    </span>
                  )}
                </div>
              </div>

              {/* Context Recall Card */}
              <div className="space-y-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)]/60 p-4">
                <div className="grid grid-cols-3 gap-2 font-mono text-[11px] tabular-nums text-[var(--text-secondary)]">
                  <div>
                    <span className="text-[var(--text-muted)]">闲置：</span>
                    {currentItem.idleDays !== null
                      ? `${currentItem.idleDays} 天`
                      : "从未动过"}
                  </div>
                  <div>
                    <span className="text-[var(--text-muted)]">未结待改：</span>
                    {currentItem.openChanges}
                    {currentItem.highPriorityOpen > 0
                      ? ` (${currentItem.highPriorityOpen} 高优)`
                      : ""}
                  </div>
                  <div>
                    <span className="text-[var(--text-muted)]">本期算力：</span>
                    {currentItem.periodTokens > 0
                      ? formatTokenCount(currentItem.periodTokens)
                      : "0"}
                  </div>
                </div>

                {currentItem.nextChangeTitle && (
                  <div className="border-t border-[var(--border-hairline)] pt-2 text-[11.5px]">
                    <span className="mr-1.5 rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent)]">
                      {currentItem.nextChangeStatus === "in_progress"
                        ? "进行中"
                        : "下一步"}
                    </span>
                    <span className="text-[var(--text-primary)]">
                      {currentItem.nextChangeTitle}
                    </span>
                  </div>
                )}

                {currentItem.lastCommitSubject && (
                  <div className="truncate font-mono text-[11px] text-[var(--text-muted)]">
                    最近提交：{currentItem.lastCommitSubject}
                  </div>
                )}

                {currentItem.lastPromptPreview && (
                  <div className="truncate text-[11px] text-[var(--text-muted)]">
                    最近提问：{currentItem.lastPromptPreview}
                  </div>
                )}

                {(currentItem.dirtyCount > 0 ||
                  currentItem.aheadCount > 0 ||
                  currentItem.topSession ||
                  onOpenRemediation) && (
                  <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border-hairline)] pt-2.5">
                    {onOpenRemediation && (
                      <button
                        type="button"
                        data-testid="triage-remediation-btn"
                        onClick={() => onOpenRemediation(currentItem.projectId)}
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent)] hover:brightness-95"
                      >
                        <Sparkles className="h-3 w-3" />
                        生成 AI 整改提示词
                      </button>
                    )}
                    {(currentItem.dirtyCount > 0 ||
                      currentItem.aheadCount > 0 ||
                      currentItem.needsReview) &&
                      onOpenProjectTab && (
                        <button
                          type="button"
                          onClick={() => {
                            handleClose();
                            onOpenProjectTab(
                              currentItem.projectId,
                              "git_workflow"
                            );
                          }}
                          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                        >
                          <GitBranch className="h-3 w-3" />
                          去 Git 收尾
                        </button>
                      )}
                    {currentItem.topSession && (
                      <button
                        type="button"
                        onClick={() => void handleResumeSession(currentItem)}
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                      >
                        <Play className="h-3 w-3" />
                        续接上次会话
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* Optional 1-line Memo */}
              <input
                type="text"
                value={memo}
                onChange={(e) => setMemo(e.target.value)}
                placeholder="可选：留一句备忘或下次接续点（拍板时自动写入进展日志 / Flag）..."
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-border)]"
              />

              {/* 4 Keyboard-First Verdict Actions */}
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                <button
                  type="button"
                  data-testid="triage-action-keep-flag"
                  disabled={busy}
                  onClick={() => void applyDecision("keep_flag")}
                  className="flex flex-col items-start gap-1 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-2.5 text-left transition hover:brightness-95 disabled:opacity-50"
                >
                  <div className="flex w-full items-center justify-between">
                    <Flag className="h-3.5 w-3.5 text-[var(--accent)]" />
                    <kbd className="rounded bg-[var(--surface-panel)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                      1
                    </kbd>
                  </div>
                  <div className="font-semibold text-[var(--accent)]">
                    继续并立 Flag
                  </div>
                  <div className="text-[10.5px] text-[var(--text-secondary)]">
                    列入下期必做
                  </div>
                </button>

                <button
                  type="button"
                  data-testid="triage-action-snooze"
                  disabled={busy}
                  onClick={() => void applyDecision("snooze")}
                  className="flex flex-col items-start gap-1 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2.5 text-left transition hover:border-[var(--border-strong)] disabled:opacity-50"
                >
                  <div className="flex w-full items-center justify-between">
                    <Clock className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                    <kbd className="rounded bg-[var(--surface-panel)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                      2
                    </kbd>
                  </div>
                  <div className="font-semibold text-[var(--text-primary)]">
                    保持现状
                  </div>
                  <div className="text-[10.5px] text-[var(--text-muted)]">
                    7 天内免打扰
                  </div>
                </button>

                <button
                  type="button"
                  data-testid="triage-action-pause"
                  disabled={busy}
                  onClick={() => void applyDecision("pause")}
                  className="flex flex-col items-start gap-1 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2.5 text-left transition hover:border-amber-500/50 disabled:opacity-50"
                >
                  <div className="flex w-full items-center justify-between">
                    <PauseCircle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
                    <kbd className="rounded bg-[var(--surface-panel)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                      3
                    </kbd>
                  </div>
                  <div className="font-semibold text-[var(--text-primary)]">
                    先暂停
                  </div>
                  <div className="text-[10.5px] text-[var(--text-muted)]">
                    移入已暂停温层
                  </div>
                </button>

                <button
                  type="button"
                  data-testid="triage-action-archive"
                  disabled={busy}
                  onClick={() => void applyDecision("archive")}
                  className="flex flex-col items-start gap-1 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2.5 text-left transition hover:border-rose-500/50 disabled:opacity-50"
                >
                  <div className="flex w-full items-center justify-between">
                    <Archive className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    <kbd className="rounded bg-[var(--surface-panel)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                      4
                    </kbd>
                  </div>
                  <div className="font-semibold text-[var(--text-primary)]">
                    正式归档
                  </div>
                  <div className="text-[10.5px] text-[var(--text-muted)]">
                    清出活跃视野
                  </div>
                </button>
              </div>

              <div className="flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                <span>提示：直接按键盘 1 / 2 / 3 / 4 秒拍板，← 撤销上一张</span>
                <span>按 Esc 可随时暂停离开</span>
              </div>
            </div>
          )
        )}
      </div>
    </div>
  );
}
