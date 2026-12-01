import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { TextField } from "../../design/primitives";
import { planCreateTag } from "../../ipc/repo";
import type { ActionDialogProps } from "../actions/ActionDialogHost";
import { describeCommand } from "../actions/commandText";
import { useTabWrite } from "../actions/useTabWrite";
import { RefFormDialog } from "./RefFormDialog";
import { TargetSummary, targetRef } from "./refTarget";
import { useRefNameInput } from "./useRefNameCheck";
import styles from "./BranchDialogs.module.css";

/**
 * New tag on a commit or ref. With a message it is annotated, without one lightweight;
 * the dialog says which as the message is typed.
 */
export function CreateTagDialog({ dialog, tab, open, onClose }: ActionDialogProps<"createTag">) {
  const { t } = useTranslation();
  const name = useRefNameInput(tab.repoId, "tag");
  const [message, setMessage] = useState("");
  const { write, disabled } = useTabWrite(tab);
  const messageId = useId();
  const hintId = useId();
  const annotated = message.trim() !== "";
  const canSubmit = name.ready && !disabled;

  function submit() {
    const target = targetRef(dialog.target);
    const tag = name.value;
    const text = annotated ? message : null;
    onClose();
    write((id) => planCreateTag(id, tag, target, text));
  }

  return (
    <RefFormDialog
      open={open}
      onClose={onClose}
      title={t("branches.tag.title")}
      submitLabel={t("branches.tag.submit")}
      submitHint={t("branches.tag.hint")}
      command={describeCommand(annotated ? "createAnnotatedTag" : "createTag")}
      canSubmit={canSubmit}
      onSubmit={submit}
    >
      <TargetSummary repoId={tab.repoId} target={dialog.target} label={t("branches.pointsAt")} />
      <TextField
        label={t("branches.tag.name")}
        placeholder={t("branches.tag.placeholder")}
        value={name.value}
        onChange={name.onChange}
        error={name.error}
      />
      <div className={styles.field}>
        <label htmlFor={messageId} className={styles.label}>
          {t("branches.tag.message")}
        </label>
        <textarea
          id={messageId}
          className={styles.message}
          rows={3}
          spellCheck
          value={message}
          aria-describedby={hintId}
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={(e) => {
            // Enter is a new line here; Mod+Enter creates the tag.
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              e.currentTarget.form?.requestSubmit();
            }
          }}
        />
        <p id={hintId} className={styles.hint} aria-live="polite">
          {t(annotated ? "branches.tag.annotated" : "branches.tag.lightweight")}
        </p>
      </div>
    </RefFormDialog>
  );
}
