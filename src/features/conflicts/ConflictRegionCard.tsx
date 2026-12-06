import { Check, ChevronRight } from "lucide-react";
import { motion } from "motion/react";
import type { Variants } from "motion/react";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { spring, useReducedMotionSafe } from "../../design/motion";
import { Button } from "../../design/primitives";
import type { HunkChoice } from "../../ipc/bindings/HunkChoice";
import type { Region } from "../../ipc/bindings/Region";
import styles from "./ConflictView.module.css";

export type ConflictRegion = Extract<Region, { kind: "conflict" }>;

/** A side's lines as shown: line endings dropped, the text's final break not a blank line. */
export function linesOf(text: string): string[] {
  if (text === "") return [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

type SideState = "idle" | "chosen" | "passed";

/**
 * A chosen side lights up quickly, critically damped; the side passed over steps back
 * (still readable). Reduced motion: the same, as a cross-fade.
 */
const sideVariants: Variants = {
  idle: { opacity: 1, transition: spring.snappy },
  chosen: { opacity: 1, transition: spring.snappy },
  passed: { opacity: 0.64, transition: spring.snappy },
};

const highlightVariants: Variants = {
  idle: { opacity: 0, transition: spring.snappy },
  chosen: { opacity: 1, transition: spring.snappy },
  passed: { opacity: 0, transition: spring.snappy },
};

function stateOf(side: "ours" | "theirs", choice: HunkChoice | null): SideState {
  if (choice === null) return "idle";
  return choice === side || choice === "both" ? "chosen" : "passed";
}

function Code({ text }: { text: string }) {
  const { t } = useTranslation();
  const lines = linesOf(text);
  if (lines.length === 0) return <p className={styles.emptySide}>{t("conflicts.emptySide")}</p>;
  return (
    <pre className={styles.code}>
      {lines.map((line, i) => (
        <span key={i} className={styles.codeLine}>
          {line === "" ? " " : line}
        </span>
      ))}
    </pre>
  );
}

function SideColumn({
  side,
  label,
  text,
  state,
}: {
  side: "ours" | "theirs";
  label: string;
  text: string;
  state: SideState;
}) {
  const { t } = useTranslation();
  const variants = useReducedMotionSafe(sideVariants);
  const highlight = useReducedMotionSafe(highlightVariants);
  return (
    <motion.div
      className={styles.side}
      data-side={side}
      data-state={state}
      variants={variants}
      initial={false}
      animate={state}
    >
      <motion.span
        className={styles.highlight}
        aria-hidden="true"
        variants={highlight}
        initial={false}
        animate={state}
      />
      <div className={styles.sideHeader}>
        <span className={styles.sideName}>{t(`conflicts.${side}`)}</span>
        {label !== "" && <span className={styles.sideLabel}>{label}</span>}
        {state === "chosen" && (
          <Check aria-hidden="true" size={14} strokeWidth={2} className={styles.sideCheck} />
        )}
      </div>
      <Code text={text} />
    </motion.div>
  );
}

const CHOICES: readonly { choice: HunkChoice; key: string }[] = [
  { choice: "ours", key: "conflicts.useOurs" },
  { choice: "theirs", key: "conflicts.useTheirs" },
  { choice: "both", key: "conflicts.useBoth" },
];

export interface ConflictRegionCardProps {
  /** 0-based position among the file's conflicts. */
  index: number;
  count: number;
  region: ConflictRegion;
  choice: HunkChoice | null;
  onChoose(choice: HunkChoice): void;
  /** Display labels (escaped) for the two sides. */
  oursLabel: string;
  theirsLabel: string;
}

/**
 * One conflict: Ours and Theirs side by side (stacked in a narrow view), the base folded
 * away when the file has one, and Use Ours / Use Theirs / Use Both as toggle buttons.
 */
export function ConflictRegionCard({
  index,
  count,
  region,
  choice,
  onChoose,
  oursLabel,
  theirsLabel,
}: ConflictRegionCardProps) {
  const { t } = useTranslation();
  const [baseOpen, setBaseOpen] = useState(false);
  const baseId = useId();
  const title = t("conflicts.conflictOf", { index: index + 1, count });

  return (
    <div role="group" aria-label={title} className={styles.card} data-choice={choice ?? undefined}>
      <div className={styles.cardHeader}>
        <span className={styles.cardTitle} aria-hidden="true">
          {title}
        </span>
        <div className={styles.choices}>
          {CHOICES.map(({ choice: value, key }) => (
            <Button
              key={value}
              size="sm"
              variant={choice === value ? "primary" : "secondary"}
              aria-pressed={choice === value}
              onClick={() => onChoose(value)}
            >
              {t(key)}
            </Button>
          ))}
        </div>
      </div>
      <div className={styles.sides}>
        <SideColumn
          side="ours"
          label={oursLabel}
          text={region.ours}
          state={stateOf("ours", choice)}
        />
        <SideColumn
          side="theirs"
          label={theirsLabel}
          text={region.theirs}
          state={stateOf("theirs", choice)}
        />
      </div>
      {region.base !== null && (
        <div className={styles.base}>
          <button
            type="button"
            className={styles.baseToggle}
            aria-expanded={baseOpen}
            aria-controls={baseId}
            onClick={() => setBaseOpen((open) => !open)}
          >
            <ChevronRight
              aria-hidden="true"
              size={14}
              strokeWidth={2}
              className={styles.baseChevron}
            />
            {t("conflicts.base")}
          </button>
          <div id={baseId} hidden={!baseOpen} className={styles.baseBody}>
            {baseOpen && <Code text={region.base} />}
          </div>
        </div>
      )}
    </div>
  );
}
