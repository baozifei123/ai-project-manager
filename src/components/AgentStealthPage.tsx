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

function stateDot(entry: AgentSessionEntry): {
  label: string;
  dotClass: string;
  textClass: string;
  pulse?: boolean;
} {
  if (entry.isLive && entry.state === "working") {
    return {
      label: "运行",
      dotClass: "bg-emerald-500",
      textClass: "text-emerald-600 dark:text-emerald-400",
      pulse: true,
    };
  }
  if (entry.isLive && entry.state === "blocked") {
    return {
      label: "等待",
      dotClass: "bg-amber-500",
      textClass: "text-amber-600 dark:text-amber-400",
    };
  }
  if (entry.isLive) {
    return {
      label: "空闲",
      dotClass: "bg-sky-500",
      textClass: "text-sky-600 dark:text-sky-400",
    };
  }
  if (entry.state === "blocked") {
    return {
      label: "等待",
      dotClass: "bg-amber-400/70",
      textClass: "text-[var(--text-muted)]",
    };
  }
  return {
    label: entry.state === "stopped" ? "已停" : "完成",
    dotClass: "bg-zinc-400/50",
    textClass: "text-[var(--text-muted)]",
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
  const [selectedSessionIds, setSelectedSessionIds] = useState<Set<string>>(
    new Set()
  );

  const toggleSelectedSession = (id: string) => {
    setSelectedSessionIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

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
          `跳过 ${rep.skippedWorking.length} 条运行中会话：${names}`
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
          `「${group.title}」跳过 ${rep.skippedWorking.length} 条运行中会话：${names}`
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
      onConfirm({
        title: `强制中止并隐身「${group.title}」`,
        description: `该项目仅有 ${group.workingLiveCount} 条正在运行中（working）的会话。\n\n确认要强制中止其后台进程并移入隐身箱吗？（对话历史完好保留）`,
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
        description: `会话「${entry.name || entry.id}」正在运行中（working）。\n\n确认立即中止进程并隐身吗？（对话记录不会丢失）`,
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
          .catch((e) => onToast(`打开续聊失败: ${String(e)}`, "error"));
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
    } catch (err) {
      onToast(`更新保护名单失败: ${String(err)}`, "error");
    }
  };

  const allProjectGroups = useMemo<ProjectGroup[]>(() => {
    const protectedKeys = new Set(
      (overview?.protectedProjectPaths ?? []).map(normalizeWinPathKey)
    );
    const map = new Map<string, ProjectGroup>();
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
            title: "未记录目录",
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
      const exactKey = normalizeWinPathKey(cwd);
      const exact = map.get(exactKey);
      if (exact) return exact;
      const parent = managerProjects.find((mp) =>
        cwdMatchesProject(cwd, mp.path)
      );
      if (parent) {
        return map.get(normalizeWinPathKey(parent.path))!;
      }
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

  const selectedVisibleSessions = useMemo(
    () =>
      (overview?.visibleAgents ?? []).filter((a) =>
        selectedSessionIds.has(a.id)
      ),
    [overview, selectedSessionIds]
  );
  const selectedHiddenSessions = useMemo(
    () =>
      (overview?.hiddenAgents ?? []).filter((h) =>
        selectedSessionIds.has(h.id)
      ),
    [overview, selectedSessionIds]
  );
  const selectedWorkingSessions = selectedVisibleSessions.filter(
    (a) => a.isLive && a.state === "working"
  );
  const selectedProtectableIds = selectedVisibleSessions
    .map((a) => a.sessionId)
    .filter((id): id is string => Boolean(id));

  const selectAllInCurrentView = () => {
    const next = new Set(selectedSessionIds);
    if (viewMode === "projects") {
      for (const group of filteredProjectGroups) {
        group.visible.forEach((a) => next.add(a.id));
        group.hidden.forEach((h) => next.add(h.id));
      }
    } else {
      filteredVisibleFlat.forEach((a) => next.add(a.id));
      (overview?.hiddenAgents ?? []).forEach((h) => next.add(h.id));
    }
    setSelectedSessionIds(next);
  };

  const clearSelectedSessions = () => setSelectedSessionIds(new Set());

  const executeBatchHide = async (forceWorking: boolean) => {
    const ids = selectedVisibleSessions.map((a) => a.id);
    if (ids.length === 0) return;
    setBusyId("__batch_hide__");
    setLastSkippedMsg(null);
    try {
      const rep = await api.hideAgentSessions(ids, forceWorking);
      if (rep.skippedWorking.length > 0) {
        const names = rep.skippedWorking
          .map((s) => s.name || s.id)
          .join("、");
        setLastSkippedMsg(
          `跳过 ${rep.skippedWorking.length} 条运行中会话：${names}`
        );
      }
      if (rep.failed.length > 0) {
        onToast(rep.failed.join("；"), "error");
      } else {
        onToast(rep.message, "success");
      }
      clearSelectedSessions();
      await onReloadOverview(true);
    } catch (err) {
      onToast(`批量隐身失败: ${String(err)}`, "error");
    } finally {
      setBusyId(null);
    }
  };

  const confirmBatchForceHide = () => {
    if (selectedVisibleSessions.length === 0) return;
    onConfirm({
      title: `强制中止并隐身 ${selectedWorkingSessions.length} 条运行中会话`,
      description: `所选 ${selectedVisibleSessions.length} 条会话中有 ${selectedWorkingSessions.length} 条正在运行中（working）。\n\n确认立即中止这些进程并移入隐身箱吗？（对话记录完好保留）`,
      confirmLabel: "确认强停并隐身",
      danger: true,
      onConfirm: async () => {
        await executeBatchHide(true);
      },
    });
  };

  const handleBatchHide = () => {
    if (selectedVisibleSessions.length === 0) return;
    if (
      selectedWorkingSessions.length > 0 &&
      selectedWorkingSessions.length === selectedVisibleSessions.length
    ) {
      confirmBatchForceHide();
      return;
    }
    executeBatchHide(false);
  };

  const handleBatchRestore = async () => {
    const ids = selectedHiddenSessions.map((h) => h.id);
    if (ids.length === 0) return;
    await handleRestore(ids);
    clearSelectedSessions();
  };

  const handleBatchProtect = async (protect: boolean) => {
    if (!overview || selectedProtectableIds.length === 0) return;
    const next = new Set(overview.protectedSessionIds);
    for (const sessionId of selectedProtectableIds) {
      if (protect) next.add(sessionId);
      else next.delete(sessionId);
    }
    try {
      await api.updateAgentStealthConfig({
        protectedSessionIds: [...next],
      });
      await onReloadOverview(true);
      onToast(protect ? "已加入保护名单" : "已移出保护名单", "success");
    } catch (err) {
      onToast(`更新保护名单失败: ${String(err)}`, "error");
    }
  };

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
    const st = stateDot(entry);
    const isBusy = busyId === entry.id;
    return (
      <div
        key={entry.id}
        className="group flex items-center justify-between gap-3 px-4 py-2.5 text-xs transition hover:bg-[var(--surface-subtle)]/50"
      >
        <input
          type="checkbox"
          checked={selectedSessionIds.has(entry.id)}
          onChange={() => toggleSelectedSession(entry.id)}
          title="选择此会话以批量操作"
          className="shrink-0 rounded border-[var(--border-hairline)] accent-sky-600"
        />
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <span
            title={st.label}
            className={`h-2 w-2 shrink-0 rounded-full ${st.dotClass} ${
              st.pulse ? "animate-pulse" : ""
            }`}
          />
          <span
            className="truncate font-medium text-[var(--text-primary)]"
            title={
              [entry.name || entry.id, entry.cwd, entry.detail]
                .filter(Boolean)
                .join("\n")
            }
          >
            {entry.name || entry.id}
          </span>
          {entry.isPinned && (
            <Pin className="h-3 w-3 shrink-0 text-amber-500/80" />
          )}
          {showCwd && entry.cwd && (
            <span className="hidden truncate font-mono text-[11px] text-[var(--text-muted)] md:inline">
              {entry.cwd.split(/[\\/]/).filter(Boolean).pop()}
            </span>
          )}
          {entry.updatedAt && (
            <span className="shrink-0 font-mono text-[11px] text-[var(--text-muted)]">
              {formatRelativeTime(entry.updatedAt)}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1 opacity-75 transition group-hover:opacity-100">
          <button
            onClick={() => handleToggleProtectSession(entry.id)}
            disabled={busyId !== null}
            title={
              entry.isProtectedSession
                ? "移出一键隐身保护名单"
                : "加入一键隐身保护名单"
            }
            className={`rounded-md p-1.5 transition ${
              entry.isProtectedSession
                ? "text-violet-600 dark:text-violet-400"
                : "text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            }`}
          >
            {entry.isProtectedSession ? (
              <ShieldCheck className="h-3.5 w-3.5" />
            ) : (
              <Shield className="h-3.5 w-3.5" />
            )}
          </button>

          <button
            onClick={() => handleHideSingle(entry)}
            disabled={busyId !== null}
            title="从 Agent View 隐身此会话"
            className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition disabled:opacity-50 ${
              entry.isLive && entry.state === "working"
                ? "text-amber-600 hover:bg-amber-500/12 dark:text-amber-400"
                : "text-violet-700 hover:bg-violet-500/12 dark:text-violet-300"
            }`}
          >
            <EyeOff className="h-3 w-3" />
            {isBusy ? "..." : "隐身"}
          </button>

          {entry.cwd && entry.sessionId && (
            <button
              onClick={() =>
                api
                  .openClaudeResumeTerminal(entry.cwd!, entry.sessionId!)
                  .catch((e) => onToast(`打开续聊失败: ${String(e)}`, "error"))
              }
              title="在终端续聊该会话"
              className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-sky-600"
            >
              <Terminal className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>
    );
  };

  const renderHiddenSessionRow = (h: HiddenAgentEntry, showCwd: boolean) => (
    <div
      key={h.id}
      className="flex items-center justify-between gap-3 bg-violet-500/5 px-4 py-2.5 text-xs"
    >
      <input
        type="checkbox"
        checked={selectedSessionIds.has(h.id)}
        onChange={() => toggleSelectedSession(h.id)}
        title="选择此会话以批量操作"
        className="shrink-0 rounded border-[var(--border-hairline)] accent-sky-600"
      />
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        <EyeOff className="h-3.5 w-3.5 shrink-0 text-violet-500" />
        <span
          className="truncate font-medium text-[var(--text-primary)]"
          title={h.cwd ?? undefined}
        >
          {h.name || h.id}
        </span>
        {showCwd && h.cwd && (
          <span className="hidden truncate font-mono text-[11px] text-[var(--text-muted)] md:inline">
            {h.cwd.split(/[\\/]/).filter(Boolean).pop()}
          </span>
        )}
        <span className="shrink-0 font-mono text-[11px] text-[var(--text-muted)]">
          {formatRelativeTime(h.hiddenAt)}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        <button
          onClick={() => handleRestore([h.id])}
          disabled={busyId !== null}
          className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium text-emerald-700 hover:bg-emerald-500/12 disabled:opacity-50 dark:text-emerald-300"
        >
          <Eye className="h-3 w-3" />
          恢复
        </button>
        {h.cwd && h.sessionId && (
          <button
            onClick={() => handleRestore([h.id], h)}
            disabled={busyId !== null}
            title="恢复并在终端直接续聊"
            className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-sky-600 disabled:opacity-50"
          >
            <Terminal className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
    </div>
  );

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Compact 2-Layer Header */}
      <div className="shrink-0 space-y-2.5 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-6 py-3.5">
        {/* Layer 1: Title + Inline Stats + Global Actions */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-base font-semibold tracking-tight text-[var(--text-primary)]">
              Agent 隐身
            </h1>
            <div className="flex items-center gap-2 text-xs text-[var(--text-muted)]">
              <span>
                <strong className="font-mono text-sky-600 dark:text-sky-400">
                  {overview?.liveCount ?? 0}
                </strong>{" "}
                活进程
              </span>
              <span>·</span>
              <span>
                <strong
                  className={`font-mono ${
                    hasHidden
                      ? "text-violet-600 dark:text-violet-300"
                      : "text-[var(--text-primary)]"
                  }`}
                >
                  {overview?.hiddenCount ?? 0}
                </strong>{" "}
                隐身中
              </span>
              <span>·</span>
              <span>
                <strong className="font-mono text-[var(--text-primary)]">
                  {(overview?.protectedProjectPaths.length ?? 0) +
                    (overview?.protectedSessionIds.length ?? 0)}
                </strong>{" "}
                保护
              </span>
              {hasHidden && overview && (
                <button
                  onClick={() =>
                    handleRestore(overview.hiddenAgents.map((h) => h.id))
                  }
                  disabled={busyId !== null}
                  className="ml-1 inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[11px] font-medium text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                >
                  <RotateCcw className="h-2.5 w-2.5" />
                  全部恢复
                </button>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <label
              title="按项目或批量恢复时，只自动置顶活进程、等待中或原置顶会话"
              className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              <input
                type="checkbox"
                checked={overview?.pinOnRestore ?? true}
                onChange={(e) => handleTogglePinOnRestore(e.target.checked)}
                className="rounded accent-violet-600"
              />
              智能置顶
            </label>

            <button
              onClick={handleGlobalToggle}
              disabled={busyId !== null}
              title="快捷键 Alt + Shift + H"
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium text-white shadow-xs transition disabled:opacity-60 ${
                globalWillRestore
                  ? "bg-emerald-600 hover:bg-emerald-700"
                  : "bg-violet-600 hover:bg-violet-700"
              }`}
            >
              {globalWillRestore ? (
                <>
                  <Eye className="h-3.5 w-3.5" />
                  一键恢复
                </>
              ) : (
                <>
                  <EyeOff className="h-3.5 w-3.5" />
                  一键隐身
                </>
              )}
              <kbd className="rounded bg-white/15 px-1 py-0.5 font-mono text-[10px]">
                Alt+Shift+H
              </kbd>
            </button>

            <button
              onClick={() => onReloadOverview(false)}
              disabled={loading}
              title="刷新 Agent View 状态"
              className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
              />
            </button>
          </div>
        </div>

        {/* Layer 2: View Switch + Compact Filters + Search */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs">
              <button
                onClick={() => setViewMode("projects")}
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
                  viewMode === "projects"
                    ? "bg-[var(--surface-panel)] text-violet-700 shadow-xs dark:text-violet-300"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <FolderLock className="h-3.5 w-3.5" />
                按项目
              </button>
              <button
                onClick={() => setViewMode("sessions")}
                className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
                  viewMode === "sessions"
                    ? "bg-[var(--surface-panel)] text-sky-700 shadow-xs dark:text-sky-300"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Layers className="h-3.5 w-3.5" />
                会话
              </button>
            </div>

            {viewMode === "projects" ? (
              <div className="flex items-center gap-1 text-xs">
                {(
                  [
                    ["has_agents", "有会话", projectsWithAgentsCount],
                    ["hidden", "已隐身", projectsWithHiddenCount],
                    ["protected", "保护", protectedProjectsCount],
                    ["all", "全部", allProjectGroups.length],
                  ] as const
                ).map(([key, label, cnt]) => (
                  <button
                    key={key}
                    onClick={() => setProjectFilter(key)}
                    className={`rounded-md px-2 py-1 text-xs font-medium transition ${
                      projectFilter === key
                        ? "bg-violet-500/12 text-violet-700 dark:text-violet-300"
                        : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                    }`}
                  >
                    {label}
                    <span className="ml-1 font-mono text-[10px] opacity-65">
                      {cnt}
                    </span>
                  </button>
                ))}
              </div>
            ) : (
              <div className="flex items-center gap-1 text-xs">
                {(
                  [
                    ["active_pinned", "活跃", activePinnedCount],
                    ["live", "活进程", overview?.liveCount ?? 0],
                    ["protected", "保护", protectedVisibleCount],
                    ["all", "全部", overview?.visibleAgents.length ?? 0],
                  ] as const
                ).map(([key, label, cnt]) => (
                  <button
                    key={key}
                    onClick={() => setVisibleFilter(key)}
                    className={`rounded-md px-2 py-1 text-xs font-medium transition ${
                      visibleFilter === key
                        ? "bg-sky-500/12 text-sky-700 dark:text-sky-300"
                        : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                    }`}
                  >
                    {label}
                    <span className="ml-1 font-mono text-[10px] opacity-65">
                      {cnt}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="relative w-52">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              type="text"
              data-search-input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索项目或会话..."
              className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1 pr-2.5 pl-8 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-sky-500 focus:outline-none"
            />
          </div>
          <button
            onClick={selectAllInCurrentView}
            title="全选当前筛选下的全部会话"
            className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            全选
          </button>
        </div>
      </div>

      {/* Main Content */}
      <div className="flex-1 space-y-3 overflow-y-auto px-6 py-4">
        {selectedSessionIds.size > 0 && (
          <div
            data-testid="stealth-batch-bar"
            className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-sky-500/35 bg-sky-500/10 px-4 py-2.5 text-xs"
          >
            <span className="font-medium text-sky-700 dark:text-sky-300">
              已选 {selectedSessionIds.size} 条（可见{" "}
              {selectedVisibleSessions.length} / 隐身{" "}
              {selectedHiddenSessions.length}）
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {selectedVisibleSessions.length > 0 && (
                <button
                  onClick={handleBatchHide}
                  disabled={busyId !== null}
                  className="inline-flex items-center gap-1 rounded-md border border-violet-500/35 bg-[var(--surface-panel)] px-2.5 py-1 font-medium text-violet-700 hover:bg-violet-500/20 disabled:opacity-50 dark:text-violet-300"
                >
                  <EyeOff className="h-3 w-3" />
                  隐身
                </button>
              )}
              {selectedWorkingSessions.length > 0 && (
                <button
                  onClick={confirmBatchForceHide}
                  disabled={busyId !== null}
                  className="inline-flex items-center gap-1 rounded-md border border-rose-500/35 bg-[var(--surface-panel)] px-2.5 py-1 font-medium text-rose-600 hover:bg-rose-500/15 disabled:opacity-50 dark:text-rose-300"
                >
                  强停隐身
                </button>
              )}
              {selectedHiddenSessions.length > 0 && (
                <button
                  onClick={handleBatchRestore}
                  disabled={busyId !== null}
                  className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  <Eye className="h-3 w-3" />
                  恢复
                </button>
              )}
              {selectedProtectableIds.length > 0 && (
                <>
                  <button
                    onClick={() => handleBatchProtect(true)}
                    disabled={busyId !== null}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] disabled:opacity-50"
                  >
                    <Shield className="h-3 w-3" />
                    加入保护
                  </button>
                  <button
                    onClick={() => handleBatchProtect(false)}
                    disabled={busyId !== null}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 font-medium text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] disabled:opacity-50"
                  >
                    <ShieldCheck className="h-3 w-3" />
                    移出保护
                  </button>
                </>
              )}
              <button
                onClick={clearSelectedSessions}
                className="px-1.5 py-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                取消选择
              </button>
            </div>
          </div>
        )}
        {lastSkippedMsg && (
          <div className="flex items-center justify-between gap-3 rounded-lg border border-amber-500/30 bg-amber-500/8 px-3.5 py-2 text-xs text-amber-800 dark:text-amber-200">
            <span className="flex items-center gap-2">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" />
              {lastSkippedMsg}
            </span>
            <button
              onClick={() => setLastSkippedMsg(null)}
              className="text-[11px] opacity-75 hover:opacity-100"
            >
              关闭
            </button>
          </div>
        )}

        {viewMode === "projects" ? (
          filteredProjectGroups.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--border-hairline)] py-12 text-center text-xs text-[var(--text-muted)]">
              当前筛选下没有匹配的项目
            </div>
          ) : (
            <div className="space-y-2">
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
                        ? "border-violet-500/35"
                        : "border-[var(--border-hairline)]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-3 px-4 py-3">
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
                        <span
                          className="truncate text-sm font-medium text-[var(--text-primary)]"
                          title={group.path || undefined}
                        >
                          {group.title}
                        </span>
                        {group.hidden.length > 0 && (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-violet-500/12 px-2 py-0.5 font-mono text-[10px] font-medium text-violet-700 dark:text-violet-300">
                            隐 {group.hidden.length}
                          </span>
                        )}
                        {group.liveCount > 0 && (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-sky-500/12 px-2 py-0.5 font-mono text-[10px] font-medium text-sky-700 dark:text-sky-300">
                            <span
                              className={`h-1.5 w-1.5 rounded-full ${
                                group.workingLiveCount > 0
                                  ? "animate-pulse bg-emerald-500"
                                  : "bg-sky-500"
                              }`}
                            />
                            {group.liveCount} 活
                          </span>
                        )}
                        {group.visible.length > 0 && (
                          <span className="shrink-0 font-mono text-[11px] text-[var(--text-muted)]">
                            {group.visible.length}
                          </span>
                        )}
                      </button>

                      <div className="flex shrink-0 items-center gap-1.5">
                        {group.path && (
                          <button
                            onClick={() =>
                              handleToggleProtectProject(group.path)
                            }
                            disabled={busyId !== null}
                            title={
                              group.isProtected
                                ? "已加入 Alt+Shift+H 保护名单（点击取消）"
                                : "加入 Alt+Shift+H 一键保护名单"
                            }
                            className={`rounded-md p-1.5 transition ${
                              group.isProtected
                                ? "bg-violet-500/12 text-violet-600 dark:text-violet-400"
                                : "text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                            }`}
                          >
                            {group.isProtected ? (
                              <ShieldCheck className="h-3.5 w-3.5" />
                            ) : (
                              <Shield className="h-3.5 w-3.5" />
                            )}
                          </button>
                        )}

                        {group.hidden.length > 0 && group.path && (
                          <button
                            onClick={() => handleRestoreProject(group)}
                            disabled={busyId !== null}
                            className="inline-flex items-center gap-1 rounded-md bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                          >
                            <Eye className="h-3 w-3" />
                            {isBusy ? "..." : "恢复"}
                          </button>
                        )}

                        {group.visible.length > 0 && group.path && (
                          <button
                            onClick={() => handleHideProject(group)}
                            disabled={busyId !== null}
                            className="inline-flex items-center gap-1 rounded-md border border-violet-500/35 bg-violet-500/10 px-2.5 py-1 text-[11px] font-medium text-violet-700 hover:bg-violet-500/20 disabled:opacity-50 dark:text-violet-300"
                          >
                            <EyeOff className="h-3 w-3" />
                            {isBusy ? "..." : "隐身"}
                          </button>
                        )}
                      </div>
                    </div>

                    {expanded && (
                      <div className="divide-y divide-[var(--border-hairline)] border-t border-[var(--border-hairline)] bg-[var(--surface-base)]/40">
                        {group.hidden.map((h) =>
                          renderHiddenSessionRow(h, false)
                        )}
                        {shownVisible.map((entry) =>
                          renderVisibleSessionRow(entry, false)
                        )}
                        {olderDoneCount > 0 && activeVisible.length > 0 && (
                          <div className="px-4 py-2 text-center">
                            <button
                              onClick={() =>
                                setShowAllHistoryInProject((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(group.key))
                                    next.delete(group.key);
                                  else next.add(group.key);
                                  return next;
                                })
                              }
                              className="text-[11px] text-sky-600 hover:underline dark:text-sky-400"
                            >
                              {showAllDone
                                ? "收起历史会话"
                                : `展开其余 ${olderDoneCount} 条历史会话`}
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )
        ) : (
          <div className="space-y-3">
            {overview && overview.hiddenAgents.length > 0 && (
              <div className="divide-y divide-violet-500/15 overflow-hidden rounded-xl border border-violet-500/30 bg-[var(--surface-panel)]">
                {overview.hiddenAgents.map((h) =>
                  renderHiddenSessionRow(h, true)
                )}
              </div>
            )}

            {filteredVisibleFlat.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--border-hairline)] py-12 text-center text-xs text-[var(--text-muted)]">
                当前筛选下没有匹配的会话
              </div>
            ) : (
              <div className="divide-y divide-[var(--border-hairline)] overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
                {filteredVisibleFlat.map((entry) =>
                  renderVisibleSessionRow(entry, true)
                )}
              </div>
            )}
          </div>
        )}

        {/* Quiet vault link */}
        {overview && (
          <div className="flex justify-end pt-1">
            <button
              onClick={() =>
                api
                  .openInExplorer(overview.vaultDir)
                  .catch(() =>
                    onToast("隐身箱将在首次隐藏后自动创建", "info")
                  )
              }
              title={overview.manifestPath}
              className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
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
