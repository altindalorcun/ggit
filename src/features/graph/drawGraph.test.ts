import { describe, expect, it } from "vitest";
import type { GraphRow } from "../../ipc/bindings/GraphRow";
import { drawGraph, GRAPH_PADDING } from "./drawGraph";
import type { GraphContext } from "./drawGraph";

interface Call {
  name: string;
  args: unknown[];
}

function mockContext() {
  const calls: Call[] = [];
  const rec =
    (name: string) =>
    (...args: unknown[]) => {
      calls.push({ name, args });
    };
  const ctx: GraphContext = {
    canvas: { width: 200, height: 400 },
    setTransform: rec("setTransform"),
    clearRect: rec("clearRect"),
    beginPath: rec("beginPath"),
    moveTo: rec("moveTo"),
    lineTo: rec("lineTo"),
    bezierCurveTo: rec("bezierCurveTo"),
    arc: rec("arc"),
    stroke: () => calls.push({ name: "stroke", args: [ctx.strokeStyle] }),
    fill: rec("fill"),
    lineWidth: 1,
    lineCap: "butt",
    strokeStyle: "",
    fillStyle: "",
    globalCompositeOperation: "source-over",
    setLineDash: rec("setLineDash"),
  };
  const count = (name: string) => calls.filter((c) => c.name === name).length;
  return { ctx, calls, count };
}

const COLORS = ["#c0", "#c1", "#c2", "#c3", "#c4", "#c5", "#c6", "#c7"];
const OPTS = { rowHeight: 28, laneWidth: 14, firstIndex: 0, colors: COLORS, dpr: 1 };
const x = (lane: number) => GRAPH_PADDING + lane * 14 + 7;

// M merges B into A:  M(lane 0) -> A (first parent, lane 0), B (second parent, lane 1); B -> A.
const merge: GraphRow = {
  lane: 0,
  color: 0,
  edges: [
    { fromLane: 0, toLane: 0, color: 0, kind: "pass" },
    { fromLane: 0, toLane: 1, color: 1, kind: "merge" },
  ],
};
const side: GraphRow = {
  lane: 1,
  color: 1,
  edges: [
    { fromLane: 0, toLane: 0, color: 0, kind: "pass" },
    { fromLane: 1, toLane: 0, color: 1, kind: "branch" },
  ],
};
const root: GraphRow = { lane: 0, color: 0, edges: [] };

