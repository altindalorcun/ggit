import { useQueryClient } from "@tanstack/react-query";
import { CircleAlert, Copy, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { isMac } from "../../design/platform";
import { Button, TextField, Tooltip, toast } from "../../design/primitives";
import type { IpcError } from "../../ipc/errors";
import { getRefs, getStatus, planCommit } from "../../ipc/repo";
import { describeCommand } from "../actions/commandText";
import { isExecuted, toastGitError, useGitAction } from "../actions/useGitAction";
import { useIdentityDialog } from "../first-run/useIdentity";
import { fetchCommitDetail } from "../commit-detail/queries";
import { useOperationState } from "../conflicts/useOperationState";
import { WIP, useSelection } from "../graph/selection";
import { headCommitId, useRefs } from "../repo/useRefs";
import type { CommitDraft } from "./commitDraft";
import {
  EMPTY_DRAFT,
  draftMessage,
  isPrefillUnedited,
  mergeKey,
  splitForAmend,
  summaryLength,
  summaryTone,
  useCommitDraft,
} from "./commitDraft";
import { useComposerFocus } from "./composerFocus";
import { tutorialTarget, TUTORIAL_TARGETS } from "../tutorial/targets";
import styles from "./CommitComposer.module.css";

const SHORT_SHA = 7;

/** Placeholders, not the user's details: the Set Up Identity… button writes the real ones. */
const IDENTITY_COMMANDS = [
  'git config --global user.name "Your Name"',
  'git config --global user.email "you@example.com"',
];

/** Amend off: the set-aside draft comes back and the prefill state goes. */
function amendOff(draft: CommitDraft): Partial<CommitDraft> {
  return {
    amend: false,
    summary: draft.saved?.summary ?? "",
    description: draft.saved?.description ?? "",
    saved: null,
    amendBase: null,
    prefill: null,
    prefillRaw: null,
  };
}

const COUNTER_TEXT = {
  none: "composer.characters",
  warning: "composer.charactersOverRecommended",
  danger: "composer.charactersTooLong",
} as const;

export interface CommitComposerProps {
  repoId: string;
  /** The Repository Tab whose graph selects the new commit. */
  tabId: string;
  /** Staged entries: without any, only an amend (or a merge commit) can commit. */
  stagedCount: number;
  /** Conflicted files: while any is left, a merge can't be committed. */
  conflictedCount?: number;
}

/**
 * The bottom of the Changes panel: summary (with a 50/72 counter), description, Amend,
 * and Commit (⌘Enter / Ctrl+Enter). The draft lives per repository in memory. A commit
 * goes through `useGitAction`; on success the draft clears and, once the working tree
 * is clean, the graph selects the new HEAD (with changes left, the Changes panel stays).
 * A missing Git identity is explained inline, with the commands to set one.
 *
 * While a merge is in progress the button reads Commit Merge and waits for every conflict
 * to be resolved; Amend is hidden (and turned off); an empty draft is prefilled with git's
 * merge message, once per merge (`mergeKey`), so a later edit or clear is never undone.
 * While a rebase is in progress the composer is disabled: Continue Rebase makes the commit.
 * Commit Merge elsewhere asks for focus through `useComposerFocus`.
 */
export function CommitComposer({
  repoId,
  tabId,
  stagedCount,
  conflictedCount = 0,
}: CommitComposerProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const draft = useCommitDraft((s) => s.drafts[repoId] ?? EMPTY_DRAFT);
  const update = useCommitDraft((s) => s.update);
  const clear = useCommitDraft((s) => s.clear);
  const select = useSelection((s) => s.select);
  const { run, disabled } = useGitAction(repoId);
  const refs = useRefs(repoId).data;
  const headId = headCommitId(refs?.head);
  const merging = refs?.operation === "merging";
  const rebasing = refs?.operation === "rebasing";
  const operationState = useOperationState(repoId).data;
  const mergeMessage = merging ? (operationState?.mergeMessage ?? null) : null;
  const currentMerge = merging ? mergeKey(operationState) : null;
  const summaryRef = useRef<HTMLInputElement>(null);
  const focusRequested = useComposerFocus((s) => s.request === tabId);
  const consumeFocus = useComposerFocus((s) => s.consume);
  const [committing, setCommitting] = useState(false);
  /** One commit at a time from this composer, whatever the render saw. */
  const inFlight = useRef(false);
  const counterId = useId();
  const helpTitleId = useId();
  const showIdentityDialog = useIdentityDialog((s) => s.show);

  const length = summaryLength(draft.summary);
  const tone = summaryTone(length);
  const movedFromBase = draft.amend && headId !== null && draft.amendBase !== headId;
  const unedited = isPrefillUnedited(draft);
  // Amend needs HEAD's message: on first load, and again when HEAD moved before any edit.
  const prefillFor = movedFromBase && (draft.prefill === null || unedited) ? headId : null;
  const loadingHead = prefillFor !== null;
  // HEAD moved after the message was edited: keep the text, say what amend now rewrites.
  const headMovedTo = movedFromBase && draft.prefill !== null && !unedited ? headId : null;
  const conflictsLeft = merging && conflictedCount > 0;
  const canCommit =
    !disabled &&
    !loadingHead &&
    !rebasing &&
    !conflictsLeft &&
    draft.summary.trim() !== "" &&
    (stagedCount > 0 || draft.amend || merging);

  // A merge commit is never an amend: one in progress when the merge started is turned off.
  useEffect(() => {
    if (!merging) return;
    const latest = useCommitDraft.getState().drafts[repoId] ?? EMPTY_DRAFT;
    if (latest.amend) update(repoId, amendOff(latest));
  }, [merging, repoId, update]);

  // Git's merge message, offered once per merge, and only to a draft with nothing in it.
  useEffect(() => {
    if (currentMerge === null || mergeMessage === null) return;
    const state = useCommitDraft.getState();
    if (state.mergePrefilled[repoId] === currentMerge) return;
    state.markMergePrefilled(repoId, currentMerge);
    const latest = state.drafts[repoId] ?? EMPTY_DRAFT;
    if (latest.amend || latest.summary.trim() !== "" || latest.description.trim() !== "") return;
    state.prefillMerge(repoId, splitForAmend(mergeMessage));
  }, [currentMerge, mergeMessage, repoId]);

  // Once the merge is over without its commit (Abort Merge, or ended in a terminal), its
  // message goes too, unless the user has made it their own. Read once the refs are known.
  const mergeOver = refs !== undefined && !merging;
  useEffect(() => {
    if (mergeOver) useCommitDraft.getState().mergeEnded(repoId);
  }, [mergeOver, repoId]);

  useEffect(() => {
    if (!focusRequested) return;
    consumeFocus(tabId);
    summaryRef.current?.focus();
  }, [focusRequested, consumeFocus, tabId]);

  useEffect(() => {
    if (prefillFor === null) return;
    // Cleared when HEAD moves again or the composer goes: a stale message never lands.
    let current = true;
    fetchCommitDetail(queryClient, repoId, prefillFor).then(
      (head) => {
        if (!current) return;
        const latest = useCommitDraft.getState().drafts[repoId] ?? EMPTY_DRAFT;
        if (!latest.amend) return;
        const fields = splitForAmend(head.message);
        update(repoId, {
          ...fields,
          prefill: fields,
          prefillRaw: head.message,
          amendBase: prefillFor,
        });
      },
      (e: unknown) => {
        if (!current) return;
        toastGitError(e, t);
        const latest = useCommitDraft.getState().drafts[repoId] ?? EMPTY_DRAFT;
        update(repoId, amendOff(latest));
      },
    );
    return () => {
      current = false;
    };
  }, [prefillFor, queryClient, repoId, update, t]);

  function toggleAmend(on: boolean) {
    if (!on) {
      update(repoId, amendOff(draft));
      return;
    }
    if (headId === null) return;
    // The effect above prefills HEAD's message; the draft waits in `saved`.
    update(repoId, {
      amend: true,
      saved: { summary: draft.summary, description: draft.description },
      amendBase: null,
      prefill: null,
      prefillRaw: null,
    });
  }

  const onError = useCallback(
    (error: IpcError) => {
      if (error.kind !== "identityMissing") return false;
      update(repoId, { identityHelp: true });
      return true;
    },
    [repoId, update],
  );

  async function commit() {
    if (!canCommit || inFlight.current) return;
    const message = draftMessage(draft);
    inFlight.current = true;
    setCommitting(true);
    try {
      const outcome = await run(() => planCommit(repoId, message, draft.amend), { onError });
      if (!isExecuted(outcome)) return;
      clear(repoId);
      // Read after the commit, never from the cache: what the commit left behind decides.
      const [refs, status] = await Promise.allSettled([getRefs(repoId), getStatus(repoId)]);
      // On a failed read the commit is still made; only naming or selecting it is skipped.
      const newHead = refs.status === "fulfilled" ? headCommitId(refs.value.head) : null;
      if (newHead === null) {
        toast(t("composer.committedNoId"), { kind: "success" });
        return;
      }
      toast(t("composer.committed", { id: newHead.slice(0, SHORT_SHA) }), { kind: "success" });
      // Changes left (a partial commit, untracked files): stay in the Changes panel. A
      // selection the user changed meanwhile is theirs: only WIP gives way.
      const stillWip = useSelection.getState().selectedByTab[tabId] === WIP;
      if (status.status === "fulfilled" && status.value.isClean && stillWip) {
        select(tabId, newHead);
      }
    } finally {
      inFlight.current = false;
      setCommitting(false);
    }
  }

  function onKeyDown(e: KeyboardEvent) {
    if (e.key !== "Enter" || e.nativeEvent.isComposing || e.shiftKey || e.altKey) return;
    if (isMac() ? !e.metaKey || e.ctrlKey : !e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    void commit();
  }

  async function copyIdentityCommands() {
    try {
      if (!navigator.clipboard) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(IDENTITY_COMMANDS.join("\n"));
      toast(t("common.copied"), { kind: "success" });
    } catch {
      toast(t("detail.copyFailed"), { kind: "error" });
    }
  }

  return (
    // The group only delegates the commit shortcut from its fields; it is not itself a control.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <div
      className={styles.composer}
      {...tutorialTarget(TUTORIAL_TARGETS.commitComposer)}
      role="group"
      aria-label={t("composer.label")}
      onKeyDown={onKeyDown}
    >
      <div className={styles.summary}>
        <TextField
          ref={summaryRef}
          label={t("composer.summary")}
          hideLabel
          placeholder={t("composer.summaryPlaceholder")}
          value={draft.summary}
          onChange={(summary) => update(repoId, { summary, identityHelp: false })}
          aria-describedby={length > 0 ? counterId : undefined}
          readOnly={loadingHead}
          disabled={rebasing}
          spellCheck
        />
        {length > 0 && (
          <span
            id={counterId}
            className={styles.counter}
            data-tone={tone}
            data-testid="summary-counter"
          >
            {/* A shape per tier, so the thresholds never rely on colour alone */}
            {tone === "warning" && <CircleAlert aria-hidden="true" size={11} strokeWidth={2.25} />}
            {tone === "danger" && <TriangleAlert aria-hidden="true" size={11} strokeWidth={2.25} />}
            <span aria-hidden="true">{length}</span>
            <span className={styles.srOnly}>
              {t(COUNTER_TEXT[tone ?? "none"], { count: length })}
            </span>
          </span>
        )}
      </div>

      <textarea
        className={styles.description}
        aria-label={t("composer.description")}
        placeholder={t("composer.descriptionPlaceholder")}
        value={draft.description}
        onChange={(e) => update(repoId, { description: e.target.value })}
        readOnly={loadingHead}
        disabled={rebasing}
        rows={3}
      />

      <div className={styles.footer}>
        {merging || rebasing ? (
          <span className={styles.amendSpacer} />
        ) : (
          <label className={styles.amend}>
            <input
              type="checkbox"
              checked={draft.amend}
              disabled={headId === null || loadingHead || committing}
              onChange={(e) => void toggleAmend(e.currentTarget.checked)}
            />
            {t("composer.amend")}
          </label>
        )}
        <Tooltip
          content={t(
            merging
              ? "composer.commitMergeHint"
              : draft.amend
                ? "composer.amendHint"
                : "composer.commitHint",
          )}
          command={describeCommand(draft.amend ? "amend" : "commit")}
          shortcut="Mod+Enter"
          side="top"
        >
          <Button
            variant="primary"
            disabled={!canCommit}
            loading={committing}
            onClick={() => void commit()}
          >
            {t(
              merging
                ? "composer.commitMerge"
                : draft.amend
                  ? "composer.amendCommit"
                  : "composer.commit",
            )}
          </Button>
        </Tooltip>
      </div>

      <div role="status" className={styles.noticeRegion}>
        {conflictsLeft && <p className={styles.notice}>{t("composer.conflictsLeft")}</p>}
        {rebasing && <p className={styles.notice}>{t("composer.rebasing")}</p>}
        {headMovedTo !== null && (
          <p className={styles.notice}>
            {t("composer.headMoved", { id: headMovedTo.slice(0, SHORT_SHA) })}
          </p>
        )}
      </div>

      {draft.identityHelp && (
        <div className={styles.help} role="alert" aria-labelledby={helpTitleId}>
          <p id={helpTitleId} className={styles.helpTitle}>
            {t("composer.identityTitle")}
          </p>
          <p className={styles.helpText}>{t("composer.identityHint")}</p>
          <pre className={styles.helpCommands}>{IDENTITY_COMMANDS.join("\n")}</pre>
          <div className={styles.helpActions}>
            <Button
              size="sm"
              onClick={() => showIdentityDialog(() => update(repoId, { identityHelp: false }))}
            >
              {t("composer.setUpIdentity")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void copyIdentityCommands()}>
              <Copy aria-hidden="true" size={12} strokeWidth={2.25} />
              {t("composer.copyCommands")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
