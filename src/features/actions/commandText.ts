/** Characters that make a shell argument need quoting when shown (display only). */
const NEEDS_QUOTES = /[\s'"\\$`!*?[\]{}()<>|&;#~^]/;

/**
 * Code points that must never reach the screen raw: control characters (C0, DEL, C1)
 * and invisible or direction-changing Unicode (soft hyphen, zero-width characters,
 * marks, bidi embeddings/overrides/isolates, line/paragraph separators, BOM). Shown
 * as-is they could hide or reorder what a command really does.
 */
function isHidden(cp: number): boolean {
  return (
    cp < 0x20 ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0xad ||
    cp === 0x61c ||
    cp === 0x180e ||
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x2028 && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x2069) ||
    cp === 0xfeff
  );
}

const NAMED_ESCAPES: Record<string, string> = { "\n": "\\n", "\t": "\\t", "\r": "\\r" };

/** Bash ANSI-C quoting (`$'…'`): every hidden code point spelled out as an escape. */
function ansiCQuote(arg: string): string {
  let out = "";
  for (const ch of arg) {
    const cp = ch.codePointAt(0) ?? 0;
    if (ch === "\\") out += "\\\\";
    else if (ch === "'") out += "\\'";
    else if (ch in NAMED_ESCAPES) out += NAMED_ESCAPES[ch];
    else if (isHidden(cp) && cp <= 0xff) out += `\\x${cp.toString(16).padStart(2, "0")}`;
    else if (isHidden(cp)) out += `\\u${cp.toString(16).padStart(4, "0")}`;
    else out += ch;
  }
  return `$'${out}'`;
}

/**
 * Quotes one argument for display: `my file` → `'my file'`; an argument with control
 * or invisible characters → `$'a\x1bb'`, so nothing on screen is hidden or reordered.
 */
function quoteArg(arg: string): string {
  if (arg === "") return "''";
  for (const ch of arg) {
    if (isHidden(ch.codePointAt(0) ?? 0)) return ansiCQuote(arg);
  }
  if (!NEEDS_QUOTES.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/**
 * One Command Preview line: `git` plus its arguments. ggit never runs commands through
 * a shell (arguments go to git as a vector); the quoting only makes arguments with
 * spaces, shell metacharacters or hidden characters readable and copy-pasteable.
 */
export function formatCommand(args: readonly string[]): string {
  return ["git", ...args.map(quoteArg)].join(" ");
}

/** Index of the first path argument (after `--`); `args.length` when there are none. */
function pathStart(args: readonly string[]): number {
  const at = args.indexOf("--");
  return at < 0 ? args.length : at + 1;
}

/** The git subcommand (`add`, `clean`, …): the first argument that is not a global option. */
export function subcommand(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    // `-c <name=value>` and `-C <path>` take the next argument as their value.
    if (arg === "-c" || arg === "-C") i++;
    else if (arg === "--") return undefined;
    else if (!arg.startsWith("-")) return arg;
  }
  return undefined;
}

/** How many path arguments (those after `--`) a command carries. */
export function countPaths(args: readonly string[]): number {
  return args.length - pathStart(args);
}

/**
 * Collapsed Command Preview: the command's fixed arguments and only its first `limit`
 * paths, in the same quoted form as the full line.
 */
export function formatCommandHead(args: readonly string[], limit: number): string {
  return formatCommand(args.slice(0, pathStart(args) + limit));
}

/** Every command's full text, one per line: what Copy puts on the clipboard. */
export function formatCommands(commands: readonly { args: readonly string[] }[]): string {
  return commands.map((c) => formatCommand(c.args)).join("\n");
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
