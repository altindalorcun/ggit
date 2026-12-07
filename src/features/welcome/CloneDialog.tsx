import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Dialog, TextField, Tooltip } from "../../design/primitives";
import type { DetachedResult } from "../../ipc/bindings/DetachedResult";
import type { OpPlanView } from "../../ipc/bindings/OpPlanView";
import { toIpcError } from "../../ipc/errors";
import type { IpcError } from "../../ipc/errors";
import { cancelPlan, pickDirectory, planClone, runDetachedPlan } from "../../ipc/repo";
import { describeCommand, escapeHidden } from "../actions/commandText";
import { presentPlan, useGitActionStore } from "../actions/useGitAction";
import { isGitReady, useGitReady } from "../git/useGitReady";
import { useSettings } from "../settings/store";
import { ProgressBar, progressText } from "../remotes/NetworkProgress";
import { useNetworkOps } from "../remotes/useNetworkOps";
import { useUrlCheck } from "../remotes/useUrlCheck";
import { useOpenRepository } from "../repo/useOpenRepository";
import { folderNameProblem, joinPath, repoNameFromUrl } from "./paths";
import { FailureNote, FolderField } from "./RepoDialogParts";
import type { RepoDialogProps } from "./RepoDialogParts";
import styles from "./RepoDialogs.module.css";

/** Editing; planning (and maybe the Command Preview); git running. */
type Phase = "idle" | "planning" | "running";

/**
 * Clone Repository: a URL (checked as you type), the folder it goes in, and the new
 * folder's name, prefilled from the URL until the user types one. The resolved path is
 * shown before anything runs. Clone goes through the Command Preview, then shows git's
 * progress in place with Cancel; credential prompts meanwhile come from `AskpassDialog`,
 * which names the clone (it is in `useNetworkOps` without a repository). Success opens the
 * new Repository Tab; a failure is said inline, with the form editable again. The backend
 * checks the URL and the destination again, and removes a partial clone only if it created
 * the folder.
 */
