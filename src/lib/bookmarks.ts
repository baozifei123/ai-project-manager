import {
  projectTitle,
  type AiEngine,
  type BookmarkRecord,
  type ProjectView,
  type UpsertBookmarkInput,
} from "../types";
import { cwdMatchesProject, normalizeWinPathKey } from "./stealthUtils";
import type { UnifiedRadarSession } from "./unifiedRadar";

export const PRESET_BOOKMARK_TAGS = [
  "架构方案",
  "踩坑排错",
  "提示词灵感",
  "复盘范例",
  "常用参考",
] as const;

export function sessionBookmarkKey(engine: string, id: string): string {
  return `${engine.trim().toLowerCase()}:${id.trim()}`;
}

export function buildBookmarkIndex(
  bookmarks: BookmarkRecord[]
): Map<string, BookmarkRecord> {
  const map = new Map<string, BookmarkRecord>();
  for (const bm of bookmarks) {
    if (bm.entityKind !== "session") continue;
    map.set(bm.entityKey, bm);
    if (bm.engine && bm.rawId) {
      map.set(sessionBookmarkKey(bm.engine, bm.rawId), bm);
    }
  }
  return map;
}

export function buildProjectBookmarkIndex(
  bookmarks: BookmarkRecord[]
): Set<string> {
  const set = new Set<string>();
  for (const bm of bookmarks) {
    if (bm.entityKind !== "project") continue;
    const key = bm.entityKey.trim();
    if (key) set.add(key);
  }
  return set;
}

export function buildProjectBookmarkInput(
  project: Pick<
    ProjectView,
    "id" | "displayName" | "folderName" | "path" | "currentFocus" | "updatedAt"
  >
): UpsertBookmarkInput {
  const title = projectTitle(project);
  const subtitle = project.currentFocus?.trim() || null;
  return {
    entityKind: "project",
    entityKey: project.id,
    engine: null,
    rawId: project.id,
    titleSnapshot: title,
    subtitleSnapshot: subtitle,
    projectId: project.id,
    projectName: title,
    projectPath: project.path,
    sourceUpdatedAt: project.updatedAt || null,
  };
}

export function findSessionBookmark(
  index: Map<string, BookmarkRecord>,
  session: { engine: string; rawId: string; jobId?: string | null }
): BookmarkRecord | undefined {
  const byRaw = index.get(sessionBookmarkKey(session.engine, session.rawId));
  if (byRaw) return byRaw;
  if (session.jobId) {
    return index.get(sessionBookmarkKey(session.engine, session.jobId));
  }
  return undefined;
}

export function buildSessionBookmarkInput(
  session: Pick<
    UnifiedRadarSession,
    | "engine"
    | "rawId"
    | "title"
    | "preview"
    | "projectId"
    | "projectName"
    | "projectPath"
    | "updatedTs"
  >,
  extras?: { note?: string | null; tags?: string[] }
): UpsertBookmarkInput {
  const key = sessionBookmarkKey(session.engine, session.rawId);
  const sourceUpdatedAt =
    session.updatedTs > 0 ? new Date(session.updatedTs * 1000).toISOString() : null;
  const input: UpsertBookmarkInput = {
    entityKind: "session",
    entityKey: key,
    engine: session.engine,
    rawId: session.rawId,
    titleSnapshot: session.title || session.rawId,
    subtitleSnapshot: session.preview ?? null,
    projectId: session.projectId ?? null,
    projectName: session.projectName ?? null,
    projectPath: session.projectPath ?? null,
    sourceUpdatedAt,
  };
  if (extras && "note" in extras) {
    input.note = extras.note ?? null;
  }
  if (extras && "tags" in extras) {
    input.tags = extras.tags;
  }
  return input;
}

export function collectBookmarkTags(
  bookmarks: BookmarkRecord[]
): { tag: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const bm of bookmarks) {
    for (const raw of bm.tags) {
      const tag = raw.trim();
      if (!tag) continue;
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  return Array.from(counts, ([tag, count]) => ({ tag, count })).sort(
    (a, b) => b.count - a.count || a.tag.localeCompare(b.tag, "zh-CN")
  );
}

export function filterSessionBookmarks(
  bookmarks: BookmarkRecord[],
  opts: {
    engine?: AiEngine | "all";
    projectPath?: string;
    tag?: string | null;
    query?: string;
  }
): BookmarkRecord[] {
  const q = (opts.query ?? "").trim().toLowerCase();
  const root = opts.projectPath ? normalizeWinPathKey(opts.projectPath) : "";
  const tag = opts.tag?.trim() || null;

  return bookmarks
    .filter((bm) => {
      if (bm.entityKind !== "session") return false;
      if (opts.engine && opts.engine !== "all" && bm.engine !== opts.engine) {
        return false;
      }
      if (root && !cwdMatchesProject(bm.projectPath, root)) {
        return false;
      }
      if (tag && !bm.tags.includes(tag)) {
        return false;
      }
      if (q) {
        const hay = [
          bm.titleSnapshot,
          bm.subtitleSnapshot,
          bm.note,
          bm.projectName,
          bm.projectPath,
          bm.rawId,
          bm.entityKey,
          ...bm.tags,
        ];
        return hay.some((v) => v?.toLowerCase().includes(q));
      }
      return true;
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
