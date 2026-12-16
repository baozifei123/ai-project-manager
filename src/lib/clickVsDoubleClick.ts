import { useEffect, useMemo, useRef } from "react";

export const DEFAULT_DBLCLICK_GUARD_MS = 180;

const INTERACTIVE_TARGET_SELECTOR =
  "button, a, input, select, textarea, label, [data-no-row-click]";
const TEXT_INPUT_SELECTOR = 'input, textarea, [contenteditable="true"]';

export function isInteractiveClickTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as HTMLElement).closest !== "function") {
    return false;
  }
  return Boolean((target as HTMLElement).closest(INTERACTIVE_TARGET_SELECTOR));
}

export function preventDoubleClickSelection(e: {
  detail: number;
  target: EventTarget | null;
  preventDefault: () => void;
}): void {
  if (e.detail < 2) return;
  if (
    e.target &&
    typeof (e.target as HTMLElement).closest === "function" &&
    (e.target as HTMLElement).closest(TEXT_INPUT_SELECTOR)
  ) {
    return;
  }
  e.preventDefault();
}

export interface ClickVsDoubleClickOptions<T> {
  delayMs?: number;
  onSingleClick: (payload: T) => void;
  onDoubleClick: (payload: T) => void;
}

export interface ClickEventLike {
  detail?: number;
  target?: EventTarget | null;
}

export interface ClickVsDoubleClickController<T> {
  handleClick: (payload: T, e?: ClickEventLike) => void;
  handleDoubleClick: (payload: T, e?: ClickEventLike) => void;
  cancel: () => void;
}

export function createClickVsDoubleClickController<T>(
  options: ClickVsDoubleClickOptions<T>
): ClickVsDoubleClickController<T> {
  const delayMs = options.delayMs ?? DEFAULT_DBLCLICK_GUARD_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  return {
    handleClick(payload, e) {
      if (e?.target && isInteractiveClickTarget(e.target)) {
        return;
      }
      if ((e?.detail ?? 1) >= 2) {
        // Second click of a double-click sequence: cancel pending single-click
        // and let handleDoubleClick take over cleanly.
        cancel();
        return;
      }
      cancel();
      timer = setTimeout(() => {
        timer = null;
        options.onSingleClick(payload);
      }, delayMs);
    },
    handleDoubleClick(payload, e) {
      if (e?.target && isInteractiveClickTarget(e.target)) {
        return;
      }
      cancel();
      options.onDoubleClick(payload);
    },
    cancel,
  };
}

export function useClickVsDoubleClick<T>(
  onSingleClick: (payload: T) => void,
  onDoubleClick: (payload: T) => void,
  delayMs: number = DEFAULT_DBLCLICK_GUARD_MS
): ClickVsDoubleClickController<T> {
  const singleRef = useRef(onSingleClick);
  const doubleRef = useRef(onDoubleClick);
  singleRef.current = onSingleClick;
  doubleRef.current = onDoubleClick;

  const controller = useMemo(
    () =>
      createClickVsDoubleClickController<T>({
        delayMs,
        onSingleClick: (payload) => singleRef.current(payload),
        onDoubleClick: (payload) => doubleRef.current(payload),
      }),
    [delayMs]
  );

  useEffect(() => () => controller.cancel(), [controller]);

  return controller;
}
