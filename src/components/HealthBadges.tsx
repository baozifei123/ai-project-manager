import {
  AlertTriangle,
  CheckCircle2,
  CircleDashed,
  Cloud,
  GitBranch,
  Network,
  ShieldCheck,
  Sparkles,
  Tag,
  XCircle,
} from "lucide-react";
import {
  KIND_META,
  PRIORITY_META,
  STAGE_META,
  STATUS_META,
  type AiInitStatus,
  type ChangeKind,
  type ChangeStatus,
  type CodeGraphStatus,
  type GitStatus,
  type LifecycleStage,
  type Priority,
  type ProjectView,
} from "../types";
import { formatLag } from "../lib/promptBundle";

export function GitBadge({ git, compact = false }: { git: GitStatus; compact?: boolean }) {
  if (!git.initialized) {
    return (
      <span
        title="未初始化 Git 仓库"
        className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/12 px-1.5 py-0.5 font-mono text-[11px] text-rose-700 dark:text-rose-300"
      >
        <XCircle className="h-3 w-3 shrink-0" />
        <span>Git</span>
      </span>
    );
  }

  if (git.state === "dirty") {
    return (
      <span
        title={`分支 ${git.branch ?? "-"} · ${git.dirtyCount} 处未提交改动${git.hasRemote ? " · 已关联远程" : " · 无远程"}`}
        className="inline-flex items-center gap-1 rounded-md border border-amber-500/30 bg-amber-500/12 px-1.5 py-0.5 font-mono text-[11px] text-amber-700 dark:text-amber-300"
      >
        <GitBranch className="h-3 w-3 shrink-0" />
        <span className="max-w-[78px] truncate">{compact ? "Git" : git.branch ?? "Git"}</span>
        <span className="rounded bg-amber-500/20 px-1 text-[10px] font-semibold">
          {git.dirtyCount}
        </span>
      </span>
    );
  }

  return (
    <span
      title={`分支 ${git.branch ?? "-"} · 工作区干净${git.hasRemote ? " · 已关联远程" : " · 无远程"}`}
      className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/12 px-1.5 py-0.5 font-mono text-[11px] text-emerald-700 dark:text-emerald-300"
    >
      <GitBranch className="h-3 w-3 shrink-0" />
      <span className="max-w-[92px] truncate">{compact ? "Git" : git.branch ?? "Git"}</span>
    </span>
  );
}

export function InitBadge({ aiInit }: { aiInit: AiInitStatus }) {
  if (aiInit.initialized) {
    const label = aiInit.hasClaudeMd ? "Init" : "AGENTS";
    const tip = [
      aiInit.hasClaudeMd ? "CLAUDE.md" : null,
      aiInit.hasAgentsMd ? "AGENTS.md" : null,
      aiInit.hasClaudeDir ? ".claude/" : null,
    ]
      .filter(Boolean)
      .join(" + ");
    return (
      <span
        title={`已初始化 AI 上下文: ${tip}`}
        className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/12 px-1.5 py-0.5 font-mono text-[11px] text-emerald-700 dark:text-emerald-300"
      >
        <Sparkles className="h-3 w-3 shrink-0" />
        <span>{label}</span>
      </span>
    );
  }

  if (aiInit.hasClaudeDir) {
    return (
      <span
        title="仅存在 .claude/ 目录，尚未生成 CLAUDE.md 或 AGENTS.md"
        className="inline-flex items-center gap-1 rounded-md border border-amber-500/30 bg-amber-500/12 px-1.5 py-0.5 font-mono text-[11px] text-amber-700 dark:text-amber-300"
      >
        <CircleDashed className="h-3 w-3 shrink-0" />
        <span>.claude</span>
      </span>
    );
  }

  return (
    <span
      title="未初始化（缺少 CLAUDE.md / AGENTS.md）"
      className="inline-flex items-center gap-1 rounded-md border border-zinc-400/25 bg-zinc-500/10 px-1.5 py-0.5 font-mono text-[11px] text-zinc-500 dark:text-zinc-400"
    >
      <XCircle className="h-3 w-3 opacity-70" />
      <span>Init</span>
    </span>
  );
}

