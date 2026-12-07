import { CircleCheck, Copy, FolderX, Info, PartyPopper } from "lucide-react";
import { useId } from "react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { RepoTab } from "../../app/store/tabs";
import { isMac } from "../../design/platform";
import { Button, IconButton, toast } from "../../design/primitives";
import type { PracticeFacts } from "../../ipc/bindings/PracticeFacts";
import type { PracticeRepository } from "../../ipc/bindings/PracticeRepository";
import { openInEditor, revealInFolder } from "../../ipc/repo";
import { useActionDialogs } from "../actions/dialogs";
import { toastGitError } from "../actions/useGitAction";
import { useCommandLog } from "../command-log/store";
import { useSettings } from "../settings/store";
import { useRepoDialogs } from "../welcome/repoDialogs";
import { launchTutorial } from "./launch";
import { missionKey, stepKeys } from "./missionCopy";
import { SEED_FILE } from "./missions";
import type { MissionHint, MissionId } from "./missions";
import { MISSION_TARGETS, tutorialTarget, TUTORIAL_TARGETS } from "./targets";
import styles from "./TutorialPanel.module.css";

/** Names that Mission copy interpolates, display-safe (`escapeHidden`) already. */
// A type alias, not an interface: i18next's options need an index signature.
export type CopyValues = {
  base: string;
  feature: string;
  remote: string;
};

/**
 * Mission state: what to do (goal and numbered steps), a hint when the user went off
 * script, "Show me" for a Mission with something on screen to point at, and the buttons
 * that start its Action with the right values filled in.
 */
export function MissionView({
  id,
  values,
  hint,
  note,
  practice,
  practiceTab,
  onShowMe,
}: {
  id: MissionId;
  values: CopyValues;
  hint: MissionHint | undefined;
  /** A panel-level remark that is no Mission hint (e.g. a repository made elsewhere). */
  note?: string;
  practice: PracticeRepository;
  /** The practice repository's tab, if open. */
  practiceTab: RepoTab | null;
  onShowMe(): void;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const editorCommand = useSettings((s) => s.editorCommand);
  const repoId = practiceTab?.repoId ?? null;
  const report = (e: unknown) => toastGitError(e, t);

  let contextual: ReactNode = null;
  if (id === "createRepository") {
    contextual = (
      <Button
        variant="primary"
        size="sm"
        onClick={() => useRepoDialogs.getState().open("init", { initialDir: practice.projectDir })}
        {...tutorialTarget(TUTORIAL_TARGETS.newRepository)}
      >
        {t("tutorial.actions.newRepository")}
      </Button>
    );
  } else if (id === "editFile") {
    contextual = (
      <>
        <Button
          variant="primary"
          size="sm"
          disabled={repoId === null}
          onClick={() => {
            if (repoId !== null) void openInEditor(repoId, SEED_FILE, editorCommand).catch(report);
          }}
        >
          {t("tutorial.actions.openFile", { file: SEED_FILE })}
        </Button>
        <Button
          size="sm"
          disabled={repoId === null}
          onClick={() => {
            if (repoId !== null) void revealInFolder(repoId, SEED_FILE).catch(report);
          }}
        >
          {isMac() ? t("files.showInFinder") : t("files.showInFiles")}
        </Button>
      </>
    );
  } else if (id === "addRemote") {
    contextual = (
      <Button
        variant="primary"
        size="sm"
        disabled={practiceTab === null}
        onClick={() => {
          if (practiceTab === null) return;
          useActionDialogs
            .getState()
            .open(
              { kind: "addRemote", initial: { name: "origin", url: practice.remoteDir } },
              practiceTab.id,
            );
        }}
      >
        {t("tutorial.actions.addRemote")}
      </Button>
    );
  }
  // Mission 1 makes the repository; after it, a closed practice tab can be opened again.
  const reopen = id !== "createRepository" && practiceTab === null;

  return (
    <section className={styles.content} aria-labelledby={titleId}>
      <h3 id={titleId} className={styles.title}>
        {t(missionKey(id, "title"))}
      </h3>
      <p className={styles.goal}>{t(missionKey(id, "goal"), values)}</p>
      <ol className={styles.steps}>
        {stepKeys(id).map((key) => (
          <li key={key}>{t(key, values)}</li>
        ))}
      </ol>
      {hint && (
        <p className={styles.hint}>
          <Info aria-hidden="true" size={14} strokeWidth={2} className={styles.hintIcon} />
          <span>{t(`tutorial.hints.${hint}`, values)}</span>
        </p>
      )}
      {note && (
        <p className={styles.hint}>
          <Info aria-hidden="true" size={14} strokeWidth={2} className={styles.hintIcon} />
          <span>{note}</span>
        </p>
      )}
      <div className={styles.buttons}>
        {reopen ? (
          <Button variant="primary" size="sm" onClick={() => void launchTutorial()}>
            {t("tutorial.returnToPractice")}
          </Button>
        ) : (
          contextual
        )}
        {MISSION_TARGETS[id] !== null && (
          <Button size="sm" variant="ghost" onClick={onShowMe}>
            {t("tutorial.showMe")}
          </Button>
        )}
      </div>
    </section>
  );
}

/**
 * Explaining state: the Mission is done. What happened, the plain git commands that do the
 * same (copyable), the way to the Command Log for the exact ones ggit ran, and Next.
 */
export function ExplainView({
  id,
  values,
  commands,
  onNext,
}: {
  id: MissionId;
  values: CopyValues;
  commands: string[];
  onNext(): void;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const terminalId = useId();
  const text = commands.join("\n");

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      toast(t("common.copied"), { kind: "success" });
    } catch {
      toast(t("tutorial.copyFailed"), { kind: "error" });
    }
  }

  function openCommandLog() {
    const log = useCommandLog.getState();
    if (!log.open) log.toggle();
  }

  return (
    <section className={styles.content} aria-labelledby={titleId}>
      <h3 id={titleId} className={styles.doneTitle}>
        <CircleCheck aria-hidden="true" size={16} strokeWidth={2} className={styles.doneIcon} />
        {t("tutorial.whatHappened")}
      </h3>
      <p className={styles.goal}>{t(missionKey(id, "explain"), values)}</p>
      <div role="group" aria-labelledby={terminalId}>
        <div className={styles.terminalHeader}>
          <h4 id={terminalId} className={styles.subtitle}>
            {t("tutorial.inTerminal")}
          </h4>
          <IconButton
            icon={Copy}
            size="sm"
            label={t("tutorial.copyCommands")}
            onClick={() => void copy()}
          />
        </div>
        <pre className={styles.terminal}>
          {commands.map((line, i) => (
            // Lines may repeat (`git add` twice); their order is their identity.
            <code key={i} className={styles.line}>
              {line}
            </code>
          ))}
        </pre>
      </div>
      <button type="button" className={styles.link} onClick={openCommandLog}>
        {t("tutorial.seeCommandLog")}
      </button>
      <div className={styles.buttons}>
        <Button variant="primary" size="sm" onClick={onNext}>
          {t("tutorial.next")}
        </Button>
      </div>
    </section>
  );
}

