import { GitMerge, Info } from "lucide-react";
import { AnimatePresence, motion, useIsPresent } from "motion/react";
import type { Variants } from "motion/react";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { FocusEvent, RefObject } from "react";
import { useTranslation } from "react-i18next";
import type { RepoTab } from "../../app/store/tabs";
import { spring, useReducedMotionSafe } from "../../design/motion";
import type { RefsSnapshot } from "../../ipc/bindings/RefsSnapshot";
import type { RepoOperation } from "../../ipc/bindings/RepoOperation";
import { ActionButton } from "../actions/ActionButton";
import type { RepoAction } from "../actions/registry";
import { useRepoActions } from "../actions/useRepoActions";
import { useStatus } from "../changes/useStatus";
import { BANNER_LIVE_INSET, graphGridId } from "../graph/GraphView";
import { useRefs } from "../repo/useRefs";
import { tutorialTarget, TUTORIAL_TARGETS } from "../tutorial/targets";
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

/** Whether `el` can take focus: still in the page and not in an inert (departing) subtree. */
const focusable = (el: Element | null | undefined): el is HTMLElement =>
  el instanceof HTMLElement && el.isConnected && el.closest("[inert]") === null;

/**
 * Publishes `el`'s height without rendering anything: the in-flight height goes to
 * `insetHost` as a CSS custom property on every frame (the graph's rows follow it with a
 * transform), and `onHeightChange` hears only the settled heights: when an animation
 * finishes, or when the height changes with none running (text wrapping, a new hint).
 * Returns `settle` and the animation's `started`/`opened` handlers.
 */
