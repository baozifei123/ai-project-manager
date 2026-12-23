import {
  Award,
  Check,
  ClipboardPaste,
  Copy,
  ExternalLink,
  FolderOpen,
  Image as ImageIcon,
  Layers,
  Package,
  Plus,
  RotateCcw,
  Sparkles,
  Star,
  Terminal,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, copyTextToClipboard } from "../../api";
import {
  formatBytesCompact,
  formatShortDate,
  getPitchSourceLabel,
  getShowcaseCategoryMeta,
  SHOWCASE_CATEGORIES,
  type OptimisticShowcasePatch,
} from "../../lib/showcaseUtils";
import type {
  ShipLogEvent,
  ShowcaseCategory,
  ShowcaseInclusion,
  ShowcaseItem,
} from "../../types";
import type { DetailTab } from "../ProjectDetailPage";

interface ShowcaseDetailDrawerProps {
  item: ShowcaseItem | null;
  milestones: ShipLogEvent[];
  onClose: () => void;
  onOpenProjectDetail?: (projectId: string) => void;
  onOpenProjectTab?: (projectId: string, tab: DetailTab) => void;
  onPatchSnapshot?: (patch: OptimisticShowcasePatch) => void;
  onMutated: () => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

async function compressImageBlobToDataUrl(blob: Blob): Promise<string> {
  const rawUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(blob);
  });

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("解码图片失败"));
    el.src = rawUrl;
  });

  const maxW = 1200;
  const maxH = 720;
  const scale = Math.min(1, maxW / img.width, maxH / img.height);
  const w = Math.max(1, Math.round(img.width * scale));
  const h = Math.max(1, Math.round(img.height * scale));

  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return rawUrl;
  ctx.drawImage(img, 0, 0, w, h);

  const webp = canvas.toDataURL("image/webp", 0.86);
  if (webp.startsWith("data:image/webp;base64,")) {
    return webp;
  }
  return canvas.toDataURL("image/png");
}

