import {
  ArrowUpCircle,
  Database,
  FolderOpen,
  Monitor,
  Moon,
  Pin,
  RefreshCw,
  Sparkles,
  Sun,
  Terminal,
} from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../api";
import {
  ENGINE_DOT_CLASS,
  getEnabledEngines,
  resolvePrimaryWorkbench,
} from "../lib/aiEngine";
import { clearAllPageCaches, invalidateT3OverviewCache } from "../lib/pageCache";
import { hasSessionSyncChanges, undoSessionLinkageSync } from "../lib/sessionLinkage";
import { playSubtleChime } from "../lib/subtleAudio";
import type {
  AgyCliStatus,
  AiEngine,
  AppSettings,
  AutostartStatus,
  CodexCliStatus,
  IgnoredDirectory,
  OrcaCleanupPreview,
  OrcaCleanupRules,
  OrcaCliStatus,
  OrcaInstalledAgent,
  OrcaRateLimitsSnapshot,
  ScanRoot,
  SpotlightShortcutStatus,
  T3CliStatus,
  TelemetryStatus,
  TokenCacheStats,
} from "../types";
import { ClaudeTrustCard } from "./ClaudeTrustCard";
import type { ConfirmState } from "./ConfirmModal";
import { DataBackupTab } from "./settings/DataBackupTab";
import { WorkspaceSettingsTab } from "./settings/WorkspaceSettingsTab";

export type SettingsTabId = "engines" | "workspace" | "desktop" | "data";

