import { Check, Plus, Star, Tag, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../api";
import { PRESET_BOOKMARK_TAGS } from "../lib/bookmarks";
import type { BookmarkRecord } from "../types";

export interface BookmarkEditorModalProps {
  bookmark: BookmarkRecord | null;
  onClose: () => void;
  onSaved: (updated: BookmarkRecord) => void;
  onRemoved: (bookmark: BookmarkRecord) => void;
  onToast: (msg: string, tone?: "info" | "success" | "error") => void;
}

export function BookmarkEditorModal({
  bookmark,
  onClose,
  onSaved,
  onRemoved,
  onToast,
}: BookmarkEditorModalProps) {
  const [note, setNote] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [tagInput, setTagInput] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!bookmark) return;
    setNote(bookmark.note ?? "");
    setTags(bookmark.tags ?? []);
    setTagInput("");
  }, [bookmark]);

  useEffect(() => {
    if (!bookmark) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !saving) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [bookmark, saving, onClose]);

  if (!bookmark) return null;

  const addTag = (raw: string) => {
    const clean = raw.trim().slice(0, 32);
    if (!clean) return;
    if (tags.some((t) => t.toLowerCase() === clean.toLowerCase())) {
      setTagInput("");
      return;
    }
    if (tags.length >= 12) {
      onToast("单条收藏最多添加 12 个标签", "info");
      return;
    }
    setTags((prev) => [...prev, clean]);
    setTagInput("");
  };

  const togglePresetTag = (preset: string) => {
    const exists = tags.some((t) => t.toLowerCase() === preset.toLowerCase());
    if (exists) {
      setTags((prev) =>
        prev.filter((t) => t.toLowerCase() !== preset.toLowerCase())
      );
    } else {
      addTag(preset);
    }
  };

  const handleSave = async () => {
    if (saving) return;
    const pendingTag = tagInput.trim().slice(0, 32);
    const finalTags =
      pendingTag &&
      !tags.some((t) => t.toLowerCase() === pendingTag.toLowerCase()) &&
      tags.length < 12
        ? [...tags, pendingTag]
        : tags;
    setSaving(true);
    try {
      const updated = await api.upsertBookmark({
        entityKind: bookmark.entityKind,
        entityKey: bookmark.entityKey,
        note: note.trim() || null,
        tags: finalTags,
      });
      onSaved(updated);
      onToast("已更新收藏备注与标签", "success");
      onClose();
    } catch (err) {
      onToast(`保存收藏失败: ${String(err)}`, "error");
    } finally {
      setSaving(false);
    }
  };

  const handleRemove = async () => {
    if (saving) return;
    setSaving(true);
    try {
      await api.removeBookmark(bookmark.entityKind, bookmark.entityKey);
      onRemoved(bookmark);
      onToast("已取消收藏", "info");
      onClose();
    } catch (err) {
      onToast(`取消收藏失败: ${String(err)}`, "error");
    } finally {
      setSaving(false);
    }
  };

  const modalContent = (
    <div
      data-testid="bookmark-editor-modal"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !saving) onClose();
      }}
    >
      <div className="flex max-h-[85vh] w-full max-w-[460px] flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--surface-panel)] shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-[var(--border-hairline)] px-5 py-3.5">
          <div className="min-w-0">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--text-primary)]">
              <Star className="h-3.5 w-3.5 fill-amber-500 text-amber-500" />
              <span>编辑收藏备注与标签</span>
            </div>
            <p className="mt-0.5 truncate text-[11.5px] text-[var(--text-muted)]">
              {bookmark.titleSnapshot}
            </p>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            aria-label="关闭"
            className="rounded-lg p-1 text-[var(--text-muted)] transition hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain px-5 py-4 text-xs">
          <div>
            <label className="mb-1.5 block text-[11px] font-medium text-[var(--text-muted)]">
              一句收藏理由 / 备忘（搜索框可检索）
            </label>
            <textarea
              rows={3}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="例如：记录了 Windows explorer 路径斜杠踩坑方案，下次遇到可直接复用"
              className="w-full resize-none rounded-xl border border-[var(--border-hairline)] bg-[var(--surface-base)] px-3 py-2 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-border)]"
            />
          </div>

          <div className="space-y-2">
            <label className="flex items-center gap-1 text-[11px] font-medium text-[var(--text-muted)]">
              <Tag className="h-3 w-3" />
              自定义分类标签
            </label>

            {/* Preset Quick Chips */}
            <div className="flex flex-wrap gap-1.5">
              {PRESET_BOOKMARK_TAGS.map((preset) => {
                const active = tags.some(
                  (t) => t.toLowerCase() === preset.toLowerCase()
                );
                return (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => togglePresetTag(preset)}
                    className={`rounded-md border px-2 py-0.5 text-[11px] font-medium transition ${
                      active
                        ? "border-amber-500/45 bg-amber-500/14 text-amber-700 dark:text-amber-300"
                        : "border-[var(--border-hairline)] bg-[var(--surface-base)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {active ? "✓ " : "+ "}
                    {preset}
                  </button>
                );
              })}
            </div>

            {/* Selected Custom Tags */}
            {tags.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {tags.map((t) => (
                  <span
                    key={t}
                    className="inline-flex items-center gap-1 rounded-md border border-[var(--accent-border)] bg-[var(--accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--accent)]"
                  >
                    #{t}
                    <button
                      type="button"
                      onClick={() => setTags((prev) => prev.filter((x) => x !== t))}
                      aria-label={`移除标签 ${t}`}
                      className="rounded hover:text-rose-500"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            {/* Add Custom Tag Input */}
            <div className="flex gap-1.5 pt-0.5">
              <input
                type="text"
                value={tagInput}
                onChange={(e) => setTagInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addTag(tagInput);
                  }
                }}
                placeholder="输入自定义标签后回车添加..."
                className="min-w-0 flex-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-border)]"
              />
              <button
                type="button"
                onClick={() => addTag(tagInput)}
                className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--text-secondary)] hover:bg-[var(--surface-subtle)] hover:text-[var(--text-primary)]"
              >
                <Plus className="h-3 w-3" />
                添加
              </button>
            </div>
          </div>
        </div>

        <div className="flex items-center justify-between border-t border-[var(--border-hairline)] bg-[var(--surface-base)] px-5 py-3">
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleRemove()}
            className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-rose-600 transition hover:bg-rose-500/10 disabled:opacity-50 dark:text-rose-400"
          >
            <Trash2 className="h-3.5 w-3.5" />
            取消收藏
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={saving}
              onClick={onClose}
              className="rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-panel)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            >
              取消
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => void handleSave()}
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent-solid)] px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-[var(--accent-solid-hover)] disabled:opacity-50"
            >
              <Check className="h-3.5 w-3.5" />
              {saving ? "保存中..." : "保存"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document !== "undefined"
    ? createPortal(modalContent, document.body)
    : modalContent;
}
