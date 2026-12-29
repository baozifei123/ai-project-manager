import {
  AlertTriangle,
  Archive,
  ArchiveRestore,
  ArrowLeftRight,
  ChevronRight,
  Copy,
  ExternalLink,
  FolderKanban,
  FolderOpen,
  GitBranch,
  Loader2,
  Plus,
  RefreshCw,
  Send,
  Sparkles,
  Star,
  StickyNote,
  Terminal,
  WifiOff,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, copyTextToClipboard } from "../../api";
import {
  archiveTreeNode,
  buildProgressTargetFromTreeNode,
  buildRelayTargetFromTreeNode,
  buildSubtaskPromptBrief,
  canArchiveTreeNode,
  canSendDirectOrcaReply,
  dispatchSubtaskFromTreeNode,
  findTreeNodeBookmark,
  focusAgentTreeNode,
  getTreeNodeSessionRawId,
  isSyntheticInlineSubagent,
  toggleTreeNodeBookmark,
  type TreeToastFn,
} from "../../lib/agentTreeActions";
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
  type BookmarkRecord,
  type LifecycleStage,
  type OrcaAgentTranscript,
  type ProjectView,
  type SessionSummaryExtract,
  type T3ThreadPreview,
} from "../../types";
import type { CrossEngineRelayTarget } from "../CrossEngineRelayModal";
import type { SessionProgressTarget } from "../SessionToProgressModal";

export const STATUS_VISUAL: Record<
  AgentTreeStatus,
  { label: string; dot: string; badge: string; pulse?: boolean }
> = {
  blocked: {
    label: "待介入",
    dot: "bg-[var(--tone-danger)]",
    badge:
      "border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] text-[var(--tone-danger)]",
    pulse: true,
  },
  running: {
    label: "运行中",
    dot: "bg-[var(--tone-ok)]",
    badge:
      "border-[var(--tone-ok-border)] bg-[var(--tone-ok-soft)] text-[var(--tone-ok)]",
    pulse: true,
  },
  failed: {
    label: "异常",
    dot: "bg-amber-500",
    badge:
      "border-amber-500/35 bg-amber-500/10 text-amber-600 dark:text-amber-400",
  },
  live: {
    label: "未读",
    dot: "bg-[var(--accent)]",
    badge:
      "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]",
  },
  idle: {
    label: "已完成",
    dot: "bg-[var(--text-muted)]/55",
    badge:
      "border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-[var(--text-muted)]",
  },
  archived: {
    label: "已归档",
    dot: "bg-[var(--text-muted)]/35",
    badge:
      "border-[var(--border-hairline)] bg-[var(--surface-subtle)] text-[var(--text-muted)]",
  },
};

export function EnginePill({
  engine,
  subEngine,
  compact = false,
}: {
  engine: AiEngine | null;
  subEngine?: string | null;
  compact?: boolean;
}) {
  if (!engine) return null;
  const sub =
    subEngine && subEngine !== engine
      ? subEngine === "antigravity"
        ? "AGY"
        : subEngine
      : null;
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded-md border font-mono leading-none font-medium ${ENGINE_NEUTRAL_PILL_CLASS} ${
        compact ? "px-1.5 py-0.5 text-[10px]" : "px-1.5 py-0.5 text-[10.5px]"
      }`}
    >
      <span
        className={`h-1.5 w-1.5 shrink-0 rounded-full ${ENGINE_DOT_CLASS[engine] ?? "bg-[var(--accent)]"}`}
      />
      <span>{sub ? `${engineShortTag(engine)}·${sub}` : engineShortTag(engine)}</span>
    </span>
  );
}

export function StatusPill({
  status,
  compact = false,
}: {
  status: AgentTreeStatus;
  compact?: boolean;
}) {
  const meta = STATUS_VISUAL[status] ?? STATUS_VISUAL.idle;
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded-md border leading-none font-semibold ${meta.badge} ${
        compact ? "px-1.5 py-0.5 text-[10px]" : "px-1.5 py-0.5 text-[10.5px]"
      }`}
    >
      <span
        className={`h-1.5 w-1.5 shrink-0 rounded-full ${meta.dot} ${
          meta.pulse ? "animate-pulse" : ""
        }`}
      />
      {meta.label}
    </span>
  );
}

