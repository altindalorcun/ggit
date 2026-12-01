import { describe, expect, it } from "vitest";
import type { RefsSnapshot } from "../../ipc/bindings/RefsSnapshot";
import { buildBadgeMap } from "./badges";

const refs: RefsSnapshot = {
  head: { kind: "branch", name: "main", target: "A" },
  local: [
    {
      name: "feature",
      target: "B",
      upstream: "origin/feature",
      isHead: false,
      ahead: null,
      behind: null,
    },
    { name: "main", target: "A", upstream: "origin/main", isHead: true, ahead: null, behind: null },
  ],
  remotes: [
    {
      remote: "origin",
      branches: [
        { name: "HEAD", fullName: "origin/HEAD", target: "A" },
        { name: "main", fullName: "origin/main", target: "A" },
        { name: "feature", fullName: "origin/feature", target: "C" },
      ],
    },
  ],
  tags: [{ name: "v1.0", target: "A", annotated: true }],
  stashes: [],
  operation: "none",
  conflictedCount: 0,
};

describe("buildBadgeMap", () => {
  it("groups refs per commit, HEAD's branch first, combining a branch with its upstream", () => {
    const map = buildBadgeMap(refs, { kind: "branch", name: "main", target: "A" });
    expect(map.get("A")).toEqual([
      { kind: "local", name: "main", isHead: true, upstream: "origin/main" },
      { kind: "tag", name: "v1.0" },
    ]);
    // Upstream elsewhere: no combination, the remote badge stays on its own commit.
    expect(map.get("B")).toEqual([
      { kind: "local", name: "feature", isHead: false, upstream: null },
    ]);
    expect(map.get("C")).toEqual([{ kind: "remote", name: "origin/feature" }]);
  });

  it("adds a HEAD badge on the commit of a detached HEAD", () => {
    const detached: RefsSnapshot = {
      ...refs,
      local: refs.local.map((b) => ({ ...b, isHead: false })),
    };
    const map = buildBadgeMap(detached, { kind: "detached", target: "B" });
    expect(map.get("B")?.[0]).toEqual({ kind: "head" });
  });

  it("returns an empty map without refs", () => {
    expect(buildBadgeMap(undefined, undefined).size).toBe(0);
  });
});
