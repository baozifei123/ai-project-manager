import { ChevronDown, ChevronUp, X } from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  DEFAULT_DETAIL_WIDTH,
  detailWidth,
  isNarrowSplitContainer,
  neighbor,
} from "../lib/sessionSplit";

const STORAGE_KEY = "session-detail-width";
const CLOSE_ANIM_MS = 120;

export function SessionSplit({
  ids,
  active,
  select,
  children,
  detail,
  blocked,
}: {
  ids: string[];
  active: string | null;
  select: (id: string | null) => void;
  children: ReactNode;
  detail: ReactNode | ((headerNav: ReactNode) => ReactNode);
  blocked?: boolean;
}) {
  const root = useRef<HTMLDivElement>(null);
  const [available, setAvailable] = useState(1280);
  const [width, setWidth] = useState(() => {
    try {
      const saved = Number(window.localStorage.getItem(STORAGE_KEY));
      return Number.isFinite(saved) && saved >= 320
        ? saved
        : DEFAULT_DETAIL_WIDTH;
    } catch {
      return DEFAULT_DETAIL_WIDTH;
    }
  });
  const [resizing, setResizing] = useState(false);

  // Keep the last rendered content alive during the 120ms slide-out animation
  const [rendered, setRendered] = useState(Boolean(active));
  const [closing, setClosing] = useState(false);
  const lastContentRef = useRef<ReactNode>(null);
  const closeTimerRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    setAvailable(el.clientWidth || 1280);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth > 0) setAvailable(el.clientWidth);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    if (active) {
      setRendered(true);
      setClosing(false);
    } else if (rendered) {
      setClosing(true);
      closeTimerRef.current = window.setTimeout(() => {
        setRendered(false);
        setClosing(false);
        closeTimerRef.current = null;
      }, CLOSE_ANIM_MS);
    }
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    };
  }, [active, rendered]);

  useEffect(() => {
    if (active) {
      root.current
        ?.querySelector("[data-reading=true]")
        ?.scrollIntoView?.({ block: "nearest", behavior: "smooth" });
    }
  }, [active]);

  const index = active ? ids.indexOf(active) : -1;
  const move = (direction: 1 | -1) => {
    const id = active && neighbor(ids, active, direction);
    if (id) select(id);
  };

  useEffect(() => {
    if (!active || blocked) return;
    function onKey(e: KeyboardEvent) {
      if (
        e.defaultPrevented ||
        e.altKey ||
        e.ctrlKey ||
        e.metaKey ||
        (e.target instanceof Element &&
          e.target.closest("input,textarea,select,[contenteditable]")) ||
        document.querySelector(
          ".fixed.inset-0:not([data-session-split-backdrop]),[aria-modal=true],dialog[open],[role=dialog],details[open] > .pm-popover"
        )
      ) {
        return;
      }
      if (e.key === "Escape") {
        select(null);
      } else if (e.key === "ArrowUp" || e.key === "k" || e.key === "K") {
        move(-1);
      } else if (e.key === "ArrowDown" || e.key === "j" || e.key === "J") {
        move(1);
      } else {
        return;
      }
      e.preventDefault();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const headerNav = (
    <div className="flex shrink-0 items-center gap-1">
      <div className="inline-flex h-7 items-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-[11px] text-[var(--text-muted)]">
        <button
          type="button"
          disabled={index <= 0}
          onClick={() => move(-1)}
          title="上一条会话 (↑ / K)"
          aria-label="上一条会话"
          className="flex h-5.5 w-5.5 items-center justify-center rounded-md transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:opacity-35"
        >
          <ChevronUp className="h-3.5 w-3.5" />
        </button>
        <span className="px-1 font-mono text-[10.5px] tabular-nums">
          {index < 0 ? "—" : `${index + 1}/${ids.length}`}
        </span>
        <button
          type="button"
          disabled={index < 0 || index >= ids.length - 1}
          onClick={() => move(1)}
          title="下一条会话 (↓ / J)"
          aria-label="下一条会话"
          className="flex h-5.5 w-5.5 items-center justify-center rounded-md transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:opacity-35"
        >
          <ChevronDown className="h-3.5 w-3.5" />
        </button>
      </div>
      <button
        type="button"
        onClick={() => select(null)}
        title="关闭详情 (Esc)"
        aria-label="关闭详情"
        className="flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-muted)] transition hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );

  const resolvedContent = active
    ? typeof detail === "function"
      ? detail(headerNav)
      : detail
    : null;
  if (active && resolvedContent) {
    lastContentRef.current = resolvedContent;
  }
  const bodyToRender = active ? resolvedContent : lastContentRef.current;

  const isNarrow = isNarrowSplitContainer(available);
  const clampedW = detailWidth(width, available);

  const resetWidth = () => {
    setWidth(DEFAULT_DETAIL_WIDTH);
    try {
      window.localStorage.setItem(STORAGE_KEY, String(DEFAULT_DETAIL_WIDTH));
    } catch {}
  };

  return (
    <div
      ref={root}
      className="relative flex h-full min-h-0 min-w-0 flex-1 overflow-hidden"
    >
      {children}

      {rendered && bodyToRender && (
        <>
          {isNarrow && (
            <div
              data-session-split-backdrop="true"
              onClick={() => select(null)}
              className={`fixed inset-0 z-20 bg-black/25 backdrop-blur-[1px] transition-opacity duration-150 ${
                closing ? "opacity-0" : "opacity-100"
              }`}
            />
          )}

          <div
            className={`${closing ? "pm-blade-out" : "pm-blade-in"} ${
              isNarrow
                ? "fixed inset-y-0 right-0 z-30 flex w-[min(92vw,520px)] shadow-2xl"
                : "flex h-full shrink-0"
            }`}
          >
            {/* Left-edge drag resizer matching ProjectMissionBlade */}
            {!isNarrow && (
              <div
                role="separator"
                aria-orientation="vertical"
                aria-label="调整详情宽度"
                title="拖动调整详情宽度（双击恢复默认）"
                onDoubleClick={resetWidth}
                onPointerDown={(e) => {
                  e.currentTarget.setPointerCapture(e.pointerId);
                  setResizing(true);
                }}
                onPointerMove={(e) => {
                  if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
                  const rect = root.current?.getBoundingClientRect();
                  if (!rect) return;
                  const next = detailWidth(rect.right - e.clientX, available);
                  setWidth(next);
                  try {
                    window.localStorage.setItem(STORAGE_KEY, String(next));
                  } catch {}
                }}
                onPointerUp={(e) => {
                  if (e.currentTarget.hasPointerCapture(e.pointerId)) {
                    e.currentTarget.releasePointerCapture(e.pointerId);
                  }
                  setResizing(false);
                }}
                onPointerCancel={() => setResizing(false)}
                className="group/blade flex w-1.5 shrink-0 cursor-col-resize touch-none items-center justify-center bg-transparent transition hover:bg-[var(--accent-soft)]"
              >
                <div
                  className={`w-0.5 rounded-full transition-all ${
                    resizing
                      ? "h-full bg-[var(--accent)]"
                      : "h-8 bg-transparent group-hover/blade:bg-[var(--accent)]/70"
                  }`}
                />
              </div>
            )}

            <aside
              style={isNarrow ? undefined : { width: clampedW }}
              className="flex h-full min-w-0 flex-1 flex-col overflow-hidden border-l border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-primary)]"
            >
              {bodyToRender}
            </aside>
          </div>
        </>
      )}
    </div>
  );
}
