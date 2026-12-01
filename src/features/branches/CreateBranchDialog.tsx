import { useState } from "react";
import { useTranslation } from "react-i18next";
import { TextField } from "../../design/primitives";
import { planCreateBranch } from "../../ipc/repo";
import type { ActionDialogProps } from "../actions/ActionDialogHost";
import { describeCommand } from "../actions/commandText";
import { useTabWrite } from "../actions/useTabWrite";
import { RefFormDialog } from "./RefFormDialog";
import { TargetSummary, targetRef } from "./refTarget";
import { useRefNameInput } from "./useRefNameCheck";
import styles from "./BranchDialogs.module.css";

/**
 * New branch at a start point (a ref or a commit), named with live validation, checked
 * out after creating unless the box is cleared.
 */
export function CreateBranchDialog({
  dialog,
  tab,
  open,
  onClose,
}: ActionDialogProps<"createBranch">) {
  const { t } = useTranslation();
  const name = useRefNameInput(tab.repoId, "branch");
  const [checkout, setCheckout] = useState(true);
  const { write, disabled } = useTabWrite(tab);

  function submit() {
    const start = targetRef(dialog.from);
    const branch = name.value;
    onClose();
    write((id) => planCreateBranch(id, branch, start, checkout), { movesHead: checkout });
  }

  return (
    <RefFormDialog
      open={open}
      onClose={onClose}
      title={t("branches.create.title")}
      submitLabel={t("branches.create.submit")}
      submitHint={t(checkout ? "branches.create.hintCheckout" : "branches.create.hint")}
      command={describeCommand(checkout ? "createBranchCheckout" : "createBranch")}
      canSubmit={name.ready && !disabled}
      onSubmit={submit}
    >
      <TargetSummary repoId={tab.repoId} target={dialog.from} label={t("branches.startPoint")} />
      <TextField
        label={t("branches.create.name")}
        placeholder={t("branches.create.placeholder")}
        value={name.value}
        onChange={name.onChange}
        error={name.error}
      />
      <label className={styles.check}>
        <input
          type="checkbox"
          checked={checkout}
          onChange={(e) => setCheckout(e.currentTarget.checked)}
        />
        {t("branches.create.checkout")}
      </label>
    </RefFormDialog>
  );
}
