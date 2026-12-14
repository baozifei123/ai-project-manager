import { EyeOff, Layers, RefreshCw, Sparkles, Terminal } from "lucide-react";
import { Suspense, lazy, useEffect, useMemo, useState } from "react";
import { getEnabledEngines } from "../lib/aiEngine";
import type {
  AgentStealthOverview,
  AiEngine,
  AppSettings,
  AutoHideRunInfo,
  ProjectView,
} from "../types";
import { AgySessionsPane } from "./AgySessionsPane";
import { CodexSessionsPane } from "./CodexSessionsPane";
import type { ConfirmState } from "./ConfirmModal";
import type { SessionProgressTarget } from "./SessionToProgressModal";

const AgentStealthPage = lazy(() =>
  import("./AgentStealthPage").then((m) => ({
    default: m.AgentStealthPage,
  }))
);
const T3CodePage = lazy(() =>
  import("./T3CodePage").then((m) => ({
    default: m.T3CodePage,
  }))
);

const STORAGE_KEY = "ai-pm-sessions-center-engine-v1";

const ENGINE_TABS: {
  id: AiEngine;
  label: string;
  desc: string;
  icon: typeof Layers;
}[] = [
  {
    id: "t3",
    label: "T3 Code 工作台",
    desc: "线程、项目归档、Worktree 清理与迁移",
    icon: Layers,
  },
  {
    id: "claude",
    label: "Claude 会话与隐身",
    desc: "活跃会话、隐身保险箱与回收站",
    icon: EyeOff,
  },
  {
    id: "agy",
    label: "反重力会话",
    desc: "Antigravity CLI 会话检索与直连",
    icon: Sparkles,
  },
  {
    id: "codex",
    label: "Codex 会话",
    desc: "Codex CLI 会话续聊、归档与摘要沉淀",
    icon: Terminal,
  },
];

export interface SessionsProjectFilter {
  engine?: AiEngine;
  projectPath: string;
  projectName: string;
  nonce: number;
}

