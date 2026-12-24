import { describe, expect, it } from "vitest";
import type { BookmarkRecord } from "../types";
import {
  buildBookmarkIndex,
  buildProjectBookmarkIndex,
  buildProjectBookmarkInput,
  buildSessionBookmarkInput,
  collectBookmarkTags,
  filterSessionBookmarks,
  findSessionBookmark,
  sessionBookmarkKey,
} from "./bookmarks";

const makeBookmark = (overrides: Partial<BookmarkRecord> = {}): BookmarkRecord => ({
  id: "bm-1",
  entityKind: "session",
  entityKey: "t3:thr-1",
  engine: "t3",
  rawId: "thr-1",
  titleSnapshot: "重构成果榜与收藏夹",
  subtitleSnapshot: "讨论本地快照与防死链方案",
  projectId: "p-1",
  projectName: "AI项目管理器",
  projectPath: "E:\\code\\AI项目管理器",
  sourceUpdatedAt: "2026-12-23T10:00:00.000Z",
  note: "核心设计决策汇总",
  tags: ["架构方案", "复盘范例"],
  createdAt: "2026-12-23T10:00:00Z",
  updatedAt: "2026-12-23T10:05:00Z",
  ...overrides,
});

describe("bookmarks helpers", () => {
  it("matches session bookmarks by rawId or Claude jobId alias", () => {
    const bm = makeBookmark({
      entityKey: "claude:sess-abc",
      engine: "claude",
      rawId: "sess-abc",
    });
    const idx = buildBookmarkIndex([bm]);
    expect(findSessionBookmark(idx, { engine: "claude", rawId: "sess-abc" })?.id).toBe(
      "bm-1"
    );
    expect(
      findSessionBookmark(idx, { engine: "claude", rawId: "other", jobId: "sess-abc" })?.id
    ).toBe("bm-1");
    expect(sessionBookmarkKey("T3", " thr-9 ")).toBe("t3:thr-9");
  });

  it("builds snapshot input with ISO sourceUpdatedAt", () => {
    const input = buildSessionBookmarkInput(
      {
        engine: "codex",
        rawId: "cdx-42",
        title: "修复路径斜杠 bug",
        preview: "explorer.exe 不认正斜杠",
        projectId: "p-1",
        projectName: "AI项目管理器",
        projectPath: "E:\\code\\AI项目管理器",
        updatedTs: 1766484000,
      },
      { note: "经典排查", tags: ["踩坑排错"] }
    );
    expect(input.entityKind).toBe("session");
    expect(input.entityKey).toBe("codex:cdx-42");
    expect(input.note).toBe("经典排查");
    expect(input.tags).toEqual(["踩坑排错"]);
    expect(input.sourceUpdatedAt).toMatch(/^202\d-/);
  });

  it("filters bookmarks by engine, tag, projectPath, and note query", () => {
    const list = [
      makeBookmark(),
      makeBookmark({
        id: "bm-2",
        entityKey: "claude:cc-2",
        engine: "claude",
        rawId: "cc-2",
        titleSnapshot: "排查 Windows 托盘问题",
        projectPath: "E:\\code\\OtherRepo",
        note: "记住 CREATE_NO_WINDOW",
        tags: ["踩坑排错"],
        updatedAt: "2026-12-23T11:00:00Z",
      }),
    ];

    expect(filterSessionBookmarks(list, { query: "create_no_window" }).map((b) => b.id)).toEqual([
      "bm-2",
    ]);
    expect(filterSessionBookmarks(list, { tag: "架构方案" }).map((b) => b.id)).toEqual(["bm-1"]);
    expect(
      filterSessionBookmarks(list, { projectPath: "E:\\code\\AI项目管理器" }).map((b) => b.id)
    ).toEqual(["bm-1"]);
    expect(collectBookmarkTags(list)).toEqual([
      { tag: "踩坑排错", count: 1 },
      { tag: "复盘范例", count: 1 },
      { tag: "架构方案", count: 1 },
    ]);
  });

  it("builds project bookmark index and snapshot input independently of sessions", () => {
    const list = [
      makeBookmark({ id: "bm-sess", entityKind: "session", entityKey: "t3:thr-1" }),
      makeBookmark({
        id: "bm-proj-1",
        entityKind: "project",
        entityKey: "proj-uuid-1",
        engine: null,
        rawId: "proj-uuid-1",
        titleSnapshot: "参考脚手架",
      }),
    ];
    const projectIndex = buildProjectBookmarkIndex(list);
    expect([...projectIndex]).toEqual(["proj-uuid-1"]);

    const input = buildProjectBookmarkInput({
      id: "proj-uuid-2",
      displayName: "精选工具箱",
      folderName: "toolbox",
      path: "E:\\code\\toolbox",
      currentFocus: "  长期参考模板  ",
      updatedAt: "2026-12-24T08:00:00Z",
    });
    expect(input).toEqual({
      entityKind: "project",
      entityKey: "proj-uuid-2",
      engine: null,
      rawId: "proj-uuid-2",
      titleSnapshot: "精选工具箱",
      subtitleSnapshot: "长期参考模板",
      projectId: "proj-uuid-2",
      projectName: "精选工具箱",
      projectPath: "E:\\code\\toolbox",
      sourceUpdatedAt: "2026-12-24T08:00:00Z",
    });
  });
});
