import {
  BookmarkPlus,
  Check,
  Layers,
  Play,
  Sliders,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../../api";
import {
  buildPresetPayloadFromProfile,
  formatEstTokens,
  formatTokenDelta,
} from "../../lib/aiConfigUtils";
import {
  projectTitle,
  type AiConfigPreset,
  type PresetApplyPreview,
  type ProjectAiProfile,
  type ProjectView,
} from "../../types";

const SECTION_LABEL: Record<string, string> = {
  mcp: "Claude MCP",
  agy: "AGY MCP",
  codex: "Codex MCP",
  skill: "全局 Skill",
  plugin: "插件",
  behavior: "行为覆盖",
};

const engines = ["Claude", "AGY", "Codex"] as const;
const splitNames = (value: string) => [...new Set(value.split(/[,\n，]/).map(s => s.trim()).filter(Boolean))];

function groups(p: AiConfigPreset["payload"]) {
  return { Claude: p.enabledLocalMcps ?? [], AGY: p.agyMcps ?? [], Codex: p.codexMcps ?? [] };
}

function PresetGroups({ preset }: { preset: AiConfigPreset }) {
  const values = groups(preset.payload);
  return <div className="mb-2 space-y-1 text-[11px] text-[var(--text-secondary)]">
    {preset.id === "builtin:reset-global" ? <strong>清空三个引擎的项目覆写，恢复继承全局设置</strong> :
      engines.map(engine => <div key={engine} className="truncate" title={values[engine].join("、")}>
        <strong>{engine}</strong> · {values[engine].join("、") || (preset.isBuiltin ? "无额外启用项" : "未配置")}
        {engine === "Claude" && !!preset.payload.disabledGlobalMcps.length && " · 禁用 " + preset.payload.disabledGlobalMcps.join("、")}
      </div>)}
  </div>;
}

export function PresetManagerModal({
  projectId,
  profile,
  writeScope,
  onClose,
  onApplied,
  onToast,
}: {
  projectId: string;
  profile: ProjectAiProfile;
  writeScope: "local" | "shared";
  onClose: () => void;
  onApplied: () => Promise<void>;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [presets, setPresets] = useState<AiConfigPreset[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [alignMode, setAlignMode] = useState<"merge" | "align">("merge");
  const [preview, setPreview] = useState<PresetApplyPreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [applying, setApplying] = useState(false);

  // Save current project as preset form
  const [showSaveForm, setShowSaveForm] = useState(false);
  const [saveName, setSaveName] = useState("");
  const [saveDesc, setSaveDesc] = useState("");
  const [includeMcp, setIncludeMcp] = useState(true);
  const [includeSkills, setIncludeSkills] = useState(true);
  const [includePlugins, setIncludePlugins] = useState(true);
  const [includeBehavior, setIncludeBehavior] = useState(false);
  const [editing, setEditing] = useState<AiConfigPreset | null>(null);
  const [names, setNames] = useState({ Claude: "", AGY: "", Codex: "" });
  const startEdit = (preset: AiConfigPreset | null) => {
    const payload = preset?.payload ?? buildPresetPayloadFromProfile(profile, writeScope,
      { mcp: true, skills: true, plugins: true, behavior: false });
    const values = groups(payload);
    setNames({ Claude: values.Claude.join(", "), AGY: values.AGY.join(", "), Codex: values.Codex.join(", ") });
    setSaveName(preset?.name ?? "");
    setSaveDesc(preset?.description ?? "");
    setIncludeMcp(payload.includeMcp || !!values.AGY.length || !!values.Codex.length);
    setIncludeSkills(payload.includeSkills);
    setIncludePlugins(payload.includePlugins);
    setIncludeBehavior(payload.includeBehavior);
    setEditing(preset);
    setShowSaveForm(true);
  };
  const [saving, setSaving] = useState(false);

  const writeScopeLabel = writeScope === "local" ? "仅本机 (.local)" : "项目共享";

  const loadPresets = async () => {
    setLoading(true);
    try {
      const list = await api.listAiPresets(projectId);
      setPresets(list);
      if (!selectedId && list.length > 0) {
        setSelectedId(list[0].id);
      }
    } catch (err) {
      onToast(`读取预设列表失败: ${String(err)}`, "error");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadPresets();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  useEffect(() => {
    if (!selectedId) {
      setPreview(null);
      return;
    }
    let cancelled = false;
    setPreview(null);
    setLoadingPreview(true);
    api
      .previewApplyAiPreset(projectId, selectedId, writeScope, alignMode)
      .then((res) => {
        if (!cancelled) setPreview(res);
      })
      .catch((err) => {
        if (!cancelled) onToast(`生成变更预览失败: ${String(err)}`, "error");
      })
      .finally(() => {
        if (!cancelled) setLoadingPreview(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, alignMode, writeScope, projectId, presets]);

  const handleSaveCurrent = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = saveName.trim();
    if (!name) return;
    setSaving(true);
    try {
      const payload = editing ? { ...editing.payload } : buildPresetPayloadFromProfile(profile, writeScope, {
        mcp: includeMcp,
        skills: includeSkills,
        plugins: includePlugins,
        behavior: includeBehavior,
      });
      Object.assign(payload, {
        includeMcp, includeSkills, includePlugins, includeBehavior,
        enabledLocalMcps: includeMcp ? splitNames(names.Claude) : [],
        agyMcps: includeMcp ? splitNames(names.AGY) : [],
        codexMcps: includeMcp ? splitNames(names.Codex) : [],
      });
      const created = await api.saveAiPreset({
        id: editing?.id,
        name,
        description: saveDesc.trim(),
        payload,
      });
      setSaveName("");
      setSaveDesc("");
      setShowSaveForm(false);
      await loadPresets();
      setSelectedId(created.id);
      onToast(`已保存预设「${created.name}」`, "success");
    } catch (err) {
      onToast(`保存预设失败: ${String(err)}`, "error");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (preset: AiConfigPreset) => {
    try {
      await api.deleteAiPreset(preset.id);
      if (selectedId === preset.id) setSelectedId(null);
      await loadPresets();
      onToast(`已删除预设「${preset.name}」`, "info");
    } catch (err) {
      onToast(`删除预设失败: ${String(err)}`, "error");
    }
  };

  const handleApply = async () => {
    if (!selectedId) return;
    setApplying(true);
    try {
      const msg = await api.applyAiPreset(projectId, selectedId, writeScope, alignMode);
      await onApplied();
      onToast(msg, "success");
      onClose();
    } catch (err) {
      onToast(`套用预设失败: ${String(err)}`, "error");
    } finally {
      setApplying(false);
    }
  };

  const selectedPreset = presets.find((p) => p.id === selectedId) ?? null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]">
      <div className="flex max-h-[85vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl">
        <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3">
          <div>
            <h3 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
              <Sparkles className="h-4 w-4 text-violet-500" />
              项目 AI 配置预设（Presets）
            </h3>
            <p className="text-[11px] text-[var(--text-muted)]">
              写入目标：<strong>{writeScopeLabel}</strong> · 预设保存在本地中央数据库并随 JSON 备份同步；套用前实时预览 Diff 并自动 .ai-pm.bak 备份。
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => startEdit(null)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
            >
              <BookmarkPlus className="h-3.5 w-3.5 text-[var(--accent)]" />
              将当前项目另存为预设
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

        {showSaveForm && (
          <form
            onSubmit={handleSaveCurrent}
            className="max-h-[42vh] space-y-2 overflow-y-auto border-b border-[var(--border-hairline)] bg-[var(--surface-base)] px-4 py-3 text-xs"
          >
            <div className="flex flex-wrap gap-2">
              <input
                required
                value={saveName}
                onChange={(e) => setSaveName(e.target.value)}
                placeholder="预设名称（如：Rust/Tauri 纯开发）"
                className="min-w-[180px] flex-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 focus:border-[var(--accent)] focus:outline-none"
              />
              <input
                value={saveDesc}
                onChange={(e) => setSaveDesc(e.target.value)}
                placeholder="一句话说明（可选）"
                className="min-w-[200px] flex-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
            {includeMcp && <fieldset className="space-y-1">
              <legend className="text-[11px] text-[var(--text-muted)]">只填写 MCP 名称，以逗号分隔。套用时从本机读取定义，AGY 和 Codex 留空则不改动。</legend>
              {engines.map(engine => <div key={engine} className="flex items-center gap-2">
                <label className="w-14" htmlFor={"mcp-" + engine}>{engine}</label>
                <input id={"mcp-" + engine} className="min-w-0 flex-1 rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1"
                  value={names[engine]} onChange={e => setNames({ ...names, [engine]: e.target.value })} />
                <button type="button" className="text-[var(--accent)]" onClick={() => setNames({
                  Claude: names[engine], AGY: names[engine], Codex: names[engine]
                })}>复制到另两引擎</button>
              </div>)}
            </fieldset>}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-3 text-[11px] text-[var(--text-secondary)]">
                <label className="inline-flex items-center gap-1">
                  <input
                    type="checkbox"
                    checked={includeMcp}
                    onChange={(e) => setIncludeMcp(e.target.checked)}
                  />
                  三引擎 MCP
                </label>
                <label className="inline-flex items-center gap-1">
                  <input
                    type="checkbox"
                    checked={includeSkills}
                    onChange={(e) => setIncludeSkills(e.target.checked)}
                  />
                  全局 Skill 覆盖（{writeScopeLabel}）
                </label>
                <label className="inline-flex items-center gap-1">
                  <input
                    type="checkbox"
                    checked={includePlugins}
                    onChange={(e) => setIncludePlugins(e.target.checked)}
                  />
                  插件覆盖
                </label>
                <label className="inline-flex items-center gap-1">
                  <input
                    type="checkbox"
                    checked={includeBehavior}
                    onChange={(e) => setIncludeBehavior(e.target.checked)}
                  />
                  行为参数（模型/权限模式/风格）
                </label>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setShowSaveForm(false)}
                  className="rounded px-2 py-1 text-[11px] text-[var(--text-muted)]"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={saving || !saveName.trim()}
                  className="rounded-md bg-[var(--accent-solid)] px-3 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-40"
                >
                  {saving ? "保存中..." : "保存预设"}
                </button>
              </div>
            </div>
          </form>
        )}

        <div className="grid min-h-0 flex-1 grid-cols-1 divide-y divide-[var(--border-hairline)] md:grid-cols-12 md:divide-x md:divide-y-0">
          {/* Left: Preset List */}
          <div className="overflow-y-auto p-3 md:col-span-5">
            {loading ? (
              <p className="py-6 text-center text-xs text-[var(--text-muted)]">
                正在加载预设...
              </p>
            ) : (
              <div className="space-y-1.5">
                {presets.map((pr) => {
                  const active = pr.id === selectedId;
                  return (
                    <div
                      key={pr.id}
                      onClick={() => {
                        setSelectedId(pr.id);
                        if (pr.id === "builtin:reset-global") {
                          setAlignMode("align");
                        }
                      }}
                      className={`cursor-pointer rounded-lg border px-3 py-2 text-xs transition ${
                        active
                          ? "border-violet-500/50 bg-violet-500/8"
                          : "border-[var(--border-hairline)] bg-[var(--surface-base)] hover:border-[var(--border-strong)]"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="truncate font-semibold text-[var(--text-primary)]">
                            {pr.name}
                          </span>
                          {pr.isBuiltin && (
                            <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 text-[9.5px] font-medium text-[var(--accent)]">
                              内置建议
                            </span>
                          )}
                        </div>
                        {!pr.isBuiltin && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleDelete(pr);
                            }}
                            title="删除自定义预设"
                            className="rounded p-0.5 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        )}
                      </div>
                      {pr.description && (
                        <p className="mt-0.5 line-clamp-2 text-[11px] text-[var(--text-secondary)]">
                          {pr.description}
                        </p>
                      )}
                      <div className="mt-1.5 flex flex-wrap gap-1 text-[10px] text-[var(--text-muted)]">
                        {pr.payload.includeMcp && (
                          <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5">
                            MCP 禁 {pr.payload.disabledGlobalMcps.length}
                            {(pr.payload.enabledLocalMcps?.length ?? 0) > 0
                              ? ` · 本机开 ${pr.payload.enabledLocalMcps?.length}`
                              : ""}
                          </span>
                        )}
                        {pr.payload.includeSkills && (
                          <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5">
                            Skill 覆盖 {Object.keys(pr.payload.skillOverrides).length}
                          </span>
                        )}
                        {pr.payload.includePlugins && (
                          <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5">
                            插件 {Object.keys(pr.payload.pluginOverrides).length}
                          </span>
                        )}
                        {pr.payload.includeBehavior && (
                          <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5">
                            行为参数
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Right: Live Diff Preview */}
          <div className="flex min-h-0 flex-col p-3 md:col-span-7">
            {!selectedPreset ? (
              <div className="flex flex-1 items-center justify-center text-xs text-[var(--text-muted)]">
                请选择左侧预设查看变更预览
              </div>
            ) : (
              <>
                <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
                    <Layers className="h-3.5 w-3.5 text-violet-500" />
                    套用 Diff 预览：{selectedPreset.name}
                  </div>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                    <input
                      type="checkbox"
                      checked={alignMode === "align" || selectedId === "builtin:reset-global"}
                      disabled={selectedId === "builtin:reset-global"}
                      onChange={(e) =>
                        setAlignMode(e.target.checked ? "align" : "merge")
                      }
                      className="rounded accent-violet-600"
                    />
                    完全对齐（同时清除该项目其他覆盖）
                  </label>
                </div>

                <PresetGroups preset={selectedPreset} />
                {!selectedPreset.isBuiltin && <button type="button" className="mb-2 self-start text-xs text-[var(--accent)]"
                  onClick={() => startEdit(selectedPreset)}>编辑套餐</button>}
                {preview && (
                  <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-[11px]">
                    <span className="text-[var(--text-secondary)]">
                      预计常驻上下文：
                      <strong className="ml-1 font-mono text-[var(--text-primary)]">
                        {formatEstTokens(preview.currentTotalTokens)} →{" "}
                        {formatEstTokens(preview.projectedTotalTokens)} tok
                      </strong>
                    </span>
                    <span
                      className={`rounded-full px-2 py-0.5 font-mono font-medium ${
                        preview.estimatedTokenDelta < 0
                          ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                          : preview.estimatedTokenDelta > 0
                          ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                          : "bg-[var(--surface-subtle)] text-[var(--text-muted)]"
                      }`}
                    >
                      净变化 {formatTokenDelta(preview.estimatedTokenDelta)} tok
                    </span>
                  </div>
                )}

                <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]">
                  {loadingPreview ? (
                    <p className="py-8 text-center text-xs text-[var(--text-muted)]">
                      正在计算变更清单...
                    </p>
                  ) : !preview || preview.diffs.length === 0 ? (
                    <div className="flex flex-col items-center justify-center gap-1 py-8 text-xs text-[var(--text-muted)]">
                      <Check className="h-4 w-4 text-emerald-500" />
                      当前项目已与该预设一致，无需变更。
                    </div>
                  ) : (
                    <table className="w-full text-left text-[11px]">
                      <thead className="sticky top-0 bg-[var(--surface-subtle)] text-[10px] text-[var(--text-muted)]">
                        <tr>
                          <th className="px-2.5 py-1.5 font-medium">模块</th>
                          <th className="px-2.5 py-1.5 font-medium">配置项</th>
                          <th className="px-2.5 py-1.5 font-medium">当前</th>
                          <th className="px-2.5 py-1.5 font-medium">变更后</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[var(--border-hairline)]">
                        {preview.diffs.map((d, idx) => (
                          <tr key={`${d.section}:${d.target}:${idx}`}>
                            <td className="whitespace-nowrap px-2.5 py-1.5 text-[10px] text-[var(--text-muted)]">
                              {SECTION_LABEL[d.section] ?? d.section}
                            </td>
                            <td className="px-2.5 py-1.5 font-mono text-[var(--text-primary)]">
                              {d.target}
                            </td>
                            <td className="px-2.5 py-1.5 font-mono text-[var(--text-muted)]">
                              {d.before}
                            </td>
                            <td className="px-2.5 py-1.5 font-mono font-medium text-violet-600 dark:text-violet-300">
                              {d.action === "missing_source" ? "缺少定义 · missing_source" :
                               d.action === "unsupported_sse" ? "协议不兼容 · unsupported_sse" : d.after}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>

                <div className="mt-3 flex items-center justify-between gap-2">
                  <span className="text-[11px] text-[var(--text-muted)]">
                    共 {preview?.diffs.length ?? 0} 项变更 · 模式：
                    {preview?.alignMode === "align" ? "完全对齐" : "增量合并"}
                  </span>
                  <button
                    type="button"
                    disabled={
                      applying || loadingPreview || !preview?.diffs.some(d => d.action === "set" || d.action === "clear")
                    }
                    onClick={handleApply}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-violet-700 disabled:opacity-40"
                  >
                    <Play className="h-3.5 w-3.5" />
                    {applying ? "套用中..." : "确认套用预设"}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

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

  const [previews, setPreviews] = useState<Record<string, PresetApplyPreview>>({});
  const [showDiffs, setShowDiffs] = useState(false);
  const projectKey = JSON.stringify(projects.map(p => p.id));
  useEffect(() => {
    setPreviews({});
    if (!showDiffs || !open || !selectedId) return;
    let stopped = false;
    (async () => {
      for (const id of JSON.parse(projectKey) as string[]) {
        if (stopped) return;
        const preview = await api.previewApplyAiPreset(id, selectedId, writeScope, alignMode);
        if (!stopped) setPreviews(prev => ({ ...prev, [id]: preview }));
      }
    })().catch(e => { if (!stopped) onToast(String(e), "error"); });
    return () => { stopped = true; };
  }, [open, showDiffs, selectedId, writeScope, alignMode, projectKey]);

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
            {selected && <PresetGroups preset={selected} />}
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
                  disabled={selectedId === "builtin:reset-global"}
                  onClick={() => setAlignMode("merge")}
                  className={`rounded-md py-1 text-[11px] font-medium transition ${
                    alignMode === "merge" && selectedId !== "builtin:reset-global"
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
                    alignMode === "align" || selectedId === "builtin:reset-global"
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
            <button type="button" className="mb-1 text-[var(--accent)]" onClick={() => setShowDiffs(!showDiffs)}>
              {showDiffs ? "收起预览" : "按项目和引擎预览变更"}
            </button>
            {showDiffs ? <div className="max-h-40 overflow-y-auto">{projects.map(p =>
              <div key={p.id} className="mb-2"><strong>{projectTitle(p)}</strong>
                {!previews[p.id] ? " · 计算中…" : previews[p.id].diffs.length === 0 ? " · 无变更" :
                  previews[p.id].diffs.map((d, i) => <div key={i}>{SECTION_LABEL[d.section]} · {d.target} · {d.before} → {d.after}</div>)}
              </div>)}</div> : <div className="max-h-24 overflow-y-auto font-mono">
              {projects.slice(0, 10).map((p) => (
                <div key={p.id} className="truncate">
                  • {projectTitle(p)}
                </div>
              ))}
              {projects.length > 10 && <div>...等共 {projects.length} 个项目</div>}
            </div>}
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
