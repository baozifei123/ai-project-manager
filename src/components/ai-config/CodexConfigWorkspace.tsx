import {
  ArrowDownToLine,
  Check,
  CheckCircle2,
  ExternalLink,
  FileText,
  Plug,
  Puzzle,
  RefreshCw,
  Save,
  ShieldCheck,
  Sliders,
  Sparkles,
  Terminal,
  Trash2,
  Webhook,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../../api";
import type {
  AgyMcpSyncSelection,
  ProjectCodexProfile,
} from "../../types";
import type { ConfirmState } from "../ConfirmModal";

export function CodexConfigWorkspace({
  projectPath,
  onConfirm,
  onToast,
}: {
  projectPath: string;
  onConfirm: (cfg: ConfirmState) => void;
  onToast: (
    msg: string,
    tone?: "info" | "success" | "error",
    action?: { label: string; onClick: () => void }
  ) => void;
}) {
  const [profile, setProfile] = useState<ProjectCodexProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);

  // Behavior form state
  const [modelDraft, setModelDraft] = useState("");
  const [sandboxDraft, setSandboxDraft] = useState("");
  const [approvalDraft, setApprovalDraft] = useState("");

  // Sync from Claude MCP drawer
  const [scope, setScope] = useState<"project" | "global">("project");
  const [overwrite, setOverwrite] = useState(false);
  const [syncOpen, setSyncOpen] = useState(false);
  const [selectedSyncKeys, setSelectedSyncKeys] = useState<Set<string>>(
    new Set()
  );

  const loadProfile = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      try {
        const p = await api.getProjectCodexProfile(projectPath);
        setProfile(p);
        setModelDraft(p.behavior.model ?? "");
        setSandboxDraft(p.behavior.sandboxMode ?? "");
        setApprovalDraft(p.behavior.approvalPolicy ?? "");
      } catch (err) {
        onToast(`读取 Codex 配置失败: ${String(err)}`, "error");
      } finally {
        setLoading(false);
      }
    },
    [projectPath, onToast]
  );

  useEffect(() => {
    void loadProfile();
  }, [loadProfile]);

  const behaviorDirty = useMemo(() => {
    if (!profile) return false;
    return (
      modelDraft.trim() !== (profile.behavior.model ?? "") ||
      sandboxDraft !== (profile.behavior.sandboxMode ?? "") ||
      approvalDraft !== (profile.behavior.approvalPolicy ?? "")
    );
  }, [profile, modelDraft, sandboxDraft, approvalDraft]);

  const openSyncDrawer = () => {
    if (!profile) return;
    if (!syncOpen) {
      const defaults = new Set<string>();
      for (const m of profile.claudeSyncableMcps) {
        if (!(scope === "global" ? m.existsInAgyGlobal : m.existsInAgyProject)) {
          defaults.add(`${m.sourceScope}::${m.name}`);
        }
      }
      setSelectedSyncKeys(defaults);
    }
    setSyncOpen((v) => !v);
  };

  const handleSaveBehavior = async () => {
    setBusy("behavior");
    try {
      const msg = await api.updateCodexBehavior(
        modelDraft.trim(),
        sandboxDraft,
        approvalDraft
      );
      onToast(msg, "success");
      await loadProfile(true);
    } catch (err) {
      onToast(`保存 Codex 配置失败: ${String(err)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const handleTrustWorkspace = async () => {
    setBusy("trust");
    try {
      const rep = await api.trustCodexDirectories([projectPath]);
      onToast(rep.message, "success");
      await loadProfile(true);
    } catch (err) {
      onToast(`写入 Codex 信任失败: ${String(err)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const handleToggleMcp = async (name: string, nextEnabled: boolean) => {
    setBusy(`mcp:${name}`);
    try {
      const msg = await api.toggleCodexMcpServer(name, nextEnabled, scope === "project" ? projectPath : undefined);
      onToast(msg, "success");
      await loadProfile(true);
    } catch (err) {
      onToast(`切换 MCP 状态失败: ${String(err)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  const handleRemoveMcp = (name: string) => {
    onConfirm({
      title: `从 Codex 移除 MCP「${name}」？`,
      description:
        scope === "project" ? "移除项目配置并恢复全局继承。操作前自动备份。" : "从全局配置移除，影响所有项目。操作前自动备份。",
      confirmLabel: "确认移除",
      danger: true,
      onConfirm: async () => {
        setBusy(`mcp-rm:${name}`);
        try {
          const msg = await api.removeCodexMcpServer(name, scope === "project" ? projectPath : undefined);
          onToast(msg, "success");
          await loadProfile(true);
        } catch (err) {
          onToast(`移除 MCP 失败: ${String(err)}`, "error");
        } finally {
          setBusy(null);
        }
      },
    });
  };

  const handleRunClaudeMcpSync = async (ccName?: string) => {
    if (!profile) return;
    const selections: AgyMcpSyncSelection[] = [];
    for (const m of profile.claudeSyncableMcps) {
      if (selectedSyncKeys.has(`${m.sourceScope}::${m.name}`)) {
        selections.push({ name: m.name, sourceScope: m.sourceScope });
      }
    }
    if (ccName) selections.splice(0, selections.length, { name: ccName, sourceScope: "cc_switch" });
    if (selections.length === 0) {
      onToast("请至少勾选一个要同步的 MCP 服务", "info");
      return;
    }
    setBusy("sync-mcp");
    try {
      const rep = await api.syncSelectedClaudeMcpsToCodex(
        projectPath,
        selections, scope, overwrite
      );
      onToast(rep.message, "success");
      setSyncOpen(false);
      await loadProfile(true);
    } catch (err) {
      onToast(`同步 MCP 到 Codex 失败: ${String(err)}`, "error");
    } finally {
      setBusy(null);
    }
  };

  if (loading && !profile) {
    return (
      <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] py-12 text-center text-xs text-[var(--text-muted)]">
        正在读取 Codex CLI 配置与项目上下文...
      </div>
    );
  }
  if (!profile) return null;

  const { cliStatus, behavior } = profile;

  return (
    <div data-testid="codex-config-workspace" className="space-y-4">
      {/* Status & Trust Overview Card */}
      <section className="rounded-xl border border-amber-500/25 bg-[var(--surface-panel)] p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Terminal className="h-4 w-4 text-amber-500" />
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                Codex CLI 配置工作台
              </h3>
              <span
                className={`rounded-full px-2 py-0.5 font-mono text-[10.5px] font-medium ${
                  cliStatus.available
                    ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                    : "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                }`}
                title={cliStatus.binaryPath ?? "未检测到 codex 命令"}
              >
                {cliStatus.available
                  ? cliStatus.version || "codex 已安装"
                  : "未检测到 codex CLI"}
              </span>
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
                  behavior.isTrustedWorkspace
                    ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                    : "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                }`}
              >
                <ShieldCheck className="h-3 w-3" />
                {behavior.isTrustedWorkspace
                  ? "本项目已在 Codex 信任列表"
                  : "本项目尚未信任"}
              </span>
            </div>
            <p className="font-mono text-[11px] text-[var(--text-muted)]">
              全局配置：{behavior.configTomlPath} · 已信任目录{" "}
              {behavior.trustedProjectCount} 个
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {!behavior.isTrustedWorkspace && (
              <button
                type="button"
                disabled={busy === "trust"}
                onClick={() => void handleTrustWorkspace()}
                className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/12 px-2.5 py-1 text-xs font-medium text-amber-700 transition hover:bg-amber-500/20 disabled:opacity-50 dark:text-amber-300"
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                {busy === "trust" ? "写入中..." : "一键信任此目录"}
              </button>
            )}
            <button
              type="button"
              onClick={() =>
                api
                  .openCodexApp(projectPath)
                  .then((m) => onToast(m, "success"))
                  .catch((e) => onToast(String(e), "error"))
              }
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              Codex App
            </button>
            <button
              type="button"
              onClick={() => void loadProfile()}
              disabled={loading}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] disabled:opacity-50"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
              />
              刷新
            </button>
          </div>
        </div>

        {/* Instruction files pills */}
        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-[var(--border-hairline)] pt-2.5 text-[11px]">
          <span className="inline-flex items-center gap-1 text-[var(--text-muted)]">
            <FileText className="h-3.5 w-3.5" />
            项目指令链：
          </span>
          <span
            className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono ${
              profile.hasAgentsMd
                ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                : "bg-[var(--surface-subtle)] text-[var(--text-muted)]"
            }`}
          >
            AGENTS.md {profile.hasAgentsMd ? <Check className="h-3 w-3" /> : "缺失"}
          </span>
          <span
            className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono ${
              profile.hasClaudeMd
                ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                : "bg-[var(--surface-subtle)] text-[var(--text-muted)]"
            }`}
          >
            CLAUDE.md {profile.hasClaudeMd ? <Check className="h-3 w-3" /> : "无"}
          </span>
          <span
            className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono ${
              profile.hasGlobalAgentsMd
                ? "bg-amber-500/12 text-amber-700 dark:text-amber-300"
                : "bg-[var(--surface-subtle)] text-[var(--text-muted)]"
            }`}
          >
            ~/.codex/AGENTS.md {profile.hasGlobalAgentsMd ? <Check className="h-3 w-3" /> : "无"}
          </span>
        </div>
      </section>

      {/* Collapsible Global config.toml Behavior Editor (keeps focus on current project) */}
      <details className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
        <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2 text-xs [&::-webkit-details-marker]:hidden">
          <div className="flex flex-wrap items-center gap-2">
            <h4 className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
              <Sliders className="h-3.5 w-3.5 text-amber-500" />
              全局默认行为 (~/.codex/config.toml)
            </h4>
            <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
              {[
                modelDraft ? `model=${modelDraft}` : null,
                sandboxDraft ? `sandbox=${sandboxDraft}` : null,
                approvalDraft ? `approval=${approvalDraft}` : null,
              ]
                .filter(Boolean)
                .join(" · ") || "跟随 Codex 默认"}
            </span>
          </div>
          <span className="text-[11px] text-[var(--text-muted)]">点击展开编辑</span>
        </summary>

        <div className="mt-3 space-y-3 border-t border-[var(--border-hairline)] pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[11px] text-[var(--text-muted)]">
              采用 toml_edit 无损编辑，完整保留注释与其它未知字段，每次写入前自动备份 .ai-pm.bak
            </p>
            <button
              type="button"
              disabled={!behaviorDirty || busy === "behavior"}
              onClick={() => void handleSaveBehavior()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-amber-700 disabled:opacity-40"
            >
              <Save className="h-3.5 w-3.5" />
              {busy === "behavior" ? "保存中..." : "无损保存到 config.toml"}
            </button>
          </div>

          <div className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-3">
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                默认模型 (model)
              </label>
              <input
                type="text"
                value={modelDraft}
                onChange={(e) => setModelDraft(e.target.value)}
                placeholder="如 gpt-5.4 / o3（留空即清除）"
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] outline-none focus:border-amber-500"
              />
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                沙箱模式 (sandbox_mode)
              </label>
              <select
                value={sandboxDraft}
                onChange={(e) => setSandboxDraft(e.target.value)}
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-amber-500"
              >
                <option value="">未显式设置（跟随 Codex 默认）</option>
                <option value="read-only">read-only（只读）</option>
                <option value="workspace-write">
                  workspace-write（工作区可写）
                </option>
                <option value="danger-full-access">
                  danger-full-access（完全访问）
                </option>
              </select>
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-medium text-[var(--text-secondary)]">
                审批策略 (approval_policy)
              </label>
              <select
                value={approvalDraft}
                onChange={(e) => setApprovalDraft(e.target.value)}
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-amber-500"
              >
                <option value="">未显式设置（跟随 Codex 默认）</option>
                <option value="on-request">on-request（按需确认）</option>
                <option value="untrusted">untrusted（仅信任命令免确认）</option>
                <option value="on-failure">on-failure（失败时确认）</option>
                <option value="never">never（全自动免确认）</option>
              </select>
            </div>
          </div>
        </div>
      </details>

      {/* MCP Servers Section */}
      <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h4 className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
              <Plug className="h-3.5 w-3.5 text-amber-500" />
              Codex MCP · 项目 {profile.projectMcpServers.length} / 全局 {profile.mcpServers.length}
            </h4>
            <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
              {scope === "project" ? profile.projectConfigPath : profile.behavior.configTomlPath}
            </p>
          </div>
          {profile.claudeSyncableMcps.length > 0 && (
            <button
              type="button"
              onClick={openSyncDrawer}
              className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2.5 py-1 text-xs font-medium text-amber-700 transition hover:bg-amber-500/20 dark:text-amber-300"
            >
              <ArrowDownToLine className="h-3.5 w-3.5" />
              从 Claude 同步 MCP ({profile.claudeSyncableMcps.length})
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs">
          <label>写入范围 <select value={scope} onChange={e => { setScope(e.target.value as typeof scope); setSyncOpen(false); }}>
            <option value="project">仅当前项目</option><option value="global">全局（所有项目）</option>
          </select></label>
          <label><input type="checkbox" checked={overwrite} onChange={e => setOverwrite(e.target.checked)} /> 覆盖同名配置</label>
          <button className="rounded bg-[var(--surface-subtle)] px-2 py-1" title="仅控制项目配置的 Git 排除规则"
            onClick={() => api.setMcpGitExcluded(projectPath, "codex", !profile.projectMcpGitExcluded)
              .then(() => loadProfile(true)).catch(e => onToast(String(e), "error"))}>
            {profile.projectMcpGitExcluded ? "项目已排除 · 解除以共享" : "项目未排除 · 加入本机排除"}
          </button>
        </div>
        {profile.dormantCcSwitchMcps.length > 0 && <details className="text-xs">
          <summary className="cursor-pointer">CC-Switch 休眠库（{profile.dormantCcSwitchMcps.length}）</summary>
          <div className="mt-2 flex max-h-40 flex-wrap gap-2 overflow-auto">
            {profile.dormantCcSwitchMcps.map(m => <button key={m.name} disabled={!!busy || m.transport === "sse"}
              className="rounded border border-[var(--border-hairline)] px-2 py-1 disabled:opacity-50"
              onClick={() => void handleRunClaudeMcpSync(m.name)}>{m.name} · {m.transport === "sse" ? "不支持 SSE" : "启用"}</button>)}
          </div>
        </details>}
        {syncOpen && (
          <div className="mb-3 space-y-2.5 rounded-xl border border-amber-500/30 bg-amber-500/[0.04] p-3 text-xs">
            <div className="flex items-center justify-between">
              <span className="font-medium text-[var(--text-primary)]">
                勾选要同步写入 Codex 的 Claude MCP 服务
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setSyncOpen(false)}
                  className="text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={busy === "sync-mcp" || selectedSyncKeys.size === 0}
                  onClick={() => void handleRunClaudeMcpSync()}
                  className="rounded-md bg-amber-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-amber-700 disabled:opacity-50"
                >
                  {busy === "sync-mcp"
                    ? "同步中..."
                    : `同步已选 (${selectedSyncKeys.size})`}
                </button>
              </div>
            </div>
            <div className="max-h-44 space-y-1 overflow-y-auto pr-1">
              {profile.claudeSyncableMcps.map((m) => {
                const key = `${m.sourceScope}::${m.name}`;
                const checked = selectedSyncKeys.has(key);
                const existsInCodex = scope === "global" ? m.existsInAgyGlobal : m.existsInAgyProject;
                return (
                  <label
                    key={key}
                    className="flex cursor-pointer items-center justify-between gap-2 rounded-lg bg-[var(--surface-panel)] px-2.5 py-1.5"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => {
                          setSelectedSyncKeys((prev) => {
                            const next = new Set(prev);
                            if (next.has(key)) next.delete(key);
                            else next.add(key);
                            return next;
                          });
                        }}
                        className="h-3.5 w-3.5 rounded accent-amber-600"
                      />
                      <span className="font-medium text-[var(--text-primary)]">
                        {m.name}
                      </span>
                      <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                        {m.transport}
                      </span>
                      <span className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                        {m.targetSummary}
                      </span>
                    </div>
                    {existsInCodex && (
                      <span className="shrink-0 rounded-full bg-emerald-500/12 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-300">
                        Codex 已有
                      </span>
                    )}
                  </label>
                );
              })}
            </div>
          </div>
        )}

        {(scope === "project" ? [
          { label: "项目专属与覆写", items: profile.projectMcpServers, inherited: false },
          { label: "继承自全局（启停只影响本项目）", items: profile.mcpServers.filter(s => !profile.projectMcpServers.some(p => p.name === s.name)), inherited: true },
        ] : [{ label: "全局 MCP", items: profile.mcpServers, inherited: false }]).map(({ label, items, inherited }) =>
          <div key={label} className="space-y-2">
          <h4 className="text-xs font-semibold">{label}</h4>
          {items.length === 0 ? (
          <div className="rounded-lg border border-dashed border-[var(--border-hairline)] py-6 text-center text-xs text-[var(--text-muted)]">
            暂无配置
          </div>
        ) : (
          <div className="divide-y divide-[var(--border-hairline)] overflow-hidden rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]">
            {items.map((s) => (
              <div
                key={s.name}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span
                      className={`font-semibold ${
                        s.enabled
                          ? "text-[var(--text-primary)]"
                          : "text-[var(--text-muted)] line-through"
                      }`}
                    >
                      {s.name}
                    </span>
                    <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                      {s.transport}
                    </span>
                    {s.hasSecrets && (
                      <span className="rounded bg-amber-500/12 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
                        含环境变量/密钥
                      </span>
                    )}
                  </div>
                  <p
                    className="mt-0.5 truncate font-mono text-[10.5px] text-[var(--text-muted)]"
                    title={s.targetSummary}
                  >
                    {s.targetSummary}
                  </p>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    disabled={busy === `mcp:${s.name}`}
                    onClick={() => void handleToggleMcp(s.name, !s.enabled)}
                    className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition ${
                      s.enabled
                        ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                        : "border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {s.enabled ? "已启用" : "已禁用"}
                  </button>
                  {!inherited && <button
                    type="button"
                    disabled={busy === `mcp-rm:${s.name}`}
                    onClick={() => handleRemoveMcp(s.name)}
                    className="rounded-md p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-600"
                    title="从 Codex config.toml 移除"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>}
                </div>
              </div>
            ))}
          </div>
        )}
        </div>)}
      </section>

      {/* Skills, Hooks & Plugins Summary */}
      <section className="grid grid-cols-1 gap-3 lg:grid-cols-2">
        <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
          <h4 className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
            <Sparkles className="h-3.5 w-3.5 text-amber-500" />
            Skills（项目 {profile.projectSkills.length} · 全局{" "}
            {profile.globalSkills.length}）
          </h4>
          <p className="mb-2 text-[11px] text-[var(--text-muted)]">
            Codex 自动读取项目 .agents/skills 与全局 ~/.codex/skills、~/.agents/skills
          </p>
          {profile.projectSkills.length === 0 &&
          profile.globalSkills.length === 0 ? (
            <div className="py-4 text-center text-[11px] text-[var(--text-muted)]">
              暂未发现 Codex 可用 Skill
            </div>
          ) : (
            <div className="max-h-48 space-y-1 overflow-y-auto pr-1 text-xs">
              {[...profile.projectSkills, ...profile.globalSkills].map((sk) => (
                <div
                  key={`${sk.scope}:${sk.entryPath}`}
                  className="flex items-center justify-between gap-2 rounded-lg bg-[var(--surface-base)] px-2.5 py-1.5"
                >
                  <div className="min-w-0">
                    <span className="font-medium text-[var(--text-primary)]">
                      {sk.name}
                    </span>
                    {sk.description && (
                      <p className="truncate text-[10.5px] text-[var(--text-muted)]">
                        {sk.description}
                      </p>
                    )}
                  </div>
                  <span className="shrink-0 rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                    {sk.scope}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
          <div className="mb-2 flex items-center justify-between">
            <h4 className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
              <Puzzle className="h-3.5 w-3.5 text-amber-500" />
              插件 ({profile.plugins.length}) &amp; Hooks
            </h4>
            <span className="inline-flex items-center gap-1 rounded-full bg-[var(--surface-subtle)] px-2 py-0.5 text-[10.5px] text-[var(--text-muted)]">
              <Webhook className="h-3 w-3" />
              Hooks：{profile.hooksCount} 条
            </span>
          </div>

          {profile.plugins.length === 0 ? (
            <div className="py-4 text-center text-[11px] text-[var(--text-muted)]">
              ~/.codex/config.toml 中暂无 [plugins.*] 配置
            </div>
          ) : (
            <div className="max-h-48 space-y-1 overflow-y-auto pr-1 text-xs">
              {profile.plugins.map((pl) => (
                <div
                  key={pl.id}
                  className="flex items-center justify-between gap-2 rounded-lg bg-[var(--surface-base)] px-2.5 py-1.5"
                >
                  <div className="min-w-0 truncate">
                    <span className="font-mono font-medium text-[var(--text-primary)]">
                      {pl.id}
                    </span>
                    {pl.marketplace && (
                      <span className="ml-1.5 text-[10.5px] text-[var(--text-muted)]">
                        @{pl.marketplace}
                      </span>
                    )}
                  </div>
                  <span
                    className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium ${
                      pl.enabled
                        ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                        : "bg-[var(--surface-subtle)] text-[var(--text-muted)]"
                    }`}
                  >
                    {pl.enabled && <CheckCircle2 className="h-2.5 w-2.5" />}
                    {pl.enabled ? "已启用" : "已禁用"}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
