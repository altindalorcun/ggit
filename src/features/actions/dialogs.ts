import { create } from "zustand";
import type { ReturnFocus } from "../../design/primitives";
import type { MarkersLeft } from "../conflicts/markersLeft";
import type { RefTarget } from "./registry";

/** A dialog an Action opens to ask for input before it plans a write. */
export type ActionDialog =
  | { kind: "createBranch"; from: RefTarget }
  | { kind: "renameBranch"; name: string }
  | { kind: "createTag"; target: RefTarget }
  | { kind: "stash" }
  /** A pull stopped because the branch and its upstream (short name) diverged. */
  | { kind: "pullDiverged"; upstream: string }
  /** Push (or force push) of a branch without an upstream: pick the remote. */
  | { kind: "push"; force: boolean }
  /** `initial` prefills the fields (the Tutorial's practice remote); both stay editable. */
  | { kind: "addRemote"; initial?: { name: string; url: string } }
  /** Mark Resolved of conflicted files that still have markers (or weren't all checked). */
  | { kind: "markResolved"; paths: string[]; left: MarkersLeft; returnFocus?: ReturnFocus };

export type ActionDialogKind = ActionDialog["kind"];

/** The open dialog and the Repository Tab it acts on. */
export interface OpenActionDialog {
  tabId: string;
  dialog: ActionDialog;
}

interface ActionDialogsState {
  current: OpenActionDialog | null;
  /** Opens `dialog` for the tab `tabId`, replacing any open one. */
  open(dialog: ActionDialog, tabId: string): void;
  close(): void;
}

/** Which Action dialog is open; `ActionDialogHost` shows it. */
export const useActionDialogs = create<ActionDialogsState>((set) => ({
  current: null,
  open: (dialog, tabId) => set({ current: { tabId, dialog } }),
  close: () => set({ current: null }),
}));
