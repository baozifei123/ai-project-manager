import {
  Archive,
  Check,
  CheckCircle2,
  EyeOff,
  FileText,
  GitCommitHorizontal,
  ListChecks,
  Loader2,
  Package,
  Plus,
  Sparkles,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { normalizeWinPathKey } from "../lib/stealthUtils";
import {
  PRIORITY_META,
  PRIORITY_ORDER,
  type ChangeItem,
  type Priority,
  type ProjectView,
  type SessionSummaryExtract,
} from "../types";

export interface SessionProgressTarget {
  sessionId?: string | null;
  jobId?: string | null;
  t3ThreadId?: string | null;
  t3HomeOverride?: string | null;
  codexRolloutPath?: string | null;
  sessionName?: string | null;
  projectPath?: string | null;
  projectId?: string | null;
  engine?: "claude" | "t3" | "agy" | "codex";
  isRunning?: boolean;
}

const CLOSE_SESSION_PREF_KEY = "ai-pm-progress-close-session-v1";
const T3_CLOSE_MODE_PREF_KEY = "ai-pm-progress-t3-close-mode-v1";

function readBoolPref(key: string, fallback: boolean): boolean {
  try {
    const v = window.localStorage.getItem(key);
    if (v === "1") return true;
    if (v === "0") return false;
  } catch {}
  return fallback;
}

export function SessionToProgressModal({
  target,
  projects,
  onClose,
  onSaved,
  onToast,
}: {
  target: SessionProgressTarget | null;
  projects: ProjectView[];
  onClose: () => void;
  onSaved: (projectId: string, opts?: { closedSession?: boolean }) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [extracted, setExtracted] = useState<SessionSummaryExtract | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string>("");
  const [summaryText, setSummaryText] = useState("");
  const [updateFocus, setUpdateFocus] = useState(true);
  const [focusText, setFocusText] = useState("");

  // Close-out workflow state: complete pending ChangeItems + optional follow-up + close/settle/hide session
  const [pendingChanges, setPendingChanges] = useState<ChangeItem[]>([]);
  const [checkedChangeIds, setCheckedChangeIds] = useState<Set<string>>(new Set());
  const [followUpTitle, setFollowUpTitle] = useState("");
  const [followUpPriority, setFollowUpPriority] = useState<Priority>("medium");
  const [gitDirtyCount, setGitDirtyCount] = useState(0);
  const [commitBarOpen, setCommitBarOpen] = useState(false);
  const [commitMessage, setCommitMessage] = useState("");
  const [gitActionBusy, setGitActionBusy] = useState<"commit" | "stash" | null>(null);
  const [closeAfterSave, setCloseAfterSave] = useState<boolean>(() =>
    readBoolPref(CLOSE_SESSION_PREF_KEY, true)
  );
  const [t3CloseMode, setT3CloseMode] = useState<"settle" | "archive">(() => {
    try {
      return window.localStorage.getItem(T3_CLOSE_MODE_PREF_KEY) === "archive"
        ? "archive"
        : "settle";
    } catch {
      return "settle";
    }
  });

  const resolveProjectId = useMemo(() => {
    return (explicitId?: string | null, cwd?: string | null): string => {
      if (explicitId && projects.some((p) => p.id === explicitId)) {
        return explicitId;
      }
      if (cwd) {
        const key = normalizeWinPathKey(cwd);
        const exact = projects.find((p) => normalizeWinPathKey(p.path) === key);
        if (exact) return exact.id;
        // Subdirectory match (longest prefix wins)
        const prefixMatch = [...projects]
          .filter((p) => {
            const pk = normalizeWinPathKey(p.path);
            return pk.length > 0 && key.startsWith(`${pk}/`);
          })
          .sort((a, b) => b.path.length - a.path.length)[0];
        if (prefixMatch) return prefixMatch.id;
      }
      return projects[0]?.id ?? "";
    };
  }, [projects]);

  useEffect(() => {
    if (!target) return;
    let active = true;
    setLoading(true);
    setError(null);
    setExtracted(null);
    setSummaryText("");
    setFocusText("");
    setUpdateFocus(true);
    setCheckedChangeIds(new Set());
    setFollowUpTitle("");
    setFollowUpPriority("medium");
    setCommitBarOpen(false);
    setCommitMessage("");
    setGitActionBusy(null);
    setSelectedProjectId(resolveProjectId(target.projectId, target.projectPath));

    const extractPromise = target.t3ThreadId
      ? api.extractT3ThreadSummary(target.t3ThreadId, target.t3HomeOverride ?? null)
      : target.engine === "codex" && target.sessionId
      ? api.extractCodexSessionSummary(
          target.sessionId,
          target.codexRolloutPath ?? null
        )
      : api.extractSessionSummary(target.sessionId ?? null, target.jobId ?? null);

    extractPromise
      .then((res) => {
        if (!active) return;
        setExtracted(res);
        setSummaryText(res.summary);
        setFocusText(res.suggestedFocus);
        if (!target.projectId) {
          setSelectedProjectId(
            resolveProjectId(target.projectId, res.projectPath ?? target.projectPath)
          );
        }
      })
      .catch((err) => {
        if (!active) return;
        setError(String(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [target, resolveProjectId]);

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === selectedProjectId) ?? null,
    [projects, selectedProjectId]
  );

  useEffect(() => {
    setCommitBarOpen(false);
    setCommitMessage("");
    if (
      selectedProject &&
      !selectedProject.isMissing &&
      selectedProject.health.git.initialized &&
      selectedProject.health.git.state === "dirty"
    ) {
      setGitDirtyCount(Math.max(1, selectedProject.health.git.dirtyCount));
    } else {
      setGitDirtyCount(0);
    }
  }, [selectedProject]);

  // Load pending change items whenever target project changes (auto-preselect `in_progress` items)
  useEffect(() => {
    if (!target || !selectedProjectId) {
      setPendingChanges([]);
      setCheckedChangeIds(new Set());
      return;
    }
    let active = true;
    api
      .getProjectDetail(selectedProjectId)
      .then((detail) => {
        if (!active) return;
        const open = detail.changeItems.filter(
          (c) => c.status === "in_progress" || c.status === "open"
        );
        setPendingChanges(open);
        setCheckedChangeIds(
          new Set(
            open.filter((c) => c.status === "in_progress").map((c) => c.id)
          )
        );
      })
      .catch(() => {
        if (active) setPendingChanges([]);
      });
    return () => {
      active = false;
    };
  }, [target, selectedProjectId]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        CLOSE_SESSION_PREF_KEY,
        closeAfterSave ? "1" : "0"
      );
      window.localStorage.setItem(T3_CLOSE_MODE_PREF_KEY, t3CloseMode);
    } catch {}
  }, [closeAfterSave, t3CloseMode]);

  if (!target) return null;

  const isT3 = Boolean(target.t3ThreadId) || target.engine === "t3";
  const isAgy = target.engine === "agy";
  const isCodex = target.engine === "codex";
  const codexTargetId = isCodex ? target.sessionId || null : null;
  const claudeTargetId =
    !isT3 && !isAgy && !isCodex ? target.sessionId || target.jobId || null : null;
  const canCloseSession =
    !target.isRunning &&
    (Boolean(target.t3ThreadId) || Boolean(claudeTargetId) || Boolean(codexTargetId));

  const toggleChangeCheck = (id: string) => {
    setCheckedChangeIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const buildDefaultCommitMsg = () => {
    const rawLine =
      summaryText
        .split(/\r?\n/)
        .map((l) => l.replace(/^(目标|结论)[：:]\s*/, "").trim())
        .find((l) => l.length > 0) ||
      extracted?.sessionName ||
      target.sessionName ||
      "update";
    const clipped = rawLine.length > 72 ? `${rawLine.slice(0, 72).trimEnd()}…` : rawLine;
    return `chore: ${clipped}`;
  };

  const handleExplicitGitCommit = async () => {
    if (!selectedProjectId || gitActionBusy) return;
    const msg = commitMessage.trim();
    if (!msg) {
      onToast("请填写 Commit 信息", "error");
      return;
    }
    setGitActionBusy("commit");
    try {
      const wf = await api.getGitWorkflow(selectedProjectId);
      const files = wf.changedFiles.map((f) => f.path);
      if (files.length === 0) {
        setGitDirtyCount(0);
        setCommitBarOpen(false);
        onToast("工作区已干净，无需提交", "info");
        return;
      }
      const [out] = await api.gitCommitChanges(selectedProjectId, files, msg, false);
      setGitDirtyCount(0);
      setCommitBarOpen(false);
      onSaved(selectedProjectId, { closedSession: false });
      onToast(out || `已提交 ${files.length} 处改动（未 Push）`, "success");
    } catch (err) {
      onToast(`提交失败: ${String(err)}`, "error");
    } finally {
      setGitActionBusy(null);
    }
  };

  const handleExplicitGitStash = async () => {
    if (!selectedProjectId || gitActionBusy) return;
    setGitActionBusy("stash");
    try {
      const label = (extracted?.sessionName || target.sessionName || "会话收尾").slice(0, 48);
      const [out] = await api.gitStashPush(selectedProjectId, `收尾暂存: ${label}`);
      setGitDirtyCount(0);
      setCommitBarOpen(false);
      onSaved(selectedProjectId, { closedSession: false });
      onToast(out || "已暂存当前未提交改动", "success");
    } catch (err) {
      onToast(`暂存失败: ${String(err)}`, "error");
    } finally {
      setGitActionBusy(null);
    }
  };

  const handleSave = async () => {
    const pid = selectedProjectId.trim();
    const content = summaryText.trim();
    if (!pid) {
      onToast("请选择要写入进展日志的项目", "error");
      return;
    }
    if (!content) {
      onToast("进展内容不能为空", "error");
      return;
    }
    setSaving(true);
    try {
      const titlePrefix =
        extracted?.sessionName || target.sessionName
          ? `【${extracted?.sessionName || target.sessionName}】\n`
          : "";
      await api.addProgressEntry(pid, `${titlePrefix}${content}`);
      if (updateFocus && focusText.trim()) {
        await api.updateProject({
          id: pid,
          currentFocus: focusText.trim(),
        });
      }

      // 1. Mark checked ChangeItems as done
      let doneCount = 0;
      for (const cid of checkedChangeIds) {
        try {
          await api.updateChangeItem({ id: cid, status: "done" });
          doneCount += 1;
        } catch {}
      }

      // 1b. Optionally create a follow-up ChangeItem for unfinished tail work
      let createdFollowUp = false;
      const cleanFollowUp = followUpTitle.trim();
      if (cleanFollowUp) {
        try {
          await api.createChangeItem({
            projectId: pid,
            title: cleanFollowUp,
            kind: "polish",
            priority: followUpPriority,
          });
          createdFollowUp = true;
        } catch {}
      }

      // 2. Optionally close out the session (lossless Settle / Archive / Stealth Hide)
      let closedLabel = "";
      if (closeAfterSave && canCloseSession) {
        if (target.t3ThreadId) {
          try {
            const rep = await api.runT3ThreadBatch({
              homeOverride: target.t3HomeOverride ?? null,
              threadIds: [target.t3ThreadId],
              action: t3CloseMode,
              skipRunning: true,
              skipPinned: false,
              dryRun: false,
            });
            if (rep.succeeded > 0) {
              closedLabel =
                t3CloseMode === "settle" ? "已 Settle 线程" : "已归档线程";
            }
          } catch {}
        } else if (codexTargetId) {
          try {
            await api.archiveCodexSession(codexTargetId, true);
            closedLabel = "已归档该 Codex 会话";
          } catch {}
        } else if (claudeTargetId) {
          try {
            const rep = await api.hideAgentSessions([claudeTargetId], false);
            if (rep.succeeded.length > 0) {
              closedLabel = "已隐身该 Claude 会话";
            }
          } catch {}
        }
      }

      const parts = [
        updateFocus && focusText.trim() ? "已写入进展并更新聚焦" : "已写入进展日志",
      ];
      if (doneCount > 0) parts.push(`完成 ${doneCount} 条待改项`);
      if (createdFollowUp) parts.push("新增 1 条遗留待改");
      if (closedLabel) parts.push(closedLabel);

      onToast(parts.join(" · "), "success");
      onSaved(pid, { closedSession: Boolean(closedLabel) });
      onClose();
    } catch (err) {
      onToast(`写入进展失败: ${String(err)}`, "error");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        data-testid="session-to-progress-modal"
        className="flex max-h-[88vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <FileText className="h-4 w-4 text-emerald-500" />
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">
              会话结论记入进展 &amp; 收尾闭环
            </h3>
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
              <Sparkles className="h-2.5 w-2.5" />
              本地 0 Token 抽取
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto p-5">
          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              目标项目
            </label>
            <select
              value={selectedProjectId}
              onChange={(e) => setSelectedProjectId(e.target.value)}
              className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            >
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.displayName || p.folderName} ({p.path})
                </option>
              ))}
            </select>
          </div>

          {loading ? (
            <div className="flex items-center justify-center gap-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] py-10 text-xs text-[var(--text-muted)]">
              <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
              正在从本地会话记录抽取有效结论…
            </div>
          ) : error ? (
            <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-3 text-xs text-amber-800 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-200">
              {error}（你仍可在下方手动输入进展内容）
            </div>
          ) : null}

          {!loading && (
            <>
              <div>
                <div className="mb-1 flex items-center justify-between text-xs">
                  <label className="font-medium text-[var(--text-secondary)]">
                    进展日志正文（可按需微调）
                  </label>
                  {(extracted?.sessionName || target.sessionName) && (
                    <span className="truncate text-[11px] text-[var(--text-muted)]">
                      来源：{extracted?.sessionName || target.sessionName}
                    </span>
                  )}
                </div>
                <textarea
                  data-testid="session-progress-textarea"
                  rows={5}
                  value={summaryText}
                  onChange={(e) => setSummaryText(e.target.value)}
                  placeholder="输入或编辑本轮会话的进展结论…"
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3 text-xs leading-relaxed text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                />
              </div>

              <div className="space-y-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3">
                <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-[var(--text-primary)]">
                  <input
                    type="checkbox"
                    checked={updateFocus}
                    onChange={(e) => setUpdateFocus(e.target.checked)}
                    className="h-3.5 w-3.5 rounded accent-emerald-600"
                  />
                  同时更新为项目「当前聚焦」
                </label>
                {updateFocus && (
                  <input
                    type="text"
                    data-testid="session-focus-input"
                    value={focusText}
                    onChange={(e) => setFocusText(e.target.value)}
                    placeholder="一句简短的当前进展/焦点…"
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                )}
              </div>

              {/* Pending ChangeItems checklist */}
              {pendingChanges.length > 0 && (
                <div
                  data-testid="session-progress-changes"
                  className="space-y-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3"
                >
                  <div className="flex items-center justify-between text-xs">
                    <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                      <ListChecks className="h-3.5 w-3.5 text-[var(--accent)]" />
                      顺手勾完已搞定的待改项（可选 · {checkedChangeIds.size}/{pendingChanges.length}）
                    </span>
                  </div>
                  <div className="max-h-32 space-y-1 overflow-y-auto pr-1">
                    {pendingChanges.slice(0, 12).map((item) => {
                      const checked = checkedChangeIds.has(item.id);
                      return (
                        <label
                          key={item.id}
                          className={`flex cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-xs transition ${
                            checked
                              ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                              : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                          }`}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => toggleChangeCheck(item.id)}
                            className="h-3.5 w-3.5 shrink-0 rounded accent-emerald-600"
                          />
                          <span
                            className={`shrink-0 rounded px-1 py-0.5 text-[9.5px] font-medium ${PRIORITY_META[item.priority].badgeClass}`}
                          >
                            {PRIORITY_META[item.priority].label}
                          </span>
                          {item.status === "in_progress" && (
                            <span className="shrink-0 rounded bg-[var(--accent-soft)] px-1 py-0.5 text-[9.5px] text-[var(--accent)]">
                              进行中 · 已预选
                            </span>
                          )}
                          <span className="min-w-0 flex-1 truncate">{item.title}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Optional inline follow-up ChangeItem */}
              <div className="flex items-center gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-xs">
                <Plus className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                <input
                  type="text"
                  data-testid="session-followup-change-input"
                  value={followUpTitle}
                  onChange={(e) => setFollowUpTitle(e.target.value)}
                  placeholder="顺手记一条遗留待改（可选，保存收尾时一起入库）…"
                  className="min-w-0 flex-1 bg-transparent text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
                />
                {followUpTitle.trim().length > 0 && (
                  <div className="flex shrink-0 items-center gap-1">
                    {PRIORITY_ORDER.map((pr) => (
                      <button
                        key={pr}
                        type="button"
                        onClick={() => setFollowUpPriority(pr)}
                        className={`rounded border px-1.5 py-0.5 text-[10px] font-medium transition ${
                          followUpPriority === pr
                            ? PRIORITY_META[pr].badgeClass
                            : "border-[var(--border-hairline)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        {PRIORITY_META[pr].label}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* Explicit dirty Git guardrail (never commits/stashes silently on Save) */}
              {gitDirtyCount > 0 && (
                <div
                  data-testid="session-progress-git-guard"
                  className="space-y-2 rounded-lg border border-amber-500/35 bg-amber-500/[0.07] px-3 py-2.5 text-xs"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-amber-800 dark:text-amber-200">
                      仓库有 <strong className="font-mono">{gitDirtyCount}</strong> 处未提交改动
                      <span className="ml-1 text-[10.5px] opacity-80">（仅显式点击才操作 Git）</span>
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        data-testid="session-git-open-commit"
                        disabled={gitActionBusy !== null}
                        onClick={() => {
                          if (!commitBarOpen) {
                            setCommitMessage(buildDefaultCommitMsg());
                          }
                          setCommitBarOpen((v) => !v);
                        }}
                        className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-[var(--surface-panel)] px-2 py-1 text-[11px] font-medium text-amber-800 transition hover:bg-amber-500/15 disabled:opacity-50 dark:text-amber-200"
                      >
                        <GitCommitHorizontal className="h-3 w-3" />
                        一键 Commit…
                      </button>
                      <button
                        type="button"
                        data-testid="session-git-stash"
                        disabled={gitActionBusy !== null}
                        onClick={() => void handleExplicitGitStash()}
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-[11px] text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)] disabled:opacity-50"
                        title="执行 git stash push 暂存未提交改动"
                      >
                        <Package className="h-3 w-3" />
                        {gitActionBusy === "stash" ? "暂存中…" : "暂存"}
                      </button>
                    </div>
                  </div>
                  {commitBarOpen && (
                    <div className="flex items-center gap-1.5 pt-0.5">
                      <input
                        type="text"
                        data-testid="session-git-commit-input"
                        value={commitMessage}
                        onChange={(e) => setCommitMessage(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !gitActionBusy) {
                            e.preventDefault();
                            void handleExplicitGitCommit();
                          }
                        }}
                        placeholder="输入 Commit Message（回车提交，绝不自动 Push）"
                        className="min-w-0 flex-1 rounded-md border border-amber-500/40 bg-[var(--surface-panel)] px-2.5 py-1 text-xs text-[var(--text-primary)] outline-none focus:border-amber-500"
                      />
                      <button
                        type="button"
                        data-testid="session-git-commit-confirm"
                        disabled={gitActionBusy !== null || !commitMessage.trim()}
                        onClick={() => void handleExplicitGitCommit()}
                        className="shrink-0 rounded-md bg-amber-600 px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-amber-700 disabled:opacity-50"
                      >
                        {gitActionBusy === "commit" ? "提交中…" : "确认 Commit"}
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* Close-out session checkbox (T3 Settle/Archive, Codex Archive, or Claude Stealth Hide; AGY excluded) */}
              {(Boolean(target.t3ThreadId) || Boolean(claudeTargetId) || Boolean(codexTargetId)) && (
                <div
                  data-testid="session-progress-close-box"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3 py-2.5 text-xs"
                >
                  <label
                    className={`flex items-center gap-2 font-medium ${
                      target.isRunning
                        ? "cursor-not-allowed text-[var(--text-muted)]"
                        : "cursor-pointer text-[var(--text-primary)]"
                    }`}
                  >
                    <input
                      type="checkbox"
                      disabled={Boolean(target.isRunning)}
                      checked={!target.isRunning && closeAfterSave}
                      onChange={(e) => setCloseAfterSave(e.target.checked)}
                      className="h-3.5 w-3.5 rounded accent-[var(--accent-solid)]"
                    />
                    {target.t3ThreadId ? (
                      <span className="inline-flex items-center gap-1">
                        {t3CloseMode === "settle" ? (
                          <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
                        ) : (
                          <Archive className="h-3.5 w-3.5 text-amber-500" />
                        )}
                        保存进展后顺手收口该 T3 线程
                      </span>
                    ) : codexTargetId ? (
                      <span className="inline-flex items-center gap-1">
                        <Archive className="h-3.5 w-3.5 text-amber-500" />
                        保存进展后归档该 Codex 会话
                      </span>
                    ) : (
                      <span className="inline-flex items-center gap-1">
                        <EyeOff className="h-3.5 w-3.5 text-violet-500" />
                        保存进展后将该 Claude 会话收进隐身保险箱
                      </span>
                    )}
                    {target.isRunning && (
                      <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
                        运行中，自动跳过
                      </span>
                    )}
                  </label>

                  {target.t3ThreadId && !target.isRunning && closeAfterSave && (
                    <div className="inline-flex rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-0.5 text-[11px]">
                      <button
                        type="button"
                        onClick={() => setT3CloseMode("settle")}
                        className={`rounded px-2 py-0.5 font-medium transition ${
                          t3CloseMode === "settle"
                            ? "bg-emerald-600 text-white"
                            : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        Settle 搞定
                      </button>
                      <button
                        type="button"
                        onClick={() => setT3CloseMode("archive")}
                        className={`rounded px-2 py-0.5 font-medium transition ${
                          t3CloseMode === "archive"
                            ? "bg-amber-600 text-white"
                            : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        归档
                      </button>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-[var(--border-hairline)] px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-[var(--border-hairline)] px-3.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="session-progress-submit"
            disabled={loading || saving || !summaryText.trim() || !selectedProjectId}
            onClick={handleSave}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-medium text-white transition hover:bg-emerald-700 disabled:opacity-50"
          >
            <Check className="h-3.5 w-3.5" />
            {saving ? "写入中…" : "确认记入进展"}
          </button>
        </div>
      </div>
    </div>
  );
}
