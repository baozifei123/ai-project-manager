import { FolderPlus, Package, RotateCcw, Trash2 } from "lucide-react";
import { api } from "../../api";
import { clearAllPageCaches, invalidateT3OverviewCache } from "../../lib/pageCache";
import type { AppSettings, IgnoredDirectory, ScanRoot } from "../../types";
import type { ConfirmState } from "../ConfirmModal";
import { ProjectResidues } from "../ProjectResidues";

export function WorkspaceSettingsTab({
  roots,
  ignored,
  draft,
  settings,
  setDraft,
  handleAddRoot,
  handleSaveSettings,
  loadMeta,
  onRescanRequired,
  onConfirm,
  onToast,
}: {
  roots: ScanRoot[];
  ignored: IgnoredDirectory[];
  draft: AppSettings;
  settings: AppSettings;
  setDraft: (next: AppSettings) => void;
  handleAddRoot: () => Promise<void>;
  handleSaveSettings: (next: AppSettings) => Promise<void>;
  loadMeta: () => Promise<void>;
  onRescanRequired: () => void;
  onConfirm: (cfg: ConfirmState) => void;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void }
  ) => void;
}) {
  return (
    <>
      {/* Scan Roots */}
      <section className="max-w-3xl rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5">
        <div className="mb-3 flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-[var(--text-primary)]">
              扫描根目录 (Scan Roots)
            </h2>
            <p className="text-xs text-[var(--text-muted)]">
              仅发现一级子目录，自动跳过关联工作树和仅含依赖缓存的目录。
            </p>
          </div>
          <button
            onClick={handleAddRoot}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-3 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)]"
          >
            <FolderPlus className="h-3.5 w-3.5" />
            添加根目录
          </button>
        </div>

        {roots.length === 0 ? (
          <p className="py-4 text-xs text-[var(--text-muted)]">
            暂无扫描根目录，点击右上角添加（例如 E:\code）。
          </p>
        ) : (
          <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)]">
            {roots.map((root) => (
              <div
                key={root.id}
                className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs"
              >
                <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5">
                  <input
                    type="checkbox"
                    checked={root.enabled}
                    onChange={async (e) => {
                      await api.toggleScanRoot(root.id, e.target.checked);
                      await loadMeta();
                      onRescanRequired();
                    }}
                    className="rounded accent-[var(--accent-solid)]"
                  />
                  <span className="truncate font-mono text-[var(--text-primary)]">
                    {root.path}
                  </span>
                </label>
                <button
                  onClick={async () => {
                    await api.deleteScanRoot(root.id);
                    await loadMeta();
                    onRescanRequired();
                  }}
                  title="移除扫描目录"
                  className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      <ProjectResidues
        key={JSON.stringify(roots)}
        onConfirm={onConfirm}
        onToast={onToast}
        onChanged={async () => {
          clearAllPageCaches();
          invalidateT3OverviewCache();
          await loadMeta();
          onRescanRequired();
        }}
      />

      {/* Local Extra Skill Vaults */}
      <section className="max-w-3xl rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5">
        <div className="mb-3 flex items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-semibold text-[var(--text-primary)]">
              本地技能冷库目录 (Extra Skill Vaults)
            </h2>
            <p className="text-xs text-[var(--text-muted)]">
              用于存放未全局部署到 Claude 的 Skill 目录（每个子文件夹含 SKILL.md），可在单个项目的「AI 配置 → Skills 与能力 → 发现未全局部署的 Skill」中按需开启；本机{" "}
              <code className="font-mono">~/.agents/skills</code> 已默认自动扫描。
            </p>
          </div>
          <button
            type="button"
            onClick={async () => {
              const picked = await api.pickDirectory("选择本地技能冷库目录");
              if (!picked) return;
              const cur = draft.extraSkillDirs ?? [];
              if (cur.some((d) => d.toLowerCase() === picked.toLowerCase())) {
                onToast("该冷库目录已在列表中", "info");
                return;
              }
              const next: AppSettings = {
                ...draft,
                extraSkillDirs: [...cur, picked],
              };
              setDraft(next);
              await handleSaveSettings(next);
            }}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-violet-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-violet-700"
          >
            <FolderPlus className="h-3.5 w-3.5" />
            添加冷库目录
          </button>
        </div>

        {(draft.extraSkillDirs ?? []).length === 0 ? (
          <p className="py-2 text-xs text-[var(--text-muted)]">
            尚未添加额外冷库目录（默认仍会自动发现 ~/.agents/skills 中未部署到 Claude 全局的技能）。
          </p>
        ) : (
          <div className="divide-y divide-[var(--border-hairline)] rounded-lg border border-[var(--border-hairline)]">
            {(draft.extraSkillDirs ?? []).map((dir) => (
              <div
                key={dir}
                className="flex items-center justify-between gap-3 px-3.5 py-2 text-xs"
              >
                <span className="truncate font-mono text-[var(--text-primary)]">
                  {dir}
                </span>
                <button
                  type="button"
                  onClick={async () => {
                    const next: AppSettings = {
                      ...draft,
                      extraSkillDirs: (draft.extraSkillDirs ?? []).filter(
                        (d) => d !== dir
                      ),
                    };
                    setDraft(next);
                    await handleSaveSettings(next);
                  }}
                  title="移除该冷库目录"
                  className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Ignored Directories */}
      <section className="max-w-3xl rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5">
        <h2 className="text-sm font-semibold text-[var(--text-primary)]">
          忽略目录名单 ({ignored.length})
        </h2>
        <p className="mt-0.5 mb-3 text-xs text-[var(--text-muted)]">
          这些文件夹在自动扫描时会被跳过；可随时点击「恢复」重新纳入项目总览
        </p>

        {ignored.length === 0 ? (
          <p className="py-2 text-xs text-[var(--text-muted)]">
            当前没有被忽略的目录
          </p>
        ) : (
          <div className="max-h-56 divide-y divide-[var(--border-hairline)] overflow-y-auto rounded-lg border border-[var(--border-hairline)]">
            {ignored.map((ig) => (
              <div
                key={ig.id}
                className="flex items-center justify-between gap-3 px-3.5 py-2 text-xs"
              >
                <span className="truncate font-mono text-[var(--text-secondary)]">
                  {ig.path}
                </span>
                <button
                  onClick={async () => {
                    await api.unignoreDirectory(ig.id);
                    await loadMeta();
                    onRescanRequired();
                    onToast("已移出忽略名单并重新扫描", "success");
                  }}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--border-hairline)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                >
                  <RotateCcw className="h-3 w-3" />
                  恢复扫描
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Release Policy Standard */}
      <section className="max-w-3xl space-y-4 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5">
        <div>
          <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
            <Package className="h-4 w-4 text-violet-500" />
            版本与发布规范标准（全机唯一基准）
          </h2>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            管理器依据此标准对项目进行三源版本体检与旧包清理，并通过本地 MCP
            按需透传给各 AI CLI；需要发版的项目可在各自详情页一键写入项目级{" "}
            <code className="font-mono">AGENTS.md</code>（自动保留{" "}
            <code className="font-mono">CLAUDE.md</code> 兼容指针），不污染非软件会话的全局上下文。
          </p>
        </div>

        <div className="space-y-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3 text-xs text-[var(--text-secondary)]">
          <div>
            • 统一归档目录：<code className="font-mono text-[var(--text-primary)]">release/</code>
          </div>
          <div>
            • 规范命名模板：
            <code className="font-mono text-[var(--text-primary)]">
              {"<工具名>-v<X.Y.Z>[-形态].<扩展名>"}
            </code>
          </div>
          <div>
            • 二进制忽略约定：
            <code className="font-mono text-[var(--text-primary)]">
              release/*.exe, *.msi, *.zip, *.7z
            </code>{" "}
            写入项目 <code className="font-mono">.gitignore</code>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              release/ 历史版本保留数（失焦自动保存）
            </label>
            <input
              type="number"
              min={1}
              max={20}
              value={draft.releaseKeepVersions}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  releaseKeepVersions: Math.min(
                    20,
                    Math.max(1, Number(e.target.value) || 3)
                  ),
                })
              }
              onBlur={async () => {
                if (draft.releaseKeepVersions !== settings.releaseKeepVersions) {
                  await handleSaveSettings(draft);
                  onRescanRequired();
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") (e.currentTarget as HTMLInputElement).blur();
              }}
              className="w-28 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-violet-500 focus:outline-none"
            />
          </div>

          <div>
            <label className="mb-1 block text-xs font-medium text-[var(--text-secondary)]">
              CodeGraph 滞后判定阈值（分钟 · 失焦自动保存）
            </label>
            <input
              type="number"
              min={1}
              max={1440}
              value={draft.staleThresholdMinutes}
              onChange={(e) =>
                setDraft({
                  ...draft,
                  staleThresholdMinutes: Math.max(
                    1,
                    Number(e.target.value) || 10
                  ),
                })
              }
              onBlur={async () => {
                if (draft.staleThresholdMinutes !== settings.staleThresholdMinutes) {
                  await handleSaveSettings(draft);
                  onRescanRequired();
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") (e.currentTarget as HTMLInputElement).blur();
              }}
              className="w-28 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            />
          </div>
        </div>
      </section>
    </>
  );
}