export interface NodeDetailState {
  loading: boolean;
  error: string | null;
  orcaTranscript: OrcaAgentTranscript | null;
  t3Preview: T3ThreadPreview | null;
  summary: SessionSummaryExtract | null;
  reload: () => void;
}

export function useNodeDetailLoader(
  node: AgentTreeNode | null,
  t3HomeOverride?: string | null,
): NodeDetailState {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [orcaTranscript, setOrcaTranscript] = useState<OrcaAgentTranscript | null>(null);
  const [t3Preview, setT3Preview] = useState<T3ThreadPreview | null>(null);
  const [summary, setSummary] = useState<SessionSummaryExtract | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const reload = useCallback(() => setReloadNonce((n) => n + 1), []);

  useEffect(() => {
    let alive = true;
    setOrcaTranscript(null);
    setT3Preview(null);
    setSummary(null);
    setError(null);

    if (!node || (node.kind !== "agent" && node.kind !== "subagent")) {
      setLoading(false);
      return;
    }

    const run = async () => {
      if (node.engine === "orca" && node.orcaSessionId) {
        setLoading(true);
        try {
          const res = await api.readOrcaAgentMessages(node.orcaSessionId, 16);
          if (alive) setOrcaTranscript(res);
        } catch (e) {
          if (alive) setError(String(e));
        } finally {
          if (alive) setLoading(false);
        }
        return;
      }

      if (node.engine === "t3" && node.t3ThreadId) {
        setLoading(true);
        try {
          const res = await api.getT3ThreadPreview(node.t3ThreadId, t3HomeOverride ?? null, 12);
          if (alive) setT3Preview(res);
        } catch (e) {
          if (alive) setError(String(e));
        } finally {
          if (alive) setLoading(false);
        }
        return;
      }

      if (node.engine === "claude" && (node.rawSessionId || node.claudeJobId)) {
        setLoading(true);
        try {
          const res = await api.extractSessionSummary(
            node.rawSessionId ?? null,
            node.claudeJobId ?? null,
          );
          if (alive) setSummary(res);
        } catch (e) {
          if (alive) setError(String(e));
        } finally {
          if (alive) setLoading(false);
        }
        return;
      }

      if (node.engine === "codex" && node.rawSessionId) {
        setLoading(true);
        try {
          const res = await api.extractCodexSessionSummary(
            node.rawSessionId,
            node.codexRolloutPath ?? null,
          );
          if (alive) setSummary(res);
        } catch (e) {
          if (alive) setError(String(e));
        } finally {
          if (alive) setLoading(false);
        }
      }
    };

    void run();
    return () => {
      alive = false;
    };
  }, [node?.id, node?.engine, node?.orcaSessionId, node?.t3ThreadId, node?.rawSessionId, node?.claudeJobId, node?.codexRolloutPath, t3HomeOverride, reloadNonce]);

  return { loading, error, orcaTranscript, t3Preview, summary, reload };
}

const DISPATCH_ROLE_PRESETS = ["代码实现", "定向调研", "QA 验收", "代码审查"] as const;

