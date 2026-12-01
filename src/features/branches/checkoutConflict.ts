import type { TFunction } from "i18next";
import { toast } from "../../design/primitives";
import type { IpcError } from "../../ipc/errors";
import { escapeHidden } from "../actions/commandText";

/** Most files the toast names; the rest are counted. */
const MAX_NAMED_FILES = 5;

/** The line git puts before the files a checkout (or merge) would overwrite. */
const LIST_START = /would be overwritten by (checkout|merge):$/;

/**
 * The paths git named in a refused checkout: the tab-indented lines after each
 * "… would be overwritten by checkout:" line, up to the next line that isn't one
 * ("Please commit your changes…", or "Please move or remove them…" for untracked files).
 */
export function overwrittenFiles(stderr: string): string[] {
  const files: string[] = [];
  let listing = false;
  for (const line of stderr.split(/\r?\n/)) {
    if (LIST_START.test(line)) listing = true;
    else if (listing && line.startsWith("\t")) files.push(line.slice(1));
    else listing = false;
  }
  return files;
}

/** git's output for Details: hidden characters spelled out, line breaks and tabs kept. */
export function displayOutput(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.split("\t").map(escapeHidden).join("\t"))
    .join("\n");
}

/**
 * The error toast for a checkout git refused because it would overwrite local changes:
 * the files git named (hidden characters spelled out), what to do, git's own words under
 * Details, and a "Stash changes" action.
 */
export function toastCheckoutConflict(error: IpcError, t: TFunction, openStash: () => void): void {
  const files = overwrittenFiles(error.message);
  const named = files.slice(0, MAX_NAMED_FILES).map(escapeHidden).join(", ");
  const rest = files.length - MAX_NAMED_FILES;
  const list = rest > 0 ? t("gitAction.andMoreFiles", { files: named, count: rest }) : named;
  const what =
    files.length > 0
      ? t("branches.checkoutConflict.files", { files: list })
      : t("branches.checkoutConflict.noFiles");
  toast(`${what} ${t("branches.checkoutConflict.hint")}`, {
    kind: "error",
    details:
      error.message.trim() === ""
        ? undefined
        : { label: t("gitAction.details"), text: displayOutput(error.message) },
    action: { label: t("branches.checkoutConflict.stash"), onClick: openStash },
  });
}
