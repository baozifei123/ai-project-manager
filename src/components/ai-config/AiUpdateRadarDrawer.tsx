import {
  AlertTriangle,
  ArrowUpCircle,
  CheckCircle2,
  Cloud,
  Copy,
  ExternalLink,
  GitBranch,
  Loader2,
  Package,
  Plug,
  RefreshCw,
  Sparkles,
  Wrench,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api, copyTextToClipboard } from "../../api";
import type {
  AiUpdateRadarReport,
  McpUpdateItem,
  PluginUpdateItem,
  SkillRepoUpdateItem,
} from "../../types";

type RadarTab = "plugins" | "mcps" | "skills";

interface Props {
  initialReport: AiUpdateRadarReport | null;
  onReportChange: (report: AiUpdateRadarReport) => void;
  onPluginsUpdated: () => void;
  onToast: (msg: string, tone?: "success" | "error" | "info") => void;
  onClose: () => void;
}

function formatRelativeTime(iso?: string | null): string {
  if (!iso) return "未知";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso.slice(0, 10);
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const days = Math.floor(diffSec / 86400);
  if (days < 30) return `${days} 天前`;
  return iso.slice(0, 10);
}

function mcpSourceLabel(kind: McpUpdateItem["sourceKind"]): string {
  switch (kind) {
    case "npm":
      return "npm 全局包";
    case "pypi":
      return "Python venv · PyPI";
    case "git":
      return "本地 Git 仓库";
    case "github_release":
      return "GitHub Release";
    case "remote":
      return "远程 HTTP/SSE";
    case "dynamic":
      return "按需动态拉取";
    default:
      return "本地独立维护";
  }
}