export function SubtaskDispatchSlot({
  parentNode,
  enabledEngines,
  onDispatched,
  onCancel,
  onToast,
}: {
  parentNode: AgentTreeNode;
  enabledEngines: AiEngine[];
  onDispatched: () => void;
  onCancel?: () => void;
  onToast: TreeToastFn;
}) {
  const defaultEngine: AiEngine =
    parentNode.engine && enabledEngines.includes(parentNode.engine)
      ? parentNode.engine
      : enabledEngines[0] ?? "orca";
  const [targetEngine, setTargetEngine] = useState<AiEngine>(defaultEngine);
  const [roleLabel, setRoleLabel] = useState("代码实现");
  const [prompt, setPrompt] = useState("");
  const [useWorktree, setUseWorktree] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    setTargetEngine(defaultEngine);
  }, [defaultEngine, parentNode.id]);

  const hasWorkDir = Boolean(parentNode.worktreePath || parentNode.projectPath);

  const handleCopyBrief = async () => {
    if (!prompt.trim()) {
      onToast("请先输入子任务指令", "info");
      return;
    }
    const brief = buildSubtaskPromptBrief({
      parentNode,
      targetEngine,
      roleLabel,
      prompt,
      useWorktree,
    });
    try {
      await copyTextToClipboard(brief);
      onToast("已复制子任务派发简报到剪贴板", "success");
    } catch (e) {
      onToast(`复制失败: ${String(e)}`, "error");
    }
  };

  const handleLaunch = async () => {
    if (!prompt.trim()) {
      onToast("请先输入要派发的子任务指令", "info");
      return;
    }
    setSubmitting(true);
    try {
      const msg = await dispatchSubtaskFromTreeNode({
        parentNode,
        targetEngine,
        roleLabel,
        prompt,
        useWorktree,
      });
      setPrompt("");
      onToast(msg || "子任务已派发启动", "success");
      onDispatched();
    } catch (e) {
      onToast(`派发失败: ${String(e)}`, "error");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-2.5 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)]/35 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
          <Plus className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
          <span>派发子任务</span>
          <span className="rounded bg-[var(--surface-panel)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-muted)]">
            编排槽位
          </span>
        </div>
        {onCancel && (
          <button
            type="button"
            onClick={onCancel}
            className="rounded px-1.5 py-0.5 text-[11px] text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            返回指挥台
          </button>
        )}
      </div>

      <div className="truncate text-[11px] text-[var(--text-muted)]">
        挂载父节点：<span className="font-medium text-[var(--text-secondary)]">{parentNode.title}</span>
        {parentNode.branch ? ` · ${parentNode.branch}` : ""}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[11px] text-[var(--text-muted)]">执行引擎:</span>
        {enabledEngines.map((eng) => {
          const active = targetEngine === eng;
          return (
            <button
              key={eng}
              type="button"
              onClick={() => setTargetEngine(eng)}
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition ${
                active
                  ? "border-[var(--accent-border)] bg-[var(--surface-panel)] text-[var(--accent)] shadow-2xs"
                  : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:border-[var(--border-strong)]"
              }`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${ENGINE_DOT_CLASS[eng]}`} />
              {engineShortTag(eng)}
            </button>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[11px] text-[var(--text-muted)]">子代理角色:</span>
        {DISPATCH_ROLE_PRESETS.map((preset) => (
          <button
            key={preset}
            type="button"
            onClick={() => setRoleLabel(preset)}
            className={`rounded-md border px-1.5 py-0.5 text-[10.5px] transition ${
              roleLabel === preset
                ? "border-[var(--accent-border)] bg-[var(--surface-panel)] font-medium text-[var(--accent)]"
                : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            {preset}
          </button>
        ))}
        <input
          value={roleLabel}
          onChange={(e) => setRoleLabel(e.target.value)}
          placeholder="自定义角色"
          className="h-6 w-24 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 text-[11px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
        />
      </div>

      <textarea
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        rows={3}
        placeholder="输入要派发给子代理的具体任务目标、范围与验收标准…"
        className="w-full resize-none rounded-lg border border-[var(--border-strong)] bg-[var(--surface-panel)] px-2.5 py-2 text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)] focus:border-[var(--accent)]"
      />

      <div className="flex flex-wrap items-center justify-between gap-2">
        {(targetEngine === "claude" || targetEngine === "t3") ? (
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
            <input
              type="checkbox"
              checked={useWorktree}
              onChange={(e) => setUseWorktree(e.target.checked)}
              className="rounded border-[var(--border-strong)] accent-[var(--accent-solid)]"
            />
            隔离 Worktree 执行
          </label>
        ) : (
          <span className="text-[10.5px] text-[var(--text-muted)]">
            {hasWorkDir ? "将直接在当前工作目录派发后台执行" : "当前节点无本地路径，支持复制简报"}
          </span>
        )}

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => void handleCopyBrief()}
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--surface-panel)] px-2.5 text-[11px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <Copy className="h-3 w-3" />
            复制派发简报
          </button>
          <button
            type="button"
            disabled={submitting || !prompt.trim() || !hasWorkDir}
            onClick={() => void handleLaunch()}
            className="inline-flex h-7 items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-3 text-[11px] font-medium text-[var(--accent-solid-fg)] transition hover:bg-[var(--accent-solid-hover)] disabled:opacity-45"
          >
            {submitting ? (
              <Loader2 className="h-3 w-3 animate-spin" />
            ) : (
              <Send className="h-3 w-3" />
            )}
            启动子任务
          </button>
        </div>
      </div>
    </div>
  );
}

export interface SharedTreeCommandProps {
  projects: ProjectView[];
  enabledEngines: AiEngine[];
  orcaOnline: boolean;
  t3HomeOverride?: string | null;
  bookmarkIndex: Map<string, BookmarkRecord>;
  onBookmarksChanged?: () => void;
  onInspectProject?: (projectId: string) => void;
  onRecordSessionProgress?: (target: SessionProgressTarget) => void;
  onStartRelay?: (target: CrossEngineRelayTarget) => void;
  onRefreshTree: (force?: boolean) => void;
  onToast: TreeToastFn;
}

export function NodeCommandInspector({
  node,
  ancestry,
  mode,
  initialTab = "command",
  autoFocusReply = false,
  onSelectNode,
  onClose,
  dockToggle,
  projects,
  enabledEngines,
  orcaOnline,
  t3HomeOverride,
  bookmarkIndex,
  onBookmarksChanged,
  onInspectProject,
  onRecordSessionProgress,
  onStartRelay,
  onRefreshTree,
  onToast,
}: SharedTreeCommandProps & {
  node: AgentTreeNode;
  ancestry?: AgentTreeNode[];
  mode: "inline" | "column" | "dock";
  initialTab?: "command" | "dispatch";
  autoFocusReply?: boolean;
  onSelectNode?: (nodeId: string) => void;
  onClose?: () => void;
  dockToggle?: React.ReactNode;
}) {
  const detail = useNodeDetailLoader(node, t3HomeOverride);
  const [tab, setTab] = useState<"command" | "dispatch">(initialTab);
  const [replyText, setReplyText] = useState("");
  const [sendingReply, setSendingReply] = useState(false);
  const [focusing, setFocusing] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const replyInputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab, node.id]);

  useEffect(() => {
    setReplyText("");
  }, [node.id]);

  useEffect(() => {
    if (autoFocusReply && tab === "command") {
      window.requestAnimationFrame(() => replyInputRef.current?.focus());
    }
  }, [autoFocusReply, tab, node.id]);

  const bookmark = useMemo(() => findTreeNodeBookmark(bookmarkIndex, node), [bookmarkIndex, node]);
  const relayTarget = useMemo(
    () => buildRelayTargetFromTreeNode(node, projects, detail.summary?.summary ?? null),
    [node, projects, detail.summary?.summary],
  );
  const rawId = getTreeNodeSessionRawId(node);
  const isSessionNode = node.kind === "agent" || node.kind === "subagent";
  const isInlineSubagent = isSyntheticInlineSubagent(node);
  const parentSessionNode =
    ancestry && ancestry.length >= 2 ? ancestry[ancestry.length - 2] : null;
  const isOrcaChat =
    !isInlineSubagent &&
    node.engine === "orca" &&
    Boolean(node.orcaSessionId) &&
    node.orcaKind !== "terminal";
  const canSendOrcaReply = canSendDirectOrcaReply(node, orcaOnline);

  const stageMeta =
    node.projectStage && node.projectStage in STAGE_META
      ? STAGE_META[node.projectStage as LifecycleStage]
      : null;

  const handleFocus = async () => {
    setFocusing(true);
    try {
      await focusAgentTreeNode(node, {
        orcaOnline,
        t3HomeOverride,
        onInspectProject,
        onToast,
      });
    } finally {
      setFocusing(false);
    }
  };

  const handleRelay = async () => {
    if (relayTarget && onStartRelay) {
      onStartRelay(relayTarget);
      return;
    }
    const brief = [
      `[跨引擎接力 · 来源 ${node.engine ?? "unknown"}]`,
      `会话: ${node.title}`,
      node.worktreePath || node.projectPath ? `目录: ${node.worktreePath ?? node.projectPath}` : null,
      detail.summary?.summary || node.preview ? `摘要:\n${detail.summary?.summary || node.preview}` : null,
    ]
      .filter(Boolean)
      .join("\n");
    try {
      await copyTextToClipboard(brief);
      onToast("该节点未关联已纳管项目，已复制接力上下文到剪贴板", "info");
    } catch (e) {
      onToast(`复制接力上下文失败: ${String(e)}`, "error");
    }
  };

  const handleArchive = async () => {
    if (!canArchiveTreeNode(node)) return;
    setArchiving(true);
    try {
      await archiveTreeNode(node, onToast, () => onRefreshTree(true));
    } finally {
      setArchiving(false);
    }
  };

  const handleProgress = () => {
    if (!onRecordSessionProgress) return;
    const target = buildProgressTargetFromTreeNode(node, t3HomeOverride);
    if (target) onRecordSessionProgress(target);
  };

  const handleSendReply = async () => {
    const text = replyText.trim();
    if (isInlineSubagent) {
      onToast("内联子代理无独立会话通道，请先切换至父会话再发送回复", "info");
      return;
    }
    if (!text || !node.orcaSessionId || !canSendOrcaReply) return;
    setSendingReply(true);
    try {
      const res = await api.sendOrcaAgentMessage(node.orcaSessionId, text, false);
      if (res.ok) {
        setReplyText("");
        onToast("消息已发送到 Orca 会话", "success");
        detail.reload();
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

  const handleCopyId = async () => {
    const val = rawId || node.id;
    try {
      await copyTextToClipboard(val);
      onToast(`已复制标识：${val}`, "success");
    } catch (e) {
      onToast(`复制失败: ${String(e)}`, "error");
    }
  };

  const handleOpenFolder = async () => {
    const dir = node.worktreePath ?? node.projectPath;
    if (!dir) return;
    try {
      await api.openInExplorer(dir);
    } catch (e) {
      onToast(`打开目录失败: ${String(e)}`, "error");
    }
  };

  const messageMaxH =
    mode === "dock" ? "max-h-40" : mode === "inline" ? "max-h-56" : "max-h-none";

  return (
    <div
      className={`flex min-h-0 flex-col ${
        mode === "column" || mode === "dock" ? "h-full" : ""
      }`}
    >
      {/* Header + Breadcrumb (column & dock modes) */}
      {(mode === "column" || mode === "dock") && (
        <div className="shrink-0 border-b border-[var(--border-hairline)] px-3.5 py-2.5">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1 space-y-1">
              {ancestry && ancestry.length > 1 && (
                <div className="flex flex-wrap items-center gap-1 text-[10.5px] text-[var(--text-muted)]">
                  {ancestry.map((c, idx) => (
                    <span key={c.id} className="inline-flex min-w-0 items-center gap-1">
                      {idx > 0 && <ChevronRight className="h-3 w-3 shrink-0 opacity-50" />}
                      <button
                        type="button"
                        onClick={() => onSelectNode?.(c.id)}
                        className={`max-w-[130px] truncate rounded px-1 py-0.5 transition ${
                          idx === ancestry.length - 1
                            ? "font-medium text-[var(--text-primary)]"
                            : "hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        {c.title}
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <div className="flex flex-wrap items-center gap-1.5">
                <EnginePill engine={node.engine} subEngine={node.subEngine} compact />
                <StatusPill status={node.status} compact />
                {node.roleLabel && (
                  <span className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                    {node.roleLabel}
                  </span>
                )}
                {node.isOrphan && (
                  <span className="inline-flex items-center gap-1 rounded-md border border-[var(--tone-warn-border)] bg-[var(--tone-warn-soft)] px-1.5 py-0.5 text-[10px] text-[var(--tone-warn)]">
                    <AlertTriangle className="h-2.5 w-2.5" />
                    孤儿
                  </span>
                )}
                {node.updatedTs > 0 && (
                  <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                    {formatRelativeTime(node.updatedTs)}
                  </span>
                )}
              </div>
              <h3 className="break-words text-[13px] leading-snug font-semibold text-[var(--text-primary)]">
                {node.title}
              </h3>
            </div>
            {dockToggle}
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                className="rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                title="收起指挥坞 (Esc)"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>

          {/* Meta line */}
          {(node.branch || node.model || node.toolName || (node.tokensUsed ?? 0) > 0) && (
            <div className="mt-1.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[10.5px] text-[var(--text-muted)]">
              {node.toolName && (
                <span className="inline-flex items-center gap-1 rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent)]">
                  <Terminal className="h-2.5 w-2.5" />
                  {node.toolName}
                </span>
              )}
              {node.branch && (
                <span className="inline-flex items-center gap-1 font-mono">
                  <GitBranch className="h-3 w-3" />
                  {node.branch}
                </span>
              )}
              {node.model && <span className="font-mono">{node.model}</span>}
              {node.tokensUsed != null && node.tokensUsed > 0 && (
                <span className="font-mono">
                  {formatTokenCount(node.tokensUsed)}
                  {node.contextMaxTokens ? ` / ${formatTokenCount(node.contextMaxTokens)}` : " tok"}
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {/* Persistent Action Ribbon */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-[var(--border-hairline)] bg-[var(--surface-base)]/65 px-3.5 py-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            disabled={focusing}
            onClick={() => void handleFocus()}
            className="inline-flex h-6.5 items-center gap-1 rounded-md bg-[var(--accent-solid)] px-2.5 text-[11px] font-medium text-[var(--accent-solid-fg)] transition hover:bg-[var(--accent-solid-hover)] disabled:opacity-60"
          >
            {focusing ? <Loader2 className="h-3 w-3 animate-spin" /> : <ExternalLink className="h-3 w-3" />}
            {node.kind === "project" ? "打开项目" : node.kind === "worktree" ? "打开工作区" : "聚焦原窗口"}
          </button>

          {isSessionNode && (
            <button
              type="button"
              onClick={() => void handleRelay()}
              className="inline-flex h-6.5 items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--surface-panel)] px-2 text-[11px] font-medium text-[var(--text-primary)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
            >
              <ArrowLeftRight className="h-3 w-3" />
              接力
            </button>
          )}

          <button
            type="button"
            onClick={() => setTab((cur) => (cur === "dispatch" ? "command" : "dispatch"))}
            className={`inline-flex h-6.5 items-center gap-1 rounded-md border px-2 text-[11px] font-medium transition ${
              tab === "dispatch"
                ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                : "border-[var(--border-strong)] bg-[var(--surface-panel)] text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
            }`}
          >
            <Plus className="h-3 w-3" />
            派发子任务
          </button>

          {isSessionNode && onRecordSessionProgress && (
            <button
              type="button"
              onClick={handleProgress}
              className="inline-flex h-6.5 items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            >
              <Sparkles className="h-3 w-3" />
              记进展
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1">
          {isSessionNode && (
            <button
              type="button"
              onClick={() => void toggleTreeNodeBookmark(node, bookmarkIndex, onToast, onBookmarksChanged)}
              title={bookmark ? "取消收藏" : "加入本地收藏"}
              className={`inline-flex h-6.5 items-center gap-1 rounded-md border px-2 text-[11px] transition ${
                bookmark
                  ? "border-amber-500/40 bg-amber-500/12 font-medium text-amber-600 dark:text-amber-400"
                  : "border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-muted)] hover:border-amber-500/40 hover:text-amber-500"
              }`}
            >
              <Star className={`h-3 w-3 ${bookmark ? "fill-current" : ""}`} />
              <span>{bookmark ? "已收藏" : "收藏"}</span>
            </button>
          )}

          {canArchiveTreeNode(node) && (
            <button
              type="button"
              disabled={archiving}
              onClick={() => void handleArchive()}
              className="inline-flex h-6.5 items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--tone-warn-border)] hover:bg-[var(--tone-warn-soft)] hover:text-[var(--tone-warn)] disabled:opacity-45"
            >
              {node.status === "archived" ? (
                <ArchiveRestore className="h-3 w-3" />
              ) : (
                <Archive className="h-3 w-3" />
              )}
              {node.status === "archived" ? "恢复" : "归档"}
            </button>
          )}

          {(node.worktreePath || node.projectPath) && (
            <button
              type="button"
              onClick={() => void handleOpenFolder()}
              title={`在资源管理器打开：${node.worktreePath ?? node.projectPath}`}
              className="inline-flex h-6.5 w-6.5 items-center justify-center rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-muted)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
            >
              <FolderOpen className="h-3 w-3" />
            </button>
          )}

          <button
            type="button"
            onClick={() => void handleCopyId()}
            title="复制会话标识"
            className="inline-flex h-6.5 w-6.5 items-center justify-center rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-muted)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
          >
            <Copy className="h-3 w-3" />
          </button>
        </div>
      </div>

      {/* Main Content Area */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3.5 py-3">
        {tab === "dispatch" ? (
          <SubtaskDispatchSlot
            parentNode={node}
            enabledEngines={enabledEngines}
            onDispatched={() => {
              setTab("command");
              onRefreshTree(true);
            }}
            onCancel={() => setTab("command")}
            onToast={onToast}
          />
        ) : (
          <>
            {node.kind === "project" && (
              <div className="space-y-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/45 p-3">
                <div className="flex items-center justify-between">
                  <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-secondary)]">
                    <FolderKanban className="h-3.5 w-3.5 text-[var(--accent)]" />
                    项目焦点
                  </span>
                  {stageMeta && (
                    <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
                      <span className={`h-1.5 w-1.5 rounded-full ${stageMeta.dotClass}`} />
                      {stageMeta.label}
                    </span>
                  )}
                </div>
                <p className="text-xs leading-relaxed text-[var(--text-primary)]">
                  {node.projectFocus || "尚未设置当前焦点"}
                </p>
                {node.projectPath && (
                  <div className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                    {node.projectPath}
                  </div>
                )}
              </div>
            )}

            {node.kind === "worktree" && (
              <div className="space-y-1.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/45 p-3">
                <div className="text-[11px] font-medium text-[var(--text-muted)]">工作区路径</div>
                <div className="break-all font-mono text-[11px] text-[var(--text-primary)]">
                  {node.worktreePath || node.projectPath || "—"}
                </div>
              </div>
            )}

            {isSessionNode && (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-[var(--text-muted)]">
                    实时对话 / 进展摘要
                  </span>
                  <button
                    type="button"
                    onClick={detail.reload}
                    disabled={detail.loading}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                  >
                    <RefreshCw className={`h-3 w-3 ${detail.loading ? "animate-spin" : ""}`} />
                    刷新
                  </button>
                </div>

                {node.engine === "orca" && !orcaOnline && (
                  <div className="flex items-center gap-1.5 rounded-lg border border-[var(--tone-warn-border)] bg-[var(--tone-warn-soft)] px-2.5 py-1.5 text-[11px] text-[var(--tone-warn)]">
                    <WifiOff className="h-3.5 w-3.5 shrink-0" />
                    <span>Orca 当前离线，展示本地 ULTE 快照；上线后可直发回复。</span>
                  </div>
                )}

                {detail.loading ? (
                  <div className="space-y-2 py-1">
                    <div className="pm-skeleton h-3 w-4/5 rounded" />
                    <div className="pm-skeleton h-3 w-full rounded" />
                    <div className="pm-skeleton h-3 w-2/3 rounded" />
                  </div>
                ) : detail.orcaTranscript && detail.orcaTranscript.messages.length > 0 ? (
                  <div className={`space-y-2 overflow-y-auto pr-0.5 ${messageMaxH}`}>
                    {detail.orcaTranscript.messages.slice(-6).map((m, idx) => (
                      <div
                        key={idx}
                        className={`rounded-lg border px-2.5 py-2 text-xs leading-relaxed ${
                          m.role === "user"
                            ? "border-[var(--accent-border)] bg-[var(--accent-soft)]/45 text-[var(--text-primary)]"
                            : "border-[var(--border-hairline)] bg-[var(--surface-subtle)]/45 text-[var(--text-secondary)]"
                        }`}
                      >
                        <div className="mb-0.5 text-[10px] font-medium text-[var(--text-muted)]">
                          {m.role === "user" ? "用户" : "代理回复"}
                        </div>
                        <div className="max-h-28 overflow-y-auto whitespace-pre-wrap break-words">
                          {m.text}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : detail.t3Preview && detail.t3Preview.messages.length > 0 ? (
                  <div className={`space-y-2 overflow-y-auto pr-0.5 ${messageMaxH}`}>
                    {detail.t3Preview.messages.slice(-6).map((m) => (
                      <div
                        key={m.messageId}
                        className={`rounded-lg border px-2.5 py-2 text-xs leading-relaxed ${
                          m.role === "user"
                            ? "border-[var(--accent-border)] bg-[var(--accent-soft)]/45 text-[var(--text-primary)]"
                            : "border-[var(--border-hairline)] bg-[var(--surface-subtle)]/45 text-[var(--text-secondary)]"
                        }`}
                      >
                        <div className="mb-0.5 text-[10px] font-medium text-[var(--text-muted)]">
                          {m.role === "user" ? "用户" : "代理回复"}
                        </div>
                        <div className="max-h-28 overflow-y-auto whitespace-pre-wrap break-words">
                          {m.text}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : detail.summary && (detail.summary.summary || detail.summary.suggestedFocus) ? (
                  <div className="space-y-1.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/45 p-3 text-xs leading-relaxed text-[var(--text-secondary)]">
                    {detail.summary.suggestedFocus && (
                      <div className="font-medium text-[var(--text-primary)]">
                        最新焦点：{detail.summary.suggestedFocus}
                      </div>
                    )}
                    {detail.summary.summary && (
                      <p className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words">
                        {detail.summary.summary}
                      </p>
                    )}
                  </div>
                ) : detail.orcaTranscript?.fallbackExcerpt || node.preview ? (
                  <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/45 p-3 text-xs leading-relaxed text-[var(--text-secondary)]">
                    <p className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words">
                      {detail.orcaTranscript?.fallbackExcerpt || node.preview}
                    </p>
                  </div>
                ) : detail.error ? (
                  <div className="rounded-xl border border-dashed border-[var(--border-hairline)] p-3 text-xs text-[var(--text-muted)]">
                    暂无法加载实时对话：{detail.error}
                  </div>
                ) : (
                  <div className="rounded-xl border border-dashed border-[var(--border-hairline)] p-3 text-xs text-[var(--text-muted)]">
                    暂无最新对话摘录，可点击「聚焦原窗口」直达宿主终端。
                  </div>
                )}

                {bookmark && (bookmark.note || bookmark.tags.length > 0) && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    {bookmark.tags.map((t) => (
                      <span
                        key={t}
                        className="rounded border border-[var(--border-hairline)] bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]"
                      >
                        #{t}
                      </span>
                    ))}
                    {bookmark.note && (
                      <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
                        <StickyNote className="h-3 w-3" />
                        {bookmark.note}
                      </span>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Direct children quick jump */}
            {node.children.length > 0 && onSelectNode && mode !== "inline" && (
              <div className="space-y-1.5">
                <div className="text-[11px] font-medium text-[var(--text-muted)]">
                  下属血缘节点（{node.children.length}）
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {node.children.map((child) => {
                    const st = STATUS_VISUAL[child.status] ?? STATUS_VISUAL.idle;
                    return (
                      <button
                        key={child.id}
                        type="button"
                        onClick={() => onSelectNode(child.id)}
                        className="inline-flex max-w-[220px] items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-elevated)] px-2 py-1 text-[11px] text-[var(--text-primary)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                      >
                        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${st.dot}`} />
                        <span className="truncate">{child.title}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {/* Inline subagent guard notice (prevents accidentally messaging/archiving parent session) */}
      {isInlineSubagent && tab === "command" && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--border-hairline)] bg-[var(--surface-subtle)]/40 px-3.5 py-2 text-[11px] text-[var(--text-muted)]">
          <span>该节点为内联子代理（无独立会话通道），暂不可直接回复或归档。</span>
          {parentSessionNode && onSelectNode && (
            <button
              type="button"
              onClick={() => onSelectNode(parentSessionNode.id)}
              className="shrink-0 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent)] transition hover:bg-[var(--accent-soft-hover)]"
            >
              切至父会话
            </button>
          )}
        </div>
      )}

      {/* Orca Quick Reply Footer */}
      {isOrcaChat && tab === "command" && (
        <div className="shrink-0 border-t border-[var(--border-hairline)] bg-[var(--surface-subtle)]/35 px-3.5 py-2.5">
          <div className="flex items-end gap-2">
            <textarea
              ref={replyInputRef}
              value={replyText}
              disabled={!canSendOrcaReply}
              onChange={(e) => setReplyText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  void handleSendReply();
                }
              }}
              rows={mode === "dock" ? 1 : 2}
              placeholder={
                canSendOrcaReply
                  ? "快捷回复此 Orca 会话… (Ctrl+Enter 发送)"
                  : "Orca 离线，暂不可直发回复"
              }
              className="flex-1 resize-none rounded-lg border border-[var(--border-strong)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] disabled:opacity-55"
            />
            <button
              type="button"
              disabled={!canSendOrcaReply || sendingReply || !replyText.trim()}
              onClick={() => void handleSendReply()}
              className="inline-flex h-7.5 shrink-0 items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-3 text-xs font-medium text-[var(--accent-solid-fg)] transition hover:bg-[var(--accent-solid-hover)] disabled:opacity-45"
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
    </div>
  );
}
