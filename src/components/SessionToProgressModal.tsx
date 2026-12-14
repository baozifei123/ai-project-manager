import {
  Archive,
  Check,
  CheckCircle2,
  EyeOff,
  FileText,
  ListChecks,
  Loader2,
  Sparkles,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { normalizeWinPathKey } from "../lib/stealthUtils";
import {
  PRIORITY_META,
  type ChangeItem,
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

  // Close-out workflow state: complete pending ChangeItems + close/settle/hide session
  const [pendingChanges, setPendingChanges] = useState<ChangeItem[]>([]);
  const [checkedChangeIds, setCheckedChangeIds] = useState<Set<string>>(new Set());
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

  // Load pending change items whenever target project changes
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
        setCheckedChangeIds(new Set());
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
              className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-sky-500"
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
              <Loader2 className="h-4 w-4 animate-spin text-sky-500" />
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
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3 text-xs leading-relaxed text-[var(--text-primary)] outline-none focus:border-sky-500"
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
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-sky-500"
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
                      <ListChecks className="h-3.5 w-3.5 text-sky-500" />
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
                            <span className="shrink-0 rounded bg-sky-500/15 px-1 py-0.5 text-[9.5px] text-sky-600 dark:text-sky-300">
                              进行中
                            </span>
                          )}
                          <span className="min-w-0 flex-1 truncate">{item.title}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Close-out session checkbox (T3 Settle/Archive, Codex Archive, or Claude Stealth Hide; AGY excluded) */}
              {(Boolean(target.t3ThreadId) || Boolean(claudeTargetId) || Boolean(codexTargetId)) && (
                <div
                  data-testid="session-progress-close-box"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-500/20 bg-indigo-500/[0.04] px-3 py-2.5 text-xs"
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
                      className="h-3.5 w-3.5 rounded accent-indigo-600"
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
