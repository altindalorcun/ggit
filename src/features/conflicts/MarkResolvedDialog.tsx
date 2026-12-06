import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button, Dialog } from "../../design/primitives";
import { planMarkResolved } from "../../ipc/repo";
import type { ActionDialogProps } from "../actions/ActionDialogHost";
import { escapeHidden } from "../actions/commandText";
import { useTabWrite } from "../actions/useTabWrite";

/**
 * Mark Resolved of conflicted files (a Changes panel row, or its selection) that still
 * have conflict markers, or could not all be checked: says how many, and stages them
 * only once the user agrees.
 */
export function MarkResolvedDialog({
  dialog,
  tab,
  open,
  onClose,
}: ActionDialogProps<"markResolved">) {
  const { t } = useTranslation();
  const { write } = useTabWrite(tab);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const { paths, left, returnFocus } = dialog;

  let title: string;
  let description: string | undefined;
  if (left.files === 0) {
    title = t("conflicts.markersUnknown", { count: left.unchecked });
  } else if (paths.length === 1) {
    title = t("conflicts.markersLeft", { file: escapeHidden(paths[0]), count: left.markers });
  } else {
    title = t("conflicts.markersLeftFiles", { count: left.files, total: paths.length });
    if (left.unchecked > 0)
      description = t("conflicts.markersUnchecked", { count: left.unchecked });
  }

  function confirm() {
    onClose();
    write((id) => planMarkResolved(id, paths), { returnFocus });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      role="alertdialog"
      initialFocusRef={cancelRef}
      title={title}
      description={description}
      actions={
        <>
          <Button ref={cancelRef} variant="secondary" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" onClick={confirm}>
            {t("conflicts.markResolved")}
          </Button>
        </>
      }
    />
  );
}
