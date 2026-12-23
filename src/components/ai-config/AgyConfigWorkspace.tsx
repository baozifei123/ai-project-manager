import { listen } from "@tauri-apps/api/event";
import {
  AlertTriangle,
  CheckCircle2,
  CopyPlus,
  FileText,
  Gauge,
  Package,
  Plug,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Webhook,
  X,
} from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../../api";
import { getCachedAgyProfile, setCachedAgyProfile } from "../../lib/aiConfigCache";
import { formatEstTokens } from "../../lib/aiConfigUtils";
import type { ProjectAgyProfile, SkillItemInfo } from "../../types";
import type { ConfirmState } from "../ConfirmModal";
import { MarkdownPreview } from "../MarkdownPreview";
import { AgyMcpPane } from "./AgyMcpPane";
import { AgySkillsPane } from "./AgySkillsPane";
import {
  AgyBehaviorHooksPane,
  AgyInstructionsPane,
  AgyPluginsPane,
} from "./AgyWorkspacePanes";
import { AiDetailDrawer, type DetailDrawerTarget } from "./AiDetailDrawer";

const AgyMcpSyncModal = lazy(() =>
  import("./AgyMcpSyncModal").then((m) => ({ default: m.AgyMcpSyncModal }))
);
const AgySkillDiscoveryModal = lazy(() =>
  import("./AgySkillDiscoveryModal").then((m) => ({
    default: m.AgySkillDiscoveryModal,
  }))
);

type AgySubTab = "mcp" | "skills" | "plugins" | "behavior" | "instructions";

const AGY_TAB_STORAGE_KEY = "ai-pm-agy-config-tab-v2";

function readStoredAgyTab(): AgySubTab {
  try {
    const v = window.localStorage.getItem(AGY_TAB_STORAGE_KEY);
    if (v === "mcp" || v === "skills" || v === "plugins" || v === "behavior" || v === "instructions") {
      return v;
    }
  } catch {}
  return "mcp";
}

