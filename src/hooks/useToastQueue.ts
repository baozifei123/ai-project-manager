import { useCallback, useEffect, useRef, useState } from "react";
import { normalizeErrorToast, translateError } from "../lib/errorTranslator";

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastMsg {
  id: number;
  text: string;
  tone: "info" | "success" | "error";
  action?: ToastAction;
  detail?: string;
  ttlMs: number;
}

export function useToastQueue() {
  const [toasts, setToasts] = useState<ToastMsg[]>([]);
  const toastsRef = useRef<ToastMsg[]>([]);
  toastsRef.current = toasts;
  const toastTimersRef = useRef<Map<number, number>>(new Map());

  const dismissToast = useCallback((id: number) => {
    const timer = toastTimersRef.current.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const scheduleToastDismiss = useCallback((id: number, delayMs: number) => {
    const existing = toastTimersRef.current.get(id);
    if (existing !== undefined) {
      window.clearTimeout(existing);
    }
    const timer = window.setTimeout(() => {
      toastTimersRef.current.delete(id);
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, delayMs);
    toastTimersRef.current.set(id, timer);
  }, []);

  const pauseToastTimer = useCallback((id: number) => {
    const existing = toastTimersRef.current.get(id);
    if (existing !== undefined) {
      window.clearTimeout(existing);
      toastTimersRef.current.delete(id);
    }
  }, []);

  useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      timers.forEach((timer) => window.clearTimeout(timer));
      timers.clear();
    };
  }, []);

  const pushToast = useCallback(
    (
      text: string,
      tone: "info" | "success" | "error" = "info",
      action?: ToastAction,
      detail?: string
    ) => {
      const normalized =
        tone === "error" ? normalizeErrorToast(text, detail) : { text, detail };
      const id = Date.now() + Math.random();
      const ttlMs = tone === "error" ? 7500 : action ? 5500 : 3600;
      setToasts((prev) => {
        const dropped = prev.slice(0, Math.max(0, prev.length - 2));
        for (const item of dropped) {
          const t = toastTimersRef.current.get(item.id);
          if (t !== undefined) {
            window.clearTimeout(t);
            toastTimersRef.current.delete(item.id);
          }
        }
        return [
          ...prev.slice(-2),
          {
            id,
            text: normalized.text,
            tone,
            action,
            detail: normalized.detail,
            ttlMs,
          },
        ];
      });
      scheduleToastDismiss(id, ttlMs);
    },
    [scheduleToastDismiss]
  );

  const pushErrorToast = useCallback(
    (actionLabel: string, err: unknown, action?: ToastAction) => {
      const translated = translateError(err, actionLabel);
      if (translated.isCancelled) {
        pushToast(translated.summary, "info");
        return;
      }
      pushToast(translated.summary, "error", action, translated.detail);
    },
    [pushToast]
  );

  return {
    toasts,
    toastsRef,
    pushToast,
    pushErrorToast,
    dismissToast,
    scheduleToastDismiss,
    pauseToastTimer,
  };
}
