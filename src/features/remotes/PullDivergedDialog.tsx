import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Dialog, Tooltip } from "../../design/primitives";
import type { ActionDialogProps } from "../actions/ActionDialogHost";
import { describeCommand, escapeHidden } from "../actions/commandText";
import styles from "../branches/BranchDialogs.module.css";
import { useRemoteWrites } from "./useRemoteWrites";

/**
 * A pull stopped because the branch and its upstream both have commits the other lacks,
 * and the repository doesn't say how to bring them together: Merge or Rebase, optionally
 * remembered as this repository's `pull.rebase`. Each choice goes through the Command
 * Preview (the remembered setting first). Cancel leaves everything as it is.
 */
export function PullDivergedDialog({
  dialog,
  tab,
  open,
  onClose,
}: ActionDialogProps<"pullDiverged">) {
  const { t } = useTranslation();
  const { pullChoosing } = useRemoteWrites(tab);
  const [remember, setRemember] = useState(false);
  const upstream = escapeHidden(dialog.upstream);

  function choose(rebase: boolean) {
    onClose();
    void pullChoosing(rebase, remember);
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={t("remotes.diverged.title", { upstream })}
      description={t("remotes.diverged.description", { upstream })}
      actions={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Tooltip
            content={t("remotes.diverged.rebaseHint", { upstream })}
            command={describeCommand("pullRebase")}
            side="top"
          >
            <Button variant="secondary" onClick={() => choose(true)}>
              {t("remotes.diverged.rebase")}
            </Button>
          </Tooltip>
          <Tooltip
            content={t("remotes.diverged.mergeHint", { upstream })}
            command={describeCommand("pullMerge")}
            side="top"
          >
            <Button variant="primary" onClick={() => choose(false)}>
              {t("remotes.diverged.merge")}
            </Button>
          </Tooltip>
        </>
      }
    >
      <label className={styles.check}>
        <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
        {t("remotes.diverged.remember")}
      </label>
    </Dialog>
  );
}
