import { ArrowLeft, Database, RefreshCw, SlidersHorizontal, Sparkles } from "lucide-react";
import { Suspense, lazy, useState, useEffect, useMemo } from "react";
import type { AiEngine } from "../types";
import { api } from "../api";
import { getEnabledEngines } from "../lib/aiEngine";
import { staleDays } from "../lib/archive";
import type { CenterProps } from "./SessionsCenterPage";
import { AgySessionsPane } from "./AgySessionsPane";
import { CodexSessionsPane } from "./CodexSessionsPane";
const AgentStealthPage = lazy(() =>
  import("./AgentStealthPage").then((m) => ({
    default: m.AgentStealthPage,
  })),
);
const T3CodePage = lazy(() =>
  import("./T3CodePage").then((m) => ({
    default: m.T3CodePage,
  })),
);

export function EngineMaintenance({
  projects,
  settings,
  stealthOverview,
  stealthLoading,
  lastAutoHideRun = null,
  onSettingsSaved,
  onReloadStealth,
  onRecordSessionProgress,
  onAiPmProjectsChanged,
  onConfirm,
  onToast,
  onClose,
}: CenterProps & { onClose: () => void }) {
  const enabledEngines = useMemo(() => getEnabledEngines(settings), [settings]);
  const [activeEngine, setEngine] = useState<AiEngine>(() =>
    enabledEngines.includes("t3") ? "t3" : enabledEngines[0] ?? "t3"
  );
  const [days, setDays] = useState(() => staleDays(settings));
  useEffect(() => {
    setDays(staleDays(settings));
  }, [settings.staleArchiveDays]);
  useEffect(() => {
    if (!enabledEngines.includes(activeEngine) && enabledEngines.length > 0) {
      setEngine(enabledEngines[0]);
    }
  }, [enabledEngines, activeEngine]);
  useEffect(() => {
    const close = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) onClose();
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [onClose]);
  return (
    <div
      role="dialog"
      aria-label="引擎工具"
      aria-modal="true"
      className="absolute inset-0 z-40 flex flex-col bg-[var(--surface-base)]"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-5 py-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
            <SlidersHorizontal className="h-3.5 w-3.5 text-[var(--accent)]" />
            <span>引擎工具</span>
          </div>
          <div className="flex items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px] font-medium">
            {(
              [
                ["t3", "T3 Code"],
                ["claude", "Claude Code"],
                ["agy", "Antigravity"],
                ["codex", "Codex"],
              ] as const
            )
              .filter(([id]) => enabledEngines.includes(id))
              .map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setEngine(id)}
                className={`rounded-md px-2.5 py-1 transition ${
                  activeEngine === id
                    ? "bg-[var(--surface-panel)] text-[var(--accent)] shadow-2xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)]">
            <span>超期归档阈值</span>
            <input
              type="number"
              min={1}
              max={3650}
              className="w-12 rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-0.5 text-center font-mono text-[11px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              value={days}
              onChange={(e) => {
                const n = Math.max(1, Math.min(3650, Math.floor(+e.target.value) || 30));
                setDays(n);
                try {
                  localStorage.setItem("archive-days", String(n));
                } catch {}
              }}
              onBlur={() => {
                void api
                  .saveSettings({ ...settings, staleArchiveDays: days })
                  .then((saved) => onSettingsSaved(saved))
                  .catch(() => {});
              }}
            />
            <span>天</span>
          </label>
          <button
            type="button"
            onClick={() =>
              void api
                .rebuildSessionSearchIndex(true)
                .then((r) => onToast("已索引 " + r.totalIndexed + " 条会话", "success"))
                .catch((e) => onToast(String(e), "error"))
            }
            className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 text-[11.5px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <Database className="h-3.5 w-3.5" />
            重建全文索引
          </button>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 text-[11.5px] font-medium text-[var(--text-primary)] shadow-2xs transition hover:bg-[var(--surface-subtle)]"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            返回会话
          </button>
        </div>
      </div>
      {/* Active Engine Content */}
      <div className="min-h-0 flex-1 overflow-hidden">
        <Suspense
          fallback={
            <div className="flex h-full items-center justify-center text-xs text-[var(--text-muted)]">
              加载引擎工具...
            </div>
          }
        >
          {activeEngine === "t3" ? (
            <T3CodePage
              settings={settings}
              onSettingsSaved={onSettingsSaved}
              onRecordSessionProgress={onRecordSessionProgress}
              onAiPmProjectsChanged={onAiPmProjectsChanged}
              onToast={onToast}
            />
          ) : activeEngine === "agy" ? (
            <div className="flex h-full flex-col overflow-hidden">
              <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-6 py-2.5">
                <h1 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                  <Sparkles className="h-4 w-4 text-[var(--accent)]" />
                  Antigravity 会话
                </h1>
                <button
                  type="button"
                  onClick={() => onReloadStealth(false)}
                  disabled={stealthLoading}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${stealthLoading ? "animate-spin" : ""}`} />
                  刷新会话
                </button>
              </div>
              <div className="flex-1 overflow-y-auto p-6">
                <AgySessionsPane
                  sessions={stealthOverview?.agySessions ?? []}
                  projects={projects}
                  onReload={onReloadStealth}
                  onConfirm={onConfirm}
                  onToast={onToast}
                />
              </div>
            </div>
          ) : activeEngine === "codex" ? (
            <CodexSessionsPane
              projects={projects}
              onRecordSessionProgress={onRecordSessionProgress}
              onToast={onToast}
            />
          ) : (
            <AgentStealthPage
              projects={projects}
              overview={stealthOverview}
              loading={stealthLoading}
              lastAutoHideRun={lastAutoHideRun}
              onReloadOverview={onReloadStealth}
              onRecordSessionProgress={onRecordSessionProgress}
              promptProgressOnSessionClose={settings.promptProgressOnSessionClose ?? true}
              onConfirm={onConfirm}
              onToast={onToast}
            />
          )}
        </Suspense>
      </div>
    </div>
  );
}
