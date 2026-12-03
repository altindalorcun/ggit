import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Dialog, Tooltip } from "../../design/primitives";
import type { ActionDialogProps } from "../actions/ActionDialogHost";
import { describeCommand, escapeHidden } from "../actions/commandText";
import { useRefs } from "../repo/useRefs";
import styles from "./RemoteDialogs.module.css";
import { useRemoteWrites } from "./useRemoteWrites";

/** The remote offered first: `origin` when there is one, else the first in the list. */
function preferred(remotes: readonly string[]): string {
  return remotes.includes("origin") ? "origin" : (remotes[0] ?? "");
}

/**
 * Push (or force push) of a branch that has no upstream yet, with several remotes: which
 * remote it goes to. The branch then tracks the branch of the same name there, as the
 * sentence under the list says (git's `--set-upstream`, always set for such a branch).
 */
export function PushDialog({ dialog, tab, open, onClose }: ActionDialogProps<"push">) {
  const { t } = useTranslation();
  const refs = useRefs(tab.repoId).data;
  const { push } = useRemoteWrites(tab);
  const remotes = (refs?.remotes ?? []).map((g) => g.remote);
  const [chosen, setChosen] = useState<string | null>(null);
  const remote = chosen !== null && remotes.includes(chosen) ? chosen : preferred(remotes);
  const branch = refs?.head.kind === "branch" ? refs.head.name : "";
  const legendId = useId();
  const formId = useId();

  function submit() {
    if (remote === "") return;
    onClose();
    void push(remote, dialog.force);
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={t("remotes.push.title", { branch: escapeHidden(branch) })}
      description={t("remotes.push.description")}
      actions={
        <>
          <Button variant="secondary" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Tooltip
            content={t(dialog.force ? "remotes.push.forceHint" : "remotes.push.hint")}
            command={describeCommand(dialog.force ? "forcePush" : "pushSetUpstream")}
            side="top"
          >
            <Button
              variant={dialog.force ? "danger" : "primary"}
              type="submit"
              form={formId}
              disabled={remote === ""}
            >
              {t(dialog.force ? "remotes.push.forceSubmit" : "remotes.push.submit")}
            </Button>
          </Tooltip>
        </>
      }
    >
      <form
        id={formId}
        className={styles.form}
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div role="radiogroup" aria-labelledby={legendId} className={styles.choices}>
          <span id={legendId} className={styles.legend}>
            {t("remotes.push.remote")}
          </span>
          {remotes.map((name) => (
            <label key={name} className={styles.choice}>
              <input
                type="radio"
                name="remote"
                value={name}
                checked={name === remote}
                onChange={() => setChosen(name)}
              />
              <span className={styles.choiceName}>{escapeHidden(name)}</span>
            </label>
          ))}
        </div>
        {remote !== "" && (
          <p className={styles.note}>
            {t("remotes.push.tracks", {
              branch: escapeHidden(branch),
              upstream: escapeHidden(`${remote}/${branch}`),
            })}
          </p>
        )}
      </form>
    </Dialog>
  );
}
