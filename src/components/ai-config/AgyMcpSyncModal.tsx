import {
  AlertTriangle,
  CheckCircle2,
  Lock,
  Plug,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { useMemo, useState } from "react";
import { api } from "../../api";
import type { AgyMcpSyncSelection, AgySyncableClaudeMcp } from "../../types";

const SOURCE_LABELS: Record<string, { label: string; desc: string; badge: string }> = {
  project_mcp_json: {
    label: "项目共享 (.mcp.json)",
    desc: "位于项目根目录 .mcp.json",
    badge: "bg-[var(--accent-soft)] text-[var(--accent)]",
  },
  project_local: {
    label: "项目本机 (~/.claude.json)",
    desc: "Claude 仅本机生效的项目专属 MCP",
    badge: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
  },
  global: {
    label: "Claude 全局 (~/.claude.json)",
    desc: "Claude 全局级 MCP 服务",
    badge: "bg-zinc-500/15 text-zinc-600 dark:text-zinc-300",
  },
};

export function AgyMcpSyncModal({
  open,
  projectPath,
  items,
  onClose,
  onSynced,
  onToast,
}: {
  open: boolean;
  projectPath: string;
  items: AgySyncableClaudeMcp[];
  onClose: () => void;
  onSynced: () => Promise<void>;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [targetScope, setTargetScope] = useState<"project" | "global">("project");
  const [overwriteExisting, setOverwriteExisting] = useState(false);
  const [search, setSearch] = useState("");
  const [sourceFilter, setSourceFilter] = useState<string>("all");
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => {
    const init = new Set<string>();
    for (const it of items) {
      if (it.supportedByAgy && it.sourceScope !== "global" && !it.existsInAgyProject) {
        init.add(`${it.sourceScope}::${it.name}`);
      }
    }
    return init;
  });
  const [syncing, setSyncing] = useState(false);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return items.filter((it) => {
      if (sourceFilter !== "all" && it.sourceScope !== sourceFilter) return false;
      if (!q) return true;
      return (
        it.name.toLowerCase().includes(q) ||
        it.targetSummary.toLowerCase().includes(q) ||
        it.transport.toLowerCase().includes(q)
      );
    });
  }, [items, search, sourceFilter]);

  const selectableFiltered = useMemo(
    () =>
      filtered.filter((it) => {
        if (!it.supportedByAgy) return false;
        const existsInTarget =
          targetScope === "project" ? it.existsInAgyProject : it.existsInAgyGlobal;
        return overwriteExisting || !existsInTarget;
      }),
    [filtered, targetScope, overwriteExisting]
  );

  const selectedItems = useMemo(() => {
    const map = new Map(items.map((it) => [`${it.sourceScope}::${it.name}`, it]));
    const out: AgySyncableClaudeMcp[] = [];
    for (const k of selectedKeys) {
      const it = map.get(k);
      if (it && it.supportedByAgy) out.push(it);
    }
    return out;
  }, [items, selectedKeys]);

  const hasSelectedSecrets = useMemo(
    () => targetScope === "project" && selectedItems.some((it) => it.hasSecrets),
    [targetScope, selectedItems]
  );

  if (!open) return null;

  const toggleOne = (key: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleSelectAllVisible = () => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      const allSelected =
        selectableFiltered.length > 0 &&
        selectableFiltered.every((it) => next.has(`${it.sourceScope}::${it.name}`));
      if (allSelected) {
        for (const it of selectableFiltered) next.delete(`${it.sourceScope}::${it.name}`);
      } else {
        for (const it of selectableFiltered) next.add(`${it.sourceScope}::${it.name}`);
      }
      return next;
    });
  };

  const handleSync = async () => {
    const selections: AgyMcpSyncSelection[] = selectedItems.map((it) => ({
      name: it.name,
      sourceScope: it.sourceScope,
    }));
    if (selections.length === 0) {
      onToast("请至少勾选 1 个兼容的 MCP 服务", "info");
      return;
    }
    setSyncing(true);
    try {
      const rep = await api.syncSelectedClaudeMcpsToAgy(
        projectPath,
        targetScope,
        selections,
        overwriteExisting
      );
      onToast(rep.message, rep.syncedCount > 0 ? "success" : "info");
      await onSynced();
      onClose();
    } catch (err) {
      onToast(`同步 MCP 失败: ${String(err)}`, "error");
    } finally {
      setSyncing(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        className="flex max-h-[84vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Plug className="h-4 w-4 text-[var(--accent)]" />
            <div>
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                从 Claude Code 选择性同步 MCP 到 Antigravity
              </h3>
              <p className="text-[11px] text-[var(--text-muted)]">
                自动汇总 Claude 项目共享 (.mcp.json)、项目本机与全局 MCP，并拦截 AGY 不支持的旧版 SSE 协议
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Target selector */}
        <div className="space-y-2.5 border-b border-[var(--border-hairline)] bg-[var(--surface-base)]/60 px-5 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-[var(--text-secondary)]">同步写入目标：</span>
            <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setTargetScope("project")}
                className={`rounded-md px-2.5 py-1 font-medium transition ${
                  targetScope === "project"
                    ? "bg-[var(--accent-solid)] text-white"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                项目插件包 (.agents/plugins/project-mcps)
              </button>
              <button
                type="button"
                onClick={() => setTargetScope("global")}
                className={`rounded-md px-2.5 py-1 font-medium transition ${
                  targetScope === "global"
                    ? "bg-[var(--accent-solid)] text-white"
                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                }`}
              >
                全局 (~/.gemini/config/mcp_config.json)
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索 MCP 名称或命令/地址..."
                className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] py-1.5 pr-3 pl-8 text-xs text-[var(--text-primary)]"
              />
            </div>
            <div className="inline-flex items-center gap-1 text-[11px]">
              {(
                [
                  ["all", "全部"],
                  ["project_mcp_json", ".mcp.json"],
                  ["project_local", "项目本机"],
                  ["global", "全局"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setSourceFilter(id)}
                  className={`rounded-md px-2 py-1 font-medium transition ${
                    sourceFilter === id
                      ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                      : "text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={handleSelectAllVisible}
                className="font-medium text-[var(--accent)] hover:underline"
              >
                全选 / 取消当前可见可同步项 ({selectableFiltered.length})
              </button>
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  checked={overwriteExisting}
                  onChange={(e) => setOverwriteExisting(e.target.checked)}
                  className="rounded border-[var(--border-hairline)]"
                />
                允许覆盖目标中已存在的同名 MCP
              </label>
            </div>
            <span className="text-[var(--text-muted)]">
              已选 <strong className="text-[var(--text-primary)]">{selectedItems.length}</strong> 项
            </span>
          </div>
        </div>

        {/* List */}
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-3">
          {filtered.length === 0 ? (
            <div className="py-10 text-center text-xs text-[var(--text-muted)]">
              未检测到可同步的 Claude Code MCP 服务（检查项目 .mcp.json 或 ~/.claude.json）。
            </div>
          ) : (
            <div className="divide-y divide-[var(--border-hairline)] rounded-xl border border-[var(--border-hairline)]">
              {filtered.map((it) => {
                const key = `${it.sourceScope}::${it.name}`;
                const existsInTarget =
                  targetScope === "project" ? it.existsInAgyProject : it.existsInAgyGlobal;
                const disabled = !it.supportedByAgy || (!overwriteExisting && existsInTarget);
                const checked = !disabled && selectedKeys.has(key);
                const meta = SOURCE_LABELS[it.sourceScope] ?? SOURCE_LABELS.global;

                return (
                  <label
                    key={key}
                    className={`flex items-start gap-3 px-3.5 py-2.5 text-xs transition ${
                      disabled
                        ? "cursor-not-allowed bg-[var(--surface-subtle)]/40 opacity-65"
                        : "cursor-pointer hover:bg-[var(--surface-subtle)]/50"
                    }`}
                  >
                    <input
                      type="checkbox"
                      disabled={disabled}
                      checked={checked}
                      onChange={() => toggleOne(key)}
                      className="mt-0.5 rounded border-[var(--border-hairline)]"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono font-semibold text-[var(--text-primary)]">
                          {it.name}
                        </span>
                        <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${meta.badge}`}>
                          {meta.label}
                        </span>
                        <span className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent)]">
                          {it.transport}
                        </span>
                        {it.hasSecrets && (
                          <span
                            title="包含 env 或 headers 凭据字段"
                            className="inline-flex items-center gap-0.5 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300"
                          >
                            <Lock className="h-2.5 w-2.5" />
                            含凭据
                          </span>
                        )}
                        {existsInTarget && (
                          <span className="inline-flex items-center gap-0.5 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-300">
                            <CheckCircle2 className="h-2.5 w-2.5" />
                            目标已存在
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-muted)]">
                        {it.targetSummary}
                      </div>
                      {!it.supportedByAgy && it.unsupportedReason && (
                        <div className="mt-1 flex items-center gap-1 text-[11px] text-rose-600 dark:text-rose-400">
                          <AlertTriangle className="h-3 w-3 shrink-0" />
                          <span>{it.unsupportedReason}</span>
                        </div>
                      )}
                    </div>
                  </label>
                );
              })}
            </div>
          )}

          {hasSelectedSecrets && (
            <div className="mt-3 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-800 dark:text-amber-200">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                你勾选的项目中包含带 <code className="font-mono">env</code> 或{" "}
                <code className="font-mono">headers</code> 凭据的 MCP。如果写入项目目录{" "}
                <code className="font-mono">.agents/plugins/project-mcps/</code>，提交 Git
                前请注意添加到 <code className="font-mono">.gitignore</code>，或改为同步到「全局」。
              </span>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-[var(--border-hairline)] px-5 py-3">
          <span className="text-[11px] text-[var(--text-muted)]">
            {targetScope === "project"
              ? "将自动生成 .agents/plugins/project-mcps/plugin.json 以确保 AGY 正确加载"
              : "将安全写入 ~/.gemini/config/mcp_config.json（自动备份 .ai-pm.bak）"}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
            >
              取消
            </button>
            <button
              type="button"
              disabled={syncing || selectedItems.length === 0}
              onClick={handleSync}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-45"
            >
              <Sparkles className="h-3.5 w-3.5" />
              {syncing ? "同步中..." : `同步已选 (${selectedItems.length})`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
