import { useState } from "react";
import { CloneDialog } from "./CloneDialog";
import { InitDialog } from "./InitDialog";
import { useRepoDialogs } from "./repoDialogs";
import type { OpenRepoDialog } from "./repoDialogs";

/**
 * Shows Clone Repository or New Repository, as `useRepoDialogs` says: from the Welcome
 * Screen or the palette, in any tab. The last one stays mounted (closed) so it can animate
 * out, and each opening starts fresh. Mount once.
 */
export function RepoDialogHost() {
  const current = useRepoDialogs((s) => s.current);
  const close = useRepoDialogs((s) => s.close);
  const [shown, setShown] = useState<OpenRepoDialog | null>(current);
  const [openings, setOpenings] = useState(0);
  if (current !== null && current !== shown) {
    setShown(current);
    setOpenings(openings + 1);
  }
  if (shown === null) return null;
  const Component = shown.kind === "clone" ? CloneDialog : InitDialog;
  return (
    <Component
      key={openings}
      open={current === shown}
      fromNewTab={shown.fromNewTab}
      initialDir={shown.initialDir}
      onClose={close}
    />
  );
}