export function BgIsolationBadge({ aiInit }: { aiInit: AiInitStatus }) {
  if (aiInit.bgIsolationNone) {
    return (
      <span
        title={`worktree.bgIsolation = "none"（来源：${aiInit.bgIsolationSource ?? ".claude/settings.json"}）`}
        className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/12 px-1.5 py-0.5 font-mono text-[11px] text-emerald-700 dark:text-emerald-300"
      >
        <ShieldCheck className="h-3 w-3 shrink-0" />
        <span>bg:none</span>
      </span>
    );
  }

  if (aiInit.bgIsolation) {
    return (
      <span
        title={`worktree.bgIsolation = "${aiInit.bgIsolation}"（来源：${aiInit.bgIsolationSource ?? ""}）`}
        className="inline-flex items-center gap-1 rounded-md border border-amber-500/35 bg-amber-500/12 px-1.5 py-0.5 font-mono text-[11px] text-amber-700 dark:text-amber-300"
      >
        <AlertTriangle className="h-3 w-3 shrink-0" />
        <span>bg:{aiInit.bgIsolation}</span>
      </span>
    );
  }

  return (
    <span
      title="未配置 worktree.bgIsolation"
      className="inline-flex items-center gap-1 rounded-md border border-zinc-400/25 bg-zinc-500/10 px-1.5 py-0.5 font-mono text-[11px] text-zinc-500 dark:text-zinc-400"
    >
      <XCircle className="h-3 w-3 opacity-70" />
      <span>bg:none</span>
    </span>
  );
}

export function CodeGraphBadge({ codegraph }: { codegraph: CodeGraphStatus }) {
  if (codegraph.state === "missing") {
    return (
      <span
        title="未建立 CodeGraph 索引"
        className="inline-flex items-center gap-1 rounded-md border border-zinc-400/25 bg-zinc-500/10 px-1.5 py-0.5 font-mono text-[11px] text-zinc-500 dark:text-zinc-400"
      >
        <XCircle className="h-3 w-3 opacity-70" />
        <span>Graph</span>
      </span>
    );
  }

  if (codegraph.state === "stale") {
    return (
      <span
        title={`CodeGraph 索引可能滞后：${formatLag(codegraph.lagSeconds)}`}
        className="inline-flex items-center gap-1 rounded-md border border-amber-500/35 bg-amber-500/12 px-1.5 py-0.5 font-mono text-[11px] text-amber-700 dark:text-amber-300"
      >
        <AlertTriangle className="h-3 w-3 shrink-0" />
        <span>Graph·滞后</span>
      </span>
    );
  }

  if (codegraph.state === "indexed_no_git") {
    return (
      <span
        title="已建立 CodeGraph 索引（无 Git 提交时间基准）"
        className="inline-flex items-center gap-1 rounded-md border border-sky-500/30 bg-sky-500/12 px-1.5 py-0.5 font-mono text-[11px] text-sky-700 dark:text-sky-300"
      >
        <Network className="h-3 w-3 shrink-0" />
        <span>Graph</span>
      </span>
    );
  }

  return (
    <span
      title="CodeGraph 索引已就绪且保持同步"
      className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/12 px-1.5 py-0.5 font-mono text-[11px] text-emerald-700 dark:text-emerald-300"
    >
      <CheckCircle2 className="h-3 w-3 shrink-0" />
      <span>Graph</span>
    </span>
  );
}

export function StageBadge({ stage }: { stage: LifecycleStage }) {
  const meta = STAGE_META[stage];
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${meta.badgeClass}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${meta.dotClass}`} />
      {meta.label}
    </span>
  );
}

export function KindBadge({ kind }: { kind: ChangeKind }) {
  const meta = KIND_META[kind];
  return (
    <span
      className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[11px] font-medium ${meta.badgeClass}`}
    >
      {meta.label}
    </span>
  );
}

export function PriorityBadge({ priority }: { priority: Priority }) {
  const meta = PRIORITY_META[priority];
  return (
    <span
      className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[11px] font-medium ${meta.badgeClass}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${meta.dotClass}`} />
      {meta.label}
    </span>
  );
}

export function ChangeStatusBadge({ status }: { status: ChangeStatus }) {
  const meta = STATUS_META[status];
  return (
    <span
      className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[11px] font-medium ${meta.badgeClass}`}
    >
      {meta.label}
    </span>
  );
}

