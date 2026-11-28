import { Clock, CloudDownload, FolderOpen, FolderPlus, GraduationCap } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { motion } from "motion/react";
import type { Variants } from "motion/react";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import markDark from "../../assets/brand/logo-mark-dark.svg";
import markLight from "../../assets/brand/logo-mark.svg";
import { Button } from "../../design/primitives";
import { spring, useReducedMotionSafe } from "../../design/motion";
import styles from "./WelcomeScreen.module.css";

/** A short, critically damped settle on first paint; reduced motion keeps only the fade. */
const enter: Variants = {
  hidden: { opacity: 0, y: 8 },
  shown: { opacity: 1, y: 0, transition: spring.default },
};

interface EntryAction {
  icon: LucideIcon;
  label: string;
  hint: string;
}

/**
 * Shown when no repository is open (GLOSSARY: Welcome Screen). In Phase 0 the
 * entry actions are inert placeholders and the recent list is always empty.
 */
export function WelcomeScreen() {
  const { t } = useTranslation();
  const variants = useReducedMotionSafe(enter);
  const titleId = useId();
  const recentId = useId();
  const tutorialId = useId();

  const actions: EntryAction[] = [
    {
      icon: FolderOpen,
      label: t("welcome.openRepository"),
      hint: t("welcome.openRepositoryHint"),
    },
    {
      icon: CloudDownload,
      label: t("welcome.cloneRepository"),
      hint: t("welcome.cloneRepositoryHint"),
    },
    {
      icon: FolderPlus,
      label: t("welcome.newRepository"),
      hint: t("welcome.newRepositoryHint"),
    },
  ];

  return (
    <motion.div className={styles.welcome} variants={variants} initial="hidden" animate="shown">
      <div className={styles.hero}>
        <img className={styles.markLight} src={markLight} alt="" width={56} height={56} />
        <img className={styles.markDark} src={markDark} alt="" width={56} height={56} />
        <h1 id={titleId} className={styles.title}>
          {t("welcome.title")}
        </h1>
        <p className={styles.subtitle}>{t("welcome.subtitle")}</p>
      </div>

      <ul className={styles.actions} aria-label={t("welcome.actions")}>
        {actions.map(({ icon: Icon, label, hint }) => (
          <li key={label}>
            <button type="button" className={styles.action}>
              <span className={styles.actionIcon} aria-hidden="true">
                <Icon size={18} strokeWidth={1.75} />
              </span>
              <span className={styles.actionLabel}>{label}</span>
              <span className={styles.actionHint}>{hint}</span>
            </button>
          </li>
        ))}
      </ul>

      <div className={styles.lower}>
        <section className={styles.recent} aria-labelledby={recentId}>
          <h2 id={recentId} className={styles.sectionTitle}>
            {t("welcome.recent")}
          </h2>
          <div className={styles.recentEmpty}>
            <Clock aria-hidden="true" size={18} strokeWidth={1.5} />
            <p>{t("welcome.noRecent")}</p>
          </div>
        </section>

        <section className={styles.tutorial} aria-labelledby={tutorialId}>
          <span className={styles.tutorialIcon} aria-hidden="true">
            <GraduationCap size={20} strokeWidth={1.75} />
          </span>
          <h2 id={tutorialId} className={styles.tutorialTitle}>
            {t("welcome.tutorialTitle")}
          </h2>
          <p className={styles.tutorialBody}>{t("welcome.tutorialBody")}</p>
          <Button variant="primary" className={styles.tutorialButton}>
            {t("welcome.startTutorial")}
          </Button>
        </section>
      </div>
    </motion.div>
  );
}
