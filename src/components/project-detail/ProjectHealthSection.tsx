import { ChevronDown, GitBranch, Network, Sparkles } from "lucide-react";
import { engineDisplayName, resolveEffectiveEngine } from "../../lib/aiEngine";
import {
  formatLag,
  formatRelativeTime,
  resolvePrimaryInitDocName,
} from "../../lib/promptBundle";
import type { AiEngine, ProjectView } from "../../types";
import { HealthIconStrip } from "../HealthBadges";

export function ProjectHealthSection({
  view,
  expanded,
  onToggleExpanded,
  defaultAiEngine,
  enabledAiEngines,
  onGitInit,
  onOpenGitTab,
  onCreateAiInit,
  onClaudeInit,
  onRefreshClaudeInit,
  onMarkInitChecked,
  onMigrateToAgentsMd,
  onSetBgIsolationNone,
  onRemoveBgIsolation,
  onCodegraphAction,
}: {
  view: ProjectView;
  expanded: boolean;
  onToggleExpanded: () => void;
  defaultAiEngine: AiEngine;
  enabledAiEngines: AiEngine[];
  onGitInit: () => void;
  onOpenGitTab: () => void;
  onCreateAiInit: () => void;
  onClaudeInit: () => void;
  onRefreshClaudeInit: () => void;
  onMarkInitChecked: () => void;
  onMigrateToAgentsMd: () => void;
  onSetBgIsolationNone: () => void;
  onRemoveBgIsolation: () => void;
  onCodegraphAction: (action: "init" | "index") => void;
}) {
  if (view.isMissing) return null;

  return (
    <div className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
      <button
        type="button"
        onClick={onToggleExpanded}
        className="flex w-full flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-left transition hover:bg-[var(--surface-subtle)]/50"
      >
        <div className="flex items-center gap-3">
          <span
            data-testid="detail-env-heading"
            className="text-xs font-semibold text-[var(--text-secondary)]"
          >
            {view.projectKind === "general" ? "AI 环境" : "开发环境"}
          </span>
          {view.projectKind === "general" ? (
            <span className="text-[11px] text-[var(--text-muted)]">
              {view.health.aiInit.initialized
                ? `AI 上下文已就绪 (${resolvePrimaryInitDocName(view.health.aiInit)})`
                : "AI 上下文未初始化"}
            </span>
          ) : (
            <HealthIconStrip health={view.health} />
          )}
        </div>
        <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
          {expanded ? "收起" : "查看详情"}
          <ChevronDown
            className={`h-3.5 w-3.5 transition-transform ${
              expanded ? "rotate-180" : ""
            }`}
          />
        </span>
      </button>

      {expanded && (
        <div
          className={`grid grid-cols-1 gap-3 border-t border-[var(--border-hairline)] p-3 ${
            view.projectKind === "general" ? "" : "md:grid-cols-3"
          }`}
        >
          {/* Git Card (dev projects only) */}
          {view.projectKind !== "general" && (
            <div
              className={`flex flex-col justify-between rounded-xl border border-[var(--border-hairline)] border-l-[3px] bg-[var(--surface-panel)] p-4 ${
                !view.health.git.initialized
                  ? "border-l-rose-500"
                  : view.health.git.state === "dirty"
                  ? "border-l-amber-500"
                  : "border-l-emerald-500"
              }`}
            >
              <div>
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-secondary)]">
                    <GitBranch className="h-4 w-4 text-[var(--accent)]" />
                    Git 仓库状态
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 font-mono text-[11px] font-medium ${
                      !view.health.git.initialized
                        ? "bg-rose-500/15 text-rose-600 dark:text-rose-300"
                        : view.health.git.state === "dirty"
                        ? "bg-amber-500/15 text-amber-600 dark:text-amber-300"
                        : "bg-emerald-500/15 text-emerald-600 dark:text-emerald-300"
                    }`}
                  >
                    {!view.health.git.initialized
                      ? "未初始化"
                      : view.health.git.state === "dirty"
                      ? `${view.health.git.dirtyCount} 处未提交`
                      : "工作区干净"}
                  </span>
                </div>
                {view.health.git.initialized ? (
                  <div className="mt-2.5 space-y-1 text-xs text-[var(--text-secondary)]">
                    <div className="flex justify-between">
                      <span className="text-[var(--text-muted)]">当前分支</span>
                      <span className="font-mono font-medium text-[var(--text-primary)]">
                        {view.health.git.branch ?? "—"}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[var(--text-muted)]">远程仓库</span>
                      <span>
                        {view.health.git.hasRemote ? "已关联" : "未关联"}
                      </span>
                    </div>
                    {view.health.git.lastCommitSubject && (
                      <div
                        className="truncate pt-1 text-[11px] text-[var(--text-muted)]"
                        title={view.health.git.lastCommitSubject}
                      >
                        最近提交：{view.health.git.lastCommitSubject}（
                        {formatRelativeTime(view.health.git.lastCommitTs)}）
                      </div>
                    )}
                  </div>
                ) : (
                  <p className="mt-2 text-xs text-[var(--text-muted)]">
                    当前目录尚未执行 git init，建议开启版本控制再让 AI 改代码。
                  </p>
                )}
              </div>
              {!view.health.git.initialized ? (
                <button
                  onClick={onGitInit}
                  className="mt-3 w-full rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] py-1.5 text-xs font-medium text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
                >
                  执行 git init
                </button>
              ) : (
                <button
                  onClick={onOpenGitTab}
                  className="mt-3 w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                >
                  前往 Git 提交 / 分支 / 合并 →
                </button>
              )}
            </div>
          )}

          {/* AI Init Card */}
          <div
            data-testid="detail-ai-init-card"
            className={`flex flex-col justify-between rounded-xl border border-[var(--border-hairline)] border-l-[3px] bg-[var(--surface-panel)] p-4 ${
              view.health.aiInit.initialized &&
              !view.health.aiInit.stale &&
              view.health.aiInit.bgIsolationNone
                ? "border-l-emerald-500"
                : view.health.aiInit.initialized ||
                  view.health.aiInit.hasClaudeDir
                ? "border-l-amber-500"
                : "border-l-rose-500"
            }`}
          >
            <div>
              <div className="flex items-center justify-between">
                <span className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-secondary)]">
                  <Sparkles className="h-4 w-4 text-violet-500" />
                  AI Init 上下文
                </span>
                <span
                  data-testid="detail-ai-init-status"
                  className={`rounded-full px-2 py-0.5 font-mono text-[11px] font-medium ${
                    view.health.aiInit.initialized && view.health.aiInit.stale
                      ? "bg-amber-500/15 text-amber-600 dark:text-amber-300"
                      : view.health.aiInit.initialized
                      ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-300"
                      : view.health.aiInit.hasClaudeDir
                      ? "bg-amber-500/15 text-amber-600 dark:text-amber-300"
                      : "bg-zinc-500/15 text-zinc-500"
                  }`}
                >
                  {view.health.aiInit.initialized && view.health.aiInit.stale
                    ? "建议更新"
                    : view.health.aiInit.initialized
                    ? "已就绪"
                    : view.health.aiInit.hasClaudeDir
                    ? "仅 .claude/"
                    : "未初始化"}
                </span>
              </div>
              {view.health.aiInit.initialized && view.health.aiInit.stale && (
                <div
                  data-testid="detail-ai-init-stale-banner"
                  className="mt-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-700 dark:text-amber-300"
                >
                  {view.health.aiInit.staleReason ??
                    "近期变动较大，建议增量刷新上下文文档"}
                </div>
              )}
              <div className="mt-2.5 space-y-1 text-xs">
                <div className="flex justify-between">
                  <span className="font-mono text-[var(--text-muted)]">
                    AGENTS.md
                  </span>
                  <span
                    className={
                      view.health.aiInit.hasAgentsMd
                        ? "text-emerald-600 dark:text-emerald-400"
                        : "text-[var(--text-muted)]"
                    }
                  >
                    {view.health.aiInit.hasAgentsMd
                      ? view.health.aiInit.agentsMdUpdatedTs
                        ? `主文档 · ${formatRelativeTime(view.health.aiInit.agentsMdUpdatedTs)}`
                        : "存在"
                      : "缺失"}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="font-mono text-[var(--text-muted)]">
                    CLAUDE.md
                  </span>
                  <span
                    title={
                      view.health.aiInit.claudeMdPointsToAgents
                        ? "已通过 @AGENTS.md 引用主文档，Claude Code 与其他 AI 共用同一份规范"
                        : undefined
                    }
                    className={
                      view.health.aiInit.claudeMdPointsToAgents
                        ? "text-cyan-600 dark:text-cyan-400"
                        : view.health.aiInit.hasClaudeMd
                        ? "text-emerald-600 dark:text-emerald-400"
                        : "text-[var(--text-muted)]"
                    }
                  >
                    {view.health.aiInit.claudeMdPointsToAgents
                      ? "→ @AGENTS.md"
                      : view.health.aiInit.hasClaudeMd
                      ? view.health.aiInit.claudeMdUpdatedTs ??
                        view.health.aiInit.initDocUpdatedTs
                        ? `存在 · ${formatRelativeTime(
                            (view.health.aiInit.claudeMdUpdatedTs ??
                              view.health.aiInit.initDocUpdatedTs)!
                          )}`
                        : "存在"
                      : "缺失"}
                  </span>
                </div>
                {(enabledAiEngines.includes("agy") ||
                  view.health.aiInit.hasGeminiMd) && (
                  <div className="flex justify-between">
                    <span className="font-mono text-[var(--text-muted)]">
                      GEMINI.md
                    </span>
                    <span
                      className={
                        view.health.aiInit.hasGeminiMd
                          ? "text-[var(--accent)]"
                          : "text-[var(--text-muted)]"
                      }
                    >
                      {view.health.aiInit.hasGeminiMd
                        ? view.health.aiInit.geminiMdUpdatedTs
                          ? `存在 · ${formatRelativeTime(view.health.aiInit.geminiMdUpdatedTs)}`
                          : "存在"
                        : "无"}
                    </span>
                  </div>
                )}
                <div className="flex justify-between">
                  <span className="font-mono text-[var(--text-muted)]">
                    .claude/
                  </span>
                  <span
                    className={
                      view.health.aiInit.hasClaudeDir
                        ? "text-[var(--accent)]"
                        : "text-[var(--text-muted)]"
                    }
                  >
                    {view.health.aiInit.hasClaudeDir ? "存在" : "无"}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[var(--text-muted)]">
                    bgIsolation
                  </span>
                  <span
                    title={
                      view.health.aiInit.bgIsolationSource
                        ? `来源：${view.health.aiInit.bgIsolationSource}`
                        : "未在 .claude/settings*.json 中配置"
                    }
                    className={`font-mono ${
                      view.health.aiInit.bgIsolationNone
                        ? "text-emerald-600 dark:text-emerald-400"
                        : view.health.aiInit.bgIsolation
                        ? "text-amber-600 dark:text-amber-400"
                        : "text-[var(--text-muted)]"
                    }`}
                  >
                    {view.health.aiInit.bgIsolation
                      ? `"${view.health.aiInit.bgIsolation}"${
                          view.health.aiInit.bgIsolationSource?.includes("全局")
                            ? " (全局)"
                            : ""
                        }`
                      : "未配置"}
                  </span>
                </div>
              </div>
            </div>
            <div className="mt-3 flex flex-col gap-1.5">
              {(() => {
                const primaryDoc = resolvePrimaryInitDocName(view.health.aiInit);
                const effEngine = resolveEffectiveEngine(view, {
                  defaultAiEngine,
                  enabledAiEngines,
                });
                const effLabel = engineDisplayName(effEngine);
                if (!view.health.aiInit.initialized) {
                  return (
                    <>
                      <button
                        type="button"
                        data-testid="detail-create-agents-init-btn"
                        onClick={onCreateAiInit}
                        title={`使用当前默认引擎（${effLabel}）扫描仓库并生成通用的 AGENTS.md 与 @AGENTS.md 指针`}
                        className="w-full rounded-lg border border-violet-500/35 bg-violet-500/10 py-1.5 text-xs font-medium text-violet-700 hover:bg-violet-500/20 dark:text-violet-300"
                      >
                        用 {effLabel} 初始化 AGENTS.md
                      </button>
                      {enabledAiEngines.includes("claude") && (
                        <button
                          type="button"
                          onClick={onClaudeInit}
                          className="text-right text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:underline"
                        >
                          或打开 Claude 终端手动 /init
                        </button>
                      )}
                    </>
                  );
                }
                if (view.health.aiInit.stale) {
                  return (
                    <>
                      <div className="flex gap-1.5">
                        <button
                          type="button"
                          data-testid="detail-refresh-init-btn"
                          onClick={onRefreshClaudeInit}
                          title={`使用 ${effLabel} 增量刷新 ${primaryDoc}，仅更新过时结构与命令，保留手写规则`}
                          className="flex-1 rounded-lg bg-amber-600 py-1.5 text-xs font-medium text-white shadow-2xs transition hover:bg-amber-700"
                        >
                          增量更新 {primaryDoc}
                        </button>
                        <button
                          type="button"
                          data-testid="detail-mark-init-checked-btn"
                          onClick={onMarkInitChecked}
                          title={`确认当前 ${primaryDoc} 依然准确，将当前 HEAD 记为新的同步基准`}
                          className="shrink-0 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                        >
                          确认仍有效
                        </button>
                      </div>
                      {enabledAiEngines.includes("claude") && (
                        <button
                          type="button"
                          onClick={onClaudeInit}
                          className="text-right text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)] hover:underline"
                        >
                          或打开空白终端手动 /init
                        </button>
                      )}
                    </>
                  );
                }
                return (
                  <button
                    type="button"
                    data-testid="detail-refresh-init-btn"
                    onClick={onRefreshClaudeInit}
                    title={`使用 ${effLabel} 按最新代码增量同步更新 ${primaryDoc}`}
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                  >
                    增量刷新 {primaryDoc}
                  </button>
                );
              })()}
              {view.health.aiInit.hasClaudeMd &&
                !view.health.aiInit.hasAgentsMd && (
                  <button
                    type="button"
                    data-testid="detail-migrate-agents-btn"
                    onClick={onMigrateToAgentsMd}
                    title="将现有 CLAUDE.md 无损迁移为 AGENTS.md，并将 CLAUDE.md 改为 @AGENTS.md 指针"
                    className="w-full rounded-lg border border-cyan-500/35 bg-cyan-500/10 py-1.5 text-xs font-medium text-cyan-700 hover:bg-cyan-500/20 dark:text-cyan-300"
                  >
                    迁移至 AGENTS.md（全 AI 通用）
                  </button>
                )}
              <div className="flex gap-1.5">
                {!view.health.aiInit.bgIsolationNone && (
                  <button
                    onClick={onSetBgIsolationNone}
                    className="flex-1 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] py-1.5 text-xs font-medium text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
                  >
                    写入 bgIsolation: &quot;none&quot;
                  </button>
                )}
                {view.health.aiInit.bgIsolation &&
                  view.health.aiInit.bgIsolationSource?.startsWith(
                    ".claude/"
                  ) && (
                    <button
                      onClick={onRemoveBgIsolation}
                      className={`${
                        view.health.aiInit.bgIsolationNone
                          ? "w-full"
                          : "shrink-0 px-2.5"
                      } rounded-lg border border-rose-500/35 bg-rose-500/8 py-1.5 text-xs font-medium text-rose-600 hover:bg-rose-500/15 dark:text-rose-300`}
                    >
                      移除 bgIsolation
                    </button>
                  )}
              </div>
            </div>
          </div>

          {/* CodeGraph Card (dev projects only) */}
          {view.projectKind !== "general" && (
            <div
              className={`flex flex-col justify-between rounded-xl border border-[var(--border-hairline)] border-l-[3px] bg-[var(--surface-panel)] p-4 ${
                view.health.codegraph.state === "indexed" ||
                view.health.codegraph.state === "indexed_no_git"
                  ? "border-l-emerald-500"
                  : view.health.codegraph.state === "stale"
                  ? "border-l-amber-500"
                  : "border-l-rose-500"
              }`}
            >
              <div>
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-secondary)]">
                    <Network className="h-4 w-4 text-emerald-500" />
                    CodeGraph 知识图谱
                  </span>
                  <span
                    className={`rounded-full px-2 py-0.5 font-mono text-[11px] font-medium ${
                      view.health.codegraph.state === "indexed"
                        ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-300"
                        : view.health.codegraph.state === "stale"
                        ? "bg-amber-500/15 text-amber-600 dark:text-amber-300"
                        : view.health.codegraph.state === "indexed_no_git"
                        ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                        : "bg-zinc-500/15 text-zinc-500"
                    }`}
                  >
                    {view.health.codegraph.state === "indexed"
                      ? "已同步"
                      : view.health.codegraph.state === "stale"
                      ? "可能滞后"
                      : view.health.codegraph.state === "indexed_no_git"
                      ? "已索引"
                      : "未建立"}
                  </span>
                </div>
                {view.health.codegraph.exists ? (
                  <div className="mt-2.5 space-y-1 text-xs text-[var(--text-secondary)]">
                    <div className="flex justify-between">
                      <span className="text-[var(--text-muted)]">最近索引</span>
                      <span>
                        {formatRelativeTime(view.health.codegraph.lastIndexedTs)}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-[var(--text-muted)]">相对提交</span>
                      <span>
                        {view.health.codegraph.state === "indexed_no_git"
                          ? "无 Git 提交基准"
                          : formatLag(view.health.codegraph.lagSeconds)}
                      </span>
                    </div>
                  </div>
                ) : (
                  <p className="mt-2 text-xs text-[var(--text-muted)]">
                    尚未建立 .codegraph/ 索引，建立后 AI 可一次查询调用链与源码。
                  </p>
                )}
              </div>
              <button
                onClick={() =>
                  onCodegraphAction(
                    view.health.codegraph.exists ? "index" : "init"
                  )
                }
                className={`mt-3 w-full rounded-lg border py-1.5 text-xs font-medium transition ${
                  view.health.codegraph.state === "stale"
                    ? "border-amber-500/40 bg-amber-500/12 text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
                    : "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                }`}
              >
                {view.health.codegraph.exists
                  ? "后台重建索引 (codegraph index)"
                  : "初始化索引 (codegraph init)"}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
