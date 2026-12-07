import { TriangleAlert } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import type { Variants } from "motion/react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { spring, useReducedMotionSafe } from "../../design/motion";
import { Button } from "../../design/primitives";
import { useGitReady } from "./useGitReady";
import styles from "./GitStatusBanner.module.css";

/** Probing usually settles almost at once: only say so if it takes a moment. */
const CHECKING_DELAY_MS = 200;

// Materializes out of the toolbar edge and returns to it: the same path both ways.
const capsule: Variants = {
  hidden: { opacity: 0, y: -6, scale: 0.98 },
  visible: { opacity: 1, y: 0, scale: 1, transition: spring.default },
  exit: { opacity: 0, y: -6, scale: 0.98, transition: spring.snappy },
};

/** `git version 2.24.1 (Apple Git-1)` → `2.24.1`. */
function versionNumber(raw: string | null): string {
  const rest = (raw ?? "").trim().replace(/^git version\s+/, "");
  return rest.split(/\s+/)[0] ?? "";
}

/**
 * Git readiness in the repository view: "Git was not found" with Retry when git is
 * missing, "Git X is too old" with Retry when it is older than 2.30, a quiet "Checking Git…" while the probe runs, nothing once git is ready.
 */
export function GitStatusBanner() {
  const { t } = useTranslation();
  const { status, version, retry } = useGitReady();
  const variants = useReducedMotionSafe(capsule);
  const [checkingVisible, setCheckingVisible] = useState(false);

  useEffect(() => {
    if (status !== "probing") return;
    const timer = setTimeout(() => setCheckingVisible(true), CHECKING_DELAY_MS);
    return () => {
      clearTimeout(timer);
      setCheckingVisible(false);
    };
  }, [status]);

  let content = null;
  if (status === "missing" || status === "tooOld") {
    content = (
      <motion.div
        key={status}
        role="alert"
        className={styles.banner}
        variants={variants}
        initial="hidden"
        animate="visible"
        exit="exit"
      >
        <TriangleAlert aria-hidden="true" size={16} strokeWidth={2} className={styles.icon} />
        <span className={styles.message}>
          {status === "tooOld"
            ? t("git.tooOld", { version: versionNumber(version) })
            : t("git.missing")}
        </span>
        <Button size="sm" onClick={retry}>
          {t("common.retry")}
        </Button>
      </motion.div>
    );
  } else if (status === "probing" && checkingVisible) {
    content = (
      <motion.div
        key="checking"
        role="status"
        className={styles.checking}
        variants={variants}
        initial="hidden"
        animate="visible"
        exit="exit"
      >
        {t("git.checking")}
      </motion.div>
    );
  }

  return (
    <div className={styles.anchor}>
      <AnimatePresence initial={false}>{content}</AnimatePresence>
    </div>
  );
}
