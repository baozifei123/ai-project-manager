import { describe, expect, it } from "vitest";
import { shouldAllowNativeContextMenu } from "./contextMenuGuard";

describe("shouldAllowNativeContextMenu", () => {
  it("blocks default WebView2 menu on blank/non-editable targets", () => {
    expect(shouldAllowNativeContextMenu({ tagName: "DIV" }, "", false)).toBe(false);
    expect(shouldAllowNativeContextMenu({ tagName: "BUTTON" }, "   ", false)).toBe(false);
    expect(
      shouldAllowNativeContextMenu(
        { tagName: "INPUT", getAttribute: () => "checkbox" },
        "",
        false
      )
    ).toBe(false);
  });

  it("allows native menu for text inputs, textareas, contentEditable, text selection, and Shift escape hatch", () => {
    expect(
      shouldAllowNativeContextMenu(
        { tagName: "INPUT", getAttribute: () => "text" },
        "",
        false
      )
    ).toBe(true);
    expect(shouldAllowNativeContextMenu({ tagName: "TEXTAREA" }, "", false)).toBe(true);
    expect(
      shouldAllowNativeContextMenu({ tagName: "DIV", isContentEditable: true }, "", false)
    ).toBe(true);
    expect(shouldAllowNativeContextMenu({ tagName: "P" }, "selected text", false)).toBe(true);
    expect(shouldAllowNativeContextMenu({ tagName: "DIV" }, "", true)).toBe(true);
  });
});
