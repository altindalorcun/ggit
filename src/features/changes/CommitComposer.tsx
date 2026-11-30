import { useQueryClient } from "@tanstack/react-query";
import { Copy } from "lucide-react";
import { useCallback, useId, useState } from "react";
import type { KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { isMac } from "../../design/platform";
import { Button, TextField, Tooltip, toast } from "../../design/primitives";
import type { IpcError } from "../../ipc/errors";
import { getRefs, getStatus, planCommit } from "../../ipc/repo";
import { describeCommand } from "../actions/commandText";
import { isExecuted, toastGitError, useGitAction } from "../actions/useGitAction";
import { fetchCommitDetail } from "../commit-detail/queries";
import { useSelection } from "../graph/selection";
import { headCommitId, useRefs } from "../repo/useRefs";
import {
  EMPTY_DRAFT,
  composeMessage,
  splitForAmend,
  summaryLength,
  summaryTone,
  useCommitDraft,
} from "./commitDraft";
import styles from "./CommitComposer.module.css";

const SHORT_SHA = 7;

/** Placeholders, not the user's details: Phase 6 brings an interactive identity setup. */
const IDENTITY_COMMANDS = [
  'git config --global user.name "Your Name"',
  'git config --global user.email "you@example.com"',
];

export interface CommitComposerProps {
  repoId: string;
  /** The Repository Tab whose graph selects the new commit. */
  tabId: string;
  /** Staged entries: without any, only an amend can commit. */
  stagedCount: number;
}

/**
 * The bottom of the Changes panel: summary (with a 50/72 counter), description, Amend,
 * and Commit (⌘Enter / Ctrl+Enter). The draft lives per repository in memory. A commit
 * goes through `useGitAction`; on success the draft clears and, once the working tree
 * is clean, the graph selects the new HEAD (with changes left, the Changes panel stays).
 * A missing Git identity is explained inline, with the commands to set one.
 */
export function CommitComposer({ repoId, tabId, stagedCount }: CommitComposerProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const draft = useCommitDraft((s) => s.drafts[repoId] ?? EMPTY_DRAFT);
  const update = useCommitDraft((s) => s.update);
  const clear = useCommitDraft((s) => s.clear);
  const select = useSelection((s) => s.select);
  const { run, disabled } = useGitAction(repoId);
  const headId = headCommitId(useRefs(repoId).data?.head);
  const [loadingHead, setLoadingHead] = useState(false);
  const [committing, setCommitting] = useState(false);
  const counterId = useId();
  const helpTitleId = useId();

  const length = summaryLength(draft.summary);
  const tone = summaryTone(length);
  const canCommit =
    !disabled && !loadingHead && draft.summary.trim() !== "" && (stagedCount > 0 || draft.amend);

  async function toggleAmend(on: boolean) {
    if (!on) {
      update(repoId, {
        amend: false,
        summary: draft.saved?.summary ?? "",
        description: draft.saved?.description ?? "",
        saved: null,
      });
      return;
    }
    if (headId === null) return;
    setLoadingHead(true);
    try {
      const head = await fetchCommitDetail(queryClient, repoId, headId);
      // Read the draft now, not at the click: it is what amend sets aside.
      const current = useCommitDraft.getState().drafts[repoId] ?? EMPTY_DRAFT;
      update(repoId, {
        ...splitForAmend(head.message),
        amend: true,
        saved: { summary: current.summary, description: current.description },
      });
    } catch (e) {
      toastGitError(e, t);
    } finally {
      setLoadingHead(false);
    }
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
    if (!canCommit) return;
    const message = composeMessage(draft.summary, draft.description);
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
      // Changes left (a partial commit, untracked files): stay in the Changes panel.
      if (status.status === "fulfilled" && status.value.isClean) select(tabId, newHead);
    } finally {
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
    <div
      className={styles.composer}
      role="group"
      aria-label={t("composer.label")}
      onKeyDown={onKeyDown}
    >
      <div className={styles.summary}>
        <TextField
          label={t("composer.summary")}
          hideLabel
          placeholder={t("composer.summaryPlaceholder")}
          value={draft.summary}
          onChange={(summary) => update(repoId, { summary, identityHelp: false })}
          aria-describedby={length > 0 ? counterId : undefined}
          spellCheck
        />
        {length > 0 && (
          <span
            id={counterId}
            className={styles.counter}
            data-tone={tone}
            data-testid="summary-counter"
          >
            <span aria-hidden="true">{length}</span>
            <span className={styles.srOnly}>{t("composer.characters", { count: length })}</span>
          </span>
        )}
      </div>

      <textarea
        className={styles.description}
        aria-label={t("composer.description")}
        placeholder={t("composer.descriptionPlaceholder")}
        value={draft.description}
        onChange={(e) => update(repoId, { description: e.target.value })}
        rows={3}
      />

      <div className={styles.footer}>
        <label className={styles.amend}>
          <input
            type="checkbox"
            checked={draft.amend}
            disabled={headId === null || loadingHead || committing}
            onChange={(e) => void toggleAmend(e.currentTarget.checked)}
          />
          {t("composer.amend")}
        </label>
        <Tooltip
          content={t(draft.amend ? "composer.amendHint" : "composer.commitHint")}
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
            {t(draft.amend ? "composer.amendCommit" : "composer.commit")}
          </Button>
        </Tooltip>
      </div>

      {draft.identityHelp && (
        <div className={styles.help} role="alert" aria-labelledby={helpTitleId}>
          <p id={helpTitleId} className={styles.helpTitle}>
            {t("composer.identityTitle")}
          </p>
          <p className={styles.helpText}>{t("composer.identityHint")}</p>
          <pre className={styles.helpCommands}>{IDENTITY_COMMANDS.join("\n")}</pre>
          <Button size="sm" variant="ghost" onClick={() => void copyIdentityCommands()}>
            <Copy aria-hidden="true" size={12} strokeWidth={2.25} />
            {t("composer.copyCommands")}
          </Button>
        </div>
      )}
    </div>
  );
}
