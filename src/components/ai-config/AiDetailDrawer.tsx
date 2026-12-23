import {
  AlertTriangle,
  ArrowRightLeft,
  Code2,
  Download,
  FileText,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Tag,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../../api";
import {
  SKILL_CATEGORY_META,
  SKILL_MODE_META,
  formatEstTokens,
} from "../../lib/aiConfigUtils";
import type {
  ExternalLocalSkillItem,
  MarketplacePluginItem,
  PluginItemView,
  SkillAutoCategory,
  SkillItemInfo,
  SkillOverrideMode,
  SkillSecurityReport,
} from "../../types";
import { MarkdownPreview } from "../MarkdownPreview";

export type DetailDrawerTarget =
  | { kind: "global-skill"; skill: SkillItemInfo }
  | { kind: "project-skill"; skill: SkillItemInfo }
  | { kind: "agy-skill"; skill: SkillItemInfo; isProject: boolean }
  | { kind: "external-skill"; skill: ExternalLocalSkillItem }
  | { kind: "installed-plugin"; plugin: PluginItemView }
  | { kind: "market-plugin"; plugin: MarketplacePluginItem }
  | null;

function overrideLabel(v: string | null | undefined): string {
  if (!v) return "继承";
  return SKILL_MODE_META[v as SkillOverrideMode]?.label ?? v;
}

function boolOverrideLabel(v: boolean | null | undefined): string {
  if (v === null || v === undefined) return "继承";
  return v ? "开" : "关";
}

export function AiDetailDrawer({
  target,
  writeScope,
  busy,
  onClose,
  onSetSkillMode,
  onRestoreSkillInheritance,
  onSaveSkillTags,
  onSyncProjectSkill,
  onRemoveProjectSkill,
  onEnableExternalSkill,
  onTogglePlugin,
  onRestorePluginInheritance,
  onUpdatePlugin,
  onUninstallPlugin,
  onInstallMarketPlugin,
  onToggleAgyExclude,
  onToast,
}: {
  target: DetailDrawerTarget;
  writeScope: "local" | "shared";
  busy: string | null;
  onClose: () => void;
  onSetSkillMode?: (skill: SkillItemInfo, mode: SkillOverrideMode) => void;
  onRestoreSkillInheritance?: (skill: SkillItemInfo) => void;
  onSaveSkillTags?: (skill: SkillItemInfo, tags: string[]) => Promise<void>;
  onSyncProjectSkill?: (skill: SkillItemInfo) => void;
  onRemoveProjectSkill?: (skill: SkillItemInfo) => void;
  onEnableExternalSkill?: (skill: ExternalLocalSkillItem) => void;
  onTogglePlugin?: (plugin: PluginItemView) => void;
  onRestorePluginInheritance?: (plugin: PluginItemView) => void;
  onUpdatePlugin?: (plugin: PluginItemView) => void;
  onUninstallPlugin?: (plugin: PluginItemView) => void;
  onInstallMarketPlugin?: (plugin: MarketplacePluginItem) => void;
  onToggleAgyExclude?: (skill: SkillItemInfo) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [markdown, setMarkdown] = useState<string | null>(null);
  const [loadingMd, setLoadingMd] = useState(false);
  const [mdError, setMdError] = useState<string | null>(null);
  const [tagInput, setTagInput] = useState("");
  const [savingTags, setSavingTags] = useState(false);
  const [securityReport, setSecurityReport] = useState<SkillSecurityReport | null>(null);
  const [securityExpanded, setSecurityExpanded] = useState(false);

  const mdPath =
    target?.kind === "global-skill" ||
    target?.kind === "project-skill" ||
    target?.kind === "agy-skill"
      ? target.skill.entryPath
      : target?.kind === "external-skill"
      ? target.skill.entryPath
      : null;

  useEffect(() => {
    if (!target) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [target, onClose]);

  useEffect(() => {
    if (target?.kind === "global-skill") {
      setTagInput((target.skill.customTags ?? []).join(", "));
    } else {
      setTagInput("");
    }
  }, [target]);

  useEffect(() => {
    if (!mdPath) {
      setMarkdown(null);
      setMdError(null);
      setSecurityReport(null);
      setSecurityExpanded(false);
      return;
    }
    let cancelled = false;
    setLoadingMd(true);
    setMdError(null);
    setSecurityReport(null);
    setSecurityExpanded(false);
    api
      .readAiMarkdownPreview(mdPath)
      .then((raw) => {
        if (!cancelled) setMarkdown(raw);
      })
      .catch((err) => {
        if (!cancelled) {
          setMarkdown(null);
          setMdError(String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingMd(false);
      });
    api
      .scanSkillSecurity(mdPath)
      .then((rep) => {
        if (!cancelled) {
          setSecurityReport(rep);
          if (rep.level === "high") setSecurityExpanded(true);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [mdPath]);

  if (!target) return null;

  const writeScopeLabel = writeScope === "local" ? "仅本机 (.local)" : "项目共享";

  const renderSkillContent = (
    title: string,
    entryPath: string,
    category: SkillAutoCategory,
    tokens: number | undefined,
    extraControls: React.ReactNode
  ) => (
    <>
      <div className="flex items-start justify-between gap-3 border-b border-[var(--border-hairline)] px-5 py-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="truncate font-mono text-sm font-semibold text-[var(--text-primary)]">
              {title}
            </h3>
            <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10.5px] text-[var(--text-secondary)]">
              {SKILL_CATEGORY_META[category]?.label ?? "其他"}
            </span>
            {tokens !== undefined && (
              <span className="font-mono text-[11px] text-[var(--text-muted)]">
                {tokens === 0 ? "0 tok" : `~${formatEstTokens(tokens)} tok`}
              </span>
            )}
          </div>
          <p className="mt-1 truncate font-mono text-[10.5px] text-[var(--text-muted)]">
            {entryPath}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() =>
              api.openInEditor(entryPath).catch((e) => onToast(String(e), "error"))
            }
            title="在编辑器中打开"
            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <Code2 className="h-3 w-3" />
            编辑
          </button>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4">
        {securityReport && (
          <div
            data-testid="ai-skill-security-banner"
            className={`rounded-xl border px-3.5 py-2.5 text-xs ${
              securityReport.level === "high"
                ? "border-rose-500/40 bg-rose-500/10 text-rose-800 dark:text-rose-200"
                : securityReport.level === "caution"
                ? "border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-200"
                : "border-emerald-500/30 bg-emerald-500/8 text-emerald-800 dark:text-emerald-200"
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 font-medium">
                {securityReport.level === "high" ? (
                  <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-rose-500" />
                ) : securityReport.level === "caution" ? (
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                ) : (
                  <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                )}
                <span>
                  {securityReport.level === "high"
                    ? `静态安全快检：高风险（${securityReport.highCount} 高危 · ${securityReport.mediumCount} 留意）`
                    : securityReport.level === "caution"
                    ? `静态安全快检：需留意（${securityReport.mediumCount} 项提示）`
                    : `静态安全快检：未见异常（已扫 ${securityReport.scannedFiles} 个文件）`}
                </span>
              </div>
              {securityReport.findings.length > 0 && (
                <button
                  type="button"
                  onClick={() => setSecurityExpanded((v) => !v)}
                  className="text-[11px] underline-offset-2 hover:underline"
                >
                  {securityExpanded ? "收起明细" : "查看命中行"}
                </button>
              )}
            </div>
            {securityExpanded && securityReport.findings.length > 0 && (
              <div className="mt-2 space-y-1.5 border-t border-current/15 pt-2 text-[11px]">
                {securityReport.findings.map((f, idx) => (
                  <div
                    key={`${f.file}:${f.line}:${idx}`}
                    className="rounded-lg bg-[var(--surface-panel)]/85 px-2.5 py-1.5 text-[var(--text-primary)]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className={`font-medium ${
                          f.severity === "high"
                            ? "text-rose-600 dark:text-rose-400"
                            : "text-amber-600 dark:text-amber-400"
                        }`}
                      >
                        [{f.severity === "high" ? "高危" : "留意"}] {f.title}
                      </span>
                      <span className="font-mono text-[10px] text-[var(--text-muted)]">
                        {f.file}:{f.line}
                      </span>
                    </div>
                    <code className="mt-0.5 block truncate font-mono text-[10.5px] text-[var(--text-secondary)]">
                      {f.snippet}
                    </code>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        {extraControls}

        <div>
          <div className="mb-2 flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-muted)]">
            <FileText className="h-3.5 w-3.5" />
            SKILL.md 文档预览
          </div>
          <div className="rounded-lg bg-[var(--surface-base)] p-3.5 text-xs">
            {loadingMd ? (
              <p className="py-6 text-center text-[var(--text-muted)]">正在加载文档...</p>
            ) : mdError ? (
              <p className="py-4 text-rose-500">{mdError}</p>
            ) : markdown ? (
              <MarkdownPreview content={markdown} />
            ) : (
              <p className="py-4 text-[var(--text-muted)]">无内容</p>
            )}
          </div>
        </div>
      </div>
    </>
  );

  const renderPluginContent = (
    name: string,
    id: string,
    marketplace: string | null,
    version: string | null,
    description: string | null,
    isOfficial: boolean,
    alwaysOn: number | null | undefined,
    onInvoke: number | null | undefined,
    skillNames: string[],
    commandNames: string[],
    agentNames: string[],
    actionsNode: React.ReactNode
  ) => (
    <>
      <div className="flex items-start justify-between gap-3 border-b border-[var(--border-hairline)] px-5 py-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="truncate font-mono text-sm font-semibold text-[var(--text-primary)]">
              {name}
            </h3>
            {version && (
              <span className="font-mono text-[11px] text-[var(--text-muted)]">
                v{version}
              </span>
            )}
            {isOfficial && (
              <span className="inline-flex items-center gap-0.5 rounded bg-emerald-500/12 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-300">
                <ShieldCheck className="h-2.5 w-2.5" />
                官方市场
              </span>
            )}
          </div>
          <p className="mt-1 font-mono text-[11px] text-[var(--text-muted)]">
            {id}
            {marketplace ? ` · @${marketplace}` : ""}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded-md p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4 text-xs">
        {description && (
          <p className="leading-relaxed text-[var(--text-secondary)]">{description}</p>
        )}

        <div className="grid grid-cols-2 gap-2">
          <div className="rounded-lg bg-[var(--surface-base)] px-3 py-2.5">
            <div className="text-[10.5px] text-[var(--text-muted)]">常驻上下文</div>
            <div className="mt-0.5 font-mono text-sm font-semibold text-[var(--text-primary)]">
              {alwaysOn !== null && alwaysOn !== undefined
                ? `~${formatEstTokens(alwaysOn)} tok`
                : "未知"}
            </div>
          </div>
          <div className="rounded-lg bg-[var(--surface-base)] px-3 py-2.5">
            <div className="text-[10.5px] text-[var(--text-muted)]">触发加载</div>
            <div className="mt-0.5 font-mono text-sm font-semibold text-[var(--text-primary)]">
              {onInvoke !== null && onInvoke !== undefined
                ? `~${formatEstTokens(onInvoke)} tok`
                : "—"}
            </div>
          </div>
        </div>

        {actionsNode}

        <div className="space-y-3">
          <div className="text-[11px] font-medium text-[var(--text-muted)]">
            插件包含的组件清单
          </div>
          {skillNames.length === 0 &&
          commandNames.length === 0 &&
          agentNames.length === 0 ? (
            <p className="rounded-lg bg-[var(--surface-base)] px-3 py-3 text-[11px] text-[var(--text-muted)]">
              暂无可索引的 Skills / Commands / Agents 组件记录（可能为纯 Hooks / MCP / 样式插件）。
            </p>
          ) : (
            <div className="space-y-2.5 rounded-lg bg-[var(--surface-base)] p-3">
              {skillNames.length > 0 && (
                <div>
                  <div className="mb-1 text-[10.5px] text-[var(--text-muted)]">
                    Skills（{skillNames.length}）
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {skillNames.map((s) => (
                      <span
                        key={s}
                        className="rounded bg-[var(--surface-panel)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-primary)]"
                      >
                        /{name}:{s}
                      </span>
                    ))}
                  </div>
                </div>
              )}
              {commandNames.length > 0 && (
                <div>
                  <div className="mb-1 text-[10.5px] text-[var(--text-muted)]">
                    Commands（{commandNames.length}）
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {commandNames.map((c) => (
                      <span
                        key={c}
                        className="rounded bg-[var(--surface-panel)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-primary)]"
                      >
                        /{c}
                      </span>
                    ))}
                  </div>
                </div>
              )}
              {agentNames.length > 0 && (
                <div>
                  <div className="mb-1 text-[10.5px] text-[var(--text-muted)]">
                    Agents（{agentNames.length}）
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {agentNames.map((a) => (
                      <span
                        key={a}
                        className="rounded bg-[var(--surface-panel)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-primary)]"
                      >
                        {a}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </>
  );

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/30 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <aside
        data-testid="ai-detail-drawer"
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-full max-w-xl flex-col border-l border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl"
      >
        {target.kind === "agy-skill" &&
          renderSkillContent(
            target.skill.name,
            target.skill.entryPath,
            target.skill.autoCategory ?? "other",
            target.skill.estimatedAlwaysOnTokens,
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[var(--surface-base)] px-3.5 py-2.5 text-xs">
              <div className="space-y-0.5">
                <div className="font-medium text-[var(--text-primary)]">
                  {target.isProject ? "项目级 Antigravity Skill" : "全局 Antigravity Skill"} ·{" "}
                  <span
                    className={
                      target.skill.effectiveMode === "off"
                        ? "text-rose-600 dark:text-rose-400"
                        : "text-emerald-600 dark:text-emerald-400"
                    }
                  >
                    {target.skill.effectiveMode === "off" ? "已全局屏蔽" : "已启用"}
                  </span>
                </div>
                <div className="font-mono text-[11px] text-[var(--text-muted)]">
                  来源：{target.skill.globalOverride || target.skill.effectiveSource}
                  {target.skill.localOverride ? ` · 命中排除：${target.skill.localOverride}` : ""}
                </div>
              </div>
              {!target.isProject &&
                onToggleAgyExclude &&
                (target.skill.effectiveSource === "skills_json" ||
                  target.skill.effectiveSource === "global_exclude") && (
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => onToggleAgyExclude(target.skill)}
                    className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                  >
                    {target.skill.effectiveMode === "off" ? "恢复全局启用" : "写入全局屏蔽"}
                  </button>
                )}
            </div>
          )}

        {target.kind === "global-skill" &&
          renderSkillContent(
            target.skill.name,
            target.skill.entryPath,
            target.skill.autoCategory ?? "other",
            target.skill.estimatedAlwaysOnTokens,
            <div className="space-y-3 rounded-lg bg-[var(--surface-base)] p-3.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-[var(--text-primary)]">
                  本项目生效模式（写入 {writeScopeLabel}）
                </span>
                {(target.skill.effectiveSource === "local" ||
                  target.skill.effectiveSource === "shared") &&
                  onRestoreSkillInheritance && (
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => onRestoreSkillInheritance(target.skill)}
                      className="inline-flex items-center gap-1 text-[11px] text-[var(--accent)] hover:underline"
                    >
                      <ArrowRightLeft className="h-3 w-3" />
                      恢复全局默认
                    </button>
                  )}
              </div>

              <div className="grid grid-cols-4 gap-1 rounded-lg bg-[var(--surface-panel)] p-1">
                {(
                  ["on", "name-only", "user-invocable-only", "off"] as SkillOverrideMode[]
                ).map((mode) => {
                  const active = (target.skill.effectiveMode ?? "on") === mode;
                  return (
                    <button
                      key={mode}
                      type="button"
                      disabled={busy !== null}
                      title={SKILL_MODE_META[mode].hint}
                      onClick={() => onSetSkillMode?.(target.skill, mode)}
                      className={`rounded-md py-1 text-[11px] font-medium transition ${
                        active
                          ? SKILL_MODE_META[mode].pill
                          : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {SKILL_MODE_META[mode].label}
                    </button>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center gap-3 text-[11px] text-[var(--text-muted)]">
                <span>全局：{overrideLabel(target.skill.globalOverride)}</span>
                <span>·</span>
                <span>共享：{overrideLabel(target.skill.sharedOverride)}</span>
                <span>·</span>
                <span>本机：{overrideLabel(target.skill.localOverride)}</span>
              </div>

              {onSaveSkillTags && (
                <div className="flex items-center gap-1.5 border-t border-[var(--border-hairline)] pt-2.5">
                  <Tag className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                  <input
                    value={tagInput}
                    onChange={(e) => setTagInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        const tags = tagInput
                          .split(/[,，\s]+/)
                          .map((s) => s.trim())
                          .filter(Boolean);
                        setSavingTags(true);
                        onSaveSkillTags(target.skill, tags).finally(() =>
                          setSavingTags(false)
                        );
                      }
                    }}
                    placeholder="自定义标签（逗号或空格分隔）"
                    className="flex-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-[11px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                  <button
                    type="button"
                    disabled={savingTags}
                    onClick={() => {
                      const tags = tagInput
                        .split(/[,，\s]+/)
                        .map((s) => s.trim())
                        .filter(Boolean);
                      setSavingTags(true);
                      onSaveSkillTags(target.skill, tags).finally(() =>
                        setSavingTags(false)
                      );
                    }}
                    className="rounded-md bg-[var(--surface-panel)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                  >
                    保存标签
                  </button>
                </div>
              )}
            </div>
          )}

        {target.kind === "project-skill" &&
          renderSkillContent(
            target.skill.dirName,
            target.skill.entryPath,
            target.skill.autoCategory ?? "other",
            target.skill.estimatedAlwaysOnTokens,
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[var(--surface-base)] p-3.5 text-xs">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-[var(--text-primary)]">项目专属副本</span>
                  {target.skill.localGitExcluded && (
                    <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
                      仅本机 .git/info/exclude
                    </span>
                  )}
                </div>
                {target.skill.provenance && (
                  <p className="font-mono text-[10.5px] text-[var(--text-muted)]">
                    来源：{target.skill.provenance.sourceRef}
                  </p>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                {target.skill.provenance?.sourceKind === "local_vault" &&
                  onSyncProjectSkill && (
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => onSyncProjectSkill(target.skill)}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                    >
                      <RefreshCw className="h-3 w-3" />
                      从源同步
                    </button>
                  )}
                {onRemoveProjectSkill && (
                  <button
                    type="button"
                    onClick={() => onRemoveProjectSkill(target.skill)}
                    className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/8 px-2.5 py-1 text-[11px] font-medium text-rose-600 hover:bg-rose-500/15 dark:text-rose-300"
                  >
                    <Trash2 className="h-3 w-3" />
                    移除副本
                  </button>
                )}
              </div>
            </div>
          )}

        {target.kind === "external-skill" &&
          renderSkillContent(
            target.skill.dirName,
            target.skill.entryPath,
            target.skill.autoCategory,
            target.skill.estimatedAlwaysOnTokens,
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[var(--surface-base)] p-3.5 text-xs">
              <div>
                <div className="font-medium text-[var(--text-primary)]">
                  {target.skill.sourceLabel}
                </div>
                <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  启用后将复制到本项目 .claude/skills/（{writeScopeLabel}）
                </p>
              </div>
              {!target.skill.installedInProject && onEnableExternalSkill && (
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => onEnableExternalSkill(target.skill)}
                  className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-solid)] px-3 py-1.5 text-[11px] font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-40"
                >
                  <Download className="h-3 w-3" />
                  仅本项目开启
                </button>
              )}
            </div>
          )}

        {target.kind === "installed-plugin" &&
          renderPluginContent(
            target.plugin.name,
            target.plugin.id,
            target.plugin.marketplace,
            target.plugin.version,
            target.plugin.description,
            target.plugin.marketplace === "claude-plugins-official",
            target.plugin.alwaysOnTokens,
            target.plugin.onInvokeTokens,
            target.plugin.skillNames ?? [],
            target.plugin.commandNames ?? [],
            target.plugin.agentNames ?? [],
            <div className="space-y-3 rounded-lg bg-[var(--surface-base)] p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-[11px] text-[var(--text-muted)]">
                  全局 {boolOverrideLabel(target.plugin.globalEnabled)} · 共享{" "}
                  {boolOverrideLabel(target.plugin.sharedEnabled)} · 本机{" "}
                  {boolOverrideLabel(target.plugin.localEnabled)}
                </div>
                {onTogglePlugin && (
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => onTogglePlugin(target.plugin)}
                    className={`rounded-md px-2.5 py-1 text-[11px] font-medium ${
                      target.plugin.effectiveEnabled
                        ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                        : "bg-[var(--surface-panel)] text-[var(--text-secondary)]"
                    }`}
                  >
                    {target.plugin.effectiveEnabled ? "当前已启用 · 点击禁用" : "当前已禁用 · 点击启用"}
                  </button>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border-hairline)] pt-2.5">
                {(target.plugin.effectiveSource === "local" ||
                  target.plugin.effectiveSource === "shared") &&
                  onRestorePluginInheritance && (
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => onRestorePluginInheritance(target.plugin)}
                      className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                    >
                      <ArrowRightLeft className="h-3 w-3" />
                      恢复全局继承
                    </button>
                  )}
                {target.plugin.installed && onUpdatePlugin && (
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => onUpdatePlugin(target.plugin)}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 text-[11px] text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                  >
                    <RefreshCw className="h-3 w-3" />
                    更新插件
                  </button>
                )}
                {target.plugin.installed && onUninstallPlugin && (
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => onUninstallPlugin(target.plugin)}
                    className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/8 px-2.5 py-1 text-[11px] text-rose-600 hover:bg-rose-500/15 dark:text-rose-300"
                  >
                    <Trash2 className="h-3 w-3" />
                    从此项目卸载
                  </button>
                )}
              </div>
            </div>
          )}

        {target.kind === "market-plugin" &&
          renderPluginContent(
            target.plugin.name,
            target.plugin.id,
            target.plugin.marketplace,
            target.plugin.version,
            target.plugin.description,
            target.plugin.isOfficial,
            target.plugin.alwaysOnTokens,
            target.plugin.onInvokeTokens,
            target.plugin.skillNames ?? [],
            target.plugin.commandNames ?? [],
            target.plugin.agentNames ?? [],
            <div className="flex items-center justify-between gap-2 rounded-lg bg-[var(--surface-base)] p-3.5">
              <span className="text-[11px] text-[var(--text-muted)]">
                将按「{writeScopeLabel}」安装到当前项目，不启用到全局
              </span>
              {!target.plugin.installed && onInstallMarketPlugin && (
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => onInstallMarketPlugin(target.plugin)}
                  className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-solid)] px-3 py-1.5 text-[11px] font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-40"
                >
                  <Download className="h-3 w-3" />
                  仅本项目启用
                </button>
              )}
            </div>
          )}
      </aside>
    </div>
  );
}
