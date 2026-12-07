import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Dialog, Tooltip } from "../../design/primitives";
import type { DetachedResult } from "../../ipc/bindings/DetachedResult";
import type { OpPlanView } from "../../ipc/bindings/OpPlanView";
import { toIpcError } from "../../ipc/errors";
import type { IpcError } from "../../ipc/errors";
import { pickDirectory, planInit, runDetachedPlan } from "../../ipc/repo";
import { describeCommand } from "../actions/commandText";
import { presentPlan, useGitActionStore } from "../actions/useGitAction";
import { isGitReady, useGitReady } from "../git/useGitReady";
import { useOpenRepository } from "../repo/useOpenRepository";
import { FailureNote, FolderField } from "./RepoDialogParts";
import type { RepoDialogProps } from "./RepoDialogParts";
import styles from "./RepoDialogs.module.css";

/**
 * New Repository: pick a folder (empty, new, or one that already holds a project), then
 * Create Repository Here runs `git init` in it, through the Command Preview, and opens it
 * as a Repository Tab. A folder that already is a repository is offered to open instead.
 */
export function InitDialog({ open, fromNewTab, initialDir, onClose }: RepoDialogProps) {
  const { t } = useTranslation();
  const openRepository = useOpenRepository();
  // Subscribed, so git's readiness is known by the time Clone or Create is pressed.
  useGitReady();
  const formId = useId();
  const [dir, setDir] = useState<string | null>(initialDir ?? null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<IpcError | null>(null);

  async function chooseDir() {
    let picked: string | null = null;
    try {
      picked = await pickDirectory();
    } catch (e) {
      console.error("ggit: could not show the folder picker", e);
    }
    if (!picked) return;
    setFailure(null);
    setDir(picked);
  }

  async function submit() {
    if (busy || dir === null) return;
    if (!isGitReady()) {
      setFailure({ kind: "gitUnavailable", message: "" });
      return;
    }
    if (useGitActionStore.getState().busy) return;
    const target = dir;
    setFailure(null);
    setBusy(true);
    useGitActionStore.setState({ busy: true });
    try {
      let plan: OpPlanView;
      try {
        plan = await planInit(target);
      } catch (e) {
        setFailure(toIpcError(e));
        return;
      }
      const result = await presentPlan(plan, async (): Promise<DetachedResult | null> => {
        try {
          return await runDetachedPlan(plan.planId);
        } catch (e) {
          setFailure(toIpcError(e));
          return null;
        }
      });
      if (result === null) return;
      onClose();
      // A clone or init plan always makes a repository; null only comes from other plans.
      if (result.repoPath === null) {
        console.error("ggit: the plan returned no repository path");
        return;
      }
      await openRepository(result.repoPath, { replaceNewTab: fromNewTab });
    } finally {
      setBusy(false);
      useGitActionStore.setState({ busy: false });
    }
  }

  function openInstead() {
    if (dir === null) return;
    onClose();
    void openRepository(dir, { replaceNewTab: fromNewTab });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title={t("welcome.init.title")}
      description={t("welcome.init.description")}
      actions={
        <>
          <Button onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Tooltip content={t("welcome.init.hint")} command={describeCommand("init")} side="top">
            <Button variant="primary" type="submit" form={formId} disabled={dir === null}>
              {t("welcome.init.submit")}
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
          void submit();
        }}
      >
        <FolderField
          label={t("welcome.init.folder")}
          path={dir}
          disabled={busy}
          onChoose={() => void chooseDir()}
        />
        {failure && (
          <FailureNote failure={failure}>
            {failure.kind === "alreadyRepository" && (
              <button type="button" className={styles.link} onClick={openInstead}>
                {t("welcome.init.openInstead")}
              </button>
            )}
          </FailureNote>
        )}
      </form>
    </Dialog>
  );
}
