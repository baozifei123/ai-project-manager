import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  FolderOpen,
  Link2,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../../api";
import { formatRelativeTime } from "../../lib/promptBundle";
import {
  projectTitle,
  type CliToolboxOverview,
  type DiscoveredLocalBinEntry,
  type ProjectView,
  type ThirdPartyCliSkillEntry,
} from "../../types";

export interface CliBindingFormState {
  mode: "bind" | "edit";
  projectId: string;
  command: string;
  installCommand: string;
  skillName: string;
  versionArgs: string;
}

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

export function CliMaintenanceDrawer({
  open,
  overview,
  bindableProjects,
  visibleUnboundBins,
  hiddenUnboundBins,
  unavailableThirdParty,
  bindingForm,
  savingBind,
  onClose,
  onSetBindingForm,
  onSaveBinding,
  onBindUnbound,
  onBindThirdParty,
  onToggleIgnore,
  onCopyCommand,
  onOpenHelp,
  onOpenSkillDoc,
  onToast,
}: {
  open: boolean;
  overview: CliToolboxOverview | null;
  bindableProjects: ProjectView[];
  visibleUnboundBins: DiscoveredLocalBinEntry[];
  hiddenUnboundBins: DiscoveredLocalBinEntry[];
  unavailableThirdParty: ThirdPartyCliSkillEntry[];
  bindingForm: CliBindingFormState | null;
  savingBind: boolean;
  onClose: () => void;
  onSetBindingForm: (
    next:
      | CliBindingFormState
      | null
      | ((prev: CliBindingFormState | null) => CliBindingFormState | null)
  ) => void;
  onSaveBinding: () => void;
  onBindUnbound: (bin: DiscoveredLocalBinEntry) => void;
  onBindThirdParty: (tp: ThirdPartyCliSkillEntry) => void;
  onToggleIgnore: (command: string, hide: boolean) => void;
  onCopyCommand: (cmd: string) => void;
  onOpenHelp: (cmd: string, skillName?: string | null, skillPath?: string | null) => void;
  onOpenSkillDoc: (tp: ThirdPartyCliSkillEntry) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [showSystemBins, setShowSystemBins] = useState(false);
  const [showIgnored, setShowIgnored] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="安装源与维护"
      className="fixed inset-0 z-50 flex justify-end bg-black/45 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        data-testid="cli-maintenance-drawer"
        className="flex h-full w-full max-w-2xl flex-col border-l border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Drawer Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-5 py-3.5">
          <div>
            <h2 className="text-sm font-semibold text-[var(--text-primary)]">
              安装源与维护
            </h2>
            <p className="text-[11px] text-[var(--text-muted)]">
              管理 ~/.local/bin 待归属工具、手工绑定配置、未安装 Skill 与系统基础工具
            </p>
          </div>
          <div className="flex items-center gap-2">
            {overview && (
              <button
                type="button"
                onClick={() =>
                  api
                    .openInExplorer(overview.localBinDir)
                    .catch((e) => onToast(String(e), "error"))
                }
                title={overview.localBinDir}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                打开 ~/.local/bin
              </button>
            )}
            <button
              type="button"
              onClick={() =>
                onSetBindingForm({
                  mode: "bind",
                  projectId: bindableProjects[0]?.id ?? "",
                  command: "",
                  installCommand: "",
                  skillName: "",
                  versionArgs: "",
                })
              }
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-solid-hover)]"
            >
              <Link2 className="h-3.5 w-3.5" />
              手工绑定
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Drawer Body */}
        <div className="flex-1 space-y-5 overflow-y-auto p-5 text-xs">
          {/* Manual Bind / Edit Form */}
          {bindingForm && (
            <section
              data-testid="cli-bind-form"
              className="space-y-3 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] p-4"
            >
              <div className="flex items-center justify-between">
                <span className="font-semibold text-[var(--text-primary)]">
                  {bindingForm.mode === "bind"
                    ? `绑定命令「${bindingForm.command || "新 CLI"}」到项目`
                    : `编辑项目伴生 CLI「${bindingForm.command}」`}
                </span>
                <button
                  type="button"
                  onClick={() => onSetBindingForm(null)}
                  className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  取消
                </button>
              </div>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                    所属项目
                  </label>
                  <select
                    value={bindingForm.projectId}
                    disabled={bindingForm.mode === "edit"}
                    onChange={(e) =>
                      onSetBindingForm((f) =>
                        f ? { ...f, projectId: e.target.value } : f
                      )
                    }
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] disabled:opacity-60"
                  >
                    <option value="">请选择项目…</option>
                    {bindableProjects.map((p) => (
                      <option key={p.id} value={p.id}>
                        {projectTitle(p)}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                    命令名（PATH / ~/.local/bin）
                  </label>
                  <input
                    type="text"
                    value={bindingForm.command}
                    onChange={(e) =>
                      onSetBindingForm((f) =>
                        f ? { ...f, command: e.target.value } : f
                      )
                    }
                    placeholder="如 aipm / cfa / tb-cli"
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
                  />
                </div>
                <div className="sm:col-span-2">
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                    显式重装命令（可选）
                  </label>
                  <input
                    type="text"
                    value={bindingForm.installCommand}
                    onChange={(e) =>
                      onSetBindingForm((f) =>
                        f ? { ...f, installCommand: e.target.value } : f
                      )
                    }
                    placeholder="如 pnpm build:installer 或 pip install -e ."
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                    配套 Skill 名（可选）
                  </label>
                  <input
                    type="text"
                    value={bindingForm.skillName}
                    onChange={(e) =>
                      onSetBindingForm((f) =>
                        f ? { ...f, skillName: e.target.value } : f
                      )
                    }
                    placeholder="留空自动匹配"
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                    版本参数（默认 --version）
                  </label>
                  <input
                    type="text"
                    value={bindingForm.versionArgs}
                    onChange={(e) =>
                      onSetBindingForm((f) =>
                        f ? { ...f, versionArgs: e.target.value } : f
                      )
                    }
                    placeholder="--version"
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)]"
                  />
                </div>
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => onSetBindingForm(null)}
                  className="rounded-lg border border-[var(--border-hairline)] px-3 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={savingBind || !bindingForm.projectId || !bindingForm.command.trim()}
                  onClick={onSaveBinding}
                  className="rounded-lg bg-[var(--accent-solid)] px-3 py-1 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-50"
                >
                  {savingBind ? "保存中…" : "保存绑定"}
                </button>
              </div>
            </section>
          )}

          {/* Unbound Custom Bins in ~/.local/bin */}
          <section className="space-y-2">
            <h3 className="font-semibold text-[var(--text-primary)]">
              ~/.local/bin 待归属工具（{visibleUnboundBins.length}）
            </h3>
            {visibleUnboundBins.length === 0 ? (
              <p className="rounded-lg border border-dashed border-[var(--border-hairline)] p-4 text-center text-[var(--text-muted)]">
                暂无待归属工具。
              </p>
            ) : (
              <div className="divide-y divide-[var(--border-hairline)] overflow-hidden rounded-lg border border-[var(--border-hairline)]">
                {visibleUnboundBins.map((bin) => (
                  <div
                    key={bin.path}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <code className="font-mono font-semibold text-[var(--text-primary)]">
                          {bin.command}
                        </code>
                        <span className="font-mono text-[10px] text-[var(--text-muted)]">
                          {bin.name} · {formatBytes(bin.sizeBytes)}
                        </span>
                        {bin.matchedSkillName && (
                          <span className="rounded-full bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] text-[var(--accent)]">
                            {bin.matchedSkillName}
                          </span>
                        )}
                      </div>
                      {bin.mtimeTs && (
                        <div className="font-mono text-[10px] text-[var(--text-muted)]">
                          更新于 {formatRelativeTime(bin.mtimeTs)}
                        </div>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => onCopyCommand(bin.command)}
                        title="复制命令"
                        className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
                      >
                        <Copy className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          onOpenHelp(
                            bin.command,
                            bin.matchedSkillName,
                            bin.matchedSkillPath
                          )
                        }
                        title="查看 --help"
                        className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
                      >
                        <BookOpen className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => onBindUnbound(bin)}
                        className="rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
                      >
                        绑到项目
                      </button>
                      <button
                        type="button"
                        onClick={() => onToggleIgnore(bin.command, true)}
                        title="隐藏"
                        className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
                      >
                        <EyeOff className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* Hidden Unbound Bins */}
            {hiddenUnboundBins.length > 0 && (
              <div>
                <button
                  type="button"
                  onClick={() => setShowIgnored((v) => !v)}
                  className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  {showIgnored ? (
                    <ChevronDown className="h-3.5 w-3.5" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5" />
                  )}
                  已隐藏工具（{hiddenUnboundBins.length}）
                </button>
                {showIgnored && (
                  <div className="mt-1.5 flex flex-wrap gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-2.5">
                    {hiddenUnboundBins.map((b) => (
                      <span
                        key={b.path}
                        className="inline-flex items-center gap-1.5 rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-0.5 font-mono text-[10.5px]"
                      >
                        {b.command}
                        <button
                          type="button"
                          onClick={() => onToggleIgnore(b.command, false)}
                          className="inline-flex items-center gap-0.5 text-[var(--accent)] hover:underline"
                        >
                          <Eye className="h-2.5 w-2.5" />
                          恢复
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Unavailable Third-party CLI Skills */}
          {unavailableThirdParty.length > 0 && (
            <section className="space-y-2">
              <h3 className="font-semibold text-[var(--text-primary)]">
                已配 Skill 但尚未安装到 PATH 的 CLI（{unavailableThirdParty.length}）
              </h3>
              <div className="divide-y divide-[var(--border-hairline)] overflow-hidden rounded-lg border border-[var(--border-hairline)]">
                {unavailableThirdParty.map((tp) => (
                  <div
                    key={tp.skillName}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <span className="font-medium text-[var(--text-primary)]">
                        {tp.skillName}
                      </span>
                      <code className="ml-1.5 rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                        {tp.inferredCommand}
                      </code>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => onOpenSkillDoc(tp)}
                        className="rounded border border-[var(--border-hairline)] px-2 py-0.5 text-[10.5px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                      >
                        查看 Skill
                      </button>
                      <button
                        type="button"
                        onClick={() => onBindThirdParty(tp)}
                        className="rounded border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-[10.5px] text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
                      >
                        绑到项目
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* System Base Tools */}
          {(overview?.systemBins.length ?? 0) > 0 && (
            <section>
              <button
                type="button"
                onClick={() => setShowSystemBins((v) => !v)}
                className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                {showSystemBins ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
                系统基础工具（{overview!.systemBins.length} 个：python / uv / rg / fd / claude 等）
              </button>
              {showSystemBins && (
                <div className="mt-2 flex flex-wrap gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-2.5">
                  {overview!.systemBins.map((s) => (
                    <span
                      key={s.path}
                      title={s.path}
                      className="rounded bg-[var(--surface-panel)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)]"
                    >
                      {s.name}
                    </span>
                  ))}
                </div>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
