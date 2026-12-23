import { useEffect, useState } from "react";
import { api } from "../api";
import { builtinTemplates, templateLibrary, type PromptTemplate } from "../lib/promptTemplates";

const key = "aipm-prompt-templates-v1";
function fallback(): PromptTemplate[] {
  try {
    const list = JSON.parse(localStorage.getItem(key) ?? "[]");
    return Array.isArray(list) ? list.filter((item) => item && typeof item.content === "string" && item.id && item.name) : [];
  } catch {
    return [];
  }
}

export function PromptTemplatePicker({ onApply }: {
  onApply: (content: string) => void | Promise<void>;
}) {
  const [saved, setSaved] = useState(fallback);
  const [draft, setDraft] = useState<PromptTemplate | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const templates = templateLibrary(saved);

  useEffect(() => {
    let active = true;
    void api.getSettings().then((settings) => {
      if (active) setSaved(settings.promptTemplates ?? fallback());
    }).catch(() => {});
    return () => { active = false; };
  }, []);

  const persist = async (items: PromptTemplate[]) => {
    setBusy(true);
    setMessage("");
    try {
      const settings = await api.getSettings().catch(() => null);
      if (settings) {
        await api.saveSettings({ ...settings, promptTemplates: items });
        try { localStorage.removeItem(key); } catch {}
      } else {
        localStorage.setItem(key, JSON.stringify(items));
        setMessage("设置暂不可用，模板已保存在本机浏览器存储中。");
      }
      setSaved(items);
      setDraft(null);
    } catch (err) {
      setMessage("模板保存失败：" + String(err));
    } finally {
      setBusy(false);
    }
  };

  const apply = async (content: string) => {
    setBusy(true);
    setMessage("");
    try { await onApply(content); }
    catch (err) { setMessage(String(err)); }
    finally { setBusy(false); }
  };

  const field = "w-full rounded-md border border-[var(--border-hairline)] bg-[var(--surface-base)] px-2 py-1 text-[var(--text-primary)]";
  const action = "rounded-md px-1.5 py-1 hover:bg-[var(--surface-subtle)] disabled:opacity-50";
  return (
    <div className="my-1 text-[11px] text-[var(--text-secondary)]"
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") setDraft(null);
      }}>
      <div className="flex flex-wrap items-center gap-1">
        {templates.slice(0, 5).map((item) => (
          <button type="button" key={item.id} disabled={busy} title={item.content}
            className={action + " bg-[var(--accent-soft)] text-[var(--accent)]"}
            onClick={() => void apply(item.content)}>{item.name}</button>
        ))}
        {templates.length > 5 && (
          <select aria-label="自定义模板" value="" disabled={busy} className="max-w-28 bg-[var(--surface-panel)]"
            onChange={(e) => {
              const item = templates.find((t) => t.id === e.target.value);
              if (item) void apply(item.content);
            }}>
            <option value="">自定义模板</option>
            {templates.slice(5).map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        )}
        <button type="button" className={action} onClick={() => setDraft(draft ? null : { id: "", name: "", content: "" })}>
          {draft ? "收起" : "管理模板"}
        </button>
      </div>
      {draft && (
        <fieldset disabled={busy} className="mt-1 max-h-64 space-y-1 overflow-auto rounded-lg border border-[var(--border-hairline)] p-2">
          <select aria-label="编辑模板" className={field} value={draft.id}
            onChange={(e) => setDraft(templates.find((item) => item.id === e.target.value) ?? { id: "", name: "", content: "" })}>
            <option value="">＋ 新建模板</option>
            {templates.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
          <input aria-label="模板名称" placeholder="模板名称" value={draft.name} className={field}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          <textarea aria-label="模板内容" placeholder="模板内容" rows={3} value={draft.content} className={field}
            onChange={(e) => setDraft({ ...draft, content: e.target.value })} />
          <div className="break-words font-mono">{"{{project}} {{path}} {{focus}} {{todos}} {{dirty_files}}"}</div>
          <button type="button" disabled={!draft.name.trim() || !draft.content.trim()}
            className={action + " bg-[var(--accent-soft)] text-[var(--accent)]"}
            onClick={() => void persist([...saved.filter((t) => t.id !== draft.id),
              { ...draft, id: draft.id || crypto.randomUUID(), name: draft.name.trim() }])}>保存模板</button>
          {saved.some((t) => t.id === draft.id) && (
            <button type="button" className={action + " text-rose-500"}
              onClick={() => void persist(saved.filter((t) => t.id !== draft.id))}>
              {builtinTemplates.some((t) => t.id === draft.id) ? "恢复内置模板" : "删除模板"}
            </button>
          )}
        </fieldset>
      )}
      {message && <p role="status">{message}</p>}
    </div>
  );
}
