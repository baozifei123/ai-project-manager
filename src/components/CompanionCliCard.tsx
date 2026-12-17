import {
  AlertTriangle,
  CheckCircle2,
  Edit3,
  Link2,
  Loader2,
  Play,
  ShieldAlert,
  Sparkles,
  Terminal,
  Trash2,
  Wrench,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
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
  type AiEngine,
  type CompanionCliConfig,
  type ProjectCliEntry,
  type ProjectView,
} from "../types";

export function CompanionCliCard({
  view,
  defaultAiEngine,
  enabledAiEngines,
  onViewUpdated,
  onToast,
}: {
  view: ProjectView;
  defaultAiEngine: AiEngine;
  enabledAiEngines: AiEngine[];
  onViewUpdated: (updated: ProjectView) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [statusEntry, setStatusEntry] = useState<ProjectCliEntry | null>(null);
  const [probing, setProbing] = useState(false);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [cmdDraft, setCmdDraft] = useState("");
  const [installDraft, setInstallDraft] = useState("");
  const [skillDraft, setSkillDraft] = useState("");
  const [verArgsDraft, setVerArgsDraft] = useState("");

  const cli = view.companionCli ?? null;

  const refreshStatus = useCallback(
    async (probeVersions = false) => {
      if (!view.companionCli?.command) {
        setStatusEntry(null);
        return;
      }
      if (probeVersions) setProbing(true);
      try {
        const ov = await api.getCliToolboxOverview(probeVersions);
        const found =
          ov.projectClis.find((c) => c.projectId === view.id) ?? null;
        setStatusEntry(found);
      } catch {
        // non-fatal
      } finally {
        setProbing(false);
      }
    },
    [view.id, view.companionCli?.command]
  );

  useEffect(() => {
    void refreshStatus(false);
  }, [refreshStatus]);

  const openEditor = () => {
    setCmdDraft(cli?.command ?? "");
    setInstallDraft(cli?.installCommand ?? "");
    setSkillDraft(cli?.skillName ?? "");
    setVerArgsDraft(cli?.versionArgs ?? "");
    setEditing(true);
  };

  const handleSave = async () => {
    const cleanCmd = cmdDraft.trim();
    if (!cleanCmd) {
      onToast("请填写命令名", "error");
      return;
    }
    setSaving(true);
    try {
      const cfg: CompanionCliConfig = {
        command: cleanCmd,
        installCommand: installDraft.trim() || null,
        skillName: skillDraft.trim() || null,
        versionArgs: verArgsDraft.trim() || null,
      };
      const updated = await api.setProjectCompanionCli(view.id, cfg);
      onViewUpdated(updated);
      setEditing(false);
      onToast(`已绑定伴生 CLI：${cleanCmd}`, "success");
      await refreshStatus(false);
    } catch (err) {
      onToast(`保存伴生 CLI 失败: ${String(err)}`, "error");
    } finally {
      setSaving(false);
    }
  };

  const handleUnbind = async () => {
    try {
      const updated = await api.setProjectCompanionCli(view.id, null);
      onViewUpdated(updated);
      setStatusEntry(null);
      setEditing(false);
      onToast("已解除伴生 CLI 绑定", "info");
    } catch (err) {
      onToast(`解除绑定失败: ${String(err)}`, "error");
    }
  };

  const handleReinstall = async () => {
    const ic = cli?.installCommand?.trim();
    if (!ic) {
      onToast("请先填写重装命令", "info");
      openEditor();
      return;
    }
    try {
      await api.runCommandInTerminal(view.id, ic);
      onToast("已打开终端执行重装命令，完成后点「实测」刷新状态", "success");
    } catch (err) {
      onToast(`启动重装失败: ${String(err)}`, "error");
    }
  };

  const handleDispatch = async (kind: "cli" | "skill") => {
    const engine = resolveEffectiveEngine(view, {
      defaultAiEngine,
      enabledAiEngines,
    });
    const prompt =
      kind === "cli"
        ? buildCreateCompanionCliPrompt(view)
        : buildCreateCliSkillPrompt(view, cli?.command ?? "", cli?.skillName);
    const title =
      kind === "cli"
        ? `为 ${projectTitle(view)} 开发伴生 CLI`
        : `为 ${cli?.command ?? "CLI"} 补充配套 Skill`;
    try {
      await launchEngineWithPrompt(engine, view.path, prompt, title);
      onToast(`已派发给 ${engineDisplayName(engine)}：${title}`, "success");
    } catch (err) {
      onToast(`派发失败: ${String(err)}`, "error");
    }
  };

  return (
    <div
      data-testid="detail-companion-cli-card"
      className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4"
    >
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Terminal className="h-3.5 w-3.5 text-[var(--accent)]" />
          <span className="text-xs font-semibold text-[var(--text-primary)]">
            伴生 CLI
          </span>
          {cli && (
            <code className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[11px] font-semibold text-[var(--accent)]">
              {cli.command}
            </code>
          )}
        </div>
        <div className="flex items-center gap-1">
          {cli && !editing && (
            <>
              <button
                type="button"
                disabled={probing}
                onClick={() => void refreshStatus(true)}
                title="实测 --version 与陈旧状态"
                className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:opacity-50"
              >
                {probing ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Play className="h-3 w-3" />
                )}
                实测
              </button>
              <button
                type="button"
                onClick={openEditor}
                title="编辑伴生 CLI 配置"
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              >
                <Edit3 className="h-3 w-3" />
              </button>
            </>
          )}
          {!cli && !editing && (
            <button
              type="button"
              onClick={openEditor}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
            >
              <Link2 className="h-3 w-3 text-[var(--accent)]" />
              绑定 CLI
            </button>
          )}
        </div>
      </div>

      {editing ? (
        <div className="space-y-2 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] p-2.5 text-xs">
          <input
            type="text"
            value={cmdDraft}
            onChange={(e) => setCmdDraft(e.target.value)}
            placeholder="命令名（如 aipm / cfa / audit-ledger）"
            className="w-full rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 font-mono text-xs text-[var(--text-primary)]"
          />
          <input
            type="text"
            value={installDraft}
            onChange={(e) => setInstallDraft(e.target.value)}
            placeholder="重装命令（可选，如 uv tool install --force .）"
            className="w-full rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 font-mono text-xs text-[var(--text-primary)]"
          />
          <div className="grid grid-cols-2 gap-1.5">
            <input
              type="text"
              value={skillDraft}
              onChange={(e) => setSkillDraft(e.target.value)}
              placeholder="配套 Skill 名（可选）"
              className="rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 font-mono text-xs text-[var(--text-primary)]"
            />
            <input
              type="text"
              value={verArgsDraft}
              onChange={(e) => setVerArgsDraft(e.target.value)}
              placeholder="版本参数（默认 --version）"
              className="rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 font-mono text-xs text-[var(--text-primary)]"
            />
          </div>
          <div className="flex items-center justify-between pt-0.5">
            {cli ? (
              <button
                type="button"
                onClick={() => void handleUnbind()}
                className="inline-flex items-center gap-1 text-[11px] text-rose-600 hover:underline dark:text-rose-400"
              >
                <Trash2 className="h-3 w-3" />
                解绑
              </button>
            ) : (
              <span />
            )}
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setEditing(false)}
                className="rounded px-2 py-0.5 text-[11px] text-[var(--text-muted)]"
              >
                取消
              </button>
              <button
                type="button"
                disabled={saving || !cmdDraft.trim()}
                onClick={() => void handleSave()}
                className="rounded bg-[var(--accent-solid)] px-2.5 py-0.5 text-[11px] font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-50"
              >
                {saving ? "保存…" : "保存"}
              </button>
            </div>
          </div>
        </div>
      ) : cli ? (
        <div className="space-y-2 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            {statusEntry?.status === "stale" ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10.5px] font-medium text-amber-700 dark:text-amber-300">
                <AlertTriangle className="h-3 w-3" />
                落后源码
                {statusEntry.staleSeconds
                  ? ` ${formatLag(statusEntry.staleSeconds)}`
                  : ""}
              </span>
            ) : statusEntry?.status === "missing" ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2 py-0.5 text-[10.5px] font-medium text-rose-700 dark:text-rose-300">
                <ShieldAlert className="h-3 w-3" />
                PATH 未找到
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10.5px] font-medium text-emerald-700 dark:text-emerald-300">
                <CheckCircle2 className="h-3 w-3" />
                已就绪
              </span>
            )}
            {statusEntry && (
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] ${
                  statusEntry.skillFound
                    ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "bg-[var(--surface-subtle)] text-[var(--text-muted)]"
                }`}
              >
                {statusEntry.skillFound ? "配套 Skill 就绪" : "缺配套 Skill"}
              </span>
            )}
            {statusEntry?.version && (
              <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                {statusEntry.version}
              </span>
            )}
          </div>

          {statusEntry?.binaryPath && (
            <div
              className="truncate font-mono text-[10.5px] text-[var(--text-muted)]"
              title={statusEntry.binaryPath}
            >
              {statusEntry.binaryPath}
              {statusEntry.binaryMtimeTs
                ? ` · ${formatRelativeTime(statusEntry.binaryMtimeTs)}`
                : ""}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            <button
              type="button"
              onClick={() => void handleReinstall()}
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium transition ${
                statusEntry?.status === "stale" || statusEntry?.status === "missing"
                  ? "border-amber-500/40 bg-amber-500/15 text-amber-800 hover:bg-amber-500/25 dark:text-amber-200"
                  : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
              }`}
            >
              <Wrench className="h-3 w-3" />
              {cli.installCommand ? "终端重装" : "配置重装命令"}
            </button>
            {statusEntry && !statusEntry.skillFound && (
              <button
                type="button"
                onClick={() => void handleDispatch("skill")}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-1 text-[11px] font-medium text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
              >
                <Sparkles className="h-3 w-3" />
                派发补 Skill
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
          <span>未绑定伴生命令行工具</span>
          <button
            type="button"
            onClick={() => void handleDispatch("cli")}
            className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
          >
            <Sparkles className="h-3 w-3" />
            派发 AI 造 CLI
          </button>
        </div>
      )}
    </div>
  );
}
