import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Minus, Pin, PinOff, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import { applyDocumentTheme } from "../lib/themeSync";
import type { AppSettings } from "../types";
import { BrandGlyph } from "./BrandLogo";
import { T3DispatchConsole } from "./t3code/T3DispatchConsole";

interface ToastEntry {
  id: number;
  msg: string;
  tone: "info" | "success" | "error";
}

export function T3DispatchWindowPage() {
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [alwaysOnTop, setAlwaysOnTop] = useState(false);
  const [focusThreadId, setFocusThreadId] = useState<string | null>(null);
  const [toasts, setToasts] = useState<ToastEntry[]>([]);

  const pushToast = useCallback(
    (msg: string, tone: "info" | "success" | "error" = "info") => {
      const id = Date.now() + Math.floor(Math.random() * 1000);
      setToasts((prev) => [...prev.slice(-2), { id, msg, tone }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, 3200);
    },
    []
  );

  useEffect(() => {
    let alive = true;
    api
      .getSettings()
      .then((s) => {
        if (!alive) return;
        setSettings(s);
        applyDocumentTheme({
          theme: s.theme,
          visualPreset: s.visualPreset,
          uiDensity: s.uiDensity,
        });
      })
      .catch(() => {});

    api
      .getT3DispatchAlwaysOnTop()
      .then((pinned) => {
        if (alive) setAlwaysOnTop(pinned);
      })
      .catch(() => {});

    api
      .consumeT3DispatchPendingFocus()
      .then((tid) => {
        if (alive && tid) setFocusThreadId(tid);
      })
      .catch(() => {});

    const unlistenOpened = listen<{ focusThreadId?: string | null }>(
      "t3-dispatch-opened",
      (ev) => {
        const tid = ev.payload?.focusThreadId ?? null;
        if (tid) setFocusThreadId(tid);
      }
    );
    const unlistenPin = listen<boolean>("t3-dispatch-pin-changed", (ev) => {
      setAlwaysOnTop(Boolean(ev.payload));
    });
    const unlistenSettings = listen<AppSettings>("settings-changed", (ev) => {
      if (ev.payload) {
        setSettings(ev.payload);
        applyDocumentTheme({
          theme: ev.payload.theme,
          visualPreset: ev.payload.visualPreset,
          uiDensity: ev.payload.uiDensity,
        });
      }
    });

    return () => {
      alive = false;
      unlistenOpened.then((fn) => fn()).catch(() => {});
      unlistenPin.then((fn) => fn()).catch(() => {});
      unlistenSettings.then((fn) => fn()).catch(() => {});
    };
  }, []);

  const handleTogglePin = async () => {
    try {
      const next = await api.setT3DispatchAlwaysOnTop(!alwaysOnTop);
      setAlwaysOnTop(next);
      pushToast(next ? "已开启窗口置顶" : "已取消窗口置顶", "info");
    } catch (err) {
      pushToast(`切换置顶失败：${String(err)}`, "error");
    }
  };

  const handleMinimize = () => {
    getCurrentWindow().minimize().catch(() => {});
  };

  const handleHide = () => {
    api.hideT3DispatchWindow().catch(() => {});
  };

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden border border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-primary)] select-none">
      {/* Compact Custom Drag Titlebar */}
      <header
        data-tauri-drag-region
        className="flex h-9 shrink-0 items-center justify-between border-b border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3"
      >
        <div
          data-tauri-drag-region
          className="flex items-center gap-2 text-xs font-semibold text-[var(--text-primary)]"
        >
          <BrandGlyph className="h-4 w-4 text-[var(--accent)]" />
          <span data-tauri-drag-region>T3 会话调度面板</span>
          <span
            data-tauri-drag-region
            className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] font-normal text-[var(--text-muted)]"
          >
            实时监控 · 零 Token 消耗
          </span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => void handleTogglePin()}
            className={`inline-flex h-6 items-center gap-1 rounded-md border px-2 text-[11px] transition-colors ${
              alwaysOnTop
                ? "border-[var(--accent-border)] bg-[var(--accent-soft)] font-medium text-[var(--accent)]"
                : "border-transparent text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            }`}
            title={alwaysOnTop ? "取消置顶" : "置顶常驻（边写代码边盯盘）"}
          >
            {alwaysOnTop ? (
              <Pin className="h-3 w-3" />
            ) : (
              <PinOff className="h-3 w-3" />
            )}
            {alwaysOnTop ? "已置顶" : "置顶"}
          </button>

          <button
            type="button"
            onClick={handleMinimize}
            className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            title="最小化"
          >
            <Minus className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={handleHide}
            className="inline-flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger)]"
            title="隐藏窗口（保活，下次从悬浮窗秒开）"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      {/* Dispatch Console Body */}
      <div className="min-h-0 flex-1 select-text">
        <T3DispatchConsole
          settings={settings}
          focusThreadId={focusThreadId}
          onFocusHandled={() => setFocusThreadId(null)}
          standalone
          onToast={pushToast}
        />
      </div>

      {/* Lightweight Floating Toasts */}
      {toasts.length > 0 && (
        <div className="pointer-events-none fixed bottom-3 right-3 z-50 flex flex-col gap-1.5">
          {toasts.map((t) => (
            <div
              key={t.id}
              className={`rounded-lg border px-3 py-1.5 text-xs shadow-lg backdrop-blur-md ${
                t.tone === "error"
                  ? "border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] text-[var(--tone-danger)]"
                  : t.tone === "success"
                    ? "border-[var(--tone-ok-border)] bg-[var(--tone-ok-soft)] text-[var(--tone-ok)]"
                    : "border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-primary)]"
              }`}
            >
              {t.msg}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
