import {
  FolderKanban,
  FolderPlus,
  ListChecks,
  Pin,
  RefreshCw,
  Search,
  Settings,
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
  onSelect: () => void;
}

export function CommandPalette({
  open,
  onClose,
  projects,
  onOpenProject,
  onSelectTab,
  onRefreshAll,
  onAddManualProject,
}: {
  open: boolean;
  onClose: () => void;
  projects: ProjectView[];
  onOpenProject: (id: string) => void;
  onSelectTab: (tab: NavTab) => void;
  onRefreshAll: () => void;
  onAddManualProject: () => void;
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
        if (!q) return p.stage !== "archived";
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
          onSelect: () => {
            onClose();
            onOpenProject(p.id);
          },
        };
      });

    const rawActions: PaletteItem[] = [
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
        subtitle: "查看全部项目与工程基建矩阵",
        onSelect: () => {
          onClose();
          onSelectTab("overview");
        },
      },
      {
        id: "act:pool",
        kind: "action",
        title: "前往全局待改池",
        subtitle: "跨项目查看和快录待改需求",
        onSelect: () => {
          onClose();
          onSelectTab("pool");
        },
      },
      {
        id: "act:stealth",
        kind: "action",
        title: "前往 Agent View 隐身管理",
        subtitle: "隐藏/恢复 Claude Agent View 会话与一键隐身保护名单",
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
        subtitle: "配置托盘、开机自启、扫描根目录与 MCP 桥接",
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
      items[activeIdx].onSelect();
    }
  };

  const renderActionIcon = (id: string) => {
    if (id === "act:overview") return <FolderKanban className="h-3.5 w-3.5" />;
    if (id === "act:pool") return <ListChecks className="h-3.5 w-3.5" />;
    if (id === "act:refresh") return <RefreshCw className="h-3.5 w-3.5" />;
    if (id === "act:add") return <FolderPlus className="h-3.5 w-3.5" />;
    return <Settings className="h-3.5 w-3.5" />;
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 px-4 pt-[14vh] backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div className="flex items-center gap-2.5 border-b border-[var(--border-hairline)] px-4 py-3">
          <Search className="h-4 w-4 text-[var(--text-muted)]" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="快速跳转项目，或输入命令（↑↓ 选择，Enter 进入，Esc 关闭）..."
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
                <button
                  key={item.id}
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={item.onSelect}
                  className={`flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left transition ${
                    selected
                      ? "bg-sky-500/12 text-sky-700 dark:text-sky-300"
                      : "text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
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
                  {item.badge && (
                    <span className="shrink-0 rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                      {item.badge}
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
