import { Copy, Download, FileBarChart2, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { api, copyTextToClipboard } from "../api";
import type { PeriodReport } from "../types";

const DAY_PRESETS = [
  { days: 7, label: "近 7 天（周报）" },
  { days: 14, label: "近 14 天" },
  { days: 30, label: "近 30 天（月报）" },
];

export function ReportPage({
  onToast,
}: {
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [days, setDays] = useState<number>(7);
  const [report, setReport] = useState<PeriodReport | null>(null);
  const [markdownDraft, setMarkdownDraft] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(true);

  const generate = async (targetDays: number) => {
    setLoading(true);
    try {
      const res = await api.generatePeriodReport(targetDays);
      setReport(res);
      setMarkdownDraft(res.markdown);
    } catch (err) {
      onToast(`生成复盘报告失败: ${String(err)}`, "error");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    generate(days);
  }, [days]);

  const handleCopy = async () => {
    try {
      await copyTextToClipboard(markdownDraft);
      onToast("已复制 Markdown 进展复盘报告到剪贴板", "success");
    } catch (err) {
      onToast(`复制失败: ${String(err)}`, "error");
    }
  };

  const handleExport = async () => {
    const defaultName = report
      ? `AI项目进展复盘-${report.sinceDate}-至-${report.untilDate}.md`
      : "AI项目进展复盘.md";
    const filePath = await api.pickSaveMarkdownFile(defaultName);
    if (!filePath) return;
    try {
      await api.writeTextFile(filePath, markdownDraft);
      onToast(`已导出报告到 ${filePath}`, "success");
    } catch (err) {
      onToast(`导出失败: ${String(err)}`, "error");
    }
  };

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Header */}
      <div className="shrink-0 border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-6 py-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="flex items-center gap-2 text-lg font-semibold tracking-tight text-[var(--text-primary)]">
              <FileBarChart2 className="h-5 w-5 text-violet-500" />
              进展复盘与周报导出
            </h1>
            <p className="text-xs text-[var(--text-muted)]">
              自动汇总指定时间段内所有项目的已完成待改项、进度日志与 Git 提交记录
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {DAY_PRESETS.map((p) => (
              <button
                key={p.days}
                onClick={() => setDays(p.days)}
                className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                  days === p.days
                    ? "border-violet-500/50 bg-violet-500/12 text-violet-700 dark:text-violet-300"
                    : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                }`}
              >
                {p.label}
              </button>
            ))}
            <button
              onClick={() => generate(days)}
              disabled={loading}
              className="rounded-lg border border-[var(--border-hairline)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
              title="重新汇总"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
              />
            </button>
          </div>
        </div>
      </div>

      {/* Body */}
      <div className="flex flex-1 flex-col gap-4 overflow-y-auto p-6">
        {/* KPI Strip */}
        {report && (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {[
              ["活跃项目", `${report.activeProjectCount} 个`],
              ["已完成待改项", `${report.totalCompletedChanges} 项`],
              ["进度日志", `${report.totalProgressEntries} 条`],
              ["Git 提交", `${report.totalCommits} 次`],
            ].map(([label, val]) => (
              <div
                key={label}
                className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-4 py-3"
              >
                <div className="text-[11px] text-[var(--text-muted)]">
                  {label}
                </div>
                <div className="mt-1 font-mono text-lg font-semibold text-[var(--text-primary)]">
                  {val}
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Markdown Editor / Preview */}
        <div className="flex flex-1 flex-col overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
          <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-2.5">
            <span className="text-xs font-medium text-[var(--text-secondary)]">
              Markdown 报告内容（可直接微调后复制或导出）
            </span>
            <div className="flex items-center gap-2">
              <button
                onClick={handleCopy}
                disabled={loading}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
              >
                <Copy className="h-3.5 w-3.5" />
                一键复制
              </button>
              <button
                onClick={handleExport}
                disabled={loading}
                className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-violet-700"
              >
                <Download className="h-3.5 w-3.5" />
                导出 .md 文件
              </button>
            </div>
          </div>
          {loading ? (
            <div className="flex flex-1 items-center justify-center py-16 text-xs text-[var(--text-muted)]">
              正在并发汇总所有项目的 Git 提交、进度与待改项...
            </div>
          ) : (
            <textarea
              value={markdownDraft}
              onChange={(e) => setMarkdownDraft(e.target.value)}
              className="min-h-[380px] flex-1 resize-none bg-transparent p-4 font-mono text-xs leading-relaxed text-[var(--text-primary)] focus:outline-none"
            />
          )}
        </div>
      </div>
    </div>
  );
}
