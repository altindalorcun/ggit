import { useEffect, useState } from "react";
import type { ComponentType } from "react";
import { useTabs } from "../../app/store/tabs";
import type { RepoTab } from "../../app/store/tabs";
import { CreateBranchDialog } from "../branches/CreateBranchDialog";
import { CreateTagDialog } from "../branches/CreateTagDialog";
import { RenameBranchDialog } from "../branches/RenameBranchDialog";
import { MarkResolvedDialog } from "../conflicts/MarkResolvedDialog";
import { AddRemoteDialog } from "../remotes/AddRemoteDialog";
import { PullDivergedDialog } from "../remotes/PullDivergedDialog";
import { PushDialog } from "../remotes/PushDialog";
import { StashDialog } from "../stash/StashDialog";
import { useActionDialogs } from "./dialogs";
import type { ActionDialog, ActionDialogKind, OpenActionDialog } from "./dialogs";

/** What a registered Action dialog receives. */
export interface ActionDialogProps<K extends ActionDialogKind> {
  dialog: Extract<ActionDialog, { kind: K }>;
  tab: RepoTab;
  /** False while it animates out after closing. */
  open: boolean;
  onClose(): void;
}

export type ActionDialogComponents = {
  [K in ActionDialogKind]?: ComponentType<ActionDialogProps<K>>;
};

/** The dialog component for each kind. */
const DIALOGS: ActionDialogComponents = {
  createBranch: CreateBranchDialog,
  renameBranch: RenameBranchDialog,
  createTag: CreateTagDialog,
  stash: StashDialog,
  pullDiverged: PullDivergedDialog,
  push: PushDialog,
  addRemote: AddRemoteDialog,
  markResolved: MarkResolvedDialog,
};

function Shown({
  shown,
  tab,
  open,
  components,
  onClose,
}: {
  shown: OpenActionDialog;
  tab: RepoTab;
  open: boolean;
  components: ActionDialogComponents;
  onClose(): void;
}) {
  const { dialog } = shown;
  // One branch per kind keeps the dialog's type tied to its component.
  switch (dialog.kind) {
    case "createBranch": {
      const C = components.createBranch;
      return C ? <C dialog={dialog} tab={tab} open={open} onClose={onClose} /> : null;
    }
    case "renameBranch": {
      const C = components.renameBranch;
      return C ? <C dialog={dialog} tab={tab} open={open} onClose={onClose} /> : null;
    }
    case "createTag": {
      const C = components.createTag;
      return C ? <C dialog={dialog} tab={tab} open={open} onClose={onClose} /> : null;
    }
    case "stash": {
      const C = components.stash;
      return C ? <C dialog={dialog} tab={tab} open={open} onClose={onClose} /> : null;
    }
    case "pullDiverged": {
      const C = components.pullDiverged;
      return C ? <C dialog={dialog} tab={tab} open={open} onClose={onClose} /> : null;
    }
    case "push": {
      const C = components.push;
      return C ? <C dialog={dialog} tab={tab} open={open} onClose={onClose} /> : null;
    }
    case "addRemote": {
      const C = components.addRemote;
      return C ? <C dialog={dialog} tab={tab} open={open} onClose={onClose} /> : null;
    }
    case "markResolved": {
      const C = components.markResolved;
      return C ? <C dialog={dialog} tab={tab} open={open} onClose={onClose} /> : null;
    }
  }
}

/**
 * Shows the Action dialog `useActionDialogs` holds, for its tab. The last dialog stays
 * mounted (closed) so it can animate out; a dialog whose tab closed is dropped. Mount once.
 */
export function ActionDialogHost({
  components = DIALOGS,
}: {
  components?: ActionDialogComponents;
}) {
  const current = useActionDialogs((s) => s.current);
  const close = useActionDialogs((s) => s.close);
  const tabs = useTabs((s) => s.tabs);
  const [shown, setShown] = useState<OpenActionDialog | null>(current);
  const [openings, setOpenings] = useState(0);
  if (current !== null && current !== shown) {
    setShown(current);
    setOpenings(openings + 1);
  }

  const tab = shown ? (tabs.find((t) => t.id === shown.tabId) ?? null) : null;
  const orphaned = current !== null && !tabs.some((t) => t.id === current.tabId);

  useEffect(() => {
    if (orphaned) close();
  }, [orphaned, close]);

  if (shown === null || tab === null) return null;
  return (
    <Shown
      // A fresh instance per opening: no input carries over from the last one.
      key={openings}
      shown={shown}
      tab={tab}
      open={current === shown}
      components={components}
      onClose={close}
    />
  );
}
