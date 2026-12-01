import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { TextField } from "../../design/primitives";
import { planRenameBranch } from "../../ipc/repo";
import type { ActionDialogProps } from "../actions/ActionDialogHost";
import { describeCommand, escapeHidden } from "../actions/commandText";
import { useTabWrite } from "../actions/useTabWrite";
import { RefFormDialog } from "./RefFormDialog";
import { useRefNameInput } from "./useRefNameCheck";

/** Renames a local branch: the old name prefilled and selected, the new one validated live. */
export function RenameBranchDialog({
  dialog,
  tab,
  open,
  onClose,
}: ActionDialogProps<"renameBranch">) {
  const { t } = useTranslation();
  const old = dialog.name;
  const name = useRefNameInput(tab.repoId, "branch", { initial: old, unchanged: old });
  const { write, disabled } = useTabWrite(tab);
  /** Selects the old name once, when the dialog first focuses the field. */
  const selected = useRef(false);

  function submit() {
    const next = name.value;
    onClose();
    write((id) => planRenameBranch(id, old, next));
  }

  return (
    <RefFormDialog
      open={open}
      onClose={onClose}
      title={t("branches.rename.title")}
      description={t("branches.rename.description", { name: escapeHidden(old) })}
      submitLabel={t("branches.rename.submit")}
      submitHint={t("branches.rename.hint")}
      command={describeCommand("renameBranch")}
      canSubmit={name.ready && !disabled}
      onSubmit={submit}
    >
      <TextField
        label={t("branches.rename.name")}
        value={name.value}
        onChange={name.onChange}
        error={name.error}
        onFocus={(e) => {
          if (selected.current) return;
          selected.current = true;
          e.currentTarget.select();
        }}
      />
    </RefFormDialog>
  );
}