/** Finished state: a summary, and what to do with the Practice Repository. */
export function FinishedView({ onDelete, onKeep }: { onDelete(): void; onKeep(): void }) {
  const { t } = useTranslation();
  const titleId = useId();
  return (
    <section className={styles.content} aria-labelledby={titleId}>
      <h3 id={titleId} className={styles.doneTitle}>
        <PartyPopper aria-hidden="true" size={16} strokeWidth={2} className={styles.doneIcon} />
        {t("tutorial.finished.title")}
      </h3>
      <p className={styles.goal}>{t("tutorial.finished.body")}</p>
      <div className={styles.buttons}>
        <Button size="sm" onClick={onDelete}>
          {t("tutorial.finished.delete")}
        </Button>
        <Button size="sm" variant="ghost" onClick={onKeep}>
          {t("tutorial.finished.keep")}
        </Button>
      </div>
    </section>
  );
}

/** Missing state: the practice folder is gone; only a fresh start helps. */
export function MissingView({ onStartOver }: { onStartOver(): void }) {
  const { t } = useTranslation();
  const titleId = useId();
  return (
    <section className={styles.content} aria-labelledby={titleId}>
      <h3 id={titleId} className={styles.doneTitle}>
        <FolderX aria-hidden="true" size={16} strokeWidth={2} className={styles.warnIcon} />
        {t("tutorial.missing.title")}
      </h3>
      <p className={styles.goal}>{t("tutorial.missing.body")}</p>
      <div className={styles.buttons}>
        <Button variant="primary" size="sm" onClick={onStartOver}>
          {t("tutorial.startOver")}
        </Button>
      </div>
    </section>
  );
}

/** Facts to explain with before the real ones arrive (a reload while explaining). */
export const NO_FACTS: PracticeFacts = {
  exists: true,
  isRepository: true,
  seedChanged: false,
  seedStaged: false,
  head: { branch: null, oid: null, parents: [], subject: null },
  branches: [],
  operation: "none",
  conflicted: [],
  featureVsBase: null,
  remoteConfigured: null,
  remoteBaseOid: null,
};
