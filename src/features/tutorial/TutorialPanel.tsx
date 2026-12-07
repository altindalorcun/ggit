import { ChevronDown, ChevronUp, GraduationCap } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import type { Variants } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useTabs } from "../../app/store/tabs";
import { crossFade, spring, useReducedMotionSafe } from "../../design/motion";
import {
  Button,
  DropdownMenu,
  IconButton,
  MenuItem,
  RiskyActionDialog,
} from "../../design/primitives";
import type { PracticeFacts } from "../../ipc/bindings/PracticeFacts";
import { escapeHidden } from "../actions/commandText";
import { leaveTabDiff } from "../commit-detail/diffStore";
import { endTutorial, restartTutorial } from "./launch";
import { missionKey } from "./missionCopy";
import { ExplainView, FinishedView, MissingView, MissionView, NO_FACTS } from "./MissionContent";
import type { CopyValues } from "./MissionContent";
import { checkMission, MISSIONS, terminalEquivalent } from "./missions";
import { Spotlight } from "./Spotlight";
import { keepPractice, nextMission, setCollapsed, showSummary, useTutorial } from "./store";
import { MISSION_TARGETS } from "./targets";
import { usePracticeFacts } from "./usePracticeFacts";
import styles from "./TutorialPanel.module.css";

/** Rises from, and returns to, the bottom-right corner; reduced motion cross-fades. */
const card: Variants = {
  hidden: { opacity: 0, y: 12, scale: 0.97, transition: spring.snappy },
  shown: { opacity: 1, y: 0, scale: 1, transition: spring.default },
};

type Confirm = "end" | "restart";

/**
 * The newest facts about the Practice Repository, kept after the query stops (a finished
 * Tutorial still explains its last Mission with them).
 */
function useLatestFacts(
  facts: PracticeFacts | undefined,
  practiceId: string | null,
): PracticeFacts | undefined {
  const [kept, setKept] = useState<{ id: string; facts: PracticeFacts } | null>(null);
  if (
    facts !== undefined &&
    practiceId !== null &&
    (kept?.facts !== facts || kept.id !== practiceId)
  ) {
    setKept({ id: practiceId, facts });
  }
  return facts ?? (kept !== null && kept.id === practiceId ? kept.facts : undefined);
}

/**
 * The ggit Tutorial: a floating, non-modal card at the bottom right (over the graph, clear
 * of the detail column, above the Command Log), showing the current Mission, its
 * explanation once done, the finished summary or, with the practice folder gone, Start
 * Over. It collapses to a pill, and does so by itself while another tab is in front. It
 * also feeds the Mission engine (`usePracticeFacts`): mount it once, always.
 */
