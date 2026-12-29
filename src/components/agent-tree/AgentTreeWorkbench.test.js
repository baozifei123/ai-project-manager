import { expect, it, vi } from "vitest";
import { AgentTreeWorkbench } from "./AgentTreeWorkbench";

const hooks = vi.hoisted(() => ({
  request: vi.fn(),
  write: vi.fn(),
  refresh: null,
  effects: [],
}));
vi.mock("../../api", () => ({api: {getAgentTreeSnapshot: hooks.request}}));
vi.mock("./PlanCScopedStage", () => ({}));
vi.mock("../InlineSelectPopover", () => ({}));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal(),
  useRef: current => ({current}),
  useState: value => [typeof value === "function" ? value() : value, hooks.write],
  useEffect: effect => hooks.effects.push(effect),
  useCallback: callback => hooks.refresh = callback,
  useMemo: () => { throw Error("render boundary"); },
}));
it("ignores superseded success, failure, completion and unmounted requests", async () => {
  expect(() => AgentTreeWorkbench({})).toThrow("render boundary");
  const pending = [];
  hooks.request.mockImplementation(() => new Promise((resolve,reject) => pending.push({resolve,reject})));
  const cleanup = hooks.effects.at(-1)();
  const failed = hooks.refresh();
  const current = hooks.refresh(true);
  hooks.write.mockClear();
  pending[1].reject(Error("obsolete"));
  await failed;
  expect(hooks.write).not.toHaveBeenCalled();
  pending[2].resolve("fresh");
  await current;
  expect(hooks.write).toHaveBeenCalledWith("fresh");
  hooks.write.mockClear();
  pending[0].resolve("stale");
  await Promise.resolve();
  expect(hooks.write).not.toHaveBeenCalled();
  const last = hooks.refresh();
  cleanup();
  hooks.write.mockClear();
  pending[3].resolve("gone");
  await last;
  expect(hooks.write).not.toHaveBeenCalled();
});

it("joins a force refresh across ordinary pulses and remounts, isolates keys and retries errors", async () => {
  const pending = [];
  hooks.request.mockReset().mockImplementation(() => new Promise((resolve,reject) => pending.push({resolve,reject})));
  function mount(enabledEngines) {
    expect(() => AgentTreeWorkbench({enabledEngines})).toThrow("render boundary");
    return hooks.effects.at(-1)();
  }
  const cleanup = mount(["orca","t3"]);
  const force = hooks.refresh(true);
  const pulse = hooks.refresh(false);
  expect(pending).toHaveLength(2);
  cleanup();
  const unmount = mount(["t3","orca"]);
  expect(pending).toHaveLength(2);
  const other = mount(["claude"]);
  expect(pending).toHaveLength(3);
  pending[2].resolve("other");
  await Promise.resolve();
  hooks.write.mockClear();
  pending[1].resolve("forced");
  await Promise.all([force,pulse]);
  expect(hooks.write).toHaveBeenCalledWith("forced");
  pending[0].resolve("stale");
  await Promise.resolve();
  expect(hooks.write).not.toHaveBeenCalledWith("stale");
  const rejected = hooks.refresh(true);
  pending[3].reject(Error("offline"));
  await rejected;
  const retry = hooks.refresh(false);
  expect(pending).toHaveLength(5);
  pending[4].resolve("recovered");
  await retry;
  expect(hooks.write).toHaveBeenCalledWith("recovered");
  unmount();
  other();
});
