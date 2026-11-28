import { render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GraphPageRow } from "../../ipc/bindings/GraphPageRow";
import { GraphCanvas, MAX_BACKING_PX } from "./GraphCanvas";
import type { GraphCanvasProps } from "./GraphCanvas";

interface Recorder {
  arcs: number;
  clears: number;
  fills: unknown[];
}

/** Records what drawGraph does on any canvas (the global setup stub returns null). */
function installFakeContext(): Recorder {
  const rec: Recorder = { arcs: 0, clears: 0, fills: [] };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
    this: HTMLCanvasElement,
  ) {
    const ctx = {
      canvas: this,
      lineWidth: 1,
      lineCap: "butt",
      strokeStyle: "",
      fillStyle: "",
      globalCompositeOperation: "source-over",
      setTransform() {},
      clearRect() {
        rec.clears++;
      },
      beginPath() {},
      moveTo() {},
      lineTo() {},
      bezierCurveTo() {},
      arc() {
        rec.arcs++;
      },
      stroke() {},
      fill() {
        rec.fills.push(ctx.fillStyle);
      },
    };
    return ctx as unknown as RenderingContext;
  } as typeof HTMLCanvasElement.prototype.getContext);
  return rec;
}

function row(index: number, parents = 1): GraphPageRow {
  return {
    index,
    commit: {
      id: `id${index}`,
      shortId: `id${index}`,
      parents: Array.from({ length: parents }, (_, i) => `p${index}-${i}`),
      summary: `Commit ${index}`,
      authorName: "A",
      authorEmail: "a@example.com",
      authorTime: 0,
    },
    graph: { lane: 0, color: 0, edges: [{ fromLane: 0, toLane: 0, color: 0, kind: "pass" }] },
  };
}

function scroller(height: number): HTMLElement {
  const el = document.createElement("div");
  Object.defineProperty(el, "clientHeight", { configurable: true, value: height });
  document.body.append(el);
  return el;
}

function props(overrides: Partial<GraphCanvasProps>): GraphCanvasProps {
  return {
    scrollElement: null,
    total: 100,
    rowHeight: 28,
    laneWidth: 14,
    width: 40,
    paddingStart: 0,
    getRow: () => undefined,
    headId: null,
    visibleLanes: 2,
    overflowing: false,
    ...overrides,
  };
}

function setDpr(value: number) {
  Object.defineProperty(window, "devicePixelRatio", { configurable: true, value });
}

describe("GraphCanvas", () => {
  let rec: Recorder;

  beforeEach(() => {
    rec = installFakeContext();
    setDpr(1);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.documentElement.removeAttribute("data-theme");
    document.documentElement.style.removeProperty("--lane-0");
    document.body.innerHTML = "";
  });

  it("is hidden from assistive technology", () => {
    const { container } = render(<GraphCanvas {...props({})} />);
    expect(container.querySelector("canvas")).toHaveAttribute("aria-hidden", "true");
  });

  it("fades the right edge only when lanes overflow the column", () => {
    const { container, rerender } = render(<GraphCanvas {...props({})} />);
    expect(container.querySelector("canvas")).not.toHaveAttribute("data-overflowing");
    rerender(<GraphCanvas {...props({ overflowing: true })} />);
    expect(container.querySelector("canvas")).toHaveAttribute("data-overflowing", "true");
  });

  it("sizes the backing store by the device pixel ratio", async () => {
    setDpr(2);
    const { container } = render(<GraphCanvas {...props({ scrollElement: scroller(560) })} />);
    const canvas = container.querySelector("canvas");
    if (!canvas) throw new Error("no canvas");
    await waitFor(() => expect(canvas.width).toBe(40 * 2));
    const cssHeight = parseFloat(canvas.style.height);
    expect(cssHeight).toBeGreaterThanOrEqual(560);
    expect(canvas.height).toBe(cssHeight * 2);
  });

  it("caps the backing store at 8192 device px for a huge viewport at DPR 3", async () => {
    setDpr(3);
    const { container } = render(
      <GraphCanvas {...props({ scrollElement: scroller(4000), total: 100_000 })} />,
    );
    const canvas = container.querySelector("canvas");
    if (!canvas) throw new Error("no canvas");
    // The default 300x150 canvas is replaced on the first draw.
    await waitFor(() => expect(canvas.style.height).not.toBe(""));
    expect(canvas.height).toBeLessThanOrEqual(MAX_BACKING_PX);
    expect(canvas.height).toBeGreaterThan(MAX_BACKING_PX * 0.9);
    // Still covers the whole viewport (at a reduced pixel ratio).
    expect(parseFloat(canvas.style.height)).toBeGreaterThanOrEqual(4000);
  });

  it("redraws when a late page arrives (getRow changes)", async () => {
    const el = scroller(560);
    const { rerender } = render(<GraphCanvas {...props({ scrollElement: el })} />);
    await waitFor(() => expect(rec.clears).toBeGreaterThan(0));
    expect(rec.arcs).toBe(0);

    const loaded = Array.from({ length: 100 }, (_, i) => row(i));
    rerender(<GraphCanvas {...props({ scrollElement: el, getRow: (i) => loaded[i] })} />);
    await waitFor(() => expect(rec.arcs).toBeGreaterThan(0));
  });

  it("re-reads the lane palette when data-theme changes", async () => {
    document.documentElement.style.setProperty("--lane-0", "#111111");
    const loaded = Array.from({ length: 100 }, (_, i) => row(i));
    render(<GraphCanvas {...props({ scrollElement: scroller(560), getRow: (i) => loaded[i] })} />);
    await waitFor(() => expect(rec.fills).toContain("#111111"));

    document.documentElement.style.setProperty("--lane-0", "#222222");
    document.documentElement.setAttribute("data-theme", "dark");
    await waitFor(() => expect(rec.fills).toContain("#222222"));
  });
});
