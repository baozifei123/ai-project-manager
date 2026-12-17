export interface UndoableToastLike {
  id: number;
  action?: {
    label: string;
    onClick: () => void;
  };
}

/**
 * Return the most recently added toast that exposes a reversible undo action.
 * Any action whose label includes "撤销" or "撤回" qualifies for global Ctrl+Z.
 */
export function findLatestUndoToast<T extends UndoableToastLike>(
  toasts: T[]
): T | null {
  for (let i = toasts.length - 1; i >= 0; i -= 1) {
    const t = toasts[i];
    if (
      t.action &&
      (t.action.label.includes("撤销") || t.action.label.includes("撤回"))
    ) {
      return t;
    }
  }
  return null;
}
