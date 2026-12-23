import { Check, Search, Sparkles, Terminal, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../../api";
import {
  getShowcaseCategoryMeta,
  type OptimisticShowcasePatch,
} from "../../lib/showcaseUtils";
import type {
  ShowcaseInclusion,
  ShowcaseItem,
  ShowcaseSnapshot,
  StandaloneSkillCandidate,
} from "../../types";

interface ShowcaseCurateModalProps {
  open: boolean;
  initialTab?: "projects" | "skills";
  snapshot: ShowcaseSnapshot | null;
  onClose: () => void;
  onPatchSnapshot?: (patch: OptimisticShowcasePatch) => void;
  onMutated: () => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

export function ShowcaseCurateModal({
  open,
  initialTab = "projects",
  snapshot,
  onClose,
  onPatchSnapshot,
  onMutated,
  onToast,
}: ShowcaseCurateModalProps) {
  const [tab, setTab] = useState<"projects" | "skills">(initialTab);
  const [search, setSearch] = useState("");
  const [skillTagFilter, setSkillTagFilter] = useState<string>("all");
  const [onlyLocalSkills, setOnlyLocalSkills] = useState(true);
  const [batchBusy, setBatchBusy] = useState(false);

  // Freeze initial row order while the modal stays open so rapidly clicking
  // "移出 / 收录 / 自动" updates state in-place without rows jumping under the cursor.
  const [frozenProjectOrder, setFrozenProjectOrder] = useState<string[]>([]);
  const [frozenSkillOrder, setFrozenSkillOrder] = useState<string[]>([]);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setTab(initialTab);
      setSearch("");
      if (snapshot) {
        const projKeys = [...snapshot.items]
          .filter((it) => it.itemKind === "project" || it.itemKind === "cli")
          .sort(
            (a, b) =>
              Number(b.isIncluded) - Number(a.isIncluded) ||
              b.maturityScore - a.maturityScore ||
              a.title.localeCompare(b.title, "zh-CN")
          )
          .map((it) => it.itemKey);
        setFrozenProjectOrder(projKeys);
        setFrozenSkillOrder(snapshot.skillCandidates.map((s) => s.skillName));
      }
    }
    wasOpenRef.current = open;
  }, [open, initialTab, snapshot]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const projectOrderIndex = useMemo(
    () => new Map(frozenProjectOrder.map((k, idx) => [k, idx])),
    [frozenProjectOrder]
  );

  const skillOrderIndex = useMemo(
    () => new Map(frozenSkillOrder.map((k, idx) => [k, idx])),
    [frozenSkillOrder]
  );

  const projectAndCliItems = useMemo<ShowcaseItem[]>(() => {
    if (!snapshot) return [];
    const q = search.trim().toLowerCase();
    return snapshot.items
      .filter((it) => it.itemKind === "project" || it.itemKind === "cli")
      .filter((it) => {
        if (!q) return true;
        return (
          it.title.toLowerCase().includes(q) ||
          (it.groupName ?? "").toLowerCase().includes(q) ||
          it.pitch.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        const ia = projectOrderIndex.get(a.itemKey);
        const ib = projectOrderIndex.get(b.itemKey);
        if (ia !== undefined && ib !== undefined) return ia - ib;
        if (ia !== undefined) return -1;
        if (ib !== undefined) return 1;
        return (
          Number(b.isIncluded) - Number(a.isIncluded) ||
          b.maturityScore - a.maturityScore ||
          a.title.localeCompare(b.title, "zh-CN")
        );
      });
  }, [snapshot, search, projectOrderIndex]);

  const availableSkillTags = useMemo(() => {
    if (!snapshot) return [];
    const set = new Set<string>();
    for (const sk of snapshot.skillCandidates) {
      for (const t of sk.customTags) {
        if (t.trim()) set.add(t.trim());
      }
    }
    return [...set].sort((a, b) => a.localeCompare(b, "zh-CN"));
  }, [snapshot]);

  const filteredSkills = useMemo<StandaloneSkillCandidate[]>(() => {
    if (!snapshot) return [];
    const q = search.trim().toLowerCase();
    return snapshot.skillCandidates
      .filter((sk) => {
        if (onlyLocalSkills && !sk.isLocalOnly && !sk.alreadyIncluded) return false;
        if (
          skillTagFilter !== "all" &&
          !sk.customTags.includes(skillTagFilter)
        ) {
          return false;
        }
        if (!q) return true;
        return (
          sk.skillName.toLowerCase().includes(q) ||
          (sk.summary ?? "").toLowerCase().includes(q) ||
          sk.customTags.some((t) => t.toLowerCase().includes(q))
        );
      })
      .sort((a, b) => {
        const ia = skillOrderIndex.get(a.skillName);
        const ib = skillOrderIndex.get(b.skillName);
        if (ia !== undefined && ib !== undefined) return ia - ib;
        return a.skillName.localeCompare(b.skillName);
      });
  }, [snapshot, search, onlyLocalSkills, skillTagFilter, skillOrderIndex]);

  if (!open || !snapshot) return null;

  const handleSetInclusion = async (
    item: ShowcaseItem,
    inclusion: ShowcaseInclusion
  ) => {
    if (item.inclusion === inclusion) return;
    // 0ms optimistic update in-place (row never jumps!)
    onPatchSnapshot?.({
      itemKey: item.itemKey,
      itemKind: item.itemKind,
      inclusion,
      isFlagship: inclusion === "exclude" ? false : undefined,
    });
    try {
      await api.upsertShowcaseOverride({
        itemKey: item.itemKey,
        itemKind: item.itemKind,
        inclusion,
        isFlagship: inclusion === "exclude" ? false : undefined,
      });
      onMutated();
    } catch (err) {
      onPatchSnapshot?.({
        itemKey: item.itemKey,
        itemKind: item.itemKind,
        inclusion: item.inclusion,
        isFlagship: item.isFlagship,
      });
      onToast(`更新收录状态失败: ${String(err)}`, "error");
    }
  };

  const handleToggleSkill = async (sk: StandaloneSkillCandidate) => {
    const key = `skill:${sk.skillName.toLowerCase()}`;
    const nextInclusion: ShowcaseInclusion = sk.alreadyIncluded
      ? "exclude"
      : "include";
    onPatchSnapshot?.({
      itemKey: key,
      itemKind: "skill",
      inclusion: nextInclusion,
      isFlagship: sk.alreadyIncluded ? false : undefined,
    });
    try {
      await api.upsertShowcaseOverride({
        itemKey: key,
        itemKind: "skill",
        inclusion: nextInclusion,
        isFlagship: sk.alreadyIncluded ? false : undefined,
      });
      onToast(
        sk.alreadyIncluded
          ? `已从成果榜移出 Skill「${sk.skillName}」`
          : `已收录自研 Skill「${sk.skillName}」`,
        "success"
      );
      onMutated();
    } catch (err) {
      onPatchSnapshot?.({
        itemKey: key,
        itemKind: "skill",
        inclusion: sk.alreadyIncluded ? "include" : "exclude",
      });
      onToast(`操作失败: ${String(err)}`, "error");
    }
  };

  const handleBatchIncludeFilteredSkills = async () => {
    const pending = filteredSkills.filter((sk) => !sk.alreadyIncluded);
    if (pending.length === 0 || batchBusy) return;
    setBatchBusy(true);
    for (const sk of pending) {
      onPatchSnapshot?.({
        itemKey: `skill:${sk.skillName.toLowerCase()}`,
        itemKind: "skill",
        inclusion: "include",
      });
    }
    try {
      for (const sk of pending) {
        await api.upsertShowcaseOverride({
          itemKey: `skill:${sk.skillName.toLowerCase()}`,
          itemKind: "skill",
          inclusion: "include",
        });
      }
      onToast(`已批量收录 ${pending.length} 个自研 Skill`, "success");
      onMutated();
    } catch (err) {
      onToast(`批量收录失败: ${String(err)}`, "error");
      onMutated();
    } finally {
      setBatchBusy(false);
    }
  };

  const modalContent = (
    <div
      data-testid="showcase-curate-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex h-[min(82vh,760px)] w-[min(820px,94vw)] flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--surface-panel)] shadow-2xl">
        <div className="flex items-center justify-between border-b border-[var(--border-hairline)] px-5 py-3.5">
          <div className="flex items-center gap-3">
            <h2 className="text-[15px] font-semibold text-[var(--text-primary)]">
              管理成果榜收录
            </h2>
            <div className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setTab("projects")}
                className={`rounded-md px-3 py-1 font-medium transition ${
                  tab === "projects"
                    ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                项目与本地 CLI（{projectAndCliItems.length}）
              </button>
              <button
                type="button"
                onClick={() => setTab("skills")}
                className={`rounded-md px-3 py-1 font-medium transition ${
                  tab === "skills"
                    ? "bg-[var(--surface-panel)] text-[var(--text-primary)] shadow-2xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                收录自研 Skill（{snapshot.skillCandidates.length}）
              </button>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Search & Filter Row */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-hairline)] bg-[var(--surface-base)] px-5 py-2.5 text-xs">
          <div className="relative min-w-[220px] flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={
                tab === "projects"
                  ? "搜索项目名、分组或简介..."
                  : "搜索全局 Skill 名称、标签或简介..."
              }
              className="w-full rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] py-1.5 pr-3 pl-8 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-border)]"
            />
          </div>

          {tab === "skills" && (
            <div className="flex flex-wrap items-center gap-2">
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  checked={onlyLocalSkills}
                  onChange={(e) => setOnlyLocalSkills(e.target.checked)}
                  className="accent-[var(--accent)]"
                />
                仅看本地自建 Skill
              </label>
              {availableSkillTags.length > 0 && (
                <select
                  value={skillTagFilter}
                  onChange={(e) => setSkillTagFilter(e.target.value)}
                  className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-2 py-1 text-[11px] text-[var(--text-primary)] outline-none"
                >
                  <option value="all">全部自定义标签</option>
                  {availableSkillTags.map((t) => (
                    <option key={t} value={t}>
                      标签：{t}
                    </option>
                  ))}
                </select>
              )}
              {skillTagFilter !== "all" &&
                filteredSkills.some((s) => !s.alreadyIncluded) && (
                  <button
                    type="button"
                    disabled={batchBusy}
                    onClick={handleBatchIncludeFilteredSkills}
                    className="rounded-lg bg-[var(--accent-solid)] px-2.5 py-1 text-[11px] font-medium text-white disabled:opacity-50"
                  >
                    {batchBusy ? "收录中..." : "按此标签一键全收"}
                  </button>
                )}
            </div>
          )}
        </div>

        {/* List */}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-3 text-xs">
          {tab === "projects" ? (
            <div className="space-y-1.5">
              {projectAndCliItems.map((it) => {
                const catMeta = getShowcaseCategoryMeta(it.category);
                return (
                  <div
                    key={it.itemKey}
                    className={`flex items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 transition ${
                      it.isIncluded
                        ? "border-[var(--border-hairline)] bg-[var(--surface-base)]"
                        : "border-[var(--border-hairline)]/60 bg-[var(--surface-base)]/50 opacity-75"
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {it.itemKind === "cli" && (
                          <Terminal className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                        )}
                        <span className="font-medium text-[var(--text-primary)]">
                          {it.title}
                        </span>
                        <span
                          className={`rounded border px-1.5 py-0.5 text-[10px] ${catMeta.badgeClass}`}
                        >
                          {catMeta.shortLabel}
                        </span>
                        {it.groupName && (
                          <span className="rounded bg-[var(--surface-subtle)] px-1.5 py-0.5 text-[10px] text-[var(--text-muted)]">
                            {it.groupName}
                          </span>
                        )}
                        {it.autoQualified && (
                          <span className="text-[10px] text-emerald-600 dark:text-emerald-400">
                            自动命中：{it.autoQualifyReasons.slice(0, 2).join(" · ")}
                          </span>
                        )}
                      </div>
                      {it.pitch && (
                        <div className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
                          {it.pitch}
                        </div>
                      )}
                    </div>

                    <div className="inline-flex shrink-0 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] p-0.5 text-[11px]">
                      {(
                        [
                          ["auto", it.autoQualified ? "自动(入)" : "自动(否)"],
                          ["include", "收录"],
                          ["exclude", "移出"],
                        ] as const
                      ).map(([mode, label]) => (
                        <button
                          key={mode}
                          type="button"
                          onClick={() => handleSetInclusion(it, mode)}
                          className={`rounded-md px-2 py-0.5 font-medium transition ${
                            it.inclusion === mode
                              ? mode === "exclude"
                                ? "bg-rose-500/12 text-rose-600 dark:text-rose-400"
                                : "bg-[var(--accent-soft)] text-[var(--accent)]"
                              : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : filteredSkills.length === 0 ? (
            <div className="py-12 text-center text-xs text-[var(--text-muted)]">
              当前筛选下没有匹配的全局 Skill；可取消勾选「仅看本地自建 Skill」查看全部技能。
            </div>
          ) : (
            <div className="space-y-1.5">
              {filteredSkills.map((sk) => {
                return (
                  <div
                    key={sk.skillName}
                    className="flex items-center justify-between gap-3 rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3.5 py-2.5"
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Sparkles className="h-3.5 w-3.5 text-violet-500" />
                        <span className="font-mono font-medium text-[var(--text-primary)]">
                          {sk.skillName}
                        </span>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] ${
                            sk.isLocalOnly
                              ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                              : "bg-[var(--surface-subtle)] text-[var(--text-muted)]"
                          }`}
                        >
                          {sk.isLocalOnly ? "本地自建" : "外部仓库"}
                        </span>
                        {sk.pairedWithProject && (
                          <span className="rounded bg-amber-500/12 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
                            已随项目聚合
                          </span>
                        )}
                        {sk.customTags.map((t) => (
                          <span
                            key={t}
                            className="rounded border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-1.5 py-0.5 text-[10px] text-[var(--text-secondary)]"
                          >
                            {t}
                          </span>
                        ))}
                      </div>
                      {sk.summary && (
                        <div className="mt-0.5 truncate text-[11px] text-[var(--text-muted)]">
                          {sk.summary}
                        </div>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() => handleToggleSkill(sk)}
                      className={`inline-flex shrink-0 items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition ${
                        sk.alreadyIncluded
                          ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                          : "border-[var(--border-hairline)] bg-[var(--surface-panel)] text-[var(--text-secondary)] hover:border-[var(--accent-border)] hover:text-[var(--accent)]"
                      }`}
                    >
                      {sk.alreadyIncluded && <Check className="h-3 w-3" />}
                      {sk.alreadyIncluded ? "已上墙" : "收入成果榜"}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined"
    ? createPortal(modalContent, document.body)
    : modalContent;
}