export function DeliveryBadges({ project }: { project: ProjectView }) {
  const { delivery, skipGithubCheck, skipVersionCheck, skipReviewCheck } =
    project;
  if (project.isMissing) {
    return <span className="text-xs text-[var(--text-muted)]/50">—</span>;
  }

  const active = delivery.alertsActive;

  return (
    <div className="flex flex-wrap items-center gap-1">
      {/* GitHub sync chip */}
      {delivery.githubState === "synced" ? (
        <span
          title={`已同步至 GitHub (${delivery.githubWebUrl ?? ""})`}
          className="inline-flex items-center gap-1 rounded-md border border-emerald-500/30 bg-emerald-500/12 px-1.5 py-0.5 font-mono text-[11px] text-emerald-700 dark:text-emerald-300"
        >
          <Cloud className="h-3 w-3 shrink-0" />
          <span>GH</span>
        </span>
      ) : delivery.githubState === "ahead" ? (
        <span
          title={
            delivery.aheadCount > 0
              ? `有 ${delivery.aheadCount} 个本地提交尚未推送到 GitHub`
              : "当前分支尚未推送到上游"
          }
          className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[11px] ${
            active && !skipGithubCheck
              ? "border-amber-500/35 bg-amber-500/12 text-amber-700 dark:text-amber-300"
              : "border-zinc-400/25 bg-zinc-500/10 text-zinc-500 dark:text-zinc-400"
          }`}
        >
          <Cloud className="h-3 w-3 shrink-0" />
          <span>↑{delivery.aheadCount || "!"}</span>
        </span>
      ) : delivery.githubState === "non_github_remote" ? (
        <span
          title={`已绑定非 GitHub 远程：${delivery.remoteUrl ?? ""}`}
          className="inline-flex items-center gap-1 rounded-md border border-sky-500/30 bg-sky-500/12 px-1.5 py-0.5 font-mono text-[11px] text-sky-700 dark:text-sky-300"
        >
          <span>Remote</span>
        </span>
      ) : !skipGithubCheck && active ? (
        <span
          title="尚未绑定 GitHub 远程仓库"
          className="inline-flex items-center gap-1 rounded-md border border-rose-500/30 bg-rose-500/12 px-1.5 py-0.5 font-mono text-[11px] text-rose-700 dark:text-rose-300"
        >
          <Cloud className="h-3 w-3 shrink-0" />
          <span>未推</span>
        </span>
      ) : null}

      {/* Version tag / artifact chip */}
      {(delivery.latestTag || delivery.latestArtifactVersion) && (
        <span
          title={
            [
              delivery.latestTag
                ? `Git Tag: ${delivery.latestTag}${
                    delivery.commitsSinceTag ? ` (+${delivery.commitsSinceTag})` : ""
                  }`
                : null,
              delivery.declaredVersion
                ? `清单版本: v${delivery.declaredVersion}`
                : null,
              delivery.latestArtifactVersion
                ? `最新产物: v${delivery.latestArtifactVersion}`
                : null,
              !delivery.versionConsistent && delivery.versionMismatchDetail
                ? `⚠ 版本不一致: ${delivery.versionMismatchDetail}`
                : null,
            ]
              .filter(Boolean)
              .join("\n") || undefined
          }
          className={`inline-flex items-center gap-0.5 rounded-md border px-1.5 py-0.5 font-mono text-[11px] ${
            active && !skipVersionCheck && !delivery.versionConsistent
              ? "border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-300"
              : active && !skipVersionCheck && (delivery.commitsSinceTag ?? 0) >= 5
              ? "border-violet-500/35 bg-violet-500/12 text-violet-700 dark:text-violet-300"
              : "border-zinc-400/25 bg-zinc-500/10 text-zinc-600 dark:text-zinc-300"
          }`}
        >
          <Tag className="h-2.5 w-2.5 shrink-0 opacity-75" />
          <span>
            {delivery.latestTag
              ? `${delivery.latestTag}${
                  delivery.commitsSinceTag ? `+${delivery.commitsSinceTag}` : ""
                }`
              : `v${delivery.latestArtifactVersion}`}
            {!delivery.versionConsistent ? "!" : ""}
          </span>
        </span>
      )}
      {active && !skipVersionCheck && delivery.hasUnversionedArtifact && (
        <span
          title="存在未带版本号的安装包/工具文件，建议在详情页规范命名归档"
          className="inline-flex items-center gap-0.5 rounded-md border border-amber-500/35 bg-amber-500/12 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
        >
          产物缺版本号
        </span>
      )}

      {/* Code Review chip (only shown when active & not exempted & needed) */}
      {active && !skipReviewCheck && delivery.needsReview && (
        <span
          title={delivery.reviewReason ?? "建议执行 Code Review"}
          className="inline-flex items-center gap-0.5 rounded-md border border-amber-500/35 bg-amber-500/12 px-1.5 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300"
        >
          <ShieldCheck className="h-3 w-3 shrink-0" />
          <span>待审</span>
        </span>
      )}
    </div>
  );
}