export function TutorialPanel({ right = 0 }: { right?: number }) {
  const { t } = useTranslation();
  const status = useTutorial((s) => s.status);
  const practice = useTutorial((s) => s.practice);
  const mission = useTutorial((s) => s.mission);
  const explaining = useTutorial((s) => s.explaining);
  const context = useTutorial((s) => s.context);
  const collapsed = useTutorial((s) => s.collapsed);
  const practiceTab = useTabs((s) =>
    practice === null ? null : (s.tabs.find((tab) => tab.path === practice.projectDir) ?? null),
  );
  const activeId = useTabs((s) => s.activeId);
  const variants = useReducedMotionSafe(card);
  const facts = useLatestFacts(usePracticeFacts(), practice?.id ?? null);
  // Which confirmation is up; it keeps its words while it animates out.
  const [confirm, setConfirm] = useState<{ which: Confirm; open: boolean }>({
    which: "end",
    open: false,
  });
  const ask = (which: Confirm) => setConfirm({ which, open: true });
  // "Show me" presses for one Mission of one practice; another Mission puts the ring away.
  const [spotlight, setSpotlight] = useState<{ key: string; n: number } | null>(null);
  // Focus moves only when the user expands or collapses the panel themselves.
  const focusNext = useRef<"panel" | "pill" | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLButtonElement>(null);

  const away = practiceTab !== null && activeId !== practiceTab.id;
  const visible =
    practice !== null &&
    (status === "active" || (status === "finished" && (explaining || !collapsed)));
  const pill = visible && (away || collapsed);
  // Mission 1 done in the wrong folder: a repository tab opened that isn't the practice.
  const [wrongFolder, setWrongFolder] = useState<string | null>(null);
  const awaitingInit = status === "active" && mission === 0 && !explaining;
  const practiceId = practice?.id ?? null;
  const practiceDir = practice?.projectDir ?? null;

  useEffect(() => {
    if (!awaitingInit || practiceId === null) return;
    return useTabs.subscribe((s, prev) => {
      const opened = s.tabs.filter((tab) => !prev.tabs.some((p) => p.id === tab.id));
      if (opened.some((tab) => tab.path !== practiceDir)) setWrongFolder(practiceId);
    });
  }, [awaitingInit, practiceId, practiceDir]);

  useEffect(() => {
    if (focusNext.current === "panel" && !pill) panelRef.current?.focus();
    if (focusNext.current === "pill" && pill) pillRef.current?.focus();
    focusNext.current = null;
  });

  if (!visible || practice === null) return null;

  const id = MISSIONS[mission] ?? MISSIONS[0];
  const known = facts ?? NO_FACTS;
  const values: CopyValues = {
    base: escapeHidden(context.baseBranch ?? known.head.branch ?? "main"),
    feature: escapeHidden(context.featureBranch ?? "feature"),
    remote: escapeHidden(known.remoteConfigured ?? "origin"),
  };
  const missing = status === "active" && facts?.exists === false;
  const hint =
    status === "active" && !explaining && facts !== undefined
      ? checkMission(id, facts, context).hint
      : undefined;
  const spotlightKey = `${practice.id}:${mission}`;
  const counter = t("tutorial.counter", { n: mission + 1, total: MISSIONS.length });
  const view = missing
    ? "missing"
    : explaining
      ? "explain"
      : status === "finished"
        ? "finished"
        : "mission";

  function expand() {
    focusNext.current = "panel";
    setCollapsed(false);
  }

  function collapse() {
    focusNext.current = "pill";
    setCollapsed(true);
  }

  function returnToPractice() {
    if (practiceTab === null) return;
    const tabId = practiceTab.id;
    const go = () => {
      useTabs.getState().activate(tabId);
      focusNext.current = "panel";
      setCollapsed(false);
    };
    if (activeId === null) go();
    else leaveTabDiff(activeId, go);
  }

  function next() {
    if (status === "finished") showSummary();
    else nextMission();
  }

  const header = (
    <div className={styles.header}>
      <span className={styles.badge} aria-hidden="true">
        <GraduationCap size={14} strokeWidth={2} />
      </span>
      <p className={styles.eyebrow}>
        {view === "mission" || view === "explain"
          ? t("tutorial.missionOf", { n: mission + 1, total: MISSIONS.length })
          : t("tutorial.label")}
      </p>
      <DropdownMenu label={t("tutorial.options")} className={styles.headerButton}>
        <MenuItem onSelect={() => ask("restart")}>{t("tutorial.startOver")}</MenuItem>
        <MenuItem destructive onSelect={() => ask("end")}>
          {t("tutorial.end")}
        </MenuItem>
      </DropdownMenu>
      {view !== "finished" && (
        <IconButton
          icon={ChevronDown}
          size="sm"
          label={t("tutorial.collapse")}
          aria-expanded={true}
          className={styles.headerButton}
          onClick={collapse}
        />
      )}
    </div>
  );

  let body;
  if (view === "missing") {
    body = <MissingView onStartOver={() => void restartTutorial()} />;
  } else if (view === "explain") {
    body = (
      <ExplainView
        id={id}
        values={values}
        commands={terminalEquivalent(id, known, context, practice)}
        onNext={next}
      />
    );
  } else if (view === "finished") {
    body = <FinishedView onDelete={() => void endTutorial()} onKeep={keepPractice} />;
  } else {
    body = (
      <MissionView
        id={id}
        values={values}
        hint={hint}
        note={awaitingInit && wrongFolder === practice.id ? t("tutorial.wrongFolder") : undefined}
        practice={practice}
        practiceTab={practiceTab}
        onShowMe={() =>
          setSpotlight((s) => ({ key: spotlightKey, n: s?.key === spotlightKey ? s.n + 1 : 1 }))
        }
      />
    );
  }

  return (
    <aside
      role="complementary"
      aria-label={t("tutorial.label")}
      className={styles.layer}
      style={{ right: `calc(var(--space-4) + ${right}px)` }}
    >
      <p role="status" aria-live="polite" className={styles.srOnly}>
        {explaining ? t("tutorial.completed", { title: t(missionKey(id, "title")) }) : ""}
      </p>
      <AnimatePresence initial={false} mode="popLayout">
        {pill ? (
          <motion.div
            key="pill"
            className={styles.pill}
            variants={variants}
            initial="hidden"
            animate="shown"
            exit="hidden"
          >
            {away ? (
              <>
                <span className={styles.pillLabel}>
                  <GraduationCap aria-hidden="true" size={14} strokeWidth={2} />
                  {counter}
                </span>
                <Button size="sm" variant="primary" onClick={returnToPractice}>
                  {t("tutorial.returnToPractice")}
                </Button>
              </>
            ) : (
              <button
                ref={pillRef}
                type="button"
                className={styles.pillButton}
                aria-expanded={false}
                title={t("tutorial.expand")}
                onClick={expand}
              >
                <GraduationCap aria-hidden="true" size={14} strokeWidth={2} />
                {counter}
                <ChevronUp aria-hidden="true" size={14} strokeWidth={2} />
              </button>
            )}
          </motion.div>
        ) : (
          <motion.div
            key="panel"
            ref={panelRef}
            tabIndex={-1}
            className={styles.card}
            variants={variants}
            initial="hidden"
            animate="shown"
            exit="hidden"
          >
            {header}
            {/* Each new state fades in where the last one was: no wait, no movement */}
            <motion.div
              key={`${view}:${mission}`}
              className={styles.body}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1, transition: crossFade }}
            >
              {body}
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
      {spotlight?.key === spotlightKey && view === "mission" && !pill && (
        <Spotlight key={spotlight.n} target={MISSION_TARGETS[id]} />
      )}
      <RiskyActionDialog
        open={confirm.open}
        title={t(`tutorial.confirm.${confirm.which}.title`)}
        consequence={t(`tutorial.confirm.${confirm.which}.consequence`)}
        confirmLabel={confirm.which === "restart" ? t("tutorial.startOver") : t("tutorial.end")}
        cancelLabel={t("common.cancel")}
        onCancel={() => setConfirm((c) => ({ ...c, open: false }))}
        onConfirm={() => {
          setConfirm((c) => ({ ...c, open: false }));
          void (confirm.which === "restart" ? restartTutorial() : endTutorial());
        }}
      />
    </aside>
  );
}
