import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import {
  positionStageGraph,
  stageEdgeTone,
  type StageGraphResult,
  type StageOffsets,
} from "../../lib/agentTreeModel";

type Camera = { x: number; y: number; scale: number };
type Size = { width: number; height: number };
export function readStageSetting<T>(key: string, fallback: T): T {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") ?? fallback;
  } catch {
    return fallback;
  }
}
export function saveStageSetting(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* Session state still works without storage. */
  }
}
function readOffsets(key: string): StageOffsets {
  const values = readStageSetting<StageOffsets>(key, {});
  return Object.fromEntries(
    Object.entries(values).filter(
      ([, d]) => Number.isFinite(d?.dx) && Number.isFinite(d?.dy) && (d.dx || d.dy),
    ),
  );
}

export function useStageCamera(base: StageGraphResult, size: Size, scope: string) {
  const key = "ai-pm:agent-tree-offsets:v1:" + scope;
  const [offsets, setOffsets] = useState(() => readOffsets(key));
  const graph = useMemo(
    () => (Object.keys(offsets).length ? positionStageGraph(base, offsets) : base),
    [base, offsets],
  );
  const [manual, setManual] = useState<Camera | null>(null);
  const [dragging, setDragging] = useState(false);
  const scale = Math.max(
    0.3,
    Math.min(1, (size.width - 20) / graph.width, (size.height - 92) / graph.height),
  );
  const camera = manual ?? {
    scale,
    x: size.width / 2 - (graph.minX + graph.width / 2) * scale,
    y: size.height / 2 + 32 - (graph.minY + graph.height / 2) * scale,
  };
  const canvas = useRef<HTMLDivElement>(null);
  const dragged = useRef(false);
  const anchorRef = useRef<{
    nodeId: string;
    screenX: number;
    screenY: number;
    scale: number;
  } | null>(null);
  const drag = useRef<{
    id: number;
    x: number;
    y: number;
    camera: Camera;
    ids: string[];
    offsets: StageOffsets;
    next?: StageOffsets;
  } | null>(null);
  useLayoutEffect(() => {
    drag.current = null;
    anchorRef.current = null;
    setDragging(false);
    setManual(null);
    setOffsets(readOffsets(key));
  }, [key]);
  // Anchor-stable camera: after fold/unfold relayout, pin the clicked node at its exact screen position
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    anchorRef.current = null;
    const nextNode = graph.nodes.find((n) => n.id === anchor.nodeId);
    if (!nextNode) return;
    const s = anchor.scale;
    const padX = 28;
    const padTop = 58;
    const padBottom = 28;
    const maxScreenX = Math.max(padX, size.width - nextNode.width * s - padX);
    const maxScreenY = Math.max(padTop, size.height - nextNode.height * s - padBottom);
    const targetScreenX = Math.min(maxScreenX, Math.max(padX, anchor.screenX));
    const targetScreenY = Math.min(maxScreenY, Math.max(padTop, anchor.screenY));
    setManual({
      scale: s,
      x: targetScreenX - nextNode.x * s,
      y: targetScreenY - nextNode.y * s,
    });
  }, [graph, size.width, size.height]);
  function zoom(factor: number, x = size.width / 2, y = size.height / 2) {
    setManual((prev) => {
      const c = prev ?? camera;
      const scale = Math.min(2, Math.max(0.3, c.scale * factor));
      return { scale, x: x - ((x - c.x) * scale) / c.scale, y: y - ((y - c.y) * scale) / c.scale };
    });
  }
  useLayoutEffect(() => {
    const el = canvas.current;
    if (!el) return;
    function wheel(e: WheelEvent) {
      e.preventDefault();
      if (drag.current) return;
      const rect = el!.getBoundingClientRect();
      const delta = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? size.height : 1);
      zoom(
        Math.exp(-Math.max(-200, Math.min(200, delta)) * 0.0016),
        e.clientX - rect.left,
        e.clientY - rect.top,
      );
    }
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  });
  function down(e: PointerEvent<HTMLDivElement>) {
    dragged.current = false;
    const target = e.target as Element;
    if (e.button !== 0 || target.closest("button") || drag.current) return;
    const card = target.closest<HTMLElement>("[data-stage-card]");
    const ids = new Set<string>();
    if (card?.dataset.stageCard) {
      ids.add(card.dataset.stageCard);
      // Layout emits parents first. Hidden descendants never receive offsets.
      if (!e.altKey)
        for (const n of graph.nodes) if (n.parentId && ids.has(n.parentId)) ids.add(n.id);
    }
    (card ?? e.currentTarget).setPointerCapture(e.pointerId);
    drag.current = { id: e.pointerId, x: e.clientX, y: e.clientY, camera, ids: [...ids], offsets };
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.x,
      dy = e.clientY - d.y;
    if (!dragged.current && Math.hypot(dx, dy) < 5) return;
    if (!dragged.current) setDragging(true);
    dragged.current = true;
    const c = d.camera;
    if (!d.ids.length) {
      setManual({ ...c, x: c.x + dx, y: c.y + dy });
      return;
    }
    setManual(c);
    const next = { ...d.offsets };
    for (const id of d.ids) {
      const old = d.offsets[id];
      const x = (old?.dx ?? 0) + dx / c.scale,
        y = (old?.dy ?? 0) + dy / c.scale;
      if (!x && !y) delete next[id];
      else next[id] = { dx: x, dy: y };
    }
    d.next = next;
    setOffsets(next);
  }
  function finish(e: PointerEvent<HTMLDivElement>) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    if (d.next) saveStageSetting(key, d.next);
    drag.current = null;
    setDragging(false);
  }
  function anchorNode(nodeId: string) {
    const target = graph.nodes.find((n) => n.id === nodeId);
    if (!target) return;
    anchorRef.current = {
      nodeId,
      screenX: target.x * camera.scale + camera.x,
      screenY: target.y * camera.scale + camera.y,
      scale: camera.scale,
    };
  }
  function fit() {
    anchorRef.current = null;
    setManual(null);
  }
  function reset() {
    anchorRef.current = null;
    setOffsets({});
    saveStageSetting(key, {});
    fit();
  }
  function resetBranch(ids: readonly string[]) {
    if (ids.length === 0) return;
    setOffsets((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const id of ids) {
        if (id in next) {
          delete next[id];
          changed = true;
        }
      }
      if (!changed) return prev;
      saveStageSetting(key, next);
      return next;
    });
  }
  function hasBranchOffsets(ids: readonly string[]) {
    return ids.some((id) => id in offsets);
  }
  return {
    camera,
    graph,
    fit,
    zoom,
    reset,
    resetBranch,
    hasBranchOffsets,
    anchorNode,
    dragging,
    hasOffsets: Object.keys(offsets).length > 0,
    manual: !!manual,
    setManual,
    bindings: {
      ref: canvas,
      onPointerDown: down,
      onPointerMove: move,
      onPointerUp: finish,
      onPointerCancel: finish,
      onLostPointerCapture: finish,
      onClickCapture: (e: React.MouseEvent) => {
        if (dragged.current && e.detail) e.stopPropagation();
      },
      onDoubleClickCapture: (e: React.MouseEvent) => {
        if (dragged.current || (e.target as Element).closest("button")) e.stopPropagation();
      },
    },
  };
}