export function SettingsPage({
  settings,
  onSettingsSaved,
  onRescanRequired,
  onConfirm,
  onOpenUpdateRadar,
  updateRadarOutdatedCount = 0,
  onToast,
}: {
  settings: AppSettings;
  onSettingsSaved: (next: AppSettings) => void;
  onRescanRequired: () => void;
  onConfirm: (cfg: ConfirmState) => void;
  onOpenUpdateRadar?: () => void;
  updateRadarOutdatedCount?: number;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void }
  ) => void;
}) {
  const [roots, setRoots] = useState<ScanRoot[]>([]);
  const [ignored, setIgnored] = useState<IgnoredDirectory[]>([]);
  const [agyCli, setAgyCli] = useState<AgyCliStatus | null>(null);
  const [t3Cli, setT3Cli] = useState<T3CliStatus | null>(null);
  const [codexCli, setCodexCli] = useState<CodexCliStatus | null>(null);
  const [orcaCli, setOrcaCli] = useState<OrcaCliStatus | null>(null);
  const [orcaAgents, setOrcaAgents] = useState<OrcaInstalledAgent[]>([]);
  const [orcaCleanupRules, setOrcaCleanupRules] = useState<OrcaCleanupRules | null>(null);
  const [orcaCleanupPreview, setOrcaCleanupPreview] = useState<OrcaCleanupPreview | null>(null);
  const [orcaCleanupBusy, setOrcaCleanupBusy] = useState(false);
  const [orcaRateLimits, setOrcaRateLimits] = useState<OrcaRateLimitsSnapshot | null>(null);
  const [autostart, setAutostart] = useState<AutostartStatus | null>(null);
  const [spotlightStatus, setSpotlightStatus] =
    useState<SpotlightShortcutStatus | null>(null);
  const [cacheStats, setCacheStats] = useState<TokenCacheStats | null>(null);
  const [telemetryStatus, setTelemetryStatus] = useState<TelemetryStatus | null>(null);
  const [clearingCache, setClearingCache] = useState(false);
  const [rebuildingTelemetry, setRebuildingTelemetry] = useState(false);
  const [syncingLinkage, setSyncingLinkage] = useState(false);
  const [draft, setDraft] = useState<AppSettings>(settings);
  const [settingsTab, setSettingsTab] = useState<SettingsTabId>(() => {
    try {
      const v = window.localStorage.getItem("ai-pm-settings-tab-v1");
      if (
        v === "engines" ||
        v === "workspace" ||
        v === "desktop" ||
        v === "data"
      ) {
        return v;
      }
    } catch {}
    return "engines";
  });

  useEffect(() => {
    try {
      window.localStorage.setItem("ai-pm-settings-tab-v1", settingsTab);
    } catch {}
  }, [settingsTab]);

  useEffect(() => {
    let active = true;
    api
      .getSpotlightShortcutStatus()
      .then((st) => {
        if (active) setSpotlightStatus(st);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [draft.spotlightShortcutEnabled, draft.spotlightShortcut]);

  const enabledEngines = getEnabledEngines(draft);
  const claudeEnabled = enabledEngines.includes("claude");
  const agyEnabled = enabledEngines.includes("agy");
  const t3Enabled = enabledEngines.includes("t3");
  const codexEnabled = enabledEngines.includes("codex");
  const orcaEnabled = enabledEngines.includes("orca");

  const handleToggleEnabledEngine = (engine: AiEngine) => {
    const current = getEnabledEngines(draft);
    const exists = current.includes(engine);
    if (exists && current.length <= 1) {
      onToast("至少保留一个已启用的 AI 引擎", "info");
      return;
    }
    const nextEnabled: AiEngine[] = exists
      ? current.filter((e) => e !== engine)
      : [...current, engine];
    const nextDefault: AiEngine = nextEnabled.includes(
      draft.defaultAiEngine ?? "claude"
    )
      ? draft.defaultAiEngine ?? "claude"
      : nextEnabled[0];
    const next: AppSettings = {
      ...draft,
      enabledAiEngines: nextEnabled,
      defaultAiEngine: nextDefault,
    };
    setDraft(next);
    handleSaveSettings(next);
  };

  const loadMeta = async () => {
    try {
      const [
        r,
        ig,
        tokStats,
        teleSt,
        autostartSt,
        agySt,
        t3St,
        codexSt,
        orcaSt,
        orcaAgList,
        orcaCleanRules,
        orcaQuotas,
      ] = await Promise.all([
          api.listScanRoots(),
          api.listIgnoredDirectories(),
          api.getTokenCacheStats().catch(() => null),
          api.getTelemetryStatus().catch(() => null),
          api.getAutostartStatus().catch(() => null),
          api.getAgyCliStatus().catch(() => null),
          api.getT3CliStatus().catch(() => null),
          api.getCodexCliStatus().catch(() => null),
          api.getOrcaStatus().catch(() => null),
          api.listOrcaInstalledAgents().catch(() => []),
          api.getOrcaCleanupRules().catch(() => null),
          api.getOrcaRateLimits(false).catch(() => null),
        ]);
      setRoots(r);
      setIgnored(ig);
      setAutostart(autostartSt);
      setCacheStats(tokStats);
      setTelemetryStatus(teleSt);
      setAgyCli(agySt);
      setT3Cli(t3St);
      setCodexCli(codexSt);
      setOrcaCli(orcaSt);
      setOrcaAgents(orcaAgList);
      setOrcaCleanupRules(orcaCleanRules);
      setOrcaRateLimits(orcaQuotas);
    } catch (err) {
      onToast(`加载配置失败: ${String(err)}`, "error");
    }
  };

  useEffect(() => {
    loadMeta();
  }, []);

  useEffect(() => {
    setDraft(settings);
  }, [settings]);

  const handleAddRoot = async () => {
    const picked = await api.pickDirectory("选择要自动扫描的根目录");
    if (!picked) return;
    try {
      await api.addScanRoot(picked);
      await loadMeta();
      onRescanRequired();
      onToast(`已添加扫描根目录：${picked}`, "success");
    } catch (err) {
      onToast(`添加失败: ${String(err)}`, "error");
    }
  };

  const handleSaveSettings = async (next: AppSettings) => {
    try {
      const saved = await api.saveSettings(next);
      onSettingsSaved(saved);
      api
        .getAutostartStatus()
        .then(setAutostart)
        .catch(() => {});
      onToast("设置已保存", "success");
    } catch (err) {
      onToast(`保存设置失败: ${String(err)}`, "error");
    }
  };

  const commitIfChanged = (field: keyof AppSettings, next: AppSettings = draft) => {
    if ((next[field] ?? "") !== (settings[field] ?? "")) {
      void handleSaveSettings(next);
    }
  };

  const handleRepairAutostart = async () => {
    try {
      const st = await api.repairAutostart(draft.silentLaunchAtLogin ?? true);
      setAutostart(st);
      onToast("自启任务已重建（电池供电可用 · 无执行时限）", "success");
    } catch (err) {
      onToast(`修复自启失败: ${String(err)}`, "error");
    }
  };

  const handleExportBackup = async () => {
    const target = await api.pickSaveBackupFile();
    if (!target) return;
    try {
      await api.exportBackupToFile(target);
      onToast(`备份已导出到 ${target}`, "success");
    } catch (err) {
      onToast(`导出失败: ${String(err)}`, "error");
    }
  };

  const refreshRestoredData = async () => {
    clearAllPageCaches();
    const freshSettings = await api.getSettings();
    onSettingsSaved(freshSettings);
    await loadMeta();
    onRescanRequired();
  };

  const handleImportBackup = async () => {
    const file = await api.pickOpenBackupFile();
    if (!file) return;
    onConfirm({
      title: "导入 JSON 备份",
      description: `将使用以下备份文件覆盖当前管理器中的所有项目记录、进度日志、待改项与设置：\n${file}\n\n（不会影响磁盘上的任何代码仓库）`,
      confirmLabel: "确认覆盖导入",
      danger: true,
      onConfirm: async () => {
        try {
          await api.importBackupFromFile(file);
          await refreshRestoredData();
          onToast("备份导入成功，已刷新项目列表与复盘缓存", "success");
        } catch (err) {
          onToast(`导入失败: ${String(err)}`, "error");
        }
      },
    });
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="shrink-0 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-[var(--space-page-x)] py-[var(--space-header-py)]">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex items-baseline gap-2.5">
            <h1 className="text-[16px] leading-[22px] font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
              设置
            </h1>
            <p className="hidden text-[11px] text-[var(--text-muted)] md:inline">
              按场景分组管理活跃 AI 引擎、扫描规范、桌面体验与本地数据
            </p>
          </div>

          <div
            data-testid="settings-group-tabs"
            className="inline-flex flex-wrap items-center gap-0.5 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs"
          >
            {(
              [
                ["engines", "AI 引擎", Sparkles],
                ["workspace", "项目与扫描", FolderOpen],
                ["desktop", "外观与桌面", Monitor],
                ["data", "数据与维护", Database],
              ] as const
            ).map(([id, label, Icon]) => {
              const active = settingsTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  data-testid={`settings-tab-${id}`}
                  onClick={() => setSettingsTab(id)}
                  className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 font-medium transition ${
                    active
                      ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs ring-1 ring-[var(--border-hairline)]"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Icon
                    className={`h-3.5 w-3.5 ${
                      active ? "text-[var(--accent)]" : "opacity-75"
                    }`}
                  />
                  {label}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <div className="flex-1 space-y-5 overflow-y-auto px-[var(--space-page-x)] py-[var(--space-page-y)]">
        {/* TAB 1: AI Engines & MCP */}
        {settingsTab === "engines" && (
        <section
          data-testid="settings-ai-engine-section"
          className="pm-card max-w-3xl space-y-4 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                <Sparkles className="h-4 w-4 text-[var(--accent)]" />
                活跃 AI 引擎与默认偏好
              </h2>
              <p className="mt-0.5 text-xs text-[var(--text-muted)]">
                勾选你当前真正在用的引擎，未勾选的引擎及其专属菜单、会话页与配额卡将在全站自动隐身。
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {onOpenUpdateRadar && (
                <button
                  type="button"
                  data-testid="settings-open-update-radar"
                  onClick={onOpenUpdateRadar}
                  className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                >
                  <ArrowUpCircle className="h-3.5 w-3.5 text-[var(--accent)]" />
                  <span>AI 资产更新雷达</span>
                  {updateRadarOutdatedCount > 0 && (
                    <span className="rounded-full bg-amber-500 px-1.5 py-0.5 font-mono text-[10px] leading-none font-semibold text-slate-950">
                      {updateRadarOutdatedCount}
                    </span>
                  )}
                </button>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-5">
            {(
              [
                {
                  id: "claude" as AiEngine,
                  title: "Claude Code",
                  desc: "终端 claude 启动、续聊与后台 Agent View",
                  cliPill: null,
                },
                {
                  id: "agy" as AiEngine,
                  title: "Antigravity (agy)",
                  desc: "终端 agy 启动、无头派发与 .agents/ 配置",
                  cliPill: agyCli
                    ? {
                        ok: agyCli.available,
                        text: agyCli.available
                          ? `agy v${agyCli.version ?? "已安装"}`
                          : "未检测到 agy",
                        title: agyCli.binaryPath ?? "未检测到 agy.exe",
                      }
                    : null,
                },
                {
                  id: "t3" as AiEngine,
                  title: "T3 Code",
                  desc: "一键 t3 app 聚焦桌面端 & t3 thread start 派发线程",
                  cliPill: t3Cli
                    ? {
                        ok: t3Cli.available,
                        text: t3Cli.available
                          ? `T3 ${t3Cli.version ?? "CLI 已就绪"}`
                          : "未检测到 T3 CLI",
                        title: t3Cli.binaryPath ?? "未检测到 t3.cmd",
                      }
                    : null,
                },
                {
                  id: "codex" as AiEngine,
                  title: "Codex CLI",
                  desc: "终端 codex / resume 续聊、无损 config.toml 与会话沉淀",
                  cliPill: codexCli
                    ? {
                        ok: codexCli.available,
                        text: codexCli.available
                          ? codexCli.version || "codex 已安装"
                          : "未检测到 Codex",
                        title: codexCli.binaryPath ?? "未检测到 codex CLI",
                      }
                    : null,
                },
                {
                  id: "orca" as AiEngine,
                  title: "Orca",
                  desc: "官方 orca --json 协议接入多 Agent 会话、原地追问与 ULTE 缓存",
                  cliPill: orcaCli
                    ? {
                        ok: orcaCli.available,
                        text: orcaCli.online
                          ? "Orca 在线"
                          : orcaCli.available
                          ? "Orca CLI 已装（离线）"
                          : "未检测到 Orca",
                        title: orcaCli.resolvedPath ?? orcaCli.error ?? "未检测到 orca.exe",
                      }
                    : null,
                },
              ] as const
            ).map((opt) => {
              const enabled = enabledEngines.includes(opt.id);
              const active = enabled && (draft.defaultAiEngine ?? "claude") === opt.id;
              return (
                <div
                  key={opt.id}
                  data-testid={`settings-default-engine-${opt.id}`}
                  className={`flex flex-col justify-between rounded-xl border p-3.5 text-left transition ${
                    !enabled
                      ? "border-[var(--border-hairline)] bg-[var(--surface-base)]/40 opacity-60"
                      : active
                      ? "border-[var(--accent)] bg-[var(--accent-soft)] ring-1 ring-[var(--accent-border)]"
                      : "border-[var(--border-hairline)] bg-[var(--surface-base)] hover:border-[var(--accent-border)]"
                  }`}
                >
                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                        <input
                          type="checkbox"
                          data-testid={`settings-enable-engine-${opt.id}`}
                          checked={enabled}
                          onChange={() => handleToggleEnabledEngine(opt.id)}
                          className="h-3.5 w-3.5 rounded accent-[var(--accent)]"
                        />
                        <span>{opt.title}</span>
                      </label>
                      {enabled && (
                        <button
                          type="button"
                          onClick={() => {
                            const next: AppSettings = {
                              ...draft,
                              defaultAiEngine: opt.id,
                            };
                            setDraft(next);
                            handleSaveSettings(next);
                          }}
                          className={`rounded-full px-2 py-0.5 text-[10px] font-medium transition ${
                            active
                              ? "pm-btn-primary"
                              : "bg-[var(--surface-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          {active ? "当前默认" : "设为默认"}
                        </button>
                      )}
                    </div>
                    <p className="mt-1.5 text-[11px] text-[var(--text-muted)]">
                      {opt.desc}
                    </p>
                  </div>
                  {opt.cliPill && (
                    <div className="mt-2.5 flex items-center">
                      <span
                        title={opt.cliPill.title}
                        className={`inline-flex max-w-full items-center gap-1 truncate rounded-full px-2 py-0.5 font-mono text-[10px] font-medium ${
                          opt.cliPill.ok
                            ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                            : "bg-[var(--surface-subtle)] text-[var(--text-muted)]"
                        }`}
                      >
                        <span
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                            opt.cliPill.ok ? "bg-emerald-500" : "bg-zinc-400"
                          }`}
                        />
                        <span className="truncate">{opt.cliPill.text}</span>
                      </span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {(agyEnabled || t3Enabled || codexEnabled || orcaEnabled) && (
          <div className="grid grid-cols-1 gap-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3.5 text-xs sm:grid-cols-2">
            {agyEnabled && (
            <>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                Antigravity 默认执行模式 (--mode)
              </label>
              <select
                value={draft.agyDefaultMode ?? ""}
                onChange={(e) => {
                  const next: AppSettings = {
                    ...draft,
                    agyDefaultMode: e.target.value as AppSettings["agyDefaultMode"],
                  };
                  setDraft(next);
                  handleSaveSettings(next);
                }}
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
              >
                <option value="">跟随 agy 默认设置</option>
                <option value="auto">auto（自动执行）</option>
                <option value="accept-edits">accept-edits（自动接受编辑）</option>
                <option value="plan">plan（先规划）</option>
              </select>
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                Antigravity 推理力度 (--effort)
              </label>
              <select
                value={draft.agyDefaultEffort ?? ""}
                onChange={(e) => {
                  const next: AppSettings = {
                    ...draft,
                    agyDefaultEffort: e.target.value as AppSettings["agyDefaultEffort"],
                  };
                  setDraft(next);
                  handleSaveSettings(next);
                }}
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
              >
                <option value="">跟随 agy 默认</option>
                <option value="low">low</option>
                <option value="medium">medium</option>
                <option value="high">high</option>
                <option value="xhigh">xhigh</option>
                <option value="max">max</option>
              </select>
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                Antigravity 后台无头派发权限策略 (agy -p)
              </label>
              <select
                value={draft.agyBgPermissionMode ?? "auto"}
                onChange={(e) => {
                  const next: AppSettings = {
                    ...draft,
                    agyBgPermissionMode: e.target
                      .value as AppSettings["agyBgPermissionMode"],
                  };
                  setDraft(next);
                  handleSaveSettings(next);
                }}
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
              >
                <option value="auto">--mode auto（推荐，免阻塞）</option>
                <option value="skip-permissions">
                  --dangerously-skip-permissions（全自动免审批）
                </option>
                <option value="default">不附加权限参数</option>
              </select>
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                Antigravity 默认模型 (--model，留空跟随 agy)
              </label>
              <input
                type="text"
                value={draft.agyDefaultModel ?? ""}
                onChange={(e) =>
                  setDraft({ ...draft, agyDefaultModel: e.target.value })
                }
                onBlur={() => commitIfChanged("agyDefaultModel")}
                onKeyDown={(e) => {
                  if (e.key === "Enter") (e.currentTarget as HTMLInputElement).blur();
                }}
                placeholder="留空即跟随 agy 默认模型（失焦自动保存）"
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
              />
            </div>
            </>
            )}
            {t3Enabled && (
            <>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                T3 Code 派发默认 Provider（留空跟随 T3 默认）
              </label>
              <input
                type="text"
                value={draft.t3DefaultProvider ?? ""}
                onChange={(e) =>
                  setDraft({ ...draft, t3DefaultProvider: e.target.value })
                }
                onBlur={() => commitIfChanged("t3DefaultProvider")}
                onKeyDown={(e) => {
                  if (e.key === "Enter") (e.currentTarget as HTMLInputElement).blur();
                }}
                placeholder="如 antigravity / claudeAgent / codex"
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
              />
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                T3 Code 派发默认模型 (--model，留空跟随 T3 默认)
              </label>
              <input
                type="text"
                value={draft.t3DefaultModel ?? ""}
                onChange={(e) =>
                  setDraft({ ...draft, t3DefaultModel: e.target.value })
                }
                onBlur={() => commitIfChanged("t3DefaultModel")}
                onKeyDown={(e) => {
                  if (e.key === "Enter") (e.currentTarget as HTMLInputElement).blur();
                }}
                placeholder="留空即继承 T3 项目或全局默认模型"
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
              />
            </div>

            <div className="sm:col-span-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]/70 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-[11px] font-semibold text-[var(--text-primary)]">
                    T3 会话上下文水位预警与防膨胀提醒
                  </p>
                  <p className="mt-0.5 text-[10px] text-[var(--text-muted)]">
                    零 Token 直读 T3 实时上下文大小，超红线单次桌面提醒，闲置超期归为僵尸膨胀。
                  </p>
                </div>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                  <input
                    type="checkbox"
                    checked={draft.t3ContextNotifyEnabled ?? true}
                    onChange={(e) => {
                      const next: AppSettings = {
                        ...draft,
                        t3ContextNotifyEnabled: e.target.checked,
                      };
                      setDraft(next);
                      handleSaveSettings(next);
                    }}
                    className="rounded"
                  />
                  跨红线弹桌面提醒
                </label>
              </div>

              <details className="mt-2 border-t border-[var(--border-hairline)]/60 pt-2">
                <summary className="cursor-pointer text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]">
                  高级水位阈值（默认 {Math.round((draft.t3ContextWarnTokens ?? 150000) / 1000)}K/
                  {Math.round((draft.t3ContextCriticalTokens ?? 250000) / 1000)}K · Codex{" "}
                  {Math.round((draft.t3CodexContextWarnTokens ?? 120000) / 1000)}K/
                  {Math.round((draft.t3CodexContextCriticalTokens ?? 180000) / 1000)}K · 僵尸{" "}
                  {draft.t3ContextZombieIdleDays ?? 3} 天）
                </summary>
                <div className="mt-2.5 grid grid-cols-2 gap-2 sm:grid-cols-5">
                  <div>
                    <label className="mb-1 block text-[10px] text-[var(--text-muted)]">
                      AGY/Claude 橙线 (K)
                    </label>
                    <input
                      type="number"
                      min={30}
                      max={990}
                      step={10}
                      value={Math.round((draft.t3ContextWarnTokens ?? 150000) / 1000)}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          t3ContextWarnTokens: Math.max(30, Number(e.target.value) || 150) * 1000,
                        })
                      }
                      onBlur={() => commitIfChanged("t3ContextWarnTokens")}
                      className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 font-mono text-xs text-[var(--text-primary)]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[10px] text-[var(--text-muted)]">
                      AGY/Claude 红线 (K)
                    </label>
                    <input
                      type="number"
                      min={50}
                      max={1000}
                      step={10}
                      value={Math.round((draft.t3ContextCriticalTokens ?? 250000) / 1000)}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          t3ContextCriticalTokens:
                            Math.max(50, Number(e.target.value) || 250) * 1000,
                        })
                      }
                      onBlur={() => commitIfChanged("t3ContextCriticalTokens")}
                      className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 font-mono text-xs text-[var(--text-primary)]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[10px] text-[var(--text-muted)]">
                      Codex 橙线 (K)
                    </label>
                    <input
                      type="number"
                      min={30}
                      max={490}
                      step={10}
                      value={Math.round((draft.t3CodexContextWarnTokens ?? 120000) / 1000)}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          t3CodexContextWarnTokens:
                            Math.max(30, Number(e.target.value) || 120) * 1000,
                        })
                      }
                      onBlur={() => commitIfChanged("t3CodexContextWarnTokens")}
                      className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 font-mono text-xs text-[var(--text-primary)]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[10px] text-[var(--text-muted)]">
                      Codex 红线 (K)
                    </label>
                    <input
                      type="number"
                      min={50}
                      max={500}
                      step={10}
                      value={Math.round((draft.t3CodexContextCriticalTokens ?? 180000) / 1000)}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          t3CodexContextCriticalTokens:
                            Math.max(50, Number(e.target.value) || 180) * 1000,
                        })
                      }
                      onBlur={() => commitIfChanged("t3CodexContextCriticalTokens")}
                      className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 font-mono text-xs text-[var(--text-primary)]"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[10px] text-[var(--text-muted)]">
                      僵尸分界 (天)
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={60}
                      value={draft.t3ContextZombieIdleDays ?? 3}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          t3ContextZombieIdleDays: Math.max(1, Number(e.target.value) || 3),
                        })
                      }
                      onBlur={() => commitIfChanged("t3ContextZombieIdleDays")}
                      className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 font-mono text-xs text-[var(--text-primary)]"
                    />
                  </div>
                </div>
              </details>
            </div>
            </>
            )}

            {codexEnabled && (
            <>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                Codex 启动默认沙箱 (-s，留空跟随 config.toml)
              </label>
              <select
                value={draft.codexDefaultSandbox ?? ""}
                onChange={(e) => {
                  const next: AppSettings = {
                    ...draft,
                    codexDefaultSandbox: e.target
                      .value as AppSettings["codexDefaultSandbox"],
                  };
                  setDraft(next);
                  handleSaveSettings(next);
                }}
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
              >
                <option value="">跟随 ~/.codex/config.toml</option>
                <option value="read-only">read-only（只读）</option>
                <option value="workspace-write">workspace-write（工作区可写）</option>
                <option value="danger-full-access">danger-full-access（完全访问）</option>
              </select>
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                Codex 交互式审批策略 (-a，仅交互终端生效，留空跟随 config.toml)
              </label>
              <select
                value={draft.codexDefaultApproval ?? ""}
                onChange={(e) => {
                  const next: AppSettings = {
                    ...draft,
                    codexDefaultApproval: e.target
                      .value as AppSettings["codexDefaultApproval"],
                  };
                  setDraft(next);
                  handleSaveSettings(next);
                }}
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
              >
                <option value="">跟随 ~/.codex/config.toml</option>
                <option value="on-request">on-request（按需确认）</option>
                <option value="never">never（全自动免确认）</option>
              </select>
            </div>

            <div className="sm:col-span-2">
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                Codex 启动覆盖模型 (-m，留空跟随 ~/.codex/config.toml)
              </label>
              <input
                type="text"
                value={draft.codexDefaultModel ?? ""}
                onChange={(e) =>
                  setDraft({ ...draft, codexDefaultModel: e.target.value })
                }
                onBlur={() => commitIfChanged("codexDefaultModel")}
                onKeyDown={(e) => {
                  if (e.key === "Enter") (e.currentTarget as HTMLInputElement).blur();
                }}
                placeholder="留空即跟随 config.toml 默认模型，如 gpt-5.4"
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
              />
            </div>
            </>
            )}

            {orcaEnabled && (
            <>
            <div className="sm:col-span-2">
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                Orca CLI 可执行文件路径覆写（留空自动探测 ORCA_CLI_COMMAND / PATH / 默认安装路径）
              </label>
              <input
                type="text"
                value={draft.orcaCliPath ?? ""}
                onChange={(e) =>
                  setDraft({ ...draft, orcaCliPath: e.target.value })
                }
                onBlur={() => commitIfChanged("orcaCliPath")}
                onKeyDown={(e) => {
                  if (e.key === "Enter") (e.currentTarget as HTMLInputElement).blur();
                }}
                placeholder={orcaCli?.resolvedPath || "留空即自动探测 orca.exe"}
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
              />
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                Orca 启动默认 Agent (--agent，留空跟随 Orca 默认)
              </label>
              <select
                value={draft.orcaDefaultAgent ?? ""}
                onChange={(e) => {
                  const next: AppSettings = {
                    ...draft,
                    orcaDefaultAgent: e.target.value,
                  };
                  setDraft(next);
                  handleSaveSettings(next);
                }}
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
              >
                <option value="">跟随 Orca 默认设置</option>
                {orcaAgents.map((ag) => (
                  <option key={ag.id} value={ag.id}>
                    {ag.name} ({ag.id}){ag.isDefault ? " · 默认" : ""}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                Orca 启动默认界面 (--surface，留空跟随 Orca 偏好)
              </label>
              <select
                value={draft.orcaDefaultSurface ?? ""}
                onChange={(e) => {
                  const next: AppSettings = {
                    ...draft,
                    orcaDefaultSurface: e.target
                      .value as AppSettings["orcaDefaultSurface"],
                  };
                  setDraft(next);
                  handleSaveSettings(next);
                }}
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs text-[var(--text-primary)]"
              >
                <option value="">跟随 Orca 默认偏好</option>
                <option value="chat">chat（结构化对话）</option>
                <option value="terminal">terminal（终端模式）</option>
              </select>
            </div>

            <div className="sm:col-span-2 space-y-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3 py-2.5">
              {t3Enabled && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)]/60 pb-2">
                  <div>
                    <div className="text-[11px] font-medium text-[var(--text-primary)]">
                      主力工作台模式（无损随时换挡）
                    </div>
                    <div className="mt-0.5 text-[10px] text-[var(--text-muted)]">
                      仅切换默认发起、雷达聚焦与阶段联动对象。悬浮窗始终监控已启用且打开显示开关的引擎，两边历史全文检索与复盘始终保留。
                    </div>
                  </div>
                  <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
                    {(
                      [
                        { id: "orca", label: "Orca 主力", dot: ENGINE_DOT_CLASS.orca },
                        { id: "t3", label: "T3 主力", dot: ENGINE_DOT_CLASS.t3 },
                        { id: "dual", label: "双开并行", dot: "bg-emerald-500" },
                      ] as const
                    ).map((opt) => {
                      const active = resolvePrimaryWorkbench(draft) === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => {
                            const next: AppSettings = {
                              ...draft,
                              primaryWorkbench: opt.id,
                              t3ArchiveMode: opt.id === "orca",
                            };
                            setDraft(next);
                            handleSaveSettings(next);
                          }}
                          className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 font-medium transition ${
                            active
                              ? "bg-[var(--accent-soft)] text-[var(--accent)] shadow-2xs"
                              : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          <span className={`h-1.5 w-1.5 rounded-full ${opt.dot}`} />
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
              <label className="flex cursor-pointer items-center justify-between gap-3">
                <div>
                  <div className="text-[11px] font-medium text-[var(--text-primary)]">
                    项目阶段与 Orca 侧边栏显隐双向同步
                  </div>
                  <div className="mt-0.5 text-[10px] text-[var(--text-muted)]">
                    切回窗口、刷新或活跃时每 30 秒检查。首次只记录显隐，之后展开会恢复为 Active，隐藏会将可见 Active 转为 Standby。不会恢复或归档历史会话。
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={draft.orcaAutoSyncStage ?? true}
                  onChange={(e) => {
                    const next: AppSettings = {
                      ...draft,
                      orcaAutoSyncStage: e.target.checked,
                    };
                    setDraft(next);
                    handleSaveSettings(next);
                  }}
                  className="h-4 w-4 rounded accent-[var(--accent-solid)]"
                />
              </label>
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)]/60 pt-2">
                <div className="text-[11px] text-[var(--text-secondary)]">
                  开启联动时先拉取显隐变化。仅登记可见的 Active，其他阶段已登记的项目会隐藏。
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    disabled={!orcaCli?.online}
                    onClick={async () => {
                      try {
                        const rep = await api.syncProjectsToOrca({
                          stage: "active_and_standby",
                          syncVisibility: true,
                        });
                        onToast(rep.message, rep.ok ? "success" : "error");
                      } catch (e) {
                        onToast(`分层同步到 Orca 失败: ${String(e)}`, "error");
                      }
                    }}
                    className="inline-flex shrink-0 items-center gap-1 rounded-md border border-cyan-500/40 bg-cyan-500/10 px-2.5 py-1 text-[11px] font-medium text-cyan-700 transition hover:bg-cyan-500/20 disabled:opacity-45 dark:text-cyan-300"
                  >
                    分层同步并对齐隐藏
                  </button>
                  <button
                    type="button"
                    disabled={!orcaCli?.online}
                    onClick={async () => {
                      try {
                        const rep = await api.syncProjectsToOrca({
                          stage: "active",
                          syncVisibility: true,
                        });
                        onToast(rep.message, rep.ok ? "success" : "error");
                      } catch (e) {
                        onToast(`同步到 Orca 失败: ${String(e)}`, "error");
                      }
                    }}
                    className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] disabled:opacity-45"
                  >
                    仅同步 Active
                  </button>
                </div>
              </div>

              {/* Phase 2 P0: Orca native workspace cleanup thin controls */}
              <div className="space-y-1.5 border-t border-[var(--border-hairline)]/60 pt-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-[11px] font-medium text-[var(--text-primary)]">
                      Orca 原生 Worktree 安全清理（薄封装官方规则）
                    </div>
                    <div className="text-[10px] text-[var(--text-muted)]">
                      保护边界：{orcaCleanupRules?.keepWhen || "any-local-files"}（有本地未提交/未跟踪改动绝不删除）
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={!orcaCli?.online || orcaCleanupBusy}
                      onClick={async () => {
                        setOrcaCleanupBusy(true);
                        try {
                          const prev = await api.previewOrcaWorkspaceCleanup();
                          setOrcaCleanupPreview(prev);
                          onToast(
                            prev.online
                              ? `预演完成：可清理 ${prev.removableCount} 个，保留 ${prev.keptCount} 个`
                              : `预览失败：${prev.error || "Orca 离线"}`,
                            prev.online ? "info" : "error"
                          );
                        } catch (e) {
                          onToast(`预演失败: ${String(e)}`, "error");
                        } finally {
                          setOrcaCleanupBusy(false);
                        }
                      }}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] disabled:opacity-45"
                    >
                      预演清理
                    </button>
                    <button
                      type="button"
                      disabled={!orcaCli?.online || orcaCleanupBusy}
                      onClick={async () => {
                        setOrcaCleanupBusy(true);
                        try {
                          const res = await api.runOrcaWorkspaceCleanup();
                          onToast(res.message, res.ok ? "success" : "error");
                          const prev = await api.previewOrcaWorkspaceCleanup();
                          setOrcaCleanupPreview(prev);
                        } catch (e) {
                          onToast(`执行清理失败: ${String(e)}`, "error");
                        } finally {
                          setOrcaCleanupBusy(false);
                        }
                      }}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-[11px] font-medium text-amber-700 hover:bg-amber-500/20 disabled:opacity-45 dark:text-amber-300"
                    >
                      执行安全清理
                    </button>
                  </div>
                </div>
                {orcaCleanupRules && (
                  <div className="flex flex-wrap items-center gap-3 text-[11px] text-[var(--text-secondary)]">
                    {(
                      [
                        { key: "merged", label: "已合并自动清理", val: orcaCleanupRules.merged },
                        {
                          key: "unchanged",
                          label: `无改动超 ${orcaCleanupRules.unchangedAfterDays} 天`,
                          val: orcaCleanupRules.unchanged,
                        },
                        {
                          key: "inactive",
                          label: `不活跃超 ${orcaCleanupRules.inactiveAfterDays} 天`,
                          val: orcaCleanupRules.inactive,
                        },
                      ] as const
                    ).map((item) => (
                      <label key={item.key} className="inline-flex cursor-pointer items-center gap-1.5">
                        <input
                          type="checkbox"
                          disabled={orcaCleanupBusy}
                          checked={item.val}
                          onChange={async (e) => {
                            setOrcaCleanupBusy(true);
                            try {
                              const nextRules = await api.setOrcaCleanupRule(
                                item.key,
                                e.target.checked
                              );
                              setOrcaCleanupRules(nextRules);
                              onToast(`已更新 Orca 清理规则：${item.label}`, "success");
                            } catch (err) {
                              onToast(`更新清理规则失败: ${String(err)}`, "error");
                            } finally {
                              setOrcaCleanupBusy(false);
                            }
                          }}
                          className="rounded"
                        />
                        <span>{item.label}</span>
                      </label>
                    ))}
                  </div>
                )}
                {orcaCleanupPreview && orcaCleanupPreview.online && (
                  <div className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-[10px] text-[var(--text-muted)]">
                    最近预演：可清理{" "}
                    <strong className="text-[var(--text-primary)]">
                      {orcaCleanupPreview.removableCount}
                    </strong>{" "}
                    个 · 保留 {orcaCleanupPreview.keptCount} 个
                  </div>
                )}
              </div>

              {/* Phase 2 P0: Orca live provider rate-limits pass-through */}
              {orcaRateLimits?.online &&
                orcaRateLimits.providers.some((p) => p.status === "ok") && (
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)]/60 pt-2">
                    <span className="text-[11px] text-[var(--text-secondary)]">
                      实时模型配额（透传自 Orca）
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {orcaRateLimits.providers
                        .filter((p) => p.status === "ok" && (p.session || p.weekly))
                        .map((p) => {
                          const sPct = p.session ? Math.round(p.session.usedPercent) : null;
                          const wPct = p.weekly ? Math.round(p.weekly.usedPercent) : null;
                          return (
                            <span
                              key={p.provider}
                              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]"
                            >
                              <span className="font-sans font-medium text-[var(--text-primary)]">
                                {p.provider === "antigravity" ? "Antigravity" : p.provider}
                              </span>
                              {sPct !== null && <span>5h {sPct}%</span>}
                              {wPct !== null && <span>周 {wPct}%</span>}
                            </span>
                          );
                        })}
                    </div>
                  </div>
                )}
            </div>
            </>
            )}
          </div>
          )}

          {agyEnabled && (
          <label className="flex cursor-pointer items-center justify-between gap-4 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2.5 text-xs">
            <div>
              <div className="font-medium text-[var(--text-primary)]">
                会话中心同时纳入 Antigravity App / IDE 桌面端会话库
              </div>
              <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                默认仅读取 CLI 会话库（~/.gemini/antigravity-cli）；开启后同时合并 ~/.gemini/antigravity 历史对话
              </div>
            </div>
            <input
              type="checkbox"
              checked={draft.includeAgyDesktopSessions ?? false}
              onChange={(e) => {
                const next: AppSettings = {
                  ...draft,
                  includeAgyDesktopSessions: e.target.checked,
                };
                setDraft(next);
                handleSaveSettings(next);
              }}
              className="h-4 w-4 rounded accent-[var(--accent-solid)]"
            />
          </label>
          )}

          {agyEnabled && agyCli?.available && (
            <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
              <span className="truncate font-mono">路径：{agyCli.binaryPath}</span>
              <button
                type="button"
                onClick={() =>
                  api
                    .openAgyLoginTerminal()
                    .catch((e) => onToast(`打开 agy 终端失败: ${String(e)}`, "error"))
                }
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
              >
                <Terminal className="h-3 w-3 text-[var(--accent)]" />
                打开 agy 登录 / 检查
              </button>
            </div>
          )}

          {codexEnabled && codexCli?.available && (
            <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
              <span className="truncate font-mono">
                Codex 路径：{codexCli.binaryPath}
              </span>
              <button
                type="button"
                onClick={() =>
                  api
                    .openCodexApp()
                    .then((m) => onToast(m, "success"))
                    .catch((e) => onToast(String(e), "error"))
                }
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
              >
                <Terminal className="h-3 w-3 text-amber-500" />
                打开 Codex App
              </button>
            </div>
          )}
        </section>
        )}

        {/* Folder Trust Governance (Tab 1: AI Engines) */}
        {settingsTab === "engines" && (claudeEnabled || agyEnabled || codexEnabled) && (
        <ClaudeTrustCard
          autoTrustEnabled={draft.autoTrustManagedProjects ?? true}
          onToggleAutoTrust={(enabled) => {
            const next = { ...draft, autoTrustManagedProjects: enabled };
            setDraft(next);
            handleSaveSettings(next);
          }}
          onToast={onToast}
        />
        )}

        {/* Workbench <-> Sessions Center Linkage Card (Tab 1: AI Engines) */}
        {settingsTab === "engines" && (
        <section
          data-testid="settings-session-linkage-card"
          className="max-w-3xl space-y-4 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                <RefreshCw className="h-4 w-4 text-cyan-500" />
                项目 ↔ 会话联动
              </h2>
              <p className="mt-1 text-xs text-[var(--text-muted)]">
                归档项目时，五引擎会话随项目一起归档，运行中会话会跳过。恢复时只还原随项目归档的会话。
              </p>
            </div>
            <button
              type="button"
              data-testid="settings-sync-all-sessions-btn"
              disabled={syncingLinkage}
              onClick={async () => {
                setSyncingLinkage(true);
                const home = draft.t3codeHomePath?.trim() || null;
                try {
                  const rep = await api.syncAllProjectsToSessions(home);
                  invalidateT3OverviewCache();
                  const hasErrs = (rep.errors?.length ?? 0) > 0;
                  if (hasSessionSyncChanges(rep)) {
                    onToast(rep.message, hasErrs ? "error" : "success", {
                      label: "撤销",
                      onClick: async () => {
                        await undoSessionLinkageSync(rep, home);
                        onToast("已撤销本次全量会话对齐", "info");
                      },
                    });
                  } else {
                    onToast(rep.message, hasErrs ? "error" : "info");
                  }
                } catch (err) {
                  onToast(`全量对齐失败: ${String(err)}`, "error");
                } finally {
                  setSyncingLinkage(false);
                }
              }}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-cyan-500/35 bg-cyan-500/10 px-3 py-1.5 text-xs font-medium text-cyan-700 hover:bg-cyan-500/20 disabled:opacity-40 dark:text-cyan-300"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${syncingLinkage ? "animate-spin" : ""}`} />
              {syncingLinkage ? "对齐中..." : "立即按项目阶段对齐全部会话"}
            </button>
          </div>

          <div className="space-y-2.5 text-xs">
            <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2.5">
              <input
                type="checkbox"
                checked={Boolean(draft.autoSyncStageToSessions)}
                onChange={(e) => {
                  const next: AppSettings = {
                    ...draft,
                    autoSyncStageToSessions: e.target.checked,
                  };
                  setDraft(next);
                  handleSaveSettings(next);
                }}
                className="mt-0.5 h-3.5 w-3.5 rounded accent-cyan-600"
              />
              <div>
                <div className="font-medium text-[var(--text-primary)]">
                  自动同步 T3 项目状态与置顶
                </div>
                <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  开启后，T3 项目的置顶和归档变更会同步到项目列表。「待命」项目保留独立的 T3 归档状态并保持活跃；手动归档和恢复始终联动五引擎。
                </div>
              </div>
            </label>

            <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2.5">
              <input
                type="checkbox"
                checked={draft.autoDiscoverProjects ?? true}
                onChange={(e) => {
                  const next: AppSettings = {
                    ...draft,
                    autoDiscoverProjects: e.target.checked,
                  };
                  setDraft(next);
                  handleSaveSettings(next);
                }}
                className="mt-0.5 h-3.5 w-3.5 rounded accent-cyan-600"
              />
              <div>
                <div className="font-medium text-[var(--text-primary)]">
                  自动发现并纳管新项目（默认开启）
                </div>
                <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  自动扫描已启用 AI 引擎（Claude / T3 / Codex / AGY）近 14 天活跃会话目录并直接入库为「进行中」（扫描根目录下的纯本地仓库仍入「待整理」）。自动排除系统/容器根、Worktree 与已忽略目录，并将 Git 子目录自动归并至仓库根；误收项目可在提示条一键「撤销并忽略」。关闭后改为手动兜底导入。
                </div>
              </div>
            </label>

            <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2.5">
              <input
                type="checkbox"
                checked={draft.promptProgressOnSessionClose ?? true}
                onChange={(e) => {
                  const next: AppSettings = {
                    ...draft,
                    promptProgressOnSessionClose: e.target.checked,
                  };
                  setDraft(next);
                  handleSaveSettings(next);
                }}
                className="mt-0.5 h-3.5 w-3.5 rounded accent-emerald-600"
              />
              <div>
                <div className="font-medium text-[var(--text-primary)]">
                  会话归档后 Toast 提示「记入项目进展」
                </div>
                <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  单条会话归档时提供低打扰快捷入口直达进展摘要与待改项勾选闭环，不弹窗打断操作流。
                </div>
              </div>
            </label>

            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2.5">
              <div>
                <div className="font-medium text-[var(--text-primary)]">
                  五引擎超期空闲归档阈值（天）
                </div>
                <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  项目列表与会话页的「归档超期」及命令面板统一使用此阈值，执行前均先预览数量。
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  type="number"
                  min={1}
                  max={3650}
                  value={draft.staleArchiveDays ?? 30}
                  onChange={(e) => {
                    const days = Math.max(1, Math.min(3650, Math.floor(Number(e.target.value) || 30)));
                    const next: AppSettings = { ...draft, staleArchiveDays: days };
                    setDraft(next);
                    try {
                      localStorage.setItem("archive-days", String(days));
                    } catch {}
                  }}
                  onBlur={() => handleSaveSettings(draft)}
                  className="w-20 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 text-center font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
                <span className="text-xs text-[var(--text-muted)]">天</span>
              </div>
            </div>
            <label className="flex cursor-pointer items-center justify-between gap-4 rounded-lg border border-[var(--border-hairline)] px-3.5 py-2.5">
              <span>
                <span className="block font-medium">定时自动归档超期空闲会话</span>
                <span className="mt-1 block text-[11px] text-[var(--text-muted)]">
                  默认关闭。开启后每 10 分钟按上方天数检查五个引擎中已启用的会话，跳过运行中和置顶会话，绝不自动归档整个项目。
                </span>
              </span>
              <input type="checkbox" checked={draft.autoArchiveIdleSessions ?? false}
                onChange={(e) => {
                  const next = { ...draft, autoArchiveIdleSessions: e.target.checked };
                  setDraft(next);
                  void handleSaveSettings(next);
                }} />
            </label>
          </div>
        </section>
        )}

        {/* TAB 2: Workspace & Scan */}
        {settingsTab === "workspace" && (
          <WorkspaceSettingsTab
            roots={roots}
            ignored={ignored}
            draft={draft}
            settings={settings}
            setDraft={setDraft}
            handleAddRoot={handleAddRoot}
            handleSaveSettings={handleSaveSettings}
            loadMeta={loadMeta}
            onRescanRequired={onRescanRequired}
            onConfirm={onConfirm}
            onToast={onToast}
          />
        )}

        {/* TAB 3: Desktop & Appearance */}
        {settingsTab === "desktop" && (
        <>
        {/* Desktop Behavior: Tray, Autostart, Shortcuts */}
        <section className="max-w-3xl space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5">
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">
            桌面常驻与快捷方式
          </h2>

          <div className="space-y-2.5 text-xs">
            <label className="flex cursor-pointer items-center justify-between gap-4 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2.5">
              <div>
                <div className="font-medium text-[var(--text-primary)]">
                  关闭窗口时最小化到系统托盘
                </div>
                <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  点右上角 × 缩入右下角托盘图标，左键单击秒开，右键菜单可彻底退出程序
                </div>
              </div>
              <input
                type="checkbox"
                checked={draft.closeToTray}
                onChange={(e) => {
                  const next = { ...draft, closeToTray: e.target.checked };
                  setDraft(next);
                  handleSaveSettings(next);
                }}
                className="h-4 w-4 rounded accent-[var(--accent-solid)]"
              />
            </label>

            <label className="flex cursor-pointer items-center justify-between gap-4 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2.5">
              <div>
                <div className="font-medium text-[var(--text-primary)]">
                  Windows 开机自动启动
                </div>
                <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  任务计划程序 · 登录时启动（电池供电下也可用，无 72 小时执行时限）
                </div>
              </div>
              <input
                type="checkbox"
                checked={draft.launchAtLogin}
                onChange={(e) => {
                  const next = { ...draft, launchAtLogin: e.target.checked };
                  setDraft(next);
                  handleSaveSettings(next);
                }}
                className="h-4 w-4 rounded accent-[var(--accent-solid)]"
              />
            </label>

            <label className="flex cursor-pointer items-center justify-between gap-4 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2.5">
              <div>
                <div className="font-medium text-[var(--text-primary)]">
                  开机时静默启动
                </div>
                <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  登录后不弹出主窗口，仅保留托盘与桌面悬浮条（手动打开程序仍正常显示主窗口）
                </div>
              </div>
              <input
                type="checkbox"
                checked={draft.silentLaunchAtLogin ?? true}
                onChange={(e) => {
                  const next = { ...draft, silentLaunchAtLogin: e.target.checked };
                  setDraft(next);
                  handleSaveSettings(next);
                }}
                className="h-4 w-4 rounded accent-[var(--accent-solid)]"
              />
            </label>

            {autostart && (
              <div className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)] px-3.5 py-2 text-[11px]">
                {!autostart.enabled ? (
                  <span className="text-[var(--text-muted)]">自启任务未启用</span>
                ) : autostart.batterySafe && autostart.pointsToCurrentExe ? (
                  <span className="text-emerald-600 dark:text-emerald-400">
                    自启任务已就绪 ·{" "}
                    {autostart.silentLaunch ? "静默启动" : "显示主窗口"} ·
                    电池策略已放行
                  </span>
                ) : (
                  <>
                    <span className="text-amber-600 dark:text-amber-400">
                      自启任务仍是旧策略（可能被电池拦截或指向旧路径）
                    </span>
                    <button
                      type="button"
                      onClick={handleRepairAutostart}
                      className="shrink-0 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 font-medium text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
                    >
                      修复自启
                    </button>
                  </>
                )}
              </div>
            )}

            <div className="space-y-2.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2.5">
              <label className="flex cursor-pointer items-center justify-between gap-4">
                <div>
                  <div className="font-medium text-[var(--text-primary)]">
                    显示桌面悬浮窗（Edge Dock / 常显监控卡）
                  </div>
                  <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                    支持贴边收纳或自由浮窗；卡片右上角{" "}
                    <Pin className="mx-0.5 inline h-3 w-3 align-[-2px]" />{" "}
                    可一键钉死「始终常显」，右键菜单随时切档位
                  </div>
                </div>
                <input
                  type="checkbox"
                  data-testid="settings-floating-ball-toggle"
                  checked={draft.floatingBallEnabled ?? true}
                  onChange={(e) => {
                    const next = {
                      ...draft,
                      floatingBallEnabled: e.target.checked,
                    };
                    setDraft(next);
                    handleSaveSettings(next);
                  }}
                  className="h-4 w-4 rounded accent-[var(--accent-solid)]"
                />
              </label>

              {(draft.floatingBallEnabled ?? true) && (
                <div className="space-y-2 border-t border-[var(--border-hairline)] pt-2 text-[11px]">
                  <label className="flex cursor-pointer items-center justify-between gap-3">
                    <span>
                      按主会话折叠子任务
                      <span className="block text-[var(--text-muted)]">
                        Orca 和 T3 Code 的子任务默认收起，需处理时会在主会话上提示
                      </span>
                    </span>
                    <input
                      type="checkbox"
                      data-testid="settings-floating-ball-group-children"
                      checked={draft.floatingBallGroupChildren ?? true}
                      onChange={(e) => {
                        const next = { ...draft, floatingBallGroupChildren: e.target.checked };
                        setDraft(next);
                        handleSaveSettings(next);
                      }}
                      className="h-4 w-4 rounded accent-[var(--accent-solid)]"
                    />
                  </label>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[var(--text-secondary)]">悬浮窗展开模式：</span>
                    <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-0.5">
                      {(
                        [
                          ["active", "有事常显（推荐）"],
                          ["always", "始终常显"],
                          ["hover", "仅移入展开"],
                        ] as const
                      ).map(([modeVal, modeLabel]) => {
                        const active = (draft.floatingBallDisplayMode ?? "active") === modeVal;
                        return (
                          <button
                            key={modeVal}
                            type="button"
                            data-testid={`settings-fb-mode-${modeVal}`}
                            onClick={() => {
                              const next = {
                                ...draft,
                                floatingBallDisplayMode: modeVal,
                              };
                              setDraft(next);
                              handleSaveSettings(next);
                            }}
                            className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                              active
                                ? "bg-[var(--accent-solid)] text-white shadow-xs"
                                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                            }`}
                          >
                            {modeLabel}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[var(--text-secondary)]">
                      悬浮窗独立主题
                    </span>
                    <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-0.5">
                      {(
                        [
                          ["obsidian", "曜石深色"],
                          ["follow", "跟随主界面"],
                          ["light", "纯净浅色"],
                        ] as const
                      ).map(([themeVal, themeLabel]) => {
                        const active =
                          (draft.floatingBallTheme ?? "obsidian") === themeVal;
                        return (
                          <button
                            key={themeVal}
                            type="button"
                            data-testid={`settings-fb-theme-${themeVal}`}
                            onClick={() => {
                              const next = {
                                ...draft,
                                floatingBallTheme: themeVal,
                              };
                              setDraft(next);
                              handleSaveSettings(next);
                            }}
                            className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition ${
                              active
                                ? "bg-[var(--accent-solid)] text-white shadow-xs"
                                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                            }`}
                          >
                            {themeLabel}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[var(--text-secondary)]">
                      默认显示条数（超出可在悬浮窗原地展开）：
                    </span>
                    <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-0.5">
                      {(
                        [
                          [4, "4 条"],
                          [6, "6 条"],
                          [8, "8 条"],
                          [10, "10 条"],
                          [0, "全部"],
                        ] as const
                      ).map(([limitVal, limitLabel]) => {
                        const active = (draft.floatingBallMaxItems ?? 4) === limitVal;
                        return (
                          <button
                            key={limitVal}
                            type="button"
                            data-testid={`settings-fb-limit-${limitVal}`}
                            onClick={() => {
                              const next = {
                                ...draft,
                                floatingBallMaxItems: limitVal,
                              };
                              setDraft(next);
                              handleSaveSettings(next);
                            }}
                            className={`rounded-md px-2 py-1 text-[11px] font-medium transition ${
                              active
                                ? "bg-[var(--accent-solid)] text-white shadow-xs"
                                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                            }`}
                          >
                            {limitLabel}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}
            </div>

            <label className="flex cursor-pointer items-center justify-between gap-4 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2.5">
              <div>
                <div className="font-medium text-[var(--text-primary)]">
                  后台会话桌面通知提醒
                </div>
                <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  悬浮窗监控的会话需要确认、执行完成或出错时，弹出 Windows 桌面通知
                </div>
              </div>
              <input
                type="checkbox"
                data-testid="settings-desktop-notify-toggle"
                defaultChecked={(() => {
                  try {
                    return (
                      window.localStorage.getItem(
                        "ai-pm-desktop-session-notify-v1"
                      ) !== "0"
                    );
                  } catch {
                    return true;
                  }
                })()}
                onChange={(e) => {
                  try {
                    window.localStorage.setItem(
                      "ai-pm-desktop-session-notify-v1",
                      e.target.checked ? "1" : "0"
                    );
                  } catch {}
                  onToast(
                    e.target.checked
                      ? "已开启后台会话桌面通知"
                      : "已静音后台会话桌面通知",
                    "info"
                  );
                }}
                className="h-4 w-4 rounded accent-[var(--accent-solid)]"
              />
            </label>

            {/* Global Standalone Spotlight Launcher */}
            <div className="space-y-2.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-3">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <div className="flex items-center gap-2 font-medium text-[var(--text-primary)]">
                    <span>全局极速启动器（独立轻浮窗）</span>
                    {spotlightStatus?.conflictMessage ? (
                      <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                        热键冲突
                      </span>
                    ) : (draft.spotlightShortcutEnabled ?? true) ? (
                      <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                        已就绪
                      </span>
                    ) : null}
                  </div>
                  <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                    不唤起主窗口即可在当前屏幕居中瞬弹：秒搜项目/五引擎会话、Tab 原地展开项目动作、输入 <code className="font-mono">+ @项目 内容 !高</code> 1 秒记待改
                  </div>
                </div>
                <input
                  type="checkbox"
                  data-testid="settings-spotlight-toggle"
                  checked={draft.spotlightShortcutEnabled ?? true}
                  onChange={(e) => {
                    const next: AppSettings = {
                      ...draft,
                      spotlightShortcutEnabled: e.target.checked,
                    };
                    setDraft(next);
                    handleSaveSettings(next);
                  }}
                  className="mt-0.5 h-4 w-4 rounded accent-[var(--accent-solid)]"
                />
              </div>

              {(draft.spotlightShortcutEnabled ?? true) && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)]/60 pt-2.5 text-[11.5px]">
                  <div className="flex items-center gap-2">
                    <span className="text-[var(--text-secondary)]">呼出热键</span>
                    <select
                      data-testid="settings-spotlight-shortcut"
                      value={draft.spotlightShortcut ?? "Alt+Space"}
                      onChange={(e) => {
                        const next: AppSettings = {
                          ...draft,
                          spotlightShortcut: e.target.value,
                        };
                        setDraft(next);
                        handleSaveSettings(next);
                      }}
                      className="cursor-pointer rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                    >
                      <option value="Alt+Space">Alt + Space（推荐）</option>
                      <option value="Alt+Shift+Space">Alt + Shift + Space</option>
                      <option value="Ctrl+Shift+Space">Ctrl + Shift + Space</option>
                      <option value="Ctrl+Alt+Space">Ctrl + Alt + Space</option>
                    </select>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      api.openSpotlightWindow().catch(() => {});
                    }}
                    className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                  >
                    立即测试呼出
                  </button>
                </div>
              )}

              {spotlightStatus?.conflictMessage && (
                <p className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-800 dark:text-amber-200">
                  {spotlightStatus.conflictMessage}
                </p>
              )}
            </div>

            {/* Display Density & Optional Subtle Audio Chime */}
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <div className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2.5">
                <div>
                  <div className="font-medium text-[var(--text-primary)]">
                    界面显示密度
                  </div>
                  <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                    紧凑模式收紧行高与间距，适合多项目一屏浏览
                  </div>
                </div>
                <div className="inline-flex shrink-0 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-0.5 text-[11px] font-medium">
                  {(
                    [
                      ["comfortable", "舒适"],
                      ["compact", "紧凑"],
                    ] as const
                  ).map(([val, label]) => {
                    const active = (draft.uiDensity ?? "comfortable") === val;
                    return (
                      <button
                        key={val}
                        type="button"
                        data-testid={`settings-density-${val}`}
                        onClick={() => {
                          const next: AppSettings = { ...draft, uiDensity: val };
                          setDraft(next);
                          handleSaveSettings(next);
                        }}
                        className={`rounded-md px-2.5 py-1 transition ${
                          active
                            ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                            : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2.5">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 font-medium text-[var(--text-primary)]">
                    <span>轻柔完成提示音</span>
                    <button
                      type="button"
                      onClick={() => {
                        playSubtleChime("complete", { force: true });
                      }}
                      className="rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-0.5 text-[10px] font-normal text-[var(--text-secondary)] hover:text-[var(--accent)]"
                    >
                      试听
                    </button>
                  </div>
                  <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                    默认关闭；开启后 AI 会话完成或待确认时轻响双音
                  </div>
                </div>
                <input
                  type="checkbox"
                  data-testid="settings-subtle-audio-toggle"
                  checked={Boolean(draft.subtleAudioEnabled)}
                  onChange={(e) => {
                    const enabled = e.target.checked;
                    const next: AppSettings = {
                      ...draft,
                      subtleAudioEnabled: enabled,
                    };
                    setDraft(next);
                    handleSaveSettings(next);
                    if (enabled) {
                      playSubtleChime("complete", { force: true });
                    }
                  }}
                  className="h-4 w-4 shrink-0 rounded accent-[var(--accent-solid)]"
                />
              </div>
            </div>

            <label className="flex cursor-pointer items-center justify-between gap-4 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2.5">
              <div>
                <div className="font-medium text-[var(--text-primary)]">
                  启用全局一键隐身快捷键（Alt + Shift + H）
                </div>
                <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  随时按 Alt+Shift+H 一键隐藏或恢复「Agent 隐身」保护名单中的 Claude Agent View 会话
                </div>
              </div>
              <input
                type="checkbox"
                checked={draft.stealthShortcutEnabled}
                onChange={(e) => {
                  const next = {
                    ...draft,
                    stealthShortcutEnabled: e.target.checked,
                  };
                  setDraft(next);
                  handleSaveSettings(next);
                }}
                className="h-4 w-4 rounded accent-violet-600"
              />
            </label>

            <div className="flex flex-wrap items-center gap-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2 text-[11px] text-[var(--text-secondary)]">
              <span>
                全局唤起/隐藏窗口：
                <kbd className="ml-1 rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-0.5 font-mono text-[10px]">
                  Alt + Shift + P
                </kbd>
              </span>
              <span>·</span>
              <span>
                全局一键隐身/恢复：
                <kbd className="ml-1 rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-0.5 font-mono text-[10px]">
                  Alt + Shift + H
                </kbd>
              </span>
              <span>·</span>
              <span>
                应用内快速跳转：
                <kbd className="ml-1 rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-0.5 font-mono text-[10px]">
                  Ctrl + K
                </kbd>
              </span>
            </div>
          </div>
        </section>
        </>
        )}

        {/* Appearance & Tools (Tab 3: Desktop) */}
        {settingsTab === "desktop" && (
        <section className="max-w-3xl space-y-4 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5">
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">
            外观与外部工具集成
          </h2>

          {/* Theme */}
          <div>
            <label className="mb-1.5 block text-xs font-medium text-[var(--text-secondary)]">
              界面主题
            </label>
            <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1">
              {(
                [
                  ["system", "跟随系统", Monitor],
                  ["light", "浅色", Sun],
                  ["dark", "深色", Moon],
                ] as const
              ).map(([val, label, Icon]) => {
                const active = draft.theme === val;
                return (
                  <button
                    key={val}
                    onClick={() => {
                      const next = { ...draft, theme: val };
                      setDraft(next);
                      handleSaveSettings(next);
                    }}
                    className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition ${
                      active
                        ? "bg-[var(--surface-panel)] text-[var(--accent)] shadow-xs"
                        : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <Icon className="h-3.5 w-3.5" />
                    {label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Visual Style Preset */}
          <div>
            <label className="mb-1.5 block text-xs font-medium text-[var(--text-secondary)]">
              视觉风格预设（支持浅色与深色自动适配）
            </label>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
              {(
                [
                  {
                    id: "neutral",
                    name: "精密中性",
                    desc: "瓷白灰 / 深石墨 · 默认",
                    bg: "bg-[#f5f6f8] dark:bg-[#0b0e14]",
                    bar: "bg-[#fbfcfd] dark:bg-[#0e121a]",
                    accent: "bg-[#3b82f6]",
                  },
                  {
                    id: "paper",
                    name: "暖纸柔光",
                    desc: "象牙暖底 · 久看护眼",
                    bg: "bg-[#f6f3ec] dark:bg-[#141210]",
                    bar: "bg-[#fbf9f4] dark:bg-[#181512]",
                    accent: "bg-[#d97706]",
                  },
                  {
                    id: "obsidian",
                    name: "深海曜石",
                    desc: "冰川清透 / 靛蓝深邃",
                    bg: "bg-[#f0f4f8] dark:bg-[#070a12]",
                    bar: "bg-[#f7fafe] dark:bg-[#0a0f1c]",
                    accent: "bg-[#6366f1]",
                  },
                  {
                    id: "vanguard",
                    name: "工业钨钢",
                    desc: "图纸白 / 钨钢黑 · 安全橙",
                    bg: "bg-[#ece8df] dark:bg-[#0a0b0e]",
                    bar: "bg-[#f4f0e7] dark:bg-[#0e1014]",
                    accent: "bg-[#ff4d00]",
                  },
                ] as const
              ).map((preset) => {
                const active = (draft.visualPreset ?? "neutral") === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    data-testid={`visual-preset-${preset.id}`}
                    onClick={() => {
                      const next = { ...draft, visualPreset: preset.id };
                      setDraft(next);
                      handleSaveSettings(next);
                    }}
                    className={`flex items-center gap-3 rounded-xl border p-2.5 text-left transition ${
                      active
                        ? "border-[var(--accent)] bg-[var(--accent-soft)] ring-1 ring-[var(--accent-border)]"
                        : "border-[var(--border-hairline)] bg-[var(--surface-base)]/60 hover:border-[var(--border-strong)]"
                    }`}
                  >
                    <div
                      className={`flex h-10 w-12 shrink-0 overflow-hidden rounded-lg border border-black/10 dark:border-white/10 ${preset.bg}`}
                    >
                      <div
                        className={`w-3.5 border-r border-black/10 p-1 dark:border-white/10 ${preset.bar}`}
                      >
                        <div className={`h-1.5 w-1.5 rounded-full ${preset.accent}`} />
                      </div>
                      <div className="flex flex-1 flex-col gap-1 p-1.5">
                        <div className="h-1.5 w-4 rounded-full bg-current opacity-20" />
                        <div className="h-2.5 w-full rounded bg-white/80 shadow-2xs dark:bg-white/10" />
                      </div>
                    </div>
                    <div className="min-w-0">
                      <div className="text-xs font-semibold text-[var(--text-primary)]">
                        {preset.name}
                      </div>
                      <div className="truncate text-[10.5px] text-[var(--text-muted)]">
                        {preset.desc}
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Commands (auto-save on blur / Enter) */}
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                编辑器命令模板（使用 {"{path}"} 占位 · 失焦自动保存）
              </label>
              <input
                type="text"
                value={draft.editorCommand}
                onChange={(e) =>
                  setDraft({ ...draft, editorCommand: e.target.value })
                }
                onBlur={() => commitIfChanged("editorCommand")}
                onKeyDown={(e) => {
                  if (e.key === "Enter") (e.currentTarget as HTMLInputElement).blur();
                }}
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                终端命令模板（使用 {"{path}"} 占位 · 失焦自动保存）
              </label>
              <input
                type="text"
                value={draft.terminalCommand}
                onChange={(e) =>
                  setDraft({ ...draft, terminalCommand: e.target.value })
                }
                onBlur={() => commitIfChanged("terminalCommand")}
                onKeyDown={(e) => {
                  if (e.key === "Enter") (e.currentTarget as HTMLInputElement).blur();
                }}
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
          </div>
        </section>
        )}

        {/* Backup & ULTE Telemetry Control Card (Tab 4: Data) */}
        {settingsTab === "data" && (
          <DataBackupTab
            draft={draft}
            telemetryStatus={telemetryStatus}
            setTelemetryStatus={setTelemetryStatus}
            cacheStats={cacheStats}
            setCacheStats={setCacheStats}
            clearingCache={clearingCache}
            setClearingCache={setClearingCache}
            rebuildingTelemetry={rebuildingTelemetry}
            setRebuildingTelemetry={setRebuildingTelemetry}
            handleExportBackup={handleExportBackup}
            handleImportBackup={handleImportBackup}
            onConfirm={onConfirm}
            onRestored={refreshRestoredData}
            onToast={onToast}
          />
        )}
      </div>
    </div>
  );
}
