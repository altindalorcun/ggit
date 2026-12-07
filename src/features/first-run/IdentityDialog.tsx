import { useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Dialog, TextField, toast } from "../../design/primitives";
import { toIpcError } from "../../ipc/errors";
import type { IpcError } from "../../ipc/errors";
import type { DetachedResult } from "../../ipc/bindings/DetachedResult";
import type { Identity } from "../../ipc/bindings/Identity";
import { planSetIdentity } from "../../ipc/commands";
import { runDetachedPlan } from "../../ipc/repo";
import { presentPlan, useGitActionStore } from "../actions/useGitAction";
import { isGitReady, useGitReady } from "../git/useGitReady";
import { FailureNote } from "../welcome/RepoDialogParts";
import styles from "./IdentityDialog.module.css";
import { IDENTITY_KEY, useIdentity, useIdentityDialog } from "./useIdentity";

type Field = "name" | "email";
type Problem = "empty" | "tooLong" | "controlChar" | "angleBracket" | "whitespace";

const MAX_LEN = 256;
const PROBLEMS: readonly Problem[] = [
  "empty",
  "tooLong",
  "controlChar",
  "angleBracket",
  "whitespace",
];

/** Mirrors the backend's `check_identity` for one field, on the trimmed value. */
function checkField(field: Field, raw: string): Problem | null {
  const v = raw.trim();
  if (v === "") return "empty";
  if ([...v].length > MAX_LEN) return "tooLong";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(v)) return "controlChar";
  if (/[<>]/.test(v)) return "angleBracket";
  if (field === "email" && /\s/.test(v)) return "whitespace";
  return null;
}

/** The backend's stable code, `name:<problem>` or `email:<problem>`, found in its message. */
function parseBackendProblem(error: IpcError): { field: Field; problem: Problem } | null {
  if (error.kind !== "invalidIdentity") return null;
  const m = /\b(name|email):(empty|tooLong|controlChar|angleBracket|whitespace)\b/.exec(
    error.message,
  );
  if (!m) return null;
  const problem = PROBLEMS.find((p) => p === m[2]);
  return problem ? { field: m[1] === "email" ? "email" : "name", problem } : null;
}

export interface IdentityDialogProps {
  open: boolean;
  onClose(): void;
  /** Prefill; defaults to the identity Git has now. */
  initial?: Identity;
}

/**
 * Set Up Identity: `user.name` and `user.email`, written globally through the Command
 * Preview. Validation mirrors the backend inline; a backend refusal lands on its field.
 */
export function IdentityDialog({ open, onClose, initial }: IdentityDialogProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { identity } = useIdentity();
  useGitReady();
  const formId = useId();
  // null = untouched: shows the saved value, which may arrive after the dialog opens.
  const [edited, setEdited] = useState<Record<Field, string | null>>({ name: null, email: null });
  const [touched, setTouched] = useState<Record<Field, boolean>>({ name: false, email: false });
  const [backend, setBackend] = useState<{ field: Field; problem: Problem } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<IpcError | null>(null);

  const base = initial ?? identity;
  const value: Record<Field, string> = {
    name: edited.name ?? base?.name ?? "",
    email: edited.email ?? base?.email ?? "",
  };
  const problems: Record<Field, Problem | null> = {
    name: checkField("name", value.name),
    email: checkField("email", value.email),
  };
  const label: Record<Field, string> = {
    name: t("firstRun.identity.name"),
    email: t("firstRun.identity.email"),
  };

  function errorFor(field: Field): string | undefined {
    const problem =
      backend?.field === field
        ? backend.problem
        : touched[field] || value[field] !== ""
          ? problems[field]
          : null;
    return problem
      ? t(`firstRun.identity.problems.${problem}`, { field: label[field] })
      : undefined;
  }

  function edit(field: Field, next: string) {
    setEdited((e) => ({ ...e, [field]: next }));
    setTouched((s) => ({ ...s, [field]: true }));
    if (backend?.field === field) setBackend(null);
    setFailure(null);
  }

  const invalid = problems.name !== null || problems.email !== null;
  const softEmailNote = problems.email === null && !value.email.includes("@");

  async function submit() {
    if (busy || invalid) return;
    if (!isGitReady()) {
      setFailure({ kind: "gitUnavailable", message: "" });
      return;
    }
    if (useGitActionStore.getState().busy) return;
    setFailure(null);
    setBusy(true);
    useGitActionStore.setState({ busy: true });
    try {
      let plan;
      try {
        plan = await planSetIdentity(value.name, value.email);
      } catch (e) {
        const error = toIpcError(e);
        const known = parseBackendProblem(error);
        if (known) {
          setBackend(known);
          setTouched({ name: true, email: true });
        } else {
          setFailure(error);
        }
        return;
      }
      const result = await presentPlan(plan, async (): Promise<DetachedResult | null> => {
        try {
          return await runDetachedPlan(plan.planId);
        } catch (e) {
          setFailure(toIpcError(e));
          // user.name may be written while user.email failed: show what is really saved.
          void queryClient.invalidateQueries({ queryKey: IDENTITY_KEY });
          return null;
        }
      });
      if (result === null) return;
      void queryClient.invalidateQueries({ queryKey: IDENTITY_KEY });
      toast(t("firstRun.identity.saved"), { kind: "success" });
      // First, so the opener's callback is read before closing forgets it.
      useIdentityDialog.getState().saved();
      onClose();
    } finally {
      setBusy(false);
      useGitActionStore.setState({ busy: false });
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title={t("firstRun.identity.title")}
      description={t("firstRun.identity.description")}
      actions={
        <>
          <Button onClick={onClose} disabled={busy}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" type="submit" form={formId} disabled={invalid} loading={busy}>
            {t("firstRun.identity.save")}
          </Button>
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
        <TextField
          label={label.name}
          value={value.name}
          onChange={(v) => edit("name", v)}
          onBlur={() => setTouched((s) => ({ ...s, name: true }))}
          error={errorFor("name")}
          placeholder={t("firstRun.identity.namePlaceholder")}
          autoComplete="name"
          disabled={busy}
        />
        <TextField
          label={label.email}
          value={value.email}
          onChange={(v) => edit("email", v)}
          onBlur={() => setTouched((s) => ({ ...s, email: true }))}
          error={errorFor("email")}
          placeholder={t("firstRun.identity.emailPlaceholder")}
          autoComplete="email"
          disabled={busy}
        />
        {softEmailNote && <p className={styles.note}>{t("firstRun.identity.emailNote")}</p>}
        {failure && <FailureNote failure={failure} />}
      </form>
    </Dialog>
  );
}

/** Shows the Identity dialog as `useIdentityDialog` says. Mount once. */
export function IdentityDialogHost() {
  const open = useIdentityDialog((s) => s.open);
  const hide = useIdentityDialog((s) => s.hide);
  const [openings, setOpenings] = useState(0);
  const [everOpened, setEverOpened] = useState(false);
  const [wasOpen, setWasOpen] = useState(false);
  // Each opening starts with fresh fields; the closed dialog stays mounted to animate out.
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setEverOpened(true);
      setOpenings(openings + 1);
    }
  }
  if (!everOpened && !open) return null;
  return <IdentityDialog key={openings} open={open} onClose={hide} />;
}
