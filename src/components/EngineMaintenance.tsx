import { RefreshCw, Sparkles } from "lucide-react";
import { Suspense, lazy, useState, useEffect } from "react";
import type { AiEngine } from "../types";
import { api } from "../api";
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
  const [activeEngine, setEngine] = useState<AiEngine>("t3");
  const [days, setDays] = useState(staleDays);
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
      aria-label="引擎维护"
      aria-modal="true"
      className="absolute inset-0 z-40 flex flex-col bg-[var(--surface-base)]"
    >
      <div className="desk-toolbar text-xs">
        <strong>引擎维护</strong>
        <select
          className="desk-btn"
          value={activeEngine}
          onChange={(e) => setEngine(e.target.value as AiEngine)}
        >
          <option value="t3">T3 服务、工作树与迁移</option>
          <option value="claude">Claude 自动收纳与回收站</option>
          <option value="agy">AGY 会话维护</option>
          <option value="codex">Codex 会话维护</option>
        </select>
        <label>
          超期阈值{" "}
          <input
            type="number"
            min={1}
            max={3650}
            className="w-16 rounded border border-[var(--border-hairline)] p-1"
            value={days}
            onChange={(e) => {
              const n = Math.max(1, Math.min(3650, Math.floor(+e.target.value)));
              setDays(n);
              localStorage.setItem("archive-days", String(n));
            }}
          />{" "}
          天
        </label>
        <button
          className="desk-btn"
          onClick={() =>
            void api
              .rebuildSessionSearchIndex(true)
              .then((r) => onToast("已索引 " + r.totalIndexed + " 条会话", "success"))
              .catch((e) => onToast(String(e), "error"))
          }
        >
          重建全文索引
        </button>
        <button className="desk-btn ml-auto" onClick={onClose}>
          返回会话中心
        </button>
      </div>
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
              onRecordSessionProgress={onRecordSessionProgress}
              onAiPmProjectsChanged={onAiPmProjectsChanged}
              onToast={onToast}
            />
          ) : activeEngine === "agy" ? (
            <div className="flex h-full flex-col overflow-hidden">
              <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-6 py-2.5">
                <h1 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                  <Sparkles className="h-4 w-4 text-[var(--accent)]" />
                  反重力 CLI 会话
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