export function SessionsCenterPage({
  projects,
  settings,
  stealthOverview,
  stealthLoading,
  lastAutoHideRun = null,
  initialFocusT3ThreadId = null,
  onClearInitialFocusT3Thread,
  initialProjectFilter = null,
  onClearInitialProjectFilter,
  onSettingsSaved,
  onReloadStealth,
  onRecordSessionProgress,
  onAiPmProjectsChanged,
  onConfirm,
  onToast,
}: {
  projects: ProjectView[];
  settings: AppSettings;
  stealthOverview: AgentStealthOverview | null;
  stealthLoading: boolean;
  lastAutoHideRun?: AutoHideRunInfo | null;
  initialFocusT3ThreadId?: string | null;
  onClearInitialFocusT3Thread?: () => void;
  initialProjectFilter?: SessionsProjectFilter | null;
  onClearInitialProjectFilter?: () => void;
  onSettingsSaved: (s: AppSettings) => void;
  onReloadStealth: (silent?: boolean) => Promise<void>;
  onRecordSessionProgress?: (target: SessionProgressTarget) => void;
  onAiPmProjectsChanged?: () => Promise<void>;
  onConfirm: (cfg: ConfirmState) => void;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void }
  ) => void;
}) {
  const enabledEngines = useMemo(
    () => getEnabledEngines(settings),
    [settings]
  );

  const visibleTabs = useMemo(
    () => ENGINE_TABS.filter((t) => enabledEngines.includes(t.id)),
    [enabledEngines]
  );

  const [activeEngine, setActiveEngine] = useState<AiEngine>(() => {
    if (initialFocusT3ThreadId && enabledEngines.includes("t3")) {
      return "t3";
    }
    if (
      initialProjectFilter?.engine &&
      enabledEngines.includes(initialProjectFilter.engine)
    ) {
      return initialProjectFilter.engine;
    }
    try {
      const saved = window.localStorage.getItem(STORAGE_KEY) as AiEngine | null;
      if (saved && enabledEngines.includes(saved)) return saved;
    } catch {}
    if (
      settings.defaultAiEngine &&
      enabledEngines.includes(settings.defaultAiEngine)
    ) {
      return settings.defaultAiEngine;
    }
    return enabledEngines[0] ?? "t3";
  });

  useEffect(() => {
    if (initialFocusT3ThreadId && enabledEngines.includes("t3")) {
      setActiveEngine("t3");
    }
  }, [initialFocusT3ThreadId, enabledEngines]);

  useEffect(() => {
    if (
      initialProjectFilter?.engine &&
      enabledEngines.includes(initialProjectFilter.engine)
    ) {
      setActiveEngine(initialProjectFilter.engine);
    }
  }, [initialProjectFilter, enabledEngines]);

  useEffect(() => {
    if (!enabledEngines.includes(activeEngine)) {
      setActiveEngine(enabledEngines[0] ?? "claude");
    }
  }, [enabledEngines, activeEngine]);

  useEffect(() => {
    try {
      window.localStorage.setItem(STORAGE_KEY, activeEngine);
    } catch {}
    if (activeEngine === "claude" || activeEngine === "agy") {
      onReloadStealth(true);
    }
  }, [activeEngine, onReloadStealth]);

  const claudeUnread = stealthOverview?.unreadCount ?? 0;
  const agyCount = stealthOverview?.agySessions?.length ?? 0;

  return (
    <div
      className="flex h-full flex-col overflow-hidden"
      data-testid="sessions-center-page"
    >
      {/* Unified Engine Switcher Bar (only shown when > 1 engine is active) */}
      {visibleTabs.length > 1 && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-5 py-2.5">
          <div className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1">
            {visibleTabs.map((tab) => {
              const Icon = tab.icon;
              const active = activeEngine === tab.id;
              const badge =
                tab.id === "claude" && claudeUnread > 0
                  ? { val: claudeUnread, tone: "bg-rose-500 text-white" }
                  : tab.id === "agy" && agyCount > 0
                  ? {
                      val: agyCount,
                      tone: "bg-indigo-500/15 text-indigo-700 dark:text-indigo-300",
                    }
                  : null;
              return (
                <button
                  key={tab.id}
                  type="button"
                  data-testid={`sessions-engine-tab-${tab.id}`}
                  onClick={() => setActiveEngine(tab.id)}
                  title={tab.desc}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                    active
                      ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-xs ring-1 ring-[var(--border-hairline)]"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Icon
                    className={`h-3.5 w-3.5 ${
                      active ? "text-[var(--accent)]" : "opacity-75"
                    }`}
                  />
                  <span>{tab.label}</span>
                  {badge && (
                    <span
                      className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] leading-none font-semibold ${badge.tone}`}
                    >
                      {badge.val}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
          <span className="hidden text-[11px] text-[var(--text-muted)] sm:inline">
            仅展示在「设置 → AI 引擎与 MCP」中已启用的引擎
          </span>
        </div>
      )}

      {/* Active Engine Content */}
      <div className="min-h-0 flex-1 overflow-hidden">
        <Suspense
          fallback={
            <div className="flex h-full items-center justify-center text-xs text-[var(--text-muted)]">
              加载会话中心...
            </div>
          }
        >
          {activeEngine === "t3" ? (
            <T3CodePage
              settings={settings}
              onSettingsSaved={onSettingsSaved}
              initialPreviewThreadId={initialFocusT3ThreadId}
              onClearInitialPreviewThread={onClearInitialFocusT3Thread}
              initialProjectFilter={initialProjectFilter}
              onClearInitialProjectFilter={onClearInitialProjectFilter}
              onRecordSessionProgress={onRecordSessionProgress}
              onAiPmProjectsChanged={onAiPmProjectsChanged}
              onToast={onToast}
            />
          ) : activeEngine === "agy" ? (
            <div className="flex h-full flex-col overflow-hidden">
              <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-6 py-3.5">
                <div>
                  <h1 className="flex items-center gap-2 text-base font-semibold text-[var(--text-primary)]">
                    <Sparkles className="h-4 w-4 text-indigo-500" />
                    反重力 CLI 会话
                  </h1>
                  <p className="text-[11px] text-[var(--text-muted)]">
                    快速搜索、置顶、备注并一键通过 agy -r 续聊历史会话
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => onReloadStealth(false)}
                  disabled={stealthLoading}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] disabled:opacity-50"
                >
                  <RefreshCw
                    className={`h-3.5 w-3.5 ${stealthLoading ? "animate-spin" : ""}`}
                  />
                  刷新会话
                </button>
              </div>
              <div className="flex-1 overflow-y-auto p-6">
                <AgySessionsPane
                  sessions={stealthOverview?.agySessions ?? []}
                  projects={projects}
                  initialProjectFilter={initialProjectFilter}
                  onClearInitialProjectFilter={onClearInitialProjectFilter}
                  onReload={onReloadStealth}
                  onConfirm={onConfirm}
                  onToast={onToast}
                />
              </div>
            </div>
          ) : activeEngine === "codex" ? (
            <CodexSessionsPane
              projects={projects}
              initialProjectFilter={initialProjectFilter}
              onClearInitialProjectFilter={onClearInitialProjectFilter}
              onRecordSessionProgress={onRecordSessionProgress}
              onToast={onToast}
            />
          ) : (
            <AgentStealthPage
              projects={projects}
              overview={stealthOverview}
              loading={stealthLoading}
              lastAutoHideRun={lastAutoHideRun}
              hideAgyTab={true}
              initialProjectFilter={initialProjectFilter}
              onClearInitialProjectFilter={onClearInitialProjectFilter}
              onReloadOverview={onReloadStealth}
              onRecordSessionProgress={onRecordSessionProgress}
              promptProgressOnSessionClose={
                settings.promptProgressOnSessionClose ?? true
              }
              onConfirm={onConfirm}
              onToast={onToast}
            />
          )}
        </Suspense>
      </div>
    </div>
  );
}
