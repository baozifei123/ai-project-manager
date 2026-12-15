import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FolderOpen,
  Link2,
  Loader2,
  Play,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Terminal,
  Trash2,
  Wrench,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../api";
import {
  engineDisplayName,
  launchEngineWithPrompt,
  resolveEffectiveEngine,
} from "../lib/aiEngine";
import {
  buildCreateCliSkillPrompt,
  buildCreateCompanionCliPrompt,
} from "../lib/cliPrompts";
import { formatLag, formatRelativeTime } from "../lib/promptBundle";
import {
  projectTitle,
  type AppSettings,
  type CliToolboxOverview,
  type CompanionCliConfig,
  type DiscoveredLocalBinEntry,
  type ProjectCliEntry,
  type ProjectView,
} from "../types";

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
  onToast,
}: {
  projects: ProjectView[];
  settings: AppSettings;
  onOpenProject?: (projectId: string) => void;
  onProjectUpdated?: (projectId: string) => void;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void }
  ) => void;
}) {
  const [overview, setOverview] = useState<CliToolboxOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [probing, setProbing] = useState(false);
  const [showSystemBins, setShowSystemBins] = useState(false);

  // Bind / edit form state (used both for binding an unbound bin and editing a bound project CLI)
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
      } catch (err) {
        onToast(`加载 CLI 工具箱失败: ${String(err)}`, "error");
      } finally {
        setLoading(false);
        setProbing(false);
      }
    },
    [onToast]
  );

  useEffect(() => {
    void loadOverview(false);
  }, [loadOverview]);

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

  const staleCount = useMemo(
    () => (overview?.projectClis ?? []).filter((c) => c.status === "stale").length,
    [overview]
  );
  const missingCount = useMemo(
    () => (overview?.projectClis ?? []).filter((c) => c.status === "missing").length,
    [overview]
  );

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
    <div data-testid="cli-toolbox-pane" className="max-w-3xl space-y-5">
      {/* Header & Controls */}
      <section className="rounded-xl border border-sky-500/25 bg-[var(--surface-panel)] p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
              <Terminal className="h-4 w-4 text-sky-500" />
              CLI 工具箱（项目伴生 CLI 与本机工具台账）
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-[var(--text-muted)]">
              日常默认 0 子进程（纯文件系统 <code className="font-mono">mtime</code> 对比源码提交判陈旧）；点击「实测版本」才按需并发跑{" "}
              <code className="font-mono">--version</code>。AI 也可直接运行{" "}
              <code className="font-mono">aipm cli list --json</code>。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void loadOverview(false)}
              disabled={loading || probing}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
              快速刷新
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
              {probing ? "探测版本中…" : "实测版本 (--version)"}
            </button>
          </div>
        </div>

        {/* Summary pills */}
        {overview && (
          <div className="mt-3 flex flex-wrap items-center gap-2 text-[11px]">
            <span className="rounded-full bg-[var(--surface-base)] px-2.5 py-0.5 text-[var(--text-secondary)]">
              已绑定项目 CLI：<strong className="font-mono">{overview.projectClis.length}</strong>
            </span>
            {staleCount > 0 && (
              <span className="rounded-full bg-amber-500/15 px-2.5 py-0.5 font-medium text-amber-700 dark:text-amber-300">
                落后源码需重装：<strong className="font-mono">{staleCount}</strong>
              </span>
            )}
            {missingCount > 0 && (
              <span className="rounded-full bg-rose-500/15 px-2.5 py-0.5 font-medium text-rose-700 dark:text-rose-300">
                PATH 未找到：<strong className="font-mono">{missingCount}</strong>
              </span>
            )}
            <span className="rounded-full bg-[var(--surface-base)] px-2.5 py-0.5 text-[var(--text-muted)]">
              待归属 ~/.local/bin：<strong className="font-mono">{overview.unboundCustomBins.length}</strong>
            </span>
            <button
              type="button"
              onClick={() =>
                api
                  .openInExplorer(overview.localBinDir)
                  .catch((e) => onToast(String(e), "error"))
              }
              className="ml-auto inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              title={overview.localBinDir}
            >
              <FolderOpen className="h-3 w-3" />
              打开 ~/.local/bin
            </button>
          </div>
        )}
      </section>

      {/* Inline Bind / Edit Form */}
      {bindingForm && (
        <section
          data-testid="cli-bind-form"
          className="space-y-3 rounded-xl border border-sky-500/40 bg-sky-500/[0.05] p-4 text-xs"
        >
          <div className="flex items-center justify-between">
            <span className="font-semibold text-[var(--text-primary)]">
              {bindingForm.mode === "bind"
                ? `将命令「${bindingForm.command}」绑定到项目`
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
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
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
            <div className="sm:col-span-2">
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
      <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">
              1. 项目伴生 CLI（已绑定 {overview?.projectClis.length ?? 0} 个）
            </h3>
            <p className="text-[11px] text-[var(--text-muted)]">
              自动对比二进制修改时间与项目最新 Git 提交，源码更新后立刻提示重装。
            </p>
          </div>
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
            className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
          >
            <Link2 className="h-3.5 w-3.5 text-sky-500" />
            手动绑定项目 CLI
          </button>
        </div>

        {loading && !overview ? (
          <div className="py-8 text-center text-xs text-[var(--text-muted)]">
            正在扫描本机 CLI 台账…
          </div>
        ) : (overview?.projectClis.length ?? 0) === 0 ? (
          <div className="rounded-lg border border-dashed border-[var(--border-hairline)] p-5 text-center text-xs text-[var(--text-muted)]">
            暂未绑定项目伴生 CLI。你可以在下方「待归属工具」点一键绑定，或在任意项目详情页直接配置。
          </div>
        ) : (
          <div className="divide-y divide-[var(--border-hairline)] overflow-hidden rounded-lg border border-[var(--border-hairline)]">
            {overview!.projectClis.map((item) => (
              <div
                key={item.projectId}
                className="flex flex-wrap items-start justify-between gap-3 px-3.5 py-3 text-xs"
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
                      <span
                        title={item.skillPath ?? undefined}
                        className="rounded-full bg-indigo-500/12 px-2 py-0.5 text-[10px] text-indigo-700 dark:text-indigo-300"
                      >
                        Skill 就绪
                      </span>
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
                  {!item.skillFound && (
                    <button
                      type="button"
                      onClick={() => void handleDispatchSkill(item)}
                      className="inline-flex items-center gap-1 rounded-md border border-indigo-500/35 bg-indigo-500/10 px-2 py-1 text-[11px] font-medium text-indigo-700 hover:bg-indigo-500/20 dark:text-indigo-300"
                      title="派发给默认 AI 引擎编写配套 SKILL.md"
                    >
                      <Sparkles className="h-3 w-3" />
                      补 Skill
                    </button>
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

      {/* Group 2: Unbound Custom CLIs in ~/.local/bin */}
      <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">
              2. 待归属的 ~/.local/bin 工具（{overview?.unboundCustomBins.length ?? 0} 个）
            </h3>
            <p className="text-[11px] text-[var(--text-muted)]">
              已自动过滤系统基础工具；点击「绑定到项目」即可开启源码陈旧提醒与一键重装。
            </p>
          </div>
          {bindableProjects.length > 0 && (
            <select
              defaultValue=""
              onChange={(e) => {
                const pid = e.target.value;
                if (!pid) return;
                e.target.value = "";
                void handleDispatchCreateCli(pid);
              }}
              className="rounded-lg border border-indigo-500/35 bg-indigo-500/10 px-2.5 py-1 text-[11px] font-medium text-indigo-700 outline-none dark:text-indigo-300"
              title="选择一个项目，派发给默认 AI 引擎设计并实现无头伴生 CLI"
            >
              <option value="">✨ 派发 AI 为某项目造 CLI…</option>
              {bindableProjects
                .filter((p) => !p.companionCli)
                .map((p) => (
                  <option key={p.id} value={p.id}>
                    {projectTitle(p)}
                  </option>
                ))}
            </select>
          )}
        </div>

        {(overview?.unboundCustomBins.length ?? 0) === 0 ? (
          <p className="py-3 text-center text-xs text-[var(--text-muted)]">
            ~/.local/bin 中没有未归属的自研工具。
          </p>
        ) : (
          <div className="divide-y divide-[var(--border-hairline)] overflow-hidden rounded-lg border border-[var(--border-hairline)]">
            {overview!.unboundCustomBins.map((bin) => (
              <div
                key={bin.path}
                className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs"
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
                      <span className="rounded-full bg-indigo-500/12 px-2 py-0.5 text-[10px] text-indigo-700 dark:text-indigo-300">
                        Skill: {bin.matchedSkillName}
                      </span>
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
                <button
                  type="button"
                  onClick={() => openBindForUnbound(bin)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-sky-500/35 bg-sky-500/10 px-2.5 py-1 text-[11px] font-medium text-sky-700 hover:bg-sky-500/20 dark:text-sky-300"
                >
                  <Link2 className="h-3 w-3" />
                  绑定到项目
                </button>
              </div>
            ))}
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

      {/* Group 3: Third-party Agent CLI Skills */}
      {(overview?.thirdPartyCliSkills.length ?? 0) > 0 && (
        <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5">
          <h3 className="text-sm font-semibold text-[var(--text-primary)]">
            3. 已配 Skill 的第三方 Agent CLI（{overview!.thirdPartyCliSkills.length} 个）
          </h3>
          <p className="mt-0.5 mb-3 text-[11px] text-[var(--text-muted)]">
            只读检查全局 Skill 目录中声明的 CLI 工具是否在系统 PATH 中就绪。
          </p>
          <div className="divide-y divide-[var(--border-hairline)] overflow-hidden rounded-lg border border-[var(--border-hairline)]">
            {overview!.thirdPartyCliSkills.map((s) => (
              <div
                key={s.skillName}
                className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-xs"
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
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
