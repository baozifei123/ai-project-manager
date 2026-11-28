import { AlertTriangle, Copy, Home, RotateCcw } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode } from "react";
import { copyTextToClipboard } from "../api";

interface Props {
  resetKey: string;
  onGoOverview: () => void;
  onToast?: (msg: string, tone?: "info" | "success" | "error") => void;
  children: ReactNode;
}

interface State {
  error: Error | null;
}

export class PageErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[PageErrorBoundary]", error, info.componentStack);
  }

  componentDidUpdate(prevProps: Props) {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  render() {
    if (!this.state.error) {
      return this.props.children;
    }

    const message = this.state.error.message || String(this.state.error);
    const stack = this.state.error.stack || message;

    return (
      <div
        data-testid="page-error-boundary"
        className="flex h-full items-center justify-center p-6"
      >
        <div className="pm-card w-full max-w-lg rounded-2xl border border-rose-500/30 p-6">
          <div className="flex items-start gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-rose-500/12 text-rose-500">
              <AlertTriangle className="h-5 w-5" />
            </div>
            <div className="min-w-0 flex-1">
              <h2 className="text-sm font-semibold text-[var(--text-primary)]">
                当前视图渲染异常
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-[var(--text-muted)]">
                已隔离错误以防止整个窗口崩溃。你可以重试当前视图、切回项目总览，或复制错误详情排查。
              </p>
            </div>
          </div>

          <pre className="mt-4 max-h-36 overflow-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3 font-mono text-[11px] text-rose-600 dark:text-rose-400">
            {message}
          </pre>

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => this.setState({ error: null })}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-medium text-white transition hover:brightness-110"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              重试当前视图
            </button>
            <button
              type="button"
              onClick={() => {
                this.setState({ error: null });
                this.props.onGoOverview();
              }}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
            >
              <Home className="h-3.5 w-3.5" />
              返回项目总览
            </button>
            <button
              type="button"
              onClick={async () => {
                try {
                  await copyTextToClipboard(stack);
                  this.props.onToast?.("已复制错误堆栈到剪贴板", "success");
                } catch {
                  this.props.onToast?.("复制失败", "error");
                }
              }}
              className="ml-auto inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
            >
              <Copy className="h-3.5 w-3.5" />
              复制错误
            </button>
          </div>
        </div>
      </div>
    );
  }
}
