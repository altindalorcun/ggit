import { useState } from "react";
import { useTranslation } from "react-i18next";
import { TextField } from "../../design/primitives";
import type { HeadState } from "../../ipc/bindings/HeadState";
import { planStashPush } from "../../ipc/repo";
import type { ActionDialogProps } from "../actions/ActionDialogHost";
import { describeCommand, escapeHidden } from "../actions/commandText";
import { useTabWrite } from "../actions/useTabWrite";
import { RefFormDialog } from "../branches/RefFormDialog";
import { useRefs } from "../repo/useRefs";
import styles from "../branches/BranchDialogs.module.css";

/** What git calls HEAD in a stash's default message: the branch, or "(no branch)". */
function headName(head: HeadState | undefined, noBranch: string): string {
  if (head === undefined) return "HEAD";
  return head.kind === "detached" ? noBranch : head.name;
}

/**
 * Stash Changes: an optional one-line message (git's own "WIP on <branch>" when left
 * blank, shown as the placeholder) and whether untracked files go too. Enter stashes.
 */
export function StashDialog({ tab, open, onClose }: ActionDialogProps<"stash">) {
  const { t } = useTranslation();
  const head = useRefs(tab.repoId).data?.head;
  const { write, disabled } = useTabWrite(tab);
  const [message, setMessage] = useState("");
  const [includeUntracked, setIncludeUntracked] = useState(true);

  function submit() {
    const text = message.trim() === "" ? null : message;
    const untracked = includeUntracked;
    onClose();
    write((id) => planStashPush(id, text, untracked));
  }

  return (
    <RefFormDialog
      open={open}
      onClose={onClose}
      title={t("stash.title")}
      description={t("stash.description")}
      submitLabel={t("stash.submit")}
      submitHint={t("stash.hint")}
      command={describeCommand(includeUntracked ? "stash" : "stashTracked")}
      canSubmit={!disabled}
      onSubmit={submit}
    >
      <TextField
        label={t("stash.message")}
        placeholder={t("stash.placeholder", {
          head: escapeHidden(headName(head, t("stash.noBranch"))),
        })}
        value={message}
        onChange={setMessage}
        // Prose, unlike the ref names TextField defaults for.
        spellCheck
      />
      <label className={styles.check}>
        <input
          type="checkbox"
          checked={includeUntracked}
          onChange={(e) => setIncludeUntracked(e.target.checked)}
        />
        {t("stash.untracked")}
      </label>
    </RefFormDialog>
  );
}
