import { AlertTriangle, RefreshCw, Sparkles, Terminal } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import type { AgyUsageReport } from "../types";

function renderQuotaEntries(raw: Record<string, unknown>) {
  const entries = Object.entries(raw).filter(
    ([, v]) => v !== null && v !== undefined && v !== ""
  );
  if (entries.length === 0) return null;
  return (
    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
      {entries.slice(0, 12).map(([k, v]) => {
        const displayVal =
          typeof v === "object" ? JSON.stringify(v) : String(v);
        return (
          <div
            key={k}
            className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-xs"
          >
            <div className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
              {k}
            </div>
            <div
              className="mt-0.5 truncate font-mono font-semibold text-[var(--text-primary)]"
              title={displayVal}
            >
              {displayVal}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function AgyQuotaCard({
  refreshNonce = 0,
  onToast,
}: {
  refreshNonce?: number;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [report, setReport] = useState<AgyUsageReport | null>(null);
  const [loading, setLoading] = useState(true);

  const loadUsage = useCallback(async () => {
    setLoading(true);
    try {
      const rep = await api.getAgyUsage();
      setReport(rep);
    } catch (err) {
      setReport({
        available: false,
        signedIn: false,
        binaryVersion: null,
        summaryText: null,
        rawJson: null,
        error: String(err),
        fetchedAt: new Date().toISOString(),
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadUsage();
  }, [loadUsage, refreshNonce]);

  return (
    <section
      data-testid="agy-quota-card"
      className="rounded-xl border border-[var(--accent-border)] bg-[var(--surface-panel)] p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-[var(--accent)]" />
          <h3 className="text-sm font-semibold text-[var(--text-primary)]">
            反重力 CLI 账号配额（agy usage）
          </h3>
          {report?.binaryVersion && (
            <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[10px] font-medium text-[var(--accent)]">
              v{report.binaryVersion}
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5">
          {report?.available && !report.signedIn && (
            <button
              type="button"
              onClick={() =>
                api
                  .openAgyLoginTerminal()
                  .then(() =>
                    onToast("已打开终端运行 agy，完成登录后点右侧刷新配额", "info")
                  )
                  .catch((e) => onToast(`打开失败: ${String(e)}`, "error"))
              }
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-solid-hover)]"
            >
              <Terminal className="h-3 w-3" />
              打开 agy 登录
            </button>
          )}
          <button
            type="button"
            disabled={loading}
            onClick={loadUsage}
            title="刷新反重力配额"
            className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] disabled:opacity-40"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      <div className="mt-3">
        {loading && !report ? (
          <p className="text-xs text-[var(--text-muted)]">
            正在查询反重力 CLI 配额...
          </p>
        ) : !report?.available ? (
          <p className="text-xs text-[var(--text-muted)]">
            {report?.error ?? "未检测到本机安装的 agy CLI。"}
          </p>
        ) : !report.signedIn ? (
          <div className="flex items-center gap-2 rounded-lg border border-amber-500/25 bg-amber-500/[0.06] px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>
              {report.error ?? "尚未登录反重力 CLI，请先在终端运行 agy 完成认证。"}
            </span>
          </div>
        ) : report.rawJson ? (
          renderQuotaEntries(report.rawJson)
        ) : report.summaryText ? (
          <pre className="overflow-x-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3 font-mono text-[11px] text-[var(--text-primary)]">
            {report.summaryText}
          </pre>
        ) : (
          <p className="text-xs text-emerald-600 dark:text-emerald-400">
            反重力 CLI 已认证连接正常。
          </p>
        )}
      </div>
    </section>
  );
}
