import {
  AlertTriangle,
  ArrowLeftRight,
  ChevronRight,
  ExternalLink,
  FolderKanban,
  FolderOpen,
  GitBranch,
  Loader2,
  RefreshCw,
  Send,
  Sparkles,
  StickyNote,
  Terminal,
  WifiOff,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../../api";
import {
  ENGINE_DOT_CLASS,
  ENGINE_NEUTRAL_PILL_CLASS,
  engineShortTag,
} from "../../lib/aiEngine";
import { formatRelativeTime } from "../../lib/promptBundle";
import { formatTokenCount } from "../../lib/tokenHeatmap";
import {
  STAGE_META,
  type AgentTreeNode,
  type AgentTreeStatus,
  type AiEngine,
  type LifecycleStage,
  type OrcaAgentTranscript,
  type ProjectView,
  type SessionSummaryExtract,
  type T3ThreadPreview,
} from "../../types";
import type { CrossEngineRelayTarget } from "../CrossEngineRelayModal";
import type { SessionProgressTarget } from "../SessionToProgressModal";

const STATUS_META: Record<
  AgentTreeStatus,
  { label: string; dot: string; badge: string }
> = {
  blocked: {
    label: "待介入",
    dot: "bg-[var(--tone-danger)]",
    badge:
      "bg-[var(--tone-danger-soft)] text-[var(--tone-danger)] border-[var(--tone-danger-border)]",
  },
  running: {
    label: "运行中",
    dot: "bg-[var(--tone-ok)]",
    badge:
      "bg-[var(--tone-ok-soft)] text-[var(--tone-ok)] border-[var(--tone-ok-border)]",
  },
  failed: {
    label: "异常",
    dot: "bg-[var(--tone-danger)]",
    badge:
      "bg-[var(--tone-danger-soft)] text-[var(--tone-danger)] border-[var(--tone-danger-border)]",
  },
  live: {
    label: "未读 / 活跃",
    dot: "bg-[var(--accent)]",
    badge:
      "bg-[var(--accent-soft)] text-[var(--accent)] border-[var(--accent-border)]",
  },
  idle: {
    label: "已完成",
    dot: "bg-[var(--text-muted)]/60",
    badge:
      "bg-[var(--surface-subtle)] text-[var(--text-muted)] border-[var(--border-hairline)]",
  },
  archived: {
    label: "已归档",
    dot: "bg-[var(--text-muted)]/40",
    badge:
      "bg-[var(--surface-subtle)] text-[var(--text-muted)] border-[var(--border-hairline)]",
  },
};

export interface AgentTreeDetailDrawerProps {
  node: AgentTreeNode;
  ancestry: AgentTreeNode[];
  projects: ProjectView[];
  t3HomeOverride?: string | null;
  orcaOnline: boolean;
  onSelectNode: (nodeId: string) => void;
  onFocusProject?: (projectId: string | null) => void;
  onInspectProject?: (projectId: string) => void;
  onRecordSessionProgress?: (target: SessionProgressTarget) => void;
  onStartRelay?: (target: CrossEngineRelayTarget) => void;
  onRefreshTree: (force?: boolean) => void;
  onClose: () => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

export function AgentTreeDetailDrawer({
  node,
  ancestry,
  projects,
  t3HomeOverride,
  orcaOnline,
  onSelectNode,
  onFocusProject,
  onInspectProject,
  onRecordSessionProgress,
  onStartRelay,
  onRefreshTree,
  onClose,
  onToast,
}: AgentTreeDetailDrawerProps) {
  const [orcaTranscript, setOrcaTranscript] = useState<OrcaAgentTranscript | null>(null);
  const [t3Preview, setT3Preview] = useState<T3ThreadPreview | null>(null);
  const [summary, setSummary] = useState<SessionSummaryExtract | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [focusing, setFocusing] = useState(false);
  const [replyText, setReplyText] = useState("");
  const [sendingReply, setSendingReply] = useState(false);

  const matchedProject = useMemo(() => {
    if (!node.projectId) return null;
    return projects.find((p) => p.id === node.projectId) ?? null;
  }, [projects, node.projectId]);

  const loadNodeDetail = useCallback(async () => {
    setOrcaTranscript(null);
    setT3Preview(null);
    setSummary(null);
    setDetailError(null);
    if (node.kind !== "agent" && node.kind !== "subagent") return;

    if (node.engine === "orca" && node.orcaSessionId) {
      setLoadingDetail(true);
      try {
        const res = await api.readOrcaAgentMessages(node.orcaSessionId, 16);
        setOrcaTranscript(res);
      } catch (e) {
        setDetailError(String(e));
      } finally {
        setLoadingDetail(false);
      }
      return;
    }

    if (node.engine === "t3" && node.t3ThreadId) {
      setLoadingDetail(true);
      try {
        const res = await api.getT3ThreadPreview(
          node.t3ThreadId,
          t3HomeOverride ?? null,
          12,
        );
        setT3Preview(res);
      } catch (e) {
        setDetailError(String(e));
      } finally {
        setLoadingDetail(false);
      }
      return;
    }

    if (node.engine === "claude" && (node.rawSessionId || node.claudeJobId)) {
      setLoadingDetail(true);
      try {
        const res = await api.extractSessionSummary(
          node.rawSessionId ?? null,
          node.claudeJobId ?? null,
        );
        setSummary(res);
      } catch (e) {
        setDetailError(String(e));
      } finally {
        setLoadingDetail(false);
      }
      return;
    }

    if (node.engine === "codex" && node.rawSessionId) {
      setLoadingDetail(true);
      try {
        const res = await api.extractCodexSessionSummary(
          node.rawSessionId,
          node.codexRolloutPath ?? null,
        );
        setSummary(res);
      } catch (e) {
        setDetailError(String(e));
      } finally {
        setLoadingDetail(false);
      }
    }
  }, [node, t3HomeOverride]);

  useEffect(() => {
    setReplyText("");
    void loadNodeDetail();
  }, [loadNodeDetail]);

  const handleFocusOriginal = async () => {
    setFocusing(true);
    try {
      if (node.engine === "orca" && node.orcaSessionId) {
        if (!orcaOnline) {
          onToast("Orca 当前离线，暂无法聚焦原窗口", "info");
          return;
        }
        const res = await api.focusOrcaSession({
          orcaSessionId: node.orcaSessionId,
          kind: node.orcaKind ?? "chat",
          worktreeId: node.worktreeId ?? null,
          worktreePath: node.worktreePath ?? null,
          workspaceKind: node.orcaWorkspaceKind ?? null,
          botName: node.botName ?? null,
          terminalHandle: node.orcaTerminalHandle ?? null,
          sessionTitle: node.title,
        });
        if (res.ok) {
          onToast(res.detail || "已聚焦到 Orca 窗口", "success");
        } else {
          onToast(res.detail || "未能定位到 Orca 会话", "error");
        }
        return;
      }

      if (node.engine === "t3" && node.t3ThreadId) {
        await api.focusT3AppWindow(
          t3HomeOverride ?? null,
          node.worktreePath ?? node.projectPath ?? null,
          node.t3ThreadId,
        );
        onToast("已唤起 T3 Code 对应线程", "success");
        return;
      }

      const workDir = node.worktreePath ?? node.projectPath ?? "";
      if (node.engine === "claude" && node.rawSessionId) {
        await api.openClaudeResumeTerminal(workDir, node.rawSessionId);
        onToast("已在终端恢复 Claude 会话", "success");
        return;
      }
      if (node.engine === "codex" && node.rawSessionId) {
        await api.openCodexResumeTerminal(workDir, node.rawSessionId);
        onToast("已在终端恢复 Codex 会话", "success");
        return;
      }
      if (node.engine === "agy" && node.rawSessionId) {
        await api.openAgyResumeTerminal(workDir, node.rawSessionId);
        onToast("已在终端恢复 AGY 会话", "success");
        return;
      }
      if (workDir) {
        await api.openInExplorer(workDir);
      }
    } catch (e) {
      onToast(`打开失败: ${String(e)}`, "error");
    } finally {
      setFocusing(false);
    }
  };

  const handleOpenFolder = async (path: string | null) => {
    if (!path) return;
    try {
      await api.openInExplorer(path);
    } catch (e) {
      onToast(`打开目录失败: ${String(e)}`, "error");
    }
  };

  const handleSendOrcaReply = async () => {
    const text = replyText.trim();
    if (!text || !node.orcaSessionId) return;
    setSendingReply(true);
    try {
      const res = await api.sendOrcaAgentMessage(node.orcaSessionId, text, false);
      if (res.ok) {
        setReplyText("");
        onToast("消息已发送到 Orca 会话", "success");
        void loadNodeDetail();
        onRefreshTree(true);
      } else {
        onToast(res.detail || "发送失败", "error");
      }
    } catch (e) {
      onToast(`发送失败: ${String(e)}`, "error");
    } finally {
      setSendingReply(false);
    }
  };

  const handleTriggerProgress = () => {
    if (!onRecordSessionProgress || !node.engine) return;
    onRecordSessionProgress({
      engine: node.engine,
      sessionId: node.rawSessionId ?? node.orcaSessionId ?? null,
      jobId: node.claudeJobId ?? null,
      t3ThreadId: node.t3ThreadId ?? null,
      t3HomeOverride: t3HomeOverride ?? null,
      codexRolloutPath: node.codexRolloutPath ?? null,
      sessionName: node.title,
      projectPath: node.projectPath ?? node.worktreePath ?? null,
      projectId: node.projectId ?? null,
      isRunning: node.status === "running",
    });
  };

  const handleTriggerRelay = () => {
    if (!onStartRelay || !matchedProject || !node.engine) return;
    onStartRelay({
      project: matchedProject,
      sourceEngine: node.engine,
      sourceSessionId: node.rawSessionId ?? node.orcaSessionId ?? null,
      sourceJobId: node.claudeJobId ?? null,
      sourceT3ThreadId: node.t3ThreadId ?? null,
      sourceSessionTitle: node.title,
      sourceCodexRolloutPath: node.codexRolloutPath ?? null,
      sourcePreviewFallback: node.preview ?? summary?.summary ?? null,
      isSourceRunning: node.status === "running",
    });
  };

  const st = STATUS_META[node.status] ?? STATUS_META.idle;
  const stageMeta =
    node.projectStage && node.projectStage in STAGE_META
      ? STAGE_META[node.projectStage as LifecycleStage]
      : null;

  const canSendOrcaReply =
    node.engine === "orca" &&
    Boolean(node.orcaSessionId) &&
    orcaOnline &&
    node.orcaKind !== "terminal";

  return (
    <aside
      className="flex h-full w-[380px] shrink-0 flex-col border-l border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-[var(--shadow-popover)]"
      data-testid="agent-tree-detail-drawer"
    >
      {/* Breadcrumb bar */}
      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-3.5 py-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-1 text-[11px] text-[var(--text-muted)]">
          {ancestry.map((crumb, idx) => {
            const isLast = idx === ancestry.length - 1;
            return (
              <span key={crumb.id} className="flex min-w-0 items-center gap-1">
                {idx > 0 && <ChevronRight className="h-3 w-3 shrink-0 opacity-60" />}
                <button
                  type="button"
                  onClick={() => onSelectNode(crumb.id)}
                  className={`max-w-[110px] truncate rounded px-1 py-0.5 text-left transition ${
                    isLast
                      ? "font-medium text-[var(--text-primary)]"
                      : "hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                  }`}
                  title={crumb.title}
                >
                  {crumb.title}
                </button>
              </span>
            );
          })}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          title="关闭详情抽屉"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Scrollable body */}
      <div className="flex-1 space-y-4 overflow-y-auto px-4 py-3.5">
        {/* Header block */}
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {node.engine && (
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${ENGINE_NEUTRAL_PILL_CLASS}`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${ENGINE_DOT_CLASS[node.engine as AiEngine] ?? "bg-[var(--accent)]"}`}
                />
                {engineShortTag(node.engine as AiEngine)}
                {node.subEngine && node.subEngine !== node.engine ? ` · ${node.subEngine}` : ""}
              </span>
            )}
            {node.kind === "project" && stageMeta && (
              <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-hairline)] bg-[var(--surface-subtle)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)]">
                <span className={`h-1.5 w-1.5 rounded-full ${stageMeta.dotClass}`} />
                {stageMeta.label}
              </span>
            )}
            {node.kind === "worktree" && (
              <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-hairline)] bg-[var(--surface-subtle)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)]">
                <GitBranch className="h-3 w-3" />
                {node.isMainWorktree ? "主工作区" : "派生 Worktree"}
              </span>
            )}
            <span
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${st.badge}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${st.dot}`} />
              {st.label}
            </span>
            {node.roleLabel && (
              <span className="rounded-full border border-[var(--border-hairline)] bg-[var(--surface-subtle)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)]">
                {node.roleLabel}
              </span>
            )}
            {node.isOrphan && (
              <span
                className="inline-flex items-center gap-1 rounded-full border border-[var(--tone-warn-border)] bg-[var(--tone-warn-soft)] px-2 py-0.5 text-[11px] text-[var(--tone-warn)]"
                title="原始父会话已不存在，已自动挂回项目/工作区"
              >
                <AlertTriangle className="h-3 w-3" />
                孤儿子代理
              </span>
            )}
          </div>

          <h3 className="break-words text-sm font-semibold leading-snug text-[var(--text-primary)]">
            {node.title}
          </h3>

          {/* Meta row */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--text-muted)]">
            {node.updatedTs > 0 && (
              <span>更新于 {formatRelativeTime(new Date(node.updatedTs * 1000).toISOString())}</span>
            )}
            {node.branch && (
              <span className="inline-flex items-center gap-1 font-mono">
                <GitBranch className="h-3 w-3" />
                {node.branch}
              </span>
            )}
            {node.model && <span className="font-mono">{node.model}</span>}
            {node.tokensUsed != null && node.tokensUsed > 0 && (
              <span>
                {formatTokenCount(node.tokensUsed)}
                {node.contextMaxTokens ? ` / ${formatTokenCount(node.contextMaxTokens)}` : " tok"}
              </span>
            )}
          </div>

          {node.toolName && (
            <div className="inline-flex items-center gap-1.5 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-1 text-[11px] text-[var(--accent)]">
              <Terminal className="h-3 w-3" />
              <span className="truncate font-mono">{node.toolName}</span>
            </div>
          )}
        </div>

        {/* Action buttons */}
        <div className="flex flex-wrap items-center gap-1.5">
          {node.kind === "project" && (
            <>
              {node.projectId && onInspectProject && (
                <button
                  type="button"
                  onClick={() => onInspectProject(node.projectId!)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-2.5 py-1.5 text-xs font-medium text-[var(--accent-solid-fg)] transition hover:bg-[var(--accent-solid-hover)]"
                >
                  <FolderKanban className="h-3.5 w-3.5" />
                  打开项目详情
                </button>
              )}
              {onFocusProject && (
                <button
                  type="button"
                  onClick={() => onFocusProject(node.projectId ?? node.id)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--surface-elevated)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] transition hover:bg-[var(--surface-subtle)]"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  仅看本项目
                </button>
              )}
              {node.projectPath && (
                <button
                  type="button"
                  onClick={() => void handleOpenFolder(node.projectPath)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-elevated)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)]"
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  打开目录
                </button>
              )}
            </>
          )}

          {node.kind === "worktree" && (node.worktreePath || node.projectPath) && (
            <button
              type="button"
              onClick={() => void handleOpenFolder(node.worktreePath ?? node.projectPath)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-2.5 py-1.5 text-xs font-medium text-[var(--accent-solid-fg)] transition hover:bg-[var(--accent-solid-hover)]"
            >
              <FolderOpen className="h-3.5 w-3.5" />
              打开工作区目录
            </button>
          )}

          {(node.kind === "agent" || node.kind === "subagent") && (
            <>
              <button
                type="button"
                disabled={focusing}
                onClick={() => void handleFocusOriginal()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-2.5 py-1.5 text-xs font-medium text-[var(--accent-solid-fg)] transition hover:bg-[var(--accent-solid-hover)] disabled:opacity-60"
              >
                {focusing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <ExternalLink className="h-3.5 w-3.5" />
                )}
                聚焦原窗口
              </button>
              {onStartRelay && matchedProject && (
                <button
                  type="button"
                  onClick={handleTriggerRelay}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-strong)] bg-[var(--surface-elevated)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] transition hover:bg-[var(--surface-subtle)]"
                >
                  <ArrowLeftRight className="h-3.5 w-3.5" />
                  跨引擎接力
                </button>
              )}
              {onRecordSessionProgress && (
                <button
                  type="button"
                  onClick={handleTriggerProgress}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-elevated)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)]"
                >
                  <StickyNote className="h-3.5 w-3.5" />
                  沉淀进度
                </button>
              )}
            </>
          )}
        </div>

        {/* Project-specific focus & summary */}
        {node.kind === "project" && (
          <div className="space-y-2.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/50 p-3">
            <div className="text-[11px] font-medium text-[var(--text-muted)]">当前焦点</div>
            <p className="text-xs leading-relaxed text-[var(--text-primary)]">
              {node.projectFocus || "尚未设置当前焦点"}
            </p>
            <div className="grid grid-cols-3 gap-2 pt-1 text-center">
              <div className="rounded-lg bg-[var(--surface-panel)] px-2 py-1.5">
                <div className="text-xs font-semibold text-[var(--tone-ok)]">
                  {node.descendantRunning}
                </div>
                <div className="text-[10px] text-[var(--text-muted)]">运行中</div>
              </div>
              <div className="rounded-lg bg-[var(--surface-panel)] px-2 py-1.5">
                <div className="text-xs font-semibold text-[var(--tone-danger)]">
                  {node.descendantBlocked}
                </div>
                <div className="text-[10px] text-[var(--text-muted)]">待介入</div>
              </div>
              <div className="rounded-lg bg-[var(--surface-panel)] px-2 py-1.5">
                <div className="text-xs font-semibold text-[var(--text-primary)]">
                  {node.descendantTotal}
                </div>
                <div className="text-[10px] text-[var(--text-muted)]">活跃节点</div>
              </div>
            </div>
            {node.projectPath && (
              <div className="truncate font-mono text-[10px] text-[var(--text-muted)]" title={node.projectPath}>
                {node.projectPath}
              </div>
            )}
          </div>
        )}

        {/* Worktree path block */}
        {node.kind === "worktree" && (
          <div className="space-y-1.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/50 p-3 text-xs">
            <div className="text-[11px] font-medium text-[var(--text-muted)]">工作区路径</div>
            <div className="break-all font-mono text-[11px] text-[var(--text-primary)]">
              {node.worktreePath || node.projectPath || "—"}
            </div>
          </div>
        )}

        {/* Conversation / Summary preview for Agent & Subagent */}
        {(node.kind === "agent" || node.kind === "subagent") && (
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-medium text-[var(--text-muted)]">
                最近进展 / 对话预览
              </span>
              <button
                type="button"
                onClick={() => void loadNodeDetail()}
                disabled={loadingDetail}
                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              >
                <RefreshCw className={`h-3 w-3 ${loadingDetail ? "animate-spin" : ""}`} />
                刷新
              </button>
            </div>

            {node.engine === "orca" && !orcaOnline && (
              <div className="flex items-center gap-1.5 rounded-lg border border-[var(--tone-warn-border)] bg-[var(--tone-warn-soft)] px-2.5 py-1.5 text-[11px] text-[var(--tone-warn)]">
                <WifiOff className="h-3.5 w-3.5 shrink-0" />
                <span>Orca 当前离线，以下为本地 ULTE 离线快照。</span>
              </div>
            )}

            {loadingDetail ? (
              <div className="flex items-center gap-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/40 p-3 text-xs text-[var(--text-muted)]">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                正在加载最近对话与摘要…
              </div>
            ) : detailError ? (
              <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/40 p-3 text-xs text-[var(--text-secondary)]">
                {node.preview ? (
                  <p className="whitespace-pre-wrap leading-relaxed">{node.preview}</p>
                ) : (
                  <p className="text-[var(--text-muted)]">暂无法读取详细记录：{detailError}</p>
                )}
              </div>
            ) : orcaTranscript && orcaTranscript.messages.length > 0 ? (
              <div className="space-y-2">
                {orcaTranscript.messages.slice(-6).map((m, idx) => (
                  <div
                    key={idx}
                    className={`rounded-xl border px-3 py-2 text-xs leading-relaxed ${
                      m.role === "user"
                        ? "border-[var(--accent-border)] bg-[var(--accent-soft)]/50 text-[var(--text-primary)]"
                        : "border-[var(--border-hairline)] bg-[var(--surface-subtle)]/50 text-[var(--text-secondary)]"
                    }`}
                  >
                    <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-[var(--text-muted)]">
                      {m.role === "user" ? "用户" : "助手"}
                    </div>
                    <div className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words">
                      {m.text}
                    </div>
                  </div>
                ))}
              </div>
            ) : t3Preview && t3Preview.messages.length > 0 ? (
              <div className="space-y-2">
                {t3Preview.messages.slice(-6).map((m) => (
                  <div
                    key={m.messageId}
                    className={`rounded-xl border px-3 py-2 text-xs leading-relaxed ${
                      m.role === "user"
                        ? "border-[var(--accent-border)] bg-[var(--accent-soft)]/50 text-[var(--text-primary)]"
                        : "border-[var(--border-hairline)] bg-[var(--surface-subtle)]/50 text-[var(--text-secondary)]"
                    }`}
                  >
                    <div className="mb-1 text-[10px] font-medium uppercase tracking-wide text-[var(--text-muted)]">
                      {m.role === "user" ? "用户" : "助手"}
                    </div>
                    <div className="max-h-36 overflow-y-auto whitespace-pre-wrap break-words">
                      {m.text}
                    </div>
                  </div>
                ))}
              </div>
            ) : summary && (summary.summary || summary.suggestedFocus) ? (
              <div className="space-y-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/50 p-3 text-xs leading-relaxed text-[var(--text-secondary)]">
                {summary.suggestedFocus && (
                  <div className="font-medium text-[var(--text-primary)]">
                    焦点：{summary.suggestedFocus}
                  </div>
                )}
                {summary.summary && (
                  <p className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words">
                    {summary.summary}
                  </p>
                )}
              </div>
            ) : orcaTranscript?.fallbackExcerpt || node.preview ? (
              <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/50 p-3 text-xs leading-relaxed text-[var(--text-secondary)]">
                <p className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words">
                  {orcaTranscript?.fallbackExcerpt || node.preview}
                </p>
              </div>
            ) : (
              <div className="rounded-xl border border-dashed border-[var(--border-hairline)] p-3 text-xs text-[var(--text-muted)]">
                暂无可预览的回复摘要。
              </div>
            )}
          </div>
        )}

        {/* Direct children list */}
        {node.children.length > 0 && (
          <div className="space-y-1.5">
            <div className="text-[11px] font-medium text-[var(--text-muted)]">
              下属节点（{node.children.length}）
            </div>
            <div className="space-y-1">
              {node.children.map((child) => {
                const cst = STATUS_META[child.status] ?? STATUS_META.idle;
                return (
                  <button
                    key={child.id}
                    type="button"
                    onClick={() => onSelectNode(child.id)}
                    className="flex w-full items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-elevated)] px-2.5 py-2 text-left transition hover:border-[var(--border-strong)] hover:bg-[var(--row-hover)]"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className={`h-2 w-2 shrink-0 rounded-full ${cst.dot}`} />
                      <div className="min-w-0">
                        <div className="truncate text-xs font-medium text-[var(--text-primary)]">
                          {child.title}
                        </div>
                        <div className="truncate text-[10px] text-[var(--text-muted)]">
                          {child.engine ? engineShortTag(child.engine) : child.kind}
                          {child.roleLabel ? ` · ${child.roleLabel}` : ""}
                          {child.children.length > 0 ? ` · ${child.children.length} 子节点` : ""}
                        </div>
                      </div>
                    </div>
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* Quick Orca reply footer */}
      {canSendOrcaReply && (
        <div className="border-t border-[var(--border-hairline)] bg-[var(--surface-subtle)]/40 p-3">
          <div className="flex items-end gap-2">
            <textarea
              value={replyText}
              onChange={(e) => setReplyText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  void handleSendOrcaReply();
                }
              }}
              rows={2}
              placeholder="快捷回复此 Orca 会话… (Ctrl+Enter 发送)"
              className="flex-1 resize-none rounded-lg border border-[var(--border-strong)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)] focus:border-[var(--accent)]"
            />
            <button
              type="button"
              disabled={sendingReply || !replyText.trim()}
              onClick={() => void handleSendOrcaReply()}
              className="inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-3 text-xs font-medium text-[var(--accent-solid-fg)] transition hover:bg-[var(--accent-solid-hover)] disabled:opacity-50"
            >
              {sendingReply ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Send className="h-3.5 w-3.5" />
              )}
              发送
            </button>
          </div>
        </div>
      )}
    </aside>
  );
}
