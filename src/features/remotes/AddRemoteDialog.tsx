import { useState } from "react";
import { useTranslation } from "react-i18next";
import { TextField, toast } from "../../design/primitives";
import type { IpcError } from "../../ipc/errors";
import { planAddRemote } from "../../ipc/repo";
import type { ActionDialogProps } from "../actions/ActionDialogHost";
import { describeCommand, escapeHidden } from "../actions/commandText";
import { useGitAction } from "../actions/useGitAction";
import { RefFormDialog } from "../branches/RefFormDialog";
import { useRefs } from "../repo/useRefs";
import { useUrlCheck } from "./useUrlCheck";

/**
 * Add Remote: a name and a URL. The name must be new here; the URL is checked as you type
 * (no leading dash, no `ext::` transport, no control characters). The backend checks both
 * again when planning. Enter adds it, through the Command Preview. The Tutorial opens it
 * prefilled (`dialog.initial`); the fields stay editable.
 */
export function AddRemoteDialog({ dialog, tab, open, onClose }: ActionDialogProps<"addRemote">) {
  const { t } = useTranslation();
  const refs = useRefs(tab.repoId).data;
  const { run, disabled } = useGitAction(tab.repoId);
  const [name, setName] = useState(dialog.initial?.name ?? "");
  const [url, setUrl] = useState(dialog.initial?.url ?? "");
  // A prefilled URL is checked at once, as if typed.
  const [urlTyped, setUrlTyped] = useState(dialog.initial !== undefined);
  const { latest, ok: urlOk } = useUrlCheck(url, urlTyped);

  const taken = (refs?.remotes ?? []).some((g) => g.remote === name);
  const nameError = taken ? t("remotes.add.exists", { name: escapeHidden(name) }) : undefined;
  // The last answer stays on screen while the next is pending, so it doesn't flicker.
  const reason = latest && latest.check && !latest.check.ok ? latest.check.reason : null;
  const urlError =
    urlTyped && reason !== null
      ? t(`remotes.add.urlReasons.${reason}`, { defaultValue: t("gitAction.errors.invalidUrl") })
      : undefined;

  function submit() {
    const remoteName = name;
    const remoteUrl = url;
    const repoId = tab.repoId;
    onClose();
    if (repoId === null) return;
    void run(() => planAddRemote(repoId, remoteName, remoteUrl), {
      // git's ref-name rules, said of a remote rather than a branch or tag.
      onError: (e: IpcError) => {
        if (e.kind !== "invalidRefName") return false;
        toast(t("remotes.add.invalidName"), { kind: "error" });
        return true;
      },
    });
  }

  return (
    <RefFormDialog
      open={open}
      onClose={onClose}
      title={t("remotes.add.title")}
      description={t("remotes.add.description")}
      submitLabel={t("remotes.add.submit")}
      submitHint={t("remotes.add.hint")}
      command={describeCommand("addRemote")}
      canSubmit={!disabled && name.trim() !== "" && !taken && urlOk === true}
      onSubmit={submit}
    >
      <TextField
        label={t("remotes.add.name")}
        /* The conventional remote name, a git term: stays untranslated. */
        placeholder="origin"
        value={name}
        onChange={setName}
        error={nameError}
      />
      <TextField
        label={t("remotes.add.url")}
        placeholder={t("remotes.add.urlPlaceholder")}
        value={url}
        onChange={(next) => {
          setUrlTyped(true);
          setUrl(next);
        }}
        error={urlError}
      />
    </RefFormDialog>
  );
}
