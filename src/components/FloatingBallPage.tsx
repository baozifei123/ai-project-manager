import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { Eye, EyeOff, Plus } from "lucide-react";
import { api } from "../api";
import { BrandGlyph } from "./BrandLogo";

type DockEdge = "left" | "right" | "top" | "free";

function toDockEdge(v: string): DockEdge {
  if (v === "left" || v === "top" || v === "free") return v;
  return "right";
}

export function FloatingBallPage() {
  const [expanded, setExpanded] = useState(false);
  const [edge, setEdge] = useState<DockEdge>("right");
  const [mainVisible, setMainVisible] = useState(true);
  const [liveCount, setLiveCount] = useState(0);
  const [workingCount, setWorkingCount] = useState(0);
  const [hiddenCount, setHiddenCount] = useState(0);
  const draggingRef = useRef(false);
  const collapseTimerRef = useRef<number | null>(null);

  // Transparent frameless viewport with zero scrollbars
  useEffect(() => {
    const html = document.documentElement;
    const body = document.body;
    const root = document.getElementById("root");
    html.style.background = "transparent";
    body.style.background = "transparent";
    body.style.overflow = "hidden";
    body.style.margin = "0";
    if (root) root.style.background = "transparent";
  }, []);

  // Load initial edge & main window visibility
  useEffect(() => {
    let active = true;
    api
      .isMainWindowVisible()
      .then((vis) => {
        if (active) setMainVisible(Boolean(vis));
      })
      .catch(() => {});
    api
      .getFloatingBallEdge()
      .then((e) => {
        if (!active) return;
        setEdge(toDockEdge(e));
        setExpanded(false);
      })
      .catch(() => {});

    let unVis: (() => void) | null = null;
    let unEdge: (() => void) | null = null;
    listen<boolean>("main-window-visibility", (ev) => {
      setMainVisible(Boolean(ev.payload));
    })
      .then((fn) => {
        unVis = fn;
      })
      .catch(() => {});
    listen<string>("floating-ball-edge-changed", (ev) => {
      setEdge(toDockEdge(ev.payload));
      setExpanded(false);
    })
      .then((fn) => {
        unEdge = fn;
      })
      .catch(() => {});

    return () => {
      active = false;
      if (unVis) unVis();
      if (unEdge) unEdge();
    };
  }, []);

  // Poll & listen for live / stealth status indicator
  useEffect(() => {
    let active = true;
    const refreshStatus = () => {
      api
        .getAgentStealthOverview()
        .then((ov) => {
          if (!active) return;
          setLiveCount(ov.liveCount);
          setWorkingCount(ov.workingLiveCount);
          setHiddenCount(ov.hiddenCount);
        })
        .catch(() => {});
    };
    refreshStatus();
    const timer = window.setInterval(refreshStatus, 15000);
    let unStealth: (() => void) | null = null;
    listen("agent-stealth-changed", () => refreshStatus())
      .then((fn) => {
        unStealth = fn;
      })
      .catch(() => {});

    return () => {
      active = false;
      window.clearInterval(timer);
      if (unStealth) unStealth();
    };
  }, []);

  const clearCollapseTimer = () => {
    if (collapseTimerRef.current !== null) {
      window.clearTimeout(collapseTimerRef.current);
      collapseTimerRef.current = null;
    }
  };

  const expandDock = () => {
    clearCollapseTimer();
    if (expanded) return;
    setExpanded(true);
    api
      .setFloatingBallExpanded(true)
      .then((e) => setEdge(toDockEdge(e)))
      .catch(() => {});
  };

  const scheduleCollapseDock = () => {
    clearCollapseTimer();
    if (draggingRef.current) return;
    collapseTimerRef.current = window.setTimeout(() => {
      if (draggingRef.current) return;
      setExpanded(false);
      api.setFloatingBallExpanded(false).catch(() => {});
    }, 220);
  };

  /**
   * Reliable Pointer-Capture manual window drag:
   * - Movement < 5px => crisp single click
   * - Movement >= 5px => smooth rAF screen-coordinate move anywhere across desktop;
   *   on release Rust decides whether to dock (<=32px of left/right/top) or stay "free" always-on-top.
   */
  const startDragOrClick = (
    e: React.PointerEvent<HTMLElement>,
    onClickAction?: () => void
  ) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const target = e.currentTarget;
    const pointerId = e.pointerId;
    try {
      target.setPointerCapture(pointerId);
    } catch {}

    const startX = e.screenX;
    const startY = e.screenY;
    const dpr = window.devicePixelRatio || 1;
    let dragged = false;
    let dragStartedPromise: Promise<void> | null = null;
    let rafId: number | null = null;
    let pendingDx = 0;
    let pendingDy = 0;

    const flushMove = () => {
      rafId = null;
      if (!dragged) return;
      api.moveFloatingBallBy(pendingDx, pendingDy).catch(() => {});
    };

    const cleanup = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      try {
        if (target.hasPointerCapture(pointerId)) {
          target.releasePointerCapture(pointerId);
        }
      } catch {}
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };

    const onMove = (ev: PointerEvent) => {
      const dxCss = ev.screenX - startX;
      const dyCss = ev.screenY - startY;
      if (!dragged) {
        if (Math.hypot(dxCss, dyCss) < 5) return;
        dragged = true;
        draggingRef.current = true;
        clearCollapseTimer();
        setExpanded(true);
        dragStartedPromise = api.beginFloatingBallDrag().catch(() => {});
      }
      pendingDx = Math.round(dxCss * dpr);
      pendingDy = Math.round(dyCss * dpr);
      if (rafId === null) {
        rafId = window.requestAnimationFrame(() => {
          if (dragStartedPromise) {
            dragStartedPromise.then(flushMove);
          } else {
            flushMove();
          }
        });
      }
    };

    const finishDrag = () => {
      const done = dragStartedPromise ?? Promise.resolve();
      done
        .then(() => api.endFloatingBallDrag())
        .then((newEdge) => {
          setEdge(toDockEdge(newEdge));
        })
        .catch(() => {})
        .finally(() => {
          draggingRef.current = false;
        });
    };

    const onUp = () => {
      cleanup();
      if (dragged) {
        finishDrag();
      } else if (onClickAction) {
        onClickAction();
      }
    };

    const onCancel = () => {
      cleanup();
      if (dragged) {
        finishDrag();
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  };

  const handleContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    api.showFloatingBallMenu().catch(() => {});
  };

  const isHorizontal = edge === "top";
  const filamentClass =
    liveCount > 0
      ? isHorizontal
        ? "bg-gradient-to-r from-emerald-400 to-sky-400 shadow-[0_0_8px_rgba(52,211,153,0.75)]"
        : "bg-gradient-to-b from-emerald-400 to-sky-400 shadow-[0_0_8px_rgba(52,211,153,0.75)]"
      : hiddenCount > 0
      ? isHorizontal
        ? "bg-gradient-to-r from-violet-400 to-indigo-400 shadow-[0_0_8px_rgba(167,139,250,0.75)]"
        : "bg-gradient-to-b from-violet-400 to-indigo-400 shadow-[0_0_8px_rgba(167,139,250,0.75)]"
      : isHorizontal
      ? "bg-gradient-to-r from-amber-300/90 to-slate-300/65 shadow-[0_0_6px_rgba(245,158,11,0.5)]"
      : "bg-gradient-to-b from-amber-300/90 to-slate-300/65 shadow-[0_0_6px_rgba(245,158,11,0.5)]";

  const containerAlign =
    edge === "left" || edge === "free"
      ? "items-center justify-start"
      : edge === "right"
      ? "items-center justify-end"
      : "items-start justify-center";

  const pillMargin =
    edge === "left" || edge === "free"
      ? "ml-2"
      : edge === "right"
      ? "mr-2"
      : "mt-2";

  const statusDot =
    liveCount > 0 ? (
      <span
        data-testid="floating-ball-live-dot"
        className="absolute top-0.5 right-0.5 flex h-2 w-2 items-center justify-center"
      >
        {workingCount > 0 && (
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
        )}
        <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-emerald-400 shadow-[0_0_5px_#10b981]" />
      </span>
    ) : hiddenCount > 0 ? (
      <span
        data-testid="floating-ball-stealth-dot"
        className="absolute top-0.5 right-0.5 h-1.5 w-1.5 rounded-full bg-violet-400 shadow-[0_0_5px_#a78bfa]"
      />
    ) : null;

  return (
    <div
      data-testid="floating-ball-root"
      data-expanded={expanded ? "1" : "0"}
      data-edge={edge}
      onMouseEnter={expandDock}
      onMouseLeave={scheduleCollapseDock}
      onContextMenu={handleContextMenu}
      className={`flex h-screen w-screen select-none bg-transparent ${containerAlign}`}
    >
      {!expanded && edge === "free" ? (
        /* Collapsed Free-Floating State: single compact 44x44 Obsidian Glass Circular Orb */
        <button
          type="button"
          data-testid="floating-free-orb"
          onPointerDown={(e) =>
            startDragOrClick(e, () => {
              api.toggleMainWindow().catch(() => {});
            })
          }
          title="单击唤起/收起主界面 · 移入展开快捷功能 · 按住拖动可自由定位或贴边收纳"
          aria-label="AI 项目管理器 悬浮球"
          className={`relative ml-2 flex h-11 w-11 cursor-grab items-center justify-center rounded-full border border-white/18 bg-[radial-gradient(circle_at_30%_25%,#222836_0%,#0d111a_68%,#07090f_100%)] shadow-[0_8px_24px_rgba(0,0,0,0.5),inset_0_1px_1px_rgba(255,255,255,0.18)] transition-all duration-200 hover:opacity-100 active:scale-95 active:cursor-grabbing focus:outline-none ${
            mainVisible ? "opacity-55" : "opacity-95"
          }`}
        >
          <BrandGlyph className="h-5 w-5" />
          {liveCount > 0 ? (
            <span
              data-testid="floating-ball-live-dot"
              className="absolute top-0.5 right-0.5 flex h-2.5 w-2.5 items-center justify-center"
            >
              {workingCount > 0 && (
                <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
              )}
              <span className="relative inline-flex h-2 w-2 rounded-full border border-[#0d111a] bg-emerald-400 shadow-[0_0_6px_#10b981]" />
            </span>
          ) : hiddenCount > 0 ? (
            <span
              data-testid="floating-ball-stealth-dot"
              className="absolute top-0.5 right-0.5 h-2 w-2 rounded-full border border-[#0d111a] bg-violet-400 shadow-[0_0_6px_#a78bfa]"
            />
          ) : null}
        </button>
      ) : !expanded ? (
        /* Collapsed Edge-Docked State: whisper-thin 9px obsidian edge fin */
        <button
          type="button"
          data-testid="floating-edge-handle"
          onPointerDown={(e) =>
            startDragOrClick(e, () => {
              api.toggleMainWindow().catch(() => {});
            })
          }
          title="移入展开快捷胶囊 · 单击唤起主界面 · 拖离边缘变为单图标悬浮球"
          aria-label="AI 项目管理器 贴边悬浮条"
          className={`flex cursor-pointer items-center justify-center border border-white/18 bg-[#0d111a]/90 shadow-[0_4px_14px_rgba(0,0,0,0.45)] transition-opacity duration-200 hover:opacity-100 focus:outline-none ${
            edge === "top"
              ? "h-[9px] w-12 rounded-b-full border-t-0"
              : edge === "left"
              ? "h-12 w-[9px] rounded-r-full border-l-0"
              : "h-12 w-[9px] rounded-l-full border-r-0"
          } ${mainVisible ? "opacity-55" : "opacity-92"}`}
        >
          <span
            data-testid="floating-edge-filament"
            className={`rounded-full ${
              edge === "top" ? "h-[2.5px] w-5" : "h-5 w-[2.5px]"
            } ${filamentClass} ${workingCount > 0 ? "animate-pulse" : ""}`}
          />
        </button>
      ) : (
        /* Expanded 3-Icon Obsidian Glass Pill (auto-collapses on mouse leave to orb or edge fin) */
        <div
          data-testid="floating-dock-pill"
          onPointerDown={(e) => {
            if ((e.target as HTMLElement).closest("button")) return;
            startDragOrClick(e);
          }}
          className={`flex h-[44px] items-center gap-1.5 rounded-full border border-white/16 bg-[#0d111a]/95 px-2 shadow-[0_10px_28px_rgba(0,0,0,0.52),inset_0_1px_0_rgba(255,255,255,0.14)] ${pillMargin}`}
        >
          {/* Primary Emblem Button: click toggles main window; drag moves freely or docks */}
          <button
            type="button"
            data-testid="floating-ball-btn"
            data-main-visible={mainVisible ? "1" : "0"}
            onPointerDown={(e) =>
              startDragOrClick(e, () => {
                api.toggleMainWindow().catch(() => {});
              })
            }
            title="单击唤起/收起主界面 · 按住拖动可自由定位或贴边收纳"
            aria-label="唤起或收起 AI 项目管理器主界面"
            className="relative flex h-8 w-8 cursor-grab items-center justify-center rounded-full bg-white/[0.09] transition hover:bg-white/[0.16] active:scale-95 active:cursor-grabbing focus:outline-none"
          >
            <BrandGlyph className="h-[19px] w-[19px]" />
            {statusDot}
          </button>

          <span className="h-4 w-px bg-white/12" />

          {/* Quick Capture (+) */}
          <button
            type="button"
            data-testid="floating-ball-capture-btn"
            onClick={() => api.floatingBallQuickCapture().catch(() => {})}
            title="快速记待改 (Ctrl+Shift+N)"
            aria-label="快速记待改"
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-slate-300 transition hover:bg-white/10 hover:text-white active:scale-95 focus:outline-none"
          >
            <Plus className="h-3.5 w-3.5" />
          </button>

          {/* 1-Click Stealth Toggle */}
          <button
            type="button"
            data-testid="floating-ball-stealth-btn"
            onClick={() => api.floatingBallToggleStealth().catch(() => {})}
            title={
              hiddenCount > 0
                ? `恢复已隐身会话 (${hiddenCount} 条)`
                : "开启一键隐身 (Alt+Shift+H)"
            }
            aria-label="一键切换 Agent 隐身"
            className={`flex h-7 w-7 cursor-pointer items-center justify-center rounded-full transition active:scale-95 focus:outline-none ${
              hiddenCount > 0
                ? "bg-violet-500/20 text-violet-300 hover:bg-violet-500/30"
                : "text-slate-300 hover:bg-white/10 hover:text-white"
            }`}
          >
            {hiddenCount > 0 ? (
              <Eye className="h-3.5 w-3.5" />
            ) : (
              <EyeOff className="h-3.5 w-3.5" />
            )}
          </button>
        </div>
      )}
    </div>
  );
}
