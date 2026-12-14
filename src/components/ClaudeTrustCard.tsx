import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import type {
  AgyTrustOverview,
  ClaudeTrustOverview,
  CodexTrustOverview,
} from "../types";

export function ClaudeTrustCard({
  autoTrustEnabled,
  onToggleAutoTrust,
  compact = false,
  onChanged,
  onToast,
}: {
  autoTrustEnabled?: boolean;
  onToggleAutoTrust?: (enabled: boolean) => void;
  compact?: boolean;
  onChanged?: () => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const [overview, setOverview] = useState<ClaudeTrustOverview | null>(null);
  const [agyOverview, setAgyOverview] = useState<AgyTrustOverview | null>(null);
  const [codexOverview, setCodexOverview] = useState<CodexTrustOverview | null>(
    null
  );
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [selectedExternal, setSelectedExternal] = useState<Set<string>>(
    new Set()
  );

  const loadOverview = useCallback(async () => {
    setLoading(true);
    try {
      const [ov, agyOv, codexOv] = await Promise.all([
        api.getClaudeTrustOverview(),
        api.getAgyTrustOverview().catch(() => null),
        api.getCodexTrustOverview().catch(() => null),
      ]);
      setOverview(ov);
      setAgyOverview(agyOv);
      setCodexOverview(codexOv);
      setSelectedExternal((prev) => {
        const valid = new Set(ov.untrustedExternalItems.map((i) => i.path));
        const next = new Set<string>();
        for (const p of prev) {
          if (valid.has(p)) next.add(p);
        }
        return next;
      });
    } catch (err) {
      onToast(`检查文件夹信任状态失败: ${String(err)}`, "error");
    } finally {
      setLoading(false);
    }
  }, [onToast]);

  useEffect(() => {
    loadOverview();
  }, [loadOverview]);

  const handleTrustAllManaged = async () => {
    setBusy(true);
    try {
      const [repClaude, repAgy, repCodex] = await Promise.all([
        api.trustAllManagedClaudeDirectories(),
        api.trustAllManagedAgyDirectories().catch(() => null),
        api.trustAllManagedCodexDirectories().catch(() => null),
      ]);
      const agyPart =
        repAgy && repAgy.updatedPaths > 0
          ? `；反重力新增 ${repAgy.updatedPaths} 个`
          : "";
      const codexPart =
        repCodex && repCodex.addedCount > 0
          ? `；Codex 新增 ${repCodex.addedCount} 个`
          : "";
      onToast(`${repClaude.message}${agyPart}${codexPart}`, "success");
      await loadOverview();
      onChanged?.();
    } catch (err) {
      onToast(`批量信任失败: ${String(err)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  const handleTrustSelectedExternal = async () => {
    const paths = Array.from(selectedExternal);
    if (paths.length === 0) return;
    setBusy(true);
    try {
      const rep = await api.trustClaudeDirectories(paths);
      onToast(rep.message, "success");
      setSelectedExternal(new Set());
      await loadOverview();
      onChanged?.();
    } catch (err) {
      onToast(`信任外部目录失败: ${String(err)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  const handleTrustSingle = async (path: string) => {
    setBusy(true);
    try {
      const [rep] = await Promise.all([
        api.trustClaudeDirectories([path]),
        api.trustAgyDirectories([path]).catch(() => null),
        api.trustCodexDirectories([path]).catch(() => null),
      ]);
      onToast(rep.message, "success");
      await loadOverview();
      onChanged?.();
    } catch (err) {
      onToast(`信任目录失败: ${String(err)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  const untrustedManaged = overview?.untrustedManagedCount ?? 0;
  const agyUntrustedManaged = agyOverview?.managedUntrustedCount ?? 0;
  const codexUntrustedManaged = codexOverview?.managedUntrustedCount ?? 0;
  const caseConflicts = overview?.caseConflictCount ?? 0;
  const untrustedExt = overview?.untrustedExternalCount ?? 0;
  const totalUntrustedManaged =
    untrustedManaged + agyUntrustedManaged + codexUntrustedManaged;
  const allClean =
    overview !== null &&
    untrustedManaged === 0 &&
    agyUntrustedManaged === 0 &&
    codexUntrustedManaged === 0 &&
    caseConflicts === 0 &&
    untrustedExt === 0;

  return (
    <section
      data-testid="claude-trust-card"
      className={
        compact
          ? "space-y-2.5 rounded-xl border border-amber-500/30 bg-amber-500/[0.04] p-3.5 text-xs"
          : "max-w-3xl space-y-4 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5"
      }
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <ShieldCheck
              className={`h-4 w-4 ${
                allClean ? "text-emerald-500" : "text-amber-500"
              }`}
            />
            <h2 className="text-sm font-semibold text-[var(--text-primary)]">
              三引擎文件夹信任治理（Claude Code + 反重力 CLI + Codex CLI）
            </h2>
          </div>
          <p className="mt-1 text-xs text-[var(--text-muted)]">
            同步修复 <code>~/.claude.json</code>（含 Windows 盘符大小写重复键）、
            <code>~/.gemini/antigravity-cli/settings.json</code> 与{" "}
            <code>~/.codex/config.toml</code>（无损 <code>toml_edit</code>），自动留存{" "}
            <code>.ai-pm.bak</code> 备份。
          </p>
        </div>

        <div className="flex items-center gap-1.5">
          {totalUntrustedManaged > 0 && (
            <button
              type="button"
              data-testid="trust-all-managed-btn"
              disabled={busy || loading}
              onClick={handleTrustAllManaged}
              className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-medium text-white shadow-xs transition hover:bg-amber-700 disabled:opacity-50"
            >
              <ShieldCheck className="h-3.5 w-3.5" />
              {busy
                ? "写入中..."
                : `一键三端信任受管项目 (${Math.max(
                    untrustedManaged,
                    agyUntrustedManaged,
                    codexUntrustedManaged
                  )})`}
            </button>
          )}
          <button
            type="button"
            disabled={loading}
            onClick={loadOverview}
            title="重新检测 ~/.claude.json 信任状态"
            className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-1.5 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] disabled:opacity-40"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {/* Status summary pills */}
      {overview && (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {allClean ? (
            <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/12 px-2.5 py-1 font-medium text-emerald-700 dark:text-emerald-300">
              <CheckCircle2 className="h-3.5 w-3.5" />
              全部 {overview.totalManaged} 个受管项目与扫描根目录均已信任，无盘符大小写冲突
            </span>
          ) : (
            <>
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-medium ${
                  untrustedManaged > 0
                    ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                    : "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                }`}
              >
                {untrustedManaged > 0 ? (
                  <AlertTriangle className="h-3 w-3" />
                ) : (
                  <CheckCircle2 className="h-3 w-3" />
                )}
                Claude 待信任：{untrustedManaged} / {overview.totalManaged}
              </span>
              {agyOverview && (
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-medium ${
                    agyUntrustedManaged > 0
                      ? "bg-indigo-500/15 text-indigo-700 dark:text-indigo-300"
                      : "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                  }`}
                >
                  {agyUntrustedManaged > 0 ? (
                    <AlertTriangle className="h-3 w-3" />
                  ) : (
                    <CheckCircle2 className="h-3 w-3" />
                  )}
                  反重力待信任：{agyUntrustedManaged} / {agyOverview.managedTotal}
                </span>
              )}
              {codexOverview && (
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-medium ${
                    codexUntrustedManaged > 0
                      ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                      : "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                  }`}
                >
                  {codexUntrustedManaged > 0 ? (
                    <AlertTriangle className="h-3 w-3" />
                  ) : (
                    <CheckCircle2 className="h-3 w-3" />
                  )}
                  Codex 待信任：{codexUntrustedManaged} /{" "}
                  {codexOverview.managedTotal}
                </span>
              )}
              {caseConflicts > 0 && (
                <span className="inline-flex items-center gap-1 rounded-full bg-rose-500/12 px-2.5 py-0.5 font-medium text-rose-700 dark:text-rose-300">
                  盘符大小写冲突：{caseConflicts} 处
                </span>
              )}
              {untrustedExt > 0 && (
                <span className="inline-flex items-center gap-1 rounded-full bg-violet-500/12 px-2.5 py-0.5 font-medium text-violet-700 dark:text-violet-300">
                  未纳管外部会话目录：{untrustedExt} 个（需单独确认）
                </span>
              )}
            </>
          )}

          {(untrustedManaged > 0 || untrustedExt > 0) && (
            <button
              type="button"
              data-testid="claude-trust-details-toggle"
              onClick={() => setShowDetails((v) => !v)}
              className="ml-auto inline-flex items-center gap-1 text-[11px] font-medium text-sky-600 hover:underline dark:text-sky-400"
            >
              {showDetails ? (
                <ChevronDown className="h-3 w-3" />
              ) : (
                <ChevronRight className="h-3 w-3" />
              )}
              {showDetails ? "收起明细" : "查看待信任目录明细"}
            </button>
          )}
        </div>
      )}

      {/* Auto pre-trust toggle (Settings mode) */}
      {typeof autoTrustEnabled === "boolean" && onToggleAutoTrust && (
        <label className="flex cursor-pointer items-center justify-between gap-4 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2.5 text-xs">
          <div>
            <div className="font-medium text-[var(--text-primary)]">
              新建 / 导入 / 启动受管项目前自动预信任（推荐）
            </div>
            <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
              仅作用于本管理器纳管的项目与扫描根目录，不盲目信任外部临时仓库，避免以后在 Agent View 反复弹信任确认框
            </div>
          </div>
          <input
            type="checkbox"
            data-testid="settings-auto-trust-toggle"
            checked={autoTrustEnabled}
            onChange={(e) => onToggleAutoTrust(e.target.checked)}
            className="h-4 w-4 rounded accent-amber-600"
          />
        </label>
      )}

      {/* Details list: managed untrusted + separate external confirmation */}
      {showDetails && overview && (
        <div className="space-y-3 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3 text-xs">
          {overview.untrustedManagedItems.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[11px] font-semibold text-[var(--text-secondary)]">
                待信任的受管项目 / 扫描根目录（{overview.untrustedManagedItems.length}）
              </div>
              <div className="max-h-44 divide-y divide-[var(--border-hairline)] overflow-y-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)]">
                {overview.untrustedManagedItems.map((item) => (
                  <div
                    key={item.path}
                    className="flex items-center justify-between gap-2 px-3 py-1.5 text-[11px]"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-medium text-[var(--text-primary)]">
                          {item.label}
                        </span>
                        {item.hasCaseConflict && (
                          <span className="shrink-0 rounded bg-rose-500/12 px-1.5 py-0.5 text-[10px] text-rose-600 dark:text-rose-300">
                            大小写冲突
                          </span>
                        )}
                        {item.sessionCount > 0 && (
                          <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                            {item.sessionCount} 会话
                          </span>
                        )}
                      </div>
                      <div className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                        {item.path}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => handleTrustSingle(item.path)}
                      className="shrink-0 rounded-md border border-amber-500/35 bg-amber-500/10 px-2 py-0.5 text-[10.5px] font-medium text-amber-700 hover:bg-amber-500/20 disabled:opacity-40 dark:text-amber-300"
                    >
                      信任
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {overview.untrustedExternalItems.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-semibold text-violet-700 dark:text-violet-300">
                  未纳管的外部 Agent View 目录（默认不自动信任，请按需勾选）
                </span>
                {selectedExternal.size > 0 && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={handleTrustSelectedExternal}
                    className="rounded-md bg-violet-600 px-2.5 py-1 text-[10.5px] font-medium text-white hover:bg-violet-700 disabled:opacity-50"
                  >
                    信任已选外部目录 ({selectedExternal.size})
                  </button>
                )}
              </div>
              <div className="max-h-36 divide-y divide-[var(--border-hairline)] overflow-y-auto rounded-lg border border-violet-500/25 bg-[var(--surface-panel)]">
                {overview.untrustedExternalItems.map((item) => {
                  const checked = selectedExternal.has(item.path);
                  return (
                    <label
                      key={item.path}
                      className="flex cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-[11px] hover:bg-[var(--surface-base)]"
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() =>
                            setSelectedExternal((prev) => {
                              const next = new Set(prev);
                              if (next.has(item.path)) next.delete(item.path);
                              else next.add(item.path);
                              return next;
                            })
                          }
                          className="rounded accent-violet-600"
                        />
                        <div className="min-w-0 flex-1">
                          <span className="truncate font-medium text-[var(--text-primary)]">
                            {item.label}
                          </span>
                          <span className="ml-2 font-mono text-[10px] text-[var(--text-muted)]">
                            {item.path}
                          </span>
                        </div>
                      </div>
                      {item.sessionCount > 0 && (
                        <span className="shrink-0 font-mono text-[10px] text-[var(--text-muted)]">
                          {item.sessionCount} 会话
                        </span>
                      )}
                    </label>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
