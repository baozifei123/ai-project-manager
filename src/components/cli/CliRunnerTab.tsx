import {
  AlertTriangle,
  Bookmark,
  BookmarkPlus,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Code2,
  Copy,
  FolderOpen,
  History,
  Loader2,
  Play,
  RefreshCw,
  ShieldAlert,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api, copyTextToClipboard } from "../../api";
import {
  assessCliWriteRisk,
  tokenizeCliArgs,
  type CliArmoryCard,
} from "../../lib/cliWorkbenchUtils";
import type {
  AppSettings,
  CliCommandTree,
  CliRecipe,
  CliRunResult,
} from "../../types";

interface RunHistoryItem {
  id: string;
  command: string;
  args: string[];
  cwd: string | null;
  ranAt: string;
  result: CliRunResult;
}

function JsonTreeNode({
  name,
  value,
  depth = 0,
}: {
  name?: string;
  value: unknown;
  depth?: number;
}) {
  const [expanded, setExpanded] = useState(depth < 2);

  if (value === null) {
    return (
      <div className="font-mono text-[11.5px] leading-relaxed">
        {name !== undefined && (
          <span className="text-sky-700 dark:text-sky-300">"{name}": </span>
        )}
        <span className="text-zinc-400">null</span>
      </div>
    );
  }
  if (typeof value === "boolean" || typeof value === "number") {
    return (
      <div className="font-mono text-[11.5px] leading-relaxed">
        {name !== undefined && (
          <span className="text-sky-700 dark:text-sky-300">"{name}": </span>
        )}
        <span className="text-amber-700 dark:text-amber-300">
          {String(value)}
        </span>
      </div>
    );
  }
  if (typeof value === "string") {
    return (
      <div className="font-mono text-[11.5px] leading-relaxed break-all">
        {name !== undefined && (
          <span className="text-sky-700 dark:text-sky-300">"{name}": </span>
        )}
        <span className="text-emerald-700 dark:text-emerald-300">
          "{value.length > 260 ? `${value.slice(0, 260)}…` : value}"
        </span>
      </div>
    );
  }

  const isArr = Array.isArray(value);
  const entries = isArr
    ? (value as unknown[]).map((v, i) => [String(i), v] as const)
    : Object.entries(value as Record<string, unknown>);

  return (
    <div className="font-mono text-[11.5px] leading-relaxed">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="inline-flex items-center gap-0.5 text-left hover:underline"
      >
        {expanded ? (
          <ChevronDown className="h-3 w-3 text-[var(--text-muted)]" />
        ) : (
          <ChevronRight className="h-3 w-3 text-[var(--text-muted)]" />
        )}
        {name !== undefined && (
          <span className="text-sky-700 dark:text-sky-300">"{name}": </span>
        )}
        <span className="text-[var(--text-muted)]">
          {isArr ? `[${entries.length}]` : `{${entries.length}}`}
        </span>
      </button>
      {expanded && entries.length > 0 && (
        <div className="ml-4 border-l border-[var(--border-hairline)] pl-2.5">
          {entries.slice(0, 120).map(([k, v]) => (
            <JsonTreeNode key={k} name={isArr ? undefined : k} value={v} depth={depth + 1} />
          ))}
          {entries.length > 120 && (
            <div className="text-[10.5px] text-[var(--text-muted)]">
              … 其余 {entries.length - 120} 项已折叠，请切「原始输出」查看完整内容
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function CliRunnerTab({
  cards,
  settings,
  selectedCommand,
  initialCwd,
  onSelectCommand,
  onSettingsSaved,
  onToast,
}: {
  cards: CliArmoryCard[];
  settings: AppSettings;
  selectedCommand: string;
  initialCwd?: string | null;
  onSelectCommand: (cmd: string) => void;
  onSettingsSaved?: (next: AppSettings) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const runnableCards = useMemo(
    () => cards.filter((c) => c.available),
    [cards]
  );

  const activeCmd = useMemo(() => {
    if (
      selectedCommand &&
      runnableCards.some((c) => c.command === selectedCommand)
    ) {
      return selectedCommand;
    }
    return runnableCards[0]?.command ?? "";
  }, [selectedCommand, runnableCards]);

  const activeCard = useMemo(
    () => runnableCards.find((c) => c.command === activeCmd) ?? null,
    [runnableCards, activeCmd]
  );

  const [treeCache, setTreeCache] = useState<Record<string, CliCommandTree>>({});
  const [loadingTree, setLoadingTree] = useState(false);
  const [treeError, setTreeError] = useState<string | null>(null);

  const [argsInput, setArgsInput] = useState("");
  const [cwdInput, setCwdInput] = useState(initialCwd ?? "");
  const [running, setRunning] = useState(false);
  const [confirmWrite, setConfirmWrite] = useState(false);
  const [outputMode, setOutputMode] = useState<"json" | "raw">("json");
  const [lastResult, setLastResult] = useState<CliRunResult | null>(null);
  const [history, setHistory] = useState<RunHistoryItem[]>([]);

  // Save recipe inline state
  const [savingRecipeLabel, setSavingRecipeLabel] = useState<string | null>(null);

  useEffect(() => {
    if (initialCwd) {
      setCwdInput(initialCwd);
    } else if (activeCard?.projectPath && !cwdInput) {
      setCwdInput(activeCard.projectPath);
    }
  }, [initialCwd, activeCard?.projectPath]);

  const loadCommandTree = useCallback(
    async (cmd: string, force = false) => {
      if (!cmd) return;
      if (!force && treeCache[cmd]) {
        setTreeError(null);
        return;
      }
      setLoadingTree(true);
      setTreeError(null);
      try {
        const tree = await api.inspectCliCommands(cmd);
        setTreeCache((prev) => ({ ...prev, [cmd]: tree }));
      } catch (err) {
        setTreeError(String(err));
      } finally {
        setLoadingTree(false);
      }
    },
    [treeCache]
  );

  useEffect(() => {
    if (activeCmd) {
      void loadCommandTree(activeCmd, false);
    }
  }, [activeCmd, loadCommandTree]);

  const activeTree = activeCmd ? treeCache[activeCmd] ?? null : null;
  const parsedArgs = useMemo(() => tokenizeCliArgs(argsInput), [argsInput]);
  const writeRisk = useMemo(() => assessCliWriteRisk(parsedArgs), [parsedArgs]);

  useEffect(() => {
    setConfirmWrite(false);
  }, [argsInput, activeCmd]);

  const commandRecipes = useMemo(
    () =>
      (settings.cliRecipes ?? []).filter(
        (r) => r.command.toLowerCase() === activeCmd.toLowerCase()
      ),
    [settings.cliRecipes, activeCmd]
  );

  const parsedJsonValue = useMemo(() => {
    if (!lastResult?.isJson) return null;
    try {
      return JSON.parse(lastResult.stdout.trim()) as unknown;
    } catch {
      return null;
    }
  }, [lastResult]);

  const toggleFlag = (flag: string) => {
    const tokens = tokenizeCliArgs(argsInput);
    if (tokens.includes(flag)) {
      setArgsInput(tokens.filter((t) => t !== flag).join(" "));
    } else {
      setArgsInput([...tokens, flag].join(" "));
    }
  };

  const handleRun = async (overrideArgs?: string[], overrideCwd?: string | null) => {
    if (!activeCmd) return;
    const argsToRun = overrideArgs ?? parsedArgs;
    const risk = assessCliWriteRisk(argsToRun);
    if (risk.isMutating && !risk.hasDryRun && !confirmWrite && !overrideArgs) {
      onToast(
        "检测到写操作关键词，请先追加 --dry-run 预演，或勾选下方确认后执行",
        "info"
      );
      return;
    }
    setRunning(true);
    try {
      const effectiveCwd =
        overrideCwd !== undefined
          ? overrideCwd
          : cwdInput.trim() || null;
      const res = await api.runCliCommand(activeCmd, argsToRun, effectiveCwd, 30);
      setLastResult(res);
      setOutputMode(res.isJson ? "json" : "raw");
      setHistory((prev) =>
        [
          {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            command: activeCmd,
            args: argsToRun,
            cwd: effectiveCwd,
            ranAt: new Date().toLocaleTimeString(),
            result: res,
          },
          ...prev,
        ].slice(0, 20)
      );
      if (!res.ok) {
        onToast(`命令返回非零退出码 (${res.exitCode ?? "?"})`, "error");
      }
    } catch (err) {
      onToast(`执行失败: ${String(err)}`, "error");
    } finally {
      setRunning(false);
    }
  };

  const handleSaveRecipe = async () => {
    const label = (savingRecipeLabel ?? "").trim();
    if (!label || !activeCmd) return;
    const newRecipe: CliRecipe = {
      id: `rcp-${Date.now()}`,
      command: activeCmd,
      label,
      args: parsedArgs,
      cwd: cwdInput.trim() || null,
      dryRunDefault: parsedArgs.includes("--dry-run"),
    };
    const nextSettings: AppSettings = {
      ...settings,
      cliRecipes: [...(settings.cliRecipes ?? []), newRecipe],
    };
    try {
      const saved = await api.saveSettings(nextSettings);
      onSettingsSaved?.(saved);
      setSavingRecipeLabel(null);
      onToast(`已收藏快捷指令「${label}」`, "success");
    } catch (err) {
      onToast(`保存快捷指令失败: ${String(err)}`, "error");
    }
  };

  const handleDeleteRecipe = async (recipeId: string) => {
    const nextSettings: AppSettings = {
      ...settings,
      cliRecipes: (settings.cliRecipes ?? []).filter((r) => r.id !== recipeId),
    };
    try {
      const saved = await api.saveSettings(nextSettings);
      onSettingsSaved?.(saved);
      onToast("已删除快捷指令", "info");
    } catch (err) {
      onToast(`删除失败: ${String(err)}`, "error");
    }
  };

  if (runnableCards.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-[var(--border-hairline)] bg-[var(--surface-panel)] p-10 text-center text-xs text-[var(--text-muted)]">
        当前没有本机可用的 CLI 工具，请先安装或在「安装源与维护」中检查 PATH。
      </div>
    );
  }

  return (
    <div
      data-testid="cli-runner-tab"
      className="grid grid-cols-1 gap-4 lg:grid-cols-12"
    >
      {/* Left Rail: Tool Picker + Subcommand Tree + Recipes */}
      <aside className="space-y-3.5 lg:col-span-4 xl:col-span-3">
        {/* Tool selector */}
        <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-3.5">
          <div className="mb-2 flex items-center justify-between text-[11px] font-semibold text-[var(--text-muted)]">
            <span>选择 CLI 工具 ({runnableCards.length})</span>
            {activeCmd && (
              <button
                type="button"
                onClick={() => void loadCommandTree(activeCmd, true)}
                disabled={loadingTree}
                title="重新解析 --help 子命令"
                className="inline-flex items-center gap-1 text-[10.5px] font-normal text-sky-600 hover:underline dark:text-sky-400"
              >
                <RefreshCw
                  className={`h-3 w-3 ${loadingTree ? "animate-spin" : ""}`}
                />
                重扫命令
              </button>
            )}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {runnableCards.map((c) => {
              const active = c.command === activeCmd;
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => {
                    onSelectCommand(c.command);
                    if (c.projectPath) setCwdInput(c.projectPath);
                  }}
                  className={`rounded-lg border px-2.5 py-1 font-mono text-[11.5px] font-medium transition ${
                    active
                      ? "border-sky-500 bg-sky-500/12 text-sky-700 dark:text-sky-300"
                      : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {c.command}
                </button>
              );
            })}
          </div>
        </section>

        {/* Parsed Subcommand Tree */}
        <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-3.5">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-[11px] font-semibold text-[var(--text-muted)]">
              子命令速查（点选填入）
            </span>
            {activeTree && (
              <span className="font-mono text-[10px] text-[var(--text-muted)]">
                {activeTree.subcommands.length} 项
              </span>
            )}
          </div>
          {loadingTree ? (
            <div className="flex items-center gap-2 py-6 text-xs text-[var(--text-muted)]">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-500" />
              正在解析 {activeCmd} --help…
            </div>
          ) : treeError ? (
            <div className="rounded-lg bg-rose-500/10 p-2.5 text-[11px] text-rose-700 dark:text-rose-300">
              {treeError}
            </div>
          ) : activeTree && activeTree.subcommands.length > 0 ? (
            <div className="max-h-64 space-y-1 overflow-y-auto pr-1">
              {activeTree.subcommands.map((sub) => (
                <button
                  key={sub.name}
                  type="button"
                  onClick={() => {
                    const suffix = activeTree.supportsJson ? " --json" : "";
                    setArgsInput(`${sub.name}${suffix}`);
                  }}
                  className="flex w-full flex-col rounded-lg border border-transparent px-2.5 py-1.5 text-left transition hover:border-[var(--border-hairline)] hover:bg-[var(--surface-subtle)]/70"
                >
                  <code className="font-mono text-[11.5px] font-semibold text-sky-700 dark:text-sky-300">
                    {sub.name}
                  </code>
                  <span className="line-clamp-2 text-[10.5px] text-[var(--text-muted)]">
                    {sub.description}
                  </span>
                </button>
              ))}
            </div>
          ) : (
            <p className="py-3 text-[11px] text-[var(--text-muted)]">
              未解析到标准子命令表，可直接在右侧输入参数或点 `--help` 试跑。
            </p>
          )}
        </section>

        {/* Saved Recipes */}
        <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-3.5">
          <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold text-[var(--text-muted)]">
            <Bookmark className="h-3.5 w-3.5 text-indigo-500" />
            常用快捷指令 ({commandRecipes.length})
          </div>
          {commandRecipes.length === 0 ? (
            <p className="text-[11px] text-[var(--text-muted)]">
              调通一个常用命令后，点右侧「收藏」即可一键复用。
            </p>
          ) : (
            <div className="space-y-1.5">
              {commandRecipes.map((r) => (
                <div
                  key={r.id}
                  className="flex items-center justify-between gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs"
                >
                  <button
                    type="button"
                    onClick={() => {
                      setArgsInput(r.args.join(" "));
                      if (r.cwd) setCwdInput(r.cwd);
                    }}
                    className="min-w-0 flex-1 text-left"
                  >
                    <div className="truncate font-medium text-[var(--text-primary)]">
                      {r.label}
                    </div>
                    <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                      {r.command} {r.args.join(" ")}
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDeleteRecipe(r.id)}
                    title="删除收藏"
                    className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-600"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>
      </aside>

      {/* Right Main Panel: Command Builder + Output + History */}
      <div className="space-y-4 lg:col-span-8 xl:col-span-9">
        <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]">
              <Terminal className="h-4 w-4 text-sky-500" />
              <code className="font-mono">{activeCmd}</code>
              {activeCard?.summary && (
                <span className="max-w-md truncate font-normal text-[var(--text-muted)]">
                  · {activeCard.summary}
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              {(["--json", "--dry-run", "--help"] as const).map((flag) => {
                const active = parsedArgs.includes(flag);
                return (
                  <button
                    key={flag}
                    type="button"
                    onClick={() => toggleFlag(flag)}
                    className={`rounded-md border px-2 py-0.5 font-mono text-[10.5px] transition ${
                      active
                        ? "border-sky-500 bg-sky-500/15 font-semibold text-sky-700 dark:text-sky-300"
                        : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {flag}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Command & Args input */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex min-w-[260px] flex-1 items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 font-mono text-xs focus-within:border-sky-500">
              <span className="mr-2 shrink-0 select-none font-semibold text-sky-600 dark:text-sky-400">
                $ {activeCmd}
              </span>
              <input
                type="text"
                data-testid="cli-runner-args-input"
                value={argsInput}
                onChange={(e) => setArgsInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleRun();
                  }
                }}
                placeholder="输入子命令与参数，如 project list --json 或 --help"
                className="min-w-0 flex-1 bg-transparent text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
              />
              {argsInput && (
                <button
                  type="button"
                  onClick={() => setArgsInput("")}
                  className="ml-1 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={() => setSavingRecipeLabel(argsInput || `${activeCmd} 常用命令`)}
              title="收藏当前命令为快捷指令"
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-2 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
            >
              <BookmarkPlus className="h-3.5 w-3.5 text-indigo-500" />
              收藏
            </button>
            <button
              type="button"
              data-testid="cli-runner-exec-btn"
              disabled={running || (writeRisk.isMutating && !writeRisk.hasDryRun && !confirmWrite)}
              onClick={() => void handleRun()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-4 py-2 text-xs font-medium text-white transition hover:bg-sky-700 disabled:opacity-45"
            >
              {running ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Play className="h-3.5 w-3.5" />
              )}
              {running ? "执行中…" : "执行"}
            </button>
          </div>

          {/* Optional Working Directory */}
          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            <span className="text-[var(--text-muted)]">工作目录（可选）：</span>
            <input
              type="text"
              value={cwdInput}
              onChange={(e) => setCwdInput(e.target.value)}
              placeholder="留空则使用默认目录"
              className="min-w-[200px] flex-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 font-mono text-[11px] text-[var(--text-secondary)] outline-none"
            />
            <button
              type="button"
              onClick={async () => {
                const picked = await api.pickDirectory("选择 CLI 执行工作目录");
                if (picked) setCwdInput(picked);
              }}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
            >
              <FolderOpen className="h-3 w-3" />
              选择目录
            </button>
          </div>

          {/* Inline Recipe Save Prompt */}
          {savingRecipeLabel !== null && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-indigo-500/35 bg-indigo-500/[0.06] px-3 py-2 text-xs">
              <span className="font-medium text-indigo-700 dark:text-indigo-300">
                收藏名称：
              </span>
              <input
                type="text"
                value={savingRecipeLabel}
                onChange={(e) => setSavingRecipeLabel(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void handleSaveRecipe();
                }}
                className="min-w-[180px] flex-1 rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-xs outline-none"
              />
              <button
                type="button"
                onClick={() => void handleSaveRecipe()}
                className="rounded bg-indigo-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-indigo-700"
              >
                保存
              </button>
              <button
                type="button"
                onClick={() => setSavingRecipeLabel(null)}
                className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                取消
              </button>
            </div>
          )}

          {/* Write-Risk Safety Guardrail */}
          {writeRisk.isMutating && !writeRisk.hasDryRun && (
            <div
              data-testid="cli-write-risk-banner"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200"
            >
              <div className="flex items-center gap-2">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-500" />
                <span>
                  检测到可能的写操作（<code className="font-mono">{writeRisk.matchedTokens.join(", ")}</code>），建议先用 <code className="font-mono">--dry-run</code> 预演。
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => toggleFlag("--dry-run")}
                  className="rounded-md bg-amber-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-amber-700"
                >
                  追加 --dry-run 预演
                </button>
                <label className="inline-flex cursor-pointer items-center gap-1 text-[11px]">
                  <input
                    type="checkbox"
                    checked={confirmWrite}
                    onChange={(e) => setConfirmWrite(e.target.checked)}
                    className="rounded accent-amber-600"
                  />
                  确认直接写入
                </label>
              </div>
            </div>
          )}
        </section>

        {/* Output Viewer */}
        <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--surface-base)]/60 px-4 py-2 text-xs">
            <div className="flex items-center gap-2">
              {lastResult ? (
                <>
                  {lastResult.ok ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10.5px] font-medium text-emerald-700 dark:text-emerald-300">
                      <CheckCircle2 className="h-3 w-3" />
                      成功 (exit {lastResult.exitCode ?? 0})
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/15 px-2 py-0.5 text-[10.5px] font-medium text-rose-700 dark:text-rose-300">
                      <ShieldAlert className="h-3 w-3" />
                      失败 (exit {lastResult.exitCode ?? "?"})
                    </span>
                  )}
                  <span className="inline-flex items-center gap-1 font-mono text-[10.5px] text-[var(--text-muted)]">
                    <Clock className="h-3 w-3" />
                    {lastResult.durationMs} ms
                  </span>
                  <code className="max-w-xs truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                    {lastResult.executedPreview}
                  </code>
                </>
              ) : (
                <span className="text-[var(--text-muted)]">执行结果</span>
              )}
            </div>

            {lastResult && (
              <div className="flex items-center gap-1.5">
                {lastResult.isJson && (
                  <div className="inline-flex rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-0.5 text-[10.5px]">
                    <button
                      type="button"
                      onClick={() => setOutputMode("json")}
                      className={`inline-flex items-center gap-1 rounded px-2 py-0.5 ${
                        outputMode === "json"
                          ? "bg-sky-500/15 font-medium text-sky-700 dark:text-sky-300"
                          : "text-[var(--text-muted)]"
                      }`}
                    >
                      <Code2 className="h-3 w-3" />
                      JSON 树
                    </button>
                    <button
                      type="button"
                      onClick={() => setOutputMode("raw")}
                      className={`rounded px-2 py-0.5 ${
                        outputMode === "raw"
                          ? "bg-sky-500/15 font-medium text-sky-700 dark:text-sky-300"
                          : "text-[var(--text-muted)]"
                      }`}
                    >
                      原文
                    </button>
                  </div>
                )}
                <button
                  type="button"
                  onClick={() => {
                    const payload = lastResult.stdout || lastResult.stderr;
                    copyTextToClipboard(payload)
                      .then(() => onToast("已复制输出结果", "success"))
                      .catch(() => onToast("复制失败", "error"));
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                >
                  <Copy className="h-3 w-3" />
                  复制输出
                </button>
              </div>
            )}
          </div>

          <div className="max-h-[420px] min-h-[180px] overflow-auto p-4">
            {running ? (
              <div className="flex items-center justify-center gap-2 py-12 text-xs text-[var(--text-muted)]">
                <Loader2 className="h-4 w-4 animate-spin text-sky-500" />
                正在执行 {activeCmd} {argsInput}…
              </div>
            ) : !lastResult ? (
              <div className="py-12 text-center text-xs text-[var(--text-muted)]">
                点选左侧子命令或输入参数后点击「执行」，JSON 输出将自动渲染为可折叠结构树。
              </div>
            ) : (
              <div className="space-y-3">
                {lastResult.stdout.trim() && (
                  outputMode === "json" && parsedJsonValue !== null ? (
                    <JsonTreeNode value={parsedJsonValue} />
                  ) : (
                    <pre className="whitespace-pre-wrap break-words font-mono text-[11.5px] leading-relaxed text-[var(--text-secondary)]">
                      {lastResult.stdout}
                    </pre>
                  )
                )}
                {lastResult.stderr.trim() && (
                  <div className="rounded-lg border border-rose-500/30 bg-rose-500/[0.06] p-3">
                    <div className="mb-1 text-[10.5px] font-semibold text-rose-600 dark:text-rose-300">
                      stderr
                    </div>
                    <pre className="whitespace-pre-wrap break-words font-mono text-[11px] text-rose-700 dark:text-rose-300">
                      {lastResult.stderr}
                    </pre>
                  </div>
                )}
                {!lastResult.stdout.trim() && !lastResult.stderr.trim() && (
                  <div className="text-xs text-[var(--text-muted)]">(无输出)</div>
                )}
              </div>
            )}
          </div>
        </section>

        {/* Recent Run History */}
        {history.length > 0 && (
          <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-3.5">
            <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold text-[var(--text-muted)]">
              <History className="h-3.5 w-3.5" />
              最近执行记录（{history.length}）
            </div>
            <div className="flex flex-wrap gap-1.5">
              {history.map((h) => (
                <button
                  key={h.id}
                  type="button"
                  onClick={() => {
                    onSelectCommand(h.command);
                    setArgsInput(h.args.join(" "));
                    if (h.cwd) setCwdInput(h.cwd);
                    setLastResult(h.result);
                    setOutputMode(h.result.isJson ? "json" : "raw");
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 font-mono text-[10.5px] text-[var(--text-secondary)] hover:border-sky-500/40 hover:text-[var(--text-primary)]"
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      h.result.ok ? "bg-emerald-500" : "bg-rose-500"
                    }`}
                  />
                  <span>
                    {h.command} {h.args.join(" ")}
                  </span>
                  <span className="text-[9.5px] text-[var(--text-muted)]">
                    {h.ranAt}
                  </span>
                </button>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
}
