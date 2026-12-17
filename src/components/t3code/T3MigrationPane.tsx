import {
  ArrowRightLeft,
  CheckCircle2,
  Eye,
  Play,
  RefreshCw,
  Search,
  Sparkles,
  X,
  Zap,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../../api";
import { formatRelativeTime } from "../../lib/promptBundle";
import { filterExternalSessions, providerDisplayLabel } from "../../lib/t3codeUtils";
import type {
  ExternalSessionItem,
  T3BatchActionReport,
  T3MigrationPlanItem,
  T3NativeImportCandidate,
  T3Overview,
} from "../../types";
import type { T3ToastFn } from "../T3CodePage";
import { BatchReportModal } from "./BatchReportModal";

export function T3MigrationPane({
  overview,
  homeOverride,
  busy,
  onBusyChange,
  onReload,
  onToast,
}: {
  overview: T3Overview;
  homeOverride: string | null;
  busy: boolean;
  onBusyChange: (b: boolean) => void;
  onReload: () => Promise<void>;
  onToast: T3ToastFn;
}) {
  // Mode 1: Official Native Project Import (`agentSessions.scan` + `agentSessions.import`)
  const [nativeCandidates, setNativeCandidates] = useState<T3NativeImportCandidate[]>([]);
  const [nativeLoading, setNativeLoading] = useState(false);
  const [nativeError, setNativeError] = useState<string | null>(null);
  const [selectedNativePaths, setSelectedNativePaths] = useState<Set<string>>(
    new Set()
  );

  // Mode 2: Per-Session Curated Handoff Migration
  const [sessions, setSessions] = useState<ExternalSessionItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [sourceFilter, setSourceFilter] = useState<
    "all" | "claude" | "codex" | "antigravity"
  >("all");
  const [hideAlreadyInT3, setHideAlreadyInT3] = useState(true);
  const [query, setQuery] = useState("");
  const [selectedUids, setSelectedUids] = useState<Set<string>>(new Set());

  // Migration options
  const [maxTurns, setMaxTurns] = useState(8);
  const [preferHandoffOnly, setPreferHandoffOnly] = useState(false);
  const [autoCreateProjects, setAutoCreateProjects] = useState(true);
  const [targetModelKey, setTargetModelKey] = useState("");

  // Modals
  const [planItems, setPlanItems] = useState<T3MigrationPlanItem[] | null>(null);
  const [editingIdx, setEditingIdx] = useState<number>(0);
  const [pendingReport, setPendingReport] = useState<{
    report: T3BatchActionReport;
    title: string;
    confirmFn?: () => Promise<void>;
  } | null>(null);

  const loadNativeCandidates = useCallback(async () => {
    if (!overview.env.serverOnline) {
      setNativeCandidates([]);
      setNativeError("T3 Code 服务离线，拉起后可使用官方原生按项目一键导入");
      return;
    }
    setNativeLoading(true);
    setNativeError(null);
    try {
      const list = await api.scanT3NativeImportCandidates(homeOverride);
      setNativeCandidates(list);
      setSelectedNativePaths(new Set());
    } catch (err) {
      setNativeError(String(err));
    } finally {
      setNativeLoading(false);
    }
  }, [homeOverride, overview.env.serverOnline]);

  const loadExternal = useCallback(async () => {
    setLoading(true);
    try {
      const list = await api.scanExternalSessionsForT3(homeOverride);
      setSessions(list);
      setSelectedUids(new Set());
    } catch (err) {
      onToast(`扫描外部会话失败: ${String(err)}`, "error");
    } finally {
      setLoading(false);
    }
  }, [homeOverride, onToast]);

  useEffect(() => {
    loadNativeCandidates();
    loadExternal();
  }, [loadNativeCandidates, loadExternal]);

  const filtered = useMemo(
    () =>
      filterExternalSessions(sessions, {
        source: sourceFilter,
        hideAlreadyInT3,
        query,
      }),
    [sessions, sourceFilter, hideAlreadyInT3, query]
  );

  const countsBySource = useMemo(() => {
    const map = { claude: 0, codex: 0, antigravity: 0 };
    sessions.forEach((s) => {
      if (s.source === "claude") map.claude += 1;
      else if (s.source === "codex") map.codex += 1;
      else if (s.source === "antigravity") map.antigravity += 1;
    });
    return map;
  }, [sessions]);

  const handleNativeImportPreview = async () => {
    const targets = nativeCandidates
      .filter((c) => selectedNativePaths.has(c.path))
      .map((c) => ({
        path: c.path,
        title: c.title,
        projectId: c.projectId,
      }));
    if (targets.length === 0) {
      onToast("请至少选择一个待原生导入的项目", "info");
      return;
    }
    try {
      const preview = await api.runT3NativeProjectImport({
        homeOverride,
        targets,
        autoCreateMissingProjects: autoCreateProjects,
        dryRun: true,
      });
      setPendingReport({
        report: preview,
        title: "T3 官方原生按项目导入（零 Token 完整导入）",
        confirmFn: async () => {
          onBusyChange(true);
          try {
            const finalReport = await api.runT3NativeProjectImport({
              homeOverride,
              targets,
              autoCreateMissingProjects: autoCreateProjects,
              dryRun: false,
            });
            setPendingReport({
              report: finalReport,
              title: "官方原生导入 · 完成",
            });
            setSelectedNativePaths(new Set());
            await onReload();
            await loadNativeCandidates();
            await loadExternal();
            onToast(finalReport.summary, finalReport.failed > 0 ? "error" : "success");
          } catch (err) {
            onToast(`原生导入失败: ${String(err)}`, "error");
          } finally {
            onBusyChange(false);
          }
        },
      });
    } catch (err) {
      onToast(`生成预演失败: ${String(err)}`, "error");
    }
  };

  const handleGeneratePlan = async () => {
    if (selectedUids.size === 0) {
      onToast("请至少选择一条外部会话", "info");
      return;
    }
    onBusyChange(true);
    try {
      const plan = await api.planT3SessionMigration({
        homeOverride,
        sessionUids: Array.from(selectedUids),
        maxTurns,
        preferHandoffOnly,
      });
      if (plan.length === 0) {
        onToast("未能生成迁移计划", "info");
        return;
      }
      setPlanItems(plan);
      setEditingIdx(0);
    } catch (err) {
      onToast(`生成迁移计划失败: ${String(err)}`, "error");
    } finally {
      onBusyChange(false);
    }
  };

  const handleExecuteMigration = async () => {
    if (!planItems || planItems.length === 0) return;
    if (!overview.env.serverOnline) {
      onToast("T3 Code 服务当前离线，请先点击顶部「一键拉起 T3 Code」", "error");
      return;
    }
    const [prov, model] = targetModelKey ? targetModelKey.split("::") : [null, null];
    onBusyChange(true);
    try {
      const report = await api.executeT3SessionMigration({
        homeOverride,
        items: planItems.map((p) => ({
          uid: p.uid,
          source: p.source,
          sessionId: p.sessionId,
          title: p.title,
          cwd: p.cwd,
          targetProjectId: p.targetProjectId,
          strategy: p.strategy,
          handoffMarkdown: p.handoffMarkdown,
        })),
        autoCreateMissingProjects: autoCreateProjects,
        skipAlreadyInT3: true,
        provider: prov || null,
        model: model || null,
        dryRun: false,
      });
      setPlanItems(null);
      setPendingReport({
        report,
        title: "跨工具会话迁移 · 完成",
      });
      setSelectedUids(new Set());
      await onReload();
      await loadExternal();
      onToast(report.summary, report.failed > 0 ? "error" : "success");
    } catch (err) {
      onToast(`执行迁移失败: ${String(err)}`, "error");
    } finally {
      onBusyChange(false);
    }
  };

  const pendingNativeCandidates = nativeCandidates.filter((c) => !c.alreadyImported);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Mode 1: Official Native Project Import Strip */}
      <div className="shrink-0 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-5 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Zap className="h-4 w-4 text-emerald-500" />
            <span className="text-xs font-semibold text-[var(--text-primary)]">
              模式一：T3 官方原生按项目一键导入（零 Token · 完整保留历史）
            </span>
            <span className="rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
              可导入项目 {pendingNativeCandidates.length} / 扫描到 {nativeCandidates.length}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={loadNativeCandidates}
              disabled={nativeLoading}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)]"
            >
              <RefreshCw
                className={`h-3 w-3 ${nativeLoading ? "animate-spin" : ""}`}
              />
              扫描官方候选
            </button>
            {pendingNativeCandidates.length > 0 && (
              <button
                type="button"
                onClick={() =>
                  setSelectedNativePaths(
                    selectedNativePaths.size === pendingNativeCandidates.length
                      ? new Set()
                      : new Set(pendingNativeCandidates.map((c) => c.path))
                  )
                }
                className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)]"
              >
                {selectedNativePaths.size === pendingNativeCandidates.length
                  ? "取消全选"
                  : "全选未导入"}
              </button>
            )}
            <button
              type="button"
              disabled={busy || selectedNativePaths.size === 0}
              onClick={handleNativeImportPreview}
              className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1 text-[11px] font-semibold text-white transition hover:bg-emerald-500 disabled:opacity-40"
            >
              <Zap className="h-3 w-3" />
              原生导入 ({selectedNativePaths.size})
            </button>
          </div>
        </div>

        {nativeError ? (
          <div className="mt-2 text-[11px] text-amber-600 dark:text-amber-400">
            {nativeError}
          </div>
        ) : nativeCandidates.length === 0 ? (
          <div className="mt-1.5 text-[11px] text-[var(--text-muted)]">
            {nativeLoading
              ? "正在调用 T3 Code agentSessions.scan 扫描本机可原生导入的 Claude / Codex 项目..."
              : "暂未发现待原生导入的外部项目（或均已导入）。"}
          </div>
        ) : (
          <div className="mt-2 flex max-h-28 flex-wrap gap-1.5 overflow-y-auto">
            {nativeCandidates.map((c) => {
              const checked = selectedNativePaths.has(c.path);
              return (
                <button
                  key={c.path}
                  type="button"
                  onClick={() =>
                    setSelectedNativePaths((prev) => {
                      const next = new Set(prev);
                      if (next.has(c.path)) next.delete(c.path);
                      else next.add(c.path);
                      return next;
                    })
                  }
                  className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] transition ${
                    checked
                      ? "border-emerald-500 bg-emerald-500/15 text-emerald-800 dark:text-emerald-200"
                      : c.alreadyImported
                      ? "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)] opacity-65"
                      : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-primary)] hover:border-emerald-500/50"
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => {}}
                    className="rounded"
                  />
                  <span className="max-w-[140px] truncate font-medium">
                    {c.title}
                  </span>
                  <span className="font-mono text-[10px] text-[var(--text-muted)]">
                    {c.threadCount}条
                  </span>
                  <span className="text-[10px] text-[var(--text-muted)]">
                    [{c.sources.join("/")}]
                  </span>
                  {c.alreadyImported && (
                    <span className="text-[10px] text-emerald-600 dark:text-emerald-400">
                      已导入
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Mode 2: Per-Session Curated Filter & Config Bar */}
      <div className="shrink-0 space-y-2 border-b border-[var(--border-hairline)] bg-[var(--surface-base)] px-5 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1">
            <span className="mr-1 text-[11px] font-semibold text-[var(--text-secondary)]">
              模式二 · 单条精选：
            </span>
            {(
              [
                ["all", `全部 (${sessions.length})`],
                ["claude", `Claude Code (${countsBySource.claude})`],
                ["codex", `Codex (${countsBySource.codex})`],
                ["antigravity", `Antigravity (${countsBySource.antigravity})`],
              ] as const
            ).map(([val, label]) => (
              <button
                key={val}
                type="button"
                onClick={() => setSourceFilter(val)}
                className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                  sourceFilter === val
                    ? "bg-[var(--accent-soft)] text-[var(--accent)] ring-1 ring-[var(--accent-border)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-2">
            <div className="relative min-w-[190px]">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                data-search-input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索标题、目录、会话 ID..."
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] py-1.5 pr-3 pl-8 text-xs"
              />
            </div>
            <button
              type="button"
              onClick={loadExternal}
              disabled={loading}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-[11px] text-[var(--text-secondary)]"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              重扫
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-secondary)]">
          <div className="flex flex-wrap items-center gap-3">
            <label className="inline-flex cursor-pointer items-center gap-1">
              <input
                type="checkbox"
                checked={hideAlreadyInT3}
                onChange={(e) => setHideAlreadyInT3(e.target.checked)}
              />
              隐藏已在 T3 的会话
            </label>
            <label className="inline-flex cursor-pointer items-center gap-1">
              <input
                type="checkbox"
                checked={autoCreateProjects}
                onChange={(e) => setAutoCreateProjects(e.target.checked)}
              />
              缺失项目自动注册
            </label>
            <label className="inline-flex cursor-pointer items-center gap-1">
              <input
                type="checkbox"
                checked={preferHandoffOnly}
                onChange={(e) => setPreferHandoffOnly(e.target.checked)}
              />
              仅用结构化交接上下文
            </label>
            <label className="inline-flex items-center gap-1">
              摘录最近
              <select
                value={maxTurns}
                onChange={(e) => setMaxTurns(Number(e.target.value))}
                className="rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-0.5 text-[11px]"
              >
                {[4, 8, 12, 20].map((n) => (
                  <option key={n} value={n}>
                    {n} 轮
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="flex items-center gap-2">
            <select
              value={targetModelKey}
              onChange={(e) => setTargetModelKey(e.target.value)}
              className="max-w-[180px] rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-[11px]"
            >
              <option value="">沿用目标项目默认模型</option>
              {overview.availableModels.map((m) => (
                <option
                  key={`${m.provider}::${m.model}`}
                  value={`${m.provider}::${m.model}`}
                >
                  {m.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={busy || selectedUids.size === 0}
              onClick={handleGeneratePlan}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3.5 py-1.5 text-xs font-semibold text-white transition hover:brightness-110 disabled:opacity-40"
            >
              <Eye className="h-3.5 w-3.5" />
              生成 Plan 预览 ({selectedUids.size})
            </button>
          </div>
        </div>
      </div>

      {/* External Session List */}
      <div className="flex-1 overflow-y-auto px-5 py-3">
        {loading ? (
          <div className="flex h-48 items-center justify-center text-xs text-[var(--text-muted)]">
            正在扫描 Claude Code / Codex / Antigravity 本地历史会话...
          </div>
        ) : filtered.length === 0 ? (
          <div className="flex h-48 flex-col items-center justify-center gap-1 rounded-xl border border-dashed border-[var(--border-hairline)] text-xs text-[var(--text-muted)]">
            <ArrowRightLeft className="h-5 w-5 opacity-50" />
            <span>没有发现可迁移的外部会话</span>
          </div>
        ) : (
          <div className="space-y-1.5">
            {filtered.map((s) => {
              const checked = selectedUids.has(s.uid);
              return (
                <div
                  key={s.uid}
                  onClick={() =>
                    setSelectedUids((prev) => {
                      const next = new Set(prev);
                      if (next.has(s.uid)) next.delete(s.uid);
                      else next.add(s.uid);
                      return next;
                    })
                  }
                  className={`flex cursor-pointer select-none items-start gap-3 rounded-xl border px-3.5 py-2.5 transition ${
                    checked
                      ? "border-[var(--accent)] bg-[var(--accent-soft)]/50"
                      : "border-[var(--border-hairline)] bg-[var(--surface-panel)] hover:border-[var(--border-strong)]"
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => {}}
                    className="mt-0.5 rounded"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                          s.source === "claude"
                            ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                            : s.source === "codex"
                            ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                            : "bg-violet-500/15 text-violet-700 dark:text-violet-300"
                        }`}
                      >
                        {providerDisplayLabel(s.source)}
                      </span>
                      <span className="truncate text-xs font-semibold text-[var(--text-primary)]">
                        {s.title}
                      </span>
                      {s.alreadyInT3 && (
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-emerald-500/12 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-300">
                          <CheckCircle2 className="h-2.5 w-2.5" /> 已在 T3
                        </span>
                      )}
                      {s.matchedT3ProjectTitle ? (
                        <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]">
                          匹配项目: {s.matchedT3ProjectTitle}
                        </span>
                      ) : (
                        s.cwd && (
                          <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] text-[var(--accent)]">
                            将自动注册项目
                          </span>
                        )
                      )}
                    </div>
                    {s.preview && (
                      <div className="mt-1 line-clamp-1 text-[11px] text-[var(--text-secondary)]">
                        {s.preview}
                      </div>
                    )}
                    <div className="mt-1 flex flex-wrap items-center gap-2.5 text-[10px] text-[var(--text-muted)]">
                      {s.cwd && <span className="font-mono">{s.cwd}</span>}
                      <span>{s.turnCount} 轮/步</span>
                      {s.updatedAt && <span>更新于 {formatRelativeTime(s.updatedAt)}</span>}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Plan Preview & Editable Handoff Modal */}
      {planItems && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-xs">
          <div className="flex h-[84vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl">
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-5 py-3.5">
              <div className="flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-[var(--accent)]" />
                <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                  跨工具会话迁移 Plan 预览 ({planItems.length} 条)
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setPlanItems(null)}
                disabled={busy}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="grid min-h-0 flex-1 grid-cols-12">
              <div className="col-span-5 overflow-y-auto border-r border-[var(--border-hairline)] bg-[var(--surface-base)] p-3">
                <div className="space-y-1.5">
                  {planItems.map((item, idx) => (
                    <button
                      key={item.uid}
                      type="button"
                      onClick={() => setEditingIdx(idx)}
                      className={`w-full rounded-xl border p-2.5 text-left text-xs transition ${
                        editingIdx === idx
                          ? "border-[var(--accent)] bg-[var(--accent-soft)]/60"
                          : "border-[var(--border-hairline)] bg-[var(--surface-panel)] hover:border-[var(--border-strong)]"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-semibold text-[var(--text-primary)]">
                          {item.title}
                        </span>
                        <span className="shrink-0 rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px]">
                          {providerDisplayLabel(item.source)}
                        </span>
                      </div>
                      <div className="mt-1 truncate text-[11px] text-[var(--text-secondary)]">
                        目标：{item.targetProjectTitle}
                      </div>
                      <div className="mt-1 flex items-center justify-between text-[10px] text-[var(--text-muted)]">
                        <span>
                          {item.strategy === "native_resume_or_handoff"
                            ? "智能混合策略"
                            : "结构化交接"}
                        </span>
                        <span>{item.charCount} 字符</span>
                      </div>
                    </button>
                  ))}
                </div>
              </div>

              <div className="col-span-7 flex min-h-0 flex-col p-4">
                {planItems[editingIdx] && (
                  <>
                    <div className="mb-2 space-y-1 text-xs">
                      <div className="font-semibold text-[var(--text-primary)]">
                        交接上下文预览（可直接编辑裁剪）
                      </div>
                      <div className="text-[11px] text-[var(--text-muted)]">
                        {planItems[editingIdx].strategyReason}
                      </div>
                    </div>
                    <textarea
                      value={planItems[editingIdx].handoffMarkdown}
                      onChange={(e) => {
                        const val = e.target.value;
                        setPlanItems((prev) =>
                          prev
                            ? prev.map((it, i) =>
                                i === editingIdx
                                  ? {
                                      ...it,
                                      handoffMarkdown: val,
                                      charCount: val.length,
                                    }
                                  : it
                              )
                            : null
                        );
                      }}
                      className="min-h-0 flex-1 resize-none rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3 font-mono text-[11px] leading-relaxed text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                    />
                  </>
                )}
              </div>
            </div>

            <div className="flex items-center justify-between border-t border-[var(--border-hairline)] px-5 py-3">
              <span className="text-[11px] text-[var(--text-muted)]">
                全程走官方 <code className="font-mono">t3 project add</code> /{" "}
                <code className="font-mono">t3 thread start</code> 通道，零直写 SQLite 风险
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setPlanItems(null)}
                  disabled={busy}
                  className="rounded-lg border border-[var(--border-hairline)] px-3.5 py-1.5 text-xs text-[var(--text-secondary)]"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={handleExecuteMigration}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 py-1.5 text-xs font-semibold text-white hover:brightness-110 disabled:opacity-50"
                >
                  <Play className="h-3.5 w-3.5 fill-current" />
                  {busy ? "正在批量迁移..." : `确认批量迁移 (${planItems.length})`}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <BatchReportModal
        report={pendingReport?.report ?? null}
        title={pendingReport?.title ?? ""}
        executing={busy}
        onConfirmExecute={pendingReport?.confirmFn}
        onClose={() => setPendingReport(null)}
      />
    </div>
  );
}
