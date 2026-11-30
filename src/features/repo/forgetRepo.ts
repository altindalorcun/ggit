import { queryClient } from "../../app/queryClient";
import { useCommitDraft } from "../changes/commitDraft";
import { forgetGraphToasts } from "../graph/GraphView";
import { useSelection } from "../graph/selection";
import { useSidebar } from "../sidebar/store";
import { forgetGraphGeneration } from "./generation";

/**
 * Drops everything the UI cached for a closed repository: its TanStack queries (every
 * repo query key carries the repoId at index 1), its graph generation, and the tab's
 * selection, ref filter and commit draft.
 * Reopening the same path must start from a clean slate, not a mix of old and new pages.
 */
export function forgetRepo(repoId: string, tabId: string): void {
  forgetGraphToasts(repoId);
  queryClient.removeQueries({ predicate: (q) => q.queryKey[1] === repoId });
  forgetGraphGeneration(repoId);
  useCommitDraft.getState().clear(repoId);
  useSelection.setState((s) => {
    if (!(tabId in s.selectedByTab)) return s;
    const selectedByTab = { ...s.selectedByTab };
    delete selectedByTab[tabId];
    return { selectedByTab };
  });
  useSidebar.setState((s) => {
    if (!(tabId in s.filterByTab)) return s;
    const filterByTab = { ...s.filterByTab };
    delete filterByTab[tabId];
    return { filterByTab };
  });
}
