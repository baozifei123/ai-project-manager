import { PromptTemplatePicker } from "./PromptTemplatePicker";
import { renderProjectPrompt } from "../lib/promptTemplates";
import {
  CheckCircle2,
  Eye,
  Loader2,
  Play,
  Send,
  Terminal,
  X,
  XCircle,
  Zap,
} from "lucide-react";
import { useState } from "react";
import { api } from "../api";
import { engineDisplayName, launchEngineWithPrompt } from "../lib/aiEngine";
import {
  projectTitle,
  type AiEngine,
  type BatchCommandReport,
  type ProjectView,
} from "../types";

const PRESET_COMMANDS = [
  { label: "Git 状态", cmd: "git status -sb" },
  { label: "当前分支", cmd: "git branch --show-current" },
  { label: "最近提交", cmd: "git log -1 --oneline" },
  { label: "CodeGraph 状态", cmd: "codegraph status" },
];

export function BatchMissionModal({
  open,
  projects,
  defaultAiEngine,
  enabledAiEngines,
  onClose,
  onToast,
}: {
  open: boolean;
  projects: ProjectView[];
  defaultAiEngine: AiEngine;
  enabledAiEngines: AiEngine[];
  onClose: () => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [tab, setTab] = useState<"cli" | "prompt">("cli");
  const [command, setCommand] = useState("git status -sb");
  const [cliBusy, setCliBusy] = useState(false);
  const [cliReport, setCliReport] = useState<BatchCommandReport | null>(null);

  const [promptEngine, setPromptEngine] = useState<AiEngine>(
    enabledAiEngines.includes(defaultAiEngine)
      ? defaultAiEngine
      : enabledAiEngines[0] ?? "claude"
  );
  const [promptText, setPromptText] = useState("");
  const [promptBusy, setPromptBusy] = useState(false);
  const [promptResults, setPromptResults] = useState<
    { id: string; name: string; ok: boolean; note: string }[]
  >([]);

  if (!open) return null;

  const projectIds = projects.map((p) => p.id);

  const handleRunCli = async (dryRun: boolean) => {
    const trimmed = command.trim();
    if (!trimmed || projectIds.length === 0) return;
    setCliBusy(true);
    try {
      const rep = await api.runBatchCommandOnProjects(projectIds, trimmed, {
        dryRun,
        maxConcurrency: 3,
        timeoutSecs: 30,
      });
      setCliReport(rep);
      if (!dryRun) {
        onToast(
          `批量命令完成：成功 ${rep.succeeded} · 失败 ${rep.failed} · 跳过 ${rep.skipped}`,
          rep.failed > 0 ? "info" : "success"
        );
      }
    } catch (e) {
      onToast(`批量执行失败: ${String(e)}`, "error");
    } finally {
      setCliBusy(false);
    }
  };

  const handleRunPromptBatch = async () => {
    const trimmed = promptText.trim();
    if (!trimmed || projects.length === 0) return;
    setPromptBusy(true);
    setPromptResults([]);
    const out: { id: string; name: string; ok: boolean; note: string }[] = [];
    for (const p of projects) {
      const name = projectTitle(p);
      if (p.isMissing) {
        out.push({ id: p.id, name, ok: false, note: "目录不存在，已跳过" });
        setPromptResults([...out]);
        continue;
      }
      try {
        const prompt = await renderProjectPrompt(trimmed, p);
        await launchEngineWithPrompt(promptEngine, p.path, prompt, name);
        out.push({
          id: p.id,
          name,
          ok: true,
          note: `已派发给 ${engineDisplayName(promptEngine)}`,
        });
      } catch (err) {
        out.push({ id: p.id, name, ok: false, note: String(err) });
      }
      setPromptResults([...out]);
    }
    setPromptBusy(false);
    const okCount = out.filter((r) => r.ok).length;
    onToast(
      `批量派发完成：已启动 ${okCount}/${projects.length} 个 ${engineDisplayName(promptEngine)} 会话`,
      okCount === projects.length ? "success" : "info"
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        data-testid="batch-mission-modal"
        className="flex max-h-[85vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--surface-panel)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Unified Header + Integrated Segmented Mode Switcher */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--border-hairline)] px-5 py-3">
          <div className="min-w-0">
            <h2 className="flex items-center gap-2 text-[14px] font-semibold tracking-tight text-[var(--text-primary)]">
              <Zap className="h-4 w-4 shrink-0 text-[var(--accent)]" />
              <span>跨项目批量任务派发</span>
              <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[11px] font-medium text-[var(--text-secondary)]">
                {projects.length} 项目
              </span>
            </h2>
            <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
              受控并行 CLI 巡检（并发 3 · 超时 30s · 支持预演）与批量 AI Prompt 派发
            </p>
          </div>
          <div className="flex items-center gap-2">
            <div className="inline-flex h-7 items-center rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setTab("cli")}
                className={`inline-flex h-6 items-center gap-1.5 rounded px-2.5 font-medium transition ${
                  tab === "cli"
                    ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Terminal className="h-3.5 w-3.5" />
                CLI 巡检
              </button>
              <button
                type="button"
                onClick={() => setTab("prompt")}
                className={`inline-flex h-6 items-center gap-1.5 rounded px-2.5 font-medium transition ${
                  tab === "prompt"
                    ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Send className="h-3.5 w-3.5" />
                AI Prompt
              </button>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭弹窗"
              className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto px-5 py-4 text-xs">
          {tab === "cli" ? (
            <>
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-[var(--text-muted)]">常用只读预设：</span>
                  {PRESET_COMMANDS.map((p) => (
                    <button
                      key={p.cmd}
                      type="button"
                      onClick={() => setCommand(p.cmd)}
                      className={`h-6 rounded-md border px-2 font-mono text-[11px] transition ${
                        command === p.cmd
                          ? "border-[var(--accent-border)] bg-[var(--accent-soft)] font-medium text-[var(--accent)]"
                          : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>

                <div className="flex items-center gap-2">
                  <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 transition focus-within:border-[var(--accent)]">
                    <span className="select-none font-mono text-xs font-semibold text-[var(--accent)]">
                      $
                    </span>
                    <input
                      type="text"
                      value={command}
                      onChange={(e) => setCommand(e.target.value)}
                      placeholder="输入要在每个项目根目录执行的命令..."
                      className="min-w-0 flex-1 bg-transparent font-mono text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                    />
                  </div>
                  <button
                    type="button"
                    disabled={cliBusy || !command.trim()}
                    onClick={() => void handleRunCli(true)}
                    className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)] disabled:opacity-40"
                  >
                    <Eye className="h-3.5 w-3.5" />
                    预演
                  </button>
                  <button
                    type="button"
                    disabled={cliBusy || !command.trim()}
                    onClick={() => void handleRunCli(false)}
                    className="pm-btn-primary inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md px-3.5 font-medium disabled:opacity-40"
                  >
                    {cliBusy ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Play className="h-3.5 w-3.5" />
                    )}
                    {cliBusy ? "执行中..." : "开始执行"}
                  </button>
                </div>
              </div>

              {cliReport && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between rounded-md border border-[var(--border-hairline)] bg-[var(--surface-subtle)]/65 px-3 py-1.5 text-[11px]">
                    <span className="font-medium text-[var(--text-primary)]">
                      {cliReport.dryRun ? "[预演结果] " : "[执行汇总] "}
                      成功 {cliReport.succeeded} · 失败 {cliReport.failed} · 跳过{" "}
                      {cliReport.skipped} / 共 {cliReport.total}
                    </span>
                    <code className="font-mono text-[11px] text-[var(--text-muted)]">
                      $ {cliReport.command}
                    </code>
                  </div>
                  <div className="space-y-2">
                    {cliReport.results.map((r) => (
                      <div
                        key={r.projectId}
                        className="rounded-[10px] border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-3"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-1.5">
                            {r.skippedReason ? (
                              <span className="rounded border border-[var(--tone-warn-border)] bg-[var(--tone-warn-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--tone-warn)]">
                                跳过
                              </span>
                            ) : r.ok ? (
                              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ok)]" />
                            ) : (
                              <XCircle className="h-3.5 w-3.5 shrink-0 text-[var(--tone-danger)]" />
                            )}
                            <span className="truncate font-semibold text-[var(--text-primary)]">
                              {r.projectName}
                            </span>
                            <span className="truncate font-mono text-[11px] text-[var(--text-muted)]">
                              {r.path}
                            </span>
                          </div>
                          {!cliReport.dryRun && !r.skippedReason && (
                            <span className="shrink-0 font-mono text-[11px] text-[var(--text-muted)]">
                              exit {r.exitCode ?? "?"} · {r.durationMs}ms
                            </span>
                          )}
                        </div>
                        {r.skippedReason && (
                          <p className="mt-1 text-[11px] text-[var(--tone-warn)]">
                            {r.skippedReason}
                          </p>
                        )}
                        {r.stdout && (
                          <pre className="mt-2 max-h-36 overflow-auto rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-2.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-[var(--text-primary)]">
                            {r.stdout}
                          </pre>
                        )}
                        {r.stderr && (
                          <pre className="mt-1.5 max-h-28 overflow-auto rounded-md border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] p-2.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-[var(--tone-danger)]">
                            {r.stderr}
                          </pre>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] text-[var(--text-muted)]">执行引擎：</span>
                {enabledAiEngines.map((eng) => (
                  <button
                    key={eng}
                    type="button"
                    onClick={() => setPromptEngine(eng)}
                    className={`h-7 rounded-md border px-2.5 text-[11px] font-medium transition ${
                      promptEngine === eng
                        ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                        : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {engineDisplayName(eng)}
                  </button>
                ))}
              </div>
              <PromptTemplatePicker onApply={setPromptText} />
              <p className="text-[11px] text-[var(--text-muted)]">派发时会按每个项目分别填入模板变量。</p>
              <textarea
                rows={4}
                value={promptText}
                onChange={(e) => setPromptText(e.target.value)}
                placeholder="输入要依次派发给已选项目的统一 Prompt（建议只读审查、依赖检查、文档核对等任务）..."
                className="w-full rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
              />
              <div className="flex items-center justify-between">
                <span className="text-[11px] text-[var(--text-muted)]">
                  将为 {projects.length} 个项目逐个创建 {engineDisplayName(promptEngine)} 会话
                </span>
                <button
                  type="button"
                  disabled={promptBusy || !promptText.trim()}
                  onClick={() => void handleRunPromptBatch()}
                  className="pm-btn-primary inline-flex h-8 items-center gap-1.5 rounded-md px-3.5 font-medium disabled:opacity-40"
                >
                  {promptBusy ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Send className="h-3.5 w-3.5" />
                  )}
                  {promptBusy ? "派发中..." : "开始批量派发"}
                </button>
              </div>
              {promptResults.length > 0 && (
                <div className="space-y-1.5">
                  {promptResults.map((r) => (
                    <div
                      key={r.id}
                      className="flex items-center justify-between rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2"
                    >
                      <span className="font-medium text-[var(--text-primary)]">
                        {r.name}
                      </span>
                      <span
                        className={
                          r.ok
                            ? "text-[var(--tone-ok)]"
                            : "text-[var(--tone-danger)]"
                        }
                      >
                        {r.note}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