export function AgyConfigWorkspace({
  projectPath,
  onProfileLoaded,
  onConfirm,
  onToast,
}: {
  projectPath: string;
  onProfileLoaded?: (profile: ProjectAgyProfile) => void;
  onConfirm: (cfg: ConfirmState) => void;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void }
  ) => void;
}) {
  const [profile, setProfile] = useState<ProjectAgyProfile | null>(() =>
    getCachedAgyProfile(projectPath)
  );
  const [loading, setLoading] = useState(() => !getCachedAgyProfile(projectPath));
  const [busy, setBusy] = useState(false);
  const [subTab, setSubTab] = useState<AgySubTab>(readStoredAgyTab);
  const [syncModalOpen, setSyncModalOpen] = useState(false);
  const [discoveryModalOpen, setDiscoveryModalOpen] = useState(false);
  const [skillDrawerTarget, setSkillDrawerTarget] = useState<DetailDrawerTarget>(null);
  const [previewDoc, setPreviewDoc] = useState<{ title: string; content: string } | null>(null);
  const mountedPathRef = useRef(projectPath);
  mountedPathRef.current = projectPath;

  useEffect(() => {
    try {
      window.localStorage.setItem(AGY_TAB_STORAGE_KEY, subTab);
    } catch {}
  }, [subTab]);

  const loadProfile = useCallback(
    async (silent = false) => {
      const targetPath = projectPath;
      if (!silent && !getCachedAgyProfile(targetPath)) {
        setLoading(true);
      }
      try {
        const p = await api.getProjectAgyProfile(targetPath);
        if (mountedPathRef.current !== targetPath) return;
        setProfile(p);
        setCachedAgyProfile(targetPath, p);
        onProfileLoaded?.(p);
      } catch (err) {
        if (!silent) {
          onToast(`加载 Antigravity 配置失败: ${String(err)}`, "error");
        }
      } finally {
        if (mountedPathRef.current === targetPath) {
          setLoading(false);
        }
      }
    },
    [projectPath, onProfileLoaded, onToast]
  );

  useEffect(() => {
    const cached = getCachedAgyProfile(projectPath);
    if (cached) {
      setProfile(cached);
      setLoading(false);
      void loadProfile(true);
    } else {
      setProfile(null);
      setLoading(true);
      void loadProfile(false);
    }
  }, [projectPath, loadProfile]);

  // Listen to backend FS watcher invalidations so external edits reflect automatically
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let debounceTimer: number | null = null;
    try {
      void listen("ai-config-changed", () => {
        if (debounceTimer !== null) window.clearTimeout(debounceTimer);
        debounceTimer = window.setTimeout(() => {
          void loadProfile(true);
        }, 250);
      })
        .then((fn) => {
          unlisten = fn;
        })
        .catch(() => {});
    } catch {}
    return () => {
      if (debounceTimer !== null) window.clearTimeout(debounceTimer);
      if (unlisten) unlisten();
    };
  }, [loadProfile]);

  const handleOptimisticPatch = useCallback(
    (updater: (cur: ProjectAgyProfile) => ProjectAgyProfile) => {
      setProfile((cur) => {
        if (!cur) return cur;
        const next = updater(cur);
        setCachedAgyProfile(projectPath, next);
        onProfileLoaded?.(next);
        return next;
      });
    },
    [projectPath, onProfileLoaded]
  );

  const activeGlobalSkillNames = useMemo(() => {
    const set = new Set<string>();
    if (!profile) return set;
    for (const s of profile.globalSkills) {
      if (s.effectiveMode === "on") set.add(s.dirName.toLowerCase());
    }
    return set;
  }, [profile]);

  const projectSkillNames = useMemo(() => {
    const set = new Set<string>();
    if (!profile) return set;
    for (const s of profile.projectSkills) {
      set.add(s.dirName.toLowerCase());
    }
    return set;
  }, [profile]);

  const handlePreviewMd = async (title: string, fullPath: string) => {
    try {
      const content = await api.readAiMarkdownPreview(fullPath);
      setPreviewDoc({ title, content });
    } catch (err) {
      onToast(`预览失败: ${String(err)}`, "error");
    }
  };

  if (loading && !profile) {
    return (
      <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-6 text-xs text-[var(--text-muted)]">
        正在扫描 Antigravity 完整配置（MCP / skills.json / 插件 / Hooks / 规则与信任）...
      </div>
    );
  }

  if (!profile) {
    return null;
  }

  const budget = profile.contextBudget;
  const totalMcpCount =
    profile.projectMcpDetails.length +
    profile.globalMcpDetails.length +
    profile.pluginMcpDetails.length;
  const enabledHooksCount = profile.hooks.filter((h) => h.enabled).length;
  const shadowSkillCount = Object.keys(profile.skillShadowMap ?? {}).length;

  return (
    <div data-testid="agy-config-workspace" className="space-y-4">
      {/* Top Health & Context Budget Header (aligned with Claude AI Config Workspace) */}
      <div className="space-y-3 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Sparkles className="h-4 w-4 text-[var(--accent)]" />
            <span className="text-sm font-semibold text-[var(--text-primary)]">
              Antigravity (agy) 配置
            </span>
            <span
              className={`rounded-full px-2 py-0.5 font-mono text-[10.5px] font-medium ${
                profile.cliStatus.available
                  ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-300"
                  : "bg-amber-500/15 text-amber-700 dark:text-amber-300"
              }`}
            >
              {profile.cliStatus.available
                ? `agy v${profile.cliStatus.version ?? "已就绪"}`
                : "未检测到 agy.exe"}
            </span>
            {profile.behavior.isTrustedWorkspace ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10.5px] font-medium text-emerald-700 dark:text-emerald-300">
                <ShieldCheck className="h-3 w-3" />
                已信任
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10.5px] font-medium text-amber-700 dark:text-amber-300">
                <ShieldAlert className="h-3 w-3" />
                未信任
              </span>
            )}
            {profile.hasGeminiMd && (
              <span className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--accent)]">
                <CheckCircle2 className="h-3 w-3" />
                GEMINI.md
              </span>
            )}
            {profile.hasAgentsMd && (
              <span className="inline-flex items-center gap-1 rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--accent)]">
                <CheckCircle2 className="h-3 w-3" />
                AGENTS.md
              </span>
            )}
            {profile.legacyProjectMcpCount > 0 && (
              <button
                type="button"
                onClick={() => setSubTab("mcp")}
                className="inline-flex items-center gap-1 rounded-full bg-amber-500/20 px-2 py-0.5 text-[10.5px] font-medium text-amber-800 hover:bg-amber-500/30 dark:text-amber-200"
              >
                <AlertTriangle className="h-3 w-3" />
                {profile.legacyProjectMcpCount} 个旧项目 MCP 待迁移
              </button>
            )}
            {shadowSkillCount > 0 && (
              <button
                type="button"
                onClick={() => setSubTab("skills")}
                title="~/.gemini/skills/ 中存在同名影子副本，可能绕过 skills.json 屏蔽规则"
                className="inline-flex items-center gap-1 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10.5px] font-medium text-amber-700 hover:bg-amber-500/25 dark:text-amber-300"
              >
                <AlertTriangle className="h-3 w-3" />
                {shadowSkillCount} 个影子副本
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={busy}
              onClick={() => setSyncModalOpen(true)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--accent-border)] bg-[var(--surface-panel)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent)] hover:bg-[var(--accent-soft)]"
            >
              <Plug className="h-3 w-3" />
              从 Claude 同步 MCP
              {profile.claudeSyncableMcps.length > 0 && (
                <span className="font-mono">({profile.claudeSyncableMcps.length})</span>
              )}
            </button>

            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  const rep = await api.syncClaudeSkillsToAgy(projectPath);
                  onToast(rep.message, rep.syncedCount > 0 ? "success" : "info");
                  await loadProfile();
                } catch (err) {
                  onToast(`同步失败: ${String(err)}`, "error");
                } finally {
                  setBusy(false);
                }
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            >
              <CopyPlus className="h-3 w-3" />
              同步 Skills
              {profile.claudeSyncableSkillsCount > 0 && (
                <span className="font-mono">({profile.claudeSyncableSkillsCount})</span>
              )}
            </button>

            <button
              type="button"
              disabled={loading}
              onClick={() => void loadProfile(false)}
              className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
              title="刷新 Antigravity 配置"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            </button>
          </div>
        </div>

        {/* Context Budget Strip */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-[var(--accent-border)] pt-2.5 text-[11px] text-[var(--text-secondary)]">
          <span className="inline-flex items-center gap-1 font-medium text-[var(--text-primary)]">
            <Gauge className="h-3.5 w-3.5 text-[var(--accent)]" />
            常驻上下文估算：
            <strong className="font-mono text-[var(--accent)]">
              ~{formatEstTokens(budget.totalTokens)}
            </strong>
          </span>
          <span>
            规则{" "}
            <strong
              className={`font-mono ${
                budget.rulesTokens > budget.rulesBudgetLimit
                  ? "text-rose-600 dark:text-rose-400"
                  : "text-[var(--text-primary)]"
              }`}
            >
              ~{formatEstTokens(budget.rulesTokens)}
            </strong>
            /20K
          </span>
          <span>
            Skills{" "}
            <strong className="font-mono text-[var(--text-primary)]">
              {budget.activeSkillsCount}
            </strong>{" "}
            启用
            {budget.excludedSkillsCount > 0 && (
              <span className="text-[var(--text-muted)]">（{budget.excludedSkillsCount} 屏蔽）</span>
            )}{" "}
            · ~{formatEstTokens(budget.skillsTokens)}
          </span>
          <span>
            MCP{" "}
            <strong className="font-mono text-[var(--text-primary)]">
              {budget.activeMcpCount}
            </strong>{" "}
            启用 · ~{formatEstTokens(budget.mcpTokens)}
          </span>
          <span className="ml-auto text-[10.5px] text-[var(--text-muted)]">
            全局改动同步作用于 agy CLI / 桌面端 / T3 内置 Antigravity
          </span>
        </div>
      </div>

      {/* 5-Tab Bar aligned with Claude AI Config Workspace */}
      <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--border-hairline)] pb-2">
        {(
          [
            ["mcp", `MCP 服务 (${budget.activeMcpCount}/${totalMcpCount})`, Plug],
            [
              "skills",
              `Skills (${budget.activeSkillsCount} 启用 · 项目 ${profile.projectSkills.length})`,
              Sparkles,
            ],
            ["plugins", `插件 (${profile.plugins.length})`, Package],
            ["behavior", `行为与 Hooks (${enabledHooksCount}/${profile.hooks.length})`, Webhook],
            ["instructions", `指令与规则 (${profile.rules.length})`, FileText],
          ] as const
        ).map(([id, label, Icon]) => {
          const active = subTab === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => setSubTab(id)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                active
                  ? "bg-[var(--accent-solid)] text-white shadow-xs"
                  : "text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {label}
            </button>
          );
        })}
      </div>

      {/* Tab Content */}
      {subTab === "mcp" && (
        <AgyMcpPane
          projectPath={projectPath}
          profile={profile}
          busy={busy}
          onBusyChange={setBusy}
          onReload={loadProfile}
          onOptimisticPatch={handleOptimisticPatch}
          onOpenSyncModal={() => setSyncModalOpen(true)}
          onConfirm={onConfirm}
          onToast={onToast}
        />
      )}

      {subTab === "skills" && (
        <AgySkillsPane
          projectPath={projectPath}
          profile={profile}
          busy={busy}
          onBusyChange={setBusy}
          onReload={loadProfile}
          onOptimisticPatch={handleOptimisticPatch}
          onOpenDiscovery={() => setDiscoveryModalOpen(true)}
          onSelectSkillDetail={(skill: SkillItemInfo, isProject: boolean) =>
            setSkillDrawerTarget({
              kind: "agy-skill",
              skill,
              isProject,
            })
          }
          onConfirm={onConfirm}
          onToast={onToast}
        />
      )}

      {subTab === "plugins" && (
        <AgyPluginsPane
          profile={profile}
          busy={busy}
          onBusyChange={setBusy}
          onReload={loadProfile}
          onConfirm={onConfirm}
          onToast={onToast}
        />
      )}

      {subTab === "behavior" && (
        <AgyBehaviorHooksPane
          projectPath={projectPath}
          profile={profile}
          busy={busy}
          onBusyChange={setBusy}
          onReload={() => loadProfile(true)}
          onConfirm={onConfirm}
          onToast={onToast}
        />
      )}

      {subTab === "instructions" && (
        <AgyInstructionsPane
          projectPath={projectPath}
          profile={profile}
          busy={busy}
          onBusyChange={setBusy}
          onReload={() => loadProfile(true)}
          onPreviewDoc={handlePreviewMd}
          onConfirm={onConfirm}
          onToast={onToast}
        />
      )}

      {/* Lazy-loaded Selective Claude -> AGY MCP Sync Modal */}
      {syncModalOpen && (
        <Suspense fallback={null}>
          <AgyMcpSyncModal
            open={syncModalOpen}
            projectPath={projectPath}
            items={profile.claudeSyncableMcps}
            onClose={() => setSyncModalOpen(false)}
            onSynced={() => loadProfile(true)}
            onToast={onToast}
          />
        </Suspense>
      )}

      {/* Lazy-loaded AGY 3-Tab Skill Discovery & Install Center */}
      {discoveryModalOpen && (
        <Suspense fallback={null}>
          <AgySkillDiscoveryModal
            open={discoveryModalOpen}
            projectPath={projectPath}
            activeGlobalSkillNames={activeGlobalSkillNames}
            projectSkillNames={projectSkillNames}
            onClose={() => setDiscoveryModalOpen(false)}
            onInstalled={() => loadProfile(true)}
            onPreviewExternalSkill={(item) =>
              setSkillDrawerTarget({ kind: "external-skill", skill: item })
            }
            onToast={onToast}
          />
        </Suspense>
      )}

      {/* Reused Claude-grade Right-Side Skill Detail Drawer (Markdown + Security Audit) */}
      <AiDetailDrawer
        target={skillDrawerTarget}
        writeScope="local"
        busy={busy ? "agy" : null}
        onClose={() => setSkillDrawerTarget(null)}
        onToggleAgyExclude={async (skill) => {
          const nextExclude = skill.effectiveMode === "on";
          handleOptimisticPatch((cur) => ({
            ...cur,
            globalSkills: cur.globalSkills.map((s) =>
              s.dirName.toLowerCase() === skill.dirName.toLowerCase()
                ? {
                    ...s,
                    effectiveMode: nextExclude ? "off" : "on",
                    effectiveSource: nextExclude ? "global-excluded" : "global",
                  }
                : s
            ),
          }));
          setBusy(true);
          try {
            const msg = await api.toggleAgyGlobalSkillExclude(skill.dirName, nextExclude);
            onToast(msg, "success");
            setSkillDrawerTarget(null);
            await loadProfile(true);
          } catch (err) {
            onToast(String(err), "error");
            await loadProfile(true);
          } finally {
            setBusy(false);
          }
        }}
        onEnableExternalSkill={async (ext) => {
          setBusy(true);
          try {
            const msg = await api.installLocalSkillForAgy(
              projectPath,
              ext.sourceDir,
              "project",
              true
            );
            onToast(msg, "success");
            setSkillDrawerTarget(null);
            await loadProfile(true);
          } catch (err) {
            onToast(`安装失败: ${String(err)}`, "error");
          } finally {
            setBusy(false);
          }
        }}
        onToast={onToast}
      />

      {/* Rule Markdown Preview Modal */}
      {previewDoc && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
          onClick={() => setPreviewDoc(null)}
        >
          <div
            className="flex max-h-[82vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-4 py-3">
              <span className="truncate font-mono text-xs font-semibold text-[var(--text-primary)]">
                {previewDoc.title}
              </span>
              <button
                type="button"
                onClick={() => setPreviewDoc(null)}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-4 text-xs">
              <MarkdownPreview content={previewDoc.content} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
