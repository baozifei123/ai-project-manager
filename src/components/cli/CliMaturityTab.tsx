import {
  AlertTriangle,
  BookOpen,
  Check,
  CheckCircle2,
  CircleDashed,
  Loader2,
  Pencil,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
  Wand2,
  Wrench,
} from "lucide-react";
import { useMemo } from "react";
import { formatLag } from "../../lib/promptBundle";
import {
  projectTitle,
  type CliDiscoveryCandidate,
  type ProjectCliEntry,
  type ProjectView,
} from "../../types";

export function CliMaturityTab({
  projectClis,
  discoveryCandidates,
  projects,
  search,
  claimingAll,
  claimingId,
  syncingSkill,
  batchReinstalling,
  reinstallableCount,
  onClaimCandidate,
  onClaimAllCandidates,
  onEditCandidateBeforeClaim,
  onBatchReinstall,
  onReinstall,
  onSyncSkill,
  onDispatchCreateSkill,
  onDispatchSyncSkill,
  onDispatchIncubateCli,
  onEditBound,
  onUnbind,
  onOpenProject,
  onOpenManual,
}: {
  projectClis: ProjectCliEntry[];
  discoveryCandidates: CliDiscoveryCandidate[];
  projects: ProjectView[];
  search: string;
  claimingAll: boolean;
  claimingId: string | null;
  syncingSkill: string | null;
  batchReinstalling: boolean;
  reinstallableCount: number;
  onClaimCandidate: (cand: CliDiscoveryCandidate) => void;
  onClaimAllCandidates: () => void;
  onEditCandidateBeforeClaim: (cand: CliDiscoveryCandidate) => void;
  onBatchReinstall: () => void;
  onReinstall: (item: ProjectCliEntry) => void;
  onSyncSkill: (skillName: string, missingEngines: string[]) => void;
  onDispatchCreateSkill: (item: ProjectCliEntry) => void;
  onDispatchSyncSkill: (projectId: string, command: string, skillPath: string) => void;
  onDispatchIncubateCli: (projectId: string) => void;
  onEditBound: (item: ProjectCliEntry) => void;
  onUnbind: (item: ProjectCliEntry) => void;
  onOpenProject?: (projectId: string) => void;
  onOpenManual: (item: ProjectCliEntry) => void;
}) {
  const q = search.trim().toLowerCase();

  const filteredBound = useMemo(() => {
    if (!q) return projectClis;
    return projectClis.filter(
      (i) =>
        i.projectName.toLowerCase().includes(q) ||
        i.config.command.toLowerCase().includes(q) ||
        (i.skillName ?? "").toLowerCase().includes(q)
    );
  }, [projectClis, q]);

  const discoveryIds = useMemo(
    () => new Set(discoveryCandidates.map((c) => c.projectId)),
    [discoveryCandidates]
  );

  const unboundActiveProjects = useMemo(() => {
    return projects
      .filter(
        (p) =>
          !p.isMissing &&
          !p.isHidden &&
          !p.companionCli &&
          !discoveryIds.has(p.id) &&
          (p.stage === "active" || p.stage === "maintained")
      )
      .filter((p) => {
        if (!q) return true;
        return (
          projectTitle(p).toLowerCase().includes(q) ||
          p.folderName.toLowerCase().includes(q) ||
          (p.groupName ?? "").toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1;
        return projectTitle(a).localeCompare(projectTitle(b));
      });
  }, [projects, discoveryIds, q]);

  const fullPassCount = useMemo(
    () => projectClis.filter((c) => (c.maturityScore ?? 0) >= 5).length,
    [projectClis]
  );

  return (
    <div data-testid="cli-maturity-tab" className="space-y-5">
      {/* Smart Discovery Banner */}
      {discoveryCandidates.length > 0 && (
        <section
          data-testid="cli-discovery-banner"
          className="rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="flex items-center gap-1.5 text-sm font-semibold text-[var(--text-primary)]">
                <Wand2 className="h-4 w-4 text-[var(--accent)]" />
                智能发现 {discoveryCandidates.length} 个可认领的项目伴生 CLI
              </h2>
              <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                已从纳管项目的 Cargo.toml（含 Workspace 成员）/ pyproject.toml / package.json 自动识别，并核实本机已安装或存在配套 Skill。
              </p>
            </div>
            <button
              type="button"
              data-testid="cli-claim-all-btn"
              disabled={claimingAll || Boolean(claimingId)}
              onClick={onClaimAllCandidates}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-3 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-50"
            >
              {claimingAll ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" />
              )}
              {claimingAll ? "认领中…" : `一键全部认领 (${discoveryCandidates.length})`}
            </button>
          </div>
          <div className="mt-3 divide-y divide-[var(--border-hairline)] overflow-hidden rounded-lg border border-[var(--accent-border)] bg-[var(--surface-panel)]">
            {discoveryCandidates.map((cand) => (
              <div
                key={`${cand.projectId}:${cand.command}`}
                className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 text-xs"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <code className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono font-semibold text-[var(--accent)]">
                      {cand.command}
                    </code>
                    <span className="font-medium text-[var(--text-primary)]">
                      {cand.projectName}
                    </span>
                    <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
                      {cand.manifestSource}
                    </span>
                    {cand.binaryPath ? (
                      <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-300">
                        已安装
                      </span>
                    ) : (
                      <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
                        待安装
                      </span>
                    )}
                    {cand.skillName && (
                      <span className="rounded-full bg-[var(--accent-soft)] px-2 py-0.5 text-[10px] text-[var(--accent)]">
                        Skill: {cand.skillName}
                      </span>
                    )}
                  </div>
                  {cand.installCommand && (
                    <div className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                      推测重装：{cand.installCommand}
                    </div>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onEditCandidateBeforeClaim(cand)}
                    className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                  >
                    微调后认领
                  </button>
                  <button
                    type="button"
                    disabled={claimingAll || claimingId === cand.projectId}
                    onClick={() => onClaimCandidate(cand)}
                    className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-solid)] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-50"
                  >
                    {claimingId === cand.projectId ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Check className="h-3 w-3" />
                    )}
                    认领
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 5-Dim Agent-Native Maturity Gate */}
      <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5">
        <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold text-[var(--text-primary)]">
              项目伴生 CLI · Agent-Native 5 维质量门禁（{filteredBound.length} · 满分 {fullPassCount}）
            </h2>
            <p className="text-[11px] text-[var(--text-muted)]">
              逐项核验：PATH 可调用 · 二进制与源码同步 · Agent 契约（--json/--dry-run）· 全引擎 Skill 同步 · Skill 新鲜度。
            </p>
          </div>
          {reinstallableCount > 0 && (
            <button
              type="button"
              data-testid="cli-batch-reinstall-btn"
              disabled={batchReinstalling}
              onClick={onBatchReinstall}
              className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/45 bg-amber-500/15 px-3 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-500/25 disabled:opacity-50 dark:text-amber-200"
            >
              {batchReinstalling ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Wrench className="h-3.5 w-3.5" />
              )}
              一键重装全部落后 ({reinstallableCount})
            </button>
          )}
        </div>

        {filteredBound.length === 0 ? (
          <div className="rounded-lg border border-dashed border-[var(--border-hairline)] p-6 text-center text-xs text-[var(--text-muted)]">
            {discoveryCandidates.length > 0
              ? "点击上方「一键全部认领」即可把已发现的伴生 CLI 纳入 5 维质量门禁。"
              : "暂未绑定项目伴生 CLI，可从下方活跃项目一键派 AI 孵化，或从右上角「安装源与维护」手工绑定。"}
          </div>
        ) : (
          <div className="space-y-3">
            {filteredBound.map((item) => {
              const score = item.maturityScore ?? 0;
              const checks = item.maturityChecks ?? [];
              const missing = item.missingEngines ?? [];
              const skillKey = item.skillName ?? item.config.skillName ?? null;
              return (
                <div
                  key={item.projectId}
                  className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)]/40 p-4 text-xs"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`rounded-md px-2 py-0.5 font-mono text-[11px] font-bold ${
                            score >= 5
                              ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                              : score >= 3
                              ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                              : "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                          }`}
                        >
                          {score}/5
                        </span>
                        <code className="rounded bg-[var(--accent-soft)] px-1.5 py-0.5 font-mono font-semibold text-[var(--accent)]">
                          {item.config.command}
                        </code>
                        <button
                          type="button"
                          onClick={() => onOpenProject?.(item.projectId)}
                          className="font-semibold text-[var(--text-primary)] hover:text-[var(--accent)] hover:underline"
                        >
                          {item.projectName}
                        </button>
                        {item.status === "stale" && (
                          <span className="inline-flex items-center gap-0.5 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                            <AlertTriangle className="h-2.5 w-2.5" />
                            落后源码
                            {item.staleSeconds ? ` ${formatLag(item.staleSeconds)}` : ""}
                          </span>
                        )}
                        {item.status === "missing" && (
                          <span className="inline-flex items-center gap-0.5 rounded-full bg-rose-500/15 px-2 py-0.5 text-[10px] font-medium text-rose-700 dark:text-rose-300">
                            <ShieldAlert className="h-2.5 w-2.5" />
                            未安装
                          </span>
                        )}
                        {item.version && (
                          <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                            {item.version}
                          </span>
                        )}
                      </div>
                      {item.binaryPath && (
                        <div className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                          {item.binaryPath}
                        </div>
                      )}
                    </div>

                    {/* Row remediation buttons */}
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => onOpenManual(item)}
                        className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                      >
                        <BookOpen className="h-3 w-3" />
                        手册
                      </button>
                      <button
                        type="button"
                        onClick={() => onReinstall(item)}
                        className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium ${
                          item.status !== "ready"
                            ? "border-amber-500/40 bg-amber-500/15 text-amber-800 hover:bg-amber-500/25 dark:text-amber-200"
                            : "border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                        }`}
                      >
                        <Wrench className="h-3 w-3" />
                        重装
                      </button>
                      {item.skillFound && skillKey && missing.length > 0 && (
                        <button
                          type="button"
                          disabled={syncingSkill === skillKey}
                          onClick={() => onSyncSkill(skillKey, missing)}
                          className="inline-flex items-center gap-1 rounded-md border border-amber-500/40 bg-amber-500/15 px-2 py-1 text-[11px] font-medium text-amber-800 hover:bg-amber-500/25 disabled:opacity-50 dark:text-amber-200"
                        >
                          {syncingSkill === skillKey ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <RefreshCw className="h-3 w-3" />
                          )}
                          同步引擎 ({missing.join("/")})
                        </button>
                      )}
                      {!item.skillFound ? (
                        <button
                          type="button"
                          onClick={() => onDispatchCreateSkill(item)}
                          className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-1 text-[11px] font-medium text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
                        >
                          <Sparkles className="h-3 w-3" />
                          补 Skill
                        </button>
                      ) : (
                        item.skillStale &&
                        item.skillPath && (
                          <button
                            type="button"
                            onClick={() =>
                              onDispatchSyncSkill(
                                item.projectId,
                                item.config.command,
                                item.skillPath!
                              )
                            }
                            className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-1 text-[11px] font-medium text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
                          >
                            <Sparkles className="h-3 w-3" />
                            同步 Skill
                          </button>
                        )
                      )}
                      <button
                        type="button"
                        onClick={() => onEditBound(item)}
                        title="编辑绑定配置"
                        className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => onUnbind(item)}
                        title="解除绑定（不删磁盘文件）"
                        className="rounded-md p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-600"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* 5 Maturity Check Pills */}
                  {checks.length > 0 && (
                    <div className="mt-3 grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-5">
                      {checks.map((chk) => (
                        <div
                          key={chk.key}
                          title={chk.detail}
                          className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] ${
                            chk.passed
                              ? "border-emerald-500/25 bg-emerald-500/[0.06] text-emerald-800 dark:text-emerald-200"
                              : "border-amber-500/30 bg-amber-500/[0.06] text-amber-800 dark:text-amber-200"
                          }`}
                        >
                          {chk.passed ? (
                            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                          ) : (
                            <CircleDashed className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                          )}
                          <span className="truncate font-medium">{chk.label}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Active Projects CLI Incubator */}
      {unboundActiveProjects.length > 0 && (
        <section className="rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5">
          <div className="mb-3">
            <h2 className="text-sm font-semibold text-[var(--text-primary)]">
              尚未 CLI 化的活跃项目（{unboundActiveProjects.length}）
            </h2>
            <p className="text-[11px] text-[var(--text-muted)]">
              选中你想让 AI 直接操控的自研软件，一键派发给默认 AI 引擎设计无头伴生 CLI + 配套 Skill。
            </p>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {unboundActiveProjects.slice(0, 18).map((p) => (
              <div
                key={p.id}
                className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]/50 px-3 py-2 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <button
                    type="button"
                    onClick={() => onOpenProject?.(p.id)}
                    className="block truncate font-medium text-[var(--text-primary)] hover:text-[var(--accent)] hover:underline"
                  >
                    {projectTitle(p)}
                  </button>
                  <span className="block truncate text-[10.5px] text-[var(--text-muted)]">
                    {p.groupName ? `${p.groupName} · ` : ""}
                    {p.currentFocus || p.folderName}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => onDispatchIncubateCli(p.id)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
                >
                  <Sparkles className="h-3 w-3" />
                  造 CLI
                </button>
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
