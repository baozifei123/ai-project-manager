import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { api } from "../api";
import { isShortSearch, searchHint } from "../lib/sessionSearch";
import type { SearchScope, SessionSearchHit, T3MessageSearchHit } from "../types";

export function useDeepBody(query: string) {
  const [requested, setRequested] = useState("");
  const short = isShortSearch(query);
  const deep = short && requested === query;
  useEffect(() => { setRequested(""); }, [query]);
  const request = () => setRequested(query);
  function onKeyDown(e: KeyboardEvent) {
    if (!short || deep || e.key !== "Enter" || e.nativeEvent.isComposing || e.keyCode === 229 ||
        e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return false;
    e.preventDefault();
    request();
    return true;
  }
  return { short, deep, request, onKeyDown };
}

export function SearchHint({ body, truncated, buttonOnly = false }: {
  body: ReturnType<typeof useDeepBody>;
  truncated: boolean;
  buttonOnly?: boolean;
}) {
  const text = searchHint(body.short, body.deep, truncated);
  if (!text) return null;
  return (
    <div className="flex flex-wrap items-center gap-1 px-2 py-1 text-[11px] text-[var(--text-muted)]">
      {text}
      {body.short && !body.deep && (
        <button type="button" className="text-[var(--accent)] hover:underline"
          onKeyDown={e => { if (e.key === "Enter") e.stopPropagation(); }}
          onMouseDown={e => e.preventDefault()} onClick={body.request}>
          {buttonOnly ? "深度搜近期正文" : "按 Enter 或点此深度搜近期正文"}
        </button>
      )}
    </div>
  );
}

interface Results {
  sessionHits: SessionSearchHit[];
  t3Hits: T3MessageSearchHit[];
  totalIndexed?: number;
  truncated: boolean;
  error?: string;
}
const empty: Results = { sessionHits: [], t3Hits: [], truncated: false };

export function useSessionSearch({
  query, scope, deep, sessionLimit, t3Limit, project, home, engine, history,
}: {
  query: string;
  scope: SearchScope;
  deep: boolean;
  sessionLimit?: number;
  t3Limit?: number;
  project?: string;
  home?: string | null;
  engine?: "claude+agy" | "codex";
  history?: boolean;
}) {
  const q = query.trim();
  const seq = useRef(0);
  const [result, setResult] = useState<Results>(empty);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    const id = ++seq.current;
    setResult(empty);
    setSearching(!!q);
    if (!q) return;
    let pending = false;
    const timer = window.setTimeout(async () => {
      pending = true;
      const options = { searchScope: scope, deepBody: deep };
      const [local, t3] = await Promise.allSettled([
        sessionLimit ? api.searchClaudeSessions(q, sessionLimit, history, engine, options) : undefined,
        t3Limit ? api.searchT3Messages(q, project, t3Limit, home, options) : undefined,
      ]);
      pending = false;
      if (id !== seq.current) return;
      setSearching(false);
      const a = local.status === "fulfilled" ? local.value : undefined;
      const b = t3.status === "fulfilled" ? t3.value : undefined;
      if (a?.cancelled || b?.cancelled) return;
      setResult({
        sessionHits: a?.hits ?? [],
        t3Hits: b?.hits ?? [],
        totalIndexed: a?.totalIndexed,
        truncated: !!(a?.truncated || b?.truncated),
        error: t3.status === "rejected" ? String(t3.reason) : undefined,
      });
    }, deep ? 0 : scope === "overview" ? 300 : 240);
    return () => {
      ++seq.current;
      window.clearTimeout(timer);
      if (pending) void api.cancelSessionSearch(scope).catch(() => {});
    };
  }, [q, scope, deep, sessionLimit, t3Limit, project, home, engine, history]);

  return { ...result, searching };
}
