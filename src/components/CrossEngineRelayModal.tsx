import {
  ArrowLeftRight,
  Copy,
  Loader2,
  Send,
  Sparkles,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api, copyTextToClipboard } from "../api";
import {
  engineDisplayName,
  engineShortTag,
  launchEngineWithPrompt,
} from "../lib/aiEngine";
import { buildCrossEngineRelayPrompt } from "../lib/contextRelay";
import {
  projectTitle,
  type AiEngine,
  type ChangeItem,
  type ProgressEntry,
  type ProjectView,
} from "../types";

export interface CrossEngineRelayTarget {
  project: ProjectView;
  sourceEngine?: AiEngine | null;
  sourceSessionTitle?: string | null;
  sourceSessionId?: string | null;
  sourceJobId?: string | null;
  sourceT3ThreadId?: string | null;
  sourceCodexRolloutPath?: string | null;
  sourcePreviewFallback?: string | null;
  isSourceRunning?: boolean;
}

export function CrossEngineRelayModal({
  target,
  enabledAiEngines,
  t3HomeOverride,
  onClose,
  onRelayed,
  onToast,
}: {
  target: CrossEngineRelayTarget | null;
  enabledAiEngines: AiEngine[];
  t3HomeOverride?: string | null;
  onClose: () => void;
  onRelayed?: (projectId: string, opts?: { closedSource?: boolean }) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [targetEngine, setTargetEngine] = useState<AiEngine>("claude");
  const [extraNote, setExtraNote] = useState("");
  const [promptText, setPromptText] = useState("");
  const [userEdited, setUserEdited] = useState(false);
  const [loadingContext, setLoadingContext] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [recordProgressLog, setRecordProgressLog] = useState(true);
  const [tidySourceSession, setTidySourceSession] = useState(false);

  const [extractedSummary, setExtractedSummary] = useState<string>("");
  const [dirtyFiles, setDirtyFiles] = useState<{ status: string; path: string }[]>([]);
  const [openChanges, setOpenChanges] = useState<ChangeItem[]>([]);
  const [progressEntries, setProgressEntries] = useState<ProgressEntry[]>([]);

  const canTidySource = Boolean(
    target &&
      !target.isSourceRunning &&
      ((target.sourceEngine === "t3" && target.sourceT3ThreadId) ||
        (target.sourceEngine === "claude" && target.sourceJobId))
  );

  // Pick a smart default target engine (prefer a DIFFERENT enabled engine than source)
  useEffect(() => {
    if (!target) return;
    const alt = enabledAiEngines.find((e) => e !== target.sourceEngine);
    setTargetEngine(alt ?? enabledAiEngines[0] ?? "claude");
    setExtraNote("");
    setUserEdited(false);
    setTidySourceSession(false);
    setExtractedSummary(target.sourcePreviewFallback?.trim() || "");
    setDirtyFiles([]);
    setOpenChanges([]);
    setProgressEntries([]);
  }, [target, enabledAiEngines]);

  // Concurrently gather real source session summary, dirty files, and project todos/progress
  useEffect(() => {
    if (!target) return;
    let alive = true;
    setLoadingContext(true);

    const fetchSummary = async (): Promise<string> => {
      try {
        if (target.sourceEngine === "t3" && target.sourceT3ThreadId) {
          const ext = await api.extractT3ThreadSummary(
            target.sourceT3ThreadId,
            t3HomeOverride ?? null
          );
          return ext.summary?.trim() || ext.suggestedFocus?.trim() || "";
        }
        if (
          target.sourceEngine === "claude" &&
          (target.sourceSessionId || target.sourceJobId)
        ) {
          const ext = await api.extractSessionSummary(
            target.sourceSessionId,
            target.sourceJobId
          );
          return ext.summary?.trim() || ext.suggestedFocus?.trim() || "";
        }
        if (target.sourceEngine === "codex" && target.sourceSessionId) {
          const ext = await api.extractCodexSessionSummary(
            target.sourceSessionId,
            target.sourceCodexRolloutPath ?? null
          );
          return ext.summary?.trim() || ext.suggestedFocus?.trim() || "";
        }
      } catch {
        // Fallback to preview text gracefully
      }
      return target.sourcePreviewFallback?.trim() || "";
    };

    const fetchDirty = async () => {
      if (
        target.project.isMissing ||
        !target.project.health.git.initialized ||
        target.project.health.git.state !== "dirty"
      ) {
        return [];
      }
      const wf = await api.getGitWorkflow(target.project.id).catch(() => null);
      return (wf?.changedFiles ?? []).map((f) => ({
        status: f.statusLabel || f.worktreeStatus || f.indexStatus || "M",
        path: f.path,
      }));
    };

    Promise.all([
      fetchSummary(),
      api.getProjectDetail(target.project.id).catch(() => null),
      fetchDirty(),
    ])
      .then(([summary, detail, dirty]) => {
        if (!alive) return;
        setExtractedSummary(summary);
        setOpenChanges(detail?.changeItems ?? []);
        setProgressEntries(detail?.progressEntries ?? []);
        setDirtyFiles(dirty);
      })
      .finally(() => {
        if (alive) setLoadingContext(false);
      });

    return () => {
      alive = false;
    };
  }, [target, t3HomeOverride]);

  const generatedPrompt = useMemo(() => {
    if (!target) return "";
    return buildCrossEngineRelayPrompt({
      project: target.project,
      sourceEngine: target.sourceEngine,
      targetEngine,
      sourceSessionTitle: target.sourceSessionTitle,
      sourceSummary: extractedSummary,
      progressEntries,
      dirtyFiles,
      openChanges,
      extraNote,
    });
  }, [
    target,
    targetEngine,
    extractedSummary,
    progressEntries,
    dirtyFiles,
    openChanges,
    extraNote,
  ]);

  useEffect(() => {
    if (!userEdited) {
      setPromptText(generatedPrompt);
    }
  }, [generatedPrompt, userEdited]);

  useEffect(() => {
    if (!target) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [target, onClose]);

  if (!target) return null;

  const handleLaunchRelay = async () => {
    const finalPrompt = promptText.trim();
    if (!finalPrompt || launching) return;
    setLaunching(true);
    try {
      const relayTitle = target.sourceSessionTitle
        ? `接力：${target.sourceSessionTitle}`
        : `接力：${projectTitle(target.project)}`;
      await launchEngineWithPrompt(
        targetEngine,
        target.project.path,
        finalPrompt,
        relayTitle
      );

      if (recordProgressLog) {
        const fromText = target.sourceEngine
          ? engineDisplayName(target.sourceEngine)
          : "现场恢复";
        const logLine = `跨引擎接力（${fromText} → ${engineDisplayName(
          targetEngine
        )}）${
          extraNote.trim()
            ? `：${extraNote.trim()}`
            : target.sourceSessionTitle
            ? `：${target.sourceSessionTitle}`
            : ""
        }`;
        await api.addProgressEntry(target.project.id, logLine).catch(() => {});
      }

      let closedSource = false;
      if (tidySourceSession && canTidySource) {
        if (target.sourceEngine === "t3" && target.sourceT3ThreadId) {
          await api
            .runT3ThreadBatch({
              homeOverride: t3HomeOverride ?? null,
              threadIds: [target.sourceT3ThreadId],
              action: "settle",
              skipRunning: true,
            })
            .then(() => {
              closedSource = true;
            })
            .catch(() => {});
        } else if (target.sourceEngine === "claude" && target.sourceJobId) {
          await api
            .hideAgentSessions([target.sourceJobId], false)
            .then(() => {
              closedSource = true;
            })
            .catch(() => {});
        }
      }

      onToast(
        `已向 ${engineDisplayName(targetEngine)} 发射跨引擎接力${
          closedSource ? "，并已安全收纳原会话" : ""
        }`,
        "success"
      );
      onRelayed?.(target.project.id, { closedSource });
      onClose();
    } catch (e) {
      onToast(`接力发射失败: ${String(e)}`, "error");
    } finally {
      setLaunching(false);
    }
  };

  return (
    <div
      data-testid="cross-engine-relay-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--surface-panel)] shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-5 py-3.5">
          <div className="min-w-0">
            <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
              <ArrowLeftRight className="h-4 w-4 text-[var(--accent)]" />
              跨引擎一键接力（Context Relay）
            </h2>
            <p className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
              {projectTitle(target.project)}
              {target.sourceEngine
                ? ` · 源自 ${engineDisplayName(target.sourceEngine)}`
                : " · 从项目现场起跑"}
              {dirtyFiles.length > 0 ? ` · 含 ${dirtyFiles.length} 处未提交改动` : ""}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto px-5 py-4">
          {/* Target Engine Selector */}
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-xs font-medium text-[var(--text-secondary)]">
                选择接棒目标引擎
              </span>
              {loadingContext && (
                <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  正在汇聚原会话摘要与 Git 现场…
                </span>
              )}
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {enabledAiEngines.map((eng) => {
                const selected = targetEngine === eng;
                const isSameAsSource = eng === target.sourceEngine;
                return (
                  <button
                    key={eng}
                    type="button"
                    onClick={() => {
                      setTargetEngine(eng);
                      setUserEdited(false);
                    }}
                    className={`flex flex-col items-start rounded-xl border px-3 py-2 text-left transition ${
                      selected
                        ? "border-[var(--accent)] bg-[var(--accent-soft)] ring-1 ring-[var(--accent-border)]"
                        : "border-[var(--border-hairline)] bg-[var(--surface-base)]/60 hover:border-[var(--border-strong)]"
                    }`}
                  >
                    <div className="flex w-full items-center justify-between">
                      <span className="font-mono text-[11px] font-bold text-[var(--accent)]">
                        {engineShortTag(eng)}
                      </span>
                      {isSameAsSource && (
                        <span className="rounded bg-[var(--surface-subtle)] px-1 text-[9.5px] text-[var(--text-muted)]">
                          新会话
                        </span>
                      )}
                    </div>
                    <span className="mt-0.5 text-xs font-medium text-[var(--text-primary)]">
                      {engineDisplayName(eng)}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Extra Handoff Instruction */}
          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              给接棒引擎的一句话指令（可选）
            </label>
            <input
              type="text"
              value={extraNote}
              onChange={(e) => {
                setExtraNote(e.target.value);
                setUserEdited(false);
              }}
              placeholder="例如：接着排查剩下 2 个失败单测，先别改架构…"
              className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)] focus:border-[var(--accent)]"
            />
          </div>

          {/* Generated Handoff Prompt Preview / Editor */}
          <div>
            <div className="mb-1 flex items-center justify-between">
              <span className="flex items-center gap-1 text-xs font-medium text-[var(--text-secondary)]">
                <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
                交接上下文包（可直接微调）
              </span>
              <button
                type="button"
                onClick={() =>
                  void copyTextToClipboard(promptText)
                    .then(() => onToast("已复制交接 Prompt", "success"))
                    .catch((e) => onToast(String(e), "error"))
                }
                className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--accent)]"
              >
                <Copy className="h-3 w-3" />
                仅复制
              </button>
            </div>
            <textarea
              rows={10}
              value={promptText}
              onChange={(e) => {
                setPromptText(e.target.value);
                setUserEdited(true);
              }}
              className="w-full rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3 font-mono text-[11.5px] leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
          </div>

          {/* Safe Post-Relay Options */}
          <div className="flex flex-wrap items-center gap-4 text-xs text-[var(--text-secondary)]">
            <label className="inline-flex cursor-pointer items-center gap-1.5">
              <input
                type="checkbox"
                checked={recordProgressLog}
                onChange={(e) => setRecordProgressLog(e.target.checked)}
                className="rounded"
              />
              交接后自动记一笔项目进展日志
            </label>
            {canTidySource && (
              <label className="inline-flex cursor-pointer items-center gap-1.5">
                <input
                  type="checkbox"
                  checked={tidySourceSession}
                  onChange={(e) => setTidySourceSession(e.target.checked)}
                  className="rounded"
                />
                {target.sourceEngine === "t3"
                  ? "交接后 Settle 归档原 T3 线程"
                  : "交接后隐身收纳原 Claude 会话"}
              </label>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-[var(--border-hairline)] bg-[var(--surface-base)]/40 px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
          >
            取消
          </button>
          <button
            type="button"
            disabled={launching || !promptText.trim()}
            onClick={() => void handleLaunchRelay()}
            className="pm-btn-primary inline-flex items-center gap-1.5 rounded-lg px-4 py-1.5 text-xs font-semibold disabled:opacity-50"
          >
            {launching ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Send className="h-3.5 w-3.5" />
            )}
            立即交接给 {engineDisplayName(targetEngine)}
          </button>
        </div>
      </div>
    </div>
  );
}
