import { create } from "zustand";
import type { ConflictFile } from "../../ipc/bindings/ConflictFile";
import { useDiffView } from "../commit-detail/diffStore";
import { WIP } from "../graph/selection";
import type { GuiMergetool, MergetoolSetting } from "../settings/store";

/** The tool to pass to the backend: the one picked in Settings, `null` for git's own config. */
export function pickedMergetool(setting: MergetoolSetting): GuiMergetool | null {
  return setting === "gitConfig" ? null : setting;
}

/**
 * Whether git's mergetool can open `file`: a conflict with both sides' content (both
 * modified, both added), and not a symlink or a submodule. Other conflicts take a side.
 */
/** A conflict whose working-tree file may not exist (a side deleted it): nothing to open. */
export function worktreeFileMayBeMissing(file: ConflictFile): boolean {
  return (
    file.kind === "bothDeleted" || file.kind === "deletedByUs" || file.kind === "deletedByThem"
  );
}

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

/** How long a request waits for its Conflict View to start the tool before it lapses. */
export const MERGETOOL_REQUEST_TTL_MS = 1_000;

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

// A request belongs to its file's view: once another file (or the graph, or another tab)
// shows instead, it lapses, so a later open of that file never starts the tool by itself.
useDiffView.subscribe((s) => {
  const { request } = useMergetoolRequest.getState();
  if (request === null) return;
  const open = s.open;
  if (open?.tabId !== request.tabId || open.path !== request.path || open.conflict !== true) {
    useMergetoolRequest.setState({ request: null });
  }
});

/**
 * Opens `path` in the external mergetool: its Conflict View opens (or stays open) and
 * starts the tool, so the wait, and its Cancel, show next to the file. The Conflict View
 * runs it, see `ConflictView`. The request is made once the view shows (an open view
 * with unsaved text may ask first) and lapses after `MERGETOOL_REQUEST_TTL_MS`.
 */
export function openInMergetool(tabId: string, path: string): void {
  useDiffView.getState().openDiff({ tabId, commitId: WIP, path, conflict: true }, () => {
    const request = { tabId, path };
    useMergetoolRequest.setState({ request });
    setTimeout(() => {
      if (useMergetoolRequest.getState().request === request) {
        useMergetoolRequest.setState({ request: null });
      }
    }, MERGETOOL_REQUEST_TTL_MS);
  });
}
