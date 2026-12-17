import {
  AlertTriangle,
  Brain,
  Clock,
  Code2,
  Eye,
  FileText,
  MessageSquare,
  Play,
  RotateCcw,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { formatRelativeTime } from "../lib/promptBundle";
import type {
  AgentSessionEntry,
  AgentStealthOverview,
  HiddenAgentEntry,
  MemoryFileInfo,
  PlanningArtifactInfo,
  ProjectDocsAndMemory,
} from "../types";
import { MarkdownPreview } from "./MarkdownPreview";
import type { SessionProgressTarget } from "./SessionToProgressModal";

export function ProjectDocsMemoryTab({
  projectId,
  projectPath,
  planningArtifacts,
  stealthOverview,
  onStealthChanged,
  onRecordSessionProgress,
  onToast,
}: {
  projectId: string;
  projectPath: string;
  planningArtifacts: PlanningArtifactInfo[];
  stealthOverview: AgentStealthOverview | null;
  onStealthChanged: () => void;
  onRecordSessionProgress?: (target: SessionProgressTarget) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [data, setData] = useState<ProjectDocsAndMemory | null>(null);
  const [loading, setLoading] = useState(true);
  const [restoringSessionId, setRestoringSessionId] = useState<string | null>(null);

  const stealthLookup = useMemo(() => {
    const visibleById = new Map<string, AgentSessionEntry>();
    const visibleBySid = new Map<string, AgentSessionEntry>();
    const hiddenById = new Map<string, HiddenAgentEntry>();
    const hiddenBySid = new Map<string, HiddenAgentEntry>();
    for (const a of stealthOverview?.visibleAgents ?? []) {
      visibleById.set(a.id.toLowerCase(), a);
      if (a.sessionId) visibleBySid.set(a.sessionId.toLowerCase(), a);
    }
    for (const h of stealthOverview?.hiddenAgents ?? []) {
      hiddenById.set(h.id.toLowerCase(), h);
      if (h.sessionId) hiddenBySid.set(h.sessionId.toLowerCase(), h);
    }
    return { visibleById, visibleBySid, hiddenById, hiddenBySid };
  }, [stealthOverview]);

  // Preview modal (works for both Planning Artifacts and Memory files)
  const [previewTitle, setPreviewTitle] = useState<string | null>(null);
  const [previewFullPath, setPreviewFullPath] = useState<string | null>(null);
  const [previewContent, setPreviewContent] = useState<string>("");
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewMode, setPreviewMode] = useState<"rendered" | "raw">("rendered");

  useEffect(() => {
    setLoading(true);
    api
      .getProjectDocsAndMemory(projectId)
      .then((res) => setData(res))
      .catch((e) => onToast(`读取会话与记忆失败: ${String(e)}`, "error"))
      .finally(() => setLoading(false));
  }, [projectId, onToast]);

  const openMemoryPreview = async (mem: MemoryFileInfo) => {
    setPreviewTitle(`Memory · ${mem.name}`);
    setPreviewFullPath(mem.fullPath);
    setPreviewLoading(true);
    try {
      const content = await api.readMemoryFile(mem.fullPath);
      setPreviewContent(content);
    } catch (err) {
      setPreviewContent(`读取失败: ${String(err)}`);
    } finally {
      setPreviewLoading(false);
    }
  };

  const openArtifactPreview = async (art: PlanningArtifactInfo) => {
    setPreviewTitle(art.relativePath);
    setPreviewFullPath(art.fullPath);
    setPreviewLoading(true);
    try {
      const content = await api.readPlanningArtifact(projectId, art.relativePath);
      setPreviewContent(content);
    } catch (err) {
      setPreviewContent(`读取失败: ${String(err)}`);
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleContinueClaude = async () => {
    try {
      await api.openClaudeContinueTerminal(projectPath);
      onToast("已打开终端并启动 claude --continue", "success");
    } catch (err) {
      onToast(`启动终端失败: ${String(err)}`, "error");
    }
  };

  const handleResumePicker = async () => {
    try {
      await api.openClaudeResumePickerTerminal(projectPath);
      onToast("已打开终端并启动 claude --resume 会话选择器", "success");
    } catch (err) {
      onToast(`启动终端失败: ${String(err)}`, "error");
    }
  };

  const handleSmartOpenSession = async (
    sessionId: string,
    label: string,
    jobId?: string
  ) => {
    try {
      const mode = await api.openClaudeSessionSmart(
        projectPath,
        sessionId,
        jobId
      );
      if (mode === "attached") {
        onToast(`已接入原会话「${label}」（与 Agent View 实时同步）`, "success");
      } else if (mode === "restored_and_attached") {
        onToast(`已从隐身箱还原并接入「${label}」`, "success");
        onStealthChanged();
      } else {
        onToast(`已打开终端续聊「${label}」`, "success");
      }
    } catch (err) {
      onToast(`启动会话失败: ${String(err)}`, "error");
    }
  };

  return (
    <div className="space-y-5">
      {/* 1. Claude Session Activity & One-Click Continue */}
      <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
              <MessageSquare className="h-4 w-4 text-[var(--accent)]" />
              Claude 会话历史与指定续聊
            </h2>
            <p className="mt-0.5 text-xs text-[var(--text-muted)]">
              {data?.summary.lastActiveTs ? (
                <>
                  上次使用 Claude：
                  <strong className="text-[var(--text-primary)]">
                    {formatRelativeTime(data.summary.lastActiveTs)}
                  </strong>{" "}
                  · 本地记录 {data.summary.sessionCount} 个会话（点击任意一条可精确续聊）
                </>
              ) : (
                "尚未检测到本机该项目下的 Claude 会话记录"
              )}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() =>
                api
                  .openClaudeInitTerminal(projectPath)
                  .then(() =>
                    onToast("已在 Windows Terminal 打开新 Claude 对话", "success")
                  )
                  .catch((e) => onToast(`打开新对话失败: ${String(e)}`, "error"))
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/35 bg-emerald-500/10 px-3 py-2 text-xs font-medium text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
            >
              <Play className="h-3.5 w-3.5" />
              打开新对话
            </button>
            <button
              onClick={handleResumePicker}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
            >
              终端内挑选 (--resume)
            </button>
            <button
              onClick={handleContinueClaude}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-3.5 py-2 text-xs font-medium text-white shadow-xs hover:bg-[var(--accent-solid-hover)]"
            >
              <Play className="h-3.5 w-3.5" />
              续聊最新对话 (--continue)
            </button>
          </div>
        </div>

        {loading && !data ? (
          <div className="py-6 text-center text-xs text-[var(--text-muted)]">
            正在扫描本机会话记录...
          </div>
        ) : data && data.recentSessions.length > 0 ? (
          <div className="mt-4 divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]">
            {data.recentSessions.slice(0, 15).map((s) => {
              const shortId = s.sessionId.slice(0, 8);
              const label = s.sessionName || s.firstPrompt || shortId;
              const sidKey = s.sessionId.toLowerCase();
              const shortKey = shortId.toLowerCase();
              const visibleMatch = stealthOverview
                ? stealthLookup.visibleBySid.get(sidKey) ??
                  stealthLookup.visibleById.get(shortKey) ??
                  null
                : null;
              const hiddenMatch =
                !visibleMatch && stealthOverview
                  ? stealthLookup.hiddenBySid.get(sidKey) ??
                    stealthLookup.hiddenById.get(shortKey) ??
                    null
                  : null;
              const isDeletedCard =
                Boolean(stealthOverview) && !visibleMatch && !hiddenMatch;
              return (
                <div
                  key={s.sessionId}
                  className="flex items-center justify-between gap-3 px-3 py-2.5 text-xs transition hover:bg-[var(--surface-subtle)]/50"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      {s.sessionName ? (
                        <span className="truncate font-semibold text-[var(--text-primary)]">
                          {s.sessionName}
                        </span>
                      ) : (
                        <span className="truncate text-[var(--text-primary)]">
                          {s.firstPrompt || shortId}
                        </span>
                      )}
                      <span className="shrink-0 rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                        {shortId}
                      </span>
                      {visibleMatch && (
                        <span
                          className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                            visibleMatch.isLive
                              ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                              : visibleMatch.isUnread
                              ? "bg-rose-500/15 text-rose-600 dark:text-rose-300"
                              : "bg-[var(--accent-soft)] text-[var(--accent)]"
                          }`}
                        >
                          {visibleMatch.isLive
                            ? "运行中"
                            : visibleMatch.isUnread
                            ? "● 刚完成"
                            : "在 Agent View"}
                        </span>
                      )}
                      {hiddenMatch && (
                        <span className="shrink-0 rounded bg-violet-500/15 px-1.5 py-0.5 text-[10px] font-medium text-violet-700 dark:text-violet-300">
                          已隐身
                        </span>
                      )}
                      {isDeletedCard && (
                        <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                          卡片已删除
                        </span>
                      )}
                    </div>
                    {s.sessionName && s.firstPrompt && (
                      <div className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
                        {s.firstPrompt}
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="inline-flex items-center gap-1 font-mono text-[11px] text-[var(--text-muted)]">
                      <Clock className="h-3 w-3" />
                      {formatRelativeTime(s.modifiedTs)}
                    </span>
                    {hiddenMatch && (
                      <button
                        type="button"
                        disabled={restoringSessionId !== null}
                        onClick={async () => {
                          setRestoringSessionId(s.sessionId);
                          try {
                            const rep = await api.restoreAgentSessions(
                              [hiddenMatch.id],
                              null
                            );
                            if (rep.failed.length > 0) {
                              onToast(rep.failed.join("；"), "error");
                            } else {
                              onToast(`已取消隐身：${label}`, "success");
                              onStealthChanged();
                            }
                          } catch (err) {
                            onToast(`取消隐身失败: ${String(err)}`, "error");
                          } finally {
                            setRestoringSessionId(null);
                          }
                        }}
                        title="从隐身保险箱恢复该会话到 Agent View"
                        className="inline-flex items-center gap-1 rounded-md border border-violet-500/35 bg-violet-500/10 px-2 py-1 text-[11px] font-medium text-violet-700 hover:bg-violet-500/20 disabled:opacity-40 dark:text-violet-300"
                      >
                        <Eye className="h-3 w-3" />
                        {restoringSessionId === s.sessionId ? "恢复中..." : "取消隐身"}
                      </button>
                    )}
                    {isDeletedCard && s.filePath && (
                      <button
                        type="button"
                        disabled={restoringSessionId !== null}
                        onClick={async () => {
                          setRestoringSessionId(s.sessionId);
                          try {
                            const rep = await api.restoreDeletedAgentSessions(
                              [s.filePath],
                              false
                            );
                            if (rep.restored.length > 0) {
                              onToast(`已恢复到 Agent View：${label}`, "success");
                              onStealthChanged();
                            } else if (rep.skipped.length > 0) {
                              onToast(rep.message, "info");
                              onStealthChanged();
                            } else {
                              onToast(rep.message, "error");
                            }
                          } catch (err) {
                            onToast(`恢复卡片失败: ${String(err)}`, "error");
                          } finally {
                            setRestoringSessionId(null);
                          }
                        }}
                        title="此会话卡片已从 Agent View 删除，点击按原生格式重建卡片"
                        className="inline-flex items-center gap-1 rounded-md border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-[11px] font-medium text-amber-700 hover:bg-amber-500/20 disabled:opacity-40 dark:text-amber-300"
                      >
                        <RotateCcw className="h-3 w-3" />
                        {restoringSessionId === s.sessionId ? "恢复中..." : "恢复卡片"}
                      </button>
                    )}
                    {onRecordSessionProgress && (
                      <button
                        type="button"
                        data-testid={`record-progress-${s.sessionId}`}
                        onClick={() =>
                          onRecordSessionProgress({
                            sessionId: s.sessionId,
                            jobId: visibleMatch?.id ?? hiddenMatch?.id ?? null,
                            sessionName: s.sessionName || s.firstPrompt || shortId,
                            projectPath,
                            projectId,
                          })
                        }
                        title="零 Token 本地抽取本会话末条结论，一键记入项目进展日志"
                        className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 text-[11px] font-medium text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                      >
                        <FileText className="h-3 w-3" />
                        记入进展
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() =>
                        handleSmartOpenSession(
                          s.sessionId,
                          label,
                          visibleMatch?.id ?? hiddenMatch?.id
                        )
                      }
                      title={
                        visibleMatch
                          ? `执行 claude attach ${visibleMatch.id}（实时同步原 Agent View 卡片，不重复启动）`
                          : hiddenMatch
                          ? `自动还原隐身并执行 claude attach ${hiddenMatch.id}`
                          : `执行 claude --resume ${s.sessionId}`
                      }
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
                    >
                      <Play className="h-3 w-3" />
                      {visibleMatch?.isLive
                        ? "接入会话"
                        : visibleMatch
                        ? "唤醒卡片"
                        : hiddenMatch
                        ? "还原并接入"
                        : "终端续聊"}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        ) : (
          data?.summary.lastPromptPreview && (
            <div className="mt-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-xs text-[var(--text-secondary)]">
              最近提示：{data.summary.lastPromptPreview}
            </div>
          )
        )}
      </section>

      {/* 2. Memory + Planning Artifacts side by side */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        {/* Claude Project Memory */}
        <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
          <div className="mb-2.5 flex items-center justify-between">
            <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
              <Brain className="h-4 w-4 text-violet-500" />
              Claude 项目记忆（只读）
            </h2>
            <span className="font-mono text-[11px] text-[var(--text-muted)]">
              {data?.memoryFiles.length ?? 0} 个文件
            </span>
          </div>

          {data?.memoryDirSharedWarning && (
            <div className="mb-2.5 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-[11px] text-amber-700 dark:text-amber-300">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                注意：Claude Code 将相同长度的中文目录映射到了同一个 memory
                目录，以下记忆可能包含同字数中文项目的共用条目。
              </span>
            </div>
          )}

          {!data || data.memoryFiles.length === 0 ? (
            <p className="py-5 text-center text-xs text-[var(--text-muted)]">
              该项目尚未沉淀 Claude Memory 文件
            </p>
          ) : (
            <div className="space-y-1.5">
              {data.memoryFiles.map((mem) => (
                <div
                  key={mem.fullPath}
                  className="flex items-center justify-between rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-xs hover:border-violet-500/40"
                >
                  <button
                    onClick={() => openMemoryPreview(mem)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    <Brain className="h-3.5 w-3.5 shrink-0 text-violet-500" />
                    <span className="truncate font-mono text-[var(--text-primary)]">
                      {mem.name}
                    </span>
                  </button>
                  <div className="ml-2 flex shrink-0 items-center gap-2 text-[11px] text-[var(--text-muted)]">
                    <span>{formatRelativeTime(mem.modifiedTs)}</span>
                    <button
                      onClick={() =>
                        api
                          .openInEditor(mem.fullPath)
                          .catch((e) => onToast(String(e), "error"))
                      }
                      title="在编辑器中打开"
                      className="rounded p-1 hover:bg-[var(--surface-subtle)] hover:text-[var(--accent)]"
                    >
                      <Code2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Project Planning Artifacts */}
        <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
          <div className="mb-2.5 flex items-center justify-between">
            <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
              <FileText className="h-4 w-4 text-[var(--accent)]" />
              项目内规划文件（只读）
            </h2>
            <span className="font-mono text-[11px] text-[var(--text-muted)]">
              {planningArtifacts.length} 个文件
            </span>
          </div>

          {planningArtifacts.length === 0 ? (
            <p className="py-5 text-center text-xs text-[var(--text-muted)]">
              未探测到 AGENTS.md、CLAUDE.md、task_plan.md、progress.md、GLOSSARY.md 或
              openspec/ 文档
            </p>
          ) : (
            <div className="space-y-1.5">
              {planningArtifacts.map((art) => (
                <div
                  key={art.relativePath}
                  className="flex items-center justify-between rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-xs hover:border-[var(--accent-border)]"
                >
                  <button
                    onClick={() => openArtifactPreview(art)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                    <span className="truncate font-mono text-[var(--text-primary)]">
                      {art.relativePath}
                    </span>
                  </button>
                  <div className="ml-2 flex shrink-0 items-center gap-2 text-[11px] text-[var(--text-muted)]">
                    <span>{formatRelativeTime(art.modifiedTs)}</span>
                    <button
                      onClick={() =>
                        api
                          .openInEditor(art.fullPath)
                          .catch((e) => onToast(String(e), "error"))
                      }
                      title="在编辑器中打开原文件"
                      className="rounded p-1 hover:bg-[var(--surface-subtle)] hover:text-[var(--accent)]"
                    >
                      <Code2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>

      {/* Preview Modal */}
      {previewTitle && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-6 backdrop-blur-[2px]"
          onClick={() => setPreviewTitle(null)}
        >
          <div
            className="flex max-h-[82vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3">
              <div className="flex min-w-0 items-center gap-2">
                <FileText className="h-4 w-4 text-[var(--accent)]" />
                <span className="truncate font-mono text-sm font-medium text-[var(--text-primary)]">
                  {previewTitle}
                </span>
                <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                  只读预览
                </span>
              </div>
              <div className="flex items-center gap-2">
                <div className="inline-flex rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
                  <button
                    type="button"
                    data-testid="md-mode-rendered"
                    onClick={() => setPreviewMode("rendered")}
                    className={`rounded px-2 py-0.5 font-medium transition-colors ${
                      previewMode === "rendered"
                        ? "bg-[var(--surface-elevated)] text-[var(--text-primary)] shadow-sm"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    排版预览
                  </button>
                  <button
                    type="button"
                    data-testid="md-mode-raw"
                    onClick={() => setPreviewMode("raw")}
                    className={`rounded px-2 py-0.5 font-medium transition-colors ${
                      previewMode === "raw"
                        ? "bg-[var(--surface-elevated)] text-[var(--text-primary)] shadow-sm"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    源码
                  </button>
                </div>
                {previewFullPath && (
                  <button
                    onClick={() =>
                      api
                        .openInEditor(previewFullPath)
                        .catch((e) => onToast(String(e), "error"))
                    }
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] px-2.5 py-1 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--accent)]"
                  >
                    <Code2 className="h-3.5 w-3.5" />
                    在编辑器中打开
                  </button>
                )}
                <button
                  onClick={() => setPreviewTitle(null)}
                  className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>
            <div className="flex-1 overflow-y-auto p-5">
              {previewLoading ? (
                <div className="py-12 text-center text-xs text-[var(--text-muted)]">
                  正在读取文件...
                </div>
              ) : previewMode === "rendered" ? (
                <MarkdownPreview content={previewContent} />
              ) : (
                <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-[var(--text-primary)]">
                  {previewContent}
                </pre>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
