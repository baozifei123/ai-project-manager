import { AlertTriangle, X } from "lucide-react";
import { useEffect, useState } from "react";

export interface ConfirmChoice {
  value: string;
  label: string;
  description?: string;
}

export interface ConfirmState {
  title: string;
  description: string;
  confirmLabel?: string;
  danger?: boolean;
  choices?: ConfirmChoice[];
  defaultChoice?: string;
  onConfirm: (selectedChoice?: string) => void | Promise<void>;
}

export function ConfirmModal({
  state,
  onClose,
}: {
  state: ConfirmState | null;
  onClose: () => void;
}) {
  const [choice, setChoice] = useState<string>("");

  useEffect(() => {
    if (state?.choices && state.choices.length > 0) {
      setChoice(state.defaultChoice ?? state.choices[0].value);
    } else {
      setChoice("");
    }
  }, [state]);

  if (!state) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${
                state.danger
                  ? "bg-rose-500/15 text-rose-500"
                  : "bg-[var(--accent-soft)] text-[var(--accent)]"
              }`}
            >
              <AlertTriangle className="h-5 w-5" />
            </div>
            <h3 className="text-[15px] font-semibold text-[var(--text-primary)]">
              {state.title}
            </h3>
          </div>
          <button
            onClick={onClose}
            className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="mt-3 whitespace-pre-line text-sm leading-relaxed text-[var(--text-secondary)]">
          {state.description}
        </p>

        {state.choices && state.choices.length > 0 && (
          <div className="mt-4 space-y-2">
            {state.choices.map((c) => (
              <label
                key={c.value}
                className={`flex cursor-pointer items-start gap-2.5 rounded-lg border p-2.5 text-xs transition ${
                  choice === c.value
                    ? "border-[var(--accent-border)] bg-[var(--accent-soft)]"
                    : "border-[var(--border-hairline)] bg-[var(--surface-base)] hover:bg-[var(--surface-subtle)]"
                }`}
              >
                <input
                  type="radio"
                  name="confirm-choice"
                  value={c.value}
                  checked={choice === c.value}
                  onChange={() => setChoice(c.value)}
                  className="mt-0.5 accent-[var(--accent-solid)]"
                />
                <div>
                  <div className="font-medium text-[var(--text-primary)]">
                    {c.label}
                  </div>
                  {c.description && (
                    <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                      {c.description}
                    </div>
                  )}
                </div>
              </label>
            ))}
          </div>
        )}

        <div className="mt-5 flex items-center justify-end gap-2">
          <button
            onClick={onClose}
            className="rounded-lg border border-[var(--border-hairline)] px-3.5 py-1.5 text-sm font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
          >
            取消
          </button>
          <button
            onClick={async () => {
              const fn = state.onConfirm;
              const picked = state.choices ? choice : undefined;
              onClose();
              await fn(picked);
            }}
            className={`rounded-lg px-3.5 py-1.5 text-sm font-medium text-white shadow-sm transition ${
              state.danger
                ? "bg-rose-600 hover:bg-rose-700"
                : "bg-[var(--accent-solid)] hover:bg-[var(--accent-solid-hover)]"
            }`}
          >
            {state.confirmLabel ?? "确认执行"}
          </button>
        </div>
      </div>
    </div>
  );
}