export function AiUpdateRadarDrawer({
  initialReport,
  onReportChange,
  onPluginsUpdated,
  onToast,
  onClose,
}: Props) {
  const [report, setReport] = useState<AiUpdateRadarReport | null>(initialReport);
  const [tab, setTab] = useState<RadarTab>("plugins");
  const [onlyOutdated, setOnlyOutdated] = useState(false);
  const [checking, setChecking] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const runCheck = async (forceRefresh: boolean) => {
    setChecking(true);
    try {
      const next = await api.checkAiAssetUpdates(forceRefresh);
      setReport(next);
      onReportChange(next);
      if (next.totalOutdated > 0) {
        onToast(
          `检查完成：发现 ${next.totalOutdated} 项可更新（插件 ${next.pluginsOutdated} · MCP ${next.mcpsOutdated} · Skills 仓库 ${next.skillsOutdated}）`,
          "info"
        );
      } else {
        onToast("检查完成：可追踪的插件、本地 MCP 与上游 Skills 均为最新", "success");
      }
    } catch (e) {
      onToast(`检查更新失败：${String(e)}`, "error");
    } finally {
      setChecking(false);
    }
  };

  const handleUpdateAllMarketplaces = async () => {
    setBusyKey("mkt:all");
    try {
      const res = await api.updateClaudePluginMarketplace(null);
      onToast(res.message, res.ok ? "success" : "error");
      if (res.ok) {
        onPluginsUpdated();
        await runCheck(true);
      }
    } catch (e) {
      onToast(`刷新市场失败：${String(e)}`, "error");
    } finally {
      setBusyKey(null);
    }
  };

  const handleUpdatePlugin = async (plugin: PluginUpdateItem) => {
    setBusyKey(`plugin:${plugin.id}`);
    try {
      const res = await api.updateClaudePlugin(plugin.id);
      onToast(res.message, res.ok ? "success" : "error");
      if (res.ok) {
        onPluginsUpdated();
        await runCheck(true);
      }
    } catch (e) {
      onToast(`更新插件失败：${String(e)}`, "error");
    } finally {
      setBusyKey(null);
    }
  };

  const visiblePlugins = useMemo(() => {
    if (!report) return [];
    return onlyOutdated
      ? report.plugins.filter((p) => p.status === "outdated")
      : report.plugins;
  }, [report, onlyOutdated]);

  const visibleMcps = useMemo(() => {
    if (!report) return [];
    return onlyOutdated
      ? report.mcps.filter((m) => m.status === "outdated")
      : report.mcps;
  }, [report, onlyOutdated]);

  const visibleSkills = useMemo(() => {
    if (!report) return [];
    return onlyOutdated
      ? report.skills.filter((s) => s.status === "outdated")
      : report.skills;
  }, [report, onlyOutdated]);

  const outdatedMarketplaces = useMemo(
    () => (report ? report.marketplaces.filter((m) => m.status === "outdated").length : 0),
    [report]
  );

  return (
    <div
      data-testid="ai-update-radar-drawer"
      className="fixed inset-0 z-50 flex justify-end bg-black/45 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <div
        className="flex h-full w-full max-w-2xl flex-col border-l border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border-hairline)] px-5 py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <ArrowUpCircle className="h-4.5 w-4.5 text-amber-500" />
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                AI 资产更新雷达
              </h2>
              {report && (
                <span
                  className={`rounded-full px-2 py-0.5 font-mono text-[10.5px] font-medium ${
                    report.totalOutdated > 0
                      ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                      : "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                  }`}
                >
                  {report.totalOutdated > 0
                    ? `${report.totalOutdated} 项可更新`
                    : "全部最新"}
                </span>
              )}
            </div>
            <p className="mt-1 text-[11px] text-[var(--text-muted)]">
              按需精准检测 Claude 插件、本地固定版 MCP 与 CC-Switch GitHub 上游 Skills（结果缓存 24h，不拖慢启动）
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              data-testid="ai-update-radar-refresh"
              disabled={checking || busyKey !== null}
              onClick={() => void runCheck(true)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-700 disabled:opacity-50"
            >
              {checking ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              {checking ? "检查中..." : report ? "重新检查" : "立即检查"}
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭更新雷达"
              className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Empty / First-Run State */}
        {!report ? (
          <div className="flex flex-1 flex-col items-center justify-center px-8 text-center">
            <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-amber-500/12 text-amber-500">
              <ArrowUpCircle className="h-6 w-6" />
            </div>
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">
              尚未执行过更新检查
            </h3>
            <p className="mt-1.5 max-w-md text-xs leading-relaxed text-[var(--text-muted)]">
              点击下方按钮并发检测本机 Claude 插件市场、npm / PyPI / Git / Release 固定版 MCP，
              以及 CC-Switch 关联的 GitHub 上游 Skills 仓库。远程 HTTP MCP 与本地自研 Skills 会自动安静跳过。
            </p>
            <button
              type="button"
              disabled={checking}
              onClick={() => void runCheck(true)}
              className="mt-5 inline-flex items-center gap-2 rounded-xl bg-sky-600 px-4 py-2 text-xs font-medium text-white shadow-sm hover:bg-sky-700 disabled:opacity-50"
            >
              {checking ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              {checking ? "正在并发探测上游版本..." : "开始检查更新"}
            </button>
          </div>
        ) : (
          <>
            {/* Meta strip + Tabs + Filter */}
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--surface-base)] px-5 py-2.5">
              <div className="flex items-center gap-1 text-xs">
                {(
                  [
                    {
                      key: "plugins" as const,
                      label: "Claude 插件",
                      count: report.plugins.length,
                      outdated: report.pluginsOutdated,
                      icon: <Package className="h-3.5 w-3.5" />,
                    },
                    {
                      key: "mcps" as const,
                      label: "MCP 服务",
                      count: report.mcps.length,
                      outdated: report.mcpsOutdated,
                      icon: <Plug className="h-3.5 w-3.5" />,
                    },
                    {
                      key: "skills" as const,
                      label: "Skills 上游",
                      count: report.skills.length,
                      outdated: report.skillsOutdated,
                      icon: <Sparkles className="h-3.5 w-3.5" />,
                    },
                  ] as const
                ).map((t) => (
                  <button
                    key={t.key}
                    type="button"
                    data-testid={`radar-tab-${t.key}`}
                    onClick={() => setTab(t.key)}
                    className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 font-medium transition ${
                      tab === t.key
                        ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs ring-1 ring-[var(--border-hairline)]"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {t.icon}
                    <span>{t.label}</span>
                    {t.outdated > 0 ? (
                      <span className="rounded-full bg-amber-500/20 px-1.5 py-0.2 font-mono text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                        {t.outdated}
                      </span>
                    ) : (
                      <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                        {t.count}
                      </span>
                    )}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-3 text-[11px] text-[var(--text-muted)]">
                <label className="inline-flex cursor-pointer items-center gap-1.5 select-none">
                  <input
                    type="checkbox"
                    checked={onlyOutdated}
                    onChange={(e) => setOnlyOutdated(e.target.checked)}
                    className="h-3.5 w-3.5 rounded accent-amber-500"
                  />
                  <span>仅看可更新</span>
                </label>
                <span className="font-mono text-[10.5px]">
                  {formatRelativeTime(report.checkedAt)}
                  {report.fromCache ? "（缓存）" : `（${(report.durationMs / 1000).toFixed(1)}s）`}
                </span>
              </div>
            </div>

            {/* Warnings */}
            {report.warnings.length > 0 && (
              <div className="border-b border-amber-500/25 bg-amber-500/[0.06] px-5 py-2 text-[11px] text-amber-700 dark:text-amber-300">
                {report.warnings.map((w, i) => (
                  <div key={i} className="flex items-center gap-1.5">
                    <AlertTriangle className="h-3 w-3 shrink-0" />
                    <span>{w}</span>
                  </div>
                ))}
              </div>
            )}

            {/* Tab Content */}
            <div className="flex-1 space-y-3 overflow-y-auto px-5 py-4 text-xs">
              {tab === "plugins" && (
                <>
                  {/* Marketplace Strip */}
                  {report.marketplaces.length > 0 && (
                    <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3">
                      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                          <GitBranch className="h-3.5 w-3.5 text-sky-500" />
                          <span>插件市场源（{report.marketplaces.length}）</span>
                          {outdatedMarketplaces > 0 && (
                            <span className="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
                              {outdatedMarketplaces} 个有新提交
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          disabled={busyKey !== null || checking}
                          onClick={() => void handleUpdateAllMarketplaces()}
                          className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-sky-500/50 disabled:opacity-50"
                        >
                          {busyKey === "mkt:all" ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <RefreshCw className="h-3 w-3" />
                          )}
                          一键刷新全部市场
                        </button>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {report.marketplaces.map((m) => (
                          <span
                            key={m.name}
                            title={
                              m.detail ??
                              `${m.repo ?? m.name}: ${m.localSha ?? "-"} -> ${m.remoteSha ?? "-"}`
                            }
                            className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[10.5px] ${
                              m.status === "outdated"
                                ? "border-amber-500/35 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                                : m.status === "error"
                                ? "border-rose-500/35 bg-rose-500/10 text-rose-700 dark:text-rose-300"
                                : "border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-muted)]"
                            }`}
                          >
                            <span>{m.name}</span>
                            {m.localSha && m.remoteSha && m.status === "outdated" ? (
                              <span>
                                {m.localSha}→{m.remoteSha}
                              </span>
                            ) : m.status === "up_to_date" ? (
                              <CheckCircle2 className="h-2.5 w-2.5 text-emerald-500" />
                            ) : null}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Installed Plugins */}
                  {visiblePlugins.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-[var(--border-hairline)] py-10 text-center text-[var(--text-muted)]">
                      {onlyOutdated
                        ? "当前所有已装 Claude 插件均为最新版本"
                        : "未检测到已安装的 Claude 插件"}
                    </div>
                  ) : (
                    <div className="divide-y divide-[var(--border-hairline)] rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)]">
                      {visiblePlugins.map((p) => (
                        <div
                          key={p.id}
                          className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono font-medium text-[var(--text-primary)]">
                                {p.name}
                              </span>
                              {p.marketplace && (
                                <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                                  @{p.marketplace}
                                </span>
                              )}
                              {p.status === "outdated" ? (
                                <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                                  可更新
                                </span>
                              ) : p.status === "up_to_date" ? (
                                <span className="rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                                  最新
                                </span>
                              ) : (
                                <span className="rounded-full bg-zinc-500/12 px-2 py-0.5 text-[10px] text-[var(--text-muted)]">
                                  未知
                                </span>
                              )}
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[10.5px] text-[var(--text-muted)]">
                              {p.installedVersion && <span>v{p.installedVersion}</span>}
                              {p.installedSha && p.latestSha && p.status === "outdated" ? (
                                <span className="text-amber-700 dark:text-amber-300">
                                  {p.installedSha} → {p.latestSha}
                                </span>
                              ) : p.installedSha ? (
                                <span>commit {p.installedSha}</span>
                              ) : null}
                              {p.lastUpdated && (
                                <span>上次更新 {formatRelativeTime(p.lastUpdated)}</span>
                              )}
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            {p.repoUrl && (
                              <button
                                type="button"
                                onClick={() =>
                                  api
                                    .openUrlInBrowser(p.repoUrl!)
                                    .catch((e) => onToast(String(e), "error"))
                                }
                                title="在浏览器打开上游仓库"
                                className="rounded-lg border border-[var(--border-hairline)] p-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                              >
                                <ExternalLink className="h-3.5 w-3.5" />
                              </button>
                            )}
                            {p.status === "outdated" && (
                              <button
                                type="button"
                                disabled={busyKey !== null || checking}
                                onClick={() => void handleUpdatePlugin(p)}
                                className="inline-flex items-center gap-1 rounded-lg bg-amber-500 px-2.5 py-1 text-[11px] font-medium text-slate-950 hover:bg-amber-400 disabled:opacity-50"
                              >
                                {busyKey === `plugin:${p.id}` ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : (
                                  <ArrowUpCircle className="h-3 w-3" />
                                )}
                                一键更新
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}

              {tab === "mcps" && (
                <>
                  {visibleMcps.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-[var(--border-hairline)] py-10 text-center text-[var(--text-muted)]">
                      {onlyOutdated
                        ? "当前所有可检测的本地固定版 MCP 均为最新版本"
                        : "未检测到全局 MCP 服务配置"}
                    </div>
                  ) : (
                    <div className="divide-y divide-[var(--border-hairline)] rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)]">
                      {visibleMcps.map((m) => (
                        <div
                          key={m.name}
                          className="flex flex-wrap items-start justify-between gap-2 px-3.5 py-2.5"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono font-medium text-[var(--text-primary)]">
                                {m.name}
                              </span>
                              <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                                {mcpSourceLabel(m.sourceKind)}
                              </span>
                              {m.engines.map((eng) => (
                                <span
                                  key={eng}
                                  className="rounded bg-sky-500/10 px-1.5 py-0.5 font-mono text-[9.5px] text-sky-700 dark:text-sky-300"
                                >
                                  {eng}
                                </span>
                              ))}
                              {m.status === "outdated" ? (
                                <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                                  有新版
                                </span>
                              ) : m.status === "up_to_date" ? (
                                <span className="rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                                  最新
                                </span>
                              ) : m.status === "remote_managed" ? (
                                <span className="inline-flex items-center gap-0.5 rounded-full bg-sky-500/10 px-2 py-0.5 text-[10px] text-sky-700 dark:text-sky-300">
                                  <Cloud className="h-2.5 w-2.5" />
                                  远程托管
                                </span>
                              ) : m.status === "dynamic" ? (
                                <span className="rounded-full bg-violet-500/10 px-2 py-0.5 text-[10px] text-violet-700 dark:text-violet-300">
                                  按需拉取
                                </span>
                              ) : m.status === "error" ? (
                                <span className="rounded-full bg-rose-500/12 px-2 py-0.5 text-[10px] text-rose-700 dark:text-rose-300">
                                  查询失败
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-0.5 rounded-full bg-zinc-500/12 px-2 py-0.5 text-[10px] text-[var(--text-muted)]">
                                  <Wrench className="h-2.5 w-2.5" />
                                  手工维护
                                </span>
                              )}
                            </div>

                            <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-[10.5px] text-[var(--text-muted)]">
                              {m.packageName && <span>{m.packageName}</span>}
                              {m.currentVersion && m.latestVersion && m.status === "outdated" ? (
                                <span className="font-semibold text-amber-700 dark:text-amber-300">
                                  {m.currentVersion} → {m.latestVersion}
                                </span>
                              ) : m.currentVersion ? (
                                <span>当前 {m.currentVersion}</span>
                              ) : null}
                              {m.detail && <span className="font-sans">{m.detail}</span>}
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            {m.upgradeCommand && (
                              <button
                                type="button"
                                onClick={() =>
                                  copyTextToClipboard(m.upgradeCommand!)
                                    .then(() =>
                                      onToast(`已复制升级命令：${m.upgradeCommand}`, "success")
                                    )
                                    .catch((e) => onToast(String(e), "error"))
                                }
                                title={`复制升级命令：${m.upgradeCommand}`}
                                className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium ${
                                  m.status === "outdated"
                                    ? "bg-amber-500/15 text-amber-700 hover:bg-amber-500/25 dark:text-amber-300"
                                    : "border border-[var(--border-hairline)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                                }`}
                              >
                                <Copy className="h-3 w-3" />
                                复制升级命令
                              </button>
                            )}
                            {m.releaseUrl && m.sourceKind !== "remote" && (
                              <button
                                type="button"
                                onClick={() =>
                                  api
                                    .openUrlInBrowser(m.releaseUrl!)
                                    .catch((e) => onToast(String(e), "error"))
                                }
                                title="查看上游 Release / 页面"
                                className="rounded-lg border border-[var(--border-hairline)] p-1.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                              >
                                <ExternalLink className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}

              {tab === "skills" && (
                <>
                  <div className="rounded-xl border border-sky-500/25 bg-sky-500/[0.04] px-3.5 py-2.5 text-[11px] text-[var(--text-muted)]">
                    仅只读监测 CC-Switch 记录有上游 GitHub 仓库的 Skills（按仓库聚合，不直接修改{" "}
                    <code className="font-mono">~/.cc-switch/skills</code> 目录，避免与 CC-Switch
                    数据库冲突）。已自动跳过{" "}
                    <span className="font-mono font-medium text-[var(--text-primary)]">
                      {report.localOnlySkillsCount}
                    </span>{" "}
                    个本地/自研 Skills。
                  </div>

                  {visibleSkills.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-[var(--border-hairline)] py-10 text-center text-[var(--text-muted)]">
                      {onlyOutdated
                        ? "当前所有 CC-Switch 上游 GitHub Skill 仓库均为最新"
                        : "未在 ~/.cc-switch/cc-switch.db 中发现带上游仓库的 Skills"}
                    </div>
                  ) : (
                    <div className="divide-y divide-[var(--border-hairline)] rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)]">
                      {visibleSkills.map((s: SkillRepoUpdateItem) => (
                        <div
                          key={`${s.repo}:${s.branch ?? ""}`}
                          className="flex flex-wrap items-start justify-between gap-2 px-3.5 py-2.5"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-mono font-medium text-[var(--text-primary)]">
                                {s.repo}
                              </span>
                              {s.branch && (
                                <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                                  {s.branch}
                                </span>
                              )}
                              {s.status === "outdated" ? (
                                <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                                  上游有新提交
                                </span>
                              ) : s.status === "up_to_date" ? (
                                <span className="rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                                  已同步最新
                                </span>
                              ) : (
                                <span className="rounded-full bg-zinc-500/12 px-2 py-0.5 text-[10px] text-[var(--text-muted)]">
                                  {s.status === "error" ? "查询失败" : "待确认"}
                                </span>
                              )}
                            </div>

                            <div className="mt-1 flex flex-wrap gap-1">
                              {s.skillNames.map((sk) => (
                                <span
                                  key={sk}
                                  className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-primary)]"
                                >
                                  {sk}
                                </span>
                              ))}
                            </div>

                            <div className="mt-1.5 flex flex-wrap items-center gap-2 font-mono text-[10.5px] text-[var(--text-muted)]">
                              {s.localSyncedAt && (
                                <span>本地同步 {formatRelativeTime(s.localSyncedAt)}</span>
                              )}
                              {s.latestCommitAt && (
                                <span
                                  className={
                                    s.status === "outdated"
                                      ? "text-amber-700 dark:text-amber-300"
                                      : ""
                                  }
                                >
                                  上游提交 {formatRelativeTime(s.latestCommitAt)}
                                  {s.latestCommitSha ? ` (${s.latestCommitSha})` : ""}
                                </span>
                              )}
                            </div>
                            {s.latestCommitMessage && (
                              <p className="mt-1 truncate text-[11px] text-[var(--text-muted)]">
                                {s.latestCommitMessage}
                              </p>
                            )}
                          </div>

                          <button
                            type="button"
                            onClick={() =>
                              api
                                .openUrlInBrowser(s.commitsUrl)
                                .catch((e) => onToast(String(e), "error"))
                            }
                            className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-sky-500/50"
                          >
                            <ExternalLink className="h-3 w-3" />
                            查看变更
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
