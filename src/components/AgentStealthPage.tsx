import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  FolderLock,
  FolderOpen,
  Layers,
  Pin,
  RefreshCw,
  RotateCcw,
  Search,
  Shield,
  ShieldCheck,
  Terminal,
} from "lucide-react";
import { useMemo, useState } from "react";
import { api } from "../api";
import { formatRelativeTime } from "../lib/promptBundle";
import { cwdMatchesProject, normalizeWinPathKey } from "../lib/stealthUtils";
import {
  projectTitle,
  type AgentSessionEntry,
  type AgentStealthOverview,
  type HiddenAgentEntry,
  type ProjectView,
} from "../types";
import type { ConfirmState } from "./ConfirmModal";

type StealthViewMode = "projects" | "sessions";
type VisibleFilter = "active_pinned" | "live" | "protected" | "all";
type ProjectFilter = "has_agents" | "hidden" | "protected" | "all";

function stateBadge(entry: AgentSessionEntry): {
  label: string;
  className: string;
  pulse?: boolean;
} {
  if (entry.isLive && entry.state === "working") {
    return {
      label: "运行中 · 活",
      className:
        "border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
      pulse: true,
    };
  }
  if (entry.isLive && entry.state === "blocked") {
    return {
      label: "等待中 · 活",
      className:
        "border-amber-500/35 bg-amber-500/12 text-amber-700 dark:text-amber-300",
    };
  }
  if (entry.isLive) {
    return {
      label: "空闲常驻 · 活",
      className:
        "border-sky-500/35 bg-sky-500/12 text-sky-700 dark:text-sky-300",
    };
  }
  if (entry.state === "blocked") {
    return {
      label: "等待中",
      className:
        "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
    };
  }
  if (entry.state === "stopped") {
    return {
      label: "已停止",
      className:
        "border-slate-400/30 bg-slate-500/10 text-slate-600 dark:text-slate-300",
    };
  }
  return {
    label: "已完成",
    className:
      "border-zinc-400/25 bg-zinc-500/10 text-zinc-600 dark:text-zinc-400",
  };
}

interface ProjectGroup {
  key: string;
  path: string;
  title: string;
  fromManager: boolean;
  isProtected: boolean;
  visible: AgentSessionEntry[];
  hidden: HiddenAgentEntry[];
  liveCount: number;
  workingLiveCount: number;
}

