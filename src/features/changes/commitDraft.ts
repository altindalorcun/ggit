import { create } from "zustand";
import type { OperationState } from "../../ipc/bindings/OperationState";

export interface MessageFields {
  summary: string;
  description: string;
}

/** A repository's commit message in progress. In memory only: never persisted. */
export interface CommitDraft {
  summary: string;
  description: string;
  /** Amend the last commit instead of making a new one. */
  amend: boolean;
  /** The draft set aside while amending; amend off brings it back. */
  saved: MessageFields | null;
  /** The HEAD commit the amend prefill came from; null while it loads. */
  amendBase: string | null;
  /** The prefilled amend message, to tell whether the user has edited it since. */
  prefill: MessageFields | null;
  /**
   * HEAD's message exactly as git stored it. The fields can't hold every message as is
   * (a multi-line first paragraph shows joined), so an unedited amend sends this.
   */
  prefillRaw: string | null;
  /** The last commit failed for want of a Git identity: show how to set one. */
  identityHelp: boolean;
}

export const EMPTY_DRAFT: CommitDraft = {
  summary: "",
  description: "",
  amend: false,
  saved: null,
  amendBase: null,
  prefill: null,
  prefillRaw: null,
  identityHelp: false,
};

/** The amend message is exactly as prefilled (and the prefill has landed). */
export function isPrefillUnedited(draft: CommitDraft): boolean {
  return (
    draft.prefill !== null &&
    draft.summary === draft.prefill.summary &&
    draft.description === draft.prefill.description
  );
}

interface CommitDraftState {
  /** Draft per repoId; survives switching tabs and leaving the Changes panel. */
  drafts: Record<string, CommitDraft>;
  /**
   * Per repoId, the merge (see `mergeKey`) whose message was last offered to the draft:
   * each merge prefills the composer once. Kept apart from the draft, so the commit that
   * clears the draft doesn't offer the message again before the refs say the merge ended.
   */
  mergePrefilled: Record<string, string>;
  /** Per repoId, the merge message the draft was prefilled with, while that merge lasts. */
  mergePrefill: Record<string, MessageFields>;
  update(repoId: string, patch: Partial<CommitDraft>): void;
  /** Drops the repository's draft (after a commit, or when its tab closes). */
  clear(repoId: string): void;
  markMergePrefilled(repoId: string, key: string): void;
  /** Fills the draft with a merge's message, remembered for `mergeEnded`. */
  prefillMerge(repoId: string, fields: MessageFields): void;
  /**
   * The merge is over (aborted, or finished outside ggit): its message goes from the
   * draft, but only if the draft still holds it exactly as prefilled.
   */
  mergeEnded(repoId: string): void;
}

export const useCommitDraft = create<CommitDraftState>()((set) => ({
  drafts: {},
  mergePrefilled: {},
  mergePrefill: {},
  markMergePrefilled(repoId, key) {
    set((s) => ({ mergePrefilled: { ...s.mergePrefilled, [repoId]: key } }));
  },
  prefillMerge(repoId, fields) {
    set((s) => ({
      drafts: { ...s.drafts, [repoId]: { ...(s.drafts[repoId] ?? EMPTY_DRAFT), ...fields } },
      mergePrefill: { ...s.mergePrefill, [repoId]: fields },
    }));
  },
  mergeEnded(repoId) {
    set((s) => {
      const fields = s.mergePrefill[repoId];
      if (fields === undefined) return s;
      const mergePrefill = { ...s.mergePrefill };
      delete mergePrefill[repoId];
      const draft = s.drafts[repoId];
      const unedited =
        draft !== undefined &&
        draft.summary === fields.summary &&
        draft.description === fields.description;
      if (!unedited) return { mergePrefill };
      const drafts = { ...s.drafts };
      delete drafts[repoId];
      return { drafts, mergePrefill };
    });
  },
  update(repoId, patch) {
    set((s) => ({
      drafts: { ...s.drafts, [repoId]: { ...(s.drafts[repoId] ?? EMPTY_DRAFT), ...patch } },
    }));
  },
  clear(repoId) {
    set((s) => {
      if (!(repoId in s.drafts)) return s;
      const drafts = { ...s.drafts };
      delete drafts[repoId];
      return { drafts };
    });
  },
}));

/**
 * Which merge is in progress, as far as the UI can tell: the merged side (its name and
 * subject) and git's prepared message. `OperationState` carries no MERGE_HEAD id, and
 * these change with it: a new merge of another branch, or of a newer commit of the same
 * branch, has a different key. `null` while no merge message is known.
 */
export function mergeKey(state: OperationState | undefined): string | null {
  if (state?.operation !== "merging" || state.mergeMessage === null) return null;
  return [state.theirs?.name ?? "", state.theirs?.summary ?? "", state.mergeMessage].join("\0");
}

/** The commit message git receives: the summary, then the description after a blank line. */
export function composeMessage(summary: string, description: string): string {
  return summary + (description ? "\n\n" + description : "");
}

/**
 * The message a commit of `draft` sends: HEAD's own message, byte for byte, for an amend
 * whose prefill the user left alone; otherwise the fields composed.
 */
export function draftMessage(draft: CommitDraft): string {
  if (draft.amend && draft.prefillRaw !== null && isPrefillUnedited(draft)) {
    return draft.prefillRaw;
  }
  return composeMessage(draft.summary, draft.description);
}

/**
 * A commit message → the composer's fields: the first paragraph (up to the first blank
 * line, its lines joined the way git joins a subject) and the rest.
 */
export function splitForAmend(message: string): MessageFields {
  const blank = /\n[ \t]*\n/.exec(message);
  const head = blank ? message.slice(0, blank.index) : message;
  const rest = blank ? message.slice(blank.index + blank[0].length) : "";
  return {
    summary: head
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .join(" "),
    description: rest.replace(/^\s*\n/, "").trimEnd(),
  };
}

/** Summary length in characters (code points), the unit the 50/72 guidance counts. */
export function summaryLength(summary: string): number {
  return [...summary].length;
}

/** Counter tone: past 50 characters a warning, past 72 too long for most tools. */
export function summaryTone(length: number): "warning" | "danger" | undefined {
  if (length > 72) return "danger";
  if (length > 50) return "warning";
  return undefined;
}