export function ShowcaseDetailDrawer({
  item,
  milestones,
  onClose,
  onOpenProjectDetail,
  onOpenProjectTab,
  onPatchSnapshot,
  onMutated,
  onToast,
}: ShowcaseDetailDrawerProps) {
  const [pitchDraft, setPitchDraft] = useState("");
  const [categoryDraft, setCategoryDraft] = useState<ShowcaseCategory | "auto">("auto");
  const [highlightsDraft, setHighlightsDraft] = useState<string[]>([]);
  const [newHighlight, setNewHighlight] = useState("");
  const [groupDraft, setGroupDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [uploadingCover, setUploadingCover] = useState(false);

  // Manual milestone quick form
  const [msOpen, setMsOpen] = useState(false);
  const [msDate, setMsDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [msVersion, setMsVersion] = useState("");
  const [msTitle, setMsTitle] = useState("");
  const [msDetail, setMsDetail] = useState("");
  const [msBusy, setMsBusy] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!item) return;
    setPitchDraft(item.pitchSource === "manual" ? item.pitch : "");
    setCategoryDraft(item.categoryOverridden ? item.category : "auto");
    setHighlightsDraft(item.highlights);
    setGroupDraft(item.groupName ?? "");
    setNewHighlight("");
    setMsOpen(false);
    setMsDate(new Date().toISOString().slice(0, 10));
    setMsVersion(item.latestVersion ?? "");
    setMsTitle("");
    setMsDetail("");
  }, [item]);

  useEffect(() => {
    if (!item) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [item, onClose]);

  const handleUploadBlob = useCallback(
    async (blob: Blob) => {
      if (!item || uploadingCover) return;
      setUploadingCover(true);
      try {
        const dataUrl = await compressImageBlobToDataUrl(blob);
        onPatchSnapshot?.({
          itemKey: item.itemKey,
          itemKind: item.itemKind,
          coverDataUrl: dataUrl,
        });
        await api.setShowcaseCover(item.itemKey, item.itemKind, dataUrl);
        onToast("封面截图已保存（存放在软件数据目录，不污染项目仓库）", "success");
        onMutated();
      } catch (err) {
        onPatchSnapshot?.({
          itemKey: item.itemKey,
          itemKind: item.itemKind,
          coverDataUrl: item.coverDataUrl,
        });
        onToast(`保存封面失败: ${String(err)}`, "error");
      } finally {
        setUploadingCover(false);
      }
    },
    [item, uploadingCover, onPatchSnapshot, onToast, onMutated]
  );

  // Support Ctrl+V pasting screenshots directly while the drawer is open
  useEffect(() => {
    if (!item) return;
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const clipItem of Array.from(items)) {
        if (clipItem.type.startsWith("image/")) {
          const blob = clipItem.getAsFile();
          if (blob) {
            e.preventDefault();
            void handleUploadBlob(blob);
            return;
          }
        }
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [item, handleUploadBlob]);

  const itemMilestones = useMemo(
    () => (item ? milestones.filter((m) => m.itemKey === item.itemKey) : []),
    [item, milestones]
  );

  if (!item) return null;

  const catMeta = getShowcaseCategoryMeta(item.category);

  const handleToggleFlagship = async () => {
    const nextFlagship = !item.isFlagship;
    const nextInclusion: ShowcaseInclusion | undefined =
      nextFlagship && !item.isIncluded ? "include" : undefined;
    onPatchSnapshot?.({
      itemKey: item.itemKey,
      itemKind: item.itemKind,
      isFlagship: nextFlagship,
      inclusion: nextInclusion,
    });
    setSaving(true);
    try {
      await api.upsertShowcaseOverride({
        itemKey: item.itemKey,
        itemKind: item.itemKind,
        isFlagship: nextFlagship,
        inclusion: nextInclusion,
      });
      onToast(
        nextFlagship ? `已将「${item.title}」置顶为代表作` : "已取消代表作置顶",
        "success"
      );
      onMutated();
    } catch (err) {
      onPatchSnapshot?.({
        itemKey: item.itemKey,
        itemKind: item.itemKind,
        isFlagship: item.isFlagship,
        inclusion: item.inclusion,
      });
      onToast(`操作失败: ${String(err)}`, "error");
    } finally {
      setSaving(false);
    }
  };

  const handleInclusionChange = async (inclusion: ShowcaseInclusion) => {
    if (item.inclusion === inclusion) return;
    onPatchSnapshot?.({
      itemKey: item.itemKey,
      itemKind: item.itemKind,
      inclusion,
      isFlagship: inclusion === "exclude" ? false : undefined,
    });
    setSaving(true);
    try {
      await api.upsertShowcaseOverride({
        itemKey: item.itemKey,
        itemKind: item.itemKind,
        inclusion,
        isFlagship: inclusion === "exclude" ? false : undefined,
      });
      onToast("已更新成果榜收录状态", "success");
      onMutated();
    } catch (err) {
      onPatchSnapshot?.({
        itemKey: item.itemKey,
        itemKind: item.itemKind,
        inclusion: item.inclusion,
        isFlagship: item.isFlagship,
      });
      onToast(`更新失败: ${String(err)}`, "error");
    } finally {
      setSaving(false);
    }
  };

  const handleSaveProfile = async () => {
    setSaving(true);
    const trimmedPitch = pitchDraft.trim();
    const pendingHl = newHighlight.trim();
    const nextHighlights = pendingHl
      ? [...highlightsDraft, pendingHl].slice(0, 8)
      : highlightsDraft;
    const nextCat = categoryDraft === "auto" ? null : categoryDraft;
    const nextGroup =
      item.itemKind !== "project" ? groupDraft.trim() || null : undefined;
    onPatchSnapshot?.({
      itemKey: item.itemKey,
      itemKind: item.itemKind,
      category: nextCat,
      pitch: trimmedPitch.length > 0 ? trimmedPitch : null,
      highlights: nextHighlights,
      groupName: nextGroup,
    });
    try {
      await api.upsertShowcaseOverride({
        itemKey: item.itemKey,
        itemKind: item.itemKind,
        category: nextCat,
        pitch: trimmedPitch.length > 0 ? trimmedPitch : null,
        highlights: nextHighlights,
        groupOverride: nextGroup,
      });
      setNewHighlight("");
      onToast("成果卡片展示信息已保存", "success");
      onMutated();
    } catch (err) {
      onToast(`保存失败: ${String(err)}`, "error");
      onMutated();
    } finally {
      setSaving(false);
    }
  };

  const handleAddHighlight = () => {
    const t = newHighlight.trim();
    if (!t || highlightsDraft.length >= 8) return;
    if (!highlightsDraft.includes(t)) {
      setHighlightsDraft((prev) => [...prev, t]);
    }
    setNewHighlight("");
  };

  const handleClearCover = async () => {
    if (uploadingCover) return;
    setUploadingCover(true);
    onPatchSnapshot?.({
      itemKey: item.itemKey,
      itemKind: item.itemKind,
      coverDataUrl: null,
    });
    try {
      await api.setShowcaseCover(item.itemKey, item.itemKind, null);
      onToast("已移除封面图", "info");
      onMutated();
    } catch (err) {
      onPatchSnapshot?.({
        itemKey: item.itemKey,
        itemKind: item.itemKind,
        coverDataUrl: item.coverDataUrl,
      });
      onToast(`移除封面失败: ${String(err)}`, "error");
    } finally {
      setUploadingCover(false);
    }
  };

  const handleAddMilestone = async () => {
    if (!msTitle.trim() || msBusy) return;
    setMsBusy(true);
    try {
      await api.addShowcaseMilestone({
        itemKey: item.itemKey,
        date: msDate,
        version: msVersion.trim() || null,
        title: msTitle.trim(),
        detail: msDetail.trim() || null,
      });
      setMsOpen(false);
      setMsTitle("");
      setMsDetail("");
      onToast("已添加里程碑记录", "success");
      onMutated();
    } catch (err) {
      onToast(`添加里程碑失败: ${String(err)}`, "error");
    } finally {
      setMsBusy(false);
    }
  };

  const handleDeleteMilestone = async (id: string) => {
    try {
      await api.deleteShowcaseMilestone(id);
      onToast("已删除该手工里程碑", "info");
      onMutated();
    } catch (err) {
      onToast(`删除失败: ${String(err)}`, "error");
    }
  };

  const primaryOpenTarget =
    item.artifacts[0]?.fullPath?.trim() ||
    item.deliveryDirPath ||
    item.projectPath;
  const primaryOpenIsArtifact = Boolean(item.artifacts[0]?.fullPath?.trim());

  const handleOpenDeliveryDir = async () => {
    if (!primaryOpenTarget) return;
    try {
      await api.openInExplorer(primaryOpenTarget);
    } catch (err) {
      onToast(`打开目录失败: ${String(err)}`, "error");
    }
  };

  const handleRevealArtifact = async (fullPath: string) => {
    try {
      await api.openInExplorer(fullPath);
    } catch (err) {
      onToast(`定位文件失败: ${String(err)}`, "error");
    }
  };

  const handleCopyText = async (text: string, label: string) => {
    try {
      await copyTextToClipboard(text);
      onToast(`已复制${label}`, "success");
    } catch (err) {
      onToast(`复制失败: ${String(err)}`, "error");
    }
  };

  const drawerContent = (
    <div
      data-testid="showcase-detail-drawer"
      className="fixed inset-0 z-50 flex justify-end bg-black/35 backdrop-blur-[1px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside className="flex h-full min-h-0 w-full max-w-[540px] flex-col border-l border-[var(--border-strong)] bg-[var(--surface-panel)] shadow-2xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border-hairline)] px-5 py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <span
                className={`rounded-md border px-2 py-0.5 text-[11px] font-medium ${catMeta.badgeClass}`}
              >
                {catMeta.label}
              </span>
              {item.latestVersion && (
                <span className="rounded-md bg-[var(--surface-subtle)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-primary)]">
                  {item.latestVersion}
                </span>
              )}
              <span className="rounded-md bg-[var(--accent-soft)] px-2 py-0.5 font-mono text-[11px] font-medium text-[var(--accent)]">
                完成度 {item.maturityScore} · {item.maturityGrade}
              </span>
            </div>
            <h2 className="mt-1.5 truncate text-base font-semibold text-[var(--text-primary)]">
              {item.title}
            </h2>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={saving}
              onClick={handleToggleFlagship}
              title={item.isFlagship ? "取消代表作置顶" : "置顶为代表作"}
              className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                item.isFlagship
                  ? "border-amber-500/40 bg-amber-500/12 text-amber-600 dark:text-amber-300"
                  : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <Star
                className={`h-3.5 w-3.5 ${item.isFlagship ? "fill-current" : ""}`}
              />
              {item.isFlagship ? "代表作" : "标为代表作"}
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭"
              className="rounded-lg p-1.5 text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain px-5 py-4 text-xs">
          {/* Quick Launch Bar */}
          <section className="flex flex-wrap gap-2">
            {primaryOpenTarget && (
              <button
                type="button"
                onClick={handleOpenDeliveryDir}
                title={
                  primaryOpenIsArtifact
                    ? `在资源管理器中定位最新产物：${primaryOpenTarget}`
                    : `打开目录：${primaryOpenTarget}`
                }
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-medium text-[var(--text-primary)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
              >
                <FolderOpen className="h-3.5 w-3.5" />
                {primaryOpenIsArtifact ? "定位最新产物" : "打开交付目录"}
              </button>
            )}
            {item.projectId && onOpenProjectDetail && (
              <button
                type="button"
                onClick={() => {
                  onOpenProjectDetail(item.projectId!);
                  onClose();
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-medium text-[var(--text-primary)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
              >
                <Layers className="h-3.5 w-3.5" />
                查看项目详情
              </button>
            )}
            {item.projectId && item.hasCompanionCli && onOpenProjectTab && (
              <button
                type="button"
                onClick={() => {
                  onOpenProjectTab(item.projectId!, "overview");
                  onClose();
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-medium text-[var(--text-primary)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
              >
                <Terminal className="h-3.5 w-3.5" />
                CLI: {item.companionCliCommand}
              </button>
            )}
            {(item.installCommand || item.runCommand) && (
              <button
                type="button"
                onClick={() =>
                  handleCopyText(
                    item.installCommand ?? item.runCommand ?? "",
                    item.installCommand ? "安装命令" : "运行命令"
                  )
                }
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
              >
                <Copy className="h-3.5 w-3.5" />
                复制{item.installCommand ? "安装" : "运行"}命令
              </button>
            )}
            {item.githubUrl && (
              <button
                type="button"
                onClick={() => handleCopyText(item.githubUrl!, "仓库链接")}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 font-medium text-[var(--text-secondary)] transition hover:text-[var(--text-primary)]"
              >
                <ExternalLink className="h-3.5 w-3.5" />
                复制 GitHub 链接
              </button>
            )}
          </section>

          {/* Cover Image */}
          <section className="space-y-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3.5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                <ImageIcon className="h-3.5 w-3.5 text-[var(--accent)]" />
                成果封面图（可选）
              </div>
              <div className="flex items-center gap-1.5">
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void handleUploadBlob(f);
                    e.currentTarget.value = "";
                  }}
                />
                <button
                  type="button"
                  disabled={uploadingCover}
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  <Upload className="h-3 w-3" />
                  {uploadingCover ? "处理中..." : "上传图片"}
                </button>
                {item.coverDataUrl && (
                  <button
                    type="button"
                    disabled={uploadingCover}
                    onClick={handleClearCover}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-[11px] text-rose-600 hover:bg-rose-500/10 dark:text-rose-400"
                  >
                    <Trash2 className="h-3 w-3" />
                    移除
                  </button>
                )}
              </div>
            </div>
            {item.coverDataUrl ? (
              <div className="overflow-hidden rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-subtle)]">
                <img
                  src={item.coverDataUrl}
                  alt={item.title}
                  className="max-h-48 w-full object-cover"
                />
              </div>
            ) : (
              <div className="flex items-center justify-center gap-2 rounded-lg border border-dashed border-[var(--border-hairline)] py-4 text-[11px] text-[var(--text-muted)]">
                <ClipboardPaste className="h-3.5 w-3.5" />
                <span>
                  支持直接按 <kbd className="rounded bg-[var(--surface-subtle)] px-1 py-0.5 font-mono">Ctrl+V</kbd> 粘贴截图，存在 AppData 中不碰项目仓库
                </span>
              </div>
            )}
          </section>

          {/* Inline Showcase Metadata Editor */}
          <section className="space-y-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3.5">
            <div className="flex items-center justify-between">
              <span className="font-medium text-[var(--text-primary)]">
                展示包装与策展设置
              </span>
              <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-0.5 text-[11px]">
                {(
                  [
                    ["auto", "自动"],
                    ["include", "强制上榜"],
                    ["exclude", "移出榜单"],
                  ] as const
                ).map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    disabled={saving}
                    onClick={() => handleInclusionChange(mode)}
                    className={`rounded-md px-2 py-0.5 font-medium transition ${
                      item.inclusion === mode
                        ? "bg-[var(--accent-soft)] text-[var(--accent)]"
                        : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                  主形态分类（自动推断：{getShowcaseCategoryMeta(item.inferredCategory).label}）
                </label>
                <select
                  value={categoryDraft}
                  onChange={(e) =>
                    setCategoryDraft(e.target.value as ShowcaseCategory | "auto")
                  }
                  className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-border)]"
                >
                  <option value="auto">
                    自动（{getShowcaseCategoryMeta(item.inferredCategory).label}）
                  </option>
                  {SHOWCASE_CATEGORIES.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </div>

              {item.itemKind !== "project" && (
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                    归属赛道分组
                  </label>
                  <input
                    type="text"
                    value={groupDraft}
                    onChange={(e) => setGroupDraft(e.target.value)}
                    placeholder="如：AI 效率基建"
                    className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-border)]"
                  />
                </div>
              )}
            </div>

            <div>
              <div className="mb-1 flex items-center justify-between text-[11px]">
                <span className="text-[var(--text-muted)]">
                  一句话对外定位（当前：{getPitchSourceLabel(item.pitchSource)}）
                </span>
                {pitchDraft.trim().length > 0 && item.autoPitch && (
                  <button
                    type="button"
                    onClick={() => setPitchDraft("")}
                    className="inline-flex items-center gap-1 text-[var(--text-muted)] hover:text-[var(--accent)]"
                  >
                    <RotateCcw className="h-3 w-3" />
                    恢复自动提取
                  </button>
                )}
              </div>
              <textarea
                rows={2}
                value={pitchDraft}
                onChange={(e) => setPitchDraft(e.target.value)}
                placeholder={
                  item.autoPitch ||
                  "一句话讲清这工具解决什么问题、给谁用（留空则自动使用 README/清单描述）"
                }
                className="w-full resize-none rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-border)]"
              />
            </div>

            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                成果亮点 / 价值标签（可选，对外展示加分项）
              </label>
              <div className="flex flex-wrap gap-1.5">
                {highlightsDraft.map((h) => (
                  <span
                    key={h}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-0.5 text-[11px] text-[var(--text-primary)]"
                  >
                    {h}
                    <button
                      type="button"
                      onClick={() =>
                        setHighlightsDraft((prev) => prev.filter((x) => x !== h))
                      }
                      className="text-[var(--text-muted)] hover:text-rose-500"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
              <div className="mt-1.5 flex gap-1.5">
                <input
                  type="text"
                  value={newHighlight}
                  onChange={(e) => setNewHighlight(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleAddHighlight();
                    }
                  }}
                  placeholder="例如：每周省 3 小时 / 已团队 15 人使用（回车添加）"
                  className="min-w-0 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-border)]"
                />
                <button
                  type="button"
                  onClick={handleAddHighlight}
                  className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  添加
                </button>
              </div>
            </div>

            <div className="flex justify-end pt-1">
              <button
                type="button"
                disabled={saving}
                onClick={handleSaveProfile}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent-solid)] px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-[var(--accent-solid-hover)] disabled:opacity-50"
              >
                <Check className="h-3.5 w-3.5" />
                {saving ? "保存中..." : "保存展示信息"}
              </button>
            </div>
          </section>

          {/* Release Artifacts */}
          {item.artifacts.length > 0 && (
            <section className="space-y-2 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3.5">
              <div className="flex items-center justify-between">
                <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                  <Package className="h-3.5 w-3.5 text-[var(--accent)]" />
                  交付产物（{item.releaseArtifactCount}）
                </span>
              </div>
              <div className="space-y-1.5">
                {item.artifacts.slice(0, 6).map((art) => (
                  <div
                    key={art.fullPath}
                    className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-1.5"
                  >
                    <div className="min-w-0">
                      <div className="truncate font-mono text-[11.5px] text-[var(--text-primary)]">
                        {art.name}
                      </div>
                      <div className="text-[10.5px] text-[var(--text-muted)]">
                        {formatBytesCompact(art.sizeBytes)} ·{" "}
                        {formatShortDate(art.modifiedTs)}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {art.parsedVersion && (
                        <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                          v{art.parsedVersion}
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleRevealArtifact(art.fullPath)}
                        title={`在资源管理器中定位：${art.fullPath}`}
                        className="rounded-md p-1 text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--accent)]"
                      >
                        <FolderOpen className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Maturity Breakdown */}
          <section className="space-y-2.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3.5">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                <Award className="h-3.5 w-3.5 text-[var(--accent)]" />
                成果完成度因子拆解
              </span>
              <span className="font-mono text-[11px] font-semibold text-[var(--accent)]">
                {item.maturityScore} / 100
              </span>
            </div>
            <div className="space-y-2">
              {item.maturityFactors.map((f) => {
                const pct =
                  f.maxPoints > 0
                    ? Math.min(100, Math.round((f.points / f.maxPoints) * 100))
                    : 0;
                return (
                  <div key={f.key} className="space-y-1">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="text-[var(--text-primary)]">{f.label}</span>
                      <span className="font-mono text-[var(--text-muted)]">
                        {f.points} / {f.maxPoints}
                      </span>
                    </div>
                    <div className="h-1.5 overflow-hidden rounded-full bg-[var(--surface-subtle)]">
                      <div
                        className="h-full rounded-full bg-[var(--accent-solid)] transition-all"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                    <div className="text-[10.5px] text-[var(--text-muted)]">
                      {f.detail}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Milestones (Ship Log) */}
          <section className="space-y-2.5 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] p-3.5">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
                发版与里程碑（{itemMilestones.length}）
              </span>
              <button
                type="button"
                onClick={() => setMsOpen((v) => !v)}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-[11px] font-medium text-[var(--text-secondary)] hover:text-[var(--accent)]"
              >
                <Plus className="h-3 w-3" />
                记录里程碑
              </button>
            </div>

            {msOpen && (
              <div className="space-y-2 rounded-lg border border-[var(--accent-border)] bg-[var(--surface-panel)] p-3">
                <div className="grid grid-cols-2 gap-2">
                  <input
                    type="date"
                    value={msDate}
                    onChange={(e) => setMsDate(e.target.value)}
                    className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)] outline-none"
                  />
                  <input
                    type="text"
                    value={msVersion}
                    onChange={(e) => setMsVersion(e.target.value)}
                    placeholder="版本号（可选，如 v2.0）"
                    className="rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 font-mono text-[11px] text-[var(--text-primary)] outline-none"
                  />
                </div>
                <input
                  type="text"
                  value={msTitle}
                  onChange={(e) => setMsTitle(e.target.value)}
                  placeholder="里程碑标题（如：全组推广上线 / 完成首个试点项目）"
                  className="w-full rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none"
                />
                <input
                  type="text"
                  value={msDetail}
                  onChange={(e) => setMsDetail(e.target.value)}
                  placeholder="补充说明（可选）"
                  className="w-full rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none"
                />
                <div className="flex justify-end gap-1.5">
                  <button
                    type="button"
                    onClick={() => setMsOpen(false)}
                    className="rounded-md px-2.5 py-1 text-[11px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={msBusy || !msTitle.trim()}
                    onClick={handleAddMilestone}
                    className="rounded-md bg-[var(--accent-solid)] px-3 py-1 text-[11px] font-medium text-white disabled:opacity-50"
                  >
                    {msBusy ? "保存中..." : "添加"}
                  </button>
                </div>
              </div>
            )}

            {itemMilestones.length === 0 ? (
              <div className="py-3 text-center text-[11px] text-[var(--text-muted)]">
                暂无发版节点，可点击右上角记录一条关键里程碑
              </div>
            ) : (
              <div className="space-y-1.5">
                {itemMilestones.slice(0, 12).map((ev) => (
                  <div
                    key={ev.id}
                    className="flex items-start justify-between gap-2 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2.5 py-2"
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-[10.5px] text-[var(--text-muted)]">
                          {ev.date}
                        </span>
                        {ev.version && (
                          <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-primary)]">
                            {ev.version}
                          </span>
                        )}
                        <span className="text-[10px] text-[var(--text-muted)]">
                          {ev.eventKind === "tag"
                            ? "Git Tag"
                            : ev.eventKind === "artifact"
                            ? "产物发版"
                            : ev.eventKind === "manual"
                            ? "手工里程碑"
                            : "上线节点"}
                        </span>
                      </div>
                      <div className="mt-0.5 text-[11.5px] font-medium text-[var(--text-primary)]">
                        {ev.title}
                      </div>
                      {ev.detail && (
                        <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                          {ev.detail}
                        </div>
                      )}
                    </div>
                    {ev.milestoneId && (
                      <button
                        type="button"
                        onClick={() => handleDeleteMilestone(ev.milestoneId!)}
                        title="删除此手工里程碑"
                        className="shrink-0 rounded p-1 text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </aside>
    </div>
  );

  return typeof document !== "undefined"
    ? createPortal(drawerContent, document.body)
    : drawerContent;
}
