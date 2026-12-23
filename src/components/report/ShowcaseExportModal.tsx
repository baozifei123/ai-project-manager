import {
  Briefcase,
  Copy,
  Download,
  FileCode2,
  ShieldCheck,
  Sparkles,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { api, copyTextToClipboard } from "../../api";
import {
  formatShowcaseHtml,
  formatShowcaseMarkdown,
  selectExportShowcaseItems,
  type ShowcaseExportPreset,
} from "../../lib/showcaseUtils";
import type { ShowcaseSnapshot } from "../../types";
import { MarkdownPreview } from "../MarkdownPreview";

interface ShowcaseExportModalProps {
  open: boolean;
  snapshot: ShowcaseSnapshot | null;
  defaultPeriodOnly?: boolean;
  onClose: () => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

export function ShowcaseExportModal({
  open,
  snapshot,
  defaultPeriodOnly = false,
  onClose,
  onToast,
}: ShowcaseExportModalProps) {
  const [preset, setPreset] = useState<ShowcaseExportPreset>("portfolio");
  const [periodOnly, setPeriodOnly] = useState(defaultPeriodOnly);
  const [includeGithub, setIncludeGithub] = useState(true);
  const [includeShipLog, setIncludeShipLog] = useState(true);
  const [includeCovers, setIncludeCovers] = useState(true);
  const [customTitle, setCustomTitle] = useState("");

  useEffect(() => {
    if (!open) return;
    setPeriodOnly(defaultPeriodOnly);
  }, [open, defaultPeriodOnly]);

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

  const isAllTime = Boolean(snapshot?.isAllTime);
  const effectivePeriodOnly = !isAllTime && periodOnly;

  const exportOpts = useMemo(
    () => ({
      preset,
      periodOnly: effectivePeriodOnly,
      includeGithub,
      includeShipLog,
      includeCovers,
      customTitle,
    }),
    [
      preset,
      effectivePeriodOnly,
      includeGithub,
      includeShipLog,
      includeCovers,
      customTitle,
    ]
  );

  const selectedItems = useMemo(
    () => (snapshot ? selectExportShowcaseItems(snapshot, exportOpts) : []),
    [snapshot, exportOpts]
  );

  const markdown = useMemo(
    () => (snapshot ? formatShowcaseMarkdown(snapshot, exportOpts) : ""),
    [snapshot, exportOpts]
  );

  if (!open || !snapshot) return null;

  const handleCopyMd = async () => {
    try {
      await copyTextToClipboard(markdown);
      onToast("已复制脱敏成果清单 Markdown 到剪贴板", "success");
    } catch (err) {
      onToast(`复制失败: ${String(err)}`, "error");
    }
  };

  const handleExportMd = async () => {
    const stamp = new Date().toISOString().slice(0, 10);
    const suffix = preset === "work" ? "汇报版" : "作品集";
    const filePath = await api.pickSaveMarkdownFile(
      `个人成果清单-${suffix}-${stamp}.md`
    );
    if (!filePath) return;
    try {
      await api.writeTextFile(filePath, markdown);
      onToast(`已导出 Markdown 至 ${filePath}`, "success");
    } catch (err) {
      onToast(`导出失败: ${String(err)}`, "error");
    }
  };

  const handleExportHtml = async () => {
    const stamp = new Date().toISOString().slice(0, 10);
    const suffix = preset === "work" ? "汇报展板" : "作品成果墙";
    const filePath = await api.pickSaveHtmlFile(
      `个人成果墙-${suffix}-${stamp}.html`
    );
    if (!filePath) return;
    try {
      const html = formatShowcaseHtml(snapshot, exportOpts);
      await api.writeTextFile(filePath, html);
      onToast(`已导出独立单文件 HTML 展板至 ${filePath}`, "success");
    } catch (err) {
      onToast(`导出 HTML 失败: ${String(err)}`, "error");
    }
  };

  const modalContent = (
    <div
      data-testid="showcase-export-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex h-[min(86vh,820px)] w-[min(1020px,94vw)] flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--surface-panel)] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-6 py-4">
          <div>
            <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">
              导出对外成果展板
            </h2>
            <p className="mt-0.5 text-xs text-[var(--text-muted)]">
              支持脱敏 Markdown 清单，以及零依赖、带明暗主题筛选的单文件 HTML 展示页
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body: Left Controls + Right Live Preview */}
        <div className="grid min-h-0 flex-1 grid-cols-1 overflow-hidden md:grid-cols-[310px_1fr]">
          <div className="min-h-0 space-y-4 overflow-y-auto overscroll-contain border-b border-[var(--border-hairline)] bg-[var(--surface-base)] p-5 text-xs md:border-r md:border-b-0">
            {/* Dual Presets */}
            <div className="space-y-2">
              <div className="text-[11px] font-medium text-[var(--text-muted)]">
                对外场景预设
              </div>
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  data-testid="showcase-export-preset-portfolio"
                  onClick={() => setPreset("portfolio")}
                  className={`flex flex-col items-start gap-1 rounded-xl border p-2.5 text-left transition ${
                    preset === "portfolio"
                      ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                      : "border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Sparkles className="h-4 w-4" />
                  <span className="font-semibold">个人作品集</span>
                  <span className="text-[10.5px] opacity-80">
                    全量已上墙成果
                  </span>
                </button>
                <button
                  type="button"
                  data-testid="showcase-export-preset-work"
                  onClick={() => setPreset("work")}
                  className={`flex flex-col items-start gap-1 rounded-xl border p-2.5 text-left transition ${
                    preset === "work"
                      ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                      : "border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <Briefcase className="h-4 w-4" />
                  <span className="font-semibold">职场/团队汇报</span>
                  <span className="text-[10.5px] opacity-80">
                    过滤副业与实验组
                  </span>
                </button>
              </div>
            </div>

            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                自定义标题（可选）
              </label>
              <input
                type="text"
                value={customTitle}
                onChange={(e) => setCustomTitle(e.target.value)}
                placeholder={
                  preset === "work"
                    ? "个人工具与交付成果清单（汇报版）"
                    : "个人工具与作品成果墙"
                }
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-border)]"
              />
            </div>

            <div className="space-y-2.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-3">
              <label
                title={
                  isAllTime
                    ? "全部时间口径下默认导出全部已收录成果"
                    : undefined
                }
                className={`flex items-center justify-between ${
                  isAllTime
                    ? "cursor-not-allowed text-[var(--text-muted)] opacity-60"
                    : "cursor-pointer text-[var(--text-secondary)]"
                }`}
              >
                <span>仅导出本周期新增/升级成果</span>
                <input
                  type="checkbox"
                  disabled={isAllTime}
                  checked={effectivePeriodOnly}
                  onChange={(e) => setPeriodOnly(e.target.checked)}
                  className="accent-[var(--accent)]"
                />
              </label>
              <label className="flex cursor-pointer items-center justify-between text-[var(--text-secondary)]">
                <span>附带 GitHub 仓库链接</span>
                <input
                  type="checkbox"
                  checked={includeGithub}
                  onChange={(e) => setIncludeGithub(e.target.checked)}
                  className="accent-[var(--accent)]"
                />
              </label>
              <label className="flex cursor-pointer items-center justify-between text-[var(--text-secondary)]">
                <span>附带发版里程碑时间轴</span>
                <input
                  type="checkbox"
                  checked={includeShipLog}
                  onChange={(e) => setIncludeShipLog(e.target.checked)}
                  className="accent-[var(--accent)]"
                />
              </label>
              <label className="flex cursor-pointer items-center justify-between text-[var(--text-secondary)]">
                <span>HTML 内联封面截图</span>
                <input
                  type="checkbox"
                  checked={includeCovers}
                  onChange={(e) => setIncludeCovers(e.target.checked)}
                  className="accent-[var(--accent)]"
                />
              </label>
            </div>

            <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/8 p-3 text-[11px] text-emerald-700 dark:text-emerald-300">
              <div className="flex items-center gap-1.5 font-medium">
                <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
                已开启强制隐私脱敏
              </div>
              <p className="mt-1 opacity-90">
                自动剥离本地磁盘路径、Token 费用、AI 会话、内部待改与已移出项目。本次共导出{" "}
                <strong className="font-mono">{selectedItems.length}</strong> 项成果。
              </p>
            </div>
          </div>

          <div className="min-h-0 overflow-y-auto overscroll-contain bg-[var(--surface-panel)] p-6">
            <MarkdownPreview content={markdown} />
          </div>
        </div>

        {/* Footer Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-hairline)] bg-[var(--surface-base)] px-6 py-3">
          <span className="text-xs text-[var(--text-muted)]">
            HTML 展板自带打印优化，浏览器打开后可直接导出 PDF 或截图分享
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleCopyMd}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
            >
              <Copy className="h-3.5 w-3.5" />
              复制 Markdown
            </button>
            <button
              type="button"
              onClick={handleExportMd}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
            >
              <Download className="h-3.5 w-3.5" />
              导出 .md
            </button>
            <button
              type="button"
              data-testid="showcase-export-html-btn"
              onClick={handleExportHtml}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-[var(--accent-solid-hover)]"
            >
              <FileCode2 className="h-3.5 w-3.5" />
              导出单文件 HTML 展板
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined"
    ? createPortal(modalContent, document.body)
    : modalContent;
}
