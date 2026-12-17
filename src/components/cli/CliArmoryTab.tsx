import {
  AlertTriangle,
  BookOpen,
  Bot,
  Check,
  CheckCircle2,
  Copy,
  Link2,
  Loader2,
  Play,
  RefreshCw,
  Send,
  ShieldAlert,
  Sparkles,
  Wrench,
  X,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";
import {
  engineDisplayName,
  getEnabledEngines,
  launchEngineWithPrompt,
} from "../../lib/aiEngine";
import {
  buildMultiCliTaskPrompt,
  type CliArmoryCard,
} from "../../lib/cliWorkbenchUtils";
import { formatLag } from "../../lib/promptBundle";
import {
  projectTitle,
  type AiEngine,
  type AppSettings,
  type ProjectView,
} from "../../types";

const ENGINE_SHORT_LABEL: Record<string, string> = {
  claude: "Claude",
  codex: "Codex",
  agy: "AGY",
};

export function CliArmoryTab({
  cards,
  projects,
  settings,
  search,
  syncingSkill,
  syncingAll,
  onSyncSkill,
  onSyncAllMissingSkills,
  onRunInWorkbench,
  onOpenManual,
  onCopyCommand,
  onOpenProject,
  onReinstallProjectCli,
  onBindCardToProject,
  onSwitchToMaturity,
  onOpenMaintenance,
  onToast,
}: {
  cards: CliArmoryCard[];
  projects: ProjectView[];
  settings: AppSettings;
  search: string;
  syncingSkill: string | null;
  syncingAll: boolean;
  onSyncSkill: (skillName: string, missingEngines: string[]) => void;
  onSyncAllMissingSkills: (
    targets: { skillName: string; missingEngines: string[] }[]
  ) => void;
  onRunInWorkbench: (command: string, defaultCwd?: string | null) => void;
  onOpenManual: (card: CliArmoryCard, initialTab: "help" | "skill") => void;
  onCopyCommand: (cmd: string) => void;
  onOpenProject?: (projectId: string) => void;
  onReinstallProjectCli: (card: CliArmoryCard) => void;
  onBindCardToProject: (card: CliArmoryCard) => void;
  onSwitchToMaturity: () => void;
  onOpenMaintenance: () => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [taskPrompt, setTaskPrompt] = useState("");
  const [dispatching, setDispatching] = useState(false);
  const [dispatchProjectId, setDispatchProjectId] = useState<string>("");
  const enabledEngines = getEnabledEngines(settings);
  const [dispatchEngine, setDispatchEngine] = useState<AiEngine>(
    settings.defaultAiEngine ?? enabledEngines[0] ?? "claude"
  );
  const promptInputRef = useRef<HTMLInputElement | null>(null);

  const q = search.trim().toLowerCase();
  const filteredCards = useMemo(() => {
    if (!q) return cards;
    return cards.filter(
      (c) =>
        c.command.toLowerCase().includes(q) ||
        c.title.toLowerCase().includes(q) ||
        (c.summary ?? "").toLowerCase().includes(q) ||
        (c.skillName ?? "").toLowerCase().includes(q)
    );
  }, [cards, q]);

  const selectedCards = useMemo(
    () => cards.filter((c) => selectedIds.includes(c.id)),
    [cards, selectedIds]
  );

  const activeProjects = useMemo(
    () =>
      projects
        .filter((p) => !p.isMissing && p.stage !== "archived")
        .sort((a, b) => projectTitle(a).localeCompare(projectTitle(b))),
    [projects]
  );

  const unsyncedTargets = useMemo(() => {
    const seen = new Set<string>();
    const out: { skillName: string; missingEngines: string[] }[] = [];
    for (const c of cards) {
      if (c.skillName && c.missingEngines.length > 0 && !seen.has(c.skillName)) {
        seen.add(c.skillName);
        out.push({ skillName: c.skillName, missingEngines: c.missingEngines });
      }
    }
    return out;
  }, [cards]);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
    );
  };

  const quickFocusDispatchWithCard = (card: CliArmoryCard) => {
    setSelectedIds((prev) => (prev.includes(card.id) ? prev : [...prev, card.id]));
    if (card.projectId && !dispatchProjectId) {
      setDispatchProjectId(card.projectId);
    }
    window.setTimeout(() => {
      promptInputRef.current?.focus();
    }, 30);
  };

  const handleDispatchAi = async () => {
    if (selectedCards.length === 0) {
      onToast("请先勾选至少 1 个下方 CLI 工具卡片", "info");
      return;
    }
    const targetProject =
      activeProjects.find((p) => p.id === dispatchProjectId) ??
      (selectedCards.length === 1 && selectedCards[0].projectId
        ? activeProjects.find((p) => p.id === selectedCards[0].projectId)
        : undefined) ??
      activeProjects[0];

    const cwd =
      targetProject?.path ??
      selectedCards.find((c) => c.projectPath)?.projectPath ??
      "";
    if (!cwd) {
      onToast("请选择一个执行目录（任意纳管项目）", "error");
      return;
    }

    const prompt = buildMultiCliTaskPrompt(selectedCards, taskPrompt);
    const label = selectedCards.map((c) => c.command).join(" + ");
    setDispatching(true);
    try {
      await launchEngineWithPrompt(
        dispatchEngine,
        cwd,
        prompt,
        `CLI 协同：${label}`
      );
      onToast(
        `已派发给 ${engineDisplayName(dispatchEngine)}（已装配：${label}）`,
        "success"
      );
      setTaskPrompt("");
    } catch (err) {
      onToast(`派发 AI 失败: ${String(err)}`, "error");
    } finally {
      setDispatching(false);
    }
  };

  return (
    <div data-testid="cli-armory-tab" className="space-y-4">
      {/* Multi-Tool AI Dispatch Bar */}
      <section className="rounded-xl border border-[var(--accent-border)] bg-[var(--surface-panel)] p-4 shadow-2xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Bot className="h-4 w-4 text-[var(--accent)]" />
            <span className="text-xs font-semibold text-[var(--text-primary)]">
              一键装配工具 · 派 AI 干活
            </span>
            <span className="text-[11px] text-[var(--text-muted)]">
              勾选下方 1~N 个 CLI 工具，自动注入对应 SKILL.md 规范并启动 AI 执行
            </span>
          </div>
          {selectedCards.length > 0 && (
            <button
              type="button"
              onClick={() => setSelectedIds([])}
              className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              清空已选 ({selectedCards.length})
            </button>
          )}
        </div>

        {/* Selected weapon chips */}
        {selectedCards.length > 0 && (
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            {selectedCards.map((c) => (
              <span
                key={c.id}
                className="inline-flex items-center gap-1 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-0.5 font-mono text-[11px] font-medium text-[var(--accent)]"
              >
                {c.command}
                <button
                  type="button"
                  onClick={() => toggleSelect(c.id)}
                  className="hover:text-rose-500"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        )}

        {/* Input row */}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <input
            ref={promptInputRef}
            type="text"
            value={taskPrompt}
            onChange={(e) => setTaskPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void handleDispatchAi();
              }
            }}
            placeholder={
              selectedCards.length > 0
                ? `输入要让 AI 用 ${selectedCards.map((c) => c.command).join(" + ")} 完成的任务…`
                : "先点选下方卡片，或输入任务描述（例如：体检当前试算表并汇总待改项）"
            }
            className="min-w-[240px] flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none focus:border-[var(--accent)]"
          />
          <select
            value={dispatchProjectId}
            onChange={(e) => setDispatchProjectId(e.target.value)}
            title="选择 AI 执行的工作目录（留空则自动使用所选 CLI 对应项目）"
            className="max-w-[180px] rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-2 text-xs text-[var(--text-secondary)] outline-none"
          >
            <option value="">工作目录：自动</option>
            {activeProjects.map((p) => (
              <option key={p.id} value={p.id}>
                {projectTitle(p)}
              </option>
            ))}
          </select>
          <select
            value={dispatchEngine}
            onChange={(e) => setDispatchEngine(e.target.value as AiEngine)}
            className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-2 text-xs font-medium text-[var(--text-primary)] outline-none"
          >
            {enabledEngines.map((eng) => (
              <option key={eng} value={eng}>
                {engineDisplayName(eng)}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={dispatching || selectedCards.length === 0}
            onClick={() => void handleDispatchAi()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-3.5 py-2 text-xs font-medium text-white transition hover:bg-[var(--accent-solid-hover)] disabled:opacity-45"
          >
            {dispatching ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Send className="h-3.5 w-3.5" />
            )}
            派 AI 执行
          </button>
        </div>
      </section>

      {/* Cross-Engine Skill Sync Alert Strip */}
      {unsyncedTargets.length > 0 && (
        <div
          data-testid="cli-unsynced-banner"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/35 bg-amber-500/[0.08] px-4 py-2.5 text-xs"
        >
          <div className="flex items-center gap-2 text-amber-900 dark:text-amber-200">
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-500" />
            <span>
              发现 <strong>{unsyncedTargets.length}</strong> 个 CLI 的配套 Skill 尚未同步到全部活跃引擎（如 Claude / Codex 看不见这些工具，会导致 AI 无法自主调用）。
            </span>
          </div>
          <button
            type="button"
            data-testid="cli-sync-all-skills-btn"
            disabled={syncingAll || Boolean(syncingSkill)}
            onClick={() => onSyncAllMissingSkills(unsyncedTargets)}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-700 disabled:opacity-50"
          >
            {syncingAll ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5" />
            )}
            一键同步全部到缺失引擎 ({unsyncedTargets.length})
          </button>
        </div>
      )}

      {/* Capability Cards Grid */}
      {filteredCards.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[var(--border-hairline)] bg-[var(--surface-panel)] px-6 py-10 text-center text-xs text-[var(--text-muted)]">
          {q ? (
            "没有匹配当前搜索词的可用 CLI 工具。"
          ) : (
            <div className="space-y-2">
              <p>武器库里还没有已就绪的 CLI 工具。</p>
              <div className="flex justify-center gap-2">
                <button
                  type="button"
                  onClick={onSwitchToMaturity}
                  className="rounded-lg bg-[var(--accent-solid)] px-3 py-1.5 font-medium text-white hover:bg-[var(--accent-solid-hover)]"
                >
                  前往「研发与门禁」认领或孵化
                </button>
                <button
                  type="button"
                  onClick={onOpenMaintenance}
                  className="rounded-lg border border-[var(--border-hairline)] px-3 py-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                >
                  查看本机安装源
                </button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2 xl:grid-cols-3">
          {filteredCards.map((card) => {
            const selected = selectedIds.includes(card.id);
            const isSyncing = syncingSkill === card.skillName;
            return (
              <article
                key={card.id}
                data-testid={`cli-armory-card-${card.command}`}
                className={`group flex flex-col justify-between rounded-xl border bg-[var(--surface-panel)] p-4 transition ${
                  selected
                    ? "border-[var(--accent)] ring-1 ring-[var(--accent-border)]"
                    : "border-[var(--border-hairline)] hover:border-[var(--border-strong)]"
                }`}
              >
                <div className="space-y-2.5">
                  {/* Card Top Row */}
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <button
                        type="button"
                        onClick={() => toggleSelect(card.id)}
                        title={selected ? "取消勾选" : "勾选加入多工具 AI 协同"}
                        className={`flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded border transition ${
                          selected
                            ? "border-[var(--accent)] bg-[var(--accent-solid)] text-white"
                            : "border-[var(--border-strong)] bg-[var(--surface-base)] hover:border-[var(--accent)]"
                        }`}
                      >
                        {selected && <Check className="h-3 w-3" />}
                      </button>
                      <code className="truncate rounded-md bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-xs font-semibold text-[var(--accent)]">
                        {card.command}
                      </code>
                      {card.kind === "project" && card.projectId ? (
                        <button
                          type="button"
                          onClick={() => onOpenProject?.(card.projectId!)}
                          className="truncate text-xs font-medium text-[var(--text-primary)] hover:text-[var(--accent)] hover:underline"
                          title="打开所属项目详情"
                        >
                          {card.projectName}
                        </button>
                      ) : (
                        <span className="truncate text-xs font-medium text-[var(--text-secondary)]">
                          {card.title}
                        </span>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      {card.status === "ready" ? (
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                          <CheckCircle2 className="h-2.5 w-2.5" />
                          就绪
                        </span>
                      ) : card.status === "stale" ? (
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                          <AlertTriangle className="h-2.5 w-2.5" />
                          落后
                          {card.staleSeconds ? ` ${formatLag(card.staleSeconds)}` : ""}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-rose-500/15 px-2 py-0.5 text-[10px] font-medium text-rose-700 dark:text-rose-300">
                          <ShieldAlert className="h-2.5 w-2.5" />
                          未安装
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Capability Summary */}
                  <p className="line-clamp-2 min-h-[2.5em] text-[12px] leading-relaxed text-[var(--text-secondary)]">
                    {card.summary ||
                      (card.kind === "project"
                        ? "已绑定的项目伴生 CLI，可直接在命令工作台运行或派发给 AI 调用。"
                        : "已安装的本机 CLI 工具，支持查看 --help / SKILL.md 并直接执行。")}
                  </p>

                  {/* Multi-Engine Skill Visibility Matrix */}
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)]/80 bg-[var(--surface-base)]/60 px-2.5 py-1.5">
                    <div className="flex flex-wrap items-center gap-2 text-[10.5px]">
                      <span className="text-[var(--text-muted)]">引擎可见:</span>
                      {card.skillFound && card.engineVisibility.length > 0 ? (
                        card.engineVisibility.map((ev) => (
                          <span
                            key={ev.engine}
                            title={
                              ev.visible
                                ? `${ENGINE_SHORT_LABEL[ev.engine] ?? ev.engine} 已加载：${ev.targetPath ?? ""}`
                                : `${ENGINE_SHORT_LABEL[ev.engine] ?? ev.engine} 尚未同步此 Skill`
                            }
                            className={`inline-flex items-center gap-1 font-medium ${
                              ev.visible
                                ? "text-emerald-700 dark:text-emerald-300"
                                : "text-amber-700 dark:text-amber-300"
                            }`}
                          >
                            <span
                              className={`h-1.5 w-1.5 rounded-full ${
                                ev.visible ? "bg-emerald-500" : "bg-amber-500"
                              }`}
                            />
                            {ENGINE_SHORT_LABEL[ev.engine] ?? ev.engine}
                          </span>
                        ))
                      ) : (
                        <span className="text-[var(--text-muted)]">缺配套 Skill</span>
                      )}
                    </div>
                    {card.skillName && card.missingEngines.length > 0 && (
                      <button
                        type="button"
                        disabled={isSyncing || syncingAll}
                        onClick={() =>
                          onSyncSkill(card.skillName!, card.missingEngines)
                        }
                        className="inline-flex items-center gap-1 rounded bg-amber-500/18 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 hover:bg-amber-500/30 disabled:opacity-50 dark:text-amber-200"
                      >
                        {isSyncing ? (
                          <Loader2 className="h-2.5 w-2.5 animate-spin" />
                        ) : (
                          <Sparkles className="h-2.5 w-2.5" />
                        )}
                        同步
                      </button>
                    )}
                  </div>

                  {/* Subtle meta chips */}
                  <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                    <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[var(--text-muted)]">
                      {card.kind === "project"
                        ? "项目伴生"
                        : card.kind === "local_skill"
                        ? "自研待认领"
                        : "本机工具"}
                    </span>
                    {card.version && (
                      <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[var(--text-secondary)]">
                        {card.version}
                      </span>
                    )}
                    {card.skillStale && (
                      <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[var(--accent)]">
                        Skill 可能落后
                      </span>
                    )}
                    {card.kind !== "project" && (
                      <button
                        type="button"
                        onClick={() => onBindCardToProject(card)}
                        className="inline-flex items-center gap-0.5 text-[var(--accent)] hover:underline"
                        title="归属到项目以启用源码陈旧检测与一键重装"
                      >
                        <Link2 className="h-2.5 w-2.5" />
                        绑到项目
                      </button>
                    )}
                  </div>
                </div>

                {/* Card Footer Actions */}
                <div className="mt-3.5 flex items-center justify-between gap-1.5 border-t border-[var(--border-hairline)]/70 pt-3">
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={!card.available}
                      onClick={() =>
                        onRunInWorkbench(card.command, card.projectPath)
                      }
                      className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-solid)] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-40"
                    >
                      <Play className="h-3 w-3" />
                      跑命令
                    </button>
                    <button
                      type="button"
                      onClick={() => quickFocusDispatchWithCard(card)}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-1 text-[11px] font-medium text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
                    >
                      <Bot className="h-3 w-3" />
                      派 AI
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        onOpenManual(card, card.skillPath ? "skill" : "help")
                      }
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                    >
                      <BookOpen className="h-3 w-3" />
                      手册
                    </button>
                  </div>

                  <div className="flex items-center gap-1">
                    {card.kind === "project" &&
                      (card.status === "stale" || card.status === "missing") && (
                        <button
                          type="button"
                          onClick={() => onReinstallProjectCli(card)}
                          title="重装更新二进制"
                          className="rounded-md bg-amber-500/15 p-1 text-amber-700 hover:bg-amber-500/25 dark:text-amber-300"
                        >
                          <Wrench className="h-3.5 w-3.5" />
                        </button>
                      )}
                    <button
                      type="button"
                      onClick={() => onCopyCommand(card.command)}
                      title="复制命令名"
                      className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                    >
                      <Copy className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
