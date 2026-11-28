export interface StashLabel {
  /** Branch the stash was made on, when the reflog message names it. */
  branch: string | null;
  message: string;
}

const NAMED = /^On ([^:]+): ([\s\S]*)$/;
// `git stash` without a message records the HEAD commit: "WIP on <branch>: <sha> <subject>".
const WIP = /^WIP on ([^:]+): (?:[0-9a-f]{7,40} )?([\s\S]*)$/;

/** Splits a stash's raw reflog message into the branch and the message to display. */
export function parseStashMessage(raw: string): StashLabel {
  const match = NAMED.exec(raw) ?? WIP.exec(raw);
  if (!match?.[1]) return { branch: null, message: raw };
  return { branch: match[1], message: match[2] ?? "" };
}
