import {
  Blocks,
  Code2,
  EyeOff,
  FolderKanban,
  FolderPlus,
  ListChecks,
  MessageSquare,
  Palette,
  Pin,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  Sparkles,
  Terminal,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import { formatRelativeTime } from "../lib/promptBundle";
import { HighlightSnippet } from "./HighlightSnippet";
import {
  PRIORITY_RANK,
  STAGE_META,
  projectTitle,
  type ProjectView,
  type SessionSearchHit,
  type T3MessageSearchHit,
} from "../types";
import type { DetailTab } from "./ProjectDetailPage";
import type { NavTab } from "./Sidebar";

interface PaletteItem {
  id: string;
  kind: "action" | "project" | "session";
  title: string;
  subtitle: string;
  badge?: string;
  dotClass?: string;
  pinned?: boolean;
  projectId?: string;
  projectPath?: string;
  hasGit?: boolean;
  sessionHit?: SessionSearchHit;
  onSelect: () => void;
}

function sessionStateMeta(
  state: SessionSearchHit["cardState"],
  engine?: SessionSearchHit["engine"]
): {
  label: string;
  cls: string;
} {
  if (engine === "codex") {
    return state === "hidden"
      ? {
          label: "Codex 已归档",
          cls: "bg-zinc-500/15 text-zinc-600 dark:text-zinc-300",
        }
      : {
          label: "Codex",
          cls: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
        };
  }
  switch (state) {
    case "blocked":
      return {
        label: "待确认",
        cls: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
      };
    case "working":
    case "live":
      return {
        label: "运行中",
        cls: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
      };
    case "visible":
      return {
        label: "在 Agent View",
        cls: "bg-sky-500/12 text-sky-700 dark:text-sky-300",
      };
    case "hidden":
      return {
        label: "已隐身",
        cls: "bg-violet-500/15 text-violet-700 dark:text-violet-300",
      };
    default:
      return {
        label: "已删卡片",
        cls: "bg-zinc-500/15 text-zinc-600 dark:text-zinc-300",
      };
  }
}

export function CommandPalette({
  open,
  onClose,
  projects,
  onOpenProject,
  onOpenProjectTab,
  onContinueClaude,
  onOpenEditor,
  onSelectTab,
  onRefreshAll,
  onAddManualProject,
  onQuickCapture,
  onSmartHideStale,
  onSyncAllSessions,
  onToggleOverviewHidden,
  onCycleVisualPreset,
  onToggleFloatingBall,
  onOpenShortcuts,
  onOpenCliToolbox,
  onOpenAiAssets,
  onCheckAiUpdates,
  onStealthChanged,
  onOpenT3Thread,
  t3HomeOverride,
  onToast,
}: {
  open: boolean;
  onClose: () => void;
  projects: ProjectView[];
  onOpenProject: (id: string) => void;
  onOpenProjectTab?: (id: string, tab: DetailTab) => void;
  onContinueClaude?: (path: string) => void;
  onOpenEditor?: (path: string) => void;
  onSelectTab: (tab: NavTab) => void;
  onRefreshAll: () => void;
  onAddManualProject: () => void;
  onQuickCapture?: () => void;
  onSmartHideStale?: () => void;
  onSyncAllSessions?: () => void;
  onToggleOverviewHidden?: () => void;
  onCycleVisualPreset?: () => void;
  onToggleFloatingBall?: () => void;
  onOpenShortcuts?: () => void;
  onOpenCliToolbox?: () => void;
  onOpenAiAssets?: () => void;
  onCheckAiUpdates?: () => void;
  onStealthChanged?: () => void;
  onOpenT3Thread?: (threadId: string) => void;
  t3HomeOverride?: string | null;
  onToast?: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<"all" | "sessions">("all");
  const [activeIdx, setActiveIdx] = useState(0);
  const [sessionHits, setSessionHits] = useState<SessionSearchHit[]>([]);
  const [t3Hits, setT3Hits] = useState<T3MessageSearchHit[]>([]);
  const [sessionSearching, setSessionSearching] = useState(false);
  const [totalIndexed, setTotalIndexed] = useState<number | null>(null);
  const [indexingFull, setIndexingFull] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) {
      setQuery("");
      setMode("all");
      setActiveIdx(0);
      setSessionHits([]);
      setT3Hits([]);
      window.setTimeout(() => inputRef.current?.focus(), 10);
    }
  }, [open]);

  // Debounced cross-project session full-text search when query >= 2 chars (or >= 1 char in sessions mode)
  useEffect(() => {
    if (!open) return;
    const trimmed = query.trim();
    const minLen = mode === "sessions" ? 1 : 2;
    if (trimmed.length < minLen) {
      setSessionHits([]);
      setT3Hits([]);
      setSessionSearching(false);
      return;
    }
    let cancelled = false;
    setSessionSearching(true);
    const timer = window.setTimeout(() => {
      Promise.allSettled([
        api.searchClaudeSessions(trimmed, mode === "sessions" ? 24 : 8, false, null),
        api.searchT3Messages(
          trimmed,
          null,
          mode === "sessions" ? 12 : 4,
          t3HomeOverride ?? null
        ),
      ])
        .then(([claudeRes, t3Res]) => {
          if (cancelled) return;
          if (claudeRes.status === "fulfilled") {
            setSessionHits(claudeRes.value.hits);
            setTotalIndexed(claudeRes.value.totalIndexed);
          } else {
            setSessionHits([]);
          }
          if (t3Res.status === "fulfilled") {
            setT3Hits(t3Res.value);
          } else {
            setT3Hits([]);
          }
        })
        .finally(() => {
          if (!cancelled) setSessionSearching(false);
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, query, mode, t3HomeOverride]);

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
          projectId: p.id,
          projectPath: p.isMissing ? undefined : p.path,
          hasGit:
            !p.isMissing &&
            p.projectKind !== "general" &&
            p.health.git.initialized,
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
      ...(onSyncAllSessions
        ? [
            {
              id: "act:sync-sessions",
              kind: "action" as const,
              title: "双向同步工作台 ↔ T3 / Claude 会话",
              subtitle: "按三方基线双向同步置顶与归档/恢复状态，跳过运行中会话",
              onSelect: () => {
                onClose();
                onSyncAllSessions();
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
      ...(onToggleFloatingBall
        ? [
            {
              id: "act:floating-ball",
              kind: "action" as const,
              title: "切换桌面悬浮条显示/隐藏",
              subtitle: "一键呼出或收起桌面常驻 AI 进程监控悬浮条",
              onSelect: () => {
                onClose();
                onToggleFloatingBall();
              },
            },
          ]
        : []),
      ...(onOpenCliToolbox
        ? [
            {
              id: "act:cli-toolbox",
              kind: "action" as const,
              title: "前往 CLI 工具箱（项目伴生 CLI 与本机工具台账）",
              subtitle: "Ctrl+5 · 检查伴生 CLI 是否落后源码、一键重装与 --help 预览",
              onSelect: () => {
                onClose();
                onOpenCliToolbox();
              },
            },
          ]
        : []),
      ...(onOpenAiAssets
        ? [
            {
              id: "act:assets",
              kind: "action" as const,
              title: "前往 AI 资产（插件、Skills、MCP 与更新雷达）",
              subtitle: "Ctrl+6 · 统一查看全局 AI 扩展资产与版本更新状态",
              onSelect: () => {
                onClose();
                onOpenAiAssets();
              },
            },
          ]
        : []),
      ...(onCheckAiUpdates
        ? [
            {
              id: "act:check-ai-updates",
              kind: "action" as const,
              title: "立即检查 AI 资产更新",
              subtitle: "打开 AI 资产页并立即联网检测插件市场、Skills 与 MCP 更新",
              onSelect: () => {
                onClose();
                onCheckAiUpdates();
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
        id: "act:overview",
        kind: "action",
        title: "前往工作台（项目总览 & 今日聚焦）",
        subtitle: "查看全部项目、今日聚焦条与一键启动",
        onSelect: () => {
          onClose();
          onSelectTab("overview");
        },
      },
      {
        id: "act:pool",
        kind: "action",
        title: "前往全局待改池",
        subtitle: "跨项目查看和派发待改需求",
        onSelect: () => {
          onClose();
          onSelectTab("pool");
        },
      },
      {
        id: "act:sessions",
        kind: "action",
        title: "前往会话中心（T3 / Claude / Codex / 反重力）",
        subtitle: "统一管理各 AI 引擎会话、隐身保险箱、Worktree 与清理迁移",
        onSelect: () => {
          onClose();
          onSelectTab("sessions");
        },
      },
      {
        id: "act:report",
        kind: "action",
        title: "前往复盘与统计",
        subtitle: "生成近 7 / 30 天周报，查看 Token 热力图与模型配额",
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
        title: "打开设置",
        subtitle: "配置活跃 AI 引擎、扫描目录、悬浮条、无头 CLI 与数据备份",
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

    const sessionItems: PaletteItem[] = sessionHits.map((hit) => {
      const leaf = hit.cwd
        ? hit.cwd.split(/[\\/]/).filter(Boolean).pop() ?? hit.cwd
        : "未知目录";
      const isAgy = hit.engine === "agy";
      const isCodex = hit.engine === "codex";
      return {
        id: `sess:${hit.engine ?? "claude"}:${hit.sessionId}`,
        kind: "session",
        title: isAgy
          ? `[反重力] ${hit.name}`
          : isCodex
          ? `[Codex] ${hit.name}`
          : hit.name,
        subtitle: `[${leaf}] ${hit.snippet || hit.shortId}`,
        badge: formatRelativeTime(hit.updatedTs),
        sessionHit: hit,
        onSelect: () => {
          onClose();
          if (isAgy) {
            api
              .openAgyResumeTerminal(hit.cwd ?? "", hit.sessionId)
              .then(() => {
                onStealthChanged?.();
                onToast?.(`已通过 agy -r 打开反重力会话「${hit.name}」`, "success");
              })
              .catch((e) => onToast?.(`打开反重力会话失败: ${String(e)}`, "error"));
            return;
          }
          if (isCodex) {
            api
              .openCodexResumeTerminal(hit.cwd ?? "", hit.sessionId)
              .then(() => {
                onToast?.(`已通过 codex resume 续聊「${hit.name}」`, "success");
              })
              .catch((e) => onToast?.(`启动 Codex 续聊失败: ${String(e)}`, "error"));
            return;
          }
          api
            .openClaudeSessionSmart(hit.cwd ?? "", hit.sessionId, hit.shortId)
            .then((openMode) => {
              if (openMode === "restored_and_attached") {
                onStealthChanged?.();
                onToast?.(`已还原隐身并接入「${hit.name}」`, "success");
              } else if (openMode === "attached") {
                onToast?.(`已接入原会话「${hit.name}」`, "success");
              } else {
                onToast?.(`已打开终端续聊「${hit.name}」`, "success");
              }
            })
            .catch((e) => onToast?.(`打开会话失败: ${String(e)}`, "error"));
        },
      };
    });

    const t3SessionItems: PaletteItem[] = t3Hits.map((hit) => ({
      id: `t3:${hit.threadId}`,
      kind: "session",
      title: `[T3] ${hit.threadTitle}`,
      subtitle: `[${hit.projectTitle}] ${hit.snippet}`,
      badge: `${hit.matchCount} 处命中`,
      onSelect: () => {
        onClose();
        if (onOpenT3Thread) {
          onOpenT3Thread(hit.threadId);
        } else {
          onSelectTab("sessions");
        }
      },
    }));

    const combinedSessions = [...sessionItems, ...t3SessionItems];

    if (mode === "sessions") {
      return combinedSessions;
    }
    return [...projectItems, ...combinedSessions, ...actions];
  }, [
    projects,
    query,
    mode,
    sessionHits,
    t3Hits,
    onClose,
    onOpenProject,
    onOpenT3Thread,
    onSelectTab,
    onRefreshAll,
    onAddManualProject,
    onQuickCapture,
    onSmartHideStale,
    onSyncAllSessions,
    onToggleOverviewHidden,
    onCycleVisualPreset,
    onToggleFloatingBall,
    onOpenShortcuts,
    onOpenCliToolbox,
    onOpenAiAssets,
    onCheckAiUpdates,
    onStealthChanged,
    onToast,
  ]);

  const itemRefs = useRef<Array<HTMLDivElement | null>>([]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    itemRefs.current[activeIdx]?.scrollIntoView({ block: "nearest" });
  }, [activeIdx, open]);

  if (!open) return null;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      onClose();
      return;
    }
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
    if (id === "act:sync-sessions") return <RefreshCw className="h-3.5 w-3.5 text-emerald-500" />;
    if (id === "act:cli-toolbox") return <Terminal className="h-3.5 w-3.5 text-sky-500" />;
    if (id === "act:assets") return <Blocks className="h-3.5 w-3.5 text-[var(--accent)]" />;
    if (id === "act:check-ai-updates") return <RefreshCw className="h-3.5 w-3.5 text-[var(--accent)]" />;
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
            placeholder={
              mode === "sessions"
                ? "输入对话关键词全文检索四引擎历史会话（Enter 智能接入/续聊）"
                : "搜索项目、历史会话或命令（Enter 详情/接入 · Ctrl+Enter 续聊）"
            }
            className="flex-1 bg-transparent text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
          />
          <kbd className="rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
            ESC
          </kbd>
        </div>

        {/* Mode Switcher + Full Index Action */}
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-hairline)]/70 bg-[var(--surface-base)]/60 px-4 py-1.5 text-[11px]">
          <div className="inline-flex rounded-md bg-[var(--surface-panel)] p-0.5">
            <button
              type="button"
              onClick={() => setMode("all")}
              className={`rounded px-2 py-0.5 font-medium transition ${
                mode === "all"
                  ? "pm-pill-active"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              全部
            </button>
            <button
              type="button"
              data-testid="palette-mode-sessions"
              onClick={() => setMode("sessions")}
              className={`inline-flex items-center gap-1 rounded px-2 py-0.5 font-medium transition ${
                mode === "sessions"
                  ? "pm-pill-active"
                  : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              }`}
            >
              <MessageSquare className="h-3 w-3" />
              历史会话全文搜
            </button>
          </div>
          <div className="flex items-center gap-2 text-[10.5px] text-[var(--text-muted)]">
            {sessionSearching && <span>检索中...</span>}
            {!sessionSearching && totalIndexed !== null && (
              <span>已索引 {totalIndexed} 条</span>
            )}
            <button
              type="button"
              disabled={indexingFull}
              onClick={async () => {
                setIndexingFull(true);
                try {
                  const st = await api.rebuildSessionSearchIndex(true);
                  setTotalIndexed(st.totalIndexed);
                  onToast?.(
                    `已完成全量历史会话索引（共 ${st.totalIndexed} 条，新增 ${st.newlyIndexed} 条）`,
                    "success"
                  );
                } catch (e) {
                  onToast?.(`建索引失败: ${String(e)}`, "error");
                } finally {
                  setIndexingFull(false);
                }
              }}
              title="默认增量索引近 90 天；点击可覆盖全部历史 .jsonl 会话"
              className="text-sky-600 hover:underline disabled:opacity-40 dark:text-sky-400"
            >
              {indexingFull ? "建全量索引中..." : "建全量索引"}
            </button>
          </div>
        </div>

        <div className="max-h-80 overflow-y-auto p-2">
          {items.length === 0 ? (
            <div className="py-8 text-center text-xs text-[var(--text-muted)]">
              {mode === "sessions"
                ? query.trim().length === 0
                  ? "输入任意中文或英文关键词，即可跨项目检索四引擎历史会话"
                  : sessionSearching
                  ? "正在检索历史会话..."
                  : "没有匹配的历史会话（可点右上角「建全量索引」覆盖 90 天前的记录）"
                : "没有匹配的项目、会话或命令"}
            </div>
          ) : (
            items.map((item, idx) => {
              const selected = idx === activeIdx;
              const hit = item.sessionHit;
              const stateBadge = hit
                ? sessionStateMeta(hit.cardState, hit.engine)
                : null;
              return (
                <div
                  key={item.id}
                  ref={(el) => {
                    itemRefs.current[idx] = el;
                  }}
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
                    ) : item.kind === "session" ? (
                      <MessageSquare className="h-3.5 w-3.5 shrink-0 text-sky-500" />
                    ) : (
                      <span className="text-[var(--text-muted)]">
                        {renderActionIcon(item.id)}
                      </span>
                    )}
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-xs font-medium">
                          {item.title}
                        </span>
                        {stateBadge && (
                          <span
                            className={`shrink-0 rounded px-1.5 py-0.5 text-[9.5px] font-medium ${stateBadge.cls}`}
                          >
                            {stateBadge.label}
                          </span>
                        )}
                      </div>
                      <div className="truncate text-[11px] text-[var(--text-muted)]">
                        {item.kind === "session" && query.trim() ? (
                          <HighlightSnippet text={item.subtitle} query={query} />
                        ) : (
                          item.subtitle
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {hit &&
                      (!hit.engine || hit.engine === "claude") &&
                      hit.cardState === "deleted" && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          api
                            .restoreDeletedAgentSessions([hit.jsonlPath], false)
                            .then((rep) => {
                              onToast?.(rep.message, "success");
                              onStealthChanged?.();
                            })
                            .catch((err) => onToast?.(String(err), "error"));
                        }}
                        title="重建该会话的原生 Agent View 卡片"
                        className="inline-flex items-center gap-0.5 rounded-md border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
                      >
                        <RotateCcw className="h-2.5 w-2.5" />
                        恢复卡片
                      </button>
                    )}
                    {hit && (
                      <span className="inline-flex items-center gap-0.5 rounded-md border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 dark:text-sky-300">
                        <Terminal className="h-2.5 w-2.5" />
                        {hit.cardState === "deleted" ? "续聊" : "接入"}
                      </span>
                    )}
                    {item.kind === "project" && item.projectPath && (
                      <div
                        className={`flex items-center gap-1 transition ${
                          selected
                            ? "opacity-100"
                            : "opacity-0 group-hover:opacity-100"
                        }`}
                        onClick={(e) => e.stopPropagation()}
                      >
                        {onOpenProjectTab && item.projectId && (
                          <>
                            <button
                              type="button"
                              title="直达该项目 AI 配置（Claude & 反重力 AGY）"
                              onClick={() => {
                                onClose();
                                onOpenProjectTab(item.projectId!, "ai_profile");
                              }}
                              className="rounded-md border border-indigo-500/30 bg-indigo-500/10 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 hover:bg-indigo-500/20 dark:text-indigo-300"
                            >
                              AI配置
                            </button>
                            {item.hasGit && (
                              <button
                                type="button"
                                title="直达该项目 Git 工作流"
                                onClick={() => {
                                  onClose();
                                  onOpenProjectTab(item.projectId!, "git_workflow");
                                }}
                                className="rounded-md border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 text-[10px] font-medium text-sky-700 hover:bg-sky-500/20 dark:text-sky-300"
                              >
                                Git
                              </button>
                            )}
                            <button
                              type="button"
                              title="直达该项目文档与记忆"
                              onClick={() => {
                                onClose();
                                onOpenProjectTab(item.projectId!, "docs_memory");
                              }}
                              className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                            >
                              文档
                            </button>
                          </>
                        )}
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
