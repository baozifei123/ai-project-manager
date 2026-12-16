import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createClickVsDoubleClickController,
  preventDoubleClickSelection,
} from "./clickVsDoubleClick";

describe("createClickVsDoubleClickController", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("fires single click after guard delay when no second click arrives", () => {
    const onSingle = vi.fn();
    const onDouble = vi.fn();
    const ctrl = createClickVsDoubleClickController<string>({
      delayMs: 180,
      onSingleClick: onSingle,
      onDoubleClick: onDouble,
    });

    ctrl.handleClick("proj-1", { detail: 1 });
    expect(onSingle).not.toHaveBeenCalled();

    vi.advanceTimersByTime(179);
    expect(onSingle).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onSingle).toHaveBeenCalledTimes(1);
    expect(onSingle).toHaveBeenCalledWith("proj-1");
    expect(onDouble).not.toHaveBeenCalled();
  });

  it("cancels pending single click completely on double click", () => {
    const onSingle = vi.fn();
    const onDouble = vi.fn();
    const ctrl = createClickVsDoubleClickController<string>({
      delayMs: 180,
      onSingleClick: onSingle,
      onDoubleClick: onDouble,
    });

    ctrl.handleClick("proj-1", { detail: 1 });
    vi.advanceTimersByTime(80);
    ctrl.handleClick("proj-1", { detail: 2 });
    ctrl.handleDoubleClick("proj-1", { detail: 2 });

    expect(onDouble).toHaveBeenCalledTimes(1);
    expect(onDouble).toHaveBeenCalledWith("proj-1");

    vi.advanceTimersByTime(500);
    expect(onSingle).not.toHaveBeenCalled();
  });

  it("cancels pending timer when explicitly cancelled (e.g., drag/contextmenu/unmount)", () => {
    const onSingle = vi.fn();
    const onDouble = vi.fn();
    const ctrl = createClickVsDoubleClickController<string>({
      delayMs: 180,
      onSingleClick: onSingle,
      onDoubleClick: onDouble,
    });

    ctrl.handleClick("proj-1", { detail: 1 });
    ctrl.cancel();
    vi.advanceTimersByTime(300);

    expect(onSingle).not.toHaveBeenCalled();
    expect(onDouble).not.toHaveBeenCalled();
  });

  it("replaces pending single click when quickly clicking another row", () => {
    const onSingle = vi.fn();
    const onDouble = vi.fn();
    const ctrl = createClickVsDoubleClickController<string>({
      delayMs: 180,
      onSingleClick: onSingle,
      onDoubleClick: onDouble,
    });

    ctrl.handleClick("proj-1", { detail: 1 });
    vi.advanceTimersByTime(100);
    ctrl.handleClick("proj-2", { detail: 1 });
    vi.advanceTimersByTime(180);

    expect(onSingle).toHaveBeenCalledTimes(1);
    expect(onSingle).toHaveBeenCalledWith("proj-2");
  });

  it("prevents text selection on double mousedown for non-input targets", () => {
    const prevent1 = vi.fn();
    preventDoubleClickSelection({
      detail: 1,
      target: null,
      preventDefault: prevent1,
    });
    expect(prevent1).not.toHaveBeenCalled();

    const prevent2 = vi.fn();
    preventDoubleClickSelection({
      detail: 2,
      target: null,
      preventDefault: prevent2,
    });
    expect(prevent2).toHaveBeenCalledTimes(1);
  });
});
