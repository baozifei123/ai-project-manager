import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Circle,
  Cloud,
  ExternalLink,
  FileCheck2,
  FolderOpen,
  GitBranch,
  Globe,
  History,
  Lock,
  Package,
  Play,
  ShieldCheck,
  Tag,
  Trash2,
  UploadCloud,
  X,
} from "lucide-react";
import { useState } from "react";
import { api, copyTextToClipboard } from "../api";
import { bumpSemver, formatRelativeTime } from "../lib/promptBundle";
import { projectTitle, type ProjectView } from "../types";
import type { ConfirmState } from "./ConfirmModal";

const SUFFIX_PRESETS = ["", "便携版", "安装程序", "win64"];

export function DeliveryPanel({
  view,
  onViewUpdated,
  onConfirm,
  onToast,
}: {
  view: ProjectView;
  onViewUpdated: (updated: ProjectView) => void;
  onConfirm: (cfg: ConfirmState) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}) {
  const { delivery, health } = view;
  const title = projectTitle(view);

  // Create GitHub repo modal
  const [ghModalOpen, setGhModalOpen] = useState(false);
  const [ghRepoName, setGhRepoName] = useState(view.folderName);
  const [ghPrivate, setGhPrivate] = useState(true);
  const [ghVisibility, setGhVisibility] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Archive & Name Release Artifact modal
  const [releaseModalOpen, setReleaseModalOpen] = useState(false);
  const [relSourcePath, setRelSourcePath] = useState<string>("");
  const [relToolName, setRelToolName] = useState<string>(title);
  const [relVersion, setRelVersion] = useState<string>("1.0.0");
  const [relSuffix, setRelSuffix] = useState<string>("");
  const [relAlsoZip, setRelAlsoZip] = useState<boolean>(true);
  const [relSyncManifests, setRelSyncManifests] = useState<boolean>(true);
  const [relCreateTag, setRelCreateTag] = useState<boolean>(false);
  const [relPushTag, setRelPushTag] = useState<boolean>(false);

  // Standalone Create Tag modal
  const [tagModalOpen, setTagModalOpen] = useState(false);
  const [tagName, setTagName] = useState(
    delivery.declaredVersion ? `v${delivery.declaredVersion}` : "v0.1.0"
  );
  const [tagMsg, setTagMsg] = useState("");
  const [pushTag, setPushTag] = useState(delivery.githubState !== "no_remote");

  // Release history / recycle-bin cleanup modal
  const [historyModalOpen, setHistoryModalOpen] = useState(false);
  const [detailsExpanded, setDetailsExpanded] = useState(false);

  const openReleaseModal = () => {
    // Prefer newest non-zip build artifact if available, else newest artifact
    const preferredSrc =
      delivery.artifacts.find((a) => !a.name.toLowerCase().endsWith(".zip")) ??
      delivery.artifacts[0];
    setRelSourcePath(preferredSrc?.fullPath ?? "");
    setRelToolName(title);
    const baseVer =
      delivery.latestTag?.replace(/^v/i, "") ??
      delivery.declaredVersion ??
      delivery.latestArtifactVersion ??
      "0.1.0";
    setRelVersion(baseVer);
    setRelSuffix("");
    setRelAlsoZip(
      preferredSrc ? !preferredSrc.name.toLowerCase().endsWith(".zip") : false
    );
    setRelSyncManifests(delivery.manifestFiles.length > 0);
    setRelCreateTag(false);
    setRelPushTag(Boolean(delivery.remoteUrl));
    setReleaseModalOpen(true);
  };

  // 5-step Pre-release Delivery Pipeline
  const stepClean = health.git.initialized && health.git.state === "clean";
  const stepReviewed =
    view.skipReviewCheck ||
    (health.git.initialized && !delivery.needsReview && delivery.totalCommits > 0);
  const stepCodegraph =
    health.codegraph.state === "indexed" ||
    health.codegraph.state === "indexed_no_git";
  const stepVersion =
    view.skipVersionCheck ||
    (delivery.versionConsistent &&
      !delivery.hasUnversionedArtifact &&
      (delivery.latestTag !== null || delivery.latestArtifactVersion !== null) &&
      (delivery.commitsSinceTag ?? 0) === 0);
  const stepGithub =
    view.skipGithubCheck ||
    delivery.githubState === "synced" ||
    delivery.githubState === "non_github_remote";

  const pipelineSteps = [
    { label: "工作区干净", done: stepClean },
    {
      label: view.skipReviewCheck ? "Review (已豁免)" : "Code Review",
      done: stepReviewed,
    },
    { label: "CodeGraph 同步", done: stepCodegraph },
    {
      label: view.skipVersionCheck ? "版本/产物 (已豁免)" : "版本与产物",
      done: stepVersion,
    },
    {
      label: view.skipGithubCheck ? "GitHub (已豁免)" : "推送 GitHub",
      done: stepGithub,
    },
  ];
  const readyCount = pipelineSteps.filter((s) => s.done).length;

  const toggleExemption = async (
    field: "skipGithubCheck" | "skipVersionCheck" | "skipReviewCheck",
    nextVal: boolean
  ) => {
    try {
      const updated = await api.updateProject({
        id: view.id,
        [field]: nextVal,
      });
      onViewUpdated(updated);
    } catch (err) {
      onToast(`更新豁免设置失败: ${String(err)}`, "error");
    }
  };

  const handleGitPush = async () => {
    setBusyAction("push");
    try {
      const [msg, updated] = await api.runGitPush(view.id);
      onViewUpdated(updated);
      onToast(msg, "success");
    } catch (err) {
      onToast(`推送失败: ${String(err)}`, "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleToggleGithubVisibility = async () => {
    setBusyAction("gh-vis");
    try {
      const info = await api.getGithubRepoVisibility(view.id);
      setGhVisibility(info.visibility);
      const currentlyPrivate = info.visibility.toUpperCase() === "PRIVATE";
      const nextPrivate = !currentlyPrivate;
      onConfirm({
        title: nextPrivate
          ? `将 GitHub 仓库设为私有 (${info.nameWithOwner})`
          : `将 GitHub 仓库设为公开 (${info.nameWithOwner})`,
        description: nextPrivate
          ? `当前可见性为 ${info.visibility}。确认将远程仓库改为私有（Private）吗？`
          : `当前可见性为 ${info.visibility}。\n\n安全提醒：转为公开（Public）后互联网上任何人都可以查看代码与全部 Git 提交历史，请务必先确认仓库中不含 API 密钥、账号密码或客户敏感底稿数据！`,
        confirmLabel: nextPrivate ? "改为私有" : "确认公开",
        danger: !nextPrivate,
        onConfirm: async () => {
          try {
            const updatedInfo = await api.setGithubRepoVisibility(
              view.id,
              nextPrivate
            );
            setGhVisibility(updatedInfo.visibility);
            onToast(
              `仓库 ${updatedInfo.nameWithOwner} 已切换为 ${updatedInfo.visibility}`,
              "success"
            );
          } catch (err) {
            onToast(`切换可见性失败: ${String(err)}`, "error");
          }
        },
      });
    } catch (err) {
      onToast(`查询仓库可见性失败: ${String(err)}`, "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleCreateGithubRepo = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusyAction("gh");
    try {
      const [msg, updated] = await api.createGithubRepo(
        view.id,
        ghRepoName.trim(),
        ghPrivate
      );
      setGhModalOpen(false);
      onViewUpdated(updated);
      onToast(msg, "success");
    } catch (err) {
      onToast(`创建 GitHub 仓库失败: ${String(err)}`, "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleArchiveRelease = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusyAction("release");
    try {
      const [msg, updated] = await api.archiveReleaseArtifact({
        projectId: view.id,
        sourcePath: relSourcePath.trim() || null,
        toolName: relToolName.trim(),
        version: relVersion.trim(),
        suffix: relSuffix.trim() || null,
        alsoZip: relAlsoZip,
        syncManifests: relSyncManifests,
        createTag: relCreateTag,
        pushTag: relCreateTag && relPushTag,
      });
      setReleaseModalOpen(false);
      onViewUpdated(updated);
      const prunableCnt = updated.delivery.prunableArtifacts.length;
      onToast(
        prunableCnt > 0
          ? `${msg}（检测到 ${prunableCnt} 个更早版本包，可在「历史产物」中一键移入回收站）`
          : msg,
        "success"
      );
    } catch (err) {
      onToast(`归档发版失败: ${String(err)}`, "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleSyncProjectPolicy = async () => {
    setBusyAction("policy");
    try {
      const [msg, updated] =
        await api.syncReleasePolicyToProjectClaudeMd(view.id);
      onViewUpdated(updated);
      onToast(msg, "success");
    } catch (err) {
      onToast(`写入失败: ${String(err)}`, "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleRemoveProjectPolicy = () => {
    onConfirm({
      title: "从本项目 CLAUDE.md 移除发布规范区块",
      description: `将移除 ${view.path}\\CLAUDE.md 中由管理器插入的发布规范标记区块，保留文件内所有其他内容。`,
      confirmLabel: "移除规范区块",
      danger: true,
      onConfirm: async () => {
        setBusyAction("policy");
        try {
          const [msg, updated] =
            await api.removeReleasePolicyFromProjectClaudeMd(view.id);
          onViewUpdated(updated);
          onToast(msg, "info");
        } catch (err) {
          onToast(`移除失败: ${String(err)}`, "error");
        } finally {
          setBusyAction(null);
        }
      },
    });
  };

  const handleEnsureGitignore = async () => {
    setBusyAction("gitignore");
    try {
      const [msg, updated] = await api.ensureReleaseGitignore(view.id);
      onViewUpdated(updated);
      onToast(msg, "success");
    } catch (err) {
      onToast(`更新 .gitignore 失败: ${String(err)}`, "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleTrashArtifacts = (
    paths: string[],
    label: string
  ) => {
    if (paths.length === 0) return;
    onConfirm({
      title: label,
      description: `将把以下 ${paths.length} 个旧产物移入 Windows 回收站（不会永久粉碎，误删可随时还原）：\n${paths
        .slice(0, 8)
        .map((p) => `• ${p.split(/[\\/]/).pop() ?? p}`)
        .join("\n")}${paths.length > 8 ? `\n...等共 ${paths.length} 个` : ""}`,
      confirmLabel: "移入回收站",
      danger: true,
      onConfirm: async () => {
        setBusyAction("trash");
        try {
          const [msg, updated] = await api.trashReleaseArtifacts(view.id, paths);
          onViewUpdated(updated);
          onToast(msg, "success");
        } catch (err) {
          onToast(`清理旧包失败: ${String(err)}`, "error");
        } finally {
          setBusyAction(null);
        }
      },
    });
  };

  const handleCreateTag = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusyAction("tag");
    try {
      const [msg, updated] = await api.createGitTag(
        view.id,
        tagName.trim(),
        tagMsg.trim() || null,
        pushTag
      );
      setTagModalOpen(false);
      setTagMsg("");
      onViewUpdated(updated);
      onToast(msg, "success");
    } catch (err) {
      onToast(`创建 Tag 失败: ${String(err)}`, "error");
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteMergedBranches = () => {
    const list = delivery.mergedBranches;
    if (list.length === 0) return;
    onConfirm({
      title: `安全清理 ${list.length} 个已合并本地分支`,
      description: `仅使用安全删除 \`git branch -d\`（绝不强删未合并分支，且自动跳过 main/master/develop/dev）：\n${list
        .slice(0, 12)
        .map((b) => `• ${b}`)
        .join("\n")}${list.length > 12 ? `\n...等共 ${list.length} 个` : ""}`,
      confirmLabel: "确认清理",
      danger: true,
      onConfirm: async () => {
        setBusyAction("branches");
        try {
          const [msg, updated] = await api.deleteMergedBranches(view.id, list);
          onViewUpdated(updated);
          onToast(msg, "success");
        } catch (err) {
          onToast(`清理分支失败: ${String(err)}`, "error");
        } finally {
          setBusyAction(null);
        }
      },
    });
  };

  const handleLaunchCodeReview = async () => {
    const cmd = view.lastReviewedCommit
      ? `/code-review ${view.lastReviewedCommit}`
      : "/code-review";
    try {
      await copyTextToClipboard(cmd);
      await api.openClaudeInitTerminal(view.path);
      onToast(
        `已打开 Claude 终端并将 "${cmd}" 复制到剪贴板，粘贴回车即可审查`,
        "success"
      );
    } catch (err) {
      onToast(`启动终端失败: ${String(err)}`, "error");
    }
  };

  const handleMarkReviewed = async () => {
    try {
      const updated = await api.markProjectReviewed(view.id);
      onViewUpdated(updated);
      onToast(
        `已记录当前 HEAD (${updated.lastReviewedCommit ?? ""}) 为新的 Review 基准`,
        "success"
      );
    } catch (err) {
      onToast(`记录 Review 基准失败: ${String(err)}`, "error");
    }
  };

  // Compute live preview filename for Release Modal
  const previewExt = relSourcePath
    ? relSourcePath.split(".").pop() || "exe"
    : "exe";
  const cleanPreviewVer = relVersion.trim().replace(/^v/i, "") || "1.0.0";
  const cleanPreviewName = relToolName.trim() || title;
  const cleanPreviewSuffix = relSuffix.trim();
  const previewBase = cleanPreviewSuffix
    ? `${cleanPreviewName}-v${cleanPreviewVer}-${cleanPreviewSuffix}`
    : `${cleanPreviewName}-v${cleanPreviewVer}`;

  const newestArtifact = delivery.artifacts[0] ?? null;

  // Highest-priority 1-click contextual action exposed directly on collapsed bar
  const quickAction =
    delivery.githubState === "ahead"
      ? {
          label:
            busyAction === "push"
              ? "推送中..."
              : `一键推送${delivery.aheadCount > 0 ? ` ↑${delivery.aheadCount}` : ""}`,
          onClick: () => void handleGitPush(),
          className:
            "bg-[var(--accent-solid)] text-white hover:bg-[var(--accent-solid-hover)]",
        }
      : delivery.needsGitignoreReleaseRule
      ? {
          label: busyAction === "gitignore" ? "处理中..." : "补 .gitignore",
          onClick: () => void handleEnsureGitignore(),
          className:
            "border border-amber-500/35 bg-amber-500/12 text-amber-700 hover:bg-amber-500/20 dark:text-amber-300",
        }
      : !view.skipReviewCheck && health.git.initialized && delivery.needsReview
      ? {
          label: "标记已审",
          onClick: () => void handleMarkReviewed(),
          className:
            "border border-emerald-500/35 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300",
        }
      : null;

  return (
    <section className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-4">
      {/* Compact readiness summary with contextual 1-click primary action */}
      <div className="flex w-full flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setDetailsExpanded((v) => !v)}
          className="flex min-w-0 flex-1 flex-wrap items-center gap-3 text-left"
        >
          <h2 className="text-xs font-semibold text-[var(--text-secondary)]">
            交付就绪
          </h2>
          <span
            className={`font-mono text-xs font-medium ${
              readyCount === pipelineSteps.length
                ? "text-emerald-600 dark:text-emerald-400"
                : "text-amber-600 dark:text-amber-400"
            }`}
          >
            {readyCount}/{pipelineSteps.length}
          </span>
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            {pipelineSteps.map((step) => (
              <span
                key={step.label}
                title={`${step.label}：${step.done ? "就绪" : "未就绪"}`}
                className={`inline-flex items-center gap-1 text-[11px] ${
                  step.done
                    ? "text-[var(--text-muted)]"
                    : "font-medium text-amber-600 dark:text-amber-400"
                }`}
              >
                {step.done ? (
                  <CheckCircle2 className="h-3 w-3 text-emerald-500/80" />
                ) : (
                  <Circle className="h-3 w-3" />
                )}
                {step.label}
              </span>
            ))}
          </div>
        </button>

        <div className="flex shrink-0 items-center gap-2">
          {quickAction && (
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={quickAction.onClick}
              className={`inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11px] font-medium transition disabled:opacity-50 ${quickAction.className}`}
            >
              {quickAction.label}
            </button>
          )}
          <button
            type="button"
            onClick={() => setDetailsExpanded((v) => !v)}
            className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
          >
            {detailsExpanded ? "收起" : "查看详情"}
            <ChevronDown
              className={`h-3.5 w-3.5 transition-transform ${
                detailsExpanded ? "rotate-180" : ""
              }`}
            />
          </button>
        </div>
      </div>

      {/* 3 Delivery Cards */}
      {detailsExpanded && (
      <div className="grid grid-cols-1 gap-3 border-t border-[var(--border-hairline)] pt-3 md:grid-cols-3">
        {/* Card 1: GitHub Remote & Push */}
        <div className="flex flex-col justify-between rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3 text-xs">
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                <Cloud className="h-3.5 w-3.5 text-[var(--accent)]" />
                GitHub 远程推送
              </span>
              <span
                className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-medium ${
                  delivery.githubState === "synced"
                    ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-300"
                    : delivery.githubState === "ahead"
                    ? "bg-amber-500/15 text-amber-600 dark:text-amber-300"
                    : delivery.githubState === "non_github_remote"
                    ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                    : "bg-rose-500/15 text-rose-600 dark:text-rose-300"
                }`}
              >
                {delivery.githubState === "synced"
                  ? "已同步"
                  : delivery.githubState === "ahead"
                  ? delivery.aheadCount > 0
                    ? `待推送 +${delivery.aheadCount}`
                    : "未设上游分支"
                  : delivery.githubState === "non_github_remote"
                  ? "非 GitHub 远程"
                  : delivery.githubState === "no_git"
                  ? "无 Git"
                  : "未绑定远程"}
              </span>
            </div>

            <div className="mt-2 space-y-1 text-[11px] text-[var(--text-secondary)]">
              {delivery.remoteUrl ? (
                <div className="truncate font-mono" title={delivery.remoteUrl}>
                  {delivery.remoteUrl}
                </div>
              ) : (
                <div className="text-[var(--text-muted)]">
                  尚未关联 GitHub 远程仓库
                </div>
              )}
              {delivery.behindCount > 0 && (
                <div className="text-amber-600 dark:text-amber-400">
                  落后远程 {delivery.behindCount} 个提交
                </div>
              )}
            </div>
          </div>

          <div className="mt-3 space-y-2">
            <div className="flex flex-wrap gap-1.5">
              {delivery.githubWebUrl && (
                <>
                  <button
                    onClick={() =>
                      api
                        .openUrlInBrowser(delivery.githubWebUrl!)
                        .catch((e) => onToast(String(e), "error"))
                    }
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-[11px] font-medium text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                  >
                    <ExternalLink className="h-3 w-3" />
                    打开仓库
                  </button>
                  <button
                    disabled={busyAction !== null}
                    onClick={handleToggleGithubVisibility}
                    title="通过 gh CLI 查看或切换 GitHub 仓库公开/私有状态"
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)] disabled:opacity-50"
                  >
                    {ghVisibility === "PUBLIC" ? (
                      <Globe className="h-3 w-3 text-emerald-500" />
                    ) : (
                      <Lock className="h-3 w-3 text-amber-500" />
                    )}
                    {busyAction === "gh-vis"
                      ? "查询中..."
                      : ghVisibility
                      ? ghVisibility === "PUBLIC"
                        ? "公开 · 切换"
                        : "私有 · 切换"
                      : "公开/私有"}
                  </button>
                </>
              )}
              {delivery.githubState === "ahead" && (
                <button
                  disabled={busyAction !== null}
                  onClick={handleGitPush}
                  className="inline-flex items-center gap-1 rounded-md bg-[var(--accent-solid)] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-50"
                >
                  <UploadCloud className="h-3 w-3" />
                  {busyAction === "push" ? "推送中..." : "一键 git push"}
                </button>
              )}
              {delivery.githubState === "no_remote" && health.git.initialized && (
                <button
                  disabled={busyAction !== null}
                  onClick={() => {
                    setGhRepoName(view.folderName);
                    setGhPrivate(true);
                    setGhModalOpen(true);
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
                >
                  <Cloud className="h-3 w-3" />
                  创建 GitHub 仓库并推送
                </button>
              )}
            </div>
            <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
              <input
                type="checkbox"
                checked={view.skipGithubCheck}
                onChange={(e) =>
                  toggleExemption("skipGithubCheck", e.target.checked)
                }
                className="rounded accent-[var(--accent-solid)]"
              />
              仅本地项目（豁免推送提醒）
            </label>
          </div>
        </div>

        {/* Card 2: Three-Source Version & Release Artifact Naming */}
        <div className="flex flex-col justify-between rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3 text-xs">
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                <Package className="h-3.5 w-3.5 text-violet-500" />
                版本与交付产物
              </span>
              <span className="font-mono text-[10px] text-[var(--text-muted)]">
                {delivery.branchCount} 分支
              </span>
            </div>

            <div className="mt-2 space-y-1 text-[11px] text-[var(--text-secondary)]">
              <div className="flex justify-between gap-2">
                <span className="text-[var(--text-muted)]">Git Tag</span>
                <span className="truncate font-mono text-[var(--text-primary)]">
                  {delivery.latestTag
                    ? `${delivery.latestTag}${
                        delivery.commitsSinceTag
                          ? ` (+${delivery.commitsSinceTag})`
                          : ""
                      }`
                    : delivery.totalCommits > 0
                    ? `未打 Tag (${delivery.totalCommits})`
                    : "—"}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[var(--text-muted)]">清单版本</span>
                <span
                  className="truncate font-mono text-[var(--text-primary)]"
                  title={delivery.manifestFiles.join(", ") || "未检测到版本清单"}
                >
                  {delivery.declaredVersion
                    ? `v${delivery.declaredVersion}`
                    : "无清单"}
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="shrink-0 text-[var(--text-muted)]">最新产物</span>
                {newestArtifact ? (
                  <span
                    className={`truncate font-mono ${
                      newestArtifact.parsedVersion
                        ? "text-[var(--text-primary)]"
                        : "text-amber-600 dark:text-amber-400"
                    }`}
                    title={newestArtifact.relativePath}
                  >
                    {newestArtifact.name}
                  </span>
                ) : (
                  <span className="text-[var(--text-muted)]">无安装包/产物</span>
                )}
              </div>

              {!delivery.versionConsistent && delivery.versionMismatchDetail && (
                <div className="mt-1 flex items-start gap-1 rounded bg-amber-500/12 px-2 py-1 text-[10px] text-amber-700 dark:text-amber-300">
                  <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                  <span>版本不一致：{delivery.versionMismatchDetail}</span>
                </div>
              )}
              {delivery.hasUnversionedArtifact && (
                <div className="mt-1 flex items-start gap-1 rounded bg-amber-500/12 px-2 py-1 text-[10px] text-amber-700 dark:text-amber-300">
                  <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
                  <span>最新交付产物文件名未带版本号</span>
                </div>
              )}
              {delivery.needsGitignoreReleaseRule && (
                <div className="mt-1 flex items-center justify-between gap-2 rounded bg-amber-500/12 px-2 py-1 text-[10px] text-amber-700 dark:text-amber-300">
                  <span>.gitignore 未忽略 release/ 二进制包</span>
                  <button
                    disabled={busyAction !== null}
                    onClick={handleEnsureGitignore}
                    className="shrink-0 font-semibold underline hover:text-amber-900 dark:hover:text-amber-200"
                  >
                    一键补齐
                  </button>
                </div>
              )}
              {delivery.mergedBranches.length > 0 && (
                <div className="flex items-center justify-between pt-0.5 text-amber-600 dark:text-amber-400">
                  <span className="inline-flex items-center gap-1">
                    <GitBranch className="h-3 w-3" />
                    可清理已合并分支
                  </span>
                  <span className="font-mono font-semibold">
                    {delivery.mergedBranches.length} 个
                  </span>
                </div>
              )}
            </div>
          </div>

          <div className="mt-3 space-y-2">
            <div className="flex flex-wrap gap-1.5">
              <button
                disabled={busyAction !== null}
                onClick={openReleaseModal}
                className="inline-flex items-center gap-1 rounded-md bg-violet-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-violet-700 disabled:opacity-50"
              >
                <Package className="h-3 w-3" />
                规范命名归档
              </button>
              {delivery.releaseDirArtifacts.length > 0 && (
                <button
                  disabled={busyAction !== null}
                  onClick={() => setHistoryModalOpen(true)}
                  className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium ${
                    delivery.prunableArtifacts.length > 0
                      ? "border-amber-500/40 bg-amber-500/12 text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
                      : "border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                  }`}
                >
                  <History className="h-3 w-3" />
                  历史包 ({delivery.releaseDirArtifacts.length})
                </button>
              )}
              {health.git.initialized && delivery.totalCommits > 0 && (
                <button
                  disabled={busyAction !== null}
                  onClick={() => {
                    setTagName(
                      delivery.declaredVersion
                        ? `v${delivery.declaredVersion}`
                        : "v0.1.0"
                    );
                    setPushTag(delivery.githubState !== "no_remote");
                    setTagModalOpen(true);
                  }}
                  className="inline-flex items-center gap-1 rounded-md border border-violet-500/35 bg-violet-500/10 px-2 py-1 text-[11px] font-medium text-violet-700 hover:bg-violet-500/20 dark:text-violet-300"
                >
                  <Tag className="h-3 w-3" />
                  打 Tag
                </button>
              )}
              {delivery.mergedBranches.length > 0 && (
                <button
                  disabled={busyAction !== null}
                  onClick={handleDeleteMergedBranches}
                  className="inline-flex items-center gap-1 rounded-md border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-[11px] font-medium text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
                >
                  <Trash2 className="h-3 w-3" />
                  清理分支 ({delivery.mergedBranches.length})
                </button>
              )}
              <button
                disabled={busyAction !== null}
                onClick={handleSyncProjectPolicy}
                title="将你的版本与发布规范按需写入本项目 CLAUDE.md（不污染全局）"
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-medium ${
                  delivery.releasePolicyInClaudeMd
                    ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                    : "border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)]"
                }`}
              >
                <FileCheck2 className="h-3 w-3" />
                {delivery.releasePolicyInClaudeMd
                  ? "已写入规范 · 更新"
                  : "写入项目规范"}
              </button>
              {delivery.releasePolicyInClaudeMd && (
                <button
                  disabled={busyAction !== null}
                  onClick={handleRemoveProjectPolicy}
                  title="从本项目 CLAUDE.md 移除发布规范区块"
                  className="rounded-md border border-[var(--border-hairline)] px-1.5 py-1 text-[11px] text-[var(--text-muted)] hover:border-rose-500/40 hover:text-rose-500"
                >
                  移除规范
                </button>
              )}
            </div>
            <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
              <input
                type="checkbox"
                checked={view.skipVersionCheck}
                onChange={(e) =>
                  toggleExemption("skipVersionCheck", e.target.checked)
                }
                className="rounded accent-[var(--accent-solid)]"
              />
              豁免版本与产物提醒
            </label>
          </div>
        </div>

        {/* Card 3: Code Review Anchor */}
        <div className="flex flex-col justify-between rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3 text-xs">
          <div>
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
                <ShieldCheck className="h-3.5 w-3.5 text-emerald-500" />
                Code Review 状态
              </span>
              <span
                className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-medium ${
                  !health.git.initialized || delivery.totalCommits === 0
                    ? "bg-zinc-500/15 text-zinc-500"
                    : delivery.needsReview
                    ? "bg-amber-500/15 text-amber-600 dark:text-amber-300"
                    : "bg-emerald-500/15 text-emerald-600 dark:text-emerald-300"
                }`}
              >
                {!health.git.initialized || delivery.totalCommits === 0
                  ? "无提交"
                  : delivery.needsReview
                  ? "待 Review"
                  : "已审查"}
              </span>
            </div>

            <div className="mt-2 space-y-1 text-[11px] text-[var(--text-secondary)]">
              <div className="flex justify-between">
                <span className="text-[var(--text-muted)]">审查基准点</span>
                <span className="font-mono text-[var(--text-primary)]">
                  {view.lastReviewedCommit
                    ? `${view.lastReviewedCommit} (${formatRelativeTime(
                        view.lastReviewedAt
                      )})`
                    : "未记录"}
                </span>
              </div>
              {delivery.reviewReason && (
                <div className="text-amber-600 dark:text-amber-400">
                  {delivery.reviewReason}
                </div>
              )}
              {!delivery.reviewReason &&
                delivery.commitsSinceReview !== null && (
                  <div className="text-[var(--text-muted)]">
                    距基准新增 {delivery.commitsSinceReview} 次提交
                  </div>
                )}
            </div>
          </div>

          <div className="mt-3 space-y-2">
            <div className="flex flex-wrap gap-1.5">
              {health.git.initialized && (
                <>
                  <button
                    onClick={handleLaunchCodeReview}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2.5 py-1 text-[11px] font-medium text-[var(--accent)] hover:bg-[var(--accent-soft-hover)]"
                  >
                    <Play className="h-3 w-3" />
                    发起 /code-review
                  </button>
                  {delivery.headCommit && (
                    <button
                      onClick={handleMarkReviewed}
                      className="inline-flex items-center gap-1 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-2 py-1 text-[11px] font-medium text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                    >
                      <CheckCircle2 className="h-3 w-3" />
                      标记已审
                    </button>
                  )}
                </>
              )}
            </div>
            <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
              <input
                type="checkbox"
                checked={view.skipReviewCheck}
                onChange={(e) =>
                  toggleExemption("skipReviewCheck", e.target.checked)
                }
                className="rounded accent-[var(--accent-solid)]"
              />
              豁免 Code Review 提醒
            </label>
          </div>
        </div>
      </div>
      )}

      {/* Release History & Recycle Bin Cleanup Modal */}
      {historyModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
          onClick={() => setHistoryModalOpen(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-[80vh] w-full max-w-2xl flex-col overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] shadow-2xl"
          >
            <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-5 py-3.5">
              <div>
                <h3 className="flex items-center gap-2 text-sm font-semibold text-[var(--text-primary)]">
                  <History className="h-4 w-4 text-violet-500" />
                  release/ 历史归档产物（{delivery.releaseVersionCount} 个版本 ·{" "}
                  {delivery.releaseDirArtifacts.length} 个文件）
                </h3>
                <p className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                  删除操作均移入 Windows 回收站，误删可随时还原
                </p>
              </div>
              <button
                onClick={() => setHistoryModalOpen(false)}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {delivery.prunableArtifacts.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/25 bg-amber-500/10 px-5 py-2.5 text-xs">
                <span className="text-amber-700 dark:text-amber-300">
                  按当前保留策略，有{" "}
                  <strong>{delivery.prunableArtifacts.length}</strong>{" "}
                  个较早版本的旧包可清理
                </span>
                <button
                  disabled={busyAction !== null}
                  onClick={() =>
                    handleTrashArtifacts(
                      delivery.prunableArtifacts.map((a) => a.fullPath),
                      `按保留策略清理 ${delivery.prunableArtifacts.length} 个旧版本包`
                    )
                  }
                  className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-3 py-1 text-xs font-medium text-white hover:bg-amber-700 disabled:opacity-50"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  一键清理旧包（移入回收站）
                </button>
              </div>
            )}

            <div className="flex-1 divide-y divide-[var(--border-hairline)] overflow-y-auto px-5 py-2">
              {delivery.releaseDirArtifacts.map((art) => {
                const isPrunable = delivery.prunableArtifacts.some(
                  (p) => p.fullPath === art.fullPath
                );
                const sizeMb = (art.sizeBytes / 1024 / 1024).toFixed(2);
                return (
                  <div
                    key={art.fullPath}
                    className="flex items-center justify-between gap-3 py-2.5 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate font-mono font-medium text-[var(--text-primary)]">
                          {art.name}
                        </span>
                        {art.parsedVersion ? (
                          <span className="rounded bg-violet-500/12 px-1.5 py-0.5 font-mono text-[10px] text-violet-700 dark:text-violet-300">
                            v{art.parsedVersion}
                          </span>
                        ) : (
                          <span className="rounded bg-amber-500/12 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
                            无版本号
                          </span>
                        )}
                        {isPrunable && (
                          <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
                            超出保留数
                          </span>
                        )}
                      </div>
                      <div className="mt-0.5 flex items-center gap-2 font-mono text-[11px] text-[var(--text-muted)]">
                        <span>{sizeMb} MB</span>
                        <span>·</span>
                        <span>{formatRelativeTime(art.modifiedTs)}</span>
                      </div>
                    </div>
                    <button
                      disabled={busyAction !== null}
                      onClick={() =>
                        handleTrashArtifacts(
                          [art.fullPath],
                          `将 ${art.name} 移入回收站`
                        )
                      }
                      title="移入 Windows 回收站"
                      className="rounded-md p-1.5 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                );
              })}
            </div>

            <div className="flex items-center justify-between border-t border-[var(--border-hairline)] px-5 py-3 text-xs">
              {delivery.needsGitignoreReleaseRule ? (
                <button
                  disabled={busyAction !== null}
                  onClick={handleEnsureGitignore}
                  className="inline-flex items-center gap-1 text-amber-600 hover:underline dark:text-amber-400"
                >
                  <FileCheck2 className="h-3.5 w-3.5" />
                  一键补齐 .gitignore 忽略 release/ 二进制包
                </button>
              ) : (
                <span className="text-[11px] text-[var(--text-muted)]">
                  .gitignore 已合规或未启用 Git
                </span>
              )}
              <button
                onClick={() => setHistoryModalOpen(false)}
                className="rounded-lg border border-[var(--border-hairline)] px-3 py-1 text-xs text-[var(--text-secondary)]"
              >
                关闭
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Release Artifact Naming & Archive Modal */}
      {releaseModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
          onClick={() => setReleaseModalOpen(false)}
        >
          <form
            onSubmit={handleArchiveRelease}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg space-y-4 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Package className="h-4 w-4 text-violet-500" />
                <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                  安装包 / 工具规范命名并归档发布
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setReleaseModalOpen(false)}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="space-y-3 text-xs">
              {/* Source artifact picker */}
              <div>
                <label className="mb-1 block font-medium text-[var(--text-secondary)]">
                  源构建产物（复制归档到 release/，不破坏原文件）
                </label>
                <div className="flex gap-1.5">
                  <select
                    value={relSourcePath}
                    onChange={(e) => {
                      const val = e.target.value;
                      setRelSourcePath(val);
                      if (val.toLowerCase().endsWith(".zip")) {
                        setRelAlsoZip(false);
                      }
                    }}
                    className="min-w-0 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-mono text-xs text-[var(--text-primary)] focus:border-violet-500 focus:outline-none"
                  >
                    <option value="">（不归档文件，仅同步清单 / 打 Tag）</option>
                    {delivery.artifacts.map((art) => (
                      <option key={art.fullPath} value={art.fullPath}>
                        {art.relativePath}
                      </option>
                    ))}
                    {relSourcePath &&
                      !delivery.artifacts.some(
                        (a) => a.fullPath === relSourcePath
                      ) && (
                        <option value={relSourcePath}>{relSourcePath}</option>
                      )}
                  </select>
                  <button
                    type="button"
                    onClick={async () => {
                      const picked = await api.pickArtifactFile(view.path);
                      if (picked) {
                        setRelSourcePath(picked);
                        if (picked.toLowerCase().endsWith(".zip")) {
                          setRelAlsoZip(false);
                        }
                      }
                    }}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] hover:bg-[var(--surface-subtle)]"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    选文件
                  </button>
                </div>
              </div>

              {/* Tool name + Version with bump buttons */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block font-medium text-[var(--text-secondary)]">
                    工具名称
                  </label>
                  <input
                    required
                    value={relToolName}
                    onChange={(e) => setRelToolName(e.target.value)}
                    placeholder="如：AI项目管理器"
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 text-[var(--text-primary)] focus:border-violet-500 focus:outline-none"
                  />
                </div>
                <div>
                  <div className="mb-1 flex items-center justify-between">
                    <label className="font-medium text-[var(--text-secondary)]">
                      版本号 (X.Y.Z)
                    </label>
                    <div className="flex items-center gap-1">
                      {(
                        [
                          ["patch", "+Patch"],
                          ["minor", "+Minor"],
                          ["major", "+Major"],
                        ] as const
                      ).map(([part, lbl]) => (
                        <button
                          key={part}
                          type="button"
                          onClick={() =>
                            setRelVersion(bumpSemver(relVersion, part))
                          }
                          className="rounded border border-[var(--border-hairline)] bg-[var(--surface-base)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)] hover:border-violet-500 hover:text-violet-600"
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  </div>
                  <input
                    required
                    value={relVersion}
                    onChange={(e) => setRelVersion(e.target.value)}
                    placeholder="1.1.0"
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 font-mono text-[var(--text-primary)] focus:border-violet-500 focus:outline-none"
                  />
                </div>
              </div>

              {/* Optional Suffix */}
              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label className="font-medium text-[var(--text-secondary)]">
                    可选后缀
                  </label>
                  <div className="flex items-center gap-1">
                    {SUFFIX_PRESETS.map((preset) => (
                      <button
                        key={preset || "none"}
                        type="button"
                        onClick={() => setRelSuffix(preset)}
                        className={`rounded border px-1.5 py-0.5 text-[10px] ${
                          relSuffix === preset
                            ? "border-violet-500 bg-violet-500/12 text-violet-700 dark:text-violet-300"
                            : "border-[var(--border-hairline)] text-[var(--text-muted)]"
                        }`}
                      >
                        {preset || "无后缀"}
                      </button>
                    ))}
                  </div>
                </div>
                <input
                  value={relSuffix}
                  onChange={(e) => setRelSuffix(e.target.value)}
                  placeholder="留空则不加后缀（例如：便携版 / 安装程序 / win64）"
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 text-[var(--text-primary)] focus:border-violet-500 focus:outline-none"
                />
              </div>

              {/* Output Preview */}
              {relSourcePath && (
                <div className="rounded-lg border border-violet-500/30 bg-violet-500/8 px-3 py-2 font-mono text-[11px] text-violet-700 dark:text-violet-300">
                  <div>输出预览：release\{previewBase}.{previewExt}</div>
                  {relAlsoZip && !previewExt.toLowerCase().endsWith("zip") && (
                    <div className="mt-0.5">
                      压缩预览：release\{previewBase}.zip
                    </div>
                  )}
                </div>
              )}

              {/* Checkboxes */}
              <div className="space-y-1.5 pt-1">
                {relSourcePath && !previewExt.toLowerCase().endsWith("zip") && (
                  <label className="flex cursor-pointer items-center gap-2 text-[var(--text-secondary)]">
                    <input
                      type="checkbox"
                      checked={relAlsoZip}
                      onChange={(e) => setRelAlsoZip(e.target.checked)}
                      className="rounded accent-violet-600"
                    />
                    同时打包为便携 .zip（若同目录含 aipm.exe 将自动一并打入）
                  </label>
                )}
                {delivery.manifestFiles.length > 0 && (
                  <label className="flex cursor-pointer items-center gap-2 text-[var(--text-secondary)]">
                    <input
                      type="checkbox"
                      checked={relSyncManifests}
                      onChange={(e) => setRelSyncManifests(e.target.checked)}
                      className="rounded accent-violet-600"
                    />
                    同步更新项目清单版本号（{delivery.manifestFiles.join(", ")}）
                  </label>
                )}
                {health.git.initialized && delivery.totalCommits > 0 && (
                  <>
                    <label className="flex cursor-pointer items-center gap-2 text-[var(--text-secondary)]">
                      <input
                        type="checkbox"
                        checked={relCreateTag}
                        onChange={(e) => setRelCreateTag(e.target.checked)}
                        className="rounded accent-violet-600"
                      />
                      同步打 Git Tag（v{cleanPreviewVer}）
                    </label>
                    {relCreateTag && delivery.remoteUrl && (
                      <label className="ml-5 flex cursor-pointer items-center gap-2 text-[var(--text-muted)]">
                        <input
                          type="checkbox"
                          checked={relPushTag}
                          onChange={(e) => setRelPushTag(e.target.checked)}
                          className="rounded accent-violet-600"
                        />
                        同时推送该 Tag 到 origin
                      </label>
                    )}
                  </>
                )}
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setReleaseModalOpen(false)}
                className="rounded-lg border border-[var(--border-hairline)] px-3 py-1.5 text-xs text-[var(--text-secondary)]"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={busyAction !== null}
                className="rounded-lg bg-violet-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-violet-700 disabled:opacity-50"
              >
                {busyAction === "release" ? "归档处理中..." : "执行规范归档"}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Create GitHub Repo Modal */}
      {ghModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
          onClick={() => setGhModalOpen(false)}
        >
          <form
            onSubmit={handleCreateGithubRepo}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md space-y-4 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                通过 gh 创建 GitHub 仓库并推送
              </h3>
              <button
                type="button"
                onClick={() => setGhModalOpen(false)}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 text-xs">
              <div>
                <label className="mb-1 block font-medium text-[var(--text-secondary)]">
                  GitHub 仓库名（英文/连字符更佳，不含空格）
                </label>
                <input
                  required
                  value={ghRepoName}
                  onChange={(e) => setGhRepoName(e.target.value)}
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 font-mono text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
              </div>
              <div className="space-y-2">
                <div className="font-medium text-[var(--text-secondary)]">
                  仓库可见性
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <label
                    className={`flex cursor-pointer items-start gap-2 rounded-lg border p-2.5 transition ${
                      ghPrivate
                        ? "border-[var(--accent)] bg-[var(--accent-soft)]"
                        : "border-[var(--border-hairline)] bg-[var(--surface-base)]"
                    }`}
                  >
                    <input
                      type="radio"
                      name="gh-vis"
                      checked={ghPrivate}
                      onChange={() => setGhPrivate(true)}
                      className="mt-0.5 accent-[var(--accent-solid)]"
                    />
                    <div>
                      <div className="flex items-center gap-1 font-medium text-[var(--text-primary)]">
                        <Lock className="h-3 w-3 text-amber-500" />
                        私有仓库（默认）
                      </div>
                      <div className="mt-0.5 text-[10px] text-[var(--text-muted)]">
                        仅自己与授权协作者可见
                      </div>
                    </div>
                  </label>
                  <label
                    className={`flex cursor-pointer items-start gap-2 rounded-lg border p-2.5 transition ${
                      !ghPrivate
                        ? "border-emerald-500 bg-emerald-500/10"
                        : "border-[var(--border-hairline)] bg-[var(--surface-base)]"
                    }`}
                  >
                    <input
                      type="radio"
                      name="gh-vis"
                      checked={!ghPrivate}
                      onChange={() => setGhPrivate(false)}
                      className="mt-0.5 accent-emerald-600"
                    />
                    <div>
                      <div className="flex items-center gap-1 font-medium text-[var(--text-primary)]">
                        <Globe className="h-3 w-3 text-emerald-500" />
                        公开仓库 (Public)
                      </div>
                      <div className="mt-0.5 text-[10px] text-[var(--text-muted)]">
                        互联网所有人可读开源库
                      </div>
                    </div>
                  </label>
                </div>
                {!ghPrivate && (
                  <div className="flex items-start gap-1.5 rounded-lg border border-amber-500/35 bg-amber-500/10 p-2 text-[11px] text-amber-700 dark:text-amber-300">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>
                      公开前请确认仓库和历史 commit 中不含 API 密钥、环境变量或敏感业务底稿数据。
                    </span>
                  </div>
                )}
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setGhModalOpen(false)}
                className="rounded-lg border border-[var(--border-hairline)] px-3 py-1.5 text-xs text-[var(--text-secondary)]"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={busyAction !== null}
                className="rounded-lg bg-[var(--accent-solid)] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[var(--accent-solid-hover)] disabled:opacity-50"
              >
                {busyAction === "gh" ? "创建并推送中..." : "创建并推送"}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Create Git Tag Modal */}
      {tagModalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
          onClick={() => setTagModalOpen(false)}
        >
          <form
            onSubmit={handleCreateTag}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md space-y-4 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-5 shadow-2xl"
          >
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                创建版本 Tag
              </h3>
              <button
                type="button"
                onClick={() => setTagModalOpen(false)}
                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="space-y-3 text-xs">
              <div>
                <label className="mb-1 block font-medium text-[var(--text-secondary)]">
                  Tag 名称（如 v0.2.0）
                </label>
                <input
                  required
                  value={tagName}
                  onChange={(e) => setTagName(e.target.value)}
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 font-mono text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block font-medium text-[var(--text-secondary)]">
                  版本说明（可选，填写则创建附注 Tag）
                </label>
                <input
                  value={tagMsg}
                  onChange={(e) => setTagMsg(e.target.value)}
                  placeholder="例如：完成交付就绪度闭环"
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-1.5 text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
              </div>
              {delivery.remoteUrl && (
                <label className="flex cursor-pointer items-center gap-2 text-[var(--text-secondary)]">
                  <input
                    type="checkbox"
                    checked={pushTag}
                    onChange={(e) => setPushTag(e.target.checked)}
                    className="rounded accent-[var(--accent-solid)]"
                  />
                  创建后同时推送 Tag 到 origin
                </label>
              )}
            </div>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setTagModalOpen(false)}
                className="rounded-lg border border-[var(--border-hairline)] px-3 py-1.5 text-xs text-[var(--text-secondary)]"
              >
                取消
              </button>
              <button
                type="submit"
                disabled={busyAction !== null}
                className="rounded-lg bg-violet-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-violet-700 disabled:opacity-50"
              >
                {busyAction === "tag" ? "创建中..." : "创建 Tag"}
              </button>
            </div>
          </form>
        </div>
      )}
    </section>
  );
}