export function CloneDialog({ open, fromNewTab, onClose }: RepoDialogProps) {
  const { t, i18n } = useTranslation();
  const openRepository = useOpenRepository();
  // Subscribed, so git's readiness is known by the time Clone or Create is pressed.
  useGitReady();
  const formId = useId();
  const urlRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  const [url, setUrl] = useState("");
  const [urlTyped, setUrlTyped] = useState(false);
  const [parent, setParent] = useState<string | null>(() => useSettings.getState().cloneDirectory);
  /** The name the user typed; `null` while it follows the URL. */
  const [typedName, setTypedName] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [planId, setPlanId] = useState<string | null>(null);
  const [failure, setFailure] = useState<IpcError | null>(null);
  const op = useNetworkOps((s) => (planId === null ? undefined : s.ops[planId]));
  const { latest, ok: urlOk } = useUrlCheck(url, urlTyped);

  const name = typedName ?? repoNameFromUrl(url);
  const folder = name.trim();
  const nameProblem = folder === "" ? null : folderNameProblem(folder);
  const dest =
    parent !== null && folder !== "" && nameProblem === null ? joinPath(parent, folder) : null;
  const busy = phase !== "idle";
  const valid = urlOk === true && dest !== null;

  // The last answer stays on screen while the next is pending, so it doesn't flicker.
  const reason = latest && latest.check && !latest.check.ok ? latest.check.reason : null;
  const urlError =
    failure?.kind === "invalidUrl"
      ? t("gitAction.errors.invalidUrl")
      : urlTyped && reason !== null
        ? t(`welcome.clone.urlReasons.${reason}`, {
            defaultValue: t("gitAction.errors.invalidUrl"),
          })
        : undefined;
  const nameError =
    failure?.kind === "destinationNotEmpty"
      ? t("gitAction.errors.destinationNotEmpty")
      : nameProblem !== null
        ? t(`welcome.clone.nameReasons.${nameProblem}`)
        : undefined;
  const fieldFailure = failure?.kind === "invalidUrl" || failure?.kind === "destinationNotEmpty";

  // Focus follows the controls: to Cancel Clone as git starts; once it ended or planning
  // failed, to the field to fix (the URL, unless the folder name is the problem). A
  // cancelled Command Preview gives focus back to Clone itself.
  const lastPhase = useRef(phase);
  useEffect(() => {
    const prev = lastPhase.current;
    lastPhase.current = phase;
    if (phase === "running") {
      cancelRef.current?.focus();
      return;
    }
    if (phase !== "idle" || prev === "idle" || (prev === "planning" && failure === null)) return;
    (failure?.kind === "destinationNotEmpty" ? nameRef : urlRef).current?.focus();
  }, [phase, failure]);

  async function chooseParent() {
    let picked: string | null = null;
    try {
      picked = await pickDirectory();
    } catch (e) {
      console.error("ggit: could not show the folder picker", e);
    }
    if (!picked) return;
    setFailure(null);
    setParent(picked);
  }

  async function submit() {
    if (busy || !valid || dest === null) return;
    if (!isGitReady()) {
      setFailure({ kind: "gitUnavailable", message: "" });
      return;
    }
    if (useGitActionStore.getState().busy) return;
    const source = url;
    const label = t("welcome.clone.opLabel", { name: escapeHidden(folder) });
    setFailure(null);
    setPhase("planning");
    // One write between planning and its start, as for every Action (`useNetworkAction`).
    useGitActionStore.setState({ busy: true });
    let held = true;
    const release = () => {
      if (!held) return;
      held = false;
      useGitActionStore.setState({ busy: false });
    };

    try {
      let plan: OpPlanView;
      try {
        plan = await planClone(source, dest);
      } catch (e) {
        setFailure(toIpcError(e));
        setPhase("idle");
        return;
      }
      const start = async (): Promise<DetachedResult | null> => {
        useNetworkOps.getState().start({ planId: plan.planId, repoId: null, kind: "clone", label });
        release();
        setPlanId(plan.planId);
        setPhase("running");
        try {
          return await runDetachedPlan(plan.planId);
        } catch (e) {
          const error = toIpcError(e);
          // Cancelled by the user: the form coming back says enough.
          if (error.kind !== "cancelled") setFailure(error);
          return null;
        } finally {
          useNetworkOps.getState().finish(plan.planId);
        }
      };
      const result = await presentPlan(plan, start, { closeOnStart: true });
      if (result === null) {
        setPlanId(null);
        setPhase("idle");
        return;
      }
      // The dialog leaves as it is, without flashing the form back.
      onClose();
      // A clone or init plan always makes a repository; null only comes from other plans.
      if (result.repoPath === null) {
        console.error("ggit: the plan returned no repository path");
        return;
      }
      await openRepository(result.repoPath, { replaceNewTab: fromNewTab });
    } finally {
      release();
    }
  }

  function cancel() {
    if (!op || op.cancelling) return;
    useNetworkOps.getState().markCancelling(op.planId);
    const { planId } = op;
    cancelPlan(planId).catch((error: unknown) => {
      // Let Cancel be pressed again.
      console.error("ggit: could not cancel the operation", error);
      useNetworkOps.getState().markCancelling(planId, false);
    });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // While git runs, only Cancel Clone stops it: Esc must not drop a long clone.
        if (!next && !busy) onClose();
      }}
      title={t("welcome.clone.title")}
      description={t("welcome.clone.description")}
      actions={
        phase === "running" ? (
          <Button ref={cancelRef} disabled={op?.cancelling} onClick={cancel}>
            {t("welcome.clone.cancel")}
          </Button>
        ) : (
          <>
            <Button onClick={onClose} disabled={busy}>
              {t("common.cancel")}
            </Button>
            <Tooltip
              content={t("welcome.clone.hint")}
              command={describeCommand("clone")}
              side="top"
            >
              <Button variant="primary" type="submit" form={formId} disabled={!valid}>
                {t("welcome.clone.submit")}
              </Button>
            </Tooltip>
          </>
        )
      }
    >
      <form
        id={formId}
        className={styles.form}
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <TextField
          ref={urlRef}
          label={t("welcome.clone.url")}
          placeholder={t("welcome.clone.urlPlaceholder")}
          value={url}
          disabled={busy}
          onChange={(next) => {
            setUrlTyped(true);
            setFailure(null);
            setUrl(next);
          }}
          error={urlError}
        />
        <FolderField
          label={t("welcome.clone.location")}
          path={parent}
          disabled={busy}
          onChoose={() => void chooseParent()}
        />
        <TextField
          ref={nameRef}
          label={t("welcome.clone.name")}
          value={name}
          disabled={busy}
          onChange={(next) => {
            setFailure(null);
            setTypedName(next);
          }}
          error={nameError}
        />
        {dest !== null && (
          <p className={styles.note}>
            {t("welcome.clone.destination", { path: escapeHidden(dest) })}
          </p>
        )}
        {phase === "running" && op && (
          <div className={styles.progress}>
            <p className={styles.progressLine} role="status">
              {progressText(op, t, i18n.language)}
            </p>
            <ProgressBar percent={op.cancelling ? null : (op.progress?.percent ?? null)} />
          </div>
        )}
        {failure && !fieldFailure && <FailureNote failure={failure} />}
      </form>
    </Dialog>
  );
}