export function StageMap({
  graph,
  camera,
  size,
  selected,
  onMove,
}: {
  graph: StageGraphResult;
  camera: Camera;
  size: Size;
  selected?: string;
  onMove: (c: Camera) => void;
}) {
  const [hidden, setHidden] = useState(false);
  const { scale, x, y } = camera;
  const w = size.width / scale,
    h = size.height / scale;
  const ratio = Math.min(158 / Math.max(graph.width, w), 90 / Math.max(graph.height, h));
  const ox = 88 - (graph.minX + graph.width / 2) * ratio,
    oy = 54 - (graph.minY + graph.height / 2) * ratio;
  const grab = useRef<{ x: number; y: number } | null>(null);
  const origin = useRef<{ px: number; py: number } | null>(null);
  function navigate(e: PointerEvent<SVGSVGElement>) {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = ((e.clientX - rect.left) * 176) / rect.width,
      py = ((e.clientY - rect.top) * 108) / rect.height;
    if (e.type === "pointerdown") {
      e.currentTarget.setPointerCapture(e.pointerId);
      const inFrame = (e.target as Element).hasAttribute("data-frame");
      grab.current = inFrame
        ? { x: px - ox + (x / scale) * ratio, y: py - oy + (y / scale) * ratio }
        : { x: (w * ratio) / 2, y: (h * ratio) / 2 };
      origin.current = inFrame ? { px, py } : null;
      if (inFrame) return;
    }
    if (!grab.current) return;
    if (origin.current) {
      if (e.type === "pointerup") grab.current = { x: (w * ratio) / 2, y: (h * ratio) / 2 };
      else if (Math.hypot(px - origin.current.px, py - origin.current.py) < 2) return;
      origin.current = null;
    }
    onMove({
      scale,
      x: ((ox + grab.current.x - px) * scale) / ratio,
      y: ((oy + grab.current.y - py) * scale) / ratio,
    });
  }
  return (
    <div className="absolute bottom-3 left-3 z-10 overflow-hidden rounded-lg border border-[var(--border-strong)] bg-[var(--surface-panel)] shadow-md">
      <button
        className={`px-2 text-xs text-[var(--text-secondary)] ${hidden ? "h-7" : "absolute top-0 right-0"}`}
        title={hidden ? "展开小地图" : "收起小地图"}
        onClick={() => setHidden(!hidden)}
      >
        {hidden ? "⌖" : "−"}
      </button>
      {!hidden && (
        <svg
          viewBox="0 0 176 108"
          width="176"
          height="108"
          className="touch-none cursor-crosshair"
          onPointerDown={navigate}
          onPointerMove={navigate}
          onPointerUp={navigate}
          onLostPointerCapture={() => (grab.current = null)}
        >
          {graph.nodes.map((n) => (
            <circle
              key={n.id}
              cx={ox + (n.x + n.width / 2) * ratio}
              cy={oy + (n.y + n.height / 2) * ratio}
              r={selected === n.id ? 4 : 2.4}
              stroke={selected === n.id ? "var(--text-primary)" : "none"}
              strokeWidth={2}
              fill={
                n.data.status === "failed"
                  ? "#f59e0b"
                  : {
                      blocked: "#f43f5e",
                      running: "#10b981",
                      failed: "#f59e0b",
                      live: "var(--accent)",
                      idle: "#94a3b8",
                    }[stageEdgeTone(n.data)]
              }
            />
          ))}
          <rect
            data-frame=""
            className="cursor-grab active:cursor-grabbing"
            x={ox - (x / scale) * ratio}
            y={oy - (y / scale) * ratio}
            width={w * ratio}
            height={h * ratio}
            fill="var(--accent)"
            fillOpacity=".08"
            stroke="var(--accent)"
            strokeDasharray="4 2"
          />
        </svg>
      )}
    </div>
  );
}
