import {
  BookOpen,
  Copy,
  FileText,
  Layers,
  Loader2,
  Play,
  RefreshCw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  getCachedCliToolboxOverview,
  setCachedCliToolboxOverview,
} from "../lib/pageCache";
import { api, copyTextToClipboard } from "../api";
import {
  engineDisplayName,
  getEnabledEngines,
  launchEngineWithPrompt,
  resolveEffectiveEngine,
} from "../lib/aiEngine";
import {
  buildCreateCliSkillPrompt,
  buildCreateCompanionCliPrompt,
  buildSyncCliSkillPrompt,
} from "../lib/cliPrompts";
import {
  buildArmoryCards,
  type CliArmoryCard,
} from "../lib/cliWorkbenchUtils";
import {
  projectTitle,
  type AppSettings,
  type CliDiscoveryCandidate,
  type CliToolboxOverview,
  type CompanionCliConfig,
  type DiscoveredLocalBinEntry,
  type ProjectCliEntry,
  type ProjectView,
  type ThirdPartyCliSkillEntry,
} from "../types";
import { CliArmoryTab } from "./cli/CliArmoryTab";
import {
  CliMaintenanceDrawer,
  type CliBindingFormState,
} from "./cli/CliMaintenanceDrawer";
import { CliMaturityTab } from "./cli/CliMaturityTab";
import { CliRunnerTab } from "./cli/CliRunnerTab";

type CliWorkbenchTab = "armory" | "runner" | "maturity";

