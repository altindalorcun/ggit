import type { QueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { toast } from "../../design/primitives";
import type { RepoOperation } from "../../ipc/bindings/RepoOperation";
import type { IpcError } from "../../ipc/errors";
import { displayOutput, escapeHidden } from "../actions/commandText";
import { overwrittenList } from "../branches/checkoutConflict";
import { fetchCommitDetail } from "../commit-detail/queries";

const SHORT_SHA = 7;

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
 * the merge banner takes over, and a calm toast says how many files conflict (`count`,
 * read fresh by the caller; left out when `null`). When the repository is now `rebasing`
 * (Continue Rebase stopped on the next commit's conflicts), the toast says the rebase
 * stopped.
 */
export function toastMergeConflict(
  count: number | null,
  t: TFunction,
  operation?: RepoOperation,
): void {
  const rebase = operation === "rebasing";
  let message: string;
  if (count === null)
    message = t(rebase ? "merge.rebaseConflictsNoCount" : "merge.conflictsNoCount");
  else message = t(rebase ? "merge.rebaseConflicts" : "merge.conflicts", { count });
  toast(message, { kind: "info" });
}

/**
 * A stash that applied with conflicts (`stashConflict`) is kept, and its conflicts are
 * marked in the working tree: a calm note, not an error.
 */
export function toastStashConflict(t: TFunction): void {
  toast(t("stash.conflicts"), { kind: "info" });
}

/**
 * A stash git refused to apply over local changes (`stashBlocked`): nothing was applied
 * and the stash is kept. Names the files git named, with git's words under Details.
 */
export function toastStashBlocked(error: IpcError, t: TFunction): void {
  const files = overwrittenList(error.message, t);
  toast(files === null ? t("gitAction.errors.stashBlocked") : t("stash.blocked", { files }), {
    kind: "error",
    details:
      error.message.trim() === ""
        ? undefined
        : { label: t("gitAction.details"), text: displayOutput(error.message) },
  });
}
