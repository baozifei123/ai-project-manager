import {
  Check,
  ChevronDown,
  ChevronRight,
  FileBarChart2,
  Flame,
  Pin,
  Play,
  Plus,
  ShieldAlert,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { engineShortTag, resolveEffectiveEngine } from "../lib/aiEngine";
import {
  projectTitle,
  type AiEngine,
  type GlobalChangeItem,
  type ProjectView,
} from "../types";

const EXPANDED_KEY = "ai-pm-today-focus-strip-expanded-v1";

export function TodayFocusStrip({
  projects,
  defaultAiEngine = "claude",
  enabledAiEngines = ["claude", "agy", "t3"],
  onOpenProject,
  onOpenChangePool,
  onOpenReport,
  onQuickCaptureForProject,
  onContinueEngine,
  onDataChanged,
  onToast,
}: {
  projects: ProjectView[];
  defaultAiEngine?: AiEngine;
  enabledAiEngines?: AiEngine[];
  onOpenProject: (id: string) => void;
  onOpenChangePool: () => void;
  onOpenReport?: () => void;
  onQuickCaptureForProject?: (projectId: string) => void;
  onContinueEngine: (path: string) => void;
  onDataChanged: () => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [expanded, setExpanded] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem(EXPANDED_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [highItems, setHighItems] = useState<GlobalChangeItem[]>([]);
  const [loadingChanges, setLoadingChanges] = useState(false);

  useEffect(() => {
    try {
      window.localStorage.setItem(EXPANDED_KEY, expanded ? "1" : "0");
    } catch {}
  }, [expanded]);

  useEffect(() => {
    if (!expanded) return;
    let cancelled = false;
    setLoadingChanges(true);
    api
      .listGlobalChangeItems(false)
      .then((rows) => {
        if (cancelled) return;
        setHighItems(
          rows
            .filter(
              (r) =>
                r.priority === "high" &&
                (r.status === "open" || r.status === "in_progress")
            )
            .slice(0, 6)
        );
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingChanges(false);
      });
    return () => {
      cancelled = true;
    };
  }, [expanded, projects]);

  const projectById = useMemo(() => {
    const m = new Map<string, ProjectView>();
    for (const p of projects) m.set(p.id, p);
    return m;
  }, [projects]);

  const stats = useMemo(() => {
    const activeVisible = projects.filter(
      (p) => p.stage !== "archived" && !p.isHidden
    );
    const highPriorityCount = activeVisible.reduce(
      (sum, p) => sum + p.highPriorityCount,
      0
    );
    const pinnedProjects = activeVisible.filter((p) => p.isPinned);
    const deliveryAlerts = activeVisible.filter((p) => {
      if (p.isMissing || p.projectKind === "general") return false;
      const isActive = p.stage === "active" || p.stage === "maintained";
      if (!isActive) return false;
      const needsPush = !p.skipGithubCheck && p.delivery.githubState === "ahead";
      const verMismatch =
        !p.skipVersionCheck &&
        (!p.delivery.versionConsistent || p.delivery.hasUnversionedArtifact);
      const needsReview = !p.skipReviewCheck && p.delivery.needsReview;
      return needsPush || verMismatch || needsReview;
    });
    return {
      highPriorityCount,
      pinnedProjects,
      deliveryAlerts,
    };
  }, [projects]);

  const handleDoneHighItem = async (item: GlobalChangeItem) => {
    try {
      await api.updateChangeItem({ id: item.id, status: "done" });
      setHighItems((prev) => prev.filter((x) => x.id !== item.id));
      onDataChanged();
      onToast(`已完成高优待改「${item.title}」`, "success");
    } catch (err) {
      onToast(`标记完成失败: ${String(err)}`, "error");
    }
  };

  return (
    <div
      data-testid="today-focus-strip"
      className="mx-5 mt-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]/90 shadow-2xs"
    >
      {/* Compact 1-line summary bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-xs">
        <button
          type="button"
          data-testid="today-focus-toggle"
          onClick={() => setExpanded((v) => !v)}
          className="flex min-w-0 flex-wrap items-center gap-2.5 text-left transition hover:opacity-85"
        >
          <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
            {expanded ? (
              <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 text-[var(--text-muted)]" />
            )}
            <Flame className="h-3.5 w-3.5 text-rose-500" />
            今日聚焦
          </span>

          <span className="h-3 w-px bg-[var(--border-hairline)]" />

          <span
            className={`inline-flex items-center gap-1 font-medium ${
              stats.highPriorityCount > 0
                ? "text-rose-600 dark:text-rose-300"
                : "text-[var(--text-muted)]"
            }`}
          >
            <strong className="font-mono">{stats.highPriorityCount}</strong> 高优待改
          </span>

          <span className="text-[var(--border-strong)]">·</span>

          <span
            className={`inline-flex items-center gap-1 font-medium ${
              stats.deliveryAlerts.length > 0
                ? "text-amber-700 dark:text-amber-300"
                : "text-[var(--text-muted)]"
            }`}
          >
            <strong className="font-mono">{stats.deliveryAlerts.length}</strong> 待交付提醒
          </span>

          <span className="text-[var(--border-strong)]">·</span>

          <span className="inline-flex items-center gap-1 text-[var(--text-secondary)]">
            <Pin className="h-3 w-3 text-amber-500" />
            <strong className="font-mono">{stats.pinnedProjects.length}</strong> 置顶项目
          </span>
        </button>

        <div className="flex items-center gap-2">
          {onOpenReport && (
            <button
              type="button"
              onClick={onOpenReport}
              className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            >
              <FileBarChart2 className="h-3 w-3 text-violet-500" />
              复盘统计
            </button>
          )}
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            {expanded ? "收起" : "展开聚焦"}
          </button>
        </div>
      </div>

      {/* Expanded actionable focus cards */}
      {expanded && (
        <div
          data-testid="today-focus-body"
          className="grid grid-cols-1 gap-3 border-t border-[var(--border-hairline)] p-3.5 lg:grid-cols-2"
        >
          {/* Left: High Priority Changes */}
          <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3">
            <div className="mb-2 flex items-center justify-between text-xs">
              <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                <Flame className="h-3.5 w-3.5 text-rose-500" />
                高优先级待改项
              </span>
              <button
                type="button"
                onClick={onOpenChangePool}
                className="text-[11px] text-sky-600 hover:underline dark:text-sky-400"
              >
                前往待改池 →
              </button>
            </div>
            {loadingChanges ? (
              <div className="py-3 text-center text-[11px] text-[var(--text-muted)]">
                加载中...
              </div>
            ) : highItems.length === 0 ? (
              <div className="py-3 text-center text-[11px] text-[var(--text-muted)]">
                暂无高优先级待改项，节奏很好
              </div>
            ) : (
              <div className="space-y-1.5">
                {highItems.map((item) => {
                  const proj = projectById.get(item.projectId);
                  return (
                    <div
                      key={item.id}
                      className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)]/70 bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs"
                    >
                      <button
                        type="button"
                        onClick={() => handleDoneHighItem(item)}
                        title="标为已完成"
                        className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-[var(--border-strong)] text-transparent transition hover:border-emerald-500 hover:bg-emerald-500/15 hover:text-emerald-600"
                      >
                        <Check className="h-2.5 w-2.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenProject(item.projectId)}
                        className="min-w-0 flex-1 truncate text-left text-[var(--text-primary)] hover:text-sky-600 dark:hover:text-sky-400"
                      >
                        {item.title}
                      </button>
                      {proj && (
                        <span className="max-w-[100px] shrink-0 truncate rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                          {projectTitle(proj)}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Right: Pinned Projects + Delivery Alerts */}
          <div className="space-y-2.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3">
            <div className="flex items-center justify-between text-xs">
              <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                <Pin className="h-3.5 w-3.5 text-amber-500" />
                置顶焦点项目
              </span>
              <span className="text-[11px] text-[var(--text-muted)]">
                点击一键直达默认引擎
              </span>
            </div>

            {stats.pinnedProjects.length === 0 ? (
              <div className="py-2 text-center text-[11px] text-[var(--text-muted)]">
                暂未置顶项目（点击项目左侧星标即可置顶）
              </div>
            ) : (
              <div className="space-y-1.5">
                {stats.pinnedProjects.slice(0, 4).map((p) => {
                  const eff = resolveEffectiveEngine(p, {
                    defaultAiEngine,
                    enabledAiEngines,
                  });
                  return (
                    <div
                      key={p.id}
                      className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)]/70 bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs"
                    >
                      <button
                        type="button"
                        onClick={() => onOpenProject(p.id)}
                        className="min-w-0 flex-1 text-left"
                      >
                        <div className="truncate font-medium text-[var(--text-primary)] hover:text-sky-600 dark:hover:text-sky-400">
                          {projectTitle(p)}
                        </div>
                        {p.nextChange && (
                          <div className="truncate text-[10.5px] text-[var(--text-muted)]">
                            下一步：{p.nextChange.title}
                          </div>
                        )}
                      </button>
                      <div className="flex shrink-0 items-center gap-1">
                        {onQuickCaptureForProject && (
                          <button
                            type="button"
                            onClick={() => onQuickCaptureForProject(p.id)}
                            title="快速记一条待改"
                            className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                          >
                            <Plus className="h-3.5 w-3.5" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => onContinueEngine(p.path)}
                          className="inline-flex items-center gap-1 rounded-md bg-sky-500/12 px-2 py-1 text-[11px] font-medium text-sky-700 hover:bg-sky-500/20 dark:text-sky-300"
                        >
                          <Play className="h-3 w-3" />
                          {engineShortTag(eff)}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {stats.deliveryAlerts.length > 0 && (
              <div className="border-t border-[var(--border-hairline)] pt-2">
                <div className="mb-1.5 flex items-center gap-1 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                  <ShieldAlert className="h-3.5 w-3.5" />
                  待交付 / 待推送提醒（{stats.deliveryAlerts.length}）
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {stats.deliveryAlerts.slice(0, 6).map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => onOpenProject(p.id)}
                      className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-[11px] text-amber-800 hover:bg-amber-500/18 dark:text-amber-200"
                    >
                      {projectTitle(p)}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
