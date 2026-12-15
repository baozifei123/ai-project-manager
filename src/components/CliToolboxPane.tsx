import {
  AlertTriangle,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  FileText,
  FolderOpen,
  Link2,
  Loader2,
  Play,
  RefreshCw,
  Search,
  ShieldAlert,
  Sparkles,
  Terminal,
  Trash2,
  Wand2,
  Wrench,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, copyTextToClipboard } from "../api";
import {
  engineDisplayName,
  launchEngineWithPrompt,
  resolveEffectiveEngine,
} from "../lib/aiEngine";
import {
  buildCreateCliSkillPrompt,
  buildCreateCompanionCliPrompt,
  buildSyncCliSkillPrompt,
} from "../lib/cliPrompts";
import { formatLag, formatRelativeTime } from "../lib/promptBundle";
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

type CliFilterTab = "all" | "attention" | "bound" | "unbound" | "third_party";

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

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
  const [overview, setOverview] = useState<CliToolboxOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [probing, setProbing] = useState(false);
  const [claimingAll, setClaimingAll] = useState(false);
  const [claimingId, setClaimingId] = useState<string | null>(null);
  const [batchReinstalling, setBatchReinstalling] = useState(false);
  const [showSystemBins, setShowSystemBins] = useState(false);
  const [showIgnoredBins, setShowIgnoredBins] = useState(false);
  const [filterTab, setFilterTab] = useState<CliFilterTab>("all");
  const [search, setSearch] = useState("");
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);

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

  // Bind / edit form state
  const [bindingForm, setBindingForm] = useState<{
    mode: "bind" | "edit";
    projectId: string;
    command: string;
    installCommand: string;
    skillName: string;
    versionArgs: string;
  } | null>(null);
  const [savingBind, setSavingBind] = useState(false);

  const loadOverview = useCallback(
    async (probeVersions = false) => {
      if (probeVersions) setProbing(true);
      else setLoading(true);
      try {
        const res = await api.getCliToolboxOverview(probeVersions);
        setOverview(res);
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

  const staleCount = useMemo(
    () => (overview?.projectClis ?? []).filter((c) => c.status === "stale").length,
    [overview]
  );
  const missingCount = useMemo(
    () => (overview?.projectClis ?? []).filter((c) => c.status === "missing").length,
    [overview]
  );
  const attentionCount = staleCount + missingCount;

  const reinstallableAttentionItems = useMemo(
    () =>
      (overview?.projectClis ?? []).filter(
        (c) =>
          (c.status === "stale" || c.status === "missing") &&
          Boolean(c.config.installCommand?.trim())
      ),
    [overview]
  );

  const discoveryCandidates = useMemo(
    () => overview?.discoveryCandidates ?? [],
    [overview]
  );

  const q = search.trim().toLowerCase();

  const filteredProjectClis = useMemo(() => {
    const list = overview?.projectClis ?? [];
    return list.filter((item) => {
      if (
        filterTab === "attention" &&
        item.status !== "stale" &&
        item.status !== "missing" &&
        item.skillFound
      ) {
        return false;
      }
      if (!q) return true;
      return (
        item.config.command.toLowerCase().includes(q) ||
        item.projectName.toLowerCase().includes(q) ||
        (item.binaryPath ?? "").toLowerCase().includes(q) ||
        (item.config.skillName ?? "").toLowerCase().includes(q) ||
        (item.version ?? "").toLowerCase().includes(q)
      );
    });
  }, [overview, filterTab, q]);

  const visibleUnboundBins = useMemo(() => {
    const list = (overview?.unboundCustomBins ?? []).filter(
      (b) => !ignoredCmdSet.has(b.command.toLowerCase())
    );
    if (!q) return list;
    return list.filter(
      (b) =>
        b.command.toLowerCase().includes(q) ||
        b.name.toLowerCase().includes(q) ||
        (b.matchedSkillName ?? "").toLowerCase().includes(q)
    );
  }, [overview, ignoredCmdSet, q]);

  const hiddenUnboundBins = useMemo(
    () =>
      (overview?.unboundCustomBins ?? []).filter((b) =>
        ignoredCmdSet.has(b.command.toLowerCase())
      ),
    [overview, ignoredCmdSet]
  );

  const filteredThirdParty = useMemo(() => {
    const list = overview?.thirdPartyCliSkills ?? [];
    if (!q) return list;
    return list.filter(
      (s) =>
        s.skillName.toLowerCase().includes(q) ||
        s.inferredCommand.toLowerCase().includes(q)
    );
  }, [overview, q]);

  const showBoundSection =
    filterTab === "all" || filterTab === "bound" || filterTab === "attention";
  const showUnboundSection = filterTab === "all" || filterTab === "unbound";
  const showThirdPartySection =
    filterTab === "all" || filterTab === "third_party";

  const handleCopyCommand = (cmd: string, label = `已复制命令：${cmd}`) => {
    copyTextToClipboard(cmd)
      .then(() => {
        setCopiedCmd(cmd);
        onToast(label, "success");
        window.setTimeout(() => {
          setCopiedCmd((cur) => (cur === cmd ? null : cur));
        }, 1400);
      })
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

  const handleToggleIgnoreUnbound = async (command: string, hide: boolean) => {
    const key = command.trim().toLowerCase();
    const prev = settings.ignoredCliCommands ?? [];
    const next = hide
      ? Array.from(new Set([...prev.map((s) => s.trim().toLowerCase()), key]))
      : prev.filter((s) => s.trim().toLowerCase() !== key);
    const updatedSettings: AppSettings = {
      ...settings,
      ignoredCliCommands: next,
    };
    try {
      const saved = await api.saveSettings(updatedSettings);
      onSettingsSaved?.(saved);
      onToast(
        hide ? `已隐藏待归属工具「${command}」（可随时恢复）` : `已恢复显示「${command}」`,
        "info"
      );
    } catch (err) {
      onToast(`保存隐藏列表失败: ${String(err)}`, "error");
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

  const openBindForUnbound = (bin: DiscoveredLocalBinEntry) => {
    const guessProj =
      bindableProjects.find(
        (p) =>
          projectTitle(p).toLowerCase().includes(bin.command.toLowerCase()) ||
          p.folderName.toLowerCase().includes(bin.command.toLowerCase())
      ) ?? bindableProjects[0];
    setBindingForm({
      mode: "bind",
      projectId: guessProj?.id ?? "",
      command: bin.command,
      installCommand: "",
      skillName: bin.matchedSkillName ?? "",
      versionArgs: "",
    });
  };

  const openBindForThirdParty = (tp: ThirdPartyCliSkillEntry) => {
    const guessProj =
      bindableProjects.find(
        (p) =>
          projectTitle(p).toLowerCase().includes(tp.inferredCommand.toLowerCase()) ||
          p.folderName.toLowerCase().includes(tp.inferredCommand.toLowerCase())
      ) ?? bindableProjects[0];
    setBindingForm({
      mode: "bind",
      projectId: guessProj?.id ?? "",
      command: tp.inferredCommand,
      installCommand: "",
      skillName: tp.skillName,
      versionArgs: "",
    });
  };

  const openBindForCandidate = (cand: CliDiscoveryCandidate) => {
    setBindingForm({
      mode: "bind",
      projectId: cand.projectId,
      command: cand.command,
      installCommand: cand.installCommand ?? "",
      skillName: cand.skillName ?? "",
      versionArgs: "",
    });
  };

  const openEditForBound = (item: ProjectCliEntry) => {
    setBindingForm({
      mode: "edit",
      projectId: item.projectId,
      command: item.config.command,
      installCommand: item.config.installCommand ?? "",
      skillName: item.config.skillName ?? "",
      versionArgs: item.config.versionArgs ?? "",
    });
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
      onToast("尚未配置重装命令，请先点「编辑」填写安装命令", "info");
      openEditForBound(item);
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

  const handleDispatchSkill = async (item: ProjectCliEntry) => {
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

  const handleDispatchCreateCli = async (projectId: string) => {
    const proj = projectById.get(projectId);
    if (!proj) return;
    const engine = resolveEffectiveEngine(proj, settings);
    const prompt = buildCreateCompanionCliPrompt(proj);
    try {
      await launchEngineWithPrompt(
        engine,
        proj.path,
        prompt,
        `为 ${projectTitle(proj)} 开发伴生 CLI`
      );
      onToast(
        `已派发给 ${engineDisplayName(engine)} 为「${projectTitle(proj)}」设计伴生 CLI`,
        "success"
      );
    } catch (err) {
      onToast(`派发失败: ${String(err)}`, "error");
    }
  };

  return (
    <div
      data-testid="cli-toolbox-pane"
      className="flex h-full flex-col overflow-hidden"
    >
      {/* Top Page Header */}
      <div className="shrink-0 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-6 pt-4 pb-3.5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="flex items-center gap-2 text-lg font-semibold tracking-tight text-[var(--text-primary)]">
              <Terminal className="h-5 w-5 text-sky-500" />
              CLI 工具箱
            </h1>
            <p className="text-xs text-[var(--text-muted)]">
              统一盘点项目伴生 CLI、陈旧状态、~/.local/bin 自研工具与配套 Agent Skill（默认 0 子进程，AI 可调{" "}
              <code className="font-mono">aipm cli list --json</code>）
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {overview && (
              <button
                type="button"
                onClick={() =>
                  api
                    .openInExplorer(overview.localBinDir)
                    .catch((e) => onToast(String(e), "error"))
                }
                title={overview.localBinDir}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                ~/.local/bin
              </button>
            )}
            {reinstallableAttentionItems.length > 0 && (
              <button
                type="button"
                data-testid="cli-batch-reinstall-btn"
                disabled={batchReinstalling}
                onClick={() => void handleBatchReinstall()}
                title="按配置的重装命令顺序重装全部落后或缺失的伴生 CLI，日志流输出到任务抽屉"
                className="inline-flex items-center gap-1 rounded-lg border border-amber-500/45 bg-amber-500/15 px-2.5 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-500/25 disabled:opacity-50 dark:text-amber-200"
              >
                {batchReinstalling ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Wrench className="h-3.5 w-3.5" />
                )}
                一键重装全部落后 ({reinstallableAttentionItems.length})
              </button>
            )}
            <button
              type="button"
              onClick={() =>
                setBindingForm({
                  mode: "bind",
                  projectId: bindableProjects[0]?.id ?? "",
                  command: "",
                  installCommand: "",
                  skillName: "",
                  versionArgs: "",
                })
              }
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
            >
              <Link2 className="h-3.5 w-3.5 text-sky-500" />
              绑定项目 CLI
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
              className="inline-flex items-center gap-1 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-700 disabled:opacity-50"
            >
              {probing ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              {probing ? "探测版本中…" : "实测版本"}
            </button>
          </div>
        </div>

        {/* Filter & Search Toolbar */}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2.5">
          <div className="flex flex-wrap items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs">
            {(
              [
                ["all", "全部", undefined],
                [
                  "attention",
                  "需关注",
                  attentionCount > 0 ? attentionCount : undefined,
                ],
                ["bound", "项目伴生", overview?.projectClis.length],
                ["unbound", "待归属工具", visibleUnboundBins.length],
                ["third_party", "第三方 CLI", overview?.thirdPartyCliSkills.length],
              ] as const
            ).map(([id, label, count]) => {
              const active = filterTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  data-testid={`cli-filter-${id}`}
                  onClick={() => setFilterTab(id)}
                  className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 font-medium transition ${
                    active
                      ? "bg-[var(--surface-panel)] text-sky-600 shadow-2xs dark:text-sky-400"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <span>{label}</span>
                  {count !== undefined && (
                    <span
                      className={`rounded-full px-1.5 font-mono text-[10px] ${
                        id === "attention" && count > 0
                          ? "bg-amber-500/20 text-amber-700 dark:text-amber-300"
                          : "bg-[var(--surface-subtle)] text-[var(--text-muted)]"
                      }`}
                    >
                      {count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {bindableProjects.length > 0 && (
              <select
                defaultValue=""
                onChange={(e) => {
                  const pid = e.target.value;
                  if (!pid) return;
                  e.target.value = "";
                  void handleDispatchCreateCli(pid);
                }}
                className="rounded-lg border border-indigo-500/35 bg-indigo-500/10 px-2.5 py-1.5 text-xs font-medium text-indigo-700 outline-none dark:text-indigo-300"
                title="选择一个未绑定 CLI 的项目，派发给默认 AI 引擎设计并实现无头伴生 CLI"
              >
                <option value="">✨ 派发 AI 为项目造 CLI…</option>
                {bindableProjects
                  .filter((p) => !p.companionCli)
                  .map((p) => (
                    <option key={p.id} value={p.id}>
                      {projectTitle(p)}
                    </option>
                  ))}
              </select>
            )}
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                data-search-input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索命令、项目、Skill..."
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
          </div>
        </div>
      </div>

      {/* Main Scrollable Body */}
      <div className="flex-1 space-y-5 overflow-y-auto p-6">
        {/* Compact Summary KPI Row */}
        {overview && (
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-4 py-3">
              <div className="text-[11px] text-[var(--text-muted)]">已绑定项目 CLI</div>
              <div className="mt-1 font-mono text-xl font-semibold text-[var(--text-primary)]">
                {overview.projectClis.length}
              </div>
            </div>
            <div
              className={`rounded-xl border px-4 py-3 ${
                attentionCount > 0
                  ? "border-amber-500/35 bg-amber-500/[0.06]"
                  : "border-[var(--border-hairline)] bg-[var(--surface-panel)]"
              }`}
            >
              <div className="text-[11px] text-[var(--text-muted)]">落后源码 / 缺失</div>
              <div
                className={`mt-1 font-mono text-xl font-semibold ${
                  attentionCount > 0
                    ? "text-amber-700 dark:text-amber-300"
                    : "text-emerald-600 dark:text-emerald-400"
                }`}
              >
                {attentionCount}
              </div>
            </div>
            <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-4 py-3">
              <div className="text-[11px] text-[var(--text-muted)]">待归属 ~/.local/bin</div>
              <div className="mt-1 font-mono text-xl font-semibold text-sky-600 dark:text-sky-400">
                {visibleUnboundBins.length}
              </div>
            </div>
            <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-4 py-3">
              <div className="text-[11px] text-[var(--text-muted)]">第三方 Agent CLI Skill</div>
              <div className="mt-1 font-mono text-xl font-semibold text-indigo-600 dark:text-indigo-400">
                {overview.thirdPartyCliSkills.length}
              </div>
            </div>
          </div>
        )}

        {/* Smart Discovery Banner: Auto-detected companion CLIs from project manifests */}
        {discoveryCandidates.length > 0 && (filterTab === "all" || filterTab === "bound") && (
          <section
            data-testid="cli-discovery-banner"
            className="rounded-xl border border-indigo-500/35 bg-indigo-500/[0.06] p-4"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                  <Wand2 className="h-4 w-4 text-indigo-500" />
                  智能发现 {discoveryCandidates.length} 个项目伴生 CLI
                </h2>
                <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  从已纳管项目的 Cargo.toml / pyproject.toml / package.json 自动识别，并已核实本机已安装或存在配套 Skill。
                </p>
              </div>
              <button
                type="button"
                data-testid="cli-claim-all-btn"
                disabled={claimingAll || Boolean(claimingId)}
                onClick={() => void handleClaimAllCandidates()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                {claimingAll ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Sparkles className="h-3.5 w-3.5" />
                )}
                {claimingAll ? "认领中…" : `一键全部认领 (${discoveryCandidates.length})`}
              </button>
            </div>
            <div className="mt-3 divide-y divide-indigo-500/15 overflow-hidden rounded-lg border border-indigo-500/20 bg-[var(--surface-panel)]">
              {discoveryCandidates.map((cand) => (
                <div
                  key={`${cand.projectId}:${cand.command}`}
                  className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-xs"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <code className="rounded bg-indigo-500/12 px-1.5 py-0.5 font-mono font-semibold text-indigo-700 dark:text-indigo-300">
                        {cand.command}
                      </code>
                      <span className="font-medium text-[var(--text-primary)]">
                        {cand.projectName}
                      </span>
                      <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                        {cand.manifestSource}
                      </span>
                      {cand.binaryPath ? (
                        <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-300">
                          已安装
                        </span>
                      ) : (
                        <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
                          待安装
                        </span>
                      )}
                      {cand.skillName && (
                        <span className="rounded-full bg-sky-500/12 px-2 py-0.5 text-[10px] text-sky-700 dark:text-sky-300">
                          Skill: {cand.skillName}
                        </span>
                      )}
                    </div>
                    {cand.installCommand && (
                      <div className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                        推测重装：{cand.installCommand}
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => openBindForCandidate(cand)}
                      className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                    >
                      微调后认领
                    </button>
                    <button
                      type="button"
                      disabled={claimingAll || claimingId === cand.projectId}
                      onClick={() => void handleClaimCandidate(cand)}
                      className="inline-flex items-center gap-1 rounded-md bg-indigo-600/90 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
                    >
                      {claimingId === cand.projectId ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Check className="h-3 w-3" />
                      )}
                      认领
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Inline Bind / Edit Form */}
        {bindingForm && (
          <section
            data-testid="cli-bind-form"
            className="space-y-3 rounded-xl border border-sky-500/40 bg-sky-500/[0.05] p-4 text-xs"
          >
            <div className="flex items-center justify-between">
              <span className="font-semibold text-[var(--text-primary)]">
                {bindingForm.mode === "bind"
                  ? `将命令「${bindingForm.command || "新 CLI"}」绑定到项目`
                  : `编辑项目伴生 CLI「${bindingForm.command}」`}
              </span>
              <button
                type="button"
                onClick={() => setBindingForm(null)}
                className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                取消
              </button>
            </div>
            <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                  所属项目
                </label>
                <select
                  value={bindingForm.projectId}
                  disabled={bindingForm.mode === "edit"}
                  onChange={(e) =>
                    setBindingForm((f) => (f ? { ...f, projectId: e.target.value } : f))
                  }
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] disabled:opacity-60"
                >
                  <option value="">请选择项目…</option>
                  {bindableProjects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {projectTitle(p)}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                  命令名（PATH / ~/.local/bin）
                </label>
                <input
                  type="text"
                  value={bindingForm.command}
                  onChange={(e) =>
                    setBindingForm((f) => (f ? { ...f, command: e.target.value } : f))
                  }
                  placeholder="如 aipm / cfa / audit-ledger"
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
                />
              </div>
              <div className="md:col-span-2">
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                  显式重装命令（可选，点击「重装」时在项目目录打开终端执行）
                </label>
                <input
                  type="text"
                  value={bindingForm.installCommand}
                  onChange={(e) =>
                    setBindingForm((f) =>
                      f ? { ...f, installCommand: e.target.value } : f
                    )
                  }
                  placeholder="如 pnpm build:installer 或 uv tool install --force ."
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                  配套 Skill 名称（可选，留空自动按命令名匹配）
                </label>
                <input
                  type="text"
                  value={bindingForm.skillName}
                  onChange={(e) =>
                    setBindingForm((f) => (f ? { ...f, skillName: e.target.value } : f))
                  }
                  placeholder="如 aipm / cfa-workpaper-cli"
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                  版本探测参数（默认 --version）
                </label>
                <input
                  type="text"
                  value={bindingForm.versionArgs}
                  onChange={(e) =>
                    setBindingForm((f) =>
                      f ? { ...f, versionArgs: e.target.value } : f
                    )
                  }
                  placeholder="--version"
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setBindingForm(null)}
                className="rounded-lg border border-[var(--border-hairline)] px-3 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
              >
                取消
              </button>
              <button
                type="button"
                disabled={savingBind || !bindingForm.projectId || !bindingForm.command.trim()}
                onClick={() => void handleSaveBinding()}
                className="rounded-lg bg-sky-600 px-3 py-1 text-xs font-medium text-white hover:bg-sky-700 disabled:opacity-50"
              >
                {savingBind ? "保存中…" : "保存绑定"}
              </button>
            </div>
          </section>
        )}

        {/* Group 1: Bound Project Companion CLIs */}
        {showBoundSection && (
          <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                  1. 项目伴生 CLI（{filteredProjectClis.length}）
                </h2>
                <p className="text-[11px] text-[var(--text-muted)]">
                  自动对比二进制修改时间与项目最新 Git 提交，源码更新后立刻提示重装。
                </p>
              </div>
            </div>

            {loading && !overview ? (
              <div className="py-8 text-center text-xs text-[var(--text-muted)]">
                正在扫描本机 CLI 台账…
              </div>
            ) : filteredProjectClis.length === 0 ? (
              <div className="rounded-lg border border-dashed border-[var(--border-hairline)] p-5 text-center text-xs text-[var(--text-muted)]">
                {filterTab === "attention"
                  ? "所有已绑定的项目伴生 CLI 均已就绪且配套 Skill 完整。"
                  : "暂未绑定项目伴生 CLI。你可以在下方「待归属工具」点一键绑定，或在任意项目详情页直接配置。"}
              </div>
            ) : (
              <div className="divide-y divide-[var(--border-hairline)] overflow-hidden rounded-lg border border-[var(--border-hairline)]">
                {filteredProjectClis.map((item) => (
                  <div
                    key={item.projectId}
                    className="flex flex-wrap items-start justify-between gap-3 px-4 py-3 text-xs transition hover:bg-[var(--surface-subtle)]/40"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <code className="rounded bg-sky-500/12 px-1.5 py-0.5 font-mono font-semibold text-sky-700 dark:text-sky-300">
                          {item.config.command}
                        </code>
                        <button
                          type="button"
                          onClick={() => onOpenProject?.(item.projectId)}
                          className="font-medium text-[var(--text-primary)] hover:text-sky-600 hover:underline dark:hover:text-sky-400"
                        >
                          {item.projectName}
                        </button>
                        {item.status === "ready" ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                            <CheckCircle2 className="h-2.5 w-2.5" />
                            就绪
                          </span>
                        ) : item.status === "stale" ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                            <AlertTriangle className="h-2.5 w-2.5" />
                            落后源码
                            {item.staleSeconds ? ` ${formatLag(item.staleSeconds)}` : ""}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2 py-0.5 text-[10px] font-medium text-rose-700 dark:text-rose-300">
                            <ShieldAlert className="h-2.5 w-2.5" />
                            PATH 未找到
                          </span>
                        )}
                        {item.skillFound ? (
                          <>
                            <button
                              type="button"
                              onClick={() =>
                                openPreviewModal({
                                  command: item.config.command,
                                  initialTab: "skill",
                                  skillName: item.config.skillName ?? item.config.command,
                                  skillPath: item.skillPath,
                                  projectId: item.projectId,
                                  canProbeHelp: item.status !== "missing",
                                })
                              }
                              title={`查看配套 SKILL.md：${item.skillPath ?? ""}`}
                              className="rounded-full bg-indigo-500/12 px-2 py-0.5 text-[10px] text-indigo-700 transition hover:bg-indigo-500/20 dark:text-indigo-300"
                            >
                              Skill 就绪
                            </button>
                            {item.skillStale && (
                              <span
                                title={`CLI 或源码比 SKILL.md 更新${
                                  item.skillStaleSeconds
                                    ? `（晚约 ${formatLag(item.skillStaleSeconds)}）`
                                    : ""
                                }，建议核对是否新增了子命令或参数`}
                                className="rounded-full bg-sky-500/15 px-2 py-0.5 text-[10px] text-sky-700 dark:text-sky-300"
                              >
                                Skill 可能落后
                              </span>
                            )}
                          </>
                        ) : (
                          <span className="rounded-full bg-[var(--surface-subtle)] px-2 py-0.5 text-[10px] text-[var(--text-muted)]">
                            缺配套 Skill
                          </span>
                        )}
                        {item.version && (
                          <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                            {item.version}
                          </span>
                        )}
                      </div>
                      {item.binaryPath && (
                        <div className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                          {item.binaryPath}
                          {item.binaryMtimeTs
                            ? ` · 更新于 ${formatRelativeTime(item.binaryMtimeTs)}`
                            : ""}
                        </div>
                      )}
                      {item.probeError && (
                        <div className="text-[11px] text-rose-600 dark:text-rose-300">
                          版本自检失败：{item.probeError}
                        </div>
                      )}
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => handleCopyCommand(item.config.command)}
                        title="复制命令名"
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                      >
                        {copiedCmd === item.config.command ? (
                          <Check className="h-3 w-3 text-emerald-500" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        复制
                      </button>
                      {(item.status !== "missing" || item.skillPath) && (
                        <button
                          type="button"
                          onClick={() =>
                            openPreviewModal({
                              command: item.config.command,
                              initialTab: item.status !== "missing" ? "help" : "skill",
                              skillName: item.config.skillName ?? item.config.command,
                              skillPath: item.skillPath,
                              projectId: item.projectId,
                              canProbeHelp: item.status !== "missing",
                            })
                          }
                          title={`预览 ${item.config.command} --help 与配套 SKILL.md`}
                          className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                        >
                          <BookOpen className="h-3 w-3" />
                          {item.skillPath ? "--help / Skill" : "--help"}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleReinstall(item)}
                        className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition ${
                          item.status === "stale" || item.status === "missing"
                            ? "border-amber-500/40 bg-amber-500/15 text-amber-800 hover:bg-amber-500/25 dark:text-amber-200"
                            : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                        }`}
                        title={
                          item.config.installCommand
                            ? `在项目目录终端执行：${item.config.installCommand}`
                            : "先配置重装命令"
                        }
                      >
                        <Wrench className="h-3 w-3" />
                        重装
                      </button>
                      {!item.skillFound ? (
                        <button
                          type="button"
                          onClick={() => void handleDispatchSkill(item)}
                          className="inline-flex items-center gap-1 rounded-md border border-indigo-500/35 bg-indigo-500/10 px-2 py-1 text-[11px] font-medium text-indigo-700 hover:bg-indigo-500/20 dark:text-indigo-300"
                          title="派发给默认 AI 引擎编写配套 SKILL.md"
                        >
                          <Sparkles className="h-3 w-3" />
                          补 Skill
                        </button>
                      ) : (
                        item.skillStale &&
                        item.skillPath && (
                          <button
                            type="button"
                            onClick={() =>
                              void handleDispatchSyncSkill(
                                item.projectId,
                                item.config.command,
                                item.skillPath!
                              )
                            }
                            className="inline-flex items-center gap-1 rounded-md border border-sky-500/35 bg-sky-500/10 px-2 py-1 text-[11px] font-medium text-sky-700 hover:bg-sky-500/20 dark:text-sky-300"
                            title="派发给默认 AI 引擎对照当前 CLI --help 同步更新 SKILL.md"
                          >
                            <Sparkles className="h-3 w-3" />
                            同步 Skill
                          </button>
                        )
                      )}
                      <button
                        type="button"
                        onClick={() => openEditForBound(item)}
                        className="rounded-md border border-[var(--border-hairline)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleUnbind(item)}
                        title="解除项目伴生 CLI 绑定（绝不删除磁盘文件）"
                        className="rounded-md p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-600"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {/* Group 2: Unbound Custom CLIs in ~/.local/bin */}
        {showUnboundSection && (
          <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                  2. 待归属的 ~/.local/bin 工具（{visibleUnboundBins.length}）
                </h2>
                <p className="text-[11px] text-[var(--text-muted)]">
                  已自动折叠系统基础工具；自家工具可绑定到项目，其他工具可点隐藏保持清爽。
                </p>
              </div>
            </div>

            {visibleUnboundBins.length === 0 ? (
              <p className="py-3 text-center text-xs text-[var(--text-muted)]">
                {q
                  ? "没有匹配的待归属工具。"
                  : "~/.local/bin 中没有待处理的工具，列表已清空。"}
              </p>
            ) : (
              <div className="divide-y divide-[var(--border-hairline)] overflow-hidden rounded-lg border border-[var(--border-hairline)]">
                {visibleUnboundBins.map((bin) => (
                  <div
                    key={bin.path}
                    className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs transition hover:bg-[var(--surface-subtle)]/40"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <code className="font-mono font-semibold text-[var(--text-primary)]">
                          {bin.command}
                        </code>
                        <span className="font-mono text-[10px] text-[var(--text-muted)]">
                          {bin.name} · {formatBytes(bin.sizeBytes)}
                        </span>
                        {bin.matchedSkillName && (
                          <button
                            type="button"
                            onClick={() =>
                              openPreviewModal({
                                command: bin.command,
                                initialTab: "skill",
                                skillName: bin.matchedSkillName,
                                skillPath: bin.matchedSkillPath,
                                canProbeHelp: true,
                              })
                            }
                            className="rounded-full bg-indigo-500/12 px-2 py-0.5 text-[10px] text-indigo-700 hover:bg-indigo-500/20 dark:text-indigo-300"
                          >
                            Skill: {bin.matchedSkillName}
                          </button>
                        )}
                        {bin.version && (
                          <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                            {bin.version}
                          </span>
                        )}
                      </div>
                      {bin.mtimeTs && (
                        <div className="font-mono text-[10px] text-[var(--text-muted)]">
                          更新于 {formatRelativeTime(bin.mtimeTs)}
                        </div>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => handleCopyCommand(bin.command)}
                        title="复制命令名"
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                      >
                        {copiedCmd === bin.command ? (
                          <Check className="h-3 w-3 text-emerald-500" />
                        ) : (
                          <Copy className="h-3 w-3" />
                        )}
                        复制
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          openPreviewModal({
                            command: bin.command,
                            initialTab: "help",
                            skillName: bin.matchedSkillName,
                            skillPath: bin.matchedSkillPath,
                            canProbeHelp: true,
                          })
                        }
                        title={`运行 ${bin.command} --help 预览帮助`}
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                      >
                        <BookOpen className="h-3 w-3" />
                        --help
                      </button>
                      <button
                        type="button"
                        onClick={() => openBindForUnbound(bin)}
                        className="inline-flex items-center gap-1 rounded-md border border-sky-500/35 bg-sky-500/10 px-2.5 py-1 text-[11px] font-medium text-sky-700 hover:bg-sky-500/20 dark:text-sky-300"
                      >
                        <Link2 className="h-3 w-3" />
                        绑定到项目
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleToggleIgnoreUnbound(bin.command, true)}
                        title="隐藏此工具（不删磁盘文件，可随时展开恢复）"
                        className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                      >
                        <EyeOff className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* Collapsible Hidden / Ignored Unbound Tools */}
            {hiddenUnboundBins.length > 0 && (
              <div className="mt-3">
                <button
                  type="button"
                  onClick={() => setShowIgnoredBins((v) => !v)}
                  className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  {showIgnoredBins ? (
                    <ChevronDown className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5" />
                  )}
                  已隐藏的待归属工具（{hiddenUnboundBins.length} 个）
                </button>
                {showIgnoredBins && (
                  <div className="mt-2 flex flex-wrap gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-2.5">
                    {hiddenUnboundBins.map((b) => (
                      <span
                        key={b.path}
                        className="inline-flex items-center gap-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]"
                      >
                        {b.command}
                        <button
                          type="button"
                          onClick={() => void handleToggleIgnoreUnbound(b.command, false)}
                          title="恢复显示"
                          className="inline-flex items-center gap-0.5 text-sky-600 hover:underline dark:text-sky-400"
                        >
                          <Eye className="h-2.5 w-2.5" />
                          恢复
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Collapsible System Base Tools */}
            {(overview?.systemBins.length ?? 0) > 0 && (
              <div className="mt-3">
                <button
                  type="button"
                  onClick={() => setShowSystemBins((v) => !v)}
                  className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  {showSystemBins ? (
                    <ChevronDown className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5" />
                  )}
                  已自动折叠系统基础工具（{overview!.systemBins.length} 个：python / uv / rg / fd / claude 等）
                </button>
                {showSystemBins && (
                  <div className="mt-2 flex flex-wrap gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-2.5">
                    {overview!.systemBins.map((s) => (
                      <span
                        key={s.path}
                        title={s.path}
                        className="rounded bg-[var(--surface-panel)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)]"
                      >
                        {s.name}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>
        )}

        {/* Group 3: Third-party Agent CLI Skills */}
        {showThirdPartySection && filteredThirdParty.length > 0 && (
          <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5">
            <h2 className="text-sm font-semibold text-[var(--text-primary)]">
              3. 已配 Skill 的第三方 Agent CLI（{filteredThirdParty.length}）
            </h2>
            <p className="mt-0.5 mb-3 text-[11px] text-[var(--text-muted)]">
              只读检查全局 Skill 目录中声明的 CLI 工具是否在系统 PATH 中就绪。
            </p>
            <div className="divide-y divide-[var(--border-hairline)] overflow-hidden rounded-lg border border-[var(--border-hairline)]">
              {filteredThirdParty.map((s) => (
                <div
                  key={s.skillName}
                  className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs transition hover:bg-[var(--surface-subtle)]/40"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="font-medium text-[var(--text-primary)]">
                      {s.skillName}
                    </span>
                    <code className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                      {s.inferredCommand}
                    </code>
                    {s.version && (
                      <span className="font-mono text-[10px] text-[var(--text-muted)]">
                        {s.version}
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {s.available && (
                      <button
                        type="button"
                        onClick={() => handleCopyCommand(s.inferredCommand)}
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                      >
                        <Copy className="h-2.5 w-2.5" />
                        复制
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() =>
                        openPreviewModal({
                          command: s.inferredCommand,
                          initialTab: s.available ? "help" : "skill",
                          skillName: s.skillName,
                          skillPath: s.skillPath,
                          canProbeHelp: s.available,
                        })
                      }
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                    >
                      <BookOpen className="h-2.5 w-2.5" />
                      {s.available ? "--help / Skill" : "查看 Skill"}
                    </button>
                    <button
                      type="button"
                      onClick={() => openBindForThirdParty(s)}
                      title="如果这是你自己的项目伴生 CLI，可一键归属到项目以开启源码同步检测"
                      className="inline-flex items-center gap-1 rounded-md border border-sky-500/35 bg-sky-500/10 px-2 py-0.5 text-[10.5px] font-medium text-sky-700 hover:bg-sky-500/20 dark:text-sky-300"
                    >
                      <Link2 className="h-2.5 w-2.5" />
                      绑到项目
                    </button>
                    <span
                      title={s.binaryPath ?? "未在 PATH 找到该命令"}
                      className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                        s.available
                          ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                          : "bg-[var(--surface-subtle)] text-[var(--text-muted)]"
                      }`}
                    >
                      {s.available ? "PATH 可用" : "未在 PATH"}
                    </span>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>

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
