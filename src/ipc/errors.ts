import i18next from "i18next";
import type { ErrorKind } from "./bindings/ErrorKind";

/**
 * Every error kind the backend sends (the generated `ErrorKind`), plus `"unknown"` for
 * Tauri's own rejections and kinds this frontend does not know yet.
 */
export type IpcErrorKind = ErrorKind | "unknown";

/** Serialized shape of every backend error (`{ kind, message }`). */
export interface IpcError {
  kind: IpcErrorKind;
  message: string;
}

/** Runtime copy of `ErrorKind`; the `Record` type fails to compile when a kind is missing. */
const ERROR_KINDS: Record<ErrorKind, true> = {
  notARepository: true,
  git: true,
  bare: true,
  pathNotChanged: true,
  invalidPath: true,
  conflicted: true,
  emptyMessage: true,
  hunkUnavailable: true,
  identityMissing: true,
  intentToAdd: true,
  nothingToCommit: true,
  patchFailed: true,
  gitNotFound: true,
  spawn: true,
  failed: true,
  io: true,
  timeout: true,
  notOpen: true,
  internal: true,
  planExpired: true,
  gitUnavailable: true,
  invalidRefName: true,
  refExists: true,
  refNotFound: true,
  checkoutConflict: true,
  branchCheckedOut: true,
  mergeConflict: true,
  nothingToStash: true,
  stashConflict: true,
  stashBlocked: true,
  operationInProgress: true,
  notMerging: true,
  cancelled: true,
  authFailed: true,
  hostUnreachable: true,
  repoNotFound: true,
  pushRejected: true,
  pullDiverged: true,
  staleLease: true,
  destinationNotEmpty: true,
  invalidUrl: true,
  noRemote: true,
  noUpstream: true,
  notRebasing: true,
  alreadyRepository: true,
  invalidIdentity: true,
  notConflicted: true,
  conflictsRemain: true,
  unstagedChanges: true,
  conflictChanged: true,
  conflictUnsupported: true,
  mergetoolUnavailable: true,
  mergetoolFailed: true,
  invalidEditorCommand: true,
  editorFailed: true,
  openFailed: true,
  busy: true,
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function isErrorKind(kind: string): kind is ErrorKind {
  return Object.prototype.hasOwnProperty.call(ERROR_KINDS, kind);
}

/**
 * Normalizes whatever a rejected `invoke` produced: a `{ kind, message }` object from
 * the backend, a plain string (Tauri's own rejections), or anything else.
 */
export function toIpcError(e: unknown): IpcError {
  if (isRecord(e) && typeof e.kind === "string" && typeof e.message === "string") {
    return { kind: isErrorKind(e.kind) ? e.kind : "unknown", message: e.message };
  }
  if (typeof e === "string") return { kind: "unknown", message: e };
  if (e instanceof Error) return { kind: "unknown", message: e.message };
  return { kind: "unknown", message: i18next.t("errors.unknown") };
}
