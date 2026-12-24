import { Check, Copy, X } from "lucide-react";
import { useState } from "react";
import { copyTextToClipboard } from "../api";
import type { ToastMsg } from "../hooks/useToastQueue";

export function ToastStack({
  toasts,
  onPauseTimer,
  onResumeTimer,
  onDismiss,
}: {
  toasts: ToastMsg[];
  onPauseTimer: (id: number) => void;
  onResumeTimer: (id: number, delayMs: number) => void;
  onDismiss: (id: number) => void;
}) {
  const [copiedId, setCopiedId] = useState<number | null>(null);

  if (toasts.length === 0) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="pointer-events-none fixed bottom-4 left-1/2 z-50 flex -translate-x-1/2 flex-col items-center gap-2"
    >
      {toasts.map((t) => {
        const isCopied = copiedId === t.id;
        return (
          <div
            key={t.id}
            onMouseEnter={() => onPauseTimer(t.id)}
            onMouseLeave={() => onResumeTimer(t.id, Math.min(t.ttlMs, 2600))}
            className={`pm-glass pm-toast pointer-events-auto flex max-w-[min(90vw,560px)] items-center gap-2.5 rounded-xl border px-3.5 py-2 text-xs font-medium text-[var(--text-primary)] select-text ${
              t.tone === "success"
                ? "border-emerald-500/35"
                : t.tone === "error"
                ? "border-rose-500/45"
                : "border-[var(--border-hairline)]"
            }`}
          >
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${
                t.tone === "success"
                  ? "bg-emerald-500"
                  : t.tone === "error"
                  ? "bg-rose-500"
                  : "bg-[var(--accent)]"
              }`}
            />
            <span className="min-w-0 break-words">{t.text}</span>
            {t.tone === "error" && t.detail && (
              <button
                type="button"
                data-testid="toast-copy-detail-btn"
                title={`点击复制完整技术详情：\n${t.detail}`}
                onClick={() => {
                  void copyTextToClipboard(t.detail!).then(() => {
                    setCopiedId(t.id);
                    window.setTimeout(() => {
                      setCopiedId((cur) => (cur === t.id ? null : cur));
                    }, 1800);
                  });
                }}
                className="inline-flex shrink-0 items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/10 px-2 py-0.5 text-[11px] font-medium text-rose-700 transition hover:bg-rose-500/20 dark:text-rose-300"
              >
                {isCopied ? (
                  <>
                    <Check className="h-3 w-3" />
                    <span>已复制</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3 w-3" />
                    <span>复制详情</span>
                  </>
                )}
              </button>
            )}
            {t.action && (
              <button
                type="button"
                data-testid="toast-undo-btn"
                onClick={() => {
                  const fn = t.action!.onClick;
                  onDismiss(t.id);
                  fn();
                }}
                className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-semibold text-[var(--accent)] transition-colors hover:brightness-110"
              >
                <span>{t.action.label}</span>
                {(t.action.label.includes("撤销") ||
                  t.action.label.includes("撤回")) && (
                  <kbd className="rounded border border-[var(--accent-border)] bg-[var(--surface-panel)]/70 px-1 py-0 font-mono text-[9px] leading-tight opacity-85">
                    Ctrl+Z
                  </kbd>
                )}
              </button>
            )}
            <button
              type="button"
              onClick={() => onDismiss(t.id)}
              aria-label="关闭提示"
              title="关闭"
              className="-mr-1 shrink-0 rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
