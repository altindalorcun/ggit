import { useEffect, useId, useRef, useState } from "react";
import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { useTabs } from "../../app/store/tabs";
import { Button, Dialog, TextField } from "../../design/primitives";
import type { AskpassPrompt } from "../../ipc/bindings/AskpassPrompt";
import { answerAskpass } from "../../ipc/commands";
import { onAskpassPrompt } from "../../ipc/events";
import { displayOutput, escapeHidden } from "../actions/commandText";
import { useNetworkOps } from "./useNetworkOps";
import styles from "./AskpassDialog.module.css";

interface AskpassQueue {
  /** Prompts waiting for an answer, oldest first; the first is the one on screen. */
  queue: AskpassPrompt[];
  push(prompt: AskpassPrompt): void;
  remove(requestId: string): void;
  /** Drops the prompts of an operation that ended: nobody waits for their answer. */
  dropOp(opId: string): void;
}

export const useAskpassQueue = create<AskpassQueue>((set) => ({
  queue: [],
  push: (prompt) => set((s) => ({ queue: [...s.queue, prompt] })),
  remove: (requestId) => set((s) => ({ queue: s.queue.filter((p) => p.requestId !== requestId) })),
  dropOp: (opId) => set((s) => ({ queue: s.queue.filter((p) => p.opId !== opId) })),
}));

/** ssh host-key fingerprints: `SHA256:<base64>`, `MD5:aa:bb:…` and bare `aa:bb:…` hex. */
const FINGERPRINT =
  /(SHA256:[A-Za-z0-9+/]{43}=?|MD5(?::[0-9a-fA-F]{2}){16}|\b(?:[0-9a-fA-F]{2}:){15}[0-9a-fA-F]{2}\b)/;

/**
 * The prompt as git or ssh wrote it, its hidden and bidi characters spelled out, line
 * breaks kept, and any key fingerprint monospaced so it can be compared character by
 * character.
 */
function PromptText({ text }: { text: string }) {
  const parts = displayOutput(text.trimEnd()).split(FINGERPRINT);
  return (
    <p className={styles.prompt}>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <code key={i} className={styles.fingerprint}>
            {part}
          </code>
        ) : (
          part
        ),
      )}
    </p>
  );
}

/** Queues `askpass-prompt` events, and drops those of an operation once it ended. */
function useAskpassEvents() {
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    onAskpassPrompt((prompt) => useAskpassQueue.getState().push(prompt))
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch((error: unknown) => {
        console.error("ggit: could not subscribe to credential prompts", error);
      });
    const unsubscribe = useNetworkOps.subscribe((state, prev) => {
      for (const planId of Object.keys(prev.ops)) {
        if (!(planId in state.ops)) useAskpassQueue.getState().dropOp(planId);
      }
    });
    return () => {
      disposed = true;
      unlisten?.();
      unsubscribe();
    };
  }, []);
}

/** The field for a password or username: uncontrolled, emptied as it closes or goes. */
function AnswerField({
  prompt,
  inputRef,
  open,
}: {
  prompt: AskpassPrompt;
  inputRef: RefObject<HTMLInputElement | null>;
  open: boolean;
}) {
  const { t } = useTranslation();
  const secret = prompt.kind === "secret";

  useEffect(() => {
    const el = inputRef.current;
    if (!open && el) el.value = "";
    return () => {
      if (el) el.value = "";
    };
  }, [open, inputRef]);

  return (
    <TextField
      ref={inputRef}
      label={t(secret ? "askpass.password" : "askpass.username")}
      type={secret ? "password" : "text"}
      autoComplete="off"
      // eslint-disable-next-line jsx-a11y/no-autofocus -- the credential prompt is a modal that must take focus
      autoFocus
    />
  );
}

/**
 * Answers git's and ssh's credential prompts during a network operation, one at a time:
 * which operation in which repository asks, the prompt itself (escaped), and a password
 * field, a username field, or, for an unknown host key, the whole question with the
 * fingerprint monospaced and Accept/Reject. Esc or Cancel answers nothing, and the
 * operation fails with `authFailed` or `cancelled`. A typed secret is never kept in
 * component state: it is read from the field once, sent with `answer_askpass`, and the
 * field is emptied. Mount once near the app root.
 */
export function AskpassDialog() {
  const { t } = useTranslation();
  useAskpassEvents();
  const current = useAskpassQueue((s) => s.queue[0] ?? null);
  const op = useNetworkOps((s) => (current ? s.ops[current.opId] : undefined));
  const tabName = useTabs((s) =>
    current?.repoId ? s.tabs.find((tab) => tab.repoId === current.repoId)?.name : undefined,
  );
  const inputRef = useRef<HTMLInputElement>(null);
  const rejectRef = useRef<HTMLButtonElement>(null);
  const formId = useId();
  // The last prompt stays rendered while the dialog animates out.
  const [shown, setShown] = useState<AskpassPrompt | null>(current);
  if (current !== null && current !== shown) setShown(current);
  const open = current !== null;

  function answer(value: string | null) {
    if (current === null) return;
    if (inputRef.current) inputRef.current.value = "";
    useAskpassQueue.getState().remove(current.requestId);
    answerAskpass(current.requestId, value).catch((error: unknown) => {
      // Never the answer itself.
      console.error("ggit: could not answer a credential prompt", error);
    });
  }

  const prompt = shown;
  const operation = op ? (op.label ?? t(`remotes.kind.${op.kind}`)) : t("askpass.unknownOperation");
  const repoName = tabName ?? current?.repoId?.split(/[\\/]/).pop();
  const repo = repoName === undefined ? undefined : escapeHidden(repoName);
  const confirm = prompt?.kind === "confirm";

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) answer(null);
      }}
      title={prompt ? t(`askpass.title.${prompt.kind}`) : ""}
      description={
        repo ? t("askpass.askingIn", { operation, repo }) : t("askpass.asking", { operation })
      }
      initialFocusRef={confirm ? rejectRef : inputRef}
      actions={
        confirm ? (
          <>
            <Button ref={rejectRef} variant="secondary" onClick={() => answer("no")}>
              {t("askpass.reject")}
            </Button>
            <Button variant="primary" onClick={() => answer("yes")}>
              {t("askpass.accept")}
            </Button>
          </>
        ) : (
          <>
            <Button variant="secondary" onClick={() => answer(null)}>
              {t("common.cancel")}
            </Button>
            <Button variant="primary" type="submit" form={formId}>
              {t("askpass.continue")}
            </Button>
          </>
        )
      }
    >
      {prompt && (
        <form
          key={prompt.requestId}
          id={formId}
          className={styles.form}
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            if (!confirm) answer(inputRef.current?.value ?? "");
          }}
        >
          <PromptText text={prompt.prompt} />
          {!confirm && <AnswerField prompt={prompt} inputRef={inputRef} open={open} />}
        </form>
      )}
    </Dialog>
  );
}
