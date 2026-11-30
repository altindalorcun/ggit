/** Characters that make a shell argument need quoting when shown (display only). */
const NEEDS_QUOTES = /[\s'"\\$`!*?[\]{}()<>|&;#~^]/;

/** Quotes one argument POSIX-style for display: `my file` → `'my file'`. */
function quoteArg(arg: string): string {
  if (arg === "") return "''";
  if (!NEEDS_QUOTES.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/**
 * One Command Preview line: `git` plus its arguments. ggit never runs commands through
 * a shell (arguments go to git as a vector); the quoting only makes arguments with
 * spaces or shell metacharacters readable and copy-pasteable.
 */
export function formatCommand(args: readonly string[]): string {
  return ["git", ...args.map(quoteArg)].join(" ");
}

/** Write controls, for their tooltips (`Tooltip command`). */
export type WriteCommandKind =
  | "stage"
  | "unstage"
  | "discard"
  | "stageHunk"
  | "unstageHunk"
  | "discardHunk"
  | "commit"
  | "amend";

const COMMANDS: Record<WriteCommandKind, string> = {
  stage: "git add -- <file>",
  unstage: "git restore --staged -- <file>",
  discard: "git restore --worktree -- <file>",
  stageHunk: "git apply --cached -",
  unstageHunk: "git apply --cached --reverse -",
  discardHunk: "git apply --reverse -",
  commit: "git commit --file=-",
  amend: "git commit --amend --file=-",
};

/**
 * The git command a write control runs, as a static display string for its tooltip.
 * The exact command lines (with real paths and flags) are in the Command Preview.
 */
export function describeCommand(kind: WriteCommandKind): string {
  return COMMANDS[kind];
}
