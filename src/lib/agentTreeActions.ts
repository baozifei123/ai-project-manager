import { api } from "../api";
import { launchEngineBackground } from "./aiEngine";
import { runArchive } from "./archive";
import { sessionBookmarkKey } from "./bookmarks";
import { normalizeWinPathKey } from "./stealthUtils";
import type {
  AgentTreeNode,
  AiEngine,
  BookmarkRecord,
  ProjectView,
  UpsertBookmarkInput,
} from "../types";
import type { CrossEngineRelayTarget } from "../components/CrossEngineRelayModal";
import type { SessionProgressTarget } from "../components/SessionToProgressModal";

export type TreeToastFn = (
  msg: string,
  tone?: "info" | "success" | "error",
  action?: { label: string; onClick: () => void },
) => void;

export interface FocusTreeNodeOptions {
  orcaOnline: boolean;
  t3HomeOverride?: string | null;
  onInspectProject?: (projectId: string) => void;
  onToast: TreeToastFn;
}

/**
 * Shared action for jumping directly from any Agent Tree node to its native host
 * (Orca window, T3 Code thread, Claude/Codex/AGY terminal, Project detail, or Explorer folder).
 */
export async function focusAgentTreeNode(
  node: AgentTreeNode,
  opts: FocusTreeNodeOptions,
): Promise<void> {
  const { orcaOnline, t3HomeOverride, onInspectProject, onToast } = opts;

  try {
    if (node.kind === "project") {
      if (node.projectId && onInspectProject) {
        onInspectProject(node.projectId);
        return;
      }
      if (node.projectPath) {
        await api.openInExplorer(node.projectPath);
      }
      return;
    }

    if (node.kind === "worktree") {
      if (node.engine === "orca" && orcaOnline && (node.worktreeId || node.worktreePath)) {
        const res = await api.focusOrcaSession({
          worktreeId: node.worktreeId ?? null,
          worktreePath: node.worktreePath ?? null,
          workspaceKind: node.orcaWorkspaceKind ?? null,
          botName: node.botName ?? null,
          sessionTitle: node.title,
        });
        if (res.ok) {
          onToast(res.detail || "已聚焦到 Orca 工作区", "success");
          return;
        }
      }
      const dir = node.worktreePath ?? node.projectPath;
      if (dir) {
        await api.openInExplorer(dir);
      }
      return;
    }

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
    onToast(`跳转失败: ${String(e)}`, "error");
  }
}

export function getTreeNodeSessionRawId(node: AgentTreeNode): string | null {
  if (node.engine === "orca") return node.orcaSessionId ?? node.rawSessionId ?? null;
  if (node.engine === "t3") return node.t3ThreadId ?? node.rawSessionId ?? null;
  return node.rawSessionId ?? node.claudeJobId ?? null;
}

export function findTreeNodeBookmark(
  bookmarkIndex: Map<string, BookmarkRecord>,
  node: AgentTreeNode,
): BookmarkRecord | undefined {
  if (!node.engine) return undefined;
  const rawId = getTreeNodeSessionRawId(node);
  if (rawId) {
    const hit = bookmarkIndex.get(sessionBookmarkKey(node.engine, rawId));
    if (hit) return hit;
  }
  if (node.claudeJobId) {
    const hit = bookmarkIndex.get(sessionBookmarkKey(node.engine, node.claudeJobId));
    if (hit) return hit;
  }
  return undefined;
}

export function buildTreeNodeBookmarkInput(node: AgentTreeNode): UpsertBookmarkInput | null {
  if (!node.engine) return null;
  const rawId = getTreeNodeSessionRawId(node);
  if (!rawId) return null;
  return {
    entityKind: "session",
    entityKey: sessionBookmarkKey(node.engine, rawId),
    engine: node.engine,
    rawId,
    titleSnapshot: node.title || rawId,
    subtitleSnapshot: node.preview ?? node.subtitle ?? null,
    projectId: node.projectId ?? null,
    projectName: node.projectName ?? null,
    projectPath: node.projectPath ?? node.worktreePath ?? null,
    sourceUpdatedAt: node.updatedTs > 0 ? new Date(node.updatedTs * 1000).toISOString() : null,
  };
}

export async function toggleTreeNodeBookmark(
  node: AgentTreeNode,
  bookmarkIndex: Map<string, BookmarkRecord>,
  onToast: TreeToastFn,
  onBookmarksChanged?: () => void,
): Promise<boolean> {
  const existing = findTreeNodeBookmark(bookmarkIndex, node);
  try {
    if (existing) {
      await api.removeBookmark(existing.entityKind, existing.entityKey);
      onBookmarksChanged?.();
      onToast("已取消收藏", "info");
      return false;
    }
    const input = buildTreeNodeBookmarkInput(node);
    if (!input) {
      onToast("当前节点缺少会话标识，暂不支持收藏", "info");
      return false;
    }
    await api.upsertBookmark(input);
    onBookmarksChanged?.();
    onToast("已加入本地收藏（跨归档保留）", "success");
    return true;
  } catch (e) {
    onToast(`收藏操作失败: ${String(e)}`, "error");
    return Boolean(existing);
  }
}

/**
 * Synthetic inline subagent nodes (`orca-sub:`, `t3-sub:`, `claude-sub:`) do not own an
 * independent addressable session ID — they only inherit their parent's ID for preview/focus.
 * Direct messaging or archiving against them would silently target the parent session.
 */
