import type { HeadState } from "../../ipc/bindings/HeadState";
import type { RefsSnapshot } from "../../ipc/bindings/RefsSnapshot";

/** One ref label on a commit row. */
export type Badge =
  /** Detached HEAD. */
  | { kind: "head" }
  /** `upstream` is set only when the upstream points at the same commit (one combined badge). */
  | { kind: "local"; name: string; isHead: boolean; upstream: string | null }
  | { kind: "remote"; name: string }
  | { kind: "tag"; name: string };

function push(map: Map<string, Badge[]>, commit: string, badge: Badge) {
  const list = map.get(commit);
  if (list) list.push(badge);
  else map.set(commit, [badge]);
}

/**
 * Groups refs by the commit they point at, in display order: detached HEAD, HEAD's
 * branch, other local branches, remote-tracking branches, tags. A local branch whose
 * upstream sits on the same commit absorbs it; `<remote>/HEAD` is a pointer to another
 * remote branch and is left out.
 */
export function buildBadgeMap(
  refs: RefsSnapshot | undefined,
  head: HeadState | undefined,
): Map<string, Badge[]> {
  const map = new Map<string, Badge[]>();
  if (!refs) return map;

  const remoteTarget = new Map<string, string>();
  for (const group of refs.remotes) {
    for (const b of group.branches) remoteTarget.set(b.fullName, b.target);
  }

  if (head?.kind === "detached") push(map, head.target, { kind: "head" });

  const absorbed = new Set<string>();
  const locals = [...refs.local].sort((a, b) => Number(b.isHead) - Number(a.isHead));
  for (const b of locals) {
    const synced = b.upstream !== null && remoteTarget.get(b.upstream) === b.target;
    if (synced && b.upstream) absorbed.add(b.upstream);
    push(map, b.target, {
      kind: "local",
      name: b.name,
      isHead: b.isHead,
      upstream: synced ? b.upstream : null,
    });
  }

  for (const group of refs.remotes) {
    for (const b of group.branches) {
      if (b.name === "HEAD" || absorbed.has(b.fullName)) continue;
      push(map, b.target, { kind: "remote", name: b.fullName });
    }
  }

  for (const t of refs.tags) push(map, t.target, { kind: "tag", name: t.name });
  return map;
}
