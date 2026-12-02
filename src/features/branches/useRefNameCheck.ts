import type { TFunction } from "i18next";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { RefNameCheck } from "../../ipc/bindings/RefNameCheck";
import { checkRefName } from "../../ipc/repo";
import { escapeHidden } from "../actions/commandText";

export type RefNameKind = "branch" | "tag";

/** Names are checked once typing has paused this long. */
export const REF_NAME_DEBOUNCE_MS = 150;

/**
 * Where the check of one name stands:
 * - `idle`: nothing to check (nothing typed yet, or the name is unchanged);
 * - `pending`: waiting for the debounce or `check_ref_name`;
 * - `valid`, `invalid` (with git's rule as a `refName.reasons` code) or `exists` (with
 *   `clash`: an existing name it can't sit next to, `a` for `a/b` or the other way round);
 * - `unknown`: the check itself failed; the backend validates again when planning.
 */
export type RefNameState =
  | { status: "idle" }
  | { status: "pending" }
  | { status: "valid" }
  | { status: "invalid"; reason: string }
  | { status: "exists"; clash?: string }
  | { status: "unknown" };

interface Answer {
  /** What was checked: repository, kind and name. */
  key: string;
  name: string;
  check: RefNameCheck | null;
}

/** A settled check and the name it was for. */
export interface SettledCheck {
  name: string;
  state: RefNameState;
}

const keyOf = (repoId: string | null, kind: RefNameKind, name: string) =>
  JSON.stringify([repoId, kind, name]);

function stateOf(check: RefNameCheck | null): RefNameState {
  if (check === null) return { status: "unknown" };
  if (!check.ok) return { status: "invalid", reason: check.reason ?? "" };
  if (check.clash !== null) return { status: "exists", clash: check.clash };
  return check.exists ? { status: "exists" } : { status: "valid" };
}

/**
 * Live `check_ref_name` for `name`: debounced by `REF_NAME_DEBOUNCE_MS`, and only the
 * answer for the latest name counts (an earlier request still in flight is ignored).
 * `enabled: false` checks nothing and reports `idle`.
 *
 * `last` is the latest settled check (for this name or, while it is pending, an earlier
 * one), so an inline error doesn't flicker away on every keystroke.
 */
export function useRefNameCheck(
  repoId: string | null,
  kind: RefNameKind,
  name: string,
  enabled: boolean,
): { state: RefNameState; last: SettledCheck | null } {
  const [answer, setAnswer] = useState<Answer | null>(null);
  const key = keyOf(repoId, kind, name);

  useEffect(() => {
    if (!enabled || repoId === null) return;
    let latest = true;
    const timer = setTimeout(() => {
      checkRefName(repoId, kind, name).then(
        (check) => {
          if (latest) setAnswer({ key, name, check });
        },
        () => {
          if (latest) setAnswer({ key, name, check: null });
        },
      );
    }, REF_NAME_DEBOUNCE_MS);
    return () => {
      latest = false;
      clearTimeout(timer);
    };
  }, [enabled, repoId, kind, name, key]);

  if (!enabled) return { state: { status: "idle" }, last: null };
  const last = answer === null ? null : { name: answer.name, state: stateOf(answer.check) };
  if (answer?.key === key && last !== null) return { state: last.state, last };
  return { state: { status: "pending" }, last };
}

/** The inline message for a check: git's rule, or that the name is taken. */
function messageOf(
  checked: SettledCheck | null,
  kind: RefNameKind,
  t: TFunction,
): string | undefined {
  const state = checked?.state;
  switch (state?.status) {
    case "invalid":
      return t(`refName.reasons.${state.reason}`, {
        defaultValue: t("gitAction.errors.invalidRefName"),
      });
    case "exists": {
      const name = escapeHidden(checked?.name ?? "");
      return state.clash === undefined
        ? t(`branches.exists.${kind}`, { name })
        : t("refName.reasons.pathClash", { name, clash: escapeHidden(state.clash) });
    }
    default:
      return undefined;
  }
}

/**
 * A ref name field's state: its value, the inline error, and whether the name can be
 * submitted. Nothing is checked (or shown) until the user types; with `unchanged` (a
 * rename's old name), that name is simply not submittable.
 */
export function useRefNameInput(
  repoId: string | null,
  kind: RefNameKind,
  { initial = "", unchanged }: { initial?: string; unchanged?: string } = {},
) {
  const { t } = useTranslation();
  const [value, setValue] = useState(initial);
  const [typed, setTyped] = useState(false);
  const enabled = typed && value !== unchanged;
  const { state, last } = useRefNameCheck(repoId, kind, value, enabled);
  const error = messageOf(state.status === "pending" ? last : { name: value, state }, kind, t);
  return {
    value,
    onChange(next: string) {
      setTyped(true);
      setValue(next);
    },
    error,
    /** The name can be submitted: checked and free (or the check could not run). */
    ready: state.status === "valid" || state.status === "unknown",
  };
}