export function AgentStealthPage({
  projects,
  overview,
  loading,
  onReloadOverview,
  onConfirm,
  onToast,
}: {
  projects: ProjectView[];
  overview: AgentStealthOverview | null;
  loading: boolean;
  onReloadOverview: (silent?: boolean) => Promise<void>;
  onConfirm: (cfg: ConfirmState) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<StealthViewMode>("projects");
  const [projectFilter, setProjectFilter] =
    useState<ProjectFilter>("has_agents");
  const [visibleFilter, setVisibleFilter] =
    useState<VisibleFilter>("active_pinned");
  const [query, setQuery] = useState("");
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(
    new Set()
  );
  const [showAllHistoryInProject, setShowAllHistoryInProject] = useState<
    Set<string>
  >(new Set());
  const [lastSkippedMsg, setLastSkippedMsg] = useState<string | null>(null);

  const toggleExpandProject = (key: string) => {
    setExpandedProjects((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleGlobalToggle = async () => {
    setBusyId("__global__");
    setLastSkippedMsg(null);
    try {
      const rep = await api.toggleGlobalAgentStealth();
      if (rep.skippedWorking.length > 0) {
        const names = rep.skippedWorking
          .map((s) => s.name || s.id)
          .join("、");
        setLastSkippedMsg(
          `以下 ${rep.skippedWorking.length} 条会话正处于运行中（working），已按安全策略自动跳过：${names}。如需强制中止隐身，请展开对应项目单独点击「隐身」并确认。`
        );
      }
      onToast(rep.message, rep.failed.length > 0 ? "error" : "success");
      await onReloadOverview(true);
    } catch (err) {
      onToast(String(err), "error");
    } finally {
      setBusyId(null);
    }
  };

  const executeHideProject = async (
    group: ProjectGroup,
    forceWorking: boolean
  ) => {
    setBusyId(`proj:${group.key}`);
    setLastSkippedMsg(null);
    try {
      const rep = await api.hideProjectAgentSessions(group.path, forceWorking);
      if (rep.skippedWorking.length > 0) {
        const names = rep.skippedWorking
          .map((s) => s.name || s.id)
          .join("、");
        setLastSkippedMsg(
          `项目「${group.title}」中有 ${rep.skippedWorking.length} 条运行中（working）会话已自动跳过：${names}。`
        );
      }
      if (rep.failed.length > 0) {
        onToast(rep.failed.join("；"), "error");
      } else {
        onToast(`【${group.title}】${rep.message}`, "success");
      }
      await onReloadOverview(true);
    } catch (err) {
      onToast(`隐身项目失败: ${String(err)}`, "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleHideProject = (group: ProjectGroup) => {
    const nonWorkingCount = group.visible.length - group.workingLiveCount;
    if (group.workingLiveCount > 0 && nonWorkingCount === 0) {
      // Every visible session in this project is actively working -> ask confirmation
      onConfirm({
        title: `强制中止并隐身「${group.title}」`,
        description: `该项目当前仅有 ${group.workingLiveCount} 条正在运行中（working）的会话。\n\n确认要强制中止其后台进程并全部移入隐身保险箱吗？（~/.claude/projects/ 对话记录完好保留）`,
        confirmLabel: "确认强停并隐身",
        danger: true,
        onConfirm: async () => {
          await executeHideProject(group, true);
        },
      });
      return;
    }
    executeHideProject(group, false);
  };

  const handleRestoreProject = async (group: ProjectGroup) => {
    setBusyId(`proj:${group.key}`);
    try {
      const rep = await api.restoreProjectAgentSessions(group.path, null);
      if (rep.failed.length > 0) {
        onToast(rep.failed.join("；"), "error");
      } else {
        onToast(`【${group.title}】${rep.message}`, "success");
      }
      await onReloadOverview(true);
    } catch (err) {
      onToast(`恢复项目失败: ${String(err)}`, "error");
    } finally {
      setBusyId(null);
    }
  };

  const executeHideSingle = async (
    entry: AgentSessionEntry,
    forceWorking: boolean
  ) => {
    setBusyId(entry.id);
    try {
      const rep = await api.hideAgentSessions([entry.id], forceWorking);
      if (rep.failed.length > 0) {
        onToast(rep.failed.join("；"), "error");
      } else {
        onToast(rep.message, "success");
      }
      await onReloadOverview(true);
    } catch (err) {
      onToast(`隐身失败: ${String(err)}`, "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleHideSingle = (entry: AgentSessionEntry) => {
    if (entry.isLive && entry.state === "working") {
      onConfirm({
        title: "强制中止并隐身运行中的会话",
        description: `会话「${entry.name || entry.id}」当前正处于运行中（working），可能正在写入文件或执行命令。\n\n确认要立即中止其后台进程并移入隐身保险箱吗？（对话历史记录保留在 ~/.claude/projects/ 中不会丢失）`,
        confirmLabel: "确认强停并隐身",
        danger: true,
        onConfirm: async () => {
          await executeHideSingle(entry, true);
        },
      });
      return;
    }
    executeHideSingle(entry, false);
  };

  const handleRestore = async (
    ids: string[],
    resumeEntry?: HiddenAgentEntry
  ) => {
    if (ids.length === 0) return;
    setBusyId(ids.length === 1 ? ids[0] : "__restore_all__");
    try {
      const rep = await api.restoreAgentSessions(ids, null);
      if (rep.failed.length > 0) {
        onToast(rep.failed.join("；"), "error");
      } else {
        onToast(rep.message, "success");
      }
      await onReloadOverview(true);
      if (
        resumeEntry &&
        rep.succeeded.includes(resumeEntry.id) &&
        resumeEntry.cwd &&
        resumeEntry.sessionId
      ) {
        await api
          .openClaudeResumeTerminal(resumeEntry.cwd, resumeEntry.sessionId)
          .catch((e) => onToast(`打开续聊终端失败: ${String(e)}`, "error"));
      }
    } catch (err) {
      onToast(`恢复失败: ${String(err)}`, "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleTogglePinOnRestore = async (checked: boolean) => {
    try {
      await api.updateAgentStealthConfig({ pinOnRestore: checked });
      await onReloadOverview(true);
      onToast(
        checked
          ? "已开启：恢复时智能置顶（原活进程/等待中/原置顶自动置顶）"
          : "已关闭：恢复后仅还原原本的置顶状态",
        "info"
      );
    } catch (err) {
      onToast(`更新设置失败: ${String(err)}`, "error");
    }
  };

  const handleToggleProtectSession = async (sessionId: string) => {
    if (!overview) return;
    const exists = overview.protectedSessionIds.includes(sessionId);
    const next = exists
      ? overview.protectedSessionIds.filter((x) => x !== sessionId)
      : [...overview.protectedSessionIds, sessionId];
    try {
      await api.updateAgentStealthConfig({ protectedSessionIds: next });
      await onReloadOverview(true);
      onToast(
        exists ? "已从一键隐身保护名单移出" : "已加入一键隐身保护名单",
        "info"
      );
    } catch (err) {
      onToast(`更新保护名单失败: ${String(err)}`, "error");
    }
  };

  const handleToggleProtectProject = async (dirPath: string) => {
    if (!overview) return;
    const targetKey = normalizeWinPathKey(dirPath);
    const exists = overview.protectedProjectPaths.some(
      (p) => normalizeWinPathKey(p) === targetKey
    );
    const next = exists
      ? overview.protectedProjectPaths.filter(
          (p) => normalizeWinPathKey(p) !== targetKey
        )
      : [...overview.protectedProjectPaths, dirPath];
    try {
      await api.updateAgentStealthConfig({ protectedProjectPaths: next });
      await onReloadOverview(true);
      onToast(
        exists ? "已取消该项目的隐身保护" : "已将该项目的全部会话纳入一键保护名单",
        "info"
      );
    } catch (err) {
      onToast(`更新项目保护名单失败: ${String(err)}`, "error");
    }
  };

  // Build project groups combining manager projects + Agent View / vault cwds (including subdirectory attribution to manager project)
  const allProjectGroups = useMemo<ProjectGroup[]>(() => {
    const protectedKeys = new Set(
      (overview?.protectedProjectPaths ?? []).map(normalizeWinPathKey)
    );
    const map = new Map<string, ProjectGroup>();

    // 1. Seed with managed projects first (so subdirectories roll up into their parent project cleanly)
    const managerProjects = [...projects].sort(
      (a, b) => b.path.length - a.path.length
    );
    for (const p of projects) {
      const key = normalizeWinPathKey(p.path);
      map.set(key, {
        key,
        path: p.path,
        title: projectTitle(p),
        fromManager: true,
        isProtected: protectedKeys.has(key),
        visible: [],
        hidden: [],
        liveCount: 0,
        workingLiveCount: 0,
      });
    }

    // 2. Ensure explicitly protected non-managed directories appear
    for (const p of overview?.protectedProjectPaths ?? []) {
      const key = normalizeWinPathKey(p);
      if (!map.has(key)) {
        const leaf = p.split(/[\\/]/).filter(Boolean).pop() ?? p;
        map.set(key, {
          key,
          path: p,
          title: leaf,
          fromManager: false,
          isProtected: true,
          visible: [],
          hidden: [],
          liveCount: 0,
          workingLiveCount: 0,
        });
      }
    }

    const resolveGroup = (cwd: string | null): ProjectGroup => {
      if (!cwd) {
        const unkKey = "__unknown__";
        let g = map.get(unkKey);
        if (!g) {
          g = {
            key: unkKey,
            path: "",
            title: "未记录目录的会话",
            fromManager: false,
            isProtected: false,
            visible: [],
            hidden: [],
            liveCount: 0,
            workingLiveCount: 0,
          };
          map.set(unkKey, g);
        }
        return g;
      }
      // First try exact key
      const exactKey = normalizeWinPathKey(cwd);
      const exact = map.get(exactKey);
      if (exact) return exact;
      // Then check if cwd is a subdirectory of a managed project
      const parent = managerProjects.find((mp) =>
        cwdMatchesProject(cwd, mp.path)
      );
      if (parent) {
        return map.get(normalizeWinPathKey(parent.path))!;
      }
      // Otherwise create a standalone Agent-history directory group
      const leaf = cwd.split(/[\\/]/).filter(Boolean).pop() ?? cwd;
      const g: ProjectGroup = {
        key: exactKey,
        path: cwd,
        title: leaf,
        fromManager: false,
        isProtected: protectedKeys.has(exactKey),
        visible: [],
        hidden: [],
        liveCount: 0,
        workingLiveCount: 0,
      };
      map.set(exactKey, g);
      return g;
    };

    for (const a of overview?.visibleAgents ?? []) {
      const g = resolveGroup(a.cwd);
      g.visible.push(a);
      if (a.isLive) g.liveCount += 1;
      if (a.isLive && a.state === "working") g.workingLiveCount += 1;
    }

    for (const h of overview?.hiddenAgents ?? []) {
      const g = resolveGroup(h.cwd);
      g.hidden.push(h);
    }

    return [...map.values()].sort((a, b) => {
      if ((a.hidden.length > 0) !== (b.hidden.length > 0)) {
        return a.hidden.length > 0 ? -1 : 1;
      }
      if ((a.liveCount > 0) !== (b.liveCount > 0)) {
        return a.liveCount > 0 ? -1 : 1;
      }
      if (a.isProtected !== b.isProtected) return a.isProtected ? -1 : 1;
      const totalA = a.visible.length + a.hidden.length;
      const totalB = b.visible.length + b.hidden.length;
      if (totalA !== totalB) return totalB - totalA;
      return a.title.localeCompare(b.title);
    });
  }, [projects, overview]);

  const filteredProjectGroups = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allProjectGroups.filter((g) => {
      if (projectFilter === "has_agents") {
        if (g.visible.length === 0 && g.hidden.length === 0 && !g.isProtected) {
          return false;
        }
      } else if (projectFilter === "hidden") {
        if (g.hidden.length === 0) return false;
      } else if (projectFilter === "protected") {
        if (!g.isProtected) return false;
      }
      if (!q) return true;
      if (
        g.title.toLowerCase().includes(q) ||
        g.path.toLowerCase().includes(q)
      ) {
        return true;
      }
      return (
        g.visible.some(
          (a) =>
            (a.name ?? "").toLowerCase().includes(q) ||
            a.id.toLowerCase().includes(q)
        ) ||
        g.hidden.some(
          (h) =>
            (h.name ?? "").toLowerCase().includes(q) ||
            h.id.toLowerCase().includes(q)
        )
      );
    });
  }, [allProjectGroups, projectFilter, query]);

  const projectsWithAgentsCount = useMemo(
    () =>
      allProjectGroups.filter(
        (g) => g.visible.length > 0 || g.hidden.length > 0 || g.isProtected
      ).length,
    [allProjectGroups]
  );
  const projectsWithHiddenCount = useMemo(
    () => allProjectGroups.filter((g) => g.hidden.length > 0).length,
    [allProjectGroups]
  );
  const protectedProjectsCount = useMemo(
    () => allProjectGroups.filter((g) => g.isProtected).length,
    [allProjectGroups]
  );

  const filteredVisibleFlat = useMemo(() => {
    if (!overview) return [];
    const q = query.trim().toLowerCase();
    return overview.visibleAgents.filter((a) => {
      if (visibleFilter === "active_pinned") {
        if (!a.isLive && !a.isPinned && a.state === "done") return false;
      } else if (visibleFilter === "live") {
        if (!a.isLive) return false;
      } else if (visibleFilter === "protected") {
        if (!a.isProtected) return false;
      }
      if (!q) return true;
      const hay = [a.id, a.name ?? "", a.cwd ?? "", a.detail ?? ""]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [overview, visibleFilter, query]);

  const activePinnedCount = useMemo(() => {
    if (!overview) return 0;
    return overview.visibleAgents.filter(
      (a) => a.isLive || a.isPinned || a.state !== "done"
    ).length;
  }, [overview]);

  const protectedVisibleCount = useMemo(() => {
    if (!overview) return 0;
    return overview.visibleAgents.filter((a) => a.isProtected).length;
  }, [overview]);

  const hasHidden = (overview?.hiddenCount ?? 0) > 0;
  const globalWillRestore =
    overview &&
    ((overview.stealthActive &&
      overview.hiddenAgents.some(
        (h) => h.isProtected || h.hiddenByGlobalToggle
      )) ||
      (protectedVisibleCount === 0 &&
        overview.hiddenAgents.some(
          (h) => h.isProtected || h.hiddenByGlobalToggle
        )));

  const renderVisibleSessionRow = (
    entry: AgentSessionEntry,
    showCwd: boolean
  ) => {
    const badge = stateBadge(entry);
    const isBusy = busyId === entry.id;
    return (
      <div
        key={entry.id}
        className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-xs transition hover:bg-[var(--surface-subtle)]/50"
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium ${badge.className}`}
            >
              {badge.pulse && (
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
              )}
              {badge.label}
            </span>
            <span className="font-semibold text-[var(--text-primary)]">
              {entry.name || entry.id}
            </span>
            <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
              {entry.id}
            </span>
            {entry.isPinned && (
              <span
                title="已在 Agent View 中置顶"
                className="inline-flex items-center gap-0.5 text-[10px] text-amber-600 dark:text-amber-400"
              >
                <Pin className="h-3 w-3" />
              </span>
            )}
            {entry.isProtected && (
              <span className="inline-flex items-center gap-0.5 rounded-full border border-violet-500/30 bg-violet-500/10 px-1.5 py-0.5 text-[10px] text-violet-700 dark:text-violet-300">
                <ShieldCheck className="h-2.5 w-2.5" />
                {entry.isProtectedByProject && !entry.isProtectedSession
                  ? "项目保护"
                  : "已保护"}
              </span>
            )}
            {entry.updatedAt && (
              <span className="text-[11px] text-[var(--text-muted)]">
                {formatRelativeTime(entry.updatedAt)}
              </span>
            )}
          </div>
          {(showCwd && entry.cwd) || entry.detail ? (
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-[var(--text-muted)]">
              {showCwd && entry.cwd && (
                <span className="truncate font-mono">{entry.cwd}</span>
              )}
              {entry.detail && (
                <span className="max-w-lg truncate opacity-85">
                  {showCwd && entry.cwd ? "· " : ""}
                  {entry.detail}
                </span>
              )}
            </div>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            onClick={() => handleToggleProtectSession(entry.id)}
            disabled={busyId !== null}
            title={
              entry.isProtectedSession
                ? "移出一键隐身保护名单"
                : "加入一键隐身保护名单（Alt+Shift+H 联动）"
            }
            className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition ${
              entry.isProtectedSession
                ? "border-violet-500/40 bg-violet-500/12 text-violet-700 hover:bg-violet-500/20 dark:text-violet-300"
                : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            }`}
          >
            {entry.isProtectedSession ? (
              <ShieldCheck className="h-3 w-3" />
            ) : (
              <Shield className="h-3 w-3" />
            )}
            {entry.isProtectedSession ? "已保护" : "保护"}
          </button>

          <button
            onClick={() => handleHideSingle(entry)}
            disabled={busyId !== null}
            className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-[11px] font-medium transition disabled:opacity-50 ${
              entry.isLive && entry.state === "working"
                ? "border-amber-500/40 bg-amber-500/10 text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
                : "border-violet-500/35 bg-violet-500/10 text-violet-700 hover:bg-violet-500/20 dark:text-violet-300"
            }`}
          >
            <EyeOff className="h-3 w-3" />
            {isBusy ? "处理中..." : "隐身"}
          </button>

          {entry.cwd && entry.sessionId && (
            <button
              onClick={() =>
                api
                  .openClaudeResumeTerminal(entry.cwd!, entry.sessionId!)
                  .catch((e) => onToast(`打开续聊失败: ${String(e)}`, "error"))
              }
              title="在 Windows Terminal 中续聊该会话"
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            >
              <Terminal className="h-3 w-3" />
            </button>
          )}
        </div>
      </div>
    );
  };

  const renderHiddenSessionRow = (h: HiddenAgentEntry, showCwd: boolean) => (
    <div
      key={h.id}
      className="flex flex-wrap items-center justify-between gap-3 bg-violet-500/5 px-4 py-2.5 text-xs"
    >
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1 rounded-full border border-violet-500/35 bg-violet-500/12 px-2 py-0.5 text-[10px] font-medium text-violet-700 dark:text-violet-300">
            <EyeOff className="h-2.5 w-2.5" />
            隐身中
          </span>
          <span className="font-semibold text-[var(--text-primary)]">
            {h.name || h.id}
          </span>
          <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
            {h.id}
          </span>
          {h.wasPinned && (
            <span className="inline-flex items-center gap-0.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
              <Pin className="h-2.5 w-2.5" />
              原置顶
            </span>
          )}
          <span className="text-[11px] text-[var(--text-muted)]">
            隐身于 {formatRelativeTime(h.hiddenAt)}
          </span>
        </div>
        {showCwd && h.cwd && (
          <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-muted)]">
            {h.cwd}
          </div>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <button
          onClick={() => handleRestore([h.id])}
          disabled={busyId !== null}
          className="inline-flex items-center gap-1 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-700 hover:bg-emerald-500/20 disabled:opacity-50 dark:text-emerald-300"
        >
          <Eye className="h-3 w-3" />
          恢复显示
        </button>
        {h.cwd && h.sessionId && (
          <button
            onClick={() => handleRestore([h.id], h)}
            disabled={busyId !== null}
            title="恢复到 Agent View 并在 Windows Terminal 中直接续聊"
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)] disabled:opacity-50"
          >
            <Terminal className="h-3 w-3" />
            恢复并续聊
          </button>
        )}
      </div>
    </div>
  );

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Header */}
      <div className="shrink-0 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-6 py-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-lg font-semibold tracking-tight text-[var(--text-primary)]">
                Agent View 隐身管理
              </h1>
              {hasHidden && (
                <span className="inline-flex items-center gap-1 rounded-full border border-violet-500/35 bg-violet-500/12 px-2 py-0.5 text-[11px] font-medium text-violet-700 dark:text-violet-300">
                  <EyeOff className="h-3 w-3" />
                  {overview?.hiddenCount} 条隐身中
                </span>
              )}
            </div>
            <p className="mt-0.5 text-xs text-[var(--text-muted)]">
              按项目或单会话一键从 <code className="font-mono">claude agents</code> 隐藏与恢复；批量恢复时智能仅置顶活进程/等待中/原置顶会话，不刷屏
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label
              title="按项目或批量恢复时，只自动置顶原本为活进程、等待中或原已置顶的会话，避免陈年旧会话刷屏"
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)]"
            >
              <input
                type="checkbox"
                checked={overview?.pinOnRestore ?? true}
                onChange={(e) => handleTogglePinOnRestore(e.target.checked)}
                className="rounded accent-violet-600"
              />
              恢复时智能置顶
            </label>

            <button
              onClick={handleGlobalToggle}
              disabled={busyId !== null}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-medium text-white shadow-xs transition disabled:opacity-60 ${
                globalWillRestore
                  ? "bg-emerald-600 hover:bg-emerald-700"
                  : "bg-violet-600 hover:bg-violet-700"
              }`}
            >
              {globalWillRestore ? (
                <>
                  <Eye className="h-3.5 w-3.5" />
                  一键恢复保护名单
                </>
              ) : (
                <>
                  <EyeOff className="h-3.5 w-3.5" />
                  一键隐身保护名单
                </>
              )}
              <kbd className="ml-1 rounded bg-white/15 px-1.5 py-0.5 font-mono text-[10px]">
                Alt+Shift+H
              </kbd>
            </button>

            <button
              onClick={() => onReloadOverview(false)}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)] disabled:opacity-60"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
              />
              刷新
            </button>
          </div>
        </div>
      </div>

      {/* Main Content */}
      <div className="flex-1 space-y-5 overflow-y-auto p-6">
        {/* 4-Card KPI Strip */}
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-3.5">
            <div className="text-[11px] font-medium text-[var(--text-muted)]">
              Agent View 活进程 / 全部
            </div>
            <div className="mt-1 flex items-baseline gap-1.5">
              <span className="font-mono text-2xl font-bold text-sky-600 dark:text-sky-400">
                {overview?.liveCount ?? 0}
              </span>
              <span className="font-mono text-xs text-[var(--text-muted)]">
                / {overview?.visibleAgents.length ?? 0} 条可见
              </span>
            </div>
          </div>

          <div
            className={`rounded-xl border p-3.5 ${
              hasHidden
                ? "border-violet-500/40 bg-violet-500/8"
                : "border-[var(--border-hairline)] bg-[var(--surface-panel)]"
            }`}
          >
            <div className="text-[11px] font-medium text-[var(--text-muted)]">
              正在隐身保险箱中
            </div>
            <div className="mt-1 flex items-baseline gap-1.5">
              <span
                className={`font-mono text-2xl font-bold ${
                  hasHidden
                    ? "text-violet-600 dark:text-violet-300"
                    : "text-[var(--text-primary)]"
                }`}
              >
                {overview?.hiddenCount ?? 0}
              </span>
              <span className="text-xs text-[var(--text-muted)]">
                {hasHidden
                  ? `${projectsWithHiddenCount} 个项目已隐藏`
                  : "全部正常显示"}
              </span>
            </div>
          </div>

          <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-3.5">
            <div className="text-[11px] font-medium text-[var(--text-muted)]">
              一键隐身保护名单
            </div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="font-mono text-2xl font-bold text-[var(--text-primary)]">
                {(overview?.protectedProjectPaths.length ?? 0) +
                  (overview?.protectedSessionIds.length ?? 0)}
              </span>
              <span className="text-xs text-[var(--text-muted)]">
                {overview?.protectedProjectPaths.length ?? 0} 项目 ·{" "}
                {overview?.protectedSessionIds.length ?? 0} 会话
              </span>
            </div>
          </div>

          <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-3.5">
            <div className="text-[11px] font-medium text-[var(--text-muted)]">
              运行中受保护（working）
            </div>
            <div className="mt-1 flex items-baseline gap-1.5">
              <span
                className={`font-mono text-2xl font-bold ${
                  (overview?.workingLiveCount ?? 0) > 0
                    ? "text-emerald-600 dark:text-emerald-400"
                    : "text-[var(--text-muted)]"
                }`}
              >
                {overview?.workingLiveCount ?? 0}
              </span>
              <span className="text-xs text-[var(--text-muted)]">
                批量隐身自动跳过
              </span>
            </div>
          </div>
        </div>

        {/* Warning banner when batch/project hide skipped working sessions */}
        {lastSkippedMsg && (
          <div className="flex items-start justify-between gap-3 rounded-xl border border-amber-500/35 bg-amber-500/10 px-4 py-3 text-xs text-amber-800 dark:text-amber-200">
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
              <span>{lastSkippedMsg}</span>
            </div>
            <button
              onClick={() => setLastSkippedMsg(null)}
              className="shrink-0 text-[11px] underline opacity-80 hover:opacity-100"
            >
              知道了
            </button>
          </div>
        )}

        {/* Global Hidden Vault Banner (quick restore all when hidden > 0) */}
        {overview && overview.hiddenAgents.length > 0 && (
          <section className="rounded-xl border border-violet-500/35 bg-violet-500/6 px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs">
                <EyeOff className="h-4 w-4 text-violet-600 dark:text-violet-400" />
                <span className="font-semibold text-[var(--text-primary)]">
                  当前共有 {overview.hiddenAgents.length} 条会话（涉及{" "}
                  {projectsWithHiddenCount} 个项目）处于隐身保险箱中
                </span>
              </div>
              <button
                onClick={() =>
                  handleRestore(overview.hiddenAgents.map((h) => h.id))
                }
                disabled={busyId !== null}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-60"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                全部恢复显示
              </button>
            </div>
          </section>
        )}

        {/* View Mode Switcher & Search */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-1 text-xs">
            <button
              onClick={() => setViewMode("projects")}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-medium transition ${
                viewMode === "projects"
                  ? "bg-violet-500/12 text-violet-700 dark:text-violet-300"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <FolderLock className="h-3.5 w-3.5" />
              按项目分组管理 ({projectsWithAgentsCount})
            </button>
            <button
              onClick={() => setViewMode("sessions")}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-medium transition ${
                viewMode === "sessions"
                  ? "bg-sky-500/12 text-sky-700 dark:text-sky-300"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Layers className="h-3.5 w-3.5" />
              平铺会话列表 ({overview?.visibleAgents.length ?? 0})
            </button>
          </div>

          <div className="relative min-w-[220px] flex-1 max-w-sm">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={
                viewMode === "projects"
                  ? "搜索项目名、路径或会话名..."
                  : "搜索会话名、项目路径或短 ID..."
              }
              className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] py-1.5 pr-3 pl-8 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-sky-500 focus:outline-none"
            />
          </div>
        </div>

        {viewMode === "projects" ? (
          /* PRIMARY VIEW: Project-Grouped Stealth Management */
          <section className="space-y-3">
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              {(
                [
                  ["has_agents", `有会话的项目 (${projectsWithAgentsCount})`],
                  ["hidden", `含隐身会话 (${projectsWithHiddenCount})`],
                  ["protected", `已加入保护名单 (${protectedProjectsCount})`],
                  ["all", `全部项目 (${allProjectGroups.length})`],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  onClick={() => setProjectFilter(key)}
                  className={`rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
                    projectFilter === key
                      ? "border-violet-500/40 bg-violet-500/12 text-violet-700 dark:text-violet-300"
                      : "border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {filteredProjectGroups.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--border-hairline)] bg-[var(--surface-panel)] px-6 py-10 text-center text-xs text-[var(--text-muted)]">
                当前筛选下没有匹配的项目
              </div>
            ) : (
              <div className="space-y-2.5">
                {filteredProjectGroups.map((group) => {
                  const expanded = expandedProjects.has(group.key);
                  const isBusy = busyId === `proj:${group.key}`;
                  const showAllDone = showAllHistoryInProject.has(group.key);
                  const activeVisible = group.visible.filter(
                    (a) => a.isLive || a.isPinned || a.state !== "done"
                  );
                  const olderDoneCount =
                    group.visible.length - activeVisible.length;
                  const shownVisible =
                    showAllDone || activeVisible.length === 0
                      ? group.visible
                      : activeVisible;

                  return (
                    <div
                      key={group.key}
                      className={`overflow-hidden rounded-xl border bg-[var(--surface-panel)] transition ${
                        group.hidden.length > 0
                          ? "border-violet-500/40"
                          : "border-[var(--border-hairline)]"
                      }`}
                    >
                      {/* Project Card Header */}
                      <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                        <button
                          type="button"
                          onClick={() => toggleExpandProject(group.key)}
                          className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                        >
                          <span className="text-[var(--text-muted)]">
                            {expanded ? (
                              <ChevronDown className="h-4 w-4" />
                            ) : (
                              <ChevronRight className="h-4 w-4" />
                            )}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-sm font-semibold text-[var(--text-primary)]">
                                {group.title}
                              </span>
                              {!group.fromManager && (
                                <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                                  Agent 历史目录
                                </span>
                              )}
                              {group.hidden.length > 0 && (
                                <span className="inline-flex items-center gap-1 rounded-full border border-violet-500/35 bg-violet-500/12 px-2 py-0.5 font-mono text-[10px] font-medium text-violet-700 dark:text-violet-300">
                                  <EyeOff className="h-2.5 w-2.5" />
                                  已隐身 {group.hidden.length}
                                </span>
                              )}
                              {group.liveCount > 0 && (
                                <span className="inline-flex items-center gap-1 rounded-full border border-sky-500/30 bg-sky-500/10 px-2 py-0.5 font-mono text-[10px] font-medium text-sky-700 dark:text-sky-300">
                                  {group.liveCount} 活进程
                                </span>
                              )}
                              {group.workingLiveCount > 0 && (
                                <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/35 bg-emerald-500/12 px-2 py-0.5 font-mono text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
                                  {group.workingLiveCount} 运行中
                                </span>
                              )}
                              {group.visible.length > 0 && (
                                <span className="font-mono text-[11px] text-[var(--text-muted)]">
                                  {group.visible.length} 可见
                                </span>
                              )}
                              {group.visible.length === 0 &&
                                group.hidden.length === 0 && (
                                  <span className="text-[11px] text-[var(--text-muted)]">
                                    暂无 Agent 会话
                                  </span>
                                )}
                            </div>
                            {group.path && (
                              <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-muted)]">
                                {group.path}
                              </div>
                            )}
                          </div>
                        </button>

                        {/* Direct Project-Level Stealth Actions */}
                        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                          {group.path && (
                            <button
                              onClick={() =>
                                handleToggleProtectProject(group.path)
                              }
                              disabled={busyId !== null}
                              title={
                                group.isProtected
                                  ? "从 Alt+Shift+H 一键隐身保护名单移出"
                                  : "加入 Alt+Shift+H 一键隐身保护名单"
                              }
                              className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-[11px] font-medium transition ${
                                group.isProtected
                                  ? "border-violet-500/40 bg-violet-500/12 text-violet-700 hover:bg-violet-500/20 dark:text-violet-300"
                                  : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                              }`}
                            >
                              {group.isProtected ? (
                                <ShieldCheck className="h-3.5 w-3.5" />
                              ) : (
                                <Shield className="h-3.5 w-3.5" />
                              )}
                              {group.isProtected ? "一键保护中" : "加入保护"}
                            </button>
                          )}

                          {group.hidden.length > 0 && group.path && (
                            <button
                              onClick={() => handleRestoreProject(group)}
                              disabled={busyId !== null}
                              className="inline-flex items-center gap-1 rounded-md border border-emerald-500/40 bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                            >
                              <Eye className="h-3.5 w-3.5" />
                              {isBusy
                                ? "处理中..."
                                : `恢复本项目 (${group.hidden.length})`}
                            </button>
                          )}

                          {group.visible.length > 0 && group.path && (
                            <button
                              onClick={() => handleHideProject(group)}
                              disabled={busyId !== null}
                              className="inline-flex items-center gap-1 rounded-md border border-violet-500/40 bg-violet-500/12 px-2.5 py-1 text-[11px] font-medium text-violet-700 hover:bg-violet-500/20 disabled:opacity-50 dark:text-violet-300"
                            >
                              <EyeOff className="h-3.5 w-3.5" />
                              {isBusy
                                ? "处理中..."
                                : `隐身本项目 (${group.visible.length})`}
                            </button>
                          )}
                        </div>
                      </div>

                      {/* Expanded Sessions Inside This Project */}
                      {expanded && (
                        <div className="border-t border-[var(--border-hairline)] bg-[var(--surface-base)]/40">
                          {group.hidden.length === 0 &&
                          group.visible.length === 0 ? (
                            <div className="px-6 py-4 text-xs text-[var(--text-muted)]">
                              该项目目前在 Agent View 和隐身箱中都没有会话记录。
                            </div>
                          ) : (
                            <div className="divide-y divide-[var(--border-hairline)]">
                              {group.hidden.map((h) =>
                                renderHiddenSessionRow(h, false)
                              )}
                              {shownVisible.map((entry) =>
                                renderVisibleSessionRow(entry, false)
                              )}
                              {olderDoneCount > 0 &&
                                activeVisible.length > 0 && (
                                  <div className="px-4 py-2 text-center">
                                    <button
                                      onClick={() =>
                                        setShowAllHistoryInProject((prev) => {
                                          const next = new Set(prev);
                                          if (next.has(group.key)) {
                                            next.delete(group.key);
                                          } else {
                                            next.add(group.key);
                                          }
                                          return next;
                                        })
                                      }
                                      className="text-[11px] font-medium text-sky-600 hover:underline dark:text-sky-400"
                                    >
                                      {showAllDone
                                        ? `收起 ${olderDoneCount} 条历史已完成会话`
                                        : `展开其余 ${olderDoneCount} 条历史已完成会话`}
                                    </button>
                                  </div>
                                )}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        ) : (
          /* SECONDARY VIEW: Flat Sessions List */
          <section className="space-y-4">
            {overview && overview.hiddenAgents.length > 0 && (
              <div className="divide-y divide-violet-500/15 overflow-hidden rounded-xl border border-violet-500/30 bg-[var(--surface-panel)]">
                {overview.hiddenAgents.map((h) =>
                  renderHiddenSessionRow(h, true)
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              {(
                [
                  ["active_pinned", `活跃 & 置顶 (${activePinnedCount})`],
                  ["live", `仅活进程 (${overview?.liveCount ?? 0})`],
                  ["protected", `保护名单 (${protectedVisibleCount})`],
                  ["all", `全部历史 (${overview?.visibleAgents.length ?? 0})`],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  onClick={() => setVisibleFilter(key)}
                  className={`rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
                    visibleFilter === key
                      ? "border-sky-500/40 bg-sky-500/12 text-sky-700 dark:text-sky-300"
                      : "border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {filteredVisibleFlat.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--border-hairline)] bg-[var(--surface-panel)] px-6 py-10 text-center text-xs text-[var(--text-muted)]">
                当前筛选下没有匹配的 Agent View 会话
              </div>
            ) : (
              <div className="divide-y divide-[var(--border-hairline)] overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
                {filteredVisibleFlat.map((entry) =>
                  renderVisibleSessionRow(entry, true)
                )}
              </div>
            )}
          </section>
        )}

        {/* Vault Metadata Footer */}
        {overview && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]/70 px-4 py-2.5 text-[11px] text-[var(--text-muted)]">
            <span className="truncate font-mono">
              隐身保险箱：{overview.manifestPath}
            </span>
            <button
              onClick={() =>
                api
                  .openInExplorer(overview.vaultDir)
                  .catch(() =>
                    onToast("隐身保险箱将在首次隐藏或保存配置后自动创建", "info")
                  )
              }
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            >
              <FolderOpen className="h-3 w-3" />
              打开保险箱目录
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
