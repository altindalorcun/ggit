import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { TextField, toast } from "../../design/primitives";
import type { UrlCheck } from "../../ipc/bindings/UrlCheck";
import type { IpcError } from "../../ipc/errors";
import { checkUrl, planAddRemote } from "../../ipc/repo";
import type { ActionDialogProps } from "../actions/ActionDialogHost";
import { describeCommand, escapeHidden } from "../actions/commandText";
import { useGitAction } from "../actions/useGitAction";
import { RefFormDialog } from "../branches/RefFormDialog";
import { REF_NAME_DEBOUNCE_MS } from "../branches/useRefNameCheck";
import { useRefs } from "../repo/useRefs";

/** The latest `check_url` answer, and the URL it was for. */
interface Checked {
  url: string;
  check: UrlCheck | null;
}

/**
 * Live `check_url` for `url` (debounced; only the latest answer counts). `null` while the
 * answer for this URL is pending; a failed check counts as passing (planning checks again).
 */
function useUrlCheck(
  url: string,
  enabled: boolean,
): { latest: Checked | null; ok: boolean | null } {
  const [latest, setLatest] = useState<Checked | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let current = true;
    const timer = setTimeout(() => {
      checkUrl(url).then(
        (check) => {
          if (current) setLatest({ url, check });
        },
        () => {
          if (current) setLatest({ url, check: null });
        },
      );
    }, REF_NAME_DEBOUNCE_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [url, enabled]);
  const ok = latest?.url === url ? (latest.check?.ok ?? true) : null;
  return { latest, ok };
}

/**
 * Add Remote: a name and a URL. The name must be new here; the URL is checked as you type
 * (no leading dash, no `ext::` transport, no control characters). The backend checks both
 * again when planning. Enter adds it, through the Command Preview.
 */
export function AddRemoteDialog({ tab, open, onClose }: ActionDialogProps<"addRemote">) {
  const { t } = useTranslation();
  const refs = useRefs(tab.repoId).data;
  const { run, disabled } = useGitAction(tab.repoId);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [urlTyped, setUrlTyped] = useState(false);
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
