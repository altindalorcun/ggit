import { create } from "zustand";
import type { ConflictFile } from "../../ipc/bindings/ConflictFile";
import { useDiffView } from "../commit-detail/diffStore";
import { WIP } from "../graph/selection";

/**
 * Whether git's mergetool can open `file`: a conflict with both sides' content (both
 * modified, both added), and not a symlink or a submodule. Other conflicts take a side.
 */
export function canOpenInMergetool(file: ConflictFile): boolean {
  if (file.kind !== "bothModified" && file.kind !== "bothAdded") return false;
  return !(
    file.text.kind === "unavailable" &&
    (file.text.reason === "symlink" || file.text.reason === "submodule")
  );
}

interface MergetoolTarget {
  tabId: string;
  path: string;
}

interface MergetoolRequestState {
  /** A conflicted file whose Conflict View should start the mergetool once it shows. */
  request: MergetoolTarget | null;
  /** Taken by that file's Conflict View as it starts the tool. */
  consume(tabId: string, path: string): void;
}

export const useMergetoolRequest = create<MergetoolRequestState>()((set) => ({
  request: null,
  consume: (tabId, path) =>
    set((s) => (s.request?.tabId === tabId && s.request.path === path ? { request: null } : s)),
}));

/**
 * Opens `path` in the external mergetool: its Conflict View opens (or stays open) and
 * starts the tool, so the wait, and its Cancel, show next to the file. The Conflict View
 * runs it, see `ConflictView`.
 */
export function openInMergetool(tabId: string, path: string): void {
  useDiffView.getState().openDiff({ tabId, commitId: WIP, path, conflict: true });
  useMergetoolRequest.setState({ request: { tabId, path } });
}
