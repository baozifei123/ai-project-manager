import {
  Code2,
  EyeOff,
  FolderKanban,
  FolderPlus,
  ListChecks,
  Palette,
  Pin,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Sparkles,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  PRIORITY_RANK,
  STAGE_META,
  projectTitle,
  type ProjectView,
} from "../types";
import type { NavTab } from "./Sidebar";

interface PaletteItem {
  id: string;
  kind: "action" | "project";
  title: string;
  subtitle: string;
  badge?: string;
  dotClass?: string;
  pinned?: boolean;
  projectPath?: string;
  onSelect: () => void;
}

export function CommandPalette({
  open,
  onClose,
  projects,
  onOpenProject,
  onContinueClaude,
  onOpenEditor,
  onSelectTab,
  onRefreshAll,
  onAddManualProject,
  onQuickCapture,
  onSmartHideStale,
  onToggleOverviewHidden,
  onCycleVisualPreset,
  onOpenShortcuts,
}: {
  open: boolean;
  onClose: () => void;
  projects: ProjectView[];
  onOpenProject: (id: string) => void;
  onContinueClaude?: (path: string) => void;
  onOpenEditor?: (path: string) => void;
  onSelectTab: (tab: NavTab) => void;
  onRefreshAll: () => void;
  onAddManualProject: () => void;
  onQuickCapture?: () => void;
  onSmartHideStale?: () => void;
  onToggleOverviewHidden?: () => void;
  onCycleVisualPreset?: () => void;
  onOpenShortcuts?: () => void;
}) {
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIdx(0);
      window.setTimeout(() => inputRef.current?.focus(), 10);
    }
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    const q = query.trim().toLowerCase();

    const projectItems: PaletteItem[] = [...projects]
      .sort((a, b) => {
        if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
        const pr = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
        if (pr !== 0) return pr;
        return (
          (b.claudeActivity.lastActiveTs ?? 0) -
          (a.claudeActivity.lastActiveTs ?? 0)
        );
      })
      .filter((p) => {
        if (!q) return p.stage !== "archived" && !p.isHidden;
        const hay = [
          p.displayName ?? "",
          p.folderName,
          p.path,
          p.groupName ?? "",
          p.currentFocus,
          p.nextChange?.title ?? "",
          p.tags.join(" "),
        ]
          .join(" ")
          .toLowerCase();
        return hay.includes(q);
      })
      .slice(0, 12)
      .map((p) => {
        const pending = p.openChangeCount + p.inProgressChangeCount;
        const subtitleCore = p.nextChange?.title || p.currentFocus || p.path;
        return {
          id: `proj:${p.id}`,
          kind: "project",
          title: projectTitle(p),
          subtitle: p.groupName ? `[${p.groupName}] ${subtitleCore}` : subtitleCore,
          badge: pending > 0 ? `${pending} 待改` : STAGE_META[p.stage].shortLabel,
          dotClass: STAGE_META[p.stage].dotClass,
          pinned: p.isPinned,
          projectPath: p.isMissing ? undefined : p.path,
          onSelect: () => {
            onClose();
            onOpenProject(p.id);
          },
        };
      });

    const rawActions: PaletteItem[] = [
      ...(onQuickCapture
        ? [
            {
              id: "act:capture",
              kind: "action" as const,
              title: "快速记一条待改项",
              subtitle: "Ctrl+Shift+N · 在任意页面 1 秒记录待改需求",
              onSelect: () => {
                onClose();
                onQuickCapture();
              },
            },
          ]
        : []),
      ...(onSmartHideStale
        ? [
            {
              id: "act:smart-hide",
              kind: "action" as const,
              title: "一键智能隐身超期 Agent 会话",
              subtitle: "按当前阈值将超期且非运行中会话收进保险箱",
              onSelect: () => {
                onClose();
                onSmartHideStale();
              },
            },
          ]
        : []),
      ...(onToggleOverviewHidden
        ? [
            {
              id: "act:toggle-hidden",
              kind: "action" as const,
              title: "切换项目总览隐藏区显示",
              subtitle: "在项目总览底部显示或收起已隐藏与已归档项目",
              onSelect: () => {
                onClose();
                onToggleOverviewHidden();
              },
            },
          ]
        : []),
      ...(onCycleVisualPreset
        ? [
            {
              id: "act:preset",
              kind: "action" as const,
              title: "切换界面视觉风格预设",
              subtitle: "在精密中性 / 暖纸柔光 / 深海曜石之间快速循环切换",
              onSelect: () => {
                onClose();
                onCycleVisualPreset();
              },
            },
          ]
        : []),
      ...(onOpenShortcuts
        ? [
            {
              id: "act:shortcuts",
              kind: "action" as const,
              title: "查看快捷键速查表",
              subtitle: "按 ? 随时呼出所有页面导航、快速记录与全局热键",
              onSelect: () => {
                onClose();
                onOpenShortcuts();
              },
            },
          ]
        : []),
      {
        id: "act:today",
        kind: "action",
        title: "前往今日聚焦",
        subtitle: "查看置顶项目、高优待改项与交付提醒",
        onSelect: () => {
          onClose();
          onSelectTab("today");
        },
      },
      {
        id: "act:overview",
        kind: "action",
        title: "前往项目总览",
        subtitle: "查看全部项目、看板视图与工程基建矩阵",
        onSelect: () => {
          onClose();
          onSelectTab("overview");
        },
      },
      {
        id: "act:pool",
        kind: "action",
        title: "前往全局待改池",
        subtitle: "跨项目查看和直启 Claude 执行待改需求",
        onSelect: () => {
          onClose();
          onSelectTab("pool");
        },
      },
      {
        id: "act:stealth",
        kind: "action",
        title: "前往 Agent View 隐身管理",
        subtitle: "智能隐身、按项目全选、行内备注与可折叠保险箱",
        onSelect: () => {
          onClose();
          onSelectTab("stealth");
        },
      },
      {
        id: "act:report",
        kind: "action",
        title: "生成进展复盘周报",
        subtitle: "汇总近 7 / 30 天完成项、进度日志与 Git 提交",
        onSelect: () => {
          onClose();
          onSelectTab("report");
        },
      },
      {
        id: "act:refresh",
        kind: "action",
        title: "刷新全部工程状态",
        subtitle: "重新扫描 Git / Init / CodeGraph / 交付状态",
        onSelect: () => {
          onClose();
          onRefreshAll();
        },
      },
      {
        id: "act:add",
        kind: "action",
        title: "批量导入项目目录",
        subtitle: "从 Agent View 发现或本地多选文件夹批量纳入追踪",
        onSelect: () => {
          onClose();
          onAddManualProject();
        },
      },
      {
        id: "act:settings",
        kind: "action",
        title: "打开扫描与设置",
        subtitle: "配置视觉风格预设、托盘、开机自启、扫描根目录与 MCP 桥接",
        onSelect: () => {
          onClose();
          onSelectTab("settings");
        },
      },
    ];
    const actions = rawActions.filter(
      (a) =>
        !q ||
        a.title.toLowerCase().includes(q) ||
        a.subtitle.toLowerCase().includes(q)
    );

    return [...projectItems, ...actions];
  }, [
    projects,
    query,
    onClose,
    onOpenProject,
    onSelectTab,
    onRefreshAll,
    onAddManualProject,
    onQuickCapture,
    onSmartHideStale,
    onToggleOverviewHidden,
    onCycleVisualPreset,
    onOpenShortcuts,
  ]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  if (!open) return null;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIdx((i) => (items.length === 0 ? 0 : (i + 1) % items.length));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIdx((i) =>
        items.length === 0 ? 0 : (i - 1 + items.length) % items.length
      );
    } else if (e.key === "Enter" && items[activeIdx]) {
      e.preventDefault();
      const cur = items[activeIdx];
      if (
        cur.kind === "project" &&
        cur.projectPath &&
        (e.ctrlKey || e.metaKey) &&
        onContinueClaude
      ) {
        onClose();
        onContinueClaude(cur.projectPath);
        return;
      }
      if (
        cur.kind === "project" &&
        cur.projectPath &&
        e.altKey &&
        onOpenEditor
      ) {
        onClose();
        onOpenEditor(cur.projectPath);
        return;
      }
      cur.onSelect();
    }
  };

  const renderActionIcon = (id: string) => {
    if (id === "act:capture") return <Plus className="h-3.5 w-3.5 text-sky-500" />;
    if (id === "act:smart-hide") return <Sparkles className="h-3.5 w-3.5 text-violet-500" />;
    if (id === "act:toggle-hidden") return <EyeOff className="h-3.5 w-3.5 text-amber-500" />;
    if (id === "act:preset") return <Palette className="h-3.5 w-3.5 text-indigo-500" />;
    if (id === "act:overview") return <FolderKanban className="h-3.5 w-3.5" />;
    if (id === "act:pool") return <ListChecks className="h-3.5 w-3.5" />;
    if (id === "act:refresh") return <RefreshCw className="h-3.5 w-3.5" />;
    if (id === "act:add") return <FolderPlus className="h-3.5 w-3.5" />;
    return <Settings className="h-3.5 w-3.5" />;
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/45 px-4 pt-[13vh] backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        data-testid="command-palette"
        className="pm-popover w-full max-w-xl overflow-hidden rounded-2xl"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div className="flex items-center gap-2.5 border-b border-[var(--border-hairline)] px-4 py-3">
          <Search className="h-4 w-4 text-[var(--text-muted)]" />
          <input
            ref={inputRef}
            data-testid="command-palette-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索项目或命令（Enter 详情 · Ctrl+Enter 续聊 · Alt+Enter 编辑器）"
            className="flex-1 bg-transparent text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
          />
          <kbd className="rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
            ESC
          </kbd>
        </div>

        <div className="max-h-80 overflow-y-auto p-2">
          {items.length === 0 ? (
            <div className="py-8 text-center text-xs text-[var(--text-muted)]">
              没有匹配的项目或命令
            </div>
          ) : (
            items.map((item, idx) => {
              const selected = idx === activeIdx;
              return (
                <div
                  key={item.id}
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={item.onSelect}
                  className={`group flex w-full cursor-pointer items-center justify-between gap-3 rounded-xl px-3 py-2 text-left transition ${
                    selected
                      ? "bg-[var(--accent-soft)] text-[var(--text-primary)]"
                      : "text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]/70"
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    {item.kind === "project" ? (
                      item.pinned ? (
                        <Pin className="h-3.5 w-3.5 shrink-0 fill-amber-500 text-amber-500" />
                      ) : (
                        <span
                          className={`h-2 w-2 shrink-0 rounded-full ${
                            item.dotClass ?? "bg-slate-400"
                          }`}
                        />
                      )
                    ) : (
                      <span className="text-[var(--text-muted)]">
                        {renderActionIcon(item.id)}
                      </span>
                    )}
                    <div className="min-w-0">
                      <div className="truncate text-xs font-medium">
                        {item.title}
                      </div>
                      <div className="truncate text-[11px] text-[var(--text-muted)]">
                        {item.subtitle}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {item.kind === "project" && item.projectPath && (
                      <div
                        className={`flex items-center gap-1 transition ${
                          selected
                            ? "opacity-100"
                            : "opacity-0 group-hover:opacity-100"
                        }`}
                        onClick={(e) => e.stopPropagation()}
                      >
                        {onContinueClaude && (
                          <button
                            type="button"
                            title="续聊 Claude (Ctrl+Enter)"
                            onClick={() => {
                              onClose();
                              onContinueClaude(item.projectPath!);
                            }}
                            className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/12 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                          >
                            <Play className="h-2.5 w-2.5" />
                            续聊
                          </button>
                        )}
                        {onOpenEditor && (
                          <button
                            type="button"
                            title="在编辑器打开 (Alt+Enter)"
                            onClick={() => {
                              onClose();
                              onOpenEditor(item.projectPath!);
                            }}
                            className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                          >
                            <Code2 className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                    )}
                    {item.badge && (
                      <span className="rounded-md bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                        {item.badge}
                      </span>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div className="flex items-center justify-between border-t border-[var(--border-hairline)] bg-[var(--surface-base)]/60 px-4 py-2 text-[10.5px] text-[var(--text-muted)]">
          <span>↑↓ 选择 · Enter 打开</span>
          <span>Ctrl+Enter 续聊 Claude · Alt+Enter 编辑器</span>
        </div>
      </div>
    </div>
  );
}
