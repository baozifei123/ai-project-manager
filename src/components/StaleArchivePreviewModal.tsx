import { Archive, Loader2, Shield, X } from "lucide-react";
import { useEffect, useState } from "react";
import { previewStaleArchive, runArchive, type ArchiveToast } from "../lib/archive";
import type { ArchiveActionReport } from "../types";

export interface StaleArchivePreviewModalProps {
  open: boolean;
  initialDays: number;
  sessionsOnly: boolean;
  title?: string;
  onClose: () => void;
  onDaysSaved?: (days: number) => void;
  onCompleted?: () => void;
  onToast: ArchiveToast;
}

export function StaleArchivePreviewModal({
  open,
  initialDays,
  sessionsOnly,
  title,
  onClose,
  onDaysSaved,
  onCompleted,
  onToast,
}: StaleArchivePreviewModalProps) {
  const [days, setDays] = useState(initialDays);
  const [loading, setLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const [preview, setPreview] = useState<ArchiveActionReport | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setDays(initialDays);
    }
  }, [open, initialDays]);

  useEffect(() => {
    if (!open) return;
    let active = true;
    setLoading(true);
    setError(null);
    const timer = window.setTimeout(() => {
      previewStaleArchive(days, sessionsOnly)
        .then((rep) => {
          if (active) setPreview(rep);
        })
        .catch((err) => {
          if (active) setError(String(err));
        })
        .finally(() => {
          if (active) setLoading(false);
        });
    }, 120);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [open, days, sessionsOnly]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !running) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, running, onClose]);

  if (!open) return null;

  const projectCount = preview?.projectIds.length ?? 0;
  const sessionCount = preview?.sessions.length ?? 0;
  const totalCount = projectCount + sessionCount;

  const engineCounts = (preview?.sessions ?? []).reduce<Record<string, number>>(
    (acc, s) => {
      acc[s.engine] = (acc[s.engine] ?? 0) + 1;
      return acc;
    },
    {}
  );

  const handleConfirm = async () => {
    setRunning(true);
    try {
      if (days !== initialDays) {
        onDaysSaved?.(days);
      }
      await runArchive(
        {
          archive: true,
          staleDays: days,
          sessionsOnly,
        },
        onToast,
        onCompleted
      );
      onClose();
    } finally {
      setRunning(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs"
      onClick={() => {
        if (!running) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title || "归档超期空闲预演"}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
            <Archive className="h-4 w-4 text-amber-500" />
            <span>{title || (sessionsOnly ? "归档超期空闲会话" : "归档超期项目与会话")}</span>
          </div>
          <button
            type="button"
            disabled={running}
            onClick={onClose}
            className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3 px-4 py-3.5 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2">
            <span className="text-[var(--text-secondary)]">超期未活跃阈值</span>
            <div className="flex items-center gap-1.5">
              {[7, 14, 30, 60].map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => setDays(preset)}
                  className={`rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
                    days === preset
                      ? "bg-[var(--accent-soft)] text-[var(--accent)] ring-1 ring-[var(--accent-border)]"
                      : "text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
                  }`}
                >
                  {preset}天
                </button>
              ))}
              <input
                type="number"
                min={1}
                max={3650}
                value={days}
                onChange={(e) =>
                  setDays(Math.max(1, Math.min(3650, Math.floor(Number(e.target.value) || 1))))
                }
                className="w-14 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-0.5 text-center font-mono text-[11px] text-[var(--text-primary)]"
              />
            </div>
          </div>

          <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3">
            {loading ? (
              <div className="flex items-center gap-2 py-2 text-[var(--text-muted)]">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>正在扫描四引擎超过 {days} 天未活跃的项目与会话…</span>
              </div>
            ) : error ? (
              <div className="text-rose-600 dark:text-rose-400">预演失败：{error}</div>
            ) : (
              <div className="space-y-2">
                <div className="flex flex-wrap items-baseline gap-2 text-[13px] font-medium text-[var(--text-primary)]">
                  {totalCount === 0 ? (
                    <span className="text-[var(--text-secondary)]">
                      当前没有超过 {days} 天未活跃的可归档对象。
                    </span>
                  ) : (
                    <>
                      <span>预计归档</span>
                      {!sessionsOnly && (
                        <span className="rounded-md bg-amber-500/15 px-1.5 py-0.5 font-mono text-xs font-semibold text-amber-700 dark:text-amber-300">
                          {projectCount} 个项目
                        </span>
                      )}
                      <span className="rounded-md bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-xs font-semibold text-[var(--accent)]">
                        {sessionCount} 条会话
                      </span>
                    </>
                  )}
                </div>

                {sessionCount > 0 && (
                  <div className="flex flex-wrap gap-1.5 text-[11px] text-[var(--text-secondary)]">
                    {Object.entries(engineCounts).map(([eng, cnt]) => (
                      <span
                        key={eng}
                        className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-0.5 font-mono"
                      >
                        {eng.toUpperCase()} · {cnt}
                      </span>
                    ))}
                  </div>
                )}

                <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                  <Shield className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                  <span>
                    自动跳过运行中
                    {(preview?.skippedRunning ?? 0) > 0 ? ` (${preview?.skippedRunning})` : ""}
                    、已置顶/已收藏/受保护
                    {(preview?.skippedProtected ?? 0) > 0
                      ? ` (${preview?.skippedProtected})`
                      : ""}
                    ，归档后随时可一键撤销或恢复。
                  </span>
                </div>
              </div>
            )}
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-[var(--border-hairline)] px-4 py-2.5">
          <button
            type="button"
            disabled={running}
            onClick={onClose}
            className="rounded-lg border border-[var(--border-hairline)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
          >
            取消
          </button>
          <button
            type="button"
            disabled={loading || running || totalCount === 0}
            onClick={() => void handleConfirm()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3.5 py-1.5 text-xs font-semibold text-white transition hover:bg-amber-700 disabled:opacity-45"
          >
            {running ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Archive className="h-3.5 w-3.5" />}
            <span>{running ? "归档中…" : `确认归档 (${totalCount})`}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
