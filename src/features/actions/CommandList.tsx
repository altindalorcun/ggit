import { ChevronRight, Copy } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "../../design/primitives";
import type { CommandView } from "../../ipc/bindings/CommandView";
import {
  countPaths,
  formatCommand,
  formatCommandHead,
  formatCommands,
  subcommand,
} from "./commandText";
import styles from "./CommandList.module.css";

/** More commands than this, or more paths in one command, collapses the list. */
const COLLAPSE_COMMANDS = 3;
const COLLAPSE_PATHS = 50;

/**
 * The commands a collapsed list shows: the first one, and the first `git clean` too
 * (a discard that deletes files never hides that it does).
 */
function collapsedCommands(commands: readonly CommandView[]): CommandView[] {
  const shown = commands.slice(0, 1);
  const clean = commands.find((c) => subcommand(c.args) === "clean");
  if (clean !== undefined && !shown.includes(clean)) shown.push(clean);
  return shown;
}

export interface CommandListProps {
  commands: readonly CommandView[];
}

/**
 * The exact `git …` lines a write runs, one per line in monospace, with what is piped to
 * git's stdin folded away underneath. A long plan collapses to its first command (plus
 * its first `git clean`) with their first paths, a count of the rest, and Copy for the
 * full text.
 */
export function CommandList({ commands }: CommandListProps) {
  const { t } = useTranslation();
  const collapsed =
    commands.length > COLLAPSE_COMMANDS ||
    commands.some((c) => countPaths(c.args) > COLLAPSE_PATHS);
  const shown = collapsed ? collapsedCommands(commands) : commands;
  const hiddenPaths = collapsed
    ? commands.reduce((sum, c) => sum + countPaths(c.args), 0) -
      shown.reduce((sum, c) => sum + Math.min(countPaths(c.args), COLLAPSE_PATHS), 0)
    : 0;

  return (
    <>
      <ol className={styles.commands} aria-label={t("gitAction.commands")}>
        {shown.map((command, i) => (
          <li key={i} className={styles.command}>
            <code className={styles.line}>
              {collapsed
                ? formatCommandHead(command.args, COLLAPSE_PATHS)
                : formatCommand(command.args)}
            </code>
            {command.stdinPreview !== null && (
              <details className={styles.stdin}>
                <summary className={styles.stdinSummary}>
                  <ChevronRight
                    aria-hidden="true"
                    size={12}
                    strokeWidth={2.25}
                    className={styles.chevron}
                  />
                  {t("gitAction.stdin")}
                </summary>
                <pre className={styles.stdinText}>{command.stdinPreview}</pre>
              </details>
            )}
          </li>
        ))}
      </ol>
      {collapsed && (
        <div className={styles.more}>
          <span>
            {commands.length > 1
              ? t("gitAction.morePathsInCommands", {
                  count: hiddenPaths,
                  commands: commands.length,
                })
              : t("gitAction.morePaths", { count: hiddenPaths })}
          </span>
          <Button
            variant="ghost"
            onClick={() => {
              void navigator.clipboard.writeText(formatCommands(commands));
            }}
          >
            <Copy aria-hidden="true" size={12} strokeWidth={2.25} />
            {t("gitAction.copyAll")}
          </Button>
        </div>
      )}
    </>
  );
}