function useBannerInset(
  el: HTMLElement | null,
  insetHost?: RefObject<HTMLElement | null>,
  onHeightChange?: (height: number) => void,
) {
  const settled = useRef(0);
  const latest = useRef(onHeightChange);
  useEffect(() => {
    latest.current = onHeightChange;
  });

  const settle = (height: number) => {
    insetHost?.current?.style.setProperty(BANNER_LIVE_INSET, `${height}px`);
    if (settled.current === height) return;
    settled.current = height;
    latest.current?.(height);
  };
  const settleRef = useRef(settle);
  const elRef = useRef(el);
  /** Whether an unfold or fold is running: until it ends, heights are in flight. */
  const animating = useRef(false);
  useEffect(() => {
    settleRef.current = settle;
    elRef.current = el;
  });

  useEffect(() => {
    if (!el) return;
    const host = insetHost?.current;
    const measure = () => Math.round(el.getBoundingClientRect().height);
    const live = () => host?.style.setProperty(BANNER_LIVE_INSET, `${measure()}px`);
    live();
    // Mounted already open (no animation to wait for): that is the settled height.
    animating.current = measure() === 0;
    if (!animating.current) settleRef.current(measure());
    const observer = new ResizeObserver(() => {
      live();
      const height = measure();
      if (!animating.current && height > 0) settleRef.current(height);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [el, insetHost]);

  useEffect(
    () => () => {
      insetHost?.current?.style.removeProperty(BANNER_LIVE_INSET);
      if (settled.current !== 0) {
        settled.current = 0;
        latest.current?.(0);
      }
    },
    [insetHost],
  );

  const started = () => {
    animating.current = true;
  };
  const opened = () => {
    animating.current = false;
    const height = Math.round(elRef.current?.getBoundingClientRect().height ?? 0);
    if (height > 0) settle(height);
  };
  const closed = () => {
    animating.current = false;
    settle(0);
  };
  return { started, opened, closed };
}

/** Abort, then the primary Action on the trailing edge (Commit Merge, Continue Rebase). */
function Actions({ abort, primary }: { abort?: RepoAction; primary?: RepoAction }) {
  return (
    <>
      {abort && <ActionButton action={abort} className={styles.action} />}
      {primary && <ActionButton action={primary} variant="primary" className={styles.action} />}
    </>
  );
}

/**
 * Merging: the conflicted count, what to do next, Abort Merge, and once nothing is left
 * conflicted, Commit Merge (which leads to the composer). While it folds away it keeps what
 * it last showed, inert.
 */
function MergingContent({
  conflicted,
  abort,
  commit,
}: {
  conflicted: number;
  abort?: RepoAction;
  commit?: RepoAction;
}) {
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
      <Actions abort={abort} primary={conflicted === 0 ? commit : undefined} />
    </div>
  );
}

/**
 * Any other operation: named. A rebase can be continued (once its conflicts are resolved;
 * until then Continue Rebase says why it waits) or aborted here; the others have no
 * Actions. While it folds away it keeps what it last showed, inert.
 */
function OtherContent({
  operation,
  conflicted,
  abort,
  next,
}: {
  operation: Operation;
  conflicted: number;
  abort?: RepoAction;
  next?: RepoAction;
}) {
  const { t } = useTranslation();
  const present = useIsPresent();
  let hint = "merge.banner.otherHint";
  if (operation === "rebasing") {
    hint = conflicted > 0 ? "merge.banner.rebasingHint" : "merge.banner.rebasingResolvedHint";
  }
  return (
    <div className={styles.banner} data-tone="neutral" inert={!present}>
      <Info aria-hidden="true" size={16} strokeWidth={1.75} className={styles.icon} />
      <div className={styles.text}>
        <p className={styles.title}>{t(`merge.banner.${operation}`)}</p>
        <p className={styles.hint}>{t(hint)}</p>
      </div>
      <Actions abort={abort} primary={next} />
    </div>
  );
}

export interface MergeBannerProps {
  tab: RepoTab;
  /**
   * The banner's settled height: its natural height once it has unfolded, 0 once it has
   * folded away. The graph insets its rows by it, so the banner never covers the newest
   * commits. Never called per frame.
   */
  onHeightChange?(height: number): void;
  /**
   * Where the in-flight height is written (`--banner-live-inset`, px) while the banner
   * unfolds and folds, so a consumer can follow it without a React render.
   */
  insetHost?: RefObject<HTMLElement | null>;
}

/**
 * "Merge in progress · N conflicted files" under the toolbar while a merge is unfinished,
 * with Abort Merge, and Commit Merge once no file is conflicted; a neutral note naming any
 * other operation in progress (rebase, with Continue Rebase and Abort Rebase; cherry-pick,
 * …). Follows `refs.operation`, so it appears and goes with the refs refresh
 * that follows a write or a change on disk. The count follows the working-copy status,
 * which refreshes when the index changes (files resolved in a terminal).
 *
 * A visually hidden copy of the title is the live region: it stays mounted, so the
 * banner's arrival (and a changed count) is announced, without the hint or the button.
 *
 * Focus never drops to the page when the banner goes with a button in it: a dialog that
 * ran Abort or Continue Rebase gives focus to the graph once the banner is gone (to
 * Continue Rebase while the rebase goes on), and a banner that folds away while it holds
 * focus (Continue Rebase with no dialog, or the operation ended in a terminal) hands it to
 * the graph. The order the dialog's close and the banner's departure come in doesn't
 * matter: focus handed back to the departing (inert) banner, or left on the page once it
 * has folded away, moves on to the graph too.
 */
export function MergeBanner({ tab, onHeightChange, insetHost }: MergeBannerProps) {
  const refs = useRefs(tab.repoId).data;
  const status = useStatus(tab.repoId).data;
  const actions = useRepoActions(tab);
  const operation = refs?.operation ?? "none";
  const anchorRef = useRef<HTMLDivElement>(null);
  const client = useQueryClient();
  const bannerId = `merge-banner-${tab.id}`;
  const graph = () => document.getElementById(graphGridId(tab.id));
  const withFocus = (
    action: RepoAction | undefined,
    returnFocus: () => HTMLElement | null,
  ): RepoAction | undefined =>
    action && { ...action, perform: () => action.perform({ returnFocus }) };
  // The banner, and the button with it, goes as the abort lands: focus goes to the graph.
  const abort = withFocus(
    actions.find((a) => a.id === "abortMerge"),
    graph,
  );
  const abortRebase = withFocus(
    actions.find((a) => a.id === "abortRebase"),
    graph,
  );
  const commitMerge = actions.find((a) => a.id === "commitMerge");
  // A finished rebase takes the banner with it; one that stopped again keeps the button.
  // Asked once the write's refresh has settled: the refs then say which. Whatever the
  // order things settle in, a button that is gone or departing (inert) never gets it.
  const continueRebase = withFocus(
    actions.find((a) => a.id === "continueRebase"),
    () => {
      const now = client.getQueryData<RefsSnapshot>(["refs", tab.repoId]);
      const button =
        now?.operation === "rebasing"
          ? document
              .getElementById(bannerId)
              ?.querySelector<HTMLElement>('[data-action="continueRebase"]')
          : null;
      return focusable(button) ? button : graph();
    },
  );
  const variants = useReducedMotionSafe(fold);
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const inset = useBannerInset(el, insetHost, onHeightChange);

  // Whether focus is in the banner: set as it enters, cleared only when it moves elsewhere
  // (a control that goes away or turns inert takes focus nowhere, which still counts).
  const focusInside = useRef(false);
  // Whether the banner's focus is still owed back: focus is in it, or went from it to a
  // dialog (Command Preview) that may hand it back once the banner has gone.
  const owed = useRef(false);
  const onBannerBlur = (e: FocusEvent<HTMLDivElement>) => {
    const next = e.relatedTarget;
    if (next instanceof Node && !e.currentTarget.contains(next)) {
      focusInside.current = false;
      const toDialog =
        next instanceof Element && next.closest('[role="dialog"], [role="alertdialog"]');
      if (!toDialog) owed.current = false;
    }
  };
  useEffect(() => {
    if (operation !== "none" || !focusInside.current) return;
    focusInside.current = false;
    const active = document.activeElement;
    const lost = active === null || active === document.body || anchorRef.current?.contains(active);
    if (lost) graph()?.focus();
    // Only the operation ending moves focus.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [operation]);

  /** Focus that is nowhere (the page) or in the departing banner goes to the graph. */
  const rescueFocus = () => {
    const active = document.activeElement;
    const lost = active === null || active === document.body || anchorRef.current?.contains(active);
    if (lost) graph()?.focus();
  };
  const onExitComplete = () => {
    inset.closed();
    if (owed.current) rescueFocus();
    owed.current = false;
  };

  const conflicted = status?.conflicted.length ?? refs?.conflictedCount ?? 0;
  const { t } = useTranslation();
  let announced = "";
  if (operation === "merging") announced = t("merge.banner.merging", { count: conflicted });
  else if (operation !== "none") announced = t(`merge.banner.${operation}`);

  return (
    <div
      ref={anchorRef}
      id={bannerId}
      className={styles.anchor}
      onFocus={() => {
        // The banner is gone (folding away, inert): a dialog that closes after it may still
        // hand focus back to its button. It goes on to the graph instead.
        if (operation === "none") rescueFocus();
        else {
          focusInside.current = true;
          owed.current = true;
        }
      }}
      onBlur={onBannerBlur}
    >
      <p className={styles.srOnly} role="status" aria-live="polite">
        {announced}
      </p>
      {/* Once the banner has folded away, focus left behind on its button is on the page. */}
      <AnimatePresence initial={false} onExitComplete={onExitComplete}>
        {operation !== "none" && (
          <motion.div
            key="banner"
            ref={setEl}
            className={styles.fold}
            {...tutorialTarget(TUTORIAL_TARGETS.mergeBanner)}
            variants={variants}
            initial="closed"
            animate="open"
            exit="closed"
            onAnimationStart={inset.started}
            onAnimationComplete={(definition) => {
              if (definition === "open") inset.opened();
            }}
          >
            {operation === "merging" ? (
              <MergingContent conflicted={conflicted} abort={abort} commit={commitMerge} />
            ) : (
              <OtherContent
                operation={operation}
                conflicted={conflicted}
                abort={abortRebase}
                next={continueRebase}
              />
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
