import { Plus, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  KIND_META,
  PRIORITY_META,
  PRIORITY_ORDER,
  projectTitle,
  type ChangeKind,
  type Priority,
  type ProjectView,
} from "../types";

export function QuickCaptureModal({
  open,
  onClose,
  projects,
  defaultProjectId,
  onSubmit,
}: {
  open: boolean;
  onClose: () => void;
  projects: ProjectView[];
  defaultProjectId?: string | null;
  onSubmit: (
    projectId: string,
    title: string,
    priority: Priority,
    kind: ChangeKind
  ) => Promise<void> | void;
}) {
  const activeProjects = useMemo(
    () =>
      [...projects]
        .filter((p) => p.stage !== "archived")
        .sort(
          (a, b) =>
            (b.claudeActivity.lastActiveTs ?? 0) -
            (a.claudeActivity.lastActiveTs ?? 0)
        ),
    [projects]
  );

  const [projectId, setProjectId] = useState("");
  const [title, setTitle] = useState("");
  const [priority, setPriority] = useState<Priority>("medium");
  const [kind, setKind] = useState<ChangeKind>("feature");
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setTitle("");
    setPriority("medium");
    setKind("feature");
    const preferred =
      (defaultProjectId &&
        activeProjects.find((p) => p.id === defaultProjectId)?.id) ||
      activeProjects[0]?.id ||
      projects[0]?.id ||
      "";
    setProjectId(preferred);
    window.setTimeout(() => inputRef.current?.focus(), 15);
  }, [open, defaultProjectId, activeProjects, projects]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !saving) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, saving, onClose]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/45 px-4 pt-[16vh] backdrop-blur-[2px]"
      onClick={() => !saving && onClose()}
    >
      <form
        data-testid="global-quick-capture-modal"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape" && !saving) {
            e.preventDefault();
            onClose();
          }
        }}
        onSubmit={async (e) => {
          e.preventDefault();
          const clean = title.trim();
          if (!clean || !projectId || saving) return;
          setSaving(true);
          try {
            await onSubmit(projectId, clean, priority, kind);
            onClose();
          } finally {
            setSaving(false);
          }
        }}
        className="pm-popover w-full max-w-lg rounded-2xl p-4"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-[var(--accent-soft)] text-[var(--accent)]">
              <Plus className="h-3.5 w-3.5" />
            </span>
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">
              全局快速记待改
            </h3>
            <kbd className="rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
              Ctrl+Shift+N
            </kbd>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-3 flex items-center gap-2">
          <select
            data-testid="global-capture-project"
            value={projectId}
            onChange={(e) => setProjectId(e.target.value)}
            className="max-w-[200px] shrink-0 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-2 text-xs font-medium text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
          >
            {activeProjects.map((p) => (
              <option key={p.id} value={p.id}>
                {projectTitle(p)}
              </option>
            ))}
          </select>
          <input
            ref={inputRef}
            type="text"
            data-testid="global-capture-input"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="输入待改想法，回车 1 秒入库..."
            className="min-w-0 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
          />
        </div>

        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1">
              {PRIORITY_ORDER.map((pr) => (
                <button
                  key={pr}
                  type="button"
                  onClick={() => setPriority(pr)}
                  className={`rounded-md border px-2 py-0.5 font-medium transition ${
                    priority === pr
                      ? PRIORITY_META[pr].badgeClass
                      : "border-[var(--border-hairline)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {PRIORITY_META[pr].label}
                </button>
              ))}
            </div>
            <span className="text-[var(--border-strong)]">|</span>
            <div className="flex items-center gap-1">
              {(Object.keys(KIND_META) as ChangeKind[]).map((k) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setKind(k)}
                  className={`rounded-md border px-2 py-0.5 font-medium transition ${
                    kind === k
                      ? KIND_META[k].badgeClass
                      : "border-[var(--border-hairline)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {KIND_META[k].label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-[var(--border-hairline)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
            >
              取消
            </button>
            <button
              type="submit"
              data-testid="global-capture-submit"
              disabled={!title.trim() || !projectId || saving}
              className="rounded-lg bg-sky-600 px-3 py-1 text-xs font-medium text-white transition hover:bg-sky-700 disabled:opacity-50"
            >
              {saving ? "保存中..." : "添加"}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
