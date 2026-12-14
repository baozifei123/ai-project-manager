import { FolderOpen, Sparkles, X } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../api";
import {
  STAGE_META,
  STAGE_ORDER,
  type AiConfigPreset,
  type LifecycleStage,
  type ProjectView,
} from "../types";

export function NewProjectModal({
  open,
  onClose,
  onCreated,
  onToast,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (created: ProjectView, openAfter: "none" | "editor" | "claude") => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [parentDir, setParentDir] = useState("E:\\code");
  const [folderName, setFolderName] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [stage, setStage] = useState<LifecycleStage>("active");
  const [initGit, setInitGit] = useState(true);
  const [addGitignore, setAddGitignore] = useState(true);
  const [setBgNone, setSetBgNone] = useState(true);
  const [writePolicy, setWritePolicy] = useState(true);
  const [presets, setPresets] = useState<AiConfigPreset[]>([]);
  const [aiPresetId, setAiPresetId] = useState<string>("");
  const [aiPresetScope, setAiPresetScope] = useState<"local" | "shared">("local");
  const [openAfter, setOpenAfter] = useState<"none" | "editor" | "claude">("none");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setFolderName("");
    setDisplayName("");
    setStage("active");
    setAiPresetId("");
    api
      .listScanRoots()
      .then((roots) => {
        const first = roots.find((r) => r.enabled) ?? roots[0];
        if (first) setParentDir(first.path);
      })
      .catch(() => {});
    api
      .listGlobalAiPresets()
      .then((list) => setPresets(list))
      .catch(() => setPresets([]));
  }, [open]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!folderName.trim() || !parentDir.trim()) return;
    setBusy(true);
    try {
      const created = await api.createProjectScaffold({
        parentDir: parentDir.trim(),
        folderName: folderName.trim(),
        displayName: displayName.trim() || undefined,
        stage,
        initGit,
        addGitignore,
        setBgIsolationNone: setBgNone,
        writeReleasePolicy: writePolicy,
        aiPresetId: aiPresetId || null,
        aiPresetScope: aiPresetId ? aiPresetScope : null,
      });
      onClose();
      onCreated(created, openAfter);
    } catch (err) {
      onToast(`创建新项目失败: ${String(err)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <form
        onSubmit={handleSubmit}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg space-y-4 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5 shadow-2xl"
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
              <Sparkles className="h-4 w-4" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                新建 AI 项目（一键配齐开发环境）
              </h3>
              <p className="text-[11px] text-[var(--text-muted)]">
                自动建目录并完成 Git、.gitignore、bgIsolation 与项目 AGENTS.md 初始化
              </p>
            </div>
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
          {/* Parent Dir */}
          <div>
            <label className="mb-1 block font-medium text-[var(--text-secondary)]">
              存放根目录
            </label>
            <div className="flex gap-1.5">
              <input
                required
                value={parentDir}
                onChange={(e) => setParentDir(e.target.value)}
                className="min-w-0 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-emerald-500 focus:outline-none"
              />
              <button
                type="button"
                onClick={async () => {
                  const picked = await api.pickDirectory("选择新项目的父级目录");
                  if (picked) setParentDir(picked);
                }}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                浏览
              </button>
            </div>
          </div>

          {/* Folder Name + Display Name */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block font-medium text-[var(--text-secondary)]">
                项目文件夹名 *
              </label>
              <input
                required
                autoFocus
                value={folderName}
                onChange={(e) => setFolderName(e.target.value)}
                placeholder="例如：audit-helper"
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-emerald-500 focus:outline-none"
              />
            </div>
            <div>
              <label className="mb-1 block font-medium text-[var(--text-secondary)]">
                自定义显示别名（可选）
              </label>
              <input
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder="例如：审计智能助手"
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 text-xs text-[var(--text-primary)] focus:border-emerald-500 focus:outline-none"
              />
            </div>
          </div>

          {/* Initial Stage */}
          <div>
            <label className="mb-1 block font-medium text-[var(--text-secondary)]">
              初始项目阶段
            </label>
            <div className="flex flex-wrap gap-1.5">
              {STAGE_ORDER.filter((s) => s !== "archived").map((s) => {
                const meta = STAGE_META[s];
                const selected = stage === s;
                return (
                  <button
                    key={s}
                    type="button"
                    onClick={() => setStage(s)}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition ${
                      selected
                        ? meta.selectClass
                        : "border-[var(--border-hairline)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                    }`}
                  >
                    <span className={`h-1.5 w-1.5 rounded-full ${meta.dotClass}`} />
                    {meta.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Scaffold Checklist */}
          <div className="space-y-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3">
            <div className="mb-1 font-medium text-[var(--text-secondary)]">
              自动初始化开发环境项
            </div>
            <label className="flex cursor-pointer items-center gap-2 text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={initGit}
                onChange={(e) => setInitGit(e.target.checked)}
                className="rounded accent-emerald-600"
              />
              执行 <code className="font-mono">git init</code> 初始化版本控制
            </label>
            <label className="flex cursor-pointer items-center gap-2 text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={addGitignore}
                onChange={(e) => setAddGitignore(e.target.checked)}
                className="rounded accent-emerald-600"
              />
              生成标准 <code className="font-mono">.gitignore</code>（含{" "}
              <code className="font-mono">release/</code> 二进制忽略规则）
            </label>
            <label className="flex cursor-pointer items-center gap-2 text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={setBgNone}
                onChange={(e) => setSetBgNone(e.target.checked)}
                className="rounded accent-emerald-600"
              />
              写入 <code className="font-mono">.claude/settings.json</code>（
              <code className="font-mono">worktree.bgIsolation: &quot;none&quot;</code>）
            </label>
            <label className="flex cursor-pointer items-center gap-2 text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={writePolicy}
                onChange={(e) => setWritePolicy(e.target.checked)}
                className="rounded accent-emerald-600"
              />
              创建项目 <code className="font-mono">AGENTS.md</code>（含{" "}
              <code className="font-mono">CLAUDE.md</code> 指针）并写入你的版本发布规范
            </label>
          </div>

          {/* Optional Initial AI Config Preset */}
          {presets.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2">
              <span className="shrink-0 font-medium text-[var(--text-secondary)]">
                初始 AI 预设：
              </span>
              <select
                value={aiPresetId}
                onChange={(e) => setAiPresetId(e.target.value)}
                className="min-w-[160px] flex-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-xs text-[var(--text-primary)] focus:border-emerald-500 focus:outline-none"
              >
                <option value="">不套用（沿用全局）</option>
                {presets.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                    {p.isBuiltin ? "（内置）" : ""}
                  </option>
                ))}
              </select>
              {aiPresetId && (
                <select
                  value={aiPresetScope}
                  onChange={(e) =>
                    setAiPresetScope(e.target.value as "local" | "shared")
                  }
                  className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-xs text-[var(--text-secondary)]"
                >
                  <option value="local">仅本机 (.local)</option>
                  <option value="shared">项目共享</option>
                </select>
              )}
            </div>
          )}

          {/* Open After */}
          <div className="flex flex-wrap items-center gap-3 pt-0.5 text-xs text-[var(--text-secondary)]">
            <span className="font-medium">创建后：</span>
            {(
              [
                ["none", "进入项目详情"],
                ["editor", "同时用编辑器打开"],
                ["claude", "同时启动默认 AI 引擎"],
              ] as const
            ).map(([val, lbl]) => (
              <label key={val} className="flex cursor-pointer items-center gap-1.5">
                <input
                  type="radio"
                  name="open-after"
                  checked={openAfter === val}
                  onChange={() => setOpenAfter(val)}
                  className="accent-emerald-600"
                />
                {lbl}
              </label>
            ))}
          </div>
        </div>

        <div className="flex justify-end gap-2 pt-1">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-[var(--border-hairline)] px-3.5 py-1.5 text-xs text-[var(--text-secondary)]"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={busy || !folderName.trim()}
            className="rounded-lg bg-emerald-600 px-4 py-1.5 text-xs font-medium text-white shadow-xs hover:bg-emerald-700 disabled:opacity-40"
          >
            {busy ? "创建初始化中..." : "立即创建项目"}
          </button>
        </div>
      </form>
    </div>
  );
}
