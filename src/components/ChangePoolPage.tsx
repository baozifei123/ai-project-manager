import {
  ArrowUpRight,
  ChevronDown,
  Copy,
  Play,
  Plus,
  Search,
  Send,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api, copyTextToClipboard } from "../api";
import { buildPromptBundle, formatRelativeTime } from "../lib/promptBundle";
import {
  KIND_META,
  NEXT_CHANGE_STATUS,
  PRIORITY_META,
  projectTitle,
  type ChangeKind,
  type GlobalChangeItem,
  type Priority,
  type ProjectView,
} from "../types";
import { ChangeStatusBadge } from "./HealthBadges";

export function ChangePoolPage({
  projects,
  onOpenProject,
  onDataChanged,
  onToast,
}: {
  projects: ProjectView[];
  onOpenProject: (projectId: string) => void;
  onDataChanged: () => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [items, setItems] = useState<GlobalChangeItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [includeClosed, setIncludeClosed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem("ai-pm-pool-include-closed-v1") === "1";
    } catch {
      return false;
    }
  });
  const [captureOpen, setCaptureOpen] = useState(false);
  const [search, setSearch] = useState(() => {
    try {
      return window.sessionStorage.getItem("ai-pm-pool-search-v1") ?? "";
    } catch {
      return "";
    }
  });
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
    if (!silent) setLoading(true);
    try {
      const data = await api.listGlobalChangeItems(includeClosed);
      setItems(data);
    } catch (err) {
      onToast(`加载全局待改池失败: ${String(err)}`, "error");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadPool();
  }, [includeClosed]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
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
  }, [items, search, projectFilter, priorityFilter, kindFilter]);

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
        chunks.push(buildPromptBundle(proj, group));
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

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Header */}
      <div className="shrink-0 space-y-3 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-6 py-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <h1 className="text-base font-semibold tracking-tight text-[var(--text-primary)]">
              待改池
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
                className="w-56 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1.5 pr-7 pl-8 text-xs text-[var(--text-primary)] focus:border-sky-500 focus:outline-none"
              />
              {search && (
                <button
                  onClick={() => setSearch("")}
                  className="absolute top-1/2 right-2 -translate-y-1/2 text-[var(--text-muted)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            <select
              value={projectFilter}
              onChange={(e) => setProjectFilter(e.target.value)}
              className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
            >
              <option value="all">全部项目</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {projectTitle(p)}
                </option>
              ))}
            </select>

            <select
              value={priorityFilter}
              onChange={(e) =>
                setPriorityFilter(e.target.value as Priority | "all")
              }
              className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
            >
              <option value="all">全部优先级</option>
              {(Object.keys(PRIORITY_META) as Priority[]).map((p) => (
                <option key={p} value={p}>
                  {PRIORITY_META[p].label}优先级
                </option>
              ))}
            </select>

            <select
              value={kindFilter}
              onChange={(e) =>
                setKindFilter(e.target.value as ChangeKind | "all")
              }
              className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
            >
              <option value="all">全部类型</option>
              {(Object.keys(KIND_META) as ChangeKind[]).map((k) => (
                <option key={k} value={k}>
                  {KIND_META[k].label}
                </option>
              ))}
            </select>

            <label className="flex cursor-pointer items-center gap-1.5 text-xs text-[var(--text-secondary)] select-none">
              <input
                type="checkbox"
                checked={includeClosed}
                onChange={(e) => setIncludeClosed(e.target.checked)}
                className="rounded border-[var(--border-hairline)] accent-sky-600"
              />
              包含已关闭
            </label>
            <button
              onClick={() => setCaptureOpen((v) => !v)}
              className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                captureOpen
                  ? "bg-sky-500/12 text-sky-700 dark:text-sky-300"
                  : "bg-sky-600 text-white hover:bg-sky-700"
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
            className="rounded-md bg-sky-600 px-3 py-1 text-xs font-medium text-white hover:bg-sky-700 disabled:opacity-40"
          >
            添加
          </button>
        </form>
        )}
      </div>

      {/* Body */}
      <div className="flex-1 overflow-y-auto p-6">
        {selectedItems.length > 0 && (
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-sky-500/35 bg-sky-500/10 px-4 py-2.5 text-xs">
            <span className="font-medium text-sky-700 dark:text-sky-300">
              已勾选 {selectedItems.length} 条（覆盖 {selectedProjectIds.length} 个项目）
            </span>
            <div className="flex items-center gap-2">
              <button
                onClick={() => handleCopyBundle(false)}
                className="inline-flex items-center gap-1 rounded-md border border-sky-500/40 bg-[var(--surface-panel)] px-2.5 py-1 font-medium text-sky-700 dark:text-sky-300"
              >
                <Copy className="h-3.5 w-3.5" />
                复制 Prompt
              </button>
              <button
                onClick={() => handleCopyBundle(true)}
                className="inline-flex items-center gap-1 rounded-md bg-sky-600 px-2.5 py-1 font-medium text-white hover:bg-sky-700"
              >
                <Send className="h-3.5 w-3.5" />
                复制并标为进行中
              </button>
              <button
                onClick={() => setSelectedIds(new Set())}
                className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                取消
              </button>
            </div>
          </div>
        )}

        {loading && items.length === 0 ? (
          <div className="py-16 text-center text-xs text-[var(--text-muted)]">
            正在加载待改池...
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
              return (
                <div
                  key={item.id}
                  className="group flex items-start gap-3 px-4 py-3 transition hover:bg-[var(--surface-subtle)]/45"
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() =>
                      setSelectedIds((prev) => {
                        const next = new Set(prev);
                        if (next.has(item.id)) next.delete(item.id);
                        else next.add(item.id);
                        return next;
                      })
                    }
                    className="mt-1 rounded border-[var(--border-hairline)] accent-sky-600"
                  />

                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <button
                        onClick={async () => {
                          await api.updateChangeItem({
                            id: item.id,
                            status: NEXT_CHANGE_STATUS[item.status],
                          });
                          await loadPool(true);
                          onDataChanged();
                        }}
                        title="点击切换状态"
                        className="cursor-pointer"
                      >
                        <ChangeStatusBadge status={item.status} />
                      </button>
                      <span
                        title={`${PRIORITY_META[item.priority].label}优先级 · ${KIND_META[item.kind].label}`}
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${PRIORITY_META[item.priority].dotClass}`}
                      />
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
                        className="inline-flex items-center gap-1 font-medium text-sky-600 hover:underline dark:text-sky-400"
                      >
                        {item.projectName}
                        <ArrowUpRight className="h-3 w-3" />
                      </button>
                      <span>·</span>
                      <span>更新于 {formatRelativeTime(item.updatedAt)}</span>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    {item.status !== "done" && item.status !== "dropped" && (
                      <button
                        type="button"
                        data-testid={`pool-launch-claude-${item.id}`}
                        onClick={async () => {
                          const proj = projects.find(
                            (p) => p.id === item.projectId
                          );
                          const prompt = proj
                            ? buildPromptBundle(proj, [item])
                            : `项目：${item.projectName}\n路径：${item.projectPath}\n\n请协助完成以下任务：\n- ${item.title}${item.description ? `\n  ${item.description}` : ""}`;
                          try {
                            await api.openClaudeWithPromptTerminal(
                              item.projectPath,
                              prompt
                            );
                            await api.batchMarkInProgress([item.id]);
                            await loadPool(true);
                            onDataChanged();
                            onToast(
                              `已带上「${item.title}」直启 Claude，并标为进行中`,
                              "success"
                            );
                          } catch (err) {
                            onToast(`直启 Claude 失败: ${String(err)}`, "error");
                          }
                        }}
                        title="直接带上这条待改项启动 Claude 执行"
                        className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 text-[11px] font-medium text-emerald-700 opacity-75 transition group-hover:opacity-100 hover:bg-emerald-500/20 dark:text-emerald-300"
                      >
                        <Play className="h-3 w-3" />
                        执行
                      </button>
                    )}
                    <button
                      onClick={async () => {
                        await api.deleteChangeItem(item.id);
                        await loadPool(true);
                        onDataChanged();
                      }}
                      title="删除"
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
    </div>
  );
}
