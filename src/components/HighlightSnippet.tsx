import { Fragment, useMemo } from "react";

export interface HighlightSegment {
  text: string;
  hit: boolean;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Pure, XSS-safe keyword splitter for search hit snippets.
 * Splits whitespace-delimited query terms (up to 5, longest first) and returns
 * ordered plain-text / highlighted segments.
 */
export function splitHighlightSegments(
  text: string,
  query: string
): HighlightSegment[] {
  if (!text) return [];
  const terms = Array.from(
    new Set(
      query
        .trim()
        .split(/\s+/)
        .map((t) => t.trim())
        .filter((t) => t.length > 0)
    )
  )
    .slice(0, 5)
    .sort((a, b) => b.length - a.length);

  if (terms.length === 0) {
    return [{ text, hit: false }];
  }

  const re = new RegExp(`(${terms.map(escapeRegExp).join("|")})`, "gi");
  const out: HighlightSegment[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = re.exec(text)) !== null) {
    const start = match.index;
    const matched = match[0];
    if (!matched) {
      re.lastIndex += 1;
      continue;
    }
    if (start > lastIndex) {
      out.push({ text: text.slice(lastIndex, start), hit: false });
    }
    out.push({ text: matched, hit: true });
    lastIndex = start + matched.length;
  }

  if (lastIndex < text.length) {
    out.push({ text: text.slice(lastIndex), hit: false });
  }
  return out.length > 0 ? out : [{ text, hit: false }];
}

export function HighlightSnippet({
  text,
  query,
  className,
}: {
  text: string;
  query: string;
  className?: string;
}) {
  const segments = useMemo(
    () => splitHighlightSegments(text, query),
    [text, query]
  );

  return (
    <span className={className}>
      {segments.map((seg, idx) =>
        seg.hit ? (
          <mark
            key={idx}
            className="rounded-xs bg-amber-300/60 px-0.5 text-inherit dark:bg-amber-500/35"
          >
            {seg.text}
          </mark>
        ) : (
          <Fragment key={idx}>{seg.text}</Fragment>
        )
      )}
    </span>
  );
}