describe("drawGraph", () => {
  it("draws one node per commit and a cubic curve for the merge edge", () => {
    const { ctx, calls, count } = mockContext();
    drawGraph(ctx, [merge, side, root], OPTS);

    expect(count("arc")).toBe(3);
    const curves = calls.filter((c) => c.name === "bezierCurveTo");
    // merge (row 0 -> row 1) and branch (row 1 -> row 2); pass edges stay straight
    expect(curves).toHaveLength(2);
    expect(curves[0].args.slice(4)).toEqual([x(1), 28 * 1.5]);
    expect(curves[1].args.slice(4)).toEqual([x(0), 28 * 2.5]);
    expect(count("lineTo")).toBe(2);
  });

  it("puts each node at its lane on the row's center line, radius 4", () => {
    const { ctx, calls } = mockContext();
    drawGraph(ctx, [merge, side, root], OPTS);
    const arcs = calls.filter((c) => c.name === "arc").map((c) => c.args.slice(0, 3));
    expect(arcs).toContainEqual([x(1), 28 * 1.5, 4]);
    expect(arcs).toContainEqual([x(0), 28 * 2.5, 4]);
  });

  it("draws merge commits hollow: the node is cleared and stroked, not filled", () => {
    const { ctx, calls } = mockContext();
    drawGraph(ctx, [merge], { ...OPTS, merges: [true] });
    const arcAt = calls.findIndex((c) => c.name === "arc");
    const after = calls.slice(arcAt + 1).map((c) => c.name);
    expect(after).toEqual(["fill", "stroke"]);
    expect(ctx.globalCompositeOperation).toBe("source-over");
  });

  it("takes merge-ness from the flag, even when the other parent is outside the walk", () => {
    // A merge whose second parent was not walked (e.g. shallow): no merge edge at all.
    const shallowMerge: GraphRow = {
      lane: 0,
      color: 0,
      edges: [{ fromLane: 0, toLane: 0, color: 0, kind: "pass" }],
    };
    const hollow = mockContext();
    drawGraph(hollow.ctx, [shallowMerge, root], { ...OPTS, merges: [true, false] });
    const firstArc = hollow.calls.findIndex((c) => c.name === "arc");
    expect(hollow.calls.slice(firstArc + 1, firstArc + 3).map((c) => c.name)).toEqual([
      "fill",
      "stroke",
    ]);
    expect(hollow.calls[firstArc].args[2]).toBeLessThan(4);

    // Without the flag, a row with a merge edge is a plain filled node.
    const filled = mockContext();
    drawGraph(filled.ctx, [merge], OPTS);
    const arcAt = filled.calls.findIndex((c) => c.name === "arc");
    expect(filled.calls[arcAt].args[2]).toBe(4);
    expect(filled.calls.slice(arcAt + 1).map((c) => c.name)).toEqual(["fill"]);
  });

  it("rings the HEAD node with the accent color", () => {
    const { ctx, calls, count } = mockContext();
    drawGraph(ctx, [merge, side, root], { ...OPTS, firstIndex: 10, headRow: 12, accent: "#gold" });
    expect(count("arc")).toBe(4);
    const strokes = calls.filter((c) => c.name === "stroke").map((c) => c.args[0]);
    expect(strokes).toContain("#gold");
  });

  it("skips rows that are not loaded yet", () => {
    const { ctx, count } = mockContext();
    drawGraph(ctx, [merge, undefined, root], OPTS);
    expect(count("arc")).toBe(2);
  });

  it("scales by the device pixel ratio and clears the canvas first", () => {
    const { ctx, calls } = mockContext();
    drawGraph(ctx, [root], { ...OPTS, dpr: 2 });
    expect(calls[0]).toEqual({ name: "setTransform", args: [1, 0, 0, 1, 0, 0] });
    expect(calls[1]).toEqual({ name: "clearRect", args: [0, 0, 200, 400] });
    expect(calls[2]).toEqual({ name: "setTransform", args: [2, 0, 0, 2, 0, 0] });
  });

  it("shifts everything by offsetY", () => {
    const { ctx, calls } = mockContext();
    drawGraph(ctx, [root], { ...OPTS, offsetY: -28 });
    const arc = calls.find((c) => c.name === "arc");
    expect(arc?.args.slice(0, 2)).toEqual([x(0), 14 - 28]);
  });

  it("clamps nodes and edge endpoints beyond the visible lanes to the last visible lane", () => {
    const deep: GraphRow = {
      lane: 15,
      color: 0,
      edges: [
        { fromLane: 15, toLane: 14, color: 0, kind: "pass" },
        { fromLane: 15, toLane: 3, color: 1, kind: "branch" },
      ],
    };
    const { ctx, calls } = mockContext();
    drawGraph(ctx, [deep, root], { ...OPTS, visibleLanes: 12 });
    const arc = calls.find((c) => c.name === "arc");
    expect(arc?.args.slice(0, 2)).toEqual([x(11), 14]);
    // 15 -> 14 collapses into a straight line on lane 11; 15 -> 3 curves from lane 11.
    const move = calls.filter((c) => c.name === "moveTo");
    expect(move.every((c) => c.args[0] === x(11))).toBe(true);
    expect(calls.filter((c) => c.name === "lineTo")[0].args[0]).toBe(x(11));
    expect(calls.find((c) => c.name === "bezierCurveTo")?.args[4]).toBe(x(3));
  });

  /** The calls made while the WIP dash was set. */
  function dashed(calls: Call[]): Call[] {
    const on = calls.findIndex(
      (c) => c.name === "setLineDash" && (c.args[0] as number[]).length > 0,
    );
    const off = calls.findIndex((c, i) => i > on && c.name === "setLineDash");
    expect(on).toBeGreaterThan(-1);
    expect(off).toBeGreaterThan(on);
    return calls.slice(on, off);
  }

  it("draws the WIP ring in HEAD's lane, joined straight down, when HEAD is the top commit", () => {
    const { ctx, calls } = mockContext();
    // Row 0 is WIP (no graph row); HEAD is row 1, lane 1, color 1.
    drawGraph(ctx, [undefined, side, merge], {
      ...OPTS,
      wip: { lane: 1, free: false, color: 1, head: { row: 1, lane: 1 } },
    });
    const wip = dashed(calls);
    expect(wip).toContainEqual({ name: "moveTo", args: [x(1), 14 + 4] });
    expect(wip).toContainEqual({ name: "lineTo", args: [x(1), 42 - 4] });
    expect(wip).toContainEqual({ name: "arc", args: [x(1), 14, 4, 0, Math.PI * 2] });
    expect(wip.filter((c) => c.name === "bezierCurveTo")).toHaveLength(0);
    expect(wip.filter((c) => c.name === "stroke").map((c) => c.args[0])).toEqual(["#c1", "#c1"]);
  });

  it("runs the connector down a free lane and curves into HEAD's node, over no other node", () => {
    const { ctx, calls } = mockContext();
    // maxLanes 2: the free lane is 2. HEAD is display row 6 (commit row 5), lane 0.
    const rows = [undefined, merge, side, merge, side, merge, root];
    drawGraph(ctx, rows, {
      ...OPTS,
      wip: { lane: 2, free: true, color: 0, head: { row: 6, lane: 0 } },
    });
    const wip = dashed(calls);
    expect(wip).toContainEqual({ name: "arc", args: [x(2), 14, 4, 0, Math.PI * 2] });
    // Straight down lane 2 to the row above HEAD...
    expect(wip).toContainEqual({ name: "moveTo", args: [x(2), 14 + 4] });
    expect(wip).toContainEqual({ name: "lineTo", args: [x(2), 5 * 28 + 14] });
    // ...then a vertical-tangent curve into HEAD's node.
    const curve = wip.find((c) => c.name === "bezierCurveTo");
    expect(curve?.args.slice(4)).toEqual([x(0), 6 * 28 + 14]);
    // Every straight segment stays in the free lane: no commit node lies under it.
    for (const c of wip.filter((c) => c.name === "moveTo" || c.name === "lineTo")) {
      expect(c.args[0]).toBe(x(2));
    }
  });

  it("runs the connector to the bottom edge while HEAD's row is unresolved", () => {
    const { ctx, calls } = mockContext();
    drawGraph(ctx, [undefined, merge, side], {
      ...OPTS,
      wip: { lane: 2, free: true, color: 2, head: "pending" },
    });
    const wip = dashed(calls);
    expect(wip).toContainEqual({ name: "lineTo", args: [x(2), 3 * 28] });
    expect(wip.filter((c) => c.name === "bezierCurveTo")).toHaveLength(0);
  });

  it("draws only the WIP ring without a HEAD commit", () => {
    const { ctx, calls } = mockContext();
    drawGraph(ctx, [undefined], {
      ...OPTS,
      wip: { lane: 0, free: false, color: 0, head: null },
    });
    expect(calls.filter((c) => c.name === "lineTo")).toHaveLength(0);
    expect(calls.filter((c) => c.name === "arc")).toHaveLength(1);
  });
});