export function CliToolboxPane({
  projects,
  settings,
  onOpenProject,
  onProjectUpdated,
  onSettingsSaved,
  onBadgeStatsChange,
  onToast,
}: {
  projects: ProjectView[];
  settings: AppSettings;
  onOpenProject?: (projectId: string) => void;
  onProjectUpdated?: (projectId: string) => void;
  onSettingsSaved?: (next: AppSettings) => void;
  onBadgeStatsChange?: (stats: { boundCount: number; alertCount: number }) => void;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void }
  ) => void;
}) {
  const initialOverview = getCachedCliToolboxOverview();
  const [overview, setOverview] = useState<CliToolboxOverview | null>(initialOverview);
  const [loading, setLoading] = useState(!initialOverview);
  const [probing, setProbing] = useState(false);
  const [activeTab, setActiveTab] = useState<CliWorkbenchTab>(() => {
    try {
      const v = window.sessionStorage.getItem("ai-pm-cli-tab-v1");
      if (v === "armory" || v === "runner" || v === "maturity") return v;
    } catch {
      // ignore storage errors
    }
    return "armory";
  });

  useEffect(() => {
    try {
      window.sessionStorage.setItem("ai-pm-cli-tab-v1", activeTab);
    } catch {
      // ignore storage errors
    }
  }, [activeTab]);
  const [search, setSearch] = useState("");
  const [runnerCommand, setRunnerCommand] = useState("");
  const [runnerCwd, setRunnerCwd] = useState<string | null>(null);
  const [maintenanceOpen, setMaintenanceOpen] = useState(false);

  // Action states
  const [syncingSkill, setSyncingSkill] = useState<string | null>(null);
  const [syncingAll, setSyncingAll] = useState(false);
  const [claimingAll, setClaimingAll] = useState(false);
  const [claimingId, setClaimingId] = useState<string | null>(null);
  const [batchReinstalling, setBatchReinstalling] = useState(false);
  const [bindingForm, setBindingForm] = useState<CliBindingFormState | null>(null);
  const [savingBind, setSavingBind] = useState(false);

  // Dual-tab --help & SKILL.md preview modal
  const [previewModal, setPreviewModal] = useState<{
    command: string;
    activeTab: "help" | "skill";
    skillName?: string | null;
    skillPath?: string | null;
    projectId?: string | null;
    canProbeHelp: boolean;
    helpLoading: boolean;
    helpOutput: string;
    helpError: string | null;
    skillLoading: boolean;
    skillOutput: string;
    skillError: string | null;
  } | null>(null);

  const loadOverview = useCallback(
    async (probeVersions = false) => {
      if (probeVersions) setProbing(true);
      else setLoading(true);
      try {
        const res = await api.getCliToolboxOverview(probeVersions);
        setOverview(res);
        setCachedCliToolboxOverview(res);
        const alertCount = res.projectClis.filter(
          (c) => c.status === "stale" || c.status === "missing"
        ).length;
        onBadgeStatsChange?.({
          boundCount: res.projectClis.length,
          alertCount,
        });
      } catch (err) {
        onToast(`加载 CLI 工具箱失败: ${String(err)}`, "error");
      } finally {
        setLoading(false);
        setProbing(false);
      }
    },
    [onBadgeStatsChange, onToast]
  );

  useEffect(() => {
    void loadOverview(false);
  }, [loadOverview]);

  useEffect(() => {
    if (!previewModal) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPreviewModal(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [previewModal]);

  const projectById = useMemo(() => {
    const m = new Map<string, ProjectView>();
    for (const p of projects) m.set(p.id, p);
    return m;
  }, [projects]);

  const bindableProjects = useMemo(
    () =>
      [...projects]
        .filter((p) => !p.isMissing && p.stage !== "archived")
        .sort((a, b) => projectTitle(a).localeCompare(projectTitle(b))),
    [projects]
  );

  const ignoredCmdSet = useMemo(
    () =>
      new Set(
        (settings.ignoredCliCommands ?? [])
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      ),
    [settings.ignoredCliCommands]
  );

  const enabledEngines = useMemo(() => getEnabledEngines(settings), [settings]);

  const armoryCards = useMemo(
    () => buildArmoryCards(overview, ignoredCmdSet, enabledEngines),
    [overview, ignoredCmdSet, enabledEngines]
  );

  const discoveryCandidates = useMemo(
    () => overview?.discoveryCandidates ?? [],
    [overview]
  );

  const visibleUnboundBins = useMemo(
    () =>
      (overview?.unboundCustomBins ?? []).filter(
        (b) => !ignoredCmdSet.has(b.command.toLowerCase())
      ),
    [overview, ignoredCmdSet]
  );

  const hiddenUnboundBins = useMemo(
    () =>
      (overview?.unboundCustomBins ?? []).filter((b) =>
        ignoredCmdSet.has(b.command.toLowerCase())
      ),
    [overview, ignoredCmdSet]
  );

  const unavailableThirdParty = useMemo(
    () => (overview?.thirdPartyCliSkills ?? []).filter((s) => !s.available),
    [overview]
  );

  const reinstallableAttentionItems = useMemo(
    () =>
      (overview?.projectClis ?? []).filter(
        (c) =>
          (c.status === "stale" || c.status === "missing") &&
          Boolean(c.config.installCommand?.trim())
      ),
    [overview]
  );

  const maturityAttentionCount = useMemo(() => {
    const staleOrMissing = (overview?.projectClis ?? []).filter(
      (c) => c.status === "stale" || c.status === "missing"
    ).length;
    return staleOrMissing + discoveryCandidates.length;
  }, [overview, discoveryCandidates]);

  const unsyncedSkillCount = useMemo(
    () => armoryCards.filter((c) => c.missingEngines.length > 0).length,
    [armoryCards]
  );

  const handleCopyCommand = (cmd: string, label = `已复制命令：${cmd}`) => {
    copyTextToClipboard(cmd)
      .then(() => onToast(label, "success"))
      .catch(() => onToast("复制失败", "error"));
  };

  const openPreviewModal = (opts: {
    command: string;
    initialTab?: "help" | "skill";
    skillName?: string | null;
    skillPath?: string | null;
    projectId?: string | null;
    canProbeHelp?: boolean;
  }) => {
    const canProbeHelp = opts.canProbeHelp ?? true;
    const initialTab: "help" | "skill" =
      opts.initialTab === "skill" && opts.skillPath
        ? "skill"
        : canProbeHelp
        ? "help"
        : opts.skillPath
        ? "skill"
        : "help";

    setPreviewModal({
      command: opts.command,
      activeTab: initialTab,
      skillName: opts.skillName,
      skillPath: opts.skillPath,
      projectId: opts.projectId,
      canProbeHelp,
      helpLoading: canProbeHelp,
      helpOutput: "",
      helpError: null,
      skillLoading: Boolean(opts.skillPath),
      skillOutput: "",
      skillError: null,
    });

    if (canProbeHelp) {
      api
        .probeCliHelp(opts.command)
        .then((output) => {
          setPreviewModal((cur) =>
            cur && cur.command === opts.command
              ? { ...cur, helpLoading: false, helpOutput: output, helpError: null }
              : cur
          );
        })
        .catch((err) => {
          setPreviewModal((cur) =>
            cur && cur.command === opts.command
              ? { ...cur, helpLoading: false, helpOutput: "", helpError: String(err) }
              : cur
          );
        });
    }

    if (opts.skillPath) {
      const sp = opts.skillPath;
      api
        .readCliSkillDoc(sp)
        .then((content) => {
          setPreviewModal((cur) =>
            cur && cur.skillPath === sp
              ? { ...cur, skillLoading: false, skillOutput: content, skillError: null }
              : cur
          );
        })
        .catch((err) => {
          setPreviewModal((cur) =>
            cur && cur.skillPath === sp
              ? { ...cur, skillLoading: false, skillOutput: "", skillError: String(err) }
              : cur
          );
        });
    }
  };

  const handleSyncSkill = async (skillName: string, missingEngines: string[]) => {
    setSyncingSkill(skillName);
    try {
      const rep = await api.syncCliSkillToEngines(skillName, missingEngines);
      onToast(rep.message, rep.errors.length > 0 ? "error" : "success");
      await loadOverview(Boolean(overview?.probedVersions));
    } catch (err) {
      onToast(`同步 Skill 失败: ${String(err)}`, "error");
    } finally {
      setSyncingSkill(null);
    }
  };

  const handleSyncAllMissingSkills = async (
    targets: { skillName: string; missingEngines: string[] }[]
  ) => {
    setSyncingAll(true);
    let ok = 0;
    let errCount = 0;
    for (const t of targets) {
      try {
        const rep = await api.syncCliSkillToEngines(t.skillName, t.missingEngines);
        if (rep.errors.length > 0) errCount += 1;
        else ok += 1;
      } catch {
        errCount += 1;
      }
    }
    setSyncingAll(false);
    onToast(
      errCount === 0
        ? `已将 ${ok} 个 CLI 的配套 Skill 同步到全部缺失引擎`
        : `批量同步完成：成功 ${ok}，失败 ${errCount}`,
      errCount === 0 ? "success" : "error"
    );
    await loadOverview(Boolean(overview?.probedVersions));
  };

  const handleSaveBinding = async () => {
    if (!bindingForm) return;
    const pid = bindingForm.projectId.trim();
    const cmd = bindingForm.command.trim();
    if (!pid || !cmd) {
      onToast("请选择目标项目并填写命令名", "error");
      return;
    }
    setSavingBind(true);
    try {
      const cfg: CompanionCliConfig = {
        command: cmd,
        installCommand: bindingForm.installCommand.trim() || null,
        skillName: bindingForm.skillName.trim() || null,
        versionArgs: bindingForm.versionArgs.trim() || null,
      };
      await api.setProjectCompanionCli(pid, cfg);
      onProjectUpdated?.(pid);
      setBindingForm(null);
      onToast(`已保存伴生 CLI 绑定：${cmd}`, "success");
      await loadOverview(Boolean(overview?.probedVersions));
    } catch (err) {
      onToast(`保存绑定失败: ${String(err)}`, "error");
    } finally {
      setSavingBind(false);
    }
  };

  const handleUnbind = async (item: ProjectCliEntry) => {
    try {
      await api.setProjectCompanionCli(item.projectId, null);
      onProjectUpdated?.(item.projectId);
      onToast(`已解除「${item.projectName}」与 ${item.config.command} 的绑定`, "info");
      await loadOverview(Boolean(overview?.probedVersions));
    } catch (err) {
      onToast(`解除绑定失败: ${String(err)}`, "error");
    }
  };

  const handleReinstall = async (item: ProjectCliEntry) => {
    const cmd = item.config.installCommand?.trim();
    if (!cmd) {
      onToast("尚未配置重装命令，请在右侧抽屉中填写安装命令", "info");
      setBindingForm({
        mode: "edit",
        projectId: item.projectId,
        command: item.config.command,
        installCommand: "",
        skillName: item.config.skillName ?? "",
        versionArgs: item.config.versionArgs ?? "",
      });
      setMaintenanceOpen(true);
      return;
    }
    try {
      await api.runCommandInTerminal(item.projectId, cmd);
      onToast(
        `已在「${item.projectName}」目录打开终端执行重装，完成后点「实测版本」刷新`,
        "success"
      );
    } catch (err) {
      onToast(`启动重装终端失败: ${String(err)}`, "error");
    }
  };

  const handleBatchReinstall = async () => {
    if (reinstallableAttentionItems.length === 0) return;
    setBatchReinstalling(true);
    try {
      await api.batchReinstallCompanionClis(
        reinstallableAttentionItems.map((i) => i.projectId)
      );
      onToast(
        `已启动 ${reinstallableAttentionItems.length} 个伴生 CLI 的串行重装，可在右下角任务抽屉查看实时日志`,
        "success"
      );
    } catch (err) {
      onToast(`启动批量重装失败: ${String(err)}`, "error");
    } finally {
      setBatchReinstalling(false);
    }
  };

  const handleClaimCandidate = async (cand: CliDiscoveryCandidate) => {
    setClaimingId(cand.projectId);
    try {
      await api.setProjectCompanionCli(cand.projectId, {
        command: cand.command,
        installCommand: cand.installCommand,
        skillName: cand.skillName,
        versionArgs: null,
      });
      onProjectUpdated?.(cand.projectId);
      onToast(`已认领「${cand.projectName}」的伴生 CLI：${cand.command}`, "success");
      await loadOverview(Boolean(overview?.probedVersions));
    } catch (err) {
      onToast(`认领失败: ${String(err)}`, "error");
    } finally {
      setClaimingId(null);
    }
  };

  const handleClaimAllCandidates = async () => {
    if (discoveryCandidates.length === 0) return;
    setClaimingAll(true);
    let ok = 0;
    let fail = 0;
    for (const cand of discoveryCandidates) {
      try {
        await api.setProjectCompanionCli(cand.projectId, {
          command: cand.command,
          installCommand: cand.installCommand,
          skillName: cand.skillName,
          versionArgs: null,
        });
        onProjectUpdated?.(cand.projectId);
        ok += 1;
      } catch {
        fail += 1;
      }
    }
    setClaimingAll(false);
    onToast(
      fail === 0
        ? `已一键认领 ${ok} 个项目伴生 CLI`
        : `认领完成：成功 ${ok}，失败 ${fail}`,
      fail === 0 ? "success" : "error"
    );
    await loadOverview(Boolean(overview?.probedVersions));
  };

  const handleToggleIgnoreUnbound = async (command: string, hide: boolean) => {
    const key = command.trim().toLowerCase();
    const prev = settings.ignoredCliCommands ?? [];
    const next = hide
      ? Array.from(new Set([...prev.map((s) => s.trim().toLowerCase()), key]))
      : prev.filter((s) => s.trim().toLowerCase() !== key);
    try {
      const saved = await api.saveSettings({
        ...settings,
        ignoredCliCommands: next,
      });
      onSettingsSaved?.(saved);
      onToast(
        hide ? `已隐藏工具「${command}」` : `已恢复显示「${command}」`,
        "info"
      );
    } catch (err) {
      onToast(`保存隐藏列表失败: ${String(err)}`, "error");
    }
  };

  const handleDispatchCreateSkill = async (item: ProjectCliEntry) => {
    const proj = projectById.get(item.projectId);
    if (!proj) return;
    const engine = resolveEffectiveEngine(proj, settings);
    const prompt = buildCreateCliSkillPrompt(
      proj,
      item.config.command,
      item.config.skillName
    );
    try {
      await launchEngineWithPrompt(
        engine,
        proj.path,
        prompt,
        `为 ${item.config.command} 补充配套 Skill`
      );
      onToast(
        `已派发给 ${engineDisplayName(engine)} 编写 ${item.config.command} 配套 Skill`,
        "success"
      );
    } catch (err) {
      onToast(`派发失败: ${String(err)}`, "error");
    }
  };

  const handleDispatchSyncSkill = async (
    projectId: string,
    command: string,
    skillPath: string
  ) => {
    const proj = projectById.get(projectId);
    if (!proj) return;
    const engine = resolveEffectiveEngine(proj, settings);
    const prompt = buildSyncCliSkillPrompt(proj, command, skillPath);
    try {
      await launchEngineWithPrompt(
        engine,
        proj.path,
        prompt,
        `同步更新 ${command} 配套 SKILL.md`
      );
      onToast(
        `已派发给 ${engineDisplayName(engine)} 同步核对 ${command} 的 SKILL.md`,
        "success"
      );
    } catch (err) {
      onToast(`派发失败: ${String(err)}`, "error");
    }
  };

  const handleDispatchIncubateCli = async (projectId: string) => {
    const proj = projectById.get(projectId);
    if (!proj) return;
    const engine = resolveEffectiveEngine(proj, settings);
    const prompt = buildCreateCompanionCliPrompt(proj);
    try {
      await launchEngineWithPrompt(
        engine,
        proj.path,
        prompt,
        `为 ${projectTitle(proj)} 孵化伴生 CLI`
      );
      onToast(
        `已派发给 ${engineDisplayName(engine)} 为「${projectTitle(proj)}」设计伴生 CLI`,
        "success"
      );
    } catch (err) {
      onToast(`派发失败: ${String(err)}`, "error");
    }
  };

  const openBindDrawerWith = (
    command: string,
    skillName?: string | null,
    projectId?: string,
    installCommand?: string | null
  ) => {
    const guessProj =
      projectId ||
      (
        bindableProjects.find(
          (p) =>
            projectTitle(p).toLowerCase().includes(command.toLowerCase()) ||
            p.folderName.toLowerCase().includes(command.toLowerCase())
        ) ?? bindableProjects[0]
      )?.id ||
      "";
    setBindingForm({
      mode: "bind",
      projectId: guessProj,
      command,
      installCommand: installCommand ?? "",
      skillName: skillName ?? "",
      versionArgs: "",
    });
    setMaintenanceOpen(true);
  };

  return (
    <div
      data-testid="cli-toolbox-pane"
      className="flex h-full flex-col overflow-hidden"
    >
      {/* Sticky Top Header */}
      <div className="pm-glass shrink-0 border-b border-[var(--border-hairline)] px-6 py-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="flex items-center gap-2 text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">
              <Terminal className="h-4 w-4 text-[var(--accent)]" />
              CLI 工具箱
            </h1>
            <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
              AI 武器库与跨引擎 Skill 分发 · 免黑框可视化命令试跑 · 伴生 CLI 5 维质量门禁
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="cli-open-maintenance-btn"
              onClick={() => setMaintenanceOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              安装源与维护
              {visibleUnboundBins.length > 0 && (
                <span className="rounded-full bg-[var(--surface-subtle)] px-1.5 font-mono text-[10px] text-[var(--text-muted)]">
                  {visibleUnboundBins.length}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => void loadOverview(false)}
              disabled={loading || probing}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              刷新
            </button>
            <button
              type="button"
              data-testid="cli-toolbox-probe-btn"
              onClick={() => void loadOverview(true)}
              disabled={loading || probing}
              className="pm-btn-primary inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-medium disabled:opacity-50"
            >
              {probing ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              {probing ? "实测版本中…" : "实测版本"}
            </button>
          </div>
        </div>

        {/* 3 Focused Tabs + Search */}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2.5">
          <div className="inline-flex flex-wrap items-center gap-1 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1 text-xs">
            {(
              [
                {
                  id: "armory" as const,
                  label: "AI 武器库",
                  icon: Layers,
                  badge: armoryCards.length,
                  warn: unsyncedSkillCount > 0,
                },
                {
                  id: "runner" as const,
                  label: "命令工作台",
                  icon: Terminal,
                  badge: undefined,
                  warn: false,
                },
                {
                  id: "maturity" as const,
                  label: "研发与质量门禁",
                  icon: ShieldCheck,
                  badge:
                    maturityAttentionCount > 0
                      ? maturityAttentionCount
                      : overview?.projectClis.length,
                  warn: maturityAttentionCount > 0,
                },
              ] as const
            ).map((t) => {
              const Icon = t.icon;
              const active = activeTab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  data-testid={`cli-tab-${t.id}`}
                  onClick={() => setActiveTab(t.id)}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition ${
                    active
                      ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs ring-1 ring-[var(--border-hairline)]"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Icon
                    className={`h-3.5 w-3.5 ${
                      active ? "text-sky-500" : "opacity-75"
                    }`}
                  />
                  <span>{t.label}</span>
                  {t.badge !== undefined && (
                    <span
                      className={`rounded-full px-1.5 font-mono text-[10px] ${
                        t.warn
                          ? "bg-amber-500/20 text-amber-700 dark:text-amber-300"
                          : "bg-[var(--surface-subtle)] text-[var(--text-muted)]"
                      }`}
                    >
                      {t.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {activeTab !== "runner" && (
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                data-search-input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索命令、能力、项目..."
                className="w-56 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] py-1.5 pr-6 pl-8 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-sky-500"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  className="absolute top-1/2 right-2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Main Scrollable Content */}
      <div className="flex-1 overflow-y-auto p-6">
        {loading && !overview ? (
          <div className="flex items-center justify-center gap-2 py-16 text-xs text-[var(--text-muted)]">
            <Loader2 className="h-4 w-4 animate-spin text-sky-500" />
            正在扫描本机 CLI 武器库与引擎可见性…
          </div>
        ) : activeTab === "armory" ? (
          <CliArmoryTab
            cards={armoryCards}
            projects={projects}
            settings={settings}
            search={search}
            syncingSkill={syncingSkill}
            syncingAll={syncingAll}
            onSyncSkill={(sn, missing) => void handleSyncSkill(sn, missing)}
            onSyncAllMissingSkills={(targets) =>
              void handleSyncAllMissingSkills(targets)
            }
            onRunInWorkbench={(cmd, defaultCwd) => {
              setRunnerCommand(cmd);
              setRunnerCwd(defaultCwd ?? null);
              setActiveTab("runner");
            }}
            onOpenManual={(card: CliArmoryCard, initialTab) =>
              openPreviewModal({
                command: card.command,
                initialTab,
                skillName: card.skillName,
                skillPath: card.skillPath,
                projectId: card.projectId,
                canProbeHelp: card.available,
              })
            }
            onCopyCommand={(cmd) => handleCopyCommand(cmd)}
            onOpenProject={onOpenProject}
            onReinstallProjectCli={(card) => {
              if (card.projectEntry) void handleReinstall(card.projectEntry);
            }}
            onBindCardToProject={(card) =>
              openBindDrawerWith(card.command, card.skillName)
            }
            onSwitchToMaturity={() => setActiveTab("maturity")}
            onOpenMaintenance={() => setMaintenanceOpen(true)}
            onToast={onToast}
          />
        ) : activeTab === "runner" ? (
          <CliRunnerTab
            cards={armoryCards}
            settings={settings}
            selectedCommand={runnerCommand}
            initialCwd={runnerCwd}
            onSelectCommand={(cmd) => setRunnerCommand(cmd)}
            onSettingsSaved={onSettingsSaved}
            onToast={onToast}
          />
        ) : (
          <CliMaturityTab
            projectClis={overview?.projectClis ?? []}
            discoveryCandidates={discoveryCandidates}
            projects={projects}
            search={search}
            claimingAll={claimingAll}
            claimingId={claimingId}
            syncingSkill={syncingSkill}
            batchReinstalling={batchReinstalling}
            reinstallableCount={reinstallableAttentionItems.length}
            onClaimCandidate={(c) => void handleClaimCandidate(c)}
            onClaimAllCandidates={() => void handleClaimAllCandidates()}
            onEditCandidateBeforeClaim={(c) =>
              openBindDrawerWith(
                c.command,
                c.skillName,
                c.projectId,
                c.installCommand
              )
            }
            onBatchReinstall={() => void handleBatchReinstall()}
            onReinstall={(item) => void handleReinstall(item)}
            onSyncSkill={(sn, missing) => void handleSyncSkill(sn, missing)}
            onDispatchCreateSkill={(item) => void handleDispatchCreateSkill(item)}
            onDispatchSyncSkill={(pid, cmd, sp) =>
              void handleDispatchSyncSkill(pid, cmd, sp)
            }
            onDispatchIncubateCli={(pid) => void handleDispatchIncubateCli(pid)}
            onEditBound={(item) => {
              setBindingForm({
                mode: "edit",
                projectId: item.projectId,
                command: item.config.command,
                installCommand: item.config.installCommand ?? "",
                skillName: item.config.skillName ?? "",
                versionArgs: item.config.versionArgs ?? "",
              });
              setMaintenanceOpen(true);
            }}
            onUnbind={(item) => void handleUnbind(item)}
            onOpenProject={onOpenProject}
            onOpenManual={(item) =>
              openPreviewModal({
                command: item.config.command,
                initialTab: item.skillPath ? "skill" : "help",
                skillName: item.skillName ?? item.config.skillName,
                skillPath: item.skillPath,
                projectId: item.projectId,
                canProbeHelp: item.status !== "missing",
              })
            }
          />
        )}
      </div>

      {/* Maintenance & Sources Slide-Over Drawer */}
      <CliMaintenanceDrawer
        open={maintenanceOpen}
        overview={overview}
        bindableProjects={bindableProjects}
        visibleUnboundBins={visibleUnboundBins}
        hiddenUnboundBins={hiddenUnboundBins}
        unavailableThirdParty={unavailableThirdParty}
        bindingForm={bindingForm}
        savingBind={savingBind}
        onClose={() => setMaintenanceOpen(false)}
        onSetBindingForm={setBindingForm}
        onSaveBinding={() => void handleSaveBinding()}
        onBindUnbound={(bin: DiscoveredLocalBinEntry) =>
          openBindDrawerWith(bin.command, bin.matchedSkillName)
        }
        onBindThirdParty={(tp: ThirdPartyCliSkillEntry) =>
          openBindDrawerWith(tp.inferredCommand, tp.skillName)
        }
        onToggleIgnore={(cmd, hide) => void handleToggleIgnoreUnbound(cmd, hide)}
        onCopyCommand={(cmd) => handleCopyCommand(cmd)}
        onOpenHelp={(cmd, sn, sp) =>
          openPreviewModal({
            command: cmd,
            initialTab: "help",
            skillName: sn,
            skillPath: sp,
            canProbeHelp: true,
          })
        }
        onOpenSkillDoc={(tp) =>
          openPreviewModal({
            command: tp.inferredCommand,
            initialTab: "skill",
            skillName: tp.skillName,
            skillPath: tp.skillPath,
            canProbeHelp: tp.available,
          })
        }
        onToast={onToast}
      />

      {/* Dual-tab --help & SKILL.md Preview Modal */}
      {previewModal && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
          onClick={() => setPreviewModal(null)}
        >
          <div
            data-testid="cli-help-modal"
            className="flex max-h-[84vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] px-5 py-3">
              <div className="flex items-center gap-3">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                  <Terminal className="h-4 w-4 text-sky-500" />
                  <code className="font-mono">{previewModal.command}</code>
                </div>
                <div className="inline-flex items-center gap-0.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px]">
                  {previewModal.canProbeHelp && (
                    <button
                      type="button"
                      onClick={() =>
                        setPreviewModal((cur) =>
                          cur ? { ...cur, activeTab: "help" } : cur
                        )
                      }
                      className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
                        previewModal.activeTab === "help"
                          ? "bg-[var(--surface-panel)] text-sky-600 shadow-2xs dark:text-sky-400"
                          : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      <BookOpen className="h-3 w-3" />
                      --help 实时输出
                    </button>
                  )}
                  {previewModal.skillPath && (
                    <button
                      type="button"
                      onClick={() =>
                        setPreviewModal((cur) =>
                          cur ? { ...cur, activeTab: "skill" } : cur
                        )
                      }
                      className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
                        previewModal.activeTab === "skill"
                          ? "bg-[var(--surface-panel)] text-indigo-600 shadow-2xs dark:text-indigo-400"
                          : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      <FileText className="h-3 w-3" />
                      配套 SKILL.md
                    </button>
                  )}
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                {previewModal.activeTab === "skill" &&
                  previewModal.projectId &&
                  previewModal.skillPath && (
                    <button
                      type="button"
                      onClick={() =>
                        void handleDispatchSyncSkill(
                          previewModal.projectId!,
                          previewModal.command,
                          previewModal.skillPath!
                        )
                      }
                      className="inline-flex items-center gap-1 rounded-md border border-indigo-500/35 bg-indigo-500/10 px-2 py-1 text-[11px] font-medium text-indigo-700 hover:bg-indigo-500/20 dark:text-indigo-300"
                    >
                      <Sparkles className="h-3 w-3" />
                      让 AI 同步更新
                    </button>
                  )}
                {(previewModal.activeTab === "help"
                  ? previewModal.helpOutput
                  : previewModal.skillOutput) && (
                  <button
                    type="button"
                    onClick={() =>
                      handleCopyCommand(
                        previewModal.activeTab === "help"
                          ? previewModal.helpOutput
                          : previewModal.skillOutput,
                        previewModal.activeTab === "help"
                          ? "已复制 --help 输出"
                          : "已复制 SKILL.md 原文"
                      )
                    }
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                  >
                    <Copy className="h-3 w-3" />
                    复制内容
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setPreviewModal(null)}
                  className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
            </div>
            {previewModal.activeTab === "skill" && previewModal.skillPath && (
              <div className="border-b border-[var(--border-hairline)] bg-[var(--surface-base)]/60 px-5 py-1.5 font-mono text-[10.5px] text-[var(--text-muted)]">
                {previewModal.skillPath}
              </div>
            )}
            <div className="min-h-0 flex-1 overflow-auto p-4">
              {previewModal.activeTab === "help" ? (
                previewModal.helpLoading ? (
                  <div className="flex items-center justify-center gap-2 py-12 text-xs text-[var(--text-muted)]">
                    <Loader2 className="h-4 w-4 animate-spin text-sky-500" />
                    正在执行 {previewModal.command} --help…
                  </div>
                ) : previewModal.helpError ? (
                  <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-700 dark:text-rose-300">
                    {previewModal.helpError}
                  </div>
                ) : (
                  <pre className="whitespace-pre-wrap break-words font-mono text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                    {previewModal.helpOutput}
                  </pre>
                )
              ) : previewModal.skillLoading ? (
                <div className="flex items-center justify-center gap-2 py-12 text-xs text-[var(--text-muted)]">
                  <Loader2 className="h-4 w-4 animate-spin text-indigo-500" />
                  正在读取 SKILL.md…
                </div>
              ) : previewModal.skillError ? (
                <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-700 dark:text-rose-300">
                  {previewModal.skillError}
                </div>
              ) : (
                <pre className="whitespace-pre-wrap break-words font-mono text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                  {previewModal.skillOutput}
                </pre>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
