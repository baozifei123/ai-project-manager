import { Check } from "lucide-react";
import type { ReactNode } from "react";

function renderInline(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      parts.push(
        <code
          key={key++}
          className="rounded bg-[var(--surface-subtle)] px-1 py-0.5 font-mono text-[11px] text-[var(--accent)]"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      parts.push(
        <strong key={key++} className="font-semibold text-[var(--text-primary)]">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith("*") && token.endsWith("*")) {
      parts.push(
        <em key={key++} className="italic">
          {token.slice(1, -1)}
        </em>
      );
    }
    lastIndex = pattern.lastIndex;
  }

  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts;
}

export function MarkdownPreview({ content }: { content: string }) {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith("```")) {
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(
        <div
          key={key++}
          className="my-2 overflow-x-auto rounded-lg border border-[var(--border-hairline)] bg-[var(--surface-base)]"
        >
          {lang && (
            <div className="border-b border-[var(--border-hairline)]/70 px-3 py-1 font-mono text-[10px] text-[var(--text-muted)]">
              {lang}
            </div>
          )}
          <pre className="p-3 font-mono text-[11.5px] leading-relaxed text-[var(--text-primary)]">
            <code>{codeLines.join("\n")}</code>
          </pre>
        </div>
      );
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push(
        <hr key={key++} className="my-3 border-[var(--border-hairline)]" />
      );
      i++;
      continue;
    }

    // Headings
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2];
      const cls =
        level === 1
          ? "mt-4 mb-2 border-b border-[var(--border-hairline)] pb-1.5 text-base font-bold text-[var(--text-primary)] first:mt-0"
          : level === 2
          ? "mt-4 mb-1.5 text-sm font-semibold text-[var(--text-primary)] first:mt-0"
          : level === 3
          ? "mt-3 mb-1 text-[13px] font-semibold text-[var(--text-primary)]"
          : "mt-2.5 mb-1 text-xs font-semibold text-[var(--text-secondary)]";
      blocks.push(
        <div key={key++} className={cls}>
          {renderInline(text)}
        </div>
      );
      i++;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith(">")) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      blocks.push(
        <blockquote
          key={key++}
          className="my-2 border-l-2 border-[var(--accent-border)] bg-[var(--surface-subtle)]/40 py-1.5 pr-3 pl-3 text-xs leading-relaxed text-[var(--text-secondary)]"
        >
          {quoteLines.map((ql, idx) => (
            <p key={idx}>{renderInline(ql)}</p>
          ))}
        </blockquote>
      );
      continue;
    }

    // Unordered / Task list
    if (/^[-*+]\s+/.test(trimmed)) {
      const listItems: ReactNode[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        const body = lines[i].trim().replace(/^[-*+]\s+/, "");
        const task = body.match(/^\[(x|X| )\]\s+(.+)$/);
        if (task) {
          const done = task[1].toLowerCase() === "x";
          listItems.push(
            <li key={listItems.length} className="flex items-start gap-2">
              <span
                className={`mt-0.5 inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border text-[9px] ${
                  done
                    ? "border-emerald-500 bg-emerald-500 text-white"
                    : "border-[var(--border-hairline)] bg-[var(--surface-base)]"
                }`}
              >
                {done ? <Check className="h-2.5 w-2.5" strokeWidth={3} /> : null}
              </span>
              <span className={done ? "line-through opacity-65" : ""}>
                {renderInline(task[2])}
              </span>
            </li>
          );
        } else {
          listItems.push(
            <li key={listItems.length} className="ml-4 list-disc">
              {renderInline(body)}
            </li>
          );
        }
        i++;
      }
      blocks.push(
        <ul
          key={key++}
          className="my-1.5 space-y-1 text-xs leading-relaxed text-[var(--text-secondary)]"
        >
          {listItems}
        </ul>
      );
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const listItems: ReactNode[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        const body = lines[i].trim().replace(/^\d+\.\s+/, "");
        listItems.push(<li key={listItems.length}>{renderInline(body)}</li>);
        i++;
      }
      blocks.push(
        <ol
          key={key++}
          className="my-1.5 ml-4 list-decimal space-y-1 text-xs leading-relaxed text-[var(--text-secondary)]"
        >
          {listItems}
        </ol>
      );
      continue;
    }

    // Paragraph (coalesce consecutive plain lines)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !lines[i].trim().startsWith("```") &&
      !lines[i].trim().startsWith("#") &&
      !lines[i].trim().startsWith(">") &&
      !/^[-*+]\s+/.test(lines[i].trim()) &&
      !/^\d+\.\s+/.test(lines[i].trim()) &&
      !/^(-{3,}|\*{3,}|_{3,})$/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i].trim());
      i++;
    }
    blocks.push(
      <p
        key={key++}
        className="my-1.5 text-xs leading-relaxed text-[var(--text-secondary)]"
      >
        {renderInline(paraLines.join(" "))}
      </p>
    );
  }

  return (
    <div data-testid="markdown-preview" className="space-y-1">
      {blocks}
    </div>
  );
}
