import {
  Archive,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useMemo, useState } from "react";
import {
  computeSmartCleanupBuckets,
  DEFAULT_T3_CONTEXT_THRESHOLDS,
  formatContextTokensCompact,
  type SmartCleanupRuleConfig,
  type T3ContextThresholdConfig,
} from "../../lib/t3codeUtils";
import type {
  T3Overview,
  T3ProjectBatchAction,
  T3ThreadBatchAction,
} from "../../types";

export function T3SmartCleanupCard({
  overview,
  contextConfig = DEFAULT_T3_CONTEXT_THRESHOLDS,
  busy,
  onSelectThreadIds,
  onRunThreadCleanup,
  onRunProjectCleanup,
}: {
  overview: T3Overview;
  contextConfig?: T3ContextThresholdConfig;
  busy: boolean;
  onSelectThreadIds: (ids: string[], label: string) => void;
  onRunThreadCleanup: (
    ids: string[],
    action: T3ThreadBatchAction,
    title: string,
    danger?: boolean
  ) => void;
  onRunProjectCleanup: (
    ids: string[],
    action: T3ProjectBatchAction,
    title: string,
    danger?: boolean
  ) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [config, setConfig] = useState<SmartCleanupRuleConfig>({
    tinyMaxItems: 2,
    tinyMinIdleDays: 0,
    staleSettledDays: 7,
    keepRecentPerProject: 2,
  });
  const [tinyAction, setTinyAction] = useState<"delete" | "archive">("delete");
  const [staleAction, setStaleAction] = useState<"archive" | "delete">("archive");
  const [emptyProjAction, setEmptyProjAction] = useState<"remove" | "archive">(
    "remove"
  );

  const [zombieAction, setZombieAction] = useState<"settle" | "archive">("settle");

  const buckets = useMemo(
    () =>
      computeSmartCleanupBuckets(
        overview.threads,
        overview.projects,
        config,
        contextConfig
      ),
    [overview.threads, overview.projects, config, contextConfig]
  );

  const totalActionable =
    buckets.tinyThreadIds.length +
    buckets.staleSettledThreadIds.length +
    buckets.emptyProjectIds.length +
    buckets.activeBloatedThreadIds.length +
    buckets.zombieBloatedThreadIds.length;

  return (
    <div className="shrink-0 border-b border-[var(--border-hairline)] bg-gradient-to-r from-[var(--accent-soft)]/50 via-[var(--surface-panel)] to-[var(--surface-panel)] px-5 py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex flex-wrap items-center gap-2 text-left text-xs"
        >
          <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
          <span className="font-semibold text-[var(--text-primary)]">
            一键智能大扫除体检
          </span>
          <span className="rounded-full bg-orange-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-orange-700 dark:text-orange-300">
            活跃膨胀 {buckets.activeBloatedThreadIds.length}
          </span>
          <span className="rounded-full bg-violet-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-violet-700 dark:text-violet-300">
            僵尸膨胀 {buckets.zombieBloatedThreadIds.length}
          </span>
          <span className="rounded-full bg-rose-500/12 px-2 py-0.5 font-mono text-[10px] font-semibold text-rose-700 dark:text-rose-300">
            极短空会话 {buckets.tinyThreadIds.length}
          </span>
          <span className="rounded-full bg-amber-500/12 px-2 py-0.5 font-mono text-[10px] font-semibold text-amber-700 dark:text-amber-300">
            超期已 Settle {buckets.staleSettledThreadIds.length}
          </span>
          <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10px] font-semibold text-[var(--accent)]">
            零会话空项目 {buckets.emptyProjectIds.length}
          </span>
          {expanded ? (
            <ChevronUp className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          )}
        </button>

        {!expanded && totalActionable > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            {buckets.activeBloatedThreadIds.length > 0 && (
              <button
                type="button"
                onClick={() =>
                  onSelectThreadIds(
                    buckets.activeBloatedThreadIds,
                    `已选中 ${buckets.activeBloatedThreadIds.length} 条活跃膨胀会话`
                  )
                }
                className="rounded-md border border-orange-500/35 bg-orange-500/12 px-2 py-0.5 font-medium text-orange-700 hover:bg-orange-500/22 dark:text-orange-300"
              >
                筛选活跃膨胀 ({buckets.activeBloatedThreadIds.length})
              </button>
            )}
            {buckets.zombieBloatedThreadIds.length > 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  onRunThreadCleanup(
                    buckets.zombieBloatedThreadIds,
                    zombieAction,
                    `上下文防膨胀 · 僵尸膨胀会话 (${buckets.zombieBloatedThreadIds.length} 条)`,
                    false
                  )
                }
                className="rounded-md border border-violet-500/35 bg-violet-500/12 px-2 py-0.5 font-medium text-violet-700 hover:bg-violet-500/22 disabled:opacity-40 dark:text-violet-300"
              >
                零成本 Settle 僵尸 ({buckets.zombieBloatedThreadIds.length})
              </button>
            )}
            {buckets.tinyThreadIds.length > 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  onRunThreadCleanup(
                    buckets.tinyThreadIds,
                    tinyAction,
                    `智能大扫除 · 极短空会话 (${buckets.tinyThreadIds.length} 条)`,
                    tinyAction === "delete"
                  )
                }
                className="rounded-md border border-rose-500/30 bg-rose-500/10 px-2 py-0.5 font-medium text-rose-700 hover:bg-rose-500/20 disabled:opacity-40 dark:text-rose-300"
              >
                清理极短会话 ({buckets.tinyThreadIds.length})
              </button>
            )}
            {buckets.staleSettledThreadIds.length > 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  onRunThreadCleanup(
                    buckets.staleSettledThreadIds,
                    staleAction,
                    `智能大扫除 · 超期已 Settle (${buckets.staleSettledThreadIds.length} 条)`,
                    staleAction === "delete"
                  )
                }
                className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 font-medium text-amber-700 hover:bg-amber-500/20 disabled:opacity-40 dark:text-amber-300"
              >
                归档超期 Settle ({buckets.staleSettledThreadIds.length})
              </button>
            )}
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="text-[11px] text-[var(--accent)] hover:underline"
            >
              调规则
            </button>
          </div>
        )}
      </div>

      {expanded && (
        <div className="mt-2.5 grid grid-cols-1 gap-2.5 md:grid-cols-3">
          {/* Bucket 1: Tiny / Throwaway Threads */}
          <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-3 text-xs">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-[var(--text-primary)]">
                1. 极短 / 空试水会话
              </span>
              <span className="font-mono text-sm font-bold text-rose-600 dark:text-rose-400">
                {buckets.tinyThreadIds.length} 条
              </span>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
              <span>记录 ≤</span>
              <select
                value={config.tinyMaxItems}
                onChange={(e) =>
                  setConfig((c) => ({ ...c, tinyMaxItems: Number(e.target.value) }))
                }
                className="rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-0.5"
              >
                {[0, 1, 2, 4].map((n) => (
                  <option key={n} value={n}>
                    {n} 条
                  </option>
                ))}
              </select>
              <span>动作:</span>
              <select
                value={tinyAction}
                onChange={(e) =>
                  setTinyAction(e.target.value as "delete" | "archive")
                }
                className="rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-0.5"
              >
                <option value="delete">删除（Dry-Run）</option>
                <option value="archive">归档（可撤销）</option>
              </select>
            </div>
            <div className="mt-2.5 flex items-center justify-end gap-1.5">
              <button
                type="button"
                disabled={buckets.tinyThreadIds.length === 0}
                onClick={() =>
                  onSelectThreadIds(
                    buckets.tinyThreadIds,
                    `已选中 ${buckets.tinyThreadIds.length} 条极短空会话`
                  )
                }
                className="rounded-lg border border-[var(--border-hairline)] px-2 py-1 text-[11px] text-[var(--text-secondary)] disabled:opacity-40"
              >
                在列表选中
              </button>
              <button
                type="button"
                disabled={busy || buckets.tinyThreadIds.length === 0}
                onClick={() =>
                  onRunThreadCleanup(
                    buckets.tinyThreadIds,
                    tinyAction,
                    `智能大扫除 · 极短空会话 (${buckets.tinyThreadIds.length} 条)`,
                    tinyAction === "delete"
                  )
                }
                className="inline-flex items-center gap-1 rounded-lg bg-rose-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-rose-500 disabled:opacity-40"
              >
                {tinyAction === "delete" ? (
                  <Trash2 className="h-3 w-3" />
                ) : (
                  <Archive className="h-3 w-3" />
                )}
                一键{tinyAction === "delete" ? "删除" : "归档"}
              </button>
            </div>
          </div>

          {/* Bucket 2: Stale Settled Threads */}
          <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-3 text-xs">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-[var(--text-primary)]">
                2. 超期已 Settle 会话
              </span>
              <span className="font-mono text-sm font-bold text-amber-600 dark:text-amber-400">
                {buckets.staleSettledThreadIds.length} 条
              </span>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
              <select
                value={config.staleSettledDays}
                onChange={(e) =>
                  setConfig((c) => ({
                    ...c,
                    staleSettledDays: Number(e.target.value),
                  }))
                }
                className="rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-0.5"
              >
                {[3, 7, 14, 30].map((d) => (
                  <option key={d} value={d}>
                    闲置 ≥ {d} 天
                  </option>
                ))}
              </select>
              <select
                value={config.keepRecentPerProject}
                onChange={(e) =>
                  setConfig((c) => ({
                    ...c,
                    keepRecentPerProject: Number(e.target.value),
                  }))
                }
                className="rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-0.5"
              >
                {[0, 1, 2, 3, 5].map((k) => (
                  <option key={k} value={k}>
                    每项目保底留 {k} 条
                  </option>
                ))}
              </select>
              <select
                value={staleAction}
                onChange={(e) =>
                  setStaleAction(e.target.value as "archive" | "delete")
                }
                className="rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-0.5"
              >
                <option value="archive">归档（可撤销）</option>
                <option value="delete">删除（Dry-Run）</option>
              </select>
            </div>
            <div className="mt-2.5 flex items-center justify-end gap-1.5">
              <button
                type="button"
                disabled={buckets.staleSettledThreadIds.length === 0}
                onClick={() =>
                  onSelectThreadIds(
                    buckets.staleSettledThreadIds,
                    `已选中 ${buckets.staleSettledThreadIds.length} 条超期已 Settle 会话`
                  )
                }
                className="rounded-lg border border-[var(--border-hairline)] px-2 py-1 text-[11px] text-[var(--text-secondary)] disabled:opacity-40"
              >
                在列表选中
              </button>
              <button
                type="button"
                disabled={busy || buckets.staleSettledThreadIds.length === 0}
                onClick={() =>
                  onRunThreadCleanup(
                    buckets.staleSettledThreadIds,
                    staleAction,
                    `智能大扫除 · 超期已 Settle (${buckets.staleSettledThreadIds.length} 条)`,
                    staleAction === "delete"
                  )
                }
                className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-amber-500 disabled:opacity-40"
              >
                {staleAction === "delete" ? (
                  <Trash2 className="h-3 w-3" />
                ) : (
                  <Archive className="h-3 w-3" />
                )}
                一键{staleAction === "delete" ? "删除" : "归档"}
              </button>
            </div>
          </div>

          {/* Bucket 3: Empty Projects */}
          <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-3 text-xs">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-[var(--text-primary)]">
                3. 零会话空项目
              </span>
              <span className="font-mono text-sm font-bold text-[var(--accent)]">
                {buckets.emptyProjectIds.length} 个
              </span>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
              <span>仅限 0 会话且未置顶项目 · 动作:</span>
              <select
                value={emptyProjAction}
                onChange={(e) =>
                  setEmptyProjAction(e.target.value as "remove" | "archive")
                }
                className="rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-0.5"
              >
                <option value="remove">移除记录（不删代码）</option>
                <option value="archive">归档（可撤销）</option>
              </select>
            </div>
            <div className="mt-2.5 flex items-center justify-end gap-1.5">
              <button
                type="button"
                disabled={busy || buckets.emptyProjectIds.length === 0}
                onClick={() =>
                  onRunProjectCleanup(
                    buckets.emptyProjectIds,
                    emptyProjAction,
                    `智能大扫除 · 零会话空项目 (${buckets.emptyProjectIds.length} 个)`,
                    emptyProjAction === "remove"
                  )
                }
                className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[var(--accent-solid)] disabled:opacity-40"
              >
                一键{emptyProjAction === "remove" ? "移除记录" : "归档"}
              </button>
            </div>
          </div>

          {/* Bucket 4: Active Bloated Threads */}
          <div className="rounded-xl border border-orange-500/30 bg-[var(--surface-panel)] p-3 text-xs md:col-span-2">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-[var(--text-primary)]">
                4. 活跃膨胀会话（建议进 T3 执行 /compact 或 handoff）
              </span>
              <span className="font-mono text-sm font-bold text-orange-600 dark:text-orange-400">
                {buckets.activeBloatedThreadIds.length} 条
              </span>
            </div>
            <p className="mt-1.5 text-[11px] text-[var(--text-secondary)]">
              AGY/Claude ≥ {formatContextTokensCompact(contextConfig.warnTokens)}、Codex ≥{" "}
              {formatContextTokensCompact(contextConfig.codexWarnTokens)} 且近{" "}
              {contextConfig.zombieIdleDays} 天活跃。点击下方按钮在列表按上下文降序筛选，再点水位胶囊直跳 T3 对应线程自行压缩或整理交接。
            </p>
            <div className="mt-2.5 flex items-center justify-end gap-1.5">
              <button
                type="button"
                disabled={buckets.activeBloatedThreadIds.length === 0}
                onClick={() =>
                  onSelectThreadIds(
                    buckets.activeBloatedThreadIds,
                    `已选中 ${buckets.activeBloatedThreadIds.length} 条活跃膨胀会话`
                  )
                }
                className="rounded-lg border border-[var(--border-hairline)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] disabled:opacity-40"
              >
                在列表选中
              </button>
            </div>
          </div>

          {/* Bucket 5: Zombie Bloated Threads */}
          <div className="rounded-xl border border-violet-500/30 bg-[var(--surface-panel)] p-3 text-xs">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-[var(--text-primary)]">
                5. 僵尸膨胀会话（建议零成本 Settle）
              </span>
              <span className="font-mono text-sm font-bold text-violet-600 dark:text-violet-400">
                {buckets.zombieBloatedThreadIds.length} 条
              </span>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
              <span>超预警线且闲置 ≥ {contextConfig.zombieIdleDays} 天 · 动作:</span>
              <select
                value={zombieAction}
                onChange={(e) =>
                  setZombieAction(e.target.value as "settle" | "archive")
                }
                className="rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-0.5"
              >
                <option value="settle">Settle（零成本防误续聊）</option>
                <option value="archive">归档（可撤销）</option>
              </select>
            </div>
            <div className="mt-2.5 flex items-center justify-end gap-1.5">
              <button
                type="button"
                disabled={buckets.zombieBloatedThreadIds.length === 0}
                onClick={() =>
                  onSelectThreadIds(
                    buckets.zombieBloatedThreadIds,
                    `已选中 ${buckets.zombieBloatedThreadIds.length} 条僵尸膨胀会话`
                  )
                }
                className="rounded-lg border border-[var(--border-hairline)] px-2 py-1 text-[11px] text-[var(--text-secondary)] disabled:opacity-40"
              >
                在列表选中
              </button>
              <button
                type="button"
                disabled={busy || buckets.zombieBloatedThreadIds.length === 0}
                onClick={() =>
                  onRunThreadCleanup(
                    buckets.zombieBloatedThreadIds,
                    zombieAction,
                    `上下文防膨胀 · 僵尸膨胀会话 (${buckets.zombieBloatedThreadIds.length} 条)`,
                    false
                  )
                }
                className="inline-flex items-center gap-1 rounded-lg bg-violet-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-violet-500 disabled:opacity-40"
              >
                {zombieAction === "settle" ? (
                  <CheckCircle2 className="h-3 w-3" />
                ) : (
                  <Archive className="h-3 w-3" />
                )}
                一键{zombieAction === "settle" ? "Settle" : "归档"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
