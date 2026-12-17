import { ArrowUpRight, ArrowUpToLine, Check, ChevronDown } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../api";
import {
  PRIORITY_META,
  projectTitle,
  type ChangeItem,
  type ProjectView,
} from "../types";
import { ChangeStatusBadge } from "./HealthBadges";

type ToastFn = (
  msg: string,
  tone?: "info" | "success" | "error",
  action?: { label: string; onClick: () => void }
) => void;

export function NextChangeSwitcher({
  project,
  pendingCount,
  onOpenProject,
  onDataChanged,
  onToast,
}: {
  project: ProjectView;
  pendingCount: number;
  onOpenProject: (projectId: string) => void;
  onDataChanged: () => void;
  onToast: ToastFn;
}) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [items, setItems] = useState<ChangeItem[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        popRef.current?.contains(target) ||
        btnRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown);
    };
  }, [open]);

  if (pendingCount <= 1) return null;

  const handleToggle = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (open) {
      setOpen(false);
      return;
    }
    const rect = btnRef.current?.getBoundingClientRect();
    if (rect) {
      const popWidth = 320;
      const popMaxHeight = 320;
      const left = Math.max(
        12,
        Math.min(rect.left, window.innerWidth - popWidth - 12)
      );
      const spaceBelow = window.innerHeight - rect.bottom - 12;
      const top =
        spaceBelow >= 200
          ? rect.bottom + 6
          : Math.max(12, rect.top - popMaxHeight - 6);
      setPos({ top, left });
    }
    setOpen(true);
    setLoading(true);
    try {
      const list = await api.listProjectOpenChanges(project.id);
      setItems(list);
    } catch (err) {
      onToast(`读取项目待改项失败: ${String(err)}`, "error");
      setOpen(false);
    } finally {
      setLoading(false);
    }
  };

  const handlePromote = async (item: ChangeItem) => {
    setBusyId(item.id);
    try {
      await api.promoteChangeItemToNext(item.id);
      onDataChanged();
      onToast(`已将「${item.title}」设为下一步`, "success");
      setOpen(false);
    } catch (err) {
      onToast(`设置下一步失败: ${String(err)}`, "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleComplete = async (item: ChangeItem) => {
    setBusyId(item.id);
    const prevStatus = item.status;
    try {
      await api.updateChangeItem({ id: item.id, status: "done" });
      const nextList = items.filter((x) => x.id !== item.id);
      setItems(nextList);
      onDataChanged();
      onToast(`已完成「${item.title}」`, "success", {
        label: "撤销",
        onClick: async () => {
          try {
            await api.updateChangeItem({ id: item.id, status: prevStatus });
            onDataChanged();
            onToast(`已撤销完成「${item.title}」`, "info");
          } catch (err) {
            onToast(`撤销失败: ${String(err)}`, "error");
          }
        },
      });
      if (nextList.length <= 1) setOpen(false);
    } catch (err) {
      onToast(`标记完成失败: ${String(err)}`, "error");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        data-testid={`next-switcher-${project.id}`}
        onClick={handleToggle}
        title={`共 ${pendingCount} 条未完成需求，点击快速切换「下一步」`}
        className="inline-flex shrink-0 items-center gap-0.5 rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1 py-0.5 font-mono text-[10px] text-[var(--text-muted)] transition hover:border-[var(--accent-border)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent)]"
      >
        <span>+{pendingCount - 1}</span>
        <ChevronDown className="h-2.5 w-2.5" />
      </button>

      {open &&
        pos &&
        createPortal(
          <div
            ref={popRef}
            data-testid={`next-switcher-popover-${project.id}`}
            onClick={(e) => e.stopPropagation()}
            style={{ top: pos.top, left: pos.left, width: 320 }}
            className="fixed z-50 overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] bg-[var(--surface-base)]/80 px-3 py-2">
              <span className="truncate text-[11px] font-semibold text-[var(--text-primary)]">
                切换「{projectTitle(project)}」下一步
              </span>
              <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                {items.length || pendingCount} 条未完成
              </span>
            </div>

            <div className="max-h-60 divide-y divide-[var(--border-hairline)]/70 overflow-y-auto">
              {loading ? (
                <div className="py-6 text-center text-xs text-[var(--text-muted)]">
                  正在加载待改项...
                </div>
              ) : items.length === 0 ? (
                <div className="py-5 text-center text-xs text-[var(--text-muted)]">
                  暂无未完成需求
                </div>
              ) : (
                items.map((item, idx) => {
                  const isFirst = idx === 0;
                  return (
                    <div
                      key={item.id}
                      className={`flex items-center justify-between gap-2 px-3 py-2 text-xs ${
                        isFirst ? "bg-[var(--accent-soft)]" : "hover:bg-[var(--surface-subtle)]/50"
                      }`}
                    >
                      <div className="flex min-w-0 flex-1 items-start gap-1.5">
                        <button
                          type="button"
                          data-testid={`popover-complete-${item.id}`}
                          disabled={busyId !== null}
                          onClick={() => handleComplete(item)}
                          title="勾选完成此条（5 秒内可撤销）"
                          className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-[var(--border-hairline)] text-transparent transition hover:border-emerald-500 hover:bg-emerald-500/15 hover:text-emerald-600 dark:hover:text-emerald-400"
                        >
                          <Check className="h-2.5 w-2.5" />
                        </button>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1">
                            <span
                              className={`h-1.5 w-1.5 shrink-0 rounded-full ${PRIORITY_META[item.priority].dotClass}`}
                            />
                            <span className="truncate font-medium text-[var(--text-primary)]">
                              {item.title}
                            </span>
                          </div>
                          <div className="mt-0.5 flex items-center gap-1.5">
                            <ChangeStatusBadge status={item.status} />
                            {isFirst && (
                              <span className="rounded bg-[var(--accent-soft)] px-1 py-0.2 text-[9.5px] font-medium text-[var(--accent)]">
                                当前下一步
                              </span>
                            )}
                          </div>
                        </div>
                      </div>

                      {!isFirst && (
                        <button
                          type="button"
                          data-testid={`popover-promote-${item.id}`}
                          disabled={busyId !== null}
                          onClick={() => handlePromote(item)}
                          title="置顶为项目总览与今日聚焦显示的「下一步」"
                          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--accent)] transition hover:bg-[var(--accent-soft-hover)] disabled:opacity-45"
                        >
                          <ArrowUpToLine className="h-3 w-3" />
                          设为下一步
                        </button>
                      )}
                    </div>
                  );
                })
              )}
            </div>

            <div className="flex items-center justify-end border-t border-[var(--border-hairline)] bg-[var(--surface-base)]/60 px-3 py-1.5">
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  onOpenProject(project.id);
                }}
                className="inline-flex items-center gap-0.5 text-[11px] font-medium text-[var(--accent)] hover:underline"
              >
                打开完整需求清单
                <ArrowUpRight className="h-3 w-3" />
              </button>
            </div>
          </div>,
          document.body
        )}
    </>
  );
}
