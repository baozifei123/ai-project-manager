import type { ReactNode } from "react";
import { ContextMenu, type ContextMenuEntry } from "../ContextMenu";

export interface ContextMenuItem {
  id: string;
  label?: string;
  icon?: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  divider?: boolean;
  hint?: string;
  onClick?: () => void;
}

export interface ContextMenuState {
  x: number;
  y: number;
  header?: string;
  items: ContextMenuItem[];
}

export function T3ContextMenu({
  menu,
  onClose,
}: {
  menu: ContextMenuState | null;
  onClose: () => void;
}) {
  if (!menu) return null;

  const entries: ContextMenuEntry[] = [];
  if (menu.header) {
    entries.push({ type: "header", label: menu.header });
    entries.push({ type: "separator" });
  }
  for (const item of menu.items) {
    if (item.divider) {
      entries.push({ type: "separator" });
    } else {
      entries.push({
        type: "item",
        id: item.id,
        label: item.label ?? "",
        icon: item.icon,
        tone: item.danger ? "danger" : "default",
        disabled: item.disabled,
        shortcut: item.hint,
        onSelect: () => item.onClick?.(),
      });
    }
  }

  return <ContextMenu x={menu.x} y={menu.y} items={entries} onClose={onClose} />;
}
