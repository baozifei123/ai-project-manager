import { describe, expect, it } from "vitest";
import {
  engineDisplayName,
  engineShortTag,
  getEnabledEngines,
  isEngineEnabled,
  resolveEffectiveEngine,
} from "./aiEngine";

describe("aiEngine active engine helpers", () => {
  it("defaults to all four engines when enabledAiEngines is omitted or empty", () => {
    expect(getEnabledEngines(undefined)).toEqual(["claude", "agy", "t3", "codex"]);
    expect(getEnabledEngines({ enabledAiEngines: [] })).toEqual([
      "claude",
      "agy",
      "t3",
      "codex",
    ]);
  });

  it("deduplicates and preserves order of enabled engines", () => {
    expect(
      getEnabledEngines({ enabledAiEngines: ["t3", "agy", "t3", "codex"] })
    ).toEqual(["t3", "agy", "codex"]);
    expect(
      isEngineEnabled("claude", { enabledAiEngines: ["t3", "agy"] })
    ).toBe(false);
    expect(isEngineEnabled("t3", { enabledAiEngines: ["t3", "agy"] })).toBe(
      true
    );
    expect(isEngineEnabled("codex", { enabledAiEngines: ["codex"] })).toBe(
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
        { preferredAiEngine: "codex" },
        { defaultAiEngine: "claude", enabledAiEngines: ["claude", "codex"] }
      )
    ).toBe("codex");

    expect(
      resolveEffectiveEngine(
        { preferredAiEngine: "codex" },
        { defaultAiEngine: "t3", enabledAiEngines: ["t3"] }
      )
    ).toBe("t3");

    expect(
      resolveEffectiveEngine(
        { preferredAiEngine: null },
        { defaultAiEngine: "claude", enabledAiEngines: ["agy"] }
      )
    ).toBe("agy");
  });

  it("sanitizes unknown engine values and returns correct Codex display/tag labels", () => {
    expect(
      getEnabledEngines({
        enabledAiEngines: ["unknown" as never, "codex", "bogus" as never],
      })
    ).toEqual(["codex"]);
    expect(engineDisplayName("codex")).toBe("Codex");
    expect(engineShortTag("codex")).toBe("Codex");
    expect(engineDisplayName("agy")).toBe("Antigravity");
    expect(engineShortTag("agy")).toBe("AGY");
    expect(engineDisplayName("claude")).toBe("Claude Code");
    expect(engineShortTag("claude")).toBe("Claude");
  });
});
