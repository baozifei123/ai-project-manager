import { Play, Sliders, X } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../../api";
import { projectTitle, type AiConfigPreset, type ProjectView } from "../../types";

export function BatchApplyPresetModal({
  open,
  projects,
  onClose,
  onApplied,
  onToast,
}: {
  open: boolean;
  projects: ProjectView[];
  onClose: () => void;
  onApplied: () => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [presets, setPresets] = useState<AiConfigPreset[]>([]);
  const [loading, setLoading] = useState(false);
  const [selectedId, setSelectedId] = useState("");
  const [writeScope, setWriteScope] = useState<"local" | "shared">("local");
  const [alignMode, setAlignMode] = useState<"merge" | "align">("merge");
  const [applying, setApplying] = useState(false);

  useEffect(() => {
    if (!open) return;
    setLoading(true);
    api
      .listGlobalAiPresets()
      .then((list) => {
        setPresets(list);
        if (list.length > 0) setSelectedId((cur) => cur || list[0].id);
      })
      .catch((err) => onToast(`读取预设失败: ${String(err)}`, "error"))
      .finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!open) return null;

  const selected = presets.find((p) => p.id === selectedId) ?? null;

  const handleApply = async () => {
    if (!selectedId || projects.length === 0) return;
    setApplying(true);
    try {
      const rep = await api.batchApplyAiPreset(
        projects.map((p) => p.id),
        selectedId,
        writeScope,
        alignMode
      );
      onApplied();
      onClose();
      onToast(
        `批量套用「${selected?.name ?? selectedId}」完成：成功 ${rep.succeeded}，跳过 ${rep.skipped}，失败 ${rep.failed}`,
        rep.failed > 0 ? "error" : "success"
      );
    } catch (err) {
      onToast(`批量套用失败: ${String(err)}`, "error");
    } finally {
      setApplying(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]"
      onClick={() => !applying && onClose()}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg space-y-4 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5 shadow-2xl"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sliders className="h-4 w-4 text-[var(--accent)]" />
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">
              批量套用 AI 配置预设（{projects.length} 个项目）
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3 text-xs">
          <div>
            <label className="mb-1 block font-medium text-[var(--text-secondary)]">
              选择预设
            </label>
            {loading ? (
              <p className="py-2 text-[var(--text-muted)]">正在加载预设...</p>
            ) : (
              <select
                value={selectedId}
                onChange={(e) => setSelectedId(e.target.value)}
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
              >
                {presets.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                    {p.isBuiltin ? "（内置建议）" : ""}
                  </option>
                ))}
              </select>
            )}
            {selected?.description && (
              <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                {selected.description}
              </p>
            )}
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block font-medium text-[var(--text-secondary)]">
                写入目标
              </label>
              <div className="grid grid-cols-2 gap-1 rounded-lg bg-[var(--surface-base)] p-0.5">
                <button
                  type="button"
                  onClick={() => setWriteScope("local")}
                  className={`rounded-md py-1 text-[11px] font-medium transition ${
                    writeScope === "local"
                      ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                      : "text-[var(--text-muted)]"
                  }`}
                >
                  仅本机 (.local)
                </button>
                <button
                  type="button"
                  onClick={() => setWriteScope("shared")}
                  className={`rounded-md py-1 text-[11px] font-medium transition ${
                    writeScope === "shared"
                      ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                      : "text-[var(--text-muted)]"
                  }`}
                >
                  项目共享
                </button>
              </div>
            </div>

            <div>
              <label className="mb-1 block font-medium text-[var(--text-secondary)]">
                合并策略
              </label>
              <div className="grid grid-cols-2 gap-1 rounded-lg bg-[var(--surface-base)] p-0.5">
                <button
                  type="button"
                  onClick={() => setAlignMode("merge")}
                  className={`rounded-md py-1 text-[11px] font-medium transition ${
                    alignMode === "merge"
                      ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                      : "text-[var(--text-muted)]"
                  }`}
                >
                  增量合并
                </button>
                <button
                  type="button"
                  onClick={() => setAlignMode("align")}
                  className={`rounded-md py-1 text-[11px] font-medium transition ${
                    alignMode === "align"
                      ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                      : "text-[var(--text-muted)]"
                  }`}
                >
                  完全对齐
                </button>
              </div>
            </div>
          </div>

          <div className="rounded-lg bg-[var(--surface-base)] px-3 py-2 text-[11px] text-[var(--text-muted)]">
            <div className="mb-1 font-medium text-[var(--text-secondary)]">
              目标项目（写入前自动 .ai-pm.bak 备份，路径失效将自动跳过）：
            </div>
            <div className="max-h-24 overflow-y-auto font-mono">
              {projects.slice(0, 10).map((p) => (
                <div key={p.id} className="truncate">
                  • {projectTitle(p)}
                </div>
              ))}
              {projects.length > 10 && <div>...等共 {projects.length} 个项目</div>}
            </div>
          </div>
        </div>

        <div className="flex justify-end gap-2">
          <button
            type="button"
            disabled={applying}
            onClick={onClose}
            className="rounded-lg border border-[var(--border-hairline)] px-3 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
          >
            取消
          </button>
          <button
            type="button"
            disabled={applying || !selectedId}
            onClick={handleApply}
            className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-40"
          >
            <Play className="h-3.5 w-3.5" />
            {applying ? "套用中..." : "确认批量套用"}
          </button>
        </div>
      </div>
    </div>
  );
}
