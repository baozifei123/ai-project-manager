import { describe, expect, it } from "vitest";
import {
  getEnabledEngines,
  isEngineEnabled,
  resolveEffectiveEngine,
} from "./aiEngine";

describe("aiEngine active engine helpers", () => {
  it("defaults to all three engines when enabledAiEngines is omitted or empty", () => {
    expect(getEnabledEngines(undefined)).toEqual(["claude", "agy", "t3"]);
    expect(getEnabledEngines({ enabledAiEngines: [] })).toEqual([
      "claude",
      "agy",
      "t3",
    ]);
  });

  it("deduplicates and preserves order of enabled engines", () => {
    expect(
      getEnabledEngines({ enabledAiEngines: ["t3", "agy", "t3"] })
    ).toEqual(["t3", "agy"]);
    expect(
      isEngineEnabled("claude", { enabledAiEngines: ["t3", "agy"] })
    ).toBe(false);
    expect(isEngineEnabled("t3", { enabledAiEngines: ["t3", "agy"] })).toBe(
      true
    );
  });

  it("falls back to enabled engines when preferred or default engine is disabled", () => {
    expect(
      resolveEffectiveEngine(
        { preferredAiEngine: "claude" },
        { defaultAiEngine: "claude", enabledAiEngines: ["t3", "agy"] }
      )
    ).toBe("t3");

    expect(
      resolveEffectiveEngine(
        { preferredAiEngine: "agy" },
        { defaultAiEngine: "t3", enabledAiEngines: ["t3", "agy"] }
      )
    ).toBe("agy");

    expect(
      resolveEffectiveEngine(
        { preferredAiEngine: null },
        { defaultAiEngine: "claude", enabledAiEngines: ["agy"] }
      )
    ).toBe("agy");
  });
});
