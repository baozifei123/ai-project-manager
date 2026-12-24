import { Loader2, Sparkles, Square } from "lucide-react";
import type { ScanProgressEvent } from "../types";

export function ScanProgressBanner({
  scanning,
  cancelling,
  progress,
  onCancel,
}: {
  scanning: boolean;
  cancelling: boolean;
  progress: ScanProgressEvent | null;
  onCancel: () => void;
}) {
  if (!scanning) return null;

  const total = progress?.totalCount ?? 0;
  const scanned = progress?.scannedCount ?? 0;
  const pct =
    total > 0 ? Math.min(100, Math.max(4, Math.round((scanned / total) * 100))) : null;
  const newlyDiscovered = progress?.newlyDiscovered ?? 0;

  return (
    <div
      data-testid="scan-progress-banner"
      className="shrink-0 border-b border-[var(--accent-border)]/70 bg-[var(--accent-soft)]/70 px-4 py-1.5 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[var(--accent)]" />
          <span className="font-medium text-[var(--text-primary)]">
            {cancelling
              ? "正在取消扫描…"
              : progress?.message || "正在扫描全部项目与工程健康度…"}
          </span>
          {total > 0 && (
            <span className="shrink-0 rounded-full bg-[var(--surface-panel)]/80 px-2 py-0.5 font-mono text-[10.5px] font-medium text-[var(--accent)]">
              {scanned}/{total}
            </span>
          )}
          {newlyDiscovered > 0 && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10.5px] font-medium text-emerald-700 dark:text-emerald-300">
              <Sparkles className="h-2.5 w-2.5" />
              新发现 {newlyDiscovered}
            </span>
          )}
          {progress?.currentPath && (
            <span
              title={progress.currentPath}
              className="hidden min-w-0 flex-1 truncate font-mono text-[10.5px] text-[var(--text-muted)] md:inline"
            >
              {progress.currentPath}
            </span>
          )}
        </div>

        <button
          type="button"
          data-testid="scan-cancel-btn"
          disabled={cancelling}
          onClick={onCancel}
          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--surface-panel)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-secondary)] transition hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-600 disabled:opacity-50 dark:hover:text-rose-300"
        >
          <Square className="h-2.5 w-2.5 fill-current" />
          <span>{cancelling ? "取消中…" : "取消扫描"}</span>
        </button>
      </div>
      <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-[var(--border-hairline)]">
        <div
          className={`h-full rounded-full bg-[var(--accent-solid)] transition-all duration-200 ${
            pct === null ? "w-1/3 animate-pulse" : ""
          }`}
          style={pct !== null ? { width: `${pct}%` } : undefined}
        />
      </div>
    </div>
  );
}
