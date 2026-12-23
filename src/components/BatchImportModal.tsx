import {
  CheckSquare,
  ChevronDown,
  ChevronRight,
  EyeOff,
  FolderPlus,
  FolderSearch,
  FolderTree,
  RefreshCw,
  Search,
  Sparkles,
  Square,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { getProjectStealthStats, normalizeWinPathKey } from "../lib/stealthUtils";
import type {
  AgentStealthOverview,
  DiscoveredAgentDir,
  ProjectView,
} from "../types";

type ImportTab = "agent_view" | "local";

interface DiscoveredDirRow extends DiscoveredAgentDir {
  sources: string[];
  sessionCount?: number;
  lastActiveTs?: number | null;
  fromT3?: boolean;
  t3ActiveThreads?: number;
  t3RunningThreads?: number;
  t3TotalThreads?: number;
}

interface LocalCandidate {
  path: string;
  folderName: string;
  alreadyManaged: boolean;
}

export function BatchImportModal({
  open,
  onClose,
  projects,
  stealthOverview,
  onImported,
  onToast,
}: {
  open: boolean;
  onClose: () => void;
  projects: ProjectView[];
  stealthOverview: AgentStealthOverview | null;
  onImported: () => Promise<void>;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [tab, setTab] = useState<ImportTab>("local");
  const [query, setQuery] = useState("");
  const [showUserHome, setShowUserHome] = useState(false);
  const [showManagedChildren, setShowManagedChildren] = useState(false);

  // Tab 2 (lazy): Discovered from Claude Agent View + T3 Code
  const [agentDirs, setAgentDirs] = useState<DiscoveredDirRow[]>([]);
  const [agentDirsLoaded, setAgentDirsLoaded] = useState(false);
  const [loadingAgentDirs, setLoadingAgentDirs] = useState(false);
  const [selectedAgentPaths, setSelectedAgentPaths] = useState<Set<string>>(
    new Set()
  );

  // Tab 2: Local multi-select or parent-folder children
  const [localCandidates, setLocalCandidates] = useState<LocalCandidate[]>([]);
  const [selectedLocalPaths, setSelectedLocalPaths] = useState<Set<string>>(
    new Set()
  );
  const [parentLoadedPath, setParentLoadedPath] = useState<string | null>(null);

  const [importing, setImporting] = useState(false);

  const managedKeys = useMemo(
    () => new Set(projects.map((p) => normalizeWinPathKey(p.path))),
    [projects]
  );

  const loadAgentDirs = async () => {
    setLoadingAgentDirs(true);
    try {
      const [sessionList, claudeList, t3List] = await Promise.all([
        api.listUnmanagedSessionDirs().catch(() => []),
        api.listUnmanagedAgentViewDirs().catch(() => []),
        api.listUnmanagedT3Projects().catch(() => []),
      ]);
      const byKey = new Map<string, DiscoveredDirRow>();
      for (const s of sessionList) {
        const key = normalizeWinPathKey(s.path);
        byKey.set(key, {
          path: s.path,
          folderName: s.folderName,
          visibleCount: 0,
          liveCount: s.liveCount,
          activeInViewCount: 0,
          hiddenCount: 0,
          isUserHome: Boolean(s.isUserHome),
          managedParent: s.managedParent ?? null,
          sources: [...s.sources],
          sessionCount: s.sessionCount,
          lastActiveTs: s.lastActiveTs,
          fromT3: s.sources.includes("t3"),
        });
      }
      for (const d of claudeList) {
        const key = normalizeWinPathKey(d.path);
        const existing = byKey.get(key);
        if (existing) {
          existing.visibleCount = d.visibleCount;
          existing.liveCount = Math.max(existing.liveCount, d.liveCount);
          existing.activeInViewCount = d.activeInViewCount;
          existing.hiddenCount = d.hiddenCount;
          if (!existing.sources.includes("claude")) {
            existing.sources.push("claude");
          }
        } else {
          byKey.set(key, { ...d, sources: ["claude"] });
        }
      }
      for (const t of t3List) {
        const key = normalizeWinPathKey(t.path);
        const existing = byKey.get(key);
        if (existing) {
          existing.fromT3 = true;
          existing.t3ActiveThreads = t.activeThreads;
          existing.t3RunningThreads = t.runningThreads;
          existing.t3TotalThreads = t.totalThreads;
          if (!existing.sources.includes("t3")) {
            existing.sources.push("t3");
          }
        } else {
          byKey.set(key, {
            path: t.path,
            folderName: t.folderName || t.title,
            visibleCount: 0,
            liveCount: t.runningThreads,
            activeInViewCount: t.activeThreads,
            hiddenCount: 0,
            isUserHome: t.isUserHome,
            managedParent: t.managedParent,
            sources: ["t3"],
            fromT3: true,
            t3ActiveThreads: t.activeThreads,
            t3RunningThreads: t.runningThreads,
            t3TotalThreads: t.totalThreads,
          });
        }
      }
      setAgentDirs(Array.from(byKey.values()));
      setAgentDirsLoaded(true);
    } catch (err) {
      onToast(`扫描会话目录失败: ${String(err)}`, "error");
    } finally {
      setLoadingAgentDirs(false);
    }
  };

  useEffect(() => {
    if (open) {
      setTab("local");
      setQuery("");
      setShowManagedChildren(false);
      setAgentDirsLoaded(false);
      setSelectedAgentPaths(new Set());
      setLocalCandidates([]);
      setSelectedLocalPaths(new Set());
      setParentLoadedPath(null);
    }
  }, [open]);

  useEffect(() => {
    if (open && tab === "agent_view" && !agentDirsLoaded && !loadingAgentDirs) {
      void loadAgentDirs();
    }
  }, [open, tab, agentDirsLoaded, loadingAgentDirs]);

  const filteredAgentDirs = useMemo(() => {
    const q = query.trim().toLowerCase();
    return agentDirs.filter((d) => {
      if (!showUserHome && d.isUserHome) return false;
      if (!q) return true;
      return (
        d.folderName.toLowerCase().includes(q) ||
        d.path.toLowerCase().includes(q)
      );
    });
  }, [agentDirs, showUserHome, query]);

  const ordinaryAgentDirs = useMemo(
    () => filteredAgentDirs.filter((d) => !d.managedParent),
    [filteredAgentDirs]
  );
  const managedChildAgentDirs = useMemo(
    () => filteredAgentDirs.filter((d) => !!d.managedParent),
    [filteredAgentDirs]
  );
  // Only select rows in the expanded list; collapsed children stay unselected.
  const showChildGroup = showManagedChildren;
  const selectableAgentDirs = showChildGroup
    ? filteredAgentDirs
    : ordinaryAgentDirs;
  const selectedManagedChildCount = agentDirs.filter(
    (d) => d.managedParent && selectedAgentPaths.has(d.path)
  ).length;

  const filteredLocalCandidates = useMemo(() => {
    const q = query.trim().toLowerCase();
    return localCandidates.filter((c) => {
      if (!q) return true;
      return (
        c.folderName.toLowerCase().includes(q) ||
        c.path.toLowerCase().includes(q)
      );
    });
  }, [localCandidates, query]);

  if (!open) return null;

  const toggleAgentPath = (path: string) => {
    setSelectedAgentPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const toggleAllFilteredAgent = () => {
    const allSelected =
      selectableAgentDirs.length > 0 &&
      selectableAgentDirs.every((d) => selectedAgentPaths.has(d.path));
    setSelectedAgentPaths((prev) => {
      const next = new Set(prev);
      if (allSelected) {
        selectableAgentDirs.forEach((d) => next.delete(d.path));
      } else {
        selectableAgentDirs.forEach((d) => next.add(d.path));
      }
      return next;
    });
  };

  const addLocalPathsToStaging = (paths: string[], autoCheckNew: boolean) => {
    setLocalCandidates((prev) => {
      const map = new Map<string, LocalCandidate>();
      for (const item of prev) {
        map.set(normalizeWinPathKey(item.path), item);
      }
      const newlyChecked: string[] = [];
      for (const raw of paths) {
        const key = normalizeWinPathKey(raw);
        const alreadyManaged = managedKeys.has(key);
        const leaf = raw.split(/[\\/]/).filter(Boolean).pop() ?? raw;
        if (!map.has(key)) {
          map.set(key, { path: raw, folderName: leaf, alreadyManaged });
          if (autoCheckNew && !alreadyManaged) {
            newlyChecked.push(raw);
          }
        }
      }
      if (newlyChecked.length > 0) {
        setSelectedLocalPaths((sel) => {
          const next = new Set(sel);
          newlyChecked.forEach((p) => next.add(p));
          return next;
        });
      }
      return [...map.values()].sort((a, b) => {
        if (a.alreadyManaged !== b.alreadyManaged) {
          return a.alreadyManaged ? 1 : -1;
        }
        const sa = getProjectStealthStats(stealthOverview, a.path);
        const sb = getProjectStealthStats(stealthOverview, b.path);
        if (sa.liveCount !== sb.liveCount) return sb.liveCount - sa.liveCount;
        if (sa.visible.length !== sb.visible.length) {
          return sb.visible.length - sa.visible.length;
        }
        return a.folderName.localeCompare(b.folderName);
      });
    });
  };

  const handlePickMultipleLocal = async () => {
    const picked = await api.pickDirectories("按住 Ctrl/Shift 多选要导入的项目目录");
    if (picked.length === 0) return;
    addLocalPathsToStaging(picked, true);
  };

  const handlePickParentFolder = async () => {
    const parent = await api.pickDirectory("选择一个父目录，预览并勾选其子目录");
    if (!parent) return;
    try {
      const children = await api.listChildDirectories(parent);
      if (children.length === 0) {
        onToast("该父目录下没有可直接导入的子目录", "info");
        return;
      }
      setParentLoadedPath(parent);
      // Do not auto-check all children when loading a big parent folder like E:\桌面; let user pick or select all
      addLocalPathsToStaging(children, false);
    } catch (err) {
      onToast(`读取子目录失败: ${String(err)}`, "error");
    }
  };

  const toggleLocalPath = (path: string) => {
    setSelectedLocalPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const toggleAllFilteredLocal = () => {
    const selectable = filteredLocalCandidates.filter((c) => !c.alreadyManaged);
    const allSelected =
      selectable.length > 0 &&
      selectable.every((c) => selectedLocalPaths.has(c.path));
    setSelectedLocalPaths((prev) => {
      const next = new Set(prev);
      if (allSelected) {
        selectable.forEach((c) => next.delete(c.path));
      } else {
        selectable.forEach((c) => next.add(c.path));
      }
      return next;
    });
  };

  const activeSelection =
    tab === "agent_view"
      ? [...selectedAgentPaths]
      : [...selectedLocalPaths];

  const handleConfirmImport = async () => {
    if (activeSelection.length === 0) return;
    setImporting(true);
    try {
      const t3PathSet = new Set(
        agentDirs.filter((d) => d.fromT3).map((d) => d.path)
      );
      const t3Selected =
        tab === "agent_view"
          ? activeSelection.filter((p) => t3PathSet.has(p))
          : [];
      const normalSelected =
        tab === "agent_view"
          ? activeSelection.filter((p) => !t3PathSet.has(p))
          : activeSelection;

      let succeeded = 0;
      let skipped = 0;
      let failed = 0;
      const errors: string[] = [];
      if (t3Selected.length > 0) {
        const r = await api.adoptT3ProjectsAsActive(t3Selected);
        succeeded += r.succeeded;
        skipped += r.skipped;
        failed += r.failed;
        errors.push(...r.errors);
      }
      if (normalSelected.length > 0) {
        const r = await api.batchAddManualProjects(normalSelected);
        succeeded += r.succeeded;
        skipped += r.skipped;
        failed += r.failed;
        errors.push(...r.errors);
      }
      const rep = { succeeded, skipped, failed, errors };
      await onImported();
      const parts: string[] = [];
      if (rep.succeeded > 0) parts.push(`成功导入 ${rep.succeeded} 个目录`);
      if (rep.skipped > 0) parts.push(`跳过已在库 ${rep.skipped} 个`);
      if (rep.failed > 0) parts.push(`失败 ${rep.failed} 个`);
      onToast(
        parts.join("，") || "未导入新目录",
        rep.failed > 0 ? "error" : "success"
      );
      onClose();
    } catch (err) {
      onToast(`批量导入失败: ${String(err)}`, "error");
    } finally {
      setImporting(false);
    }
  };

  const renderPresencePill = (
    liveCount: number,
    activeInViewCount: number,
    visibleCount: number,
    hiddenCount: number
  ) => {
    if (hiddenCount > 0) {
      return (
        <span className="inline-flex items-center gap-1 rounded-full border border-violet-500/35 bg-violet-500/12 px-2 py-0.5 font-mono text-[10px] font-medium text-violet-700 dark:text-violet-300">
          <EyeOff className="h-2.5 w-2.5" />
          已隐身 {hiddenCount}
        </span>
      );
    }
    if (liveCount > 0) {
      return (
        <span className="inline-flex items-center gap-1 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10px] font-medium text-[var(--accent)]">
          Agent {liveCount} 活
        </span>
      );
    }
    if (activeInViewCount > 0) {
      return (
        <span className="inline-flex items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/12 px-2 py-0.5 font-mono text-[10px] font-medium text-amber-700 dark:text-amber-300">
          Agent 面板中 ({activeInViewCount})
        </span>
      );
    }
    if (visibleCount > 0) {
      return (
        <span className="inline-flex items-center rounded-full border border-[var(--border-hairline)] bg-[var(--surface-subtle)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
          Agent 历史 {visibleCount}
        </span>
      );
    }
    return (
      <span className="text-[10px] text-[var(--text-muted)]/70">
        不在 Agent View
      </span>
    );
  };

  const renderAgentDirRow = (d: DiscoveredDirRow) => {
    const checked = selectedAgentPaths.has(d.path);
    const parentName = d.managedParent
      ? d.managedParent.split(/[\\/]/).filter(Boolean).pop()
      : null;
    return (
      <label
        key={d.path}
        className={`flex cursor-pointer items-center justify-between gap-3 px-3.5 py-2.5 text-xs transition hover:bg-[var(--surface-subtle)]/60 ${
          checked ? "bg-[var(--accent-soft)]" : ""
        }`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          <input
            type="checkbox"
            checked={checked}
            onChange={() => toggleAgentPath(d.path)}
            className="h-4 w-4 rounded accent-[var(--accent-solid)]"
          />
          <div className="min-w-0">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="truncate font-semibold text-[var(--text-primary)]">
                {d.folderName}
              </span>
              {d.sources.includes("claude") && (
                <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                  Claude
                </span>
              )}
              {d.fromT3 && (
                <span className="shrink-0 rounded bg-cyan-500/15 px-1.5 py-0.5 text-[10px] font-medium text-cyan-700 dark:text-cyan-300">
                  T3{d.t3TotalThreads != null ? ` · ${d.t3TotalThreads} 线程` : ""}
                </span>
              )}
              {d.sources.includes("codex") && (
                <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                  Codex
                </span>
              )}
              {d.sources.includes("agy") && (
                <span className="shrink-0 rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 dark:text-indigo-300">
                  AGY
                </span>
              )}
              {parentName && (
                <span
                  title={d.managedParent ?? undefined}
                  className="shrink-0 rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]"
                >
                  父项目：{parentName}
                </span>
              )}
            </div>
            <div className="truncate font-mono text-[11px] text-[var(--text-muted)]">
              {d.path}
            </div>
          </div>
        </div>
        <div className="shrink-0">
          {d.fromT3 && d.visibleCount === 0 && d.hiddenCount === 0 ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-cyan-500/12 px-2 py-0.5 text-[10.5px] font-medium text-cyan-700 dark:text-cyan-300">
              T3 {d.t3ActiveThreads ?? d.sessionCount ?? 0} 活跃
            </span>
          ) : d.visibleCount === 0 && d.hiddenCount === 0 && (d.sessionCount ?? 0) > 0 ? (
            <span className="inline-flex items-center rounded-full border border-[var(--border-hairline)] bg-[var(--surface-subtle)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
              会话 {d.sessionCount}
            </span>
          ) : (
            renderPresencePill(
              d.liveCount,
              d.activeInViewCount,
              d.visibleCount,
              d.hiddenCount
            )
          )}
        </div>
      </label>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        className="flex max-h-[82vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-5 py-3.5">
          <div>
            <h2 className="flex items-center gap-2 text-base font-semibold text-[var(--text-primary)]">
              <FolderPlus className="h-4 w-4 text-[var(--accent)]" />
              手动导入目录（兜底入口）
            </h2>
            <p className="mt-0.5 text-xs text-[var(--text-muted)]">
              近 14 天活跃的四引擎会话与扫描根目录会自动发现并纳管；此处用于捞回更早的历史会话或手动添加冷门零会话目录
            </p>
          </div>
          <button
            onClick={onClose}
            className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Tabs & Search */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--surface-base)]/60 px-5 py-2.5">
          <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-0.5 text-xs">
            <button
              onClick={() => setTab("local")}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-medium transition ${
                tab === "local"
                  ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <FolderTree className="h-3.5 w-3.5" />
              本地多选 / 父目录勾选
              {localCandidates.length > 0 && ` (${localCandidates.length})`}
            </button>
            <button
              onClick={() => setTab("agent_view")}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 font-medium transition ${
                tab === "agent_view"
                  ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Sparkles className="h-3.5 w-3.5" />
              四引擎历史会话{agentDirsLoaded ? ` (${agentDirs.filter((d) => !d.isUserHome && !d.managedParent).length})` : ""}
              {agentDirsLoaded && agentDirs.some((d) => !d.isUserHome && d.managedParent) && (
                <span className="ml-1 text-[10px] opacity-65">
                  + {agentDirs.filter((d) => !d.isUserHome && d.managedParent).length} 内含
                </span>
              )}
            </button>
          </div>

          <div className="relative min-w-[180px] flex-1 max-w-[230px]">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              type="text"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                if (e.target.value.trim()) setShowManagedChildren(true);
              }}
              placeholder="筛选目录名或路径..."
              className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] py-1 pr-2.5 pl-8 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
            />
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-5 py-3.5">
          {tab === "agent_view" ? (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <button
                  onClick={toggleAllFilteredAgent}
                  disabled={selectableAgentDirs.length === 0}
                  className="inline-flex items-center gap-1.5 text-[var(--text-secondary)] hover:text-[var(--text-primary)] disabled:opacity-40"
                >
                  {selectableAgentDirs.length > 0 &&
                  selectableAgentDirs.every((d) =>
                    selectedAgentPaths.has(d.path)
                  ) ? (
                    <CheckSquare className="h-3.5 w-3.5 text-[var(--accent)]" />
                  ) : (
                    <Square className="h-3.5 w-3.5" />
                  )}
                  全选当前列表 ({selectableAgentDirs.length})
                </button>

                <div className="flex items-center gap-3">
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                    <input
                      type="checkbox"
                      checked={showUserHome}
                      onChange={(e) => setShowUserHome(e.target.checked)}
                      className="rounded accent-[var(--accent-solid)]"
                    />
                    显示用户主目录
                  </label>
                  <button
                    onClick={loadAgentDirs}
                    disabled={loadingAgentDirs}
                    className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    <RefreshCw
                      className={`h-3 w-3 ${loadingAgentDirs ? "animate-spin" : ""}`}
                    />
                    刷新
                  </button>
                </div>
              </div>

              {loadingAgentDirs ? (
                <div className="py-10 text-center text-xs text-[var(--text-muted)]">
                  正在扫描 Agent View 历史目录...
                </div>
              ) : filteredAgentDirs.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border-hairline)] py-10 text-center text-xs text-[var(--text-muted)]">
                  {query.trim()
                    ? "没有匹配的目录"
                    : "当前列表暂无可导入目录"}
                </div>
              ) : (
                <div className="space-y-3">
                  {ordinaryAgentDirs.length > 0 && (
                    <div className="divide-y divide-[var(--border-hairline)] overflow-hidden rounded-xl border border-[var(--border-hairline)]">
                      {ordinaryAgentDirs.map(renderAgentDirRow)}
                    </div>
                  )}
                  {managedChildAgentDirs.length > 0 && (
                    <div className="overflow-hidden rounded-xl border border-dashed border-[var(--border-hairline)] bg-[var(--surface-base)]/40">
                      <button
                        type="button"
                        onClick={() => setShowManagedChildren((v) => !v)}
                        aria-expanded={showChildGroup}
                        className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]/60 hover:text-[var(--text-primary)]"
                      >
                        <span className="flex items-center gap-1.5">
                          {showChildGroup ? (
                            <ChevronDown className="h-3.5 w-3.5" />
                          ) : (
                            <ChevronRight className="h-3.5 w-3.5" />
                          )}
                          位于已管理项目内
                          <span className="font-mono text-[11px] text-[var(--text-muted)]">
                            {managedChildAgentDirs.length}
                          </span>
                        </span>
                        <span className="text-[10px] text-[var(--text-muted)]">
                          {selectedManagedChildCount > 0
                            ? `已选 ${selectedManagedChildCount}`
                            : "可单独导入"}
                        </span>
                      </button>
                      {showChildGroup && (
                        <div className="border-t border-[var(--border-hairline)]">
                          <p className="px-3.5 py-2 text-[11px] text-[var(--text-muted)]">
                            对父项目执行隐身或恢复时，也会影响其子目录的会话。
                          </p>
                          <div className="divide-y divide-[var(--border-hairline)]">
                            {managedChildAgentDirs.map(renderAgentDirRow)}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  onClick={handlePickMultipleLocal}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-3 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)]"
                >
                  <FolderPlus className="h-3.5 w-3.5" />
                  多选本地文件夹（Ctrl/Shift）
                </button>
                <button
                  onClick={handlePickParentFolder}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                >
                  <FolderSearch className="h-3.5 w-3.5" />
                  选父目录并勾选子目录
                </button>
                {localCandidates.length > 0 && (
                  <button
                    onClick={toggleAllFilteredLocal}
                    className="ml-auto text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    全选/取消可导入项
                  </button>
                )}
              </div>

              {parentLoadedPath && (
                <div className="text-[11px] text-[var(--text-muted)]">
                  已列出父目录子项：
                  <span className="font-mono">{parentLoadedPath}</span>
                </div>
              )}

              {filteredLocalCandidates.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border-hairline)] px-6 py-10 text-center text-xs text-[var(--text-muted)]">
                  点击上方按钮多选本地文件夹，或选一个父目录（如 <code className="font-mono">E:\桌面</code>）列出所有子文件夹供勾选
                </div>
              ) : (
                <div className="divide-y divide-[var(--border-hairline)] overflow-hidden rounded-xl border border-[var(--border-hairline)]">
                  {filteredLocalCandidates.map((c) => {
                    const stats = getProjectStealthStats(
                      stealthOverview,
                      c.path
                    );
                    const checked = selectedLocalPaths.has(c.path);
                    return (
                      <label
                        key={c.path}
                        className={`flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs transition ${
                          c.alreadyManaged
                            ? "cursor-default opacity-55"
                            : "cursor-pointer hover:bg-[var(--surface-subtle)]/60"
                        } ${checked ? "bg-[var(--accent-soft)]" : ""}`}
                      >
                        <div className="flex min-w-0 flex-1 items-center gap-2.5">
                          <input
                            type="checkbox"
                            disabled={c.alreadyManaged}
                            checked={checked}
                            onChange={() => toggleLocalPath(c.path)}
                            className="h-4 w-4 rounded accent-[var(--accent-solid)]"
                          />
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <span className="truncate font-semibold text-[var(--text-primary)]">
                                {c.folderName}
                              </span>
                              {c.alreadyManaged && (
                                <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                                  已在管理器中
                                </span>
                              )}
                            </div>
                            <div className="truncate font-mono text-[11px] text-[var(--text-muted)]">
                              {c.path}
                            </div>
                          </div>
                        </div>
                        <div className="shrink-0">
                          {renderPresencePill(
                            stats.liveCount,
                            stats.activeInViewCount,
                            stats.visible.length,
                            stats.hidden.length
                          )}
                        </div>
                      </label>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-[var(--border-hairline)] bg-[var(--surface-base)]/60 px-5 py-3">
          <div className="text-xs text-[var(--text-muted)]">
            已选 <strong className="font-mono text-[var(--text-primary)]">{activeSelection.length}</strong> 个目录
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={onClose}
              className="rounded-lg border border-[var(--border-hairline)] px-3.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
            >
              取消
            </button>
            <button
              onClick={handleConfirmImport}
              disabled={activeSelection.length === 0 || importing}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-4 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-50"
            >
              <FolderPlus className="h-3.5 w-3.5" />
              {importing
                ? "正在导入..."
                : `批量导入 (${activeSelection.length})`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
