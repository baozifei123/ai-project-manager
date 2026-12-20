import {
  ArrowUpCircle,
  Copy,
  Database,
  Download,
  FolderOpen,
  FolderPlus,
  Monitor,
  Moon,
  Package,
  Pin,
  RefreshCw,
  RotateCcw,
  Save,
  Sparkles,
  Sun,
  Terminal,
  Trash2,
  Upload,
} from "lucide-react";
import { useEffect, useState } from "react";
import { api, copyTextToClipboard } from "../api";
import { getEnabledEngines } from "../lib/aiEngine";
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
  ScanRoot,
  SpotlightShortcutStatus,
  T3CliStatus,
  TelemetryStatus,
  TokenCacheStats,
} from "../types";
import { ClaudeTrustCard } from "./ClaudeTrustCard";
import { ProjectResidues } from "./ProjectResidues";
import type { ConfirmState } from "./ConfirmModal";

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
      const [r, ig, tokStats, teleSt, autostartSt, agySt, t3St, codexSt] =
        await Promise.all([
          api.listScanRoots(),
          api.listIgnoredDirectories(),
          api.getTokenCacheStats().catch(() => null),
          api.getTelemetryStatus().catch(() => null),
          api.getAutostartStatus().catch(() => null),
          api.getAgyCliStatus().catch(() => null),
          api.getT3CliStatus().catch(() => null),
          api.getCodexCliStatus().catch(() => null),
        ]);
      setRoots(r);
      setIgnored(ig);
      setAutostart(autostartSt);
      setCacheStats(tokStats);
      setTelemetryStatus(teleSt);
      setAgyCli(agySt);
      setT3Cli(t3St);
      setCodexCli(codexSt);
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
          clearAllPageCaches();
          const freshSettings = await api.getSettings();
          onSettingsSaved(freshSettings);
          await loadMeta();
          onRescanRequired();
          onToast("备份导入成功，已刷新项目列表与复盘缓存", "success");
        } catch (err) {
          onToast(`导入失败: ${String(err)}`, "error");
        }
      },
    });
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="shrink-0 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-6 pt-4 pb-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">
              设置
            </h1>
            <p className="text-[11px] text-[var(--text-muted)]">
              按场景分组管理活跃 AI 引擎、扫描规范、桌面体验与本地数据
            </p>
          </div>

          <div
            data-testid="settings-group-tabs"
            className="inline-flex flex-wrap items-center gap-1 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1 text-xs"
          >
            {(
              [
                ["engines", "AI 引擎与 MCP", Sparkles],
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
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition ${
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

      <div className="flex-1 space-y-6 overflow-y-auto p-6">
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

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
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
                  title: "反重力 CLI (agy)",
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

          {(agyEnabled || t3Enabled || codexEnabled) && (
          <div className="grid grid-cols-1 gap-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3.5 text-xs sm:grid-cols-2">
            {agyEnabled && (
            <>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                反重力默认执行模式 (--mode)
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
                反重力推理力度 (--effort)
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
                反重力后台无头派发权限策略 (agy -p)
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
                反重力默认模型 (--model，留空跟随 agy)
              </label>
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={draft.agyDefaultModel ?? ""}
                  onChange={(e) =>
                    setDraft({ ...draft, agyDefaultModel: e.target.value })
                  }
                  placeholder="留空即跟随 agy 默认模型"
                  className="min-w-0 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
                />
                <button
                  type="button"
                  onClick={() => handleSaveSettings(draft)}
                  className="shrink-0 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                >
                  保存
                </button>
              </div>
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
                placeholder="如 antigravity / claudeAgent / codex"
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
              />
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                T3 Code 派发默认模型 (--model，留空跟随 T3 默认)
              </label>
              <div className="flex items-center gap-1.5">
                <input
                  type="text"
                  value={draft.t3DefaultModel ?? ""}
                  onChange={(e) =>
                    setDraft({ ...draft, t3DefaultModel: e.target.value })
                  }
                  placeholder="留空即继承 T3 项目或全局默认模型"
                  className="min-w-0 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
                />
                <button
                  type="button"
                  onClick={() => handleSaveSettings(draft)}
                  className="shrink-0 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                >
                  保存
                </button>
              </div>
            </div>

            <div className="sm:col-span-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]/70 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-[11px] font-semibold text-[var(--text-primary)]">
                    T3 会话上下文水位预警与防膨胀提醒
                  </p>
                  <p className="mt-0.5 text-[10px] text-[var(--text-muted)]">
                    零 Token 直读 T3 实时上下文大小，超预警线高亮、超红线单次桌面提醒，闲置超期归为僵尸膨胀建议零成本 Settle。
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
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 font-mono text-xs text-[var(--text-primary)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[10px] text-[var(--text-muted)]">
                    僵尸分界 (天)
                  </label>
                  <div className="flex items-center gap-1">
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
                      className="min-w-0 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 font-mono text-xs text-[var(--text-primary)]"
                    />
                    <button
                      type="button"
                      onClick={() => handleSaveSettings(draft)}
                      className="shrink-0 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[10px] font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                    >
                      保存
                    </button>
                  </div>
                </div>
              </div>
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
              <div className="flex gap-2">
                <input
                  type="text"
                  value={draft.codexDefaultModel ?? ""}
                  onChange={(e) =>
                    setDraft({ ...draft, codexDefaultModel: e.target.value })
                  }
                  placeholder="留空即跟随 config.toml 默认模型，如 gpt-5.4"
                  className="flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
                />
                <button
                  type="button"
                  onClick={() => handleSaveSettings(draft)}
                  className="shrink-0 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                >
                  保存
                </button>
              </div>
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

        {/* Claude Folder Trust Governance (Tab 1: AI Engines) */}
        {settingsTab === "engines" && (claudeEnabled || agyEnabled) && (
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
                工作台 ↔ 会话中心联动
              </h2>
              <p className="mt-1 text-xs text-[var(--text-muted)]">
                无损联动项目阶段/隐藏/置顶与 T3 Code 侧栏归档及 Claude 隐身保险箱；始终跳过运行中会话，绝不删除历史对话。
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
                  工作台 ↔ T3 Code / Claude 自动双向联动（推荐）
                </div>
                <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  开启后采用三路基线双向同步：工作台暂停/归档/隐藏自动归档 T3 项目及非运行线程并隐身 Claude 会话（全部写入精确快照可无损还原与撤销）；在 T3 Code 侧置顶、归档或恢复项目也会实时反向同步回工作台，且「维护中」项目保留 T3 归档自由、不会被反向降级为「已归档」。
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
                  自动扫描已启用 AI 引擎（Claude / T3 / Codex / AGY）近 14 天活跃会话目录并直接入库为「开发中」（扫描根目录下的纯本地仓库仍入「待整理」）。自动排除系统/容器根、Worktree 与已忽略目录，并将 Git 子目录自动归并至仓库根；误收项目可在提示条一键「撤销并忽略」。关闭后改为手动兜底导入。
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
                  会话收口（T3 Settle / 归档、Claude 隐身）后 Toast 提示「记入项目进展」
                </div>
                <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  单条会话收口时提供低打扰快捷入口直达进展摘要与待改项勾选闭环，不弹窗打断操作流。
                </div>
              </div>
            </label>
          </div>
        </section>
        )}

        {/* Headless CLI Control Plane (Tab 1: AI Engines) */}
        {settingsTab === "engines" && (
        <section className="max-w-3xl rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                <Terminal className="h-4 w-4 text-[var(--accent)]" />
                无头 CLI 控制面（<code className="font-mono">aipm</code>，已全面替代旧版 MCP）
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-[var(--text-muted)]">
                AI Agent 与终端脚本可通过{" "}
                <code className="font-mono">aipm</code>（安装于{" "}
                <code className="font-mono">%USERPROFILE%\.local\bin\aipm.exe</code>
                ）零常驻进程直连本机 SQLite，支持项目、待改、进展、四引擎全文检索、AI 画像、备份复盘与 T3/Claude 联动。如曾注册过旧版{" "}
                <code className="font-mono">ai-project-manager</code> MCP，可执行{" "}
                <code className="font-mono">aipm doctor --clean-legacy-mcp --dry-run</code>{" "}
                安全预演并移除残留条目。
              </p>
            </div>
            <button
              onClick={async () => {
                await copyTextToClipboard("aipm doctor --clean-legacy-mcp --dry-run");
                onToast("已复制遗留 MCP 预演清理命令", "success");
              }}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
            >
              <Copy className="h-3.5 w-3.5" />
              复制清理命令
            </button>
          </div>
        </section>
        )}

        {/* TAB 2: Workspace & Scan */}
        {settingsTab === "workspace" && (
        <>
        {/* Scan Roots */}
        <section className="max-w-3xl rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5">
          <div className="mb-3 flex items-center justify-between">
            <div>
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                扫描根目录 (Scan Roots)
              </h2>
              <p className="text-xs text-[var(--text-muted)]">
                仅发现一级子目录，自动跳过关联工作树和仅含依赖缓存的目录。
              </p>
            </div>
            <button
              onClick={handleAddRoot}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-3 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)]"
            >
              <FolderPlus className="h-3.5 w-3.5" />
              添加根目录
            </button>
          </div>

          {roots.length === 0 ? (
            <p className="py-4 text-xs text-[var(--text-muted)]">
              暂无扫描根目录，点击右上角添加（例如 E:\code）。
            </p>
          ) : (
            <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)]">
              {roots.map((root) => (
                <div
                  key={root.id}
                  className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs"
                >
                  <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5">
                    <input
                      type="checkbox"
                      checked={root.enabled}
                      onChange={async (e) => {
                        await api.toggleScanRoot(root.id, e.target.checked);
                        await loadMeta();
                        onRescanRequired();
                      }}
                      className="rounded accent-[var(--accent-solid)]"
                    />
                    <span className="truncate font-mono text-[var(--text-primary)]">
                      {root.path}
                    </span>
                  </label>
                  <button
                    onClick={async () => {
                      await api.deleteScanRoot(root.id);
                      await loadMeta();
                      onRescanRequired();
                    }}
                    title="移除扫描目录"
                    className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>

        <ProjectResidues
          key={JSON.stringify(roots)}
          onConfirm={onConfirm}
          onToast={onToast}
          onChanged={async () => {
            clearAllPageCaches();
            invalidateT3OverviewCache();
            await loadMeta();
            onRescanRequired();
          }}
        />

        {/* Local Extra Skill Vaults */}
        <section className="max-w-3xl rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5">
          <div className="mb-3 flex items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                本地技能冷库目录 (Extra Skill Vaults)
              </h2>
              <p className="text-xs text-[var(--text-muted)]">
                用于存放未全局部署到 Claude 的 Skill 目录（每个子文件夹含 SKILL.md），可在单个项目的「AI 配置 → Skills 与能力 → 发现未全局部署的 Skill」中按需开启；本机 <code className="font-mono">~/.agents/skills</code> 已默认自动扫描。
              </p>
            </div>
            <button
              type="button"
              onClick={async () => {
                const picked = await api.pickDirectory("选择本地技能冷库目录");
                if (!picked) return;
                const cur = draft.extraSkillDirs ?? [];
                if (cur.some((d) => d.toLowerCase() === picked.toLowerCase())) {
                  onToast("该冷库目录已在列表中", "info");
                  return;
                }
                const next: AppSettings = {
                  ...draft,
                  extraSkillDirs: [...cur, picked],
                };
                setDraft(next);
                await handleSaveSettings(next);
              }}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-violet-700"
            >
              <FolderPlus className="h-3.5 w-3.5" />
              添加冷库目录
            </button>
          </div>

          {(draft.extraSkillDirs ?? []).length === 0 ? (
            <p className="py-2 text-xs text-[var(--text-muted)]">
              尚未添加额外冷库目录（默认仍会自动发现 ~/.agents/skills 中未部署到 Claude 全局的技能）。
            </p>
          ) : (
            <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)]">
              {(draft.extraSkillDirs ?? []).map((dir) => (
                <div
                  key={dir}
                  className="flex items-center justify-between gap-3 px-3.5 py-2 text-xs"
                >
                  <span className="truncate font-mono text-[var(--text-primary)]">
                    {dir}
                  </span>
                  <button
                    type="button"
                    onClick={async () => {
                      const next: AppSettings = {
                        ...draft,
                        extraSkillDirs: (draft.extraSkillDirs ?? []).filter(
                          (d) => d !== dir
                        ),
                      };
                      setDraft(next);
                      await handleSaveSettings(next);
                    }}
                    title="移除该冷库目录"
                    className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Ignored Directories */}
        <section className="max-w-3xl rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5">
          <h2 className="text-sm font-semibold text-[var(--text-primary)]">
            忽略目录名单 ({ignored.length})
          </h2>
          <p className="mt-0.5 mb-3 text-xs text-[var(--text-muted)]">
            这些文件夹在自动扫描时会被跳过；可随时点击「恢复」重新纳入项目总览
          </p>

          {ignored.length === 0 ? (
            <p className="py-2 text-xs text-[var(--text-muted)]">
              当前没有被忽略的目录
            </p>
          ) : (
            <div className="max-h-56 divide-y divide-[var(--border-hairline)] overflow-y-auto rounded-lg border border-[var(--border-hairline)]">
              {ignored.map((ig) => (
                <div
                  key={ig.id}
                  className="flex items-center justify-between gap-3 px-3.5 py-2 text-xs"
                >
                  <span className="truncate font-mono text-[var(--text-secondary)]">
                    {ig.path}
                  </span>
                  <button
                    onClick={async () => {
                      await api.unignoreDirectory(ig.id);
                      await loadMeta();
                      onRescanRequired();
                      onToast("已移出忽略名单并重新扫描", "success");
                    }}
                    className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-hairline)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                  >
                    <RotateCcw className="h-3 w-3" />
                    恢复扫描
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
        </>
        )}

        {/* Release Policy Standard (Tab 2: Workspace) */}
        {settingsTab === "workspace" && (
        <section className="max-w-3xl space-y-4 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5">
          <div>
            <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
              <Package className="h-4 w-4 text-violet-500" />
              版本与发布规范标准（全机唯一基准）
            </h2>
            <p className="mt-1 text-xs text-[var(--text-muted)]">
              管理器依据此标准对项目进行三源版本体检与旧包清理，并通过本地 MCP
              按需透传给各 AI CLI；需要发版的项目可在各自详情页一键写入项目级{" "}
              <code className="font-mono">AGENTS.md</code>（自动保留{" "}
              <code className="font-mono">CLAUDE.md</code> 兼容指针），不污染非软件会话的全局上下文。
            </p>
          </div>

          <div className="space-y-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3 text-xs text-[var(--text-secondary)]">
            <div>
              • 统一归档目录：<code className="font-mono text-[var(--text-primary)]">release/</code>
            </div>
            <div>
              • 规范命名模板：
              <code className="font-mono text-[var(--text-primary)]">
                {"<工具名>-v<X.Y.Z>[-形态].<扩展名>"}
              </code>
            </div>
            <div>
              • 二进制忽略约定：
              <code className="font-mono text-[var(--text-primary)]">
                release/*.exe, *.msi, *.zip, *.7z
              </code>{" "}
              写入项目 <code className="font-mono">.gitignore</code>
            </div>
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              release/ 历史版本保留数（超出部分在详情页可一键移入回收站）
            </label>
            <div className="flex items-center gap-2">
              <input
                type="number"
                min={1}
                max={20}
                value={draft.releaseKeepVersions}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    releaseKeepVersions: Math.min(
                      20,
                      Math.max(1, Number(e.target.value) || 3)
                    ),
                  })
                }
                className="w-24 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-violet-500 focus:outline-none"
              />
              <button
                onClick={async () => {
                  await handleSaveSettings(draft);
                  onRescanRequired();
                }}
                className="inline-flex items-center gap-1 rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-violet-700"
              >
                <Save className="h-3.5 w-3.5" />
                保存保留策略
              </button>
            </div>
          </div>
        </section>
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
                  当后台 Claude 会话进入等待确认（blocked）或执行完成时，弹出 Windows 桌面通知（悬浮球同步亮灯）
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
                    不唤起主窗口即可在当前屏幕居中瞬弹：秒搜项目/四引擎会话、Tab 原地展开项目动作、输入 <code className="font-mono">+ @项目 内容 !高</code> 1 秒记待改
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

          {/* Commands */}
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                编辑器命令模板（使用 {"{path}"} 占位）
              </label>
              <input
                type="text"
                value={draft.editorCommand}
                onChange={(e) =>
                  setDraft({ ...draft, editorCommand: e.target.value })
                }
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                终端命令模板（使用 {"{path}"} 占位）
              </label>
              <input
                type="text"
                value={draft.terminalCommand}
                onChange={(e) =>
                  setDraft({ ...draft, terminalCommand: e.target.value })
                }
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
                CodeGraph 滞后判定阈值（分钟）
              </label>
              <input
                type="number"
                min={1}
                max={1440}
                value={draft.staleThresholdMinutes}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    staleThresholdMinutes: Math.max(
                      1,
                      Number(e.target.value) || 10
                    ),
                  })
                }
                className="w-28 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>

            <button
              onClick={() => handleSaveSettings(draft)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)]"
            >
              <Save className="h-3.5 w-3.5" />
              保存命令与阈值
            </button>
          </div>
        </section>
        )}

        {/* Backup & ULTE Telemetry Control Card (Tab 4: Data) */}
        {settingsTab === "data" && (
        <section className="max-w-3xl rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
            <Database className="h-4 w-4 text-[var(--accent)]" />
            数据存放、ULTE 本地遥测索引与 JSON 备份
          </h2>
          <p className="mt-1 mb-3 text-xs leading-relaxed text-[var(--text-muted)]">
            所有项目别名、阶段、进度日志、待改项与 ULTE 统计索引均集中保存在本机应用数据目录的
            SQLite 数据库中，不会向任何被管理代码仓库写入额外文件。
          </p>

          {/* ULTE Local Telemetry Control Panel (Q5B) */}
          {telemetryStatus && (
            <div
              data-testid="settings-ulte-telemetry-card"
              className="mb-4 space-y-2.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3.5 text-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-semibold text-[var(--text-primary)]">
                    ULTE 统一本地遥测引擎
                  </span>
                  <span className="rounded-full bg-[var(--surface-panel)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] ring-1 ring-[var(--border-hairline)]">
                    {telemetryStatus.schemaVersion} · epoch #{telemetryStatus.epoch}
                  </span>
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                      telemetryStatus.watcherActive
                        ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                        : "bg-[var(--surface-panel)] text-[var(--text-muted)]"
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        telemetryStatus.watcherActive ? "bg-emerald-500" : "bg-zinc-400"
                      }`}
                    />
                    {telemetryStatus.watcherActive ? "实时监听运行中" : "按需增量扫描"}
                  </span>
                </div>
                <span className="font-mono text-[11px] text-[var(--text-muted)]">
                  索引估算 {(telemetryStatus.estimatedBytes / 1024).toFixed(1)} KB
                </span>
              </div>

              <div className="grid grid-cols-2 gap-2 font-mono text-[11px] sm:grid-cols-3">
                <div className="rounded-lg border border-[var(--border-hairline)]/80 bg-[var(--surface-panel)] px-2.5 py-1.5">
                  <div className="text-[10px] text-[var(--text-muted)]">Git 提交事实</div>
                  <div className="mt-0.5 font-semibold text-[var(--text-primary)]">
                    {telemetryStatus.gitReposIndexed} 仓 / {telemetryStatus.gitCommitsIndexed} 提交
                  </div>
                </div>
                <div className="rounded-lg border border-[var(--border-hairline)]/80 bg-[var(--surface-panel)] px-2.5 py-1.5">
                  <div className="text-[10px] text-[var(--text-muted)]">Claude JSONL</div>
                  <div className="mt-0.5 font-semibold text-[var(--text-primary)]">
                    {telemetryStatus.claudeFilesIndexed} 文件 / {telemetryStatus.claudeDailyRows} 日桶
                  </div>
                </div>
                <div className="rounded-lg border border-[var(--border-hairline)]/80 bg-[var(--surface-panel)] px-2.5 py-1.5">
                  <div className="text-[10px] text-[var(--text-muted)]">T3 Code</div>
                  <div className="mt-0.5 font-semibold text-[var(--text-primary)]">
                    {telemetryStatus.t3ThreadsIndexed} 线程
                  </div>
                </div>
                <div className="rounded-lg border border-[var(--border-hairline)]/80 bg-[var(--surface-panel)] px-2.5 py-1.5">
                  <div className="text-[10px] text-[var(--text-muted)]">Codex CLI</div>
                  <div className="mt-0.5 font-semibold text-[var(--text-primary)]">
                    {telemetryStatus.codexSessionsIndexed} 会话
                  </div>
                </div>
                <div className="rounded-lg border border-[var(--border-hairline)]/80 bg-[var(--surface-panel)] px-2.5 py-1.5">
                  <div className="text-[10px] text-[var(--text-muted)]">Antigravity</div>
                  <div className="mt-0.5 font-semibold text-[var(--text-primary)]">
                    {telemetryStatus.agySessionsIndexed} 会话
                  </div>
                </div>
                <div className="rounded-lg border border-[var(--border-hairline)]/80 bg-[var(--surface-panel)] px-2.5 py-1.5">
                  <div className="text-[10px] text-[var(--text-muted)]">cc-switch 网关</div>
                  <div className="mt-0.5 font-semibold text-[var(--text-primary)]">
                    {telemetryStatus.ccSwitchHourlyRows} 小时桶
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[10.5px] text-[var(--text-muted)]">
                <span>
                  {cacheStats
                    ? `总缓存条目 ${cacheStats.rangeEntryCount + cacheStats.legacyEntryCount} 条 · 仅保存聚合摘要，重建或清空绝不影响原始日志与仓库`
                    : "仅保存聚合摘要，重建或清空绝不影响原始日志与仓库"}
                </span>
                <button
                  type="button"
                  data-testid="settings-rebuild-telemetry-btn"
                  disabled={rebuildingTelemetry || clearingCache}
                  onClick={async () => {
                    setRebuildingTelemetry(true);
                    const t0 = performance.now();
                    try {
                      const nextTele = await api.rebuildTelemetry(
                        draft.t3codeHomePath?.trim() || null
                      );
                      clearAllPageCaches();
                      setTelemetryStatus(nextTele);
                      const nextStats = await api.getTokenCacheStats().catch(() => null);
                      setCacheStats(nextStats);
                      const ms = Math.round(performance.now() - t0);
                      onToast(
                        `ULTE 遥测索引已重建（${ms} ms · ${nextTele.gitCommitsIndexed} 提交 / ${nextTele.claudeFilesIndexed} Claude / ${nextTele.t3ThreadsIndexed} T3）`,
                        "success"
                      );
                    } catch (err) {
                      onToast(`重建遥测索引失败: ${String(err)}`, "error");
                    } finally {
                      setRebuildingTelemetry(false);
                    }
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent)] transition hover:brightness-105 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3 w-3 ${rebuildingTelemetry ? "animate-spin" : ""}`} />
                  {rebuildingTelemetry ? "重建中..." : "重建遥测索引"}
                </button>
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={handleExportBackup}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
            >
              <Download className="h-3.5 w-3.5 text-[var(--accent)]" />
              导出 JSON 备份
            </button>
            <button
              type="button"
              onClick={handleImportBackup}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
            >
              <Upload className="h-3.5 w-3.5 text-amber-500" />
              从 JSON 恢复备份
            </button>
            <button
              type="button"
              data-testid="settings-open-data-dir-btn"
              onClick={() =>
                api
                  .openAppDataDir()
                  .catch((err) => onToast(`打开目录失败: ${String(err)}`, "error"))
              }
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
            >
              <FolderOpen className="h-3.5 w-3.5 text-emerald-500" />
              打开数据目录
            </button>
            <button
              type="button"
              data-testid="settings-clear-token-cache-btn"
              disabled={clearingCache || rebuildingTelemetry}
              onClick={async () => {
                setClearingCache(true);
                try {
                  const removed = await api.clearTokenUsageCache();
                  clearAllPageCaches();
                  const [nextStats, nextTele] = await Promise.all([
                    api.getTokenCacheStats().catch(() => null),
                    api.getTelemetryStatus().catch(() => null),
                  ]);
                  setCacheStats(nextStats);
                  setTelemetryStatus(nextTele);
                  onToast(
                    removed > 0
                      ? `已清空 ${removed} 条本地遥测与 Token 缓存，下次访问复盘/热力图将自动重建`
                      : "本地遥测与 Token 缓存已是空的",
                    "success"
                  );
                } catch (err) {
                  onToast(`清空缓存失败: ${String(err)}`, "error");
                } finally {
                  setClearingCache(false);
                }
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2 text-xs font-medium text-[var(--text-secondary)] hover:border-rose-500/35 hover:text-rose-600 disabled:opacity-50 dark:hover:text-rose-400"
            >
              <Trash2 className="h-3.5 w-3.5" />
              {clearingCache ? "清空中..." : "清空遥测与缓存"}
            </button>
          </div>
        </section>
        )}
      </div>
    </div>
  );
}
