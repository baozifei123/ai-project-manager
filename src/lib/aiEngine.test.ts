import { describe, expect, it } from "vitest";
import {
  engineDisplayName,
  engineShortTag,
  getEnabledEngines,
  resolveEffectiveEngine,
} from "./aiEngine";

describe("aiEngine active engine helpers", () => {
  it("defaults to all five engines when enabledAiEngines is omitted or empty", () => {
    expect(getEnabledEngines(undefined)).toEqual([
      "claude",
      "agy",
      "t3",
      "codex",
      "orca",
    ]);
    expect(getEnabledEngines({ enabledAiEngines: [] })).toEqual([
      "claude",
      "agy",
      "t3",
      "codex",
      "orca",
    ]);
  });

  it("deduplicates and preserves order of enabled engines", () => {
    expect(
      getEnabledEngines({ enabledAiEngines: ["t3", "agy", "t3", "codex"] })
    ).toEqual(["t3", "agy", "codex"]);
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
    expect(engineDisplayName("orca")).toBe("Orca");
    expect(engineShortTag("orca")).toBe("Orca");
  });

  it("prefers Orca over T3 when t3ArchiveMode is enabled and Orca is available", () => {
    expect(
      resolveEffectiveEngine(
        { preferredAiEngine: "t3" },
        {
          defaultAiEngine: "t3",
          enabledAiEngines: ["claude", "t3", "orca"],
          t3ArchiveMode: true,
        }
      )
    ).toBe("orca");

    expect(
      resolveEffectiveEngine(
        { preferredAiEngine: "claude" },
        {
          defaultAiEngine: "t3",
          enabledAiEngines: ["claude", "t3", "orca"],
          t3ArchiveMode: true,
        }
      )
    ).toBe("claude");

    expect(
      resolveEffectiveEngine(
        { preferredAiEngine: "t3" },
        {
          defaultAiEngine: "t3",
          enabledAiEngines: ["claude", "t3"],
          t3ArchiveMode: true,
        }
      )
    ).toBe("t3");
  });
});
