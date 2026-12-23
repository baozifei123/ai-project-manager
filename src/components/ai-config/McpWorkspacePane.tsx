import {
  CheckCircle2,
  Code2,
  Copy,
  Download,
  HelpCircle,
  Lock,
  Plus,
  Power,
  Search,
  Settings2,
  Sparkles,
  Trash2,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, copyTextToClipboard } from "../../api";
import {
  MCP_GROUP_LABELS,
  formatEstTokens,
  groupAndFilterMcps,
} from "../../lib/aiConfigUtils";
import type { McpServerView, ProjectAiProfile } from "../../types";
import type { ConfirmState } from "../ConfirmModal";
import { ContextMenu, useContextMenu, type ContextMenuEntry } from "../ContextMenu";

// Form drafts may contain local details; keep strictly in memory, never storage.
type McpDraft = {
  show: boolean;
  name: string;
  transport: "stdio" | "http" | "sse";
  command: string;
  args: string;
  url: string;
};
const mcpDrafts = new Map<string, McpDraft>();

const GROUP_ORDER = ["qcc", "finance", "general"] as const;

export function McpWorkspacePane({
  projectId,
  projectPath,
  config,
  writeScope,
  savingMcp,
  onToggleSingleGlobalMcp,
  onSetGroupGlobalMcp,
  onToggleProjectMcp,
  onReloadProfile,
  onConfirm,
  onToast,
}: {
  projectId: string;
  projectPath: string;
  config: ProjectAiProfile;
  writeScope: "local" | "shared";
  savingMcp: boolean;
  onToggleSingleGlobalMcp: (srv: McpServerView) => void;
  onSetGroupGlobalMcp: (groupKey: string, enable: boolean) => void;
  onToggleProjectMcp: (srv: McpServerView) => void;
  onReloadProfile: () => Promise<void>;
  onConfirm: (cfg: ConfirmState) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [subView, setSubView] = useState<"active" | "dormant">("active");
  const [search, setSearch] = useState("");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const mcpCtxMenu = useContextMenu<McpServerView>();
  const [showAddMcp, setShowAddMcp] = useState(
    () => mcpDrafts.get(projectId)?.show ?? false
  );
  const [mcpName, setMcpName] = useState(() => mcpDrafts.get(projectId)?.name ?? "");
  const [mcpTransport, setMcpTransport] = useState<"stdio" | "http" | "sse">(
    () => mcpDrafts.get(projectId)?.transport ?? "stdio"
  );
  const [mcpCommand, setMcpCommand] = useState(
    () => mcpDrafts.get(projectId)?.command ?? ""
  );
  const [mcpArgs, setMcpArgs] = useState(() => mcpDrafts.get(projectId)?.args ?? "");
  const [mcpUrl, setMcpUrl] = useState(() => mcpDrafts.get(projectId)?.url ?? "");
  const draftRef = useRef<McpDraft>({
    show: showAddMcp,
    name: mcpName,
    transport: mcpTransport,
    command: mcpCommand,
    args: mcpArgs,
    url: mcpUrl,
  });
  draftRef.current = {
    show: showAddMcp,
    name: mcpName,
    transport: mcpTransport,
    command: mcpCommand,
    args: mcpArgs,
    url: mcpUrl,
  };
  useEffect(
    () => () => {
      mcpDrafts.set(projectId, draftRef.current);
    },
    [projectId]
  );

  const localMcps = config.localProjectMcps ?? [];
  const dormantMcps = config.dormantMcps ?? [];
  const enabledGlobalCount = config.globalMcps.filter((m) => m.enabled).length;
  const activeCount =
    enabledGlobalCount +
    localMcps.filter((m) => m.enabled).length +
    config.projectMcps.filter((m) => m.enabled).length;

  const q = search.trim().toLowerCase();

  const filteredLocalMcps = useMemo(
    () =>
      q
        ? localMcps.filter(
            (m) =>
              m.name.toLowerCase().includes(q) ||
              m.targetSummary.toLowerCase().includes(q)
          )
        : localMcps,
    [localMcps, q]
  );

  const filteredProjectMcps = useMemo(
    () =>
      q
        ? config.projectMcps.filter(
            (m) =>
              m.name.toLowerCase().includes(q) ||
              m.targetSummary.toLowerCase().includes(q)
          )
        : config.projectMcps,
    [config.projectMcps, q]
  );

  const groupedGlobal = useMemo(
    () => groupAndFilterMcps(config.globalMcps, search),
    [config.globalMcps, search]
  );

  const groupedDormant = useMemo(
    () => groupAndFilterMcps(dormantMcps, search),
    [dormantMcps, search]
  );

  const handleEnableDormant = async (names: string[], label: string) => {
    if (names.length === 0) return;
    setBusyKey(`enable:${label}`);
    try {
      const msg = await api.enableDormantMcpsForProject(projectId, names, writeScope);
      await onReloadProfile();
      onToast(msg, "success");
    } catch (err) {
      onToast(`启用失败: ${String(err)}`, "error");
    } finally {
      setBusyKey(null);
    }
  };

  const handleRemoveLocal = async (names: string[], label: string) => {
    if (names.length === 0) return;
    setBusyKey(`remove:${label}`);
    try {
      const msg = await api.removeLocalProjectMcps(projectId, names);
      await onReloadProfile();
      onToast(msg, "info");
    } catch (err) {
      onToast(`移除失败: ${String(err)}`, "error");
    } finally {
      setBusyKey(null);
    }
  };

  const handleAddProjectMcp = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const args = mcpArgs.trim().split(/\s+/).filter(Boolean);
      const msg = await api.upsertProjectMcpServer(projectId, {
        name: mcpName.trim(),
        transport: mcpTransport,
        command: mcpTransport === "stdio" ? mcpCommand.trim() : undefined,
        args: mcpTransport === "stdio" ? args : undefined,
        url: mcpTransport !== "stdio" ? mcpUrl.trim() : undefined,
      });
      setMcpName("");
      setMcpCommand("");
      setMcpArgs("");
      setMcpUrl("");
      setShowAddMcp(false);
      mcpDrafts.delete(projectId);
      await onReloadProfile();
      onToast(msg, "success");
    } catch (err) {
      onToast(`添加失败: ${String(err)}`, "error");
    }
  };

  const renderMcpRow = (
    srv: McpServerView,
    rightAction: React.ReactNode,
    prefix?: React.ReactNode
  ) => (
    <div
      key={`${srv.scope}:${srv.name}`}
      onContextMenu={(e) => mcpCtxMenu.open(e, srv)}
      className={`flex items-center justify-between gap-3 px-4 py-2 text-xs transition hover:bg-[var(--surface-base)] ${
        srv.scope !== "dormant" && !srv.enabled ? "opacity-60" : ""
      }`}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        {prefix}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate font-mono text-[12.5px] font-medium text-[var(--text-primary)]">
              {srv.name}
            </span>
            <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
              {srv.transport}
            </span>
            {srv.hasCredentials && (
              <span
                title="含 API 密钥/Token：仅安全写入本机 ~/.claude.json，绝不写入项目 .mcp.json"
                className="inline-flex items-center gap-0.5 text-[10px] text-amber-600 dark:text-amber-400"
              >
                <Lock className="h-2.5 w-2.5" />
                仅本机
              </span>
            )}
          </div>
          <p className="truncate font-mono text-[11px] text-[var(--text-muted)]">
            {srv.targetSummary}
          </p>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-3">
        {srv.estimatedAlwaysOnTokens ? (
          <span className="font-mono text-[11px] text-[var(--text-muted)]">
            ~{formatEstTokens(srv.estimatedAlwaysOnTokens)}
          </span>
        ) : null}
        {rightAction}
      </div>
    </div>
  );

  return (
    <div className="space-y-3" data-testid="ai-pane-mcp">
      {/* Unified 2-segment toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-lg bg-[var(--surface-base)] p-0.5 text-xs">
          <button
            type="button"
            data-testid="mcp-subtab-active"
            onClick={() => setSubView("active")}
            className={`rounded-md px-3 py-1 font-medium transition ${
              subView === "active"
                ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            当前项目 MCP
            <span className="ml-1.5 font-mono text-[11px] text-[var(--text-muted)]">
              {activeCount}
            </span>
          </button>
          <button
            type="button"
            data-testid="mcp-subtab-dormant"
            onClick={() => setSubView("dormant")}
            className={`rounded-md px-3 py-1 font-medium transition ${
              subView === "dormant"
                ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            }`}
          >
            未全局启用
            <span className="ml-1.5 font-mono text-[11px] text-[var(--text-muted)]">
              {dormantMcps.length}
            </span>
          </button>
        </div>

        <div className="flex items-center gap-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={subView === "dormant" ? "搜索 QCC 等休眠 MCP..." : "筛选 MCP..."}
              className="w-48 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] py-1 pl-8 pr-2.5 text-xs text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            />
          </div>
          {subView === "active" && (
            <button
              type="button"
              onClick={() => setShowAddMcp((v) => !v)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
            >
              <Plus className="h-3.5 w-3.5" />
              新增 .mcp.json
            </button>
          )}
        </div>
      </div>

      {/* Add .mcp.json form */}
      {showAddMcp && subView === "active" && (
        <form
          onSubmit={handleAddProjectMcp}
          className="space-y-2 rounded-xl border border-[var(--accent-border)] bg-[var(--surface-panel)] p-3.5 text-xs"
        >
          <div className="flex gap-2">
            <input
              required
              value={mcpName}
              onChange={(e) => setMcpName(e.target.value)}
              placeholder="服务名（如 postgres）"
              className="flex-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 focus:border-[var(--accent)] focus:outline-none"
            />
            <select
              value={mcpTransport}
              onChange={(e) => setMcpTransport(e.target.value as "stdio" | "http" | "sse")}
              className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1"
            >
              <option value="stdio">stdio</option>
              <option value="http">http</option>
              <option value="sse">sse</option>
            </select>
          </div>
          {mcpTransport === "stdio" ? (
            <div className="grid grid-cols-2 gap-2">
              <input
                required
                value={mcpCommand}
                onChange={(e) => setMcpCommand(e.target.value)}
                placeholder="命令（如 npx / uvx）"
                className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 font-mono"
              />
              <input
                value={mcpArgs}
                onChange={(e) => setMcpArgs(e.target.value)}
                placeholder="参数（空格分隔）"
                className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 font-mono"
              />
            </div>
          ) : (
            <input
              required
              value={mcpUrl}
              onChange={(e) => setMcpUrl(e.target.value)}
              placeholder="服务 URL（如 http://localhost:8080/mcp）"
              className="w-full rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 font-mono"
            />
          )}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowAddMcp(false)}
              className="rounded px-2.5 py-1 text-[var(--text-muted)]"
            >
              取消
            </button>
            <button
              type="submit"
              className="rounded-md bg-[var(--accent-solid)] px-3 py-1 font-medium text-white hover:bg-[var(--accent-solid-hover)]"
            >
              写入 .mcp.json
            </button>
          </div>
        </form>
      )}

      {/* ---------------- Sub-view 1: Active Project MCPs ---------------- */}
      {subView === "active" && (
        <div className="space-y-4">
          {/* Local single-project MCPs (from ~/.claude.json projects[path].mcpServers) */}
          {filteredLocalMcps.length > 0 && (
            <div className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
              <div className="flex items-center justify-between border-b border-[var(--border-hairline)] bg-[var(--surface-base)]/60 px-4 py-2 text-xs">
                <div className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                  本项目单独开启（本机 ~/.claude.json）
                  <span className="font-mono text-[11px] font-normal text-[var(--text-muted)]">
                    {filteredLocalMcps.length}
                  </span>
                </div>
                <button
                  type="button"
                  disabled={busyKey !== null}
                  onClick={() =>
                    handleRemoveLocal(
                      filteredLocalMcps.map((m) => m.name),
                      "all-local"
                    )
                  }
                  className="text-[11px] text-rose-600 hover:underline disabled:opacity-40 dark:text-rose-400"
                >
                  全部移出本项目
                </button>
              </div>
              <div className="divide-y divide-[var(--border-hairline)]">
                {filteredLocalMcps.map((srv) =>
                  renderMcpRow(
                    srv,
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={savingMcp}
                        onClick={() => onToggleSingleGlobalMcp(srv)}
                        aria-pressed={srv.enabled}
                        title={srv.enabled ? "临时禁用该本机 MCP" : "重新启用该本机 MCP"}
                        className={`relative h-4.5 w-8 rounded-full transition disabled:opacity-40 ${
                          srv.enabled ? "bg-emerald-500" : "bg-[var(--border-strong)]"
                        }`}
                      >
                        <span
                          className={`absolute top-0.5 h-3.5 w-3.5 rounded-full bg-white shadow transition-all ${
                            srv.enabled ? "left-4" : "left-0.5"
                          }`}
                        />
                      </button>
                      <button
                        type="button"
                        disabled={busyKey !== null}
                        onClick={() => handleRemoveLocal([srv.name], srv.name)}
                        title="移出当前项目（不会影响 cc-switch 备份）"
                        className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  )
                )}
              </div>
            </div>
          )}

          {/* Project .mcp.json */}
          {filteredProjectMcps.length > 0 && (
            <div className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
              <div className="border-b border-[var(--border-hairline)] bg-[var(--surface-base)]/60 px-4 py-2 text-xs font-semibold text-[var(--text-primary)]">
                项目共享 .mcp.json
                <span className="ml-1.5 font-mono text-[11px] font-normal text-[var(--text-muted)]">
                  {filteredProjectMcps.length}
                </span>
              </div>
              <div className="divide-y divide-[var(--border-hairline)]">
                {filteredProjectMcps.map((srv) =>
                  renderMcpRow(
                    srv,
                    <button
                      type="button"
                      onClick={() =>
                        onConfirm({
                          title: `从 .mcp.json 移除「${srv.name}」`,
                          description: `将从 ${projectPath}\\.mcp.json 删除该 MCP 定义。`,
                          confirmLabel: "移除",
                          danger: true,
                          onConfirm: async () => {
                            const msg = await api.removeProjectMcpServer(projectId, srv.name);
                            await onReloadProfile();
                            onToast(msg, "info");
                          },
                        })
                      }
                      className="rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>,
                    <input
                      type="checkbox"
                      checked={srv.enabled}
                      onChange={() => onToggleProjectMcp(srv)}
                      className="rounded accent-emerald-600"
                    />
                  )
                )}
              </div>
            </div>
          )}

          {/* Global MCPs grouped */}
          {!config.claudeJsonExists || config.globalMcps.length === 0 ? (
            <p className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] py-8 text-center text-xs text-[var(--text-muted)]">
              未检测到全局启用的 MCP（可切到「未全局启用」从 cc-switch 按需开启）
            </p>
          ) : (
            GROUP_ORDER.map((groupKey) => {
              const list = groupedGlobal[groupKey] ?? [];
              if (list.length === 0) return null;
              const enabledInGroup = list.filter((m) => m.enabled).length;
              const meta = MCP_GROUP_LABELS[groupKey];
              return (
                <div
                  key={groupKey}
                  className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--surface-base)]/60 px-4 py-2 text-xs">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-[var(--text-primary)]">
                        {meta.label}
                      </span>
                      <span className="font-mono text-[11px] text-[var(--text-muted)]">
                        {enabledInGroup}/{list.length}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 text-[11px]">
                      <button
                        type="button"
                        disabled={savingMcp || enabledInGroup === list.length}
                        onClick={() => onSetGroupGlobalMcp(groupKey, true)}
                        className="text-emerald-600 hover:underline disabled:opacity-35 dark:text-emerald-400"
                      >
                        整组启用
                      </button>
                      <button
                        type="button"
                        disabled={savingMcp || enabledInGroup === 0}
                        onClick={() => onSetGroupGlobalMcp(groupKey, false)}
                        className="text-amber-600 hover:underline disabled:opacity-35 dark:text-amber-400"
                      >
                        整组禁用
                      </button>
                    </div>
                  </div>
                  <div className="divide-y divide-[var(--border-hairline)]">
                    {list.map((srv) =>
                      renderMcpRow(
                        srv,
                        <button
                          type="button"
                          disabled={savingMcp}
                          onClick={() => onToggleSingleGlobalMcp(srv)}
                          aria-pressed={srv.enabled}
                          className={`relative h-4.5 w-8 rounded-full transition disabled:opacity-40 ${
                            srv.enabled ? "bg-emerald-500" : "bg-[var(--border-strong)]"
                          }`}
                        >
                          <span
                            className={`absolute top-0.5 h-3.5 w-3.5 rounded-full bg-white shadow transition-all ${
                              srv.enabled ? "left-4" : "left-0.5"
                            }`}
                          />
                        </button>
                      )
                    )}
                  </div>
                </div>
              );
            })
          )}

          {/* Compact settings quick-open footer */}
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-[var(--surface-panel)] px-3.5 py-2 text-[11px] text-[var(--text-muted)]">
            <span className="inline-flex items-center gap-1.5">
              <Settings2 className="h-3.5 w-3.5" />
              项目配置文件
            </span>
            <div className="flex flex-wrap items-center gap-3">
              {[config.sharedSettings, config.localSettings].map((sf) => (
                <div key={sf.relativePath} className="inline-flex items-center gap-1.5">
                  <span className="font-mono text-[var(--text-secondary)]">
                    {sf.relativePath}
                  </span>
                  {sf.exists ? (
                    <button
                      type="button"
                      onClick={() =>
                        api
                          .openInEditor(sf.fullPath)
                          .catch((e) => onToast(String(e), "error"))
                      }
                      className="inline-flex items-center gap-0.5 text-[var(--accent)] hover:underline"
                    >
                      <Code2 className="h-3 w-3" />
                      打开
                    </button>
                  ) : (
                    <span className="opacity-65">未创建</span>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* ---------------- Sub-view 2: Dormant MCPs from cc-switch.db ---------------- */}
      {subView === "dormant" && (
        <div className="space-y-3" data-testid="mcp-dormant-list">
          <div className="flex items-center justify-between gap-2 rounded-lg bg-[var(--surface-panel)] px-3.5 py-2 text-[11.5px] text-[var(--text-muted)]">
            <span className="flex items-center gap-1.5">
              <HelpCircle className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
              以下 MCP 已安装在 <code className="font-mono">cc-switch</code> 中但全局未启动；开启后将安全写入当前项目的本机作用域，不影响全局与其他项目。
            </span>
          </div>

          {dormantMcps.length === 0 ? (
            <p className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] py-10 text-center text-xs text-[var(--text-muted)]">
              未发现全局未启动的 MCP（所有 cc-switch 中的 MCP 均已在全局开启，或本机未安装 cc-switch）
            </p>
          ) : (
            GROUP_ORDER.map((groupKey) => {
              const list = groupedDormant[groupKey] ?? [];
              if (list.length === 0) return null;
              const notEnabledHere = list.filter((m) => !m.enabled);
              const enabledHere = list.filter((m) => m.enabled);
              const meta = MCP_GROUP_LABELS[groupKey];
              return (
                <div
                  key={`dormant:${groupKey}`}
                  className="overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--surface-base)]/60 px-4 py-2 text-xs">
                    <div className="flex items-center gap-2">
                      <span className="font-semibold text-[var(--text-primary)]">
                        {meta.label}
                      </span>
                      <span className="font-mono text-[11px] text-[var(--text-muted)]">
                        本项目已开 {enabledHere.length}/{list.length}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 text-[11px]">
                      {notEnabledHere.length > 0 && (
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          onClick={() =>
                            handleEnableDormant(
                              notEnabledHere.map((m) => m.name),
                              `group:${groupKey}`
                            )
                          }
                          className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-solid)] px-2 py-0.5 font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-40"
                        >
                          <Download className="h-3 w-3" />
                          整组仅本项目开启（{notEnabledHere.length}）
                        </button>
                      )}
                      {enabledHere.length > 0 && (
                        <button
                          type="button"
                          disabled={busyKey !== null}
                          onClick={() =>
                            handleRemoveLocal(
                              enabledHere.map((m) => m.name),
                              `rm-group:${groupKey}`
                            )
                          }
                          className="text-rose-600 hover:underline disabled:opacity-40 dark:text-rose-400"
                        >
                          整组移出
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="divide-y divide-[var(--border-hairline)]">
                    {list.map((srv) =>
                      renderMcpRow(
                        srv,
                        srv.enabled ? (
                          <div className="flex items-center gap-2">
                            <span className="inline-flex items-center gap-1 text-[11px] text-emerald-600 dark:text-emerald-400">
                              <CheckCircle2 className="h-3.5 w-3.5" />
                              本项目已开
                            </span>
                            <button
                              type="button"
                              disabled={busyKey !== null}
                              onClick={() => handleRemoveLocal([srv.name], srv.name)}
                              className="text-[11px] text-[var(--text-muted)] hover:text-rose-500"
                            >
                              移出
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            disabled={busyKey !== null}
                            onClick={() => handleEnableDormant([srv.name], srv.name)}
                            className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)] disabled:opacity-40"
                          >
                            <Download className="h-3 w-3" />
                            仅本项目开启
                          </button>
                        )
                      )
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      {mcpCtxMenu.state && (() => {
        const srv = mcpCtxMenu.state.data;
        const isSse = srv.transport.toLowerCase() === "sse";
        const agySourceScope =
          srv.scope === "project"
            ? "project_mcp_json"
            : srv.scope === "local"
            ? "project_local"
            : "global";
        const menuItems: ContextMenuEntry[] = [
          {
            type: "header",
            label: srv.name,
            badge: srv.transport,
          },
          { type: "separator" },
        ];

        if (srv.scope === "dormant") {
          const alreadyLocal = localMcps.some((m) => m.name === srv.name);
          menuItems.push(
            alreadyLocal
              ? {
                  type: "item",
                  id: "mcp-remove-local",
                  label: "从本项目移除",
                  icon: <Trash2 className="h-3.5 w-3.5" />,
                  tone: "danger",
                  onSelect: () => void handleRemoveLocal([srv.name], srv.name),
                }
              : {
                  type: "item",
                  id: "mcp-enable-dormant",
                  label: "仅本项目开启",
                  icon: <Download className="h-3.5 w-3.5" />,
                  tone: "accent",
                  onSelect: () => void handleEnableDormant([srv.name], srv.name),
                }
          );
        } else if (srv.scope === "project") {
          menuItems.push({
            type: "item",
            id: "mcp-toggle-project",
            label: srv.enabled ? "禁用此项目 MCP" : "启用此项目 MCP",
            icon: <Power className="h-3.5 w-3.5" />,
            tone: srv.enabled ? "warning" : "accent",
            onSelect: () => onToggleProjectMcp(srv),
          });
        } else {
          menuItems.push({
            type: "item",
            id: "mcp-toggle-global",
            label: srv.enabled ? "在当前项目禁用" : "在当前项目启用",
            icon: <Power className="h-3.5 w-3.5" />,
            tone: srv.enabled ? "warning" : "accent",
            onSelect: () => onToggleSingleGlobalMcp(srv),
          });
        }

        if (srv.scope !== "dormant") {
          menuItems.push({
            type: "item",
            id: "mcp-sync-agy",
            label: isSse ? "同步到 Antigravity（不支持 SSE）" : "同步到 Antigravity（项目插件）",
            icon: <Sparkles className="h-3.5 w-3.5" />,
            tone: "indigo",
            disabled: isSse,
            onSelect: async () => {
              try {
                const rep = await api.syncSelectedClaudeMcpsToAgy(
                  projectPath,
                  "project",
                  [{ name: srv.name, sourceScope: agySourceScope }]
                );
                onToast(rep.message, rep.syncedCount > 0 ? "success" : "info");
              } catch (err) {
                onToast(`同步到 Antigravity 失败: ${String(err)}`, "error");
              }
            },
          });
        }

        menuItems.push(
          { type: "separator" },
          {
            type: "item",
            id: "mcp-open-config",
            label:
              srv.scope === "project"
                ? "在编辑器打开 .mcp.json"
                : "在编辑器打开项目配置目录",
            icon: <Code2 className="h-3.5 w-3.5" />,
            onSelect: () => {
              const targetPath =
                srv.scope === "project"
                  ? `${projectPath}\\.mcp.json`
                  : config.localSettings.fullPath || config.sharedSettings.fullPath || projectPath;
              api
                .openInEditor(targetPath)
                .catch((err) => onToast(`打开配置失败: ${String(err)}`, "error"));
            },
          },
          {
            type: "item",
            id: "mcp-copy-name",
            label: "复制服务名称",
            icon: <Copy className="h-3.5 w-3.5" />,
            onSelect: () => {
              copyTextToClipboard(srv.name)
                .then(() => onToast(`已复制「${srv.name}」`, "success"))
                .catch((err) => onToast(String(err), "error"));
            },
          }
        );

        return (
          <ContextMenu
            x={mcpCtxMenu.state.x}
            y={mcpCtxMenu.state.y}
            items={menuItems}
            onClose={mcpCtxMenu.close}
          />
        );
      })()}
    </div>
  );
}
