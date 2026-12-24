import { useEffect, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import type { NavTab } from "../components/Sidebar";
import { findLatestUndoToast } from "../lib/undoManager";
import type { ToastMsg } from "./useToastQueue";

const NAV_ORDER: NavTab[] = [
  "overview",
  "sessions",
  "report",
  "assets",
  "settings",
];

export function useAppKeyboardShortcuts({
  toastsRef,
  dismissToast,
  setPaletteOpen,
  setQuickCaptureOpen,
  setSidebarCollapsed,
  setShortcutHelpOpen,
  handleNavBack,
  handleNavForward,
  handleSelectTab,
}: {
  toastsRef: MutableRefObject<ToastMsg[]>;
  dismissToast: (id: number) => void;
  setPaletteOpen: Dispatch<SetStateAction<boolean>>;
  setQuickCaptureOpen: Dispatch<SetStateAction<boolean>>;
  setSidebarCollapsed: Dispatch<SetStateAction<boolean>>;
  setShortcutHelpOpen: Dispatch<SetStateAction<boolean>>;
  handleNavBack: () => void;
  handleNavForward: () => void;
  handleSelectTab: (tab: NavTab) => void;
}) {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      // Never move focus or navigate behind an open modal.
      if (
        document.querySelector(
          '.fixed.inset-0, [role="dialog"][aria-modal="true"]'
        )
      ) {
        return;
      }
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      const editing = Boolean(
        target?.isContentEditable ||
          tag === "input" ||
          tag === "textarea" ||
          tag === "select"
      );
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      if (mod && e.shiftKey && e.key.toLowerCase() === "n") {
        e.preventDefault();
        setQuickCaptureOpen(true);
        return;
      }
      if (
        mod &&
        !e.shiftKey &&
        !e.altKey &&
        !editing &&
        e.key.toLowerCase() === "z"
      ) {
        const undoToast = findLatestUndoToast(toastsRef.current);
        if (undoToast?.action) {
          e.preventDefault();
          const fn = undoToast.action.onClick;
          dismissToast(undoToast.id);
          fn();
          return;
        }
      }
      if (mod && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setSidebarCollapsed((v) => !v);
        return;
      }
      if (e.altKey && !mod && !e.shiftKey && !editing) {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          handleNavBack();
          return;
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          handleNavForward();
          return;
        }
      }
      if (
        mod &&
        !e.altKey &&
        !e.shiftKey &&
        !editing &&
        /^[1-5]$/.test(e.key)
      ) {
        const idx = Number(e.key) - 1;
        const targetTab = NAV_ORDER[idx];
        if (targetTab) {
          e.preventDefault();
          handleSelectTab(targetTab);
        }
        return;
      }
      if (e.key === "?" && !mod && !e.altKey) {
        if (editing) return;
        e.preventDefault();
        setShortcutHelpOpen((v) => !v);
        return;
      }
      if (e.key === "/" && !mod && !e.altKey) {
        if (editing) return;
        const input = document.querySelector<HTMLInputElement>(
          "[data-search-input]"
        );
        if (input) {
          e.preventDefault();
          input.focus();
          input.select();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    dismissToast,
    handleNavBack,
    handleNavForward,
    handleSelectTab,
    setPaletteOpen,
    setQuickCaptureOpen,
    setShortcutHelpOpen,
    setSidebarCollapsed,
    toastsRef,
  ]);
}
