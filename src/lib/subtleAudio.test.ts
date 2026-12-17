import { describe, expect, it } from "vitest";
import { shouldPlayChimeNow } from "./subtleAudio";

describe("subtleAudio", () => {
  it("enforces cooldown window to prevent burst chime spam", () => {
    expect(shouldPlayChimeNow(5000, 0, 2500)).toBe(true);
    expect(shouldPlayChimeNow(6000, 5000, 2500)).toBe(false);
    expect(shouldPlayChimeNow(7500, 5000, 2500)).toBe(true);
  });
});
