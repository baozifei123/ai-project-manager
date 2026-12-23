import {
  AlertTriangle,
  Check,
  Copy,
  RotateCcw,
  Send,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api, copyTextToClipboard } from "../../api";
import {
  engineDisplayName,
  engineShortTag,
  resolveEffectiveEngine,
  launchEngineWithPrompt,
} from "../../lib/aiEngine";
import {
  buildBatchRemediationPrompt,
  buildSingleProjectRemediationPrompt,
  REMEDIATION_CATEGORY_LABELS,
  type DirtyFileBrief,
  type GitGuardPolicy,
  type ProjectRemediationPlan,
  type RemediationCategory,
  type RemediationIssueKind,
} from "../../lib/remediationPrompt";
import type { AiEngine, AppSettings, ProjectView } from "../../types";

interface RemediationPromptModalProps {
  open: boolean;
  mode: "single" | "batch";
  plans: ProjectRemediationPlan[];
  projects: ProjectView[];
  settings: Pick<AppSettings, "defaultAiEngine" | "enabledAiEngines"> | null;
  enabledAiEngines: AiEngine[];
  onClose: () => void;
  onOpenT3Thread?: (threadId: string) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

const MAX_SAFE_BATCH_LAUNCH = 4;

export function RemediationPromptModal({
  open,
  mode,
  plans,
  projects,
  settings,
  enabledAiEngines,
  onClose,
  onOpenT3Thread,
  onToast,
}: RemediationPromptModalProps) {
  const projectById = useMemo(
    () => new Map(projects.map((p) => [p.id, p])),
    [projects]
  );

  const [selectedProjectIds, setSelectedProjectIds] = useState<string[]>([]);
  const [selectedKindsByProject, setSelectedKindsByProject] = useState<
    Record<string, RemediationIssueKind[]>
  >({});
  const [guardPolicy, setGuardPolicy] = useState<GitGuardPolicy>(
    "confirm_before_write"
  );
  const [extraNote, setExtraNote] = useState<string>("");
  const [dirtyFiles, setDirtyFiles] = useState<DirtyFileBrief[]>([]);
  const [draft, setDraft] = useState<string>("");
  const [isDirty, setIsDirty] = useState<boolean>(false);
  const [selectedEngine, setSelectedEngine] = useState<AiEngine>("claude");
  const [launching, setLaunching] = useState<boolean>(false);
  const [confirmLargeLaunch, setConfirmLargeLaunch] = useState<boolean>(false);

  const singlePlan = mode === "single" ? plans[0] ?? null : null;

  // Initialize selections only when modal opens or target plans change (not on background project/settings refresh)
  useEffect(() => {
    if (!open) return;
    const initProjectIds =
      mode === "single"
        ? plans.slice(0, 1).map((p) => p.projectId)
        : plans.slice(0, 8).map((p) => p.projectId);
    setSelectedProjectIds(initProjectIds);

    const initKinds: Record<string, RemediationIssueKind[]> = {};
    for (const plan of plans) {
      initKinds[plan.projectId] = plan.issues
        .filter((i) => i.defaultSelected)
        .map((i) => i.kind);
    }
    setSelectedKindsByProject(initKinds);
    setGuardPolicy("confirm_before_write");
    setExtraNote("");
    setDirtyFiles([]);
    setIsDirty(false);
    setConfirmLargeLaunch(false);

    const targetProj =
      mode === "single" && plans[0] ? projectById.get(plans[0].projectId) : null;
    setSelectedEngine(resolveEffectiveEngine(targetProj, settings));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, mode, plans]);

  // Enrich single-project mode with live dirty file list
  useEffect(() => {
    if (!open || mode !== "single" || !singlePlan) return;
    const hasDirty = singlePlan.issues.some((i) => i.kind === "git_dirty");
    if (!hasDirty) return;
    let alive = true;
    void api
      .getGitWorkflow(singlePlan.projectId)
      .then((snap) => {
        if (!alive) return;
        const files: DirtyFileBrief[] = (snap.changedFiles ?? []).map((f) => ({
          status:
            `${f.indexStatus || ""}${f.worktreeStatus || ""}`.trim() || "M",
          path: f.path,
        }));
        setDirtyFiles(files);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [open, mode, singlePlan]);

  // Esc key closes modal
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const activePlans = useMemo(() => {
    const idSet = new Set(selectedProjectIds);
    return plans.filter((p) => idSet.has(p.projectId));
  }, [plans, selectedProjectIds]);

  const generatedPrompt = useMemo(() => {
    if (mode === "single" && singlePlan) {
      const kinds = selectedKindsByProject[singlePlan.projectId] ?? [];
      return buildSingleProjectRemediationPrompt(singlePlan, kinds, {
        guardPolicy,
        dirtyFiles,
        extraNote,
      });
    }
    return buildBatchRemediationPrompt(activePlans, selectedKindsByProject, {
      guardPolicy,
      extraNote,
    });
  }, [
    mode,
    singlePlan,
    activePlans,
    selectedKindsByProject,
    guardPolicy,
    dirtyFiles,
    extraNote,
  ]);

  // Sync generated prompt into editable textarea unless user manually edited it
  useEffect(() => {
    if (!isDirty) {
      setDraft(generatedPrompt);
    }
  }, [generatedPrompt, isDirty]);

  const singleGroupedIssues = useMemo(() => {
    if (!singlePlan) return [];
    const order: RemediationCategory[] = [
      "git_review",
      "infra",
      "retro_resume",
    ];
    return order
      .map((cat) => ({
        category: cat,
        label: REMEDIATION_CATEGORY_LABELS[cat],
        items: singlePlan.issues.filter((i) => i.category === cat),
      }))
      .filter((g) => g.items.length > 0);
  }, [singlePlan]);

  if (!open) return null;

  const toggleIssueKind = (projectId: string, kind: RemediationIssueKind) => {
    setIsDirty(false);
    setConfirmLargeLaunch(false);
    setSelectedKindsByProject((prev) => {
      const cur = prev[projectId] ?? [];
      const exists = cur.includes(kind);
      return {
        ...prev,
        [projectId]: exists ? cur.filter((k) => k !== kind) : [...cur, kind],
      };
    });
  };

  const toggleProject = (projectId: string) => {
    setIsDirty(false);
    setConfirmLargeLaunch(false);
    setSelectedProjectIds((prev) =>
      prev.includes(projectId)
        ? prev.filter((id) => id !== projectId)
        : [...prev, projectId]
    );
  };

  const handleCopy = async () => {
    try {
      await copyTextToClipboard(draft);
      onToast(
        mode === "batch"
          ? "已复制跨项目总控整改提示词"
          : "已复制 AI 整改提示词到剪贴板",
        "success"
      );
    } catch (err) {
      onToast(`复制失败: ${String(err)}`, "error");
    }
  };

  const executeDispatch = async () => {
    if (launching) return;

    if (mode === "single" && singlePlan) {
      setLaunching(true);
      try {
        const res = await launchEngineWithPrompt(
          selectedEngine,
          singlePlan.projectPath,
          draft,
          `${singlePlan.projectName} · 复盘整改`
        );
        if (selectedEngine === "t3" && res.t3ThreadId && onOpenT3Thread) {
          onOpenT3Thread(res.t3ThreadId);
        }
        onToast(
          `已向 ${engineDisplayName(selectedEngine)} 派发「${singlePlan.projectName}」整改任务`,
          "success"
        );
        onClose();
      } catch (err) {
        onToast(`派发失败: ${String(err)}`, "error");
      } finally {
        setLaunching(false);
      }
      return;
    }

    // Batch mode: each selected project gets its own dedicated single-project prompt in its own cwd
    const runnable = activePlans.filter(
      (p) => (selectedKindsByProject[p.projectId] ?? []).length > 0
    );
    if (runnable.length === 0) {
      onToast("请至少选择一个带待处理项的项目", "info");
      return;
    }
    if (runnable.length > MAX_SAFE_BATCH_LAUNCH && !confirmLargeLaunch) {
      setConfirmLargeLaunch(true);
      return;
    }

    setLaunching(true);
    setConfirmLargeLaunch(false);
    let okCount = 0;
    let failCount = 0;
    let firstT3ThreadId: string | undefined;

    for (const plan of runnable) {
      const kinds = selectedKindsByProject[plan.projectId] ?? [];
      const perProjectPrompt = buildSingleProjectRemediationPrompt(plan, kinds, {
        guardPolicy,
        extraNote,
      });
      try {
        const res = await launchEngineWithPrompt(
          selectedEngine,
          plan.projectPath,
          perProjectPrompt,
          `${plan.projectName} · 复盘整改`
        );
        if (!firstT3ThreadId && res.t3ThreadId) {
          firstT3ThreadId = res.t3ThreadId;
        }
        okCount += 1;
      } catch {
        failCount += 1;
      }
    }

    setLaunching(false);
    if (selectedEngine === "t3" && firstT3ThreadId && onOpenT3Thread) {
      onOpenT3Thread(firstT3ThreadId);
    }
    onToast(
      failCount > 0
        ? `已派发 ${okCount} 个项目，${failCount} 个失败`
        : `已按项目目录分别向 ${engineDisplayName(selectedEngine)} 派发 ${okCount} 个专属整改任务`,
      failCount > 0 ? "error" : "success"
    );
    if (okCount > 0) onClose();
  };

  const runnableCount =
    mode === "single"
      ? singlePlan
        ? 1
        : 0
      : activePlans.filter(
          (p) => (selectedKindsByProject[p.projectId] ?? []).length > 0
        ).length;

  return (
    <div
      data-testid="remediation-prompt-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex h-[min(86vh,820px)] w-[min(1080px,94vw)] flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--surface-panel)] shadow-2xl">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-hairline)] px-6 py-4">
          <div className="flex items-center gap-2.5">
            <Sparkles className="h-4 w-4 text-[var(--accent)]" />
            <h2 className="text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">
              {mode === "single" && singlePlan
                ? `AI 整改提示词 · ${singlePlan.projectName}`
                : `跨项目 AI 批量整改提示词（${plans.length} 个待处理项目）`}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭整改提示词窗口"
            className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Main 2-Column Workspace */}
        <div className="grid min-h-0 flex-1 grid-cols-1 overflow-hidden lg:grid-cols-12">
          {/* Left: Checklist & Safety Policy */}
          <div className="flex flex-col overflow-y-auto border-b border-[var(--border-hairline)] bg-[var(--surface-base)]/40 p-5 text-xs lg:col-span-5 lg:border-r lg:border-b-0">
            {mode === "single" && singlePlan ? (
              <div className="space-y-4">
                <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3 py-2.5">
                  <div className="truncate font-mono text-[11px] text-[var(--text-muted)]">
                    {singlePlan.projectPath}
                  </div>
                  {singlePlan.branch && (
                    <div className="mt-1 font-mono text-[11px] text-[var(--text-secondary)]">
                      分支：{singlePlan.branch}
                    </div>
                  )}
                </div>

                {singleGroupedIssues.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-[var(--border-hairline)] p-4 text-center text-[var(--text-muted)]">
                    当前未检测到明显异常，将生成通用工程体检提示词。
                  </div>
                ) : (
                  singleGroupedIssues.map((group) => (
                    <div key={group.category} className="space-y-2">
                      <div className="text-[11px] font-semibold text-[var(--text-muted)]">
                        {group.label}
                      </div>
                      <div className="space-y-1.5">
                        {group.items.map((issue) => {
                          const checked = (
                            selectedKindsByProject[singlePlan.projectId] ?? []
                          ).includes(issue.kind);
                          return (
                            <label
                              key={issue.kind}
                              className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2 transition ${
                                checked
                                  ? "border-[var(--accent-border)] bg-[var(--accent-soft)]/50"
                                  : "border-[var(--border-hairline)] bg-[var(--surface-panel)] opacity-75 hover:opacity-100"
                              }`}
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() =>
                                  toggleIssueKind(
                                    singlePlan.projectId,
                                    issue.kind
                                  )
                                }
                                className="mt-0.5 accent-[var(--accent)]"
                              />
                              <div className="min-w-0">
                                <div className="font-medium text-[var(--text-primary)]">
                                  {issue.label}
                                </div>
                                <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                                  {issue.detail}
                                </div>
                              </div>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  ))
                )}
              </div>
            ) : (
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold text-[var(--text-muted)]">
                    选择纳入本次整改的项目 ({runnableCount}/{plans.length})
                  </span>
                  <div className="flex items-center gap-2 text-[11px]">
                    <button
                      type="button"
                      onClick={() => {
                        setIsDirty(false);
                        setSelectedProjectIds(plans.map((p) => p.projectId));
                      }}
                      className="text-[var(--accent)] hover:underline"
                    >
                      全选
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setIsDirty(false);
                        setSelectedProjectIds([]);
                      }}
                      className="text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      清空
                    </button>
                  </div>
                </div>

                <div className="space-y-2">
                  {plans.map((plan) => {
                    const projChecked = selectedProjectIds.includes(
                      plan.projectId
                    );
                    const pickedKinds =
                      selectedKindsByProject[plan.projectId] ?? [];
                    return (
                      <div
                        key={plan.projectId}
                        className={`rounded-xl border p-3 transition ${
                          projChecked
                            ? "border-[var(--accent-border)] bg-[var(--surface-panel)]"
                            : "border-[var(--border-hairline)] bg-[var(--surface-panel)]/50 opacity-65"
                        }`}
                      >
                        <label className="flex cursor-pointer items-center justify-between gap-2">
                          <div className="flex min-w-0 items-center gap-2">
                            <input
                              type="checkbox"
                              checked={projChecked}
                              onChange={() => toggleProject(plan.projectId)}
                              className="accent-[var(--accent)]"
                            />
                            <span className="truncate font-medium text-[var(--text-primary)]">
                              {plan.projectName}
                            </span>
                            {plan.branch && (
                              <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                                {plan.branch}
                              </span>
                            )}
                          </div>
                          <span className="shrink-0 font-mono text-[10.5px] text-[var(--text-muted)]">
                            {pickedKinds.length}/{plan.issues.length}
                          </span>
                        </label>
                        {projChecked && (
                          <div className="mt-2 flex flex-wrap gap-1.5 pl-5">
                            {plan.issues.map((issue) => {
                              const active = pickedKinds.includes(issue.kind);
                              return (
                                <button
                                  key={issue.kind}
                                  type="button"
                                  onClick={() =>
                                    toggleIssueKind(plan.projectId, issue.kind)
                                  }
                                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10.5px] transition ${
                                    active
                                      ? "border-[var(--accent-border)] bg-[var(--accent-soft)] font-medium text-[var(--accent)]"
                                      : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)]"
                                  }`}
                                >
                                  {active && <Check className="h-2.5 w-2.5" />}
                                  {issue.label}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Git Guardrail Toggle + Extra Note */}
            <div className="mt-5 space-y-3 border-t border-[var(--border-hairline)] pt-4">
              <div className="space-y-1.5">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold text-[var(--text-muted)]">
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                  Git 写操作安全护栏
                </div>
                <div className="grid grid-cols-1 gap-1.5">
                  <label
                    className={`flex cursor-pointer items-start gap-2 rounded-lg border px-2.5 py-2 transition ${
                      guardPolicy === "confirm_before_write"
                        ? "border-emerald-500/40 bg-emerald-500/8"
                        : "border-[var(--border-hairline)] bg-[var(--surface-panel)]"
                    }`}
                  >
                    <input
                      type="radio"
                      name="git-guard"
                      checked={guardPolicy === "confirm_before_write"}
                      onChange={() => {
                        setIsDirty(false);
                        setGuardPolicy("confirm_before_write");
                      }}
                      className="mt-0.5 accent-emerald-600"
                    />
                    <div>
                      <div className="font-medium text-[var(--text-primary)]">
                        严格确认（默认推荐）
                      </div>
                      <div className="text-[10.5px] text-[var(--text-muted)]">
                        只读分析 / Review / CodeGraph 直接做；commit &amp; push 必须先给方案等我确认
                      </div>
                    </div>
                  </label>

                  <label
                    className={`flex cursor-pointer items-start gap-2 rounded-lg border px-2.5 py-2 transition ${
                      guardPolicy === "allow_local_commit"
                        ? "border-amber-500/40 bg-amber-500/8"
                        : "border-[var(--border-hairline)] bg-[var(--surface-panel)]"
                    }`}
                  >
                    <input
                      type="radio"
                      name="git-guard"
                      checked={guardPolicy === "allow_local_commit"}
                      onChange={() => {
                        setIsDirty(false);
                        setGuardPolicy("allow_local_commit");
                      }}
                      className="mt-0.5 accent-amber-600"
                    />
                    <div>
                      <div className="font-medium text-[var(--text-primary)]">
                        允许本地安全提交（仍禁 push）
                      </div>
                      <div className="text-[10.5px] text-[var(--text-muted)]">
                        测试通过后可直接本地 commit，严禁推送远端或强制重置
                      </div>
                    </div>
                  </label>
                </div>
              </div>

              <div>
                <div className="mb-1 text-[11px] font-medium text-[var(--text-muted)]">
                  补充要求（可选）
                </div>
                <input
                  type="text"
                  value={extraNote}
                  onChange={(e) => {
                    setIsDirty(false);
                    setExtraNote(e.target.value);
                  }}
                  placeholder="例如：优先检查某模块边界、提交信息用中文..."
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-border)]"
                />
              </div>
            </div>
          </div>

          {/* Right: Live Editable Prompt Preview */}
          <div className="flex min-h-0 flex-col bg-[var(--surface-panel)] lg:col-span-7">
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-5 py-2.5 text-xs">
              <span className="font-medium text-[var(--text-secondary)]">
                {mode === "batch"
                  ? "总控提示词预览（直发引擎时将按项目拆分为专属稿）"
                  : "提示词预览（可直接微调）"}
              </span>
              {isDirty && (
                <button
                  type="button"
                  onClick={() => {
                    setIsDirty(false);
                    setDraft(generatedPrompt);
                  }}
                  className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <RotateCcw className="h-3 w-3" />
                  恢复自动生成
                </button>
              )}
            </div>
            <textarea
              data-testid="remediation-prompt-textarea"
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                setIsDirty(true);
              }}
              spellCheck={false}
              className="min-h-0 flex-1 resize-none bg-transparent px-5 py-4 font-mono text-[12.5px] leading-relaxed text-[var(--text-primary)] outline-none"
            />
          </div>
        </div>

        {/* Footer: Copy + Engine Dispatch */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-hairline)] bg-[var(--surface-base)]/60 px-6 py-3 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] text-[var(--text-muted)]">
              直发目标引擎：
            </span>
            <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-0.5">
              {enabledAiEngines.map((eng) => (
                <button
                  key={eng}
                  type="button"
                  onClick={() => {
                    setSelectedEngine(eng);
                    setConfirmLargeLaunch(false);
                  }}
                  className={`rounded-md px-2.5 py-1 font-mono text-[11px] font-medium transition ${
                    selectedEngine === eng
                      ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                      : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {engineShortTag(eng)}
                </button>
              ))}
            </div>
            {confirmLargeLaunch && (
              <span className="inline-flex items-center gap-1 text-[11px] text-amber-600 dark:text-amber-400">
                <AlertTriangle className="h-3.5 w-3.5" />
                将同时拉起 {runnableCount} 个项目会话，再点一次确认派发
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="remediation-copy-btn"
              disabled={!draft.trim()}
              onClick={() => void handleCopy()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3.5 py-1.5 font-medium text-[var(--text-primary)] transition hover:bg-[var(--surface-subtle)] disabled:opacity-45"
            >
              <Copy className="h-3.5 w-3.5" />
              {mode === "batch" ? "复制总控提示词" : "复制提示词"}
            </button>
            <button
              type="button"
              data-testid="remediation-dispatch-btn"
              disabled={launching || runnableCount === 0}
              onClick={() => void executeDispatch()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-4 py-1.5 font-medium text-white transition hover:bg-[var(--accent-solid-hover)] disabled:opacity-45"
            >
              <Send className="h-3.5 w-3.5" />
              {launching
                ? "派发中..."
                : confirmLargeLaunch
                ? `确认派发 ${runnableCount} 个项目`
                : mode === "batch"
                ? `按项目直发 ${engineShortTag(selectedEngine)} (${runnableCount})`
                : `直发 ${engineDisplayName(selectedEngine)}`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
