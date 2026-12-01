import type { QueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { toast } from "../../design/primitives";
import type { IpcError } from "../../ipc/errors";
import { getRefs } from "../../ipc/repo";
import { escapeHidden } from "../actions/commandText";
import { displayOutput } from "../branches/checkoutConflict";
import { fetchCommitDetail } from "../commit-detail/queries";

const SHORT_SHA = 7;

/** git's mark of a path it left conflicted (`CONFLICT (content): Merge conflict in a.txt`). */
const CONFLICT_LINE = /^CONFLICT \(/m;

export interface MergeResult {
  repoId: string;
  /** The merged branch, as shown (`feat`, `origin/feat`). */
  source: string;
  /** HEAD's commit before the merge (`null`: not known). */
  before: string | null;
  /** HEAD's commit after it (`null`: not known). */
  after: string | null;
}

/**
 * Tells how a merge that git finished ended, from where HEAD went: nowhere ("Already up
 * to date"), to a commit with one parent (a fast-forward), or to a new merge commit.
 */
export async function toastMergeResult(
  { repoId, source, before, after }: MergeResult,
  client: QueryClient,
  t: TFunction,
): Promise<void> {
  const say = (text: string, kind: "success" | "info" = "success") => {
    toast(text, { kind });
  };
  const merged = () => say(t("merge.merged", { source: escapeHidden(source) }));
  if (after === null) return merged();
  if (after === before) return say(t("merge.upToDate"), "info");
  let parents: number;
  try {
    parents = (await fetchCommitDetail(client, repoId, after)).parents.length;
  } catch {
    // Git did merge; only the kind of merge is unknown.
    return merged();
  }
  if (parents > 1) return merged();
  say(t("merge.fastForwarded", { short: after.slice(0, SHORT_SHA) }));
}

/**
 * A merge that stopped on conflicts is a state the repository is now in, not a failure:
 * the merge banner takes over, and a calm toast says how many files conflict (read
 * fresh; left out when the refs can't be read).
 */
export async function toastMergeConflict(repoId: string, t: TFunction): Promise<void> {
  let count: number | null;
  try {
    count = (await getRefs(repoId)).conflictedCount;
  } catch {
    count = null;
  }
  toast(count === null ? t("merge.conflictsNoCount") : t("merge.conflicts", { count }), {
    kind: "info",
  });
}

/**
 * A stash that didn't apply cleanly is never lost: either its changes are in the working
 * tree with conflicts marked (a calm note), or git refused to overwrite local changes and
 * applied nothing (an error, with git's words under Details). Both say the stash is kept.
 */
export function toastStashConflict(error: IpcError, t: TFunction): void {
  if (CONFLICT_LINE.test(error.message)) {
    toast(t("stash.conflicts"), { kind: "info" });
    return;
  }
  toast(t("stash.refused"), {
    kind: "error",
    details:
      error.message.trim() === ""
        ? undefined
        : { label: t("gitAction.details"), text: displayOutput(error.message) },
  });
}