export function isSyntheticInlineSubagent(node: Pick<AgentTreeNode, "id">): boolean {
  return (
    node.id.startsWith("orca-sub:") ||
    node.id.startsWith("t3-sub:") ||
    node.id.startsWith("claude-sub:")
  );
}

export function canSendDirectOrcaReply(
  node: Pick<AgentTreeNode, "id" | "engine" | "orcaSessionId" | "orcaKind">,
  orcaOnline: boolean,
): boolean {
  if (!orcaOnline) return false;
  if (isSyntheticInlineSubagent(node)) return false;
  return node.engine === "orca" && Boolean(node.orcaSessionId) && node.orcaKind !== "terminal";
}

export function canArchiveTreeNode(node: AgentTreeNode): boolean {
  if (node.kind !== "agent" && node.kind !== "subagent") return false;
  if (isSyntheticInlineSubagent(node)) return false;
  if (!node.engine) return false;
  if (node.status === "running") return false;
  return Boolean(getTreeNodeSessionRawId(node) || node.claudeJobId);
}

export async function archiveTreeNode(
  node: AgentTreeNode,
  onToast: TreeToastFn,
  onRefresh: () => void,
): Promise<boolean> {
  if (isSyntheticInlineSubagent(node)) {
    onToast("内联子代理无独立会话，请切换至父会话执行归档", "info");
    return false;
  }
  if (!node.engine) return false;
  const id = node.engine === "claude" ? node.claudeJobId || node.rawSessionId : getTreeNodeSessionRawId(node);
  if (!id) {
    onToast("当前节点无法定位归档 ID", "info");
    return false;
  }
  const archive = node.status !== "archived";
  const res = await runArchive(
    {
      archive,
      sessions: [{ engine: node.engine, id }],
      sessionsOnly: archive,
      exact: !archive ? true : undefined,
    },
    onToast,
    onRefresh,
  );
  return Boolean(res && res.sessions.length > 0);
}

export function resolveMatchedProject(
  node: AgentTreeNode,
  projects: readonly ProjectView[],
): ProjectView | null {
  if (node.projectId) {
    const byId = projects.find((p) => p.id === node.projectId);
    if (byId) return byId;
  }
  const path = node.projectPath ?? node.worktreePath;
  if (path) {
    const key = normalizeWinPathKey(path);
    const byPath = projects.find((p) => normalizeWinPathKey(p.path) === key);
    if (byPath) return byPath;
  }
  return null;
}

export function buildRelayTargetFromTreeNode(
  node: AgentTreeNode,
  projects: readonly ProjectView[],
  summaryFallback?: string | null,
): CrossEngineRelayTarget | null {
  if (!node.engine) return null;
  const project = resolveMatchedProject(node, projects);
  if (!project) return null;
  return {
    project,
    sourceEngine: node.engine,
    sourceSessionId: node.rawSessionId ?? node.orcaSessionId ?? null,
    sourceJobId: node.claudeJobId ?? null,
    sourceT3ThreadId: node.t3ThreadId ?? null,
    sourceSessionTitle: node.title,
    sourceCodexRolloutPath: node.codexRolloutPath ?? null,
    sourcePreviewFallback: summaryFallback ?? node.preview ?? null,
    isSourceRunning: node.status === "running" || node.status === "blocked",
  };
}

export function buildProgressTargetFromTreeNode(
  node: AgentTreeNode,
  t3HomeOverride?: string | null,
): SessionProgressTarget | null {
  if (!node.engine) return null;
  return {
    engine: node.engine,
    sessionId: node.rawSessionId ?? node.orcaSessionId ?? null,
    jobId: node.claudeJobId ?? null,
    t3ThreadId: node.t3ThreadId ?? null,
    t3HomeOverride: t3HomeOverride ?? null,
    codexRolloutPath: node.codexRolloutPath ?? null,
    sessionName: node.title,
    projectPath: node.projectPath ?? node.worktreePath ?? null,
    projectId: node.projectId ?? null,
    isRunning: node.status === "running" || node.status === "blocked",
  };
}

export interface SubtaskDispatchInput {
  parentNode: AgentTreeNode;
  targetEngine: AiEngine;
  roleLabel: string;
  prompt: string;
  useWorktree?: boolean;
}

export function buildSubtaskPromptBrief(input: SubtaskDispatchInput): string {
  const { parentNode, roleLabel, prompt } = input;
  const headerLines = [
    `[子任务派发 · 角色: ${roleLabel.trim() || "Worker"}]`,
    `来源节点: ${parentNode.title}`,
    parentNode.branch ? `分支: ${parentNode.branch}` : null,
    parentNode.toolName ? `父节点当前动作: ${parentNode.toolName}` : null,
  ].filter(Boolean);
  return `${headerLines.join(" | ")}\n\n${prompt.trim()}`;
}

export async function dispatchSubtaskFromTreeNode(
  input: SubtaskDispatchInput,
): Promise<string> {
  const targetPath = input.parentNode.worktreePath ?? input.parentNode.projectPath;
  if (!targetPath) {
    throw new Error("当前节点未关联本地工作目录，请先复制派发提示词手动执行");
  }
  const fullPrompt = buildSubtaskPromptBrief(input);
  const title = input.roleLabel.trim()
    ? `${input.roleLabel.trim()}: ${input.prompt.trim().slice(0, 32)}`
    : input.prompt.trim().slice(0, 40);
  return launchEngineBackground(
    input.targetEngine,
    targetPath,
    fullPrompt,
    Boolean(input.useWorktree),
    title,
    input.parentNode.branch ?? "HEAD",
  );
}
