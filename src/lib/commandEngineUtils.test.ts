import { describe, expect, it } from "vitest";
import type { ProjectView } from "../types";
import {
  detectCommandInputMode,
  parseQuickCaptureInput,
} from "./commandEngineUtils";

function makeProj(id: string, displayName: string, pinned = false): ProjectView {
  return {
    id,
    path: `E:\\code\\${id}`,
    folderName: id,
    displayName,
    stage: "active",
    projectKind: "dev",
    priority: "medium",
    groupName: null,
    currentFocus: "",
    tags: [],
    isManual: false,
    isMissing: false,
    isPinned: pinned,
    lastReviewedCommit: null,
    lastReviewedAt: null,
    skipGithubCheck: false,
    skipVersionCheck: false,
    skipReviewCheck: false,
    customCommands: [],
    createdAt: "2026-11-01T00:00:00Z",
    updatedAt: "2026-11-27T00:00:00Z",
    openChangeCount: 0,
    inProgressChangeCount: 0,
    highPriorityCount: 0,
    progressCount: 0,
    nextChange: null,
    delivery: {} as ProjectView["delivery"],
    claudeActivity: {
      lastActiveTs: 1000,
      lastPromptPreview: null,
      sessionCount: 0,
      memoryCount: 0,
    },
    health: {} as ProjectView["health"],
  };
}

describe("commandEngineUtils", () => {
  it("detects +, >, and normal input modes cleanly", () => {
    expect(detectCommandInputMode("+ 修复登录")).toEqual({
      mode: "capture",
      body: "修复登录",
    });
    expect(detectCommandInputMode("  > 隐身")).toEqual({
      mode: "commands",
      body: "隐身",
    });
    expect(detectCommandInputMode("ai项目")).toEqual({
      mode: "all",
      body: "ai项目",
    });
  });

  it("parses @project and !priority tokens for 1-second quick capture", () => {
    const p1 = makeProj("ai-pm", "AI项目管理器", true);
    const p2 = makeProj("web-app", "门户网站", false);
    const parsed = parseQuickCaptureInput("@门户 修复导航闪烁 !高", [p1, p2]);
    expect(parsed.matchedProject?.id).toBe("web-app");
    expect(parsed.priority).toBe("high");
    expect(parsed.title).toBe("修复导航闪烁");
  });

  it("falls back to fallbackProjectId or top pinned project when @project is omitted", () => {
    const p1 = makeProj("ai-pm", "AI项目管理器", true);
    const p2 = makeProj("web-app", "门户网站", false);
    const fallback = parseQuickCaptureInput("补充单测 !low", [p1, p2], "web-app");
    expect(fallback.matchedProject?.id).toBe("web-app");
    expect(fallback.priority).toBe("low");
    expect(fallback.title).toBe("补充单测");

    const pinned = parseQuickCaptureInput("打磨顶栏", [p1, p2]);
    expect(pinned.matchedProject?.id).toBe("ai-pm");
    expect(pinned.priority).toBe("medium");
  });
});
