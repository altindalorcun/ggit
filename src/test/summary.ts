import type { RepoSummary } from "../ipc/bindings/RepoSummary";

/** Test fixture: a RepoSummary whose id is its path and name its last segment. */
export function summaryFor(path: string): RepoSummary {
  const name =
    path
      .split(/[\\/]+/)
      .filter(Boolean)
      .pop() ?? path;
  const summary: RepoSummary = {
    id: path,
    name,
    path,
    isBare: false,
    head: { kind: "detached", target: "abc" },
  };
  return summary;
}
