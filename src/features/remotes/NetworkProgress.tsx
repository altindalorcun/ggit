import * as RadixDropdownMenu from "@radix-ui/react-dropdown-menu";
import type { TFunction } from "i18next";
import type { LucideIcon } from "lucide-react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { MenuItem, MenuSeparator, Tooltip } from "../../design/primitives";
import { cancelPlan } from "../../ipc/repo";
import { escapeHidden } from "../actions/commandText";
import type { RepoAction } from "../actions/registry";
import { useNetworkOps } from "./useNetworkOps";
import type { NetworkOp } from "./useNetworkOps";
import styles from "./NetworkProgress.module.css";

/** `45%` (or `%45` in Turkish). */
function formatPercent(percent: number, locale: string): string {
  return new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 }).format(
    percent / 100,
  );
}

/**
 * What a running operation is doing, in one line: git's phase and percentage
 * (`Receiving objects · 45%`), or a free-form `remote:` line as the server sent it. Text
 * from git and the server has its hidden and bidi characters spelled out.
 */
export function progressText(op: NetworkOp, t: TFunction, locale: string): string {
  if (op.cancelling) return t("remotes.progress.cancelling");
  const progress = op.progress;
  if (progress === null) return t("remotes.progress.starting");
  if (progress.phase === "") return escapeHidden(progress.text);
  const phase = escapeHidden(progress.phase);
  return progress.percent === null
    ? phase
    : t("remotes.progress.phase", { phase, percent: formatPercent(progress.percent, locale) });
}

const RADIUS = 6.5;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/**
 * A 16 px ring in place of the Action's icon: filled to `percent` when git reports one,
 * else a short arc going round (a still arc under reduced motion).
 */
function ProgressRing({ percent }: { percent: number | null }) {
  const determinate = percent !== null;
  const shown = determinate ? Math.min(100, Math.max(0, percent)) : 25;
  return (
    <svg
      className={styles.ring}
      data-indeterminate={determinate ? undefined : ""}
      width={16}
      height={16}
      viewBox="0 0 16 16"
      aria-hidden="true"
    >
      <circle className={styles.track} cx={8} cy={8} r={RADIUS} />
      <circle
        className={styles.arc}
        cx={8}
        cy={8}
        r={RADIUS}
        strokeDasharray={CIRCUMFERENCE}
        strokeDashoffset={CIRCUMFERENCE * (1 - shown / 100)}
      />
    </svg>
  );
}

/**
 * A thin bar filled to `percent`, or a short segment sliding along while git reports
 * none (still under reduced motion). Decorative: the line next to it says the same.
 */
export function ProgressBar({ percent }: { percent: number | null }) {
  return (
    <div
      className={styles.bar}
      data-indeterminate={percent === null ? "" : undefined}
      aria-hidden="true"
    >
      <span style={{ width: `${percent ?? 30}%` }} />
    </div>
  );
}

export interface NetworkToolbarActionProps {
  action: RepoAction;
  label: string;
  icon: LucideIcon;
  /** The Action's operation, while it runs in this repository. */
  op: NetworkOp | undefined;
  /** The toolbar's own classes, shared with its other Actions. */
  classes: { button: string; label: string; reason: string };
}

/**
 * A network Action in the toolbar (Pull, Push, Fetch). Idle, it is an ordinary toolbar
 * button. While its operation runs, its icon becomes a progress ring, its description says
 * what git is doing, and pressing it opens a popover with that line and Cancel. The button
 * stays the same element throughout, so focus and an open dialog's return target survive
 * the operation starting and ending.
 */
export function NetworkToolbarAction({
  action,
  label,
  icon: Icon,
  op,
  classes,
}: NetworkToolbarActionProps) {
  const { t, i18n } = useTranslation();
  const [menuOpen, setMenuOpen] = useState(false);
  const statusId = useId();
  const running = op !== undefined;
  const status = op ? progressText(op, t, i18n.language) : "";
  const percent = op?.progress?.percent ?? null;

  function cancel() {
    if (!op || op.cancelling) return;
    useNetworkOps.getState().markCancelling(op.planId);
    const { planId } = op;
    cancelPlan(planId).catch((error: unknown) => {
      // Let Cancel be pressed again.
      console.error("ggit: could not cancel the operation", error);
      useNetworkOps.getState().markCancelling(planId, false);
    });
  }

  // While idle the menu trigger is switched off, but the element stays a plain button:
  // enabled, clickable, with no menu semantics.
  const runningProps = running
    ? {
        "aria-busy": true as const,
        "aria-describedby": statusId,
        "data-progress": percent === null ? "indeterminate" : String(percent),
      }
    : { "aria-haspopup": undefined, "aria-expanded": undefined, "aria-controls": undefined };

  return (
    <RadixDropdownMenu.Root open={running && menuOpen} onOpenChange={setMenuOpen}>
      <Tooltip
        content={
          running ? (
            status
          ) : (
            <>
              {action.description}
              {action.disabledReason && (
                <span className={classes.reason}>{action.disabledReason}</span>
              )}
            </>
          )
        }
        command={running ? undefined : action.command}
        shortcut={running ? undefined : action.shortcut}
      >
        <RadixDropdownMenu.Trigger asChild disabled={!running}>
          <button
            type="button"
            className={classes.button}
            disabled={false}
            data-disabled={undefined}
            aria-disabled={(!running && action.disabled) || undefined}
            onClick={running ? undefined : () => action.perform()}
            {...runningProps}
          >
            {running ? (
              <ProgressRing percent={percent} />
            ) : (
              <Icon aria-hidden="true" size={16} strokeWidth={1.75} />
            )}
            <span className={classes.label}>{label}</span>
            {running && (
              <span id={statusId} hidden>
                {status}
              </span>
            )}
          </button>
        </RadixDropdownMenu.Trigger>
      </Tooltip>
      <RadixDropdownMenu.Portal>
        <RadixDropdownMenu.Content
          className={styles.popover}
          align="center"
          sideOffset={4}
          collisionPadding={8}
        >
          {op && (
            <>
              <div className={styles.status}>
                <p className={styles.title}>{t(`remotes.progress.${op.kind}`)}</p>
                <p className={styles.line} role="status">
                  {status}
                </p>
                <ProgressBar percent={percent} />
              </div>
              <MenuSeparator />
              <MenuItem onSelect={cancel} disabled={op.cancelling}>
                {t(`remotes.cancel.${op.kind}`)}
              </MenuItem>
            </>
          )}
        </RadixDropdownMenu.Content>
      </RadixDropdownMenu.Portal>
    </RadixDropdownMenu.Root>
  );
}
