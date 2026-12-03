import { GitMerge, Info } from "lucide-react";
import { AnimatePresence, motion, useIsPresent } from "motion/react";
import type { Variants } from "motion/react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { RepoTab } from "../../app/store/tabs";
import { spring, useReducedMotionSafe } from "../../design/motion";
import type { RepoOperation } from "../../ipc/bindings/RepoOperation";
import { ActionButton } from "../actions/ActionButton";
import type { RepoAction } from "../actions/registry";
import { useRepoActions } from "../actions/useRepoActions";
import { useStatus } from "../changes/useStatus";
import { graphGridId } from "../graph/GraphView";
import { useRefs } from "../repo/useRefs";
import styles from "./MergeBanner.module.css";

/**
 * The banner unfolds downward out of the toolbar's edge and folds back into it: the same
 * path both ways, critically damped. Reduced motion keeps only the cross-fade.
 */
const fold: Variants = {
  closed: { height: 0, opacity: 0, transition: spring.default },
  open: { height: "auto", opacity: 1, transition: spring.default },
};

type Operation = Exclude<RepoOperation, "none">;

/** Reports `el`'s height whenever it changes (every frame while it animates), 0 once gone. */
function useHeightReport(el: HTMLElement | null, onHeightChange?: (height: number) => void) {
  useEffect(() => {
    if (!el || !onHeightChange) return;
    const report = () => onHeightChange(Math.round(el.getBoundingClientRect().height));
    report();
    const observer = new ResizeObserver(report);
    observer.observe(el);
    return () => {
      observer.disconnect();
      onHeightChange(0);
    };
  }, [el, onHeightChange]);
}

/**
 * Merging: the conflicted count, where to resolve them, and Abort Merge. While it folds
 * away it keeps what it last showed, inert.
 */
function MergingContent({ conflicted, abort }: { conflicted: number; abort?: RepoAction }) {
  const { t } = useTranslation();
  const present = useIsPresent();
  return (
    <div className={styles.banner} data-tone="warning" inert={!present}>
      <GitMerge aria-hidden="true" size={16} strokeWidth={1.75} className={styles.icon} />
      <div className={styles.text}>
        <p className={styles.title}>{t("merge.banner.merging", { count: conflicted })}</p>
        <p className={styles.hint}>
          {t(conflicted > 0 ? "merge.banner.mergingHint" : "merge.banner.mergingResolvedHint")}
        </p>
      </div>
      {abort && <ActionButton action={abort} className={styles.action} />}
    </div>
  );
}

/**
 * Any other operation: named. A rebase can be aborted here; the others have no Actions yet
 * (continuing them comes later). While it folds away it keeps what it last showed, inert.
 */
function OtherContent({ operation, abort }: { operation: Operation; abort?: RepoAction }) {
  const { t } = useTranslation();
  const present = useIsPresent();
  return (
    <div className={styles.banner} data-tone="neutral" inert={!present}>
      <Info aria-hidden="true" size={16} strokeWidth={1.75} className={styles.icon} />
      <div className={styles.text}>
        <p className={styles.title}>{t(`merge.banner.${operation}`)}</p>
        <p className={styles.hint}>
          {t(operation === "rebasing" ? "merge.banner.rebasingHint" : "merge.banner.otherHint")}
        </p>
      </div>
      {abort && <ActionButton action={abort} className={styles.action} />}
    </div>
  );
}

export interface MergeBannerProps {
  tab: RepoTab;
  /**
   * The banner's height as it unfolds and folds (0 when gone): the graph insets its rows
   * by it, so the banner never covers the newest commits.
   */
  onHeightChange?(height: number): void;
}

/**
 * "Merge in progress · N conflicted files" under the toolbar while a merge is unfinished,
 * with Abort Merge; a neutral note naming any other operation in progress (rebase, with
 * Abort Rebase; cherry-pick, …). Follows `refs.operation`, so it appears and goes with the refs refresh
 * that follows a write or a change on disk. The count follows the working-copy status,
 * which refreshes when the index changes (files resolved in a terminal).
 *
 * A visually hidden copy of the title is the live region: it stays mounted, so the
 * banner's arrival (and a changed count) is announced, without the hint or the button.
 */
export function MergeBanner({ tab, onHeightChange }: MergeBannerProps) {
  const refs = useRefs(tab.repoId).data;
  const status = useStatus(tab.repoId).data;
  const actions = useRepoActions(tab);
  // The banner, and the button with it, goes as the abort lands: focus goes to the graph.
  const toGraph = (action: RepoAction | undefined): RepoAction | undefined =>
    action && {
      ...action,
      perform: () =>
        action.perform({ returnFocus: () => document.getElementById(graphGridId(tab.id)) }),
    };
  const abort = toGraph(actions.find((a) => a.id === "abortMerge"));
  const abortRebase = toGraph(actions.find((a) => a.id === "abortRebase"));
  const variants = useReducedMotionSafe(fold);
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  useHeightReport(el, onHeightChange);

  const operation = refs?.operation ?? "none";
  const conflicted = status?.conflicted.length ?? refs?.conflictedCount ?? 0;
  const { t } = useTranslation();
  let announced = "";
  if (operation === "merging") announced = t("merge.banner.merging", { count: conflicted });
  else if (operation !== "none") announced = t(`merge.banner.${operation}`);

  return (
    <div className={styles.anchor}>
      <p className={styles.srOnly} role="status" aria-live="polite">
        {announced}
      </p>
      <AnimatePresence initial={false}>
        {operation !== "none" && (
          <motion.div
            key="banner"
            ref={setEl}
            className={styles.fold}
            variants={variants}
            initial="closed"
            animate="open"
            exit="closed"
          >
            {operation === "merging" ? (
              <MergingContent conflicted={conflicted} abort={abort} />
            ) : (
              <OtherContent operation={operation} abort={abortRebase} />
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
