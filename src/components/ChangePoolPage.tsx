import {
  ArrowUpRight,
  ArrowUpToLine,
  Check,
  ChevronDown,
  Copy,
  Edit3,
  Filter,
  Flag,
  Layers,
  Play,
  Plus,
  Search,
  Send,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { api, copyTextToClipboard } from "../api";
import {
  engineDisplayName,
  launchEngineBackground,
  launchEngineWithPrompt,
  resolveEffectiveEngine,
} from "../lib/aiEngine";
import { getCachedChangePool, setCachedChangePool } from "../lib/pageCache";
import {
  buildEnrichedPromptBundle,
  formatRelativeTime,
  readIncludePromptContextPref,
  writeIncludePromptContextPref,
} from "../lib/promptBundle";
import {
  KIND_META,
  NEXT_PRIORITY,
  PRIORITY_META,
  PRIORITY_ORDER,
  STATUS_META,
  projectTitle,
  type AiEngine,
  type ChangeItem,
  type ChangeKind,
  type ChangeStatus,
  type GlobalChangeItem,
  type Priority,
  type ProjectView,
} from "../types";
import { ContextMenu, useContextMenu, type ContextMenuEntry } from "./ContextMenu";
import { ChangeStatusBadge } from "./HealthBadges";

export function ChangePoolPage({
  projects,
  defaultAiEngine = "claude",
  enabledAiEngines = ["claude", "agy", "t3"],
  onOpenProject,
  onDataChanged,
  onToast,
}: {
  projects: ProjectView[];
  defaultAiEngine?: AiEngine;
  enabledAiEngines?: AiEngine[];
  onOpenProject: (projectId: string) => void;
  onDataChanged: () => void;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void }
  ) => void;
}) {
  const [includeClosed, setIncludeClosed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem("ai-pm-pool-include-closed-v1") === "1";
    } catch {
      return false;
    }
  });
  const [items, setItems] = useState<GlobalChangeItem[]>(
    () => getCachedChangePool(includeClosed) ?? []
  );
  const [loading, setLoading] = useState(
    () => getCachedChangePool(includeClosed) === null
  );
  const ctxMenu = useContextMenu<GlobalChangeItem>();
  const [batchMode, setBatchMode] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState<{
    title: string;
    description: string;
    kind: ChangeKind;
    priority: Priority;
    status: ChangeStatus;
    tagsStr: string;
  } | null>(null);
  const [captureOpen, setCaptureOpen] = useState(false);
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const [dispatchMenuOpen, setDispatchMenuOpen] = useState(false);
  const filterMenuRef = useRef<HTMLDivElement>(null);
  const dispatchMenuRef = useRef<HTMLDivElement>(null);
  const [useBgWorktree, setUseBgWorktree] = useState(false);
  const [includePromptContext, setIncludePromptContext] = useState<boolean>(() =>
    readIncludePromptContextPref()
  );
  const [bgBusyId, setBgBusyId] = useState<string | null>(null);
  const [search, setSearch] = useState(() => {
    try {
      return window.sessionStorage.getItem("ai-pm-pool-search-v1") ?? "";
    } catch {
      return "";
    }
  });
  const deferredSearch = useDeferredValue(search);

  const [projectFilter, setProjectFilter] = useState<string>(() => {
    try {
      return window.sessionStorage.getItem("ai-pm-pool-project-v1") ?? "all";
    } catch {
      return "all";
    }
  });
  const [priorityFilter, setPriorityFilter] = useState<Priority | "all">(() => {
    try {
      const v = window.sessionStorage.getItem("ai-pm-pool-priority-v1");
      if (v === "high" || v === "medium" || v === "low") return v;
    } catch {}
    return "all";
  });
  const [kindFilter, setKindFilter] = useState<ChangeKind | "all">(() => {
    try {
      const v = window.sessionStorage.getItem("ai-pm-pool-kind-v1");
      if (v === "feature" || v === "bug" || v === "polish" || v === "chore") {
        return v;
      }
    } catch {}
    return "all";
  });

  const projectById = useMemo(() => {
    const m = new Map<string, ProjectView>();
    for (const p of projects) m.set(p.id, p);
    return m;
  }, [projects]);

  useEffect(() => {
    if (!batchMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setBatchMode(false);
        setSelectedIds(new Set());
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [batchMode]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        "ai-pm-pool-include-closed-v1",
        includeClosed ? "1" : "0"
      );
      window.sessionStorage.setItem("ai-pm-pool-search-v1", search);
      window.sessionStorage.setItem("ai-pm-pool-project-v1", projectFilter);
      window.sessionStorage.setItem("ai-pm-pool-priority-v1", priorityFilter);
      window.sessionStorage.setItem("ai-pm-pool-kind-v1", kindFilter);
    } catch {}
  }, [includeClosed, search, projectFilter, priorityFilter, kindFilter]);

  // Quick capture
  const [newProjectId, setNewProjectId] = useState<string>("");
  const [newTitle, setNewTitle] = useState("");
  const [newKind, setNewKind] = useState<ChangeKind>("polish");
  const [newPriority, setNewPriority] = useState<Priority>("medium");

  // Selection for Prompt Bundle
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  const activeProjects = useMemo(
    () => projects.filter((p) => p.stage !== "archived"),
    [projects]
  );

  useEffect(() => {
    if (!newProjectId && activeProjects.length > 0) {
      setNewProjectId(activeProjects[0].id);
    }
  }, [activeProjects, newProjectId]);

  const loadPool = async (silent = false) => {
    const cached = getCachedChangePool(includeClosed);
    if (!silent && cached === null) setLoading(true);
    try {
      const data = await api.listGlobalChangeItems(includeClosed);
      setItems(data);
      setCachedChangePool(includeClosed, data);
    } catch (err) {
      if (!silent) onToast(`加载待办列表失败: ${String(err)}`, "error");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadPool();
  }, [includeClosed]);

  const filtered = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    return items.filter((item) => {
      if (projectFilter !== "all" && item.projectId !== projectFilter) {
        return false;
      }
      if (priorityFilter !== "all" && item.priority !== priorityFilter) {
        return false;
      }
      if (kindFilter !== "all" && item.kind !== kindFilter) {
        return false;
      }
      if (q) {
        const hay = [
          item.title,
          item.description,
          item.projectName,
          item.tags.join(" "),
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [items, deferredSearch, projectFilter, priorityFilter, kindFilter]);

  const selectedItems = useMemo(
    () => items.filter((i) => selectedIds.has(i.id)),
    [items, selectedIds]
  );

  const selectedProjectIds = useMemo(
    () => Array.from(new Set(selectedItems.map((i) => i.projectId))),
    [selectedItems]
  );

  const handleQuickAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim() || !newProjectId) return;
    try {
      await api.createChangeItem({
        projectId: newProjectId,
        title: newTitle.trim(),
        kind: newKind,
        priority: newPriority,
      });
      setNewTitle("");
      await loadPool(true);
      onDataChanged();
      onToast("已加入待改清单", "success");
    } catch (err) {
      onToast(`添加失败: ${String(err)}`, "error");
    }
  };

  const handleCopyBundle = async (markInProgress: boolean) => {
    if (selectedItems.length === 0) return;
    const chunks: string[] = [];
    for (const pid of selectedProjectIds) {
      const proj = projects.find((p) => p.id === pid);
      const group = selectedItems.filter((i) => i.projectId === pid);
      if (proj) {
        chunks.push(
          await buildEnrichedPromptBundle(proj, group, {
            includeContext: includePromptContext,
          })
        );
      }
    }
    try {
      await copyTextToClipboard(chunks.join("\n\n---\n\n"));
      if (markInProgress) {
        await api.batchMarkInProgress(selectedItems.map((i) => i.id));
        await loadPool(true);
        onDataChanged();
        onToast(
          `已复制 ${selectedItems.length} 条任务 Prompt，并标为进行中`,
          "success"
        );
      } else {
        onToast(`已复制 ${selectedItems.length} 条任务 Prompt`, "success");
      }
      setSelectedIds(new Set());
    } catch (err) {
      onToast(`复制失败: ${String(err)}`, "error");
    }
  };

  useEffect(() => {
    if (!filterMenuOpen && !dispatchMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        filterMenuOpen &&
        filterMenuRef.current &&
        !filterMenuRef.current.contains(target)
      ) {
        setFilterMenuOpen(false);
      }
      if (
        dispatchMenuOpen &&
        dispatchMenuRef.current &&
        !dispatchMenuRef.current.contains(target)
      ) {
        setDispatchMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setFilterMenuOpen(false);
        setDispatchMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [filterMenuOpen, dispatchMenuOpen]);

  const activeFilterCount =
    (projectFilter !== "all" ? 1 : 0) +
    (priorityFilter !== "all" ? 1 : 0) +
    (kindFilter !== "all" ? 1 : 0) +
    (includeClosed ? 1 : 0);

  const activeDispatchCount =
    (includePromptContext ? 1 : 0) + (useBgWorktree ? 1 : 0);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Header */}
      <div className="shrink-0 space-y-2.5 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-6 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-center gap-2">
            <h1 className="text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">
              待办
            </h1>
            <span className="font-mono text-xs text-[var(--text-muted)]">
              {filtered.length}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                data-search-input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索待改项或项目..."
                className="w-56 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1.5 pr-7 pl-8 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  aria-label="清空搜索"
                  className="absolute top-1/2 right-2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            {/* Consolidated Filter Popover */}
            <div ref={filterMenuRef} className="relative">
              <button
                type="button"
                onClick={() => {
                  setDispatchMenuOpen(false);
                  setFilterMenuOpen((v) => !v);
                }}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                  filterMenuOpen || activeFilterCount > 0
                    ? "pm-pill-active"
                    : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Filter className="h-3.5 w-3.5" />
                <span>筛选</span>
                {activeFilterCount > 0 && (
                  <span className="rounded-full bg-[var(--accent)]/15 px-1.5 py-0 font-mono text-[10px] font-semibold">
                    {activeFilterCount}
                  </span>
                )}
                <ChevronDown
                  className={`h-3 w-3 transition-transform ${
                    filterMenuOpen ? "rotate-180" : ""
                  }`}
                />
              </button>

              {filterMenuOpen && (
                <div className="pm-popover absolute top-full right-0 z-40 mt-1.5 w-72 space-y-3 rounded-xl p-3.5 text-xs">
                  <div>
                    <label className="mb-1 block text-[11px] font-medium text-[var(--text-muted)]">
                      项目
                    </label>
                    <select
                      value={projectFilter}
                      onChange={(e) => setProjectFilter(e.target.value)}
                      className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
                    >
                      <option value="all">全部项目</option>
                      {projects.map((p) => (
                        <option key={p.id} value={p.id}>
                          {projectTitle(p)}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label className="mb-1 block text-[11px] font-medium text-[var(--text-muted)]">
                        优先级
                      </label>
                      <select
                        value={priorityFilter}
                        onChange={(e) =>
                          setPriorityFilter(e.target.value as Priority | "all")
                        }
                        className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                      >
                        <option value="all">全部</option>
                        {(Object.keys(PRIORITY_META) as Priority[]).map((p) => (
                          <option key={p} value={p}>
                            {PRIORITY_META[p].label}优先级
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] font-medium text-[var(--text-muted)]">
                        类型
                      </label>
                      <select
                        value={kindFilter}
                        onChange={(e) =>
                          setKindFilter(e.target.value as ChangeKind | "all")
                        }
                        className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1.5 text-xs text-[var(--text-primary)]"
                      >
                        <option value="all">全部</option>
                        {(Object.keys(KIND_META) as ChangeKind[]).map((k) => (
                          <option key={k} value={k}>
                            {KIND_META[k].label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="flex items-center justify-between border-t border-[var(--border-hairline)] pt-2.5">
                    <label className="flex cursor-pointer items-center gap-1.5 text-xs text-[var(--text-secondary)] select-none">
                      <input
                        type="checkbox"
                        checked={includeClosed}
                        onChange={(e) => setIncludeClosed(e.target.checked)}
                        className="rounded border-[var(--border-hairline)] accent-[var(--accent)]"
                      />
                      包含已关闭
                    </label>
                    {activeFilterCount > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setProjectFilter("all");
                          setPriorityFilter("all");
                          setKindFilter("all");
                          setIncludeClosed(false);
                        }}
                        className="text-[11px] font-medium text-[var(--accent)] hover:underline"
                      >
                        重置筛选
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Dispatch Settings Popover */}
            <div ref={dispatchMenuRef} className="relative">
              <button
                type="button"
                onClick={() => {
                  setFilterMenuOpen(false);
                  setDispatchMenuOpen((v) => !v);
                }}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                  dispatchMenuOpen
                    ? "pm-pill-active"
                    : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                }`}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                <span>派发设置</span>
                {activeDispatchCount > 0 && (
                  <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent)]" />
                )}
                <ChevronDown
                  className={`h-3 w-3 transition-transform ${
                    dispatchMenuOpen ? "rotate-180" : ""
                  }`}
                />
              </button>

              {dispatchMenuOpen && (
                <div className="pm-popover absolute top-full right-0 z-40 mt-1.5 w-72 space-y-2.5 rounded-xl p-3.5 text-xs">
                  <label className="flex cursor-pointer items-start gap-2 rounded-lg p-1.5 transition hover:bg-[var(--surface-subtle)]/70">
                    <input
                      type="checkbox"
                      data-testid="pool-prompt-context-toggle"
                      checked={includePromptContext}
                      onChange={(e) => {
                        const next = e.target.checked;
                        setIncludePromptContext(next);
                        writeIncludePromptContextPref(next);
                      }}
                      className="mt-0.5 rounded accent-[var(--accent)]"
                    />
                    <div>
                      <div className="font-medium text-[var(--text-primary)]">
                        附带近期进展与现场
                      </div>
                      <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                        派发或复制 Prompt 时自动注入最近 2 条进展摘要与 Git 变更清单
                      </p>
                    </div>
                  </label>
                  <label className="flex cursor-pointer items-start gap-2 rounded-lg p-1.5 transition hover:bg-[var(--surface-subtle)]/70">
                    <input
                      type="checkbox"
                      data-testid="pool-bg-worktree-toggle"
                      checked={useBgWorktree}
                      onChange={(e) => setUseBgWorktree(e.target.checked)}
                      className="mt-0.5 rounded accent-[var(--accent)]"
                    />
                    <div>
                      <div className="font-medium text-[var(--text-primary)]">
                        独立 Worktree (-w)
                      </div>
                      <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                        后台派发 (--bg) 时隔离到独立 Git Worktree，适合同项目并发任务
                      </p>
                    </div>
                  </label>
                </div>
              )}
            </div>

            <button
              type="button"
              data-testid="pool-batch-toggle"
              onClick={() => {
                setBatchMode((prev) => {
                  if (prev) setSelectedIds(new Set());
                  return !prev;
                });
              }}
              className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                batchMode
                  ? "pm-pill-active"
                  : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              }`}
            >
              {batchMode ? "退出批量" : "批量"}
            </button>

            <button
              type="button"
              onClick={() => setCaptureOpen((v) => !v)}
              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                captureOpen
                  ? "pm-pill-active border"
                  : "pm-btn-primary"
              }`}
            >
              <Plus className="h-3.5 w-3.5" />
              快速记录
              <ChevronDown className={`h-3 w-3 transition-transform ${captureOpen ? "rotate-180" : ""}`} />
            </button>
          </div>
        </div>

        {/* Quick Global Capture (on demand) */}
        {captureOpen && (
        <form
          onSubmit={handleQuickAdd}
          className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-2"
        >
          <Plus className="ml-1 h-4 w-4 text-[var(--text-muted)]" />
          <select
            value={newProjectId}
            onChange={(e) => setNewProjectId(e.target.value)}
            className="max-w-[180px] rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-xs font-medium text-[var(--text-primary)]"
          >
            {activeProjects.map((p) => (
              <option key={p.id} value={p.id}>
                {projectTitle(p)}
              </option>
            ))}
          </select>
          <input
            type="text"
            value={newTitle}
            onChange={(e) => setNewTitle(e.target.value)}
            placeholder="随手记一条待改需求到指定项目，回车即保存..."
            className="min-w-[220px] flex-1 bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
          />
          <select
            value={newKind}
            onChange={(e) => setNewKind(e.target.value as ChangeKind)}
            className="rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-xs"
          >
            {(Object.keys(KIND_META) as ChangeKind[]).map((k) => (
              <option key={k} value={k}>
                {KIND_META[k].label}
              </option>
            ))}
          </select>
          <select
            value={newPriority}
            onChange={(e) => setNewPriority(e.target.value as Priority)}
            className="rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-xs"
          >
            {(Object.keys(PRIORITY_META) as Priority[]).map((p) => (
              <option key={p} value={p}>
                {PRIORITY_META[p].label}优
              </option>
            ))}
          </select>
          <button
            type="submit"
            disabled={!newTitle.trim() || !newProjectId}
            className="rounded-md bg-[var(--accent-solid)] px-3 py-1 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-40"
          >
            添加
          </button>
        </form>
        )}
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-6">
        {(batchMode || selectedItems.length > 0) && (
          <div
            data-testid="pool-batch-bar"
            className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-4 py-2.5 text-xs"
          >
            <div className="flex items-center gap-2">
              <span className="font-medium text-[var(--accent)]">
                已勾选 {selectedItems.length} 条（覆盖 {selectedProjectIds.length} 个项目）
              </span>
              <button
                type="button"
                onClick={() => {
                  const ids = filtered.map((x) => x.id);
                  const allChecked =
                    ids.length > 0 && ids.every((id) => selectedIds.has(id));
                  setSelectedIds(allChecked ? new Set() : new Set(ids));
                }}
                className="text-[11px] text-[var(--accent)] underline-offset-2 hover:underline"
              >
                {filtered.length > 0 &&
                filtered.every((x) => selectedIds.has(x.id))
                  ? "取消全选"
                  : "全选当前"}
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {selectedItems.length > 0 && (
                <>
                  <button
                    onClick={() => handleCopyBundle(false)}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--surface-panel)] px-2.5 py-1 font-medium text-[var(--accent)]"
                  >
                    <Copy className="h-3.5 w-3.5" />
                    复制 Prompt
                  </button>
                  <button
                    onClick={() => handleCopyBundle(true)}
                    className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-solid)] px-2.5 py-1 font-medium text-white hover:bg-[var(--accent-solid-hover)]"
                  >
                    <Send className="h-3.5 w-3.5" />
                    复制并标为进行中
                  </button>
                  <button
                    type="button"
                    data-testid="pool-batch-done"
                    onClick={async () => {
                      const openIds = selectedItems
                        .filter(
                          (i) => i.status === "open" || i.status === "in_progress"
                        )
                        .map((i) => i.id);
                      if (openIds.length === 0) return;
                      try {
                        const n = await api.batchMarkDone(openIds);
                        await loadPool(true);
                        onDataChanged();
                        setSelectedIds(new Set());
                        setBatchMode(false);
                        onToast(`已批量完成 ${n} 条待改项`, "success");
                      } catch (err) {
                        onToast(`批量完成失败: ${String(err)}`, "error");
                      }
                    }}
                    className="inline-flex items-center gap-1 rounded-md border border-emerald-500/40 bg-emerald-500/12 px-2.5 py-1 font-medium text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                  >
                    <Check className="h-3.5 w-3.5" />
                    批量完成
                  </button>
                </>
              )}
              <button
                onClick={() => {
                  setSelectedIds(new Set());
                  setBatchMode(false);
                }}
                className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                退出批量
              </button>
            </div>
          </div>
        )}

        {loading && items.length === 0 ? (
          <div className="py-16 text-center text-xs text-[var(--text-muted)]">
            正在加载待办...
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex h-60 flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-hairline)] text-center">
            <p className="text-sm font-medium text-[var(--text-secondary)]">
              没有符合条件的待改项
            </p>
          </div>
        ) : (
          <div className="pm-card divide-y divide-[var(--border-hairline)] overflow-hidden rounded-xl border border-[var(--border-hairline)]">
            {filtered.map((item) => {
              const checked = selectedIds.has(item.id);
              const isEditing = editingId === item.id && editDraft !== null;
              const isProjectNext =
                projectById.get(item.projectId)?.nextChange?.id === item.id;
              const isUnfinished =
                item.status === "open" || item.status === "in_progress";
              if (isEditing && editDraft) {
                return (
                  <div
                    key={item.id}
                    data-testid={`pool-edit-form-${item.id}`}
                    className="space-y-2 bg-[var(--surface-base)] px-4 py-3"
                  >
                    <input
                      data-testid={`pool-edit-title-${item.id}`}
                      value={editDraft.title}
                      onChange={(e) =>
                        setEditDraft({ ...editDraft, title: e.target.value })
                      }
                      className="w-full rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-sm font-medium text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                    />
                    <textarea
                      rows={2}
                      value={editDraft.description}
                      onChange={(e) =>
                        setEditDraft({
                          ...editDraft,
                          description: e.target.value,
                        })
                      }
                      placeholder="详细描述..."
                      className="w-full rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-2 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                    />
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <select
                          value={editDraft.kind}
                          onChange={(e) =>
                            setEditDraft({
                              ...editDraft,
                              kind: e.target.value as ChangeKind,
                            })
                          }
                          className="rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-xs"
                        >
                          {(Object.keys(KIND_META) as ChangeKind[]).map((k) => (
                            <option key={k} value={k}>
                              {KIND_META[k].label}
                            </option>
                          ))}
                        </select>
                        <select
                          value={editDraft.priority}
                          onChange={(e) =>
                            setEditDraft({
                              ...editDraft,
                              priority: e.target.value as Priority,
                            })
                          }
                          className="rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-xs"
                        >
                          {(Object.keys(PRIORITY_META) as Priority[]).map((p) => (
                            <option key={p} value={p}>
                              优先级：{PRIORITY_META[p].label}
                            </option>
                          ))}
                        </select>
                        <select
                          value={editDraft.status}
                          onChange={(e) =>
                            setEditDraft({
                              ...editDraft,
                              status: e.target.value as ChangeStatus,
                            })
                          }
                          className="rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-xs"
                        >
                          {(Object.keys(STATUS_META) as ChangeStatus[]).map((st) => (
                            <option key={st} value={st}>
                              {STATUS_META[st].label}
                            </option>
                          ))}
                        </select>
                        <input
                          value={editDraft.tagsStr}
                          onChange={(e) =>
                            setEditDraft({
                              ...editDraft,
                              tagsStr: e.target.value,
                            })
                          }
                          placeholder="标签，逗号分隔"
                          className="w-32 rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-xs"
                        />
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            setEditingId(null);
                            setEditDraft(null);
                          }}
                          className="rounded px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          data-testid={`pool-edit-save-${item.id}`}
                          onClick={async () => {
                            if (!editDraft.title.trim()) return;
                            try {
                              await api.updateChangeItem({
                                id: item.id,
                                title: editDraft.title.trim(),
                                description: editDraft.description,
                                kind: editDraft.kind,
                                priority: editDraft.priority,
                                status: editDraft.status,
                                tags: editDraft.tagsStr
                                  .split(/[,，]/)
                                  .map((t) => t.trim())
                                  .filter(Boolean),
                              });
                              setEditingId(null);
                              setEditDraft(null);
                              await loadPool(true);
                              onDataChanged();
                              onToast("已保存待改项", "success");
                            } catch (err) {
                              onToast(`保存失败: ${String(err)}`, "error");
                            }
                          }}
                          className="rounded bg-[var(--accent-solid)] px-3 py-1 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)]"
                        >
                          保存
                        </button>
                      </div>
                    </div>
                  </div>
                );
              }
              return (
                <div
                  key={item.id}
                  data-testid={`pool-row-${item.id}`}
                  onContextMenu={(e) => ctxMenu.open(e, item)}
                  className="group flex items-start gap-3 px-4 py-3 transition hover:bg-[var(--surface-subtle)]/45"
                >
                  {batchMode ? (
                    <input
                      type="checkbox"
                      data-testid={`pool-batch-checkbox-${item.id}`}
                      checked={checked}
                      onChange={() =>
                        setSelectedIds((prev) => {
                          const next = new Set(prev);
                          if (next.has(item.id)) next.delete(item.id);
                          else next.add(item.id);
                          return next;
                        })
                      }
                      className="mt-1 rounded border-[var(--border-hairline)] accent-[var(--accent-solid)]"
                    />
                  ) : (
                    <button
                      type="button"
                      data-testid={`pool-complete-${item.id}`}
                      onClick={async () => {
                        const isClosed =
                          item.status === "done" || item.status === "dropped";
                        const prevStatus = item.status;
                        const nextStatus: ChangeStatus = isClosed
                          ? "open"
                          : "done";
                        try {
                          await api.updateChangeItem({
                            id: item.id,
                            status: nextStatus,
                          });
                          await loadPool(true);
                          onDataChanged();
                          if (!isClosed) {
                            onToast(`已完成「${item.title}」`, "success", {
                              label: "撤销",
                              onClick: async () => {
                                try {
                                  await api.updateChangeItem({
                                    id: item.id,
                                    status: prevStatus,
                                  });
                                  await loadPool(true);
                                  onDataChanged();
                                  onToast(`已撤销完成「${item.title}」`, "info");
                                } catch (err) {
                                  onToast(`撤销失败: ${String(err)}`, "error");
                                }
                              },
                            });
                          } else {
                            onToast(`已重新打开「${item.title}」`, "info");
                          }
                        } catch (err) {
                          onToast(`更新状态失败: ${String(err)}`, "error");
                        }
                      }}
                      title={
                        item.status === "done" || item.status === "dropped"
                          ? "点击重新打开为待处理"
                          : "勾选标为已完成（5 秒内可撤销）"
                      }
                      className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-colors ${
                        item.status === "done"
                          ? "border-emerald-500 bg-emerald-500 text-white hover:bg-emerald-600"
                          : item.status === "dropped"
                          ? "border-[var(--border-strong)] bg-[var(--surface-subtle)] text-[var(--text-muted)] hover:border-[var(--accent)]"
                          : "border-[var(--border-strong)]/80 text-transparent hover:border-emerald-500 hover:bg-emerald-500/15 hover:text-emerald-600 dark:hover:text-emerald-400"
                      }`}
                    >
                      <Check className="h-2.5 w-2.5" />
                    </button>
                  )}

                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {isProjectNext && (
                        <span
                          data-testid={`pool-next-badge-${item.id}`}
                          className="inline-flex items-center rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--accent)]"
                        >
                          下一步
                        </span>
                      )}
                      <button
                        onClick={async () => {
                          const nextSt: ChangeStatus =
                            item.status === "open"
                              ? "in_progress"
                              : item.status === "in_progress"
                              ? "open"
                              : "open";
                          await api.updateChangeItem({
                            id: item.id,
                            status: nextSt,
                          });
                          await loadPool(true);
                          onDataChanged();
                        }}
                        title={
                          item.status === "open"
                            ? "点击切换为「进行中」"
                            : item.status === "in_progress"
                            ? "点击切回「待处理」"
                            : "点击重新打开"
                        }
                        className="cursor-pointer"
                      >
                        <ChangeStatusBadge status={item.status} />
                      </button>
                      <button
                        type="button"
                        data-testid={`pool-priority-${item.id}`}
                        onClick={async () => {
                          try {
                            await api.updateChangeItem({
                              id: item.id,
                              priority: NEXT_PRIORITY[item.priority],
                            });
                            await loadPool(true);
                            onDataChanged();
                          } catch (err) {
                            onToast(`切换优先级失败: ${String(err)}`, "error");
                          }
                        }}
                        title={`当前${PRIORITY_META[item.priority].label}优先级，点击切换`}
                        className={`inline-flex cursor-pointer items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-medium transition hover:opacity-80 ${PRIORITY_META[item.priority].badgeClass}`}
                      >
                        {PRIORITY_META[item.priority].label}优
                      </button>
                      <span
                        className={`text-sm font-medium ${
                          item.status === "done" || item.status === "dropped"
                            ? "text-[var(--text-muted)] line-through"
                            : "text-[var(--text-primary)]"
                        }`}
                      >
                        {item.title}
                      </span>
                    </div>

                    {item.description && (
                      <p className="mt-1 line-clamp-2 whitespace-pre-wrap text-xs text-[var(--text-secondary)]">
                        {item.description}
                      </p>
                    )}

                    <div className="mt-1.5 flex items-center gap-3 text-[11px] text-[var(--text-muted)]">
                      <button
                        onClick={() => onOpenProject(item.projectId)}
                        className="inline-flex items-center gap-1 font-medium text-[var(--accent)] hover:underline"
                      >
                        {item.projectName}
                        <ArrowUpRight className="h-3 w-3" />
                      </button>
                      <span>·</span>
                      <span>更新于 {formatRelativeTime(item.updatedAt)}</span>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    {isUnfinished && !isProjectNext && (
                      <button
                        type="button"
                        data-testid={`pool-promote-next-${item.id}`}
                        onClick={async () => {
                          try {
                            await api.promoteChangeItemToNext(item.id);
                            await loadPool(true);
                            onDataChanged();
                            onToast(
                              `已将「${item.title}」设为「${item.projectName}」的下一步`,
                              "success"
                            );
                          } catch (err) {
                            onToast(`设为下一步失败: ${String(err)}`, "error");
                          }
                        }}
                        title="置顶为所属项目的「下一步」"
                        className="rounded p-1 text-[var(--text-muted)] opacity-0 transition group-hover:opacity-100 hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]"
                      >
                        <ArrowUpToLine className="h-3.5 w-3.5" />
                      </button>
                    )}
                    {isUnfinished && (
                      <>
                        <button
                          type="button"
                          data-testid={`pool-launch-bg-${item.id}`}
                          disabled={bgBusyId !== null}
                          onClick={async () => {
                            const proj = projects.find(
                              (p) => p.id === item.projectId
                            );
                            const prompt = proj
                              ? await buildEnrichedPromptBundle(proj, [item], {
                                  includeContext: includePromptContext,
                                })
                              : `项目：${item.projectName}\n路径：${item.projectPath}\n\n请协助完成以下任务：\n- ${item.title}${item.description ? `\n  ${item.description}` : ""}`;
                            const wantWt =
                              useBgWorktree && Boolean(proj?.health.git.initialized);
                            setBgBusyId(item.id);
                            try {
                              const engine = resolveEffectiveEngine(proj, {
                                defaultAiEngine,
                                enabledAiEngines,
                              });
                              const effectiveWt =
                                (engine === "claude" || engine === "t3") && wantWt;
                              const out = await launchEngineBackground(
                                engine,
                                item.projectPath,
                                prompt,
                                effectiveWt,
                                item.title,
                                proj?.health.git.branch || "HEAD"
                              );
                              await api.batchMarkInProgress([item.id]);
                              await loadPool(true);
                              onDataChanged();
                              onToast(
                                `已通过 ${engineDisplayName(engine)} 派发「${item.title}」${effectiveWt ? "（独立 Worktree）" : ""} · ${out.split(/\r?\n/)[0]}`,
                                "success",
                                engine === "t3"
                                  ? {
                                      label: "打开 T3 查看",
                                      onClick: () => {
                                        api
                                          .openT3Project(
                                            item.projectPath,
                                            item.projectName
                                          )
                                          .catch((e) => onToast(String(e), "error"));
                                      },
                                    }
                                  : undefined
                              );
                            } catch (err) {
                              onToast(`后台派发失败: ${String(err)}`, "error");
                            } finally {
                              setBgBusyId(null);
                            }
                          }}
                          title={`无黑窗静默后台执行（claude --bg${useBgWorktree ? " --worktree" : ""}），进度与审批将由悬浮球实时提醒`}
                          className="inline-flex items-center gap-1 rounded-md border border-violet-500/35 bg-violet-500/10 px-2 py-1 text-[11px] font-medium text-violet-700 opacity-75 transition group-hover:opacity-100 hover:bg-violet-500/20 disabled:opacity-40 dark:text-violet-300"
                        >
                          {bgBusyId === item.id ? "派发中..." : "后台"}
                        </button>
                        <button
                          type="button"
                          data-testid={`pool-launch-claude-${item.id}`}
                          onClick={async () => {
                            const proj = projects.find(
                              (p) => p.id === item.projectId
                            );
                            const prompt = proj
                              ? await buildEnrichedPromptBundle(proj, [item], {
                                  includeContext: includePromptContext,
                                })
                              : `项目：${item.projectName}\n路径：${item.projectPath}\n\n请协助完成以下任务：\n- ${item.title}${item.description ? `\n  ${item.description}` : ""}`;
                            try {
                              const engine = resolveEffectiveEngine(proj, {
                                defaultAiEngine,
                                enabledAiEngines,
                              });
                              await launchEngineWithPrompt(
                                engine,
                                item.projectPath,
                                prompt,
                                item.title
                              );
                              await api.batchMarkInProgress([item.id]);
                              await loadPool(true);
                              onDataChanged();
                              onToast(
                                engine === "t3"
                                  ? `已在 T3 Code 派发线程「${item.title}」，并标为进行中`
                                  : `已带上「${item.title}」直启 ${engineDisplayName(engine)}，并标为进行中`,
                                "success",
                                engine === "t3"
                                  ? {
                                      label: "打开 T3 查看",
                                      onClick: () => {
                                        api
                                          .openT3Project(
                                            item.projectPath,
                                            item.projectName
                                          )
                                          .catch((e) => onToast(String(e), "error"));
                                      },
                                    }
                                  : undefined
                              );
                            } catch (err) {
                              onToast(`直启 Claude 失败: ${String(err)}`, "error");
                            }
                          }}
                          title="直接带上这条待改项启动 Claude 终端执行"
                          className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 text-[11px] font-medium text-emerald-700 opacity-75 transition group-hover:opacity-100 hover:bg-emerald-500/20 dark:text-emerald-300"
                        >
                          <Play className="h-3 w-3" />
                          执行
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      data-testid={`pool-edit-${item.id}`}
                      onClick={() => {
                        setEditingId(item.id);
                        setEditDraft({
                          title: item.title,
                          description: item.description,
                          kind: item.kind,
                          priority: item.priority,
                          status: item.status,
                          tagsStr: item.tags.join(", "),
                        });
                      }}
                      title="编辑"
                      className="rounded p-1 text-[var(--text-muted)] opacity-0 transition group-hover:opacity-100 hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                    >
                      <Edit3 className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      data-testid={`pool-delete-${item.id}`}
                      onClick={async () => {
                        const snapshot: ChangeItem = {
                          id: item.id,
                          projectId: item.projectId,
                          title: item.title,
                          description: item.description,
                          kind: item.kind,
                          priority: item.priority,
                          status: item.status,
                          tags: [...item.tags],
                          sortOrder: item.sortOrder,
                          createdAt: item.createdAt,
                          updatedAt: item.updatedAt,
                          completedAt: item.completedAt,
                        };
                        try {
                          await api.deleteChangeItem(item.id);
                          await loadPool(true);
                          onDataChanged();
                          onToast(`已删除「${item.title}」`, "info", {
                            label: "撤销",
                            onClick: async () => {
                              try {
                                await api.restoreChangeItem(snapshot);
                                await loadPool(true);
                                onDataChanged();
                                onToast(`已恢复「${snapshot.title}」`, "success");
                              } catch (err) {
                                onToast(`恢复失败: ${String(err)}`, "error");
                              }
                            },
                          });
                        } catch (err) {
                          onToast(`删除失败: ${String(err)}`, "error");
                        }
                      }}
                      title="删除（5 秒内可撤销）"
                      className="rounded p-1 text-[var(--text-muted)] opacity-0 transition group-hover:opacity-100 hover:bg-rose-500/10 hover:text-rose-500"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {ctxMenu.state && (() => {
        const item = ctxMenu.state.data;
        const proj = projectById.get(item.projectId);
        const resolvePrompt = async () =>
          proj
            ? buildEnrichedPromptBundle(proj, [item], {
                includeContext: includePromptContext,
              })
            : `项目：${item.projectName}\n路径：${item.projectPath}\n\n请协助完成以下任务：\n- ${item.title}${item.description ? `\n  ${item.description}` : ""}`;
        const isUnfinished = item.status === "open" || item.status === "in_progress";
        const isProjectNext = proj?.nextChange?.id === item.id;
        const statusOrder: ChangeStatus[] = ["open", "in_progress", "done", "dropped"];

        const dispatchToEngine = async (engine: AiEngine, background = false) => {
          try {
            const prompt = await resolvePrompt();
            if (background) {
              const out = await launchEngineBackground(
                engine,
                item.projectPath,
                prompt,
                useBgWorktree && Boolean(proj?.health.git.initialized),
                item.title,
                proj?.health.git.branch || "HEAD"
              );
              await api.batchMarkInProgress([item.id]);
              await loadPool(true);
              onDataChanged();
              onToast(
                `已通过 ${engineDisplayName(engine)} 后台派发「${item.title}」· ${out.split(/\r?\n/)[0]}`,
                "success"
              );
            } else {
              await launchEngineWithPrompt(
                engine,
                item.projectPath,
                prompt,
                item.title
              );
              await api.batchMarkInProgress([item.id]);
              await loadPool(true);
              onDataChanged();
              onToast(`已启动 ${engineDisplayName(engine)} 执行「${item.title}」`, "success");
            }
          } catch (err) {
            onToast(`派发失败: ${String(err)}`, "error");
          }
        };

        const menuItems: ContextMenuEntry[] = [
          {
            type: "header",
            label: item.title,
            badge: item.projectName,
          },
          { type: "separator" },
        ];

        if (isUnfinished) {
          const dispatchEntries: ContextMenuEntry[] = [];
          if (enabledAiEngines.includes("claude")) {
            dispatchEntries.push({
              type: "item",
              id: "dispatch-claude",
              label: "派发给 Claude Code 终端",
              icon: <Play className="h-3.5 w-3.5" />,
              tone: "accent",
              onSelect: () => void dispatchToEngine("claude", false),
            });
            dispatchEntries.push({
              type: "item",
              id: "dispatch-claude-bg",
              label: "Claude 后台静默执行 (--bg)",
              icon: <Send className="h-3.5 w-3.5" />,
              onSelect: () => void dispatchToEngine("claude", true),
            });
          }
          if (enabledAiEngines.includes("agy")) {
            dispatchEntries.push({
              type: "item",
              id: "dispatch-agy",
              label: "派发给 Antigravity (AGY)",
              icon: <Sparkles className="h-3.5 w-3.5" />,
              tone: "indigo",
              onSelect: () => void dispatchToEngine("agy", false),
            });
          }
          if (enabledAiEngines.includes("t3")) {
            dispatchEntries.push({
              type: "item",
              id: "dispatch-t3",
              label: "在 T3 Code 新建线程执行",
              icon: <Sparkles className="h-3.5 w-3.5" />,
              onSelect: () => void dispatchToEngine("t3", true),
            });
          }
          if (enabledAiEngines.includes("codex")) {
            dispatchEntries.push(
              {
                type: "item",
                id: "dispatch-codex",
                label: "派发给 Codex CLI",
                icon: <Terminal className="h-3.5 w-3.5" />,
                tone: "warning",
                onSelect: () => void dispatchToEngine("codex", false),
              },
              {
                type: "item",
                id: "dispatch-codex-bg",
                label: "Codex 后台静默执行 (exec)",
                icon: <Send className="h-3.5 w-3.5" />,
                onSelect: () => void dispatchToEngine("codex", true),
              }
            );
          }
          if (dispatchEntries.length > 0) {
            menuItems.push({
              type: "submenu",
              id: "dispatch-ai",
              label: "派发给 AI 执行",
              icon: <Sparkles className="h-3.5 w-3.5" />,
              tone: "accent",
              items: dispatchEntries,
            });
          }
        }

        menuItems.push(
          {
            type: "submenu",
            id: "change-status",
            label: "更改状态",
            icon: <Layers className="h-3.5 w-3.5" />,
            badge: STATUS_META[item.status].label,
            items: statusOrder.map((st) => ({
              type: "item" as const,
              id: `status-${st}`,
              label: STATUS_META[st].label,
              checked: item.status === st,
              onSelect: async () => {
                if (st === item.status) return;
                const prevStatus = item.status;
                try {
                  await api.updateChangeItem({ id: item.id, status: st });
                  await loadPool(true);
                  onDataChanged();
                  onToast(
                    `已将「${item.title}」设为 ${STATUS_META[st].label}`,
                    "success",
                    {
                      label: "撤销",
                      onClick: async () => {
                        await api.updateChangeItem({ id: item.id, status: prevStatus });
                        await loadPool(true);
                        onDataChanged();
                      },
                    }
                  );
                } catch (err) {
                  onToast(`更新状态失败: ${String(err)}`, "error");
                }
              },
            })),
          },
          {
            type: "submenu",
            id: "change-priority",
            label: "设置优先级",
            icon: <Flag className="h-3.5 w-3.5" />,
            badge: PRIORITY_META[item.priority].label,
            items: PRIORITY_ORDER.map((pr) => ({
              type: "item" as const,
              id: `prio-${pr}`,
              label: `${PRIORITY_META[pr].label}优先级`,
              checked: item.priority === pr,
              onSelect: async () => {
                if (pr === item.priority) return;
                const prevPriority = item.priority;
                try {
                  await api.updateChangeItem({ id: item.id, priority: pr });
                  await loadPool(true);
                  onDataChanged();
                  onToast(
                    `已将「${item.title}」设为${PRIORITY_META[pr].label}优先级`,
                    "success",
                    {
                      label: "撤销",
                      onClick: async () => {
                        await api.updateChangeItem({ id: item.id, priority: prevPriority });
                        await loadPool(true);
                        onDataChanged();
                      },
                    }
                  );
                } catch (err) {
                  onToast(`更新优先级失败: ${String(err)}`, "error");
                }
              },
            })),
          }
        );

        if (isUnfinished && !isProjectNext) {
          menuItems.push({
            type: "item",
            id: "promote-next",
            label: "置顶为项目「下一步」",
            icon: <ArrowUpToLine className="h-3.5 w-3.5" />,
            onSelect: async () => {
              try {
                await api.promoteChangeItemToNext(item.id);
                await loadPool(true);
                onDataChanged();
                onToast(`已将「${item.title}」设为「${item.projectName}」的下一步`, "success");
              } catch (err) {
                onToast(`设为下一步失败: ${String(err)}`, "error");
              }
            },
          });
        }

        menuItems.push(
          { type: "separator" },
          {
            type: "item",
            id: "copy-prompt",
            label: "复制任务 Prompt 包",
            icon: <Copy className="h-3.5 w-3.5" />,
            onSelect: () => {
              resolvePrompt()
                .then((p) => copyTextToClipboard(p))
                .then(() => onToast("已复制任务 Prompt 包", "success"))
                .catch((err) => onToast(String(err), "error"));
            },
          },
          {
            type: "item",
            id: "open-project",
            label: `前往所属项目：${item.projectName}`,
            icon: <ArrowUpRight className="h-3.5 w-3.5" />,
            onSelect: () => onOpenProject(item.projectId),
          },
          {
            type: "item",
            id: "edit-item",
            label: "编辑待改项",
            icon: <Edit3 className="h-3.5 w-3.5" />,
            onSelect: () => {
              setEditingId(item.id);
              setEditDraft({
                title: item.title,
                description: item.description,
                kind: item.kind,
                priority: item.priority,
                status: item.status,
                tagsStr: item.tags.join(", "),
              });
            },
          },
          { type: "separator" },
          {
            type: "item",
            id: "delete-item",
            label: "删除待改项（5 秒内可撤销）",
            icon: <Trash2 className="h-3.5 w-3.5" />,
            tone: "danger",
            onSelect: async () => {
              const snapshot: ChangeItem = {
                id: item.id,
                projectId: item.projectId,
                title: item.title,
                description: item.description,
                kind: item.kind,
                priority: item.priority,
                status: item.status,
                tags: [...item.tags],
                sortOrder: item.sortOrder,
                createdAt: item.createdAt,
                updatedAt: item.updatedAt,
                completedAt: item.completedAt,
              };
              try {
                await api.deleteChangeItem(item.id);
                await loadPool(true);
                onDataChanged();
                onToast(`已删除「${item.title}」`, "info", {
                  label: "撤销",
                  onClick: async () => {
                    await api.restoreChangeItem(snapshot);
                    await loadPool(true);
                    onDataChanged();
                    onToast(`已恢复「${snapshot.title}」`, "success");
                  },
                });
              } catch (err) {
                onToast(`删除失败: ${String(err)}`, "error");
              }
            },
          }
        );

        return (
          <ContextMenu
            x={ctxMenu.state.x}
            y={ctxMenu.state.y}
            items={menuItems}
            onClose={ctxMenu.close}
          />
        );
      })()}
    </div>
  );
}
