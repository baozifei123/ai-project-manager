import { AlertTriangle, CheckCircle2, MinusCircle, X, XCircle } from "lucide-react";
import type { T3BatchActionReport } from "../../types";

export function BatchReportModal({
  report,
  title,
  confirmLabel = "确认正式执行",
  confirmDanger = false,
  executing = false,
  onConfirmExecute,
  onClose,
}: {
  report: T3BatchActionReport | null;
  title: string;
  confirmLabel?: string;
  confirmDanger?: boolean;
  executing?: boolean;
  onConfirmExecute?: () => void;
  onClose: () => void;
}) {
  if (!report) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs">
      <div className="flex max-h-[82vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-5 py-3.5">
          <div className="flex items-center gap-2">
            {report.dryRun ? (
              <AlertTriangle
                className={`h-4 w-4 ${
                  confirmDanger ? "text-rose-500" : "text-amber-500"
                }`}
              />
            ) : report.failed > 0 ? (
              <XCircle className="h-4 w-4 text-rose-500" />
            ) : (
              <CheckCircle2 className="h-4 w-4 text-emerald-500" />
            )}
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">
              {title}
            </h3>
            <span
              className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                report.dryRun
                  ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                  : "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
              }`}
            >
              {report.dryRun ? "Dry-Run 预演" : "执行结果"}
            </span>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={executing}
            className="rounded-lg p-1 text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Summary KPI Strip */}
        <div className="grid grid-cols-4 gap-2 border-b border-[var(--border-hairline)] bg-[var(--surface-base)] px-5 py-3 text-xs">
          <div className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3 py-2">
            <div className="text-[10px] text-[var(--text-muted)]">总计</div>
            <div className="mt-0.5 font-mono text-base font-semibold text-[var(--text-primary)]">
              {report.total}
            </div>
          </div>
          <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/8 px-3 py-2">
            <div className="text-[10px] text-emerald-700 dark:text-emerald-300">
              {report.dryRun ? "将执行" : "成功"}
            </div>
            <div className="mt-0.5 font-mono text-base font-semibold text-emerald-700 dark:text-emerald-300">
              {report.succeeded}
            </div>
          </div>
          <div className="rounded-lg border border-amber-500/25 bg-amber-500/8 px-3 py-2">
            <div className="text-[10px] text-amber-700 dark:text-amber-300">跳过</div>
            <div className="mt-0.5 font-mono text-base font-semibold text-amber-700 dark:text-amber-300">
              {report.skipped}
            </div>
          </div>
          <div className="rounded-lg border border-rose-500/25 bg-rose-500/8 px-3 py-2">
            <div className="text-[10px] text-rose-700 dark:text-rose-300">失败</div>
            <div className="mt-0.5 font-mono text-base font-semibold text-rose-700 dark:text-rose-300">
              {report.failed}
            </div>
          </div>
        </div>

        {/* Detail items */}
        <div className="flex-1 overflow-y-auto px-5 py-3">
          <p className="mb-2.5 text-xs text-[var(--text-secondary)]">
            {report.summary}
          </p>
          <div className="space-y-1.5">
            {report.items.map((item) => (
              <div
                key={`${item.id}-${item.status}`}
                className="flex items-start justify-between gap-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-xs"
              >
                <div className="flex min-w-0 items-start gap-2">
                  {item.status === "ok" ? (
                    <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-500" />
                  ) : item.status === "skipped" ? (
                    <MinusCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-500" />
                  ) : (
                    <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-500" />
                  )}
                  <div className="min-w-0">
                    <div className="truncate font-medium text-[var(--text-primary)]">
                      {item.label}
                    </div>
                    <div className="mt-0.5 break-all text-[11px] text-[var(--text-muted)]">
                      {item.detail}
                    </div>
                  </div>
                </div>
                <span
                  className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                    item.status === "ok"
                      ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                      : item.status === "skipped"
                      ? "bg-amber-500/12 text-amber-700 dark:text-amber-300"
                      : "bg-rose-500/12 text-rose-700 dark:text-rose-300"
                  }`}
                >
                  {item.status === "ok"
                    ? report.dryRun
                      ? "将执行"
                      : "成功"
                    : item.status === "skipped"
                    ? "跳过"
                    : "失败"}
                </span>
              </div>
            ))}
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-[var(--border-hairline)] px-5 py-3">
          <button
            type="button"
            onClick={onClose}
            disabled={executing}
            className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] transition hover:bg-[var(--surface-subtle)]"
          >
            {report.dryRun ? "取消" : "关闭"}
          </button>
          {report.dryRun && onConfirmExecute && report.succeeded > 0 && (
            <button
              type="button"
              disabled={executing}
              onClick={onConfirmExecute}
              className={`rounded-lg px-4 py-1.5 text-xs font-semibold text-white transition disabled:opacity-50 ${
                confirmDanger
                  ? "bg-rose-600 hover:bg-rose-500"
                  : "bg-[var(--accent)] hover:brightness-110"
              }`}
            >
              {executing ? "正在执行..." : `${confirmLabel} (${report.succeeded})`}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
