import { describe, expect, it, vi } from "vitest";
import { createQueryClient } from "../../app/queryClient";
import type { ConflictFile } from "../../ipc/bindings/ConflictFile";
import { getConflict } from "../../ipc/repo";
import { MAX_MARKER_CHECKS, markersLeftIn, shouldAsk } from "./markersLeft";

vi.mock("../../ipc/repo", () => ({ getConflict: vi.fn() }));

const file = (path: string, markerCount: number): ConflictFile => ({
  path,
  kind: "bothModified",
  base: null,
  ours: null,
  theirs: null,
  worktreeOid: null,
  text: { kind: "unavailable", reason: "noMarkers" },
  markerCount,
});

describe("markersLeftIn", () => {
  it("counts files with markers and their marker lines, reading at most the bound", async () => {
    vi.mocked(getConflict).mockImplementation(async (_repo, path) =>
      file(path, path === "f0" ? 3 : path === "f1" ? 4 : 0),
    );
    const paths = Array.from({ length: MAX_MARKER_CHECKS + 2 }, (_, i) => `f${i}`);
    const left = await markersLeftIn(createQueryClient(), "/r", paths);
    expect(left).toEqual({ files: 2, markers: 7, unchecked: 2 });
    expect(getConflict).toHaveBeenCalledTimes(MAX_MARKER_CHECKS);
    expect(shouldAsk(left)).toBe(true);
  });

  it("counts an unreadable file as unchecked, and asks nothing for clean files", async () => {
    vi.mocked(getConflict).mockReset();
    vi.mocked(getConflict).mockImplementation(async (_repo, path) => {
      if (path === "bad") throw { kind: "io", message: "unreadable" };
      return file(path, 0);
    });
    const client = createQueryClient();
    expect(await markersLeftIn(client, "/r", ["ok", "bad"])).toEqual({
      files: 0,
      markers: 0,
      unchecked: 1,
    });
    const clean = await markersLeftIn(client, "/r", ["ok"]);
    expect(shouldAsk(clean)).toBe(false);
  });
});
