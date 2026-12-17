import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Loader2,
  Terminal,
  X,
  XCircle,
} from "lucide-react";
import { useState } from "react";

export interface JobRecord {
  jobId: string;
  projectId: string;
  projectName: string;
  action: string;
  status: "running" | "succeeded" | "failed";
  lines: string[];
  message: string | null;
}

export function ActionJobDrawer({
  jobs,
  onDismiss,
}: {
  jobs: JobRecord[];
  onDismiss: (jobId: string) => void;
}) {
  const [expanded, setExpanded] = useState(true);
  if (jobs.length === 0) return null;

  const latest = jobs[0];
  const runningCount = jobs.filter((j) => j.status === "running").length;

  return (
    <div className="fixed right-4 bottom-4 z-40 w-[440px] max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl">
      <div
        className="flex cursor-pointer items-center justify-between border-b border-[var(--border-hairline)] bg-[var(--surface-subtle)]/70 px-3.5 py-2.5"
        onClick={() => setExpanded((v) => !v)}
      >
        <div className="flex items-center gap-2 text-xs font-medium text-[var(--text-primary)]">
          {runningCount > 0 ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
          ) : latest.status === "succeeded" ? (
            <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
          ) : (
            <XCircle className="h-3.5 w-3.5 text-rose-500" />
          )}
          <Terminal className="h-3.5 w-3.5 text-[var(--text-muted)]" />
          <span>
            后台任务 {runningCount > 0 ? `(${runningCount} 运行中)` : `(${jobs.length})`}
          </span>
        </div>
        <button className="text-[var(--text-muted)] hover:text-[var(--text-primary)]">
          {expanded ? (
            <ChevronDown className="h-4 w-4" />
          ) : (
            <ChevronUp className="h-4 w-4" />
          )}
        </button>
      </div>

      {expanded && (
        <div className="max-h-72 divide-y divide-[var(--border-hairline)] overflow-y-auto">
          {jobs.map((job) => (
            <div key={job.jobId} className="p-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2 text-xs">
                  {job.status === "running" && (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent)]" />
                  )}
                  {job.status === "succeeded" && (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                  )}
                  {job.status === "failed" && (
                    <XCircle className="h-3.5 w-3.5 shrink-0 text-rose-500" />
                  )}
                  <span className="truncate font-medium text-[var(--text-primary)]">
                    {job.projectName}
                  </span>
                  <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                    {job.action}
                  </span>
                </div>
                {job.status !== "running" && (
                  <button
                    onClick={() => onDismiss(job.jobId)}
                    className="rounded p-0.5 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
                    title="关闭记录"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              {job.message && (
                <p
                  className={`mt-1.5 text-xs ${
                    job.status === "failed"
                      ? "text-rose-500"
                      : "text-emerald-600 dark:text-emerald-400"
                  }`}
                >
                  {job.message}
                </p>
              )}

              {job.lines.length > 0 && (
                <pre className="mt-2 max-h-32 overflow-y-auto rounded-lg bg-slate-950 p-2.5 font-mono text-[11px] leading-relaxed text-slate-200">
                  {job.lines.slice(-40).join("\n")}
                </pre>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
