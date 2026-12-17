import { describe, expect, it } from "vitest";
import { findLatestUndoToast } from "./undoManager";

describe("undoManager", () => {
  it("picks the most recent toast with an undo action and ignores non-undo actions", () => {
    const noop = () => {};
    const list = [
      { id: 1, action: { label: "撤销", onClick: noop } },
      { id: 2, action: { label: "暂存 2 处改动", onClick: noop } },
      { id: 3, action: { label: "撤销更改", onClick: noop } },
      { id: 4 },
    ];
    expect(findLatestUndoToast(list)?.id).toBe(3);
  });

  it("returns null when no undoable toast exists", () => {
    const noop = () => {};
    expect(
      findLatestUndoToast([{ id: 1, action: { label: "查看", onClick: noop } }])
    ).toBeNull();
  });
});
