import { Check, FileText, Loader2, Sparkles, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { api } from "../api";
import { normalizeWinPathKey } from "../lib/stealthUtils";
import type { ProjectView, SessionSummaryExtract } from "../types";

export interface SessionProgressTarget {
  sessionId?: string | null;
  jobId?: string | null;
  t3ThreadId?: string | null;
  t3HomeOverride?: string | null;
  sessionName?: string | null;
  projectPath?: string | null;
  projectId?: string | null;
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
  onSaved: (projectId: string) => void;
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
    setSelectedProjectId(resolveProjectId(target.projectId, target.projectPath));

    const extractPromise = target.t3ThreadId
      ? api.extractT3ThreadSummary(target.t3ThreadId, target.t3HomeOverride ?? null)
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

  if (!target) return null;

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
      onToast(
        updateFocus && focusText.trim()
          ? "已写入进展日志并同步更新「当前聚焦」"
          : "已写入项目进展日志",
        "success"
      );
      onSaved(pid);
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
        className="w-full max-w-xl rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <FileText className="h-4 w-4 text-emerald-500" />
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">
              会话结论一键记入进展日志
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

        <div className="space-y-3.5 p-5">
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
              正在从本地 .jsonl 抽取该会话最后一条有效结论…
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
                  rows={6}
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
