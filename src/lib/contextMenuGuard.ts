const EDITABLE_INPUT_TYPES = new Set([
  "",
  "text",
  "search",
  "url",
  "tel",
  "email",
  "password",
  "number",
]);

export interface ContextMenuTargetLike {
  tagName?: string;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
  isContentEditable?: boolean;
}

/**
 * Decide whether a right-click should fall through to WebView2's native context menu.
 * - Shift+RightClick always passes through as a power-user / DevTools escape hatch.
 * - Text inputs, textareas, and contentEditable regions keep native Cut/Copy/Paste.
 * - Highlighted text selections keep native Copy.
 * - Blank/non-editable areas suppress WebView2's browser menu for native desktop feel.
 */
export function shouldAllowNativeContextMenu(
  target: ContextMenuTargetLike | null,
  selectionText: string,
  shiftKey: boolean
): boolean {
  if (shiftKey) return true;
  if (selectionText.trim().length > 0) return true;
  if (!target) return false;

  if (target.isContentEditable) return true;

  const tag = (target.tagName ?? "").toUpperCase();
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    const inputType = (target.getAttribute?.("type") ?? "text").toLowerCase();
    if (EDITABLE_INPUT_TYPES.has(inputType)) return true;
  }

  if (
    typeof target.closest === "function" &&
    target.closest(
      'textarea, input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="range"]), [contenteditable="true"], [data-allow-native-context-menu="true"]'
    )
  ) {
    return true;
  }

  return false;
}

/**
 * Installs a window-level bubbling contextmenu guard.
 * Custom menus that call `e.preventDefault()` run first; blank non-editable clicks
 * are silently suppressed so WebView2's browser menu never pops up unexpectedly.
 */
export function installGlobalContextMenuGuard(): () => void {
  const onContextMenu = (e: MouseEvent) => {
    if (e.defaultPrevented) return;
    const selectionText = window.getSelection?.()?.toString() ?? "";
    const target = e.target as ContextMenuTargetLike | null;
    if (!shouldAllowNativeContextMenu(target, selectionText, e.shiftKey)) {
      e.preventDefault();
    }
  };
  window.addEventListener("contextmenu", onContextMenu);
  return () => window.removeEventListener("contextmenu", onContextMenu);
}
