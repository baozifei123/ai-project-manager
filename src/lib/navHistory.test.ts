import { describe, expect, it } from "vitest";
import {
  canGoBack,
  canGoForward,
  createNavHistory,
  pushNavEntry,
  stepNavBack,
  stepNavForward,
} from "./navHistory";

describe("navHistory", () => {
  it("deduplicates identical consecutive entries and navigates back/forward", () => {
    let h = createNavHistory({ tab: "overview", projectId: null });
    expect(canGoBack(h)).toBe(false);
    expect(canGoForward(h)).toBe(false);

    h = pushNavEntry(h, { tab: "overview", projectId: null });
    expect(h.entries).toHaveLength(1);

    h = pushNavEntry(h, { tab: "overview", projectId: "p1" });
    h = pushNavEntry(h, { tab: "sessions", projectId: null });
    expect(canGoBack(h)).toBe(true);
    expect(canGoForward(h)).toBe(false);

    const b1 = stepNavBack(h);
    expect(b1.entry).toEqual({ tab: "overview", projectId: "p1" });
    expect(canGoForward(b1.state)).toBe(true);

    const f1 = stepNavForward(b1.state);
    expect(f1.entry).toEqual({ tab: "sessions", projectId: null });
  });

  it("truncates forward stack when pushing after stepping back", () => {
    let h = createNavHistory({ tab: "overview", projectId: null });
    h = pushNavEntry(h, { tab: "pool", projectId: null });
    h = pushNavEntry(h, { tab: "report", projectId: null });

    const back = stepNavBack(h);
    const branched = pushNavEntry(back.state, { tab: "assets", projectId: null });
    expect(canGoForward(branched)).toBe(false);
    expect(branched.entries.map((e) => e.tab)).toEqual([
      "overview",
      "pool",
      "assets",
    ]);
  });
});
