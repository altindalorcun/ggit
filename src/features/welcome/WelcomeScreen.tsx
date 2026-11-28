import { Clock, CloudDownload, FolderOpen, FolderPlus, GraduationCap, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { motion } from "motion/react";
import type { Variants } from "motion/react";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import markDark from "../../assets/brand/logo-mark-dark.svg";
import markLight from "../../assets/brand/logo-mark.svg";
import { Button, IconButton, Tooltip } from "../../design/primitives";
import { spring, useReducedMotionSafe } from "../../design/motion";
import { useRecentRepos } from "../repo/recent";
import { useOpenRepository } from "../repo/useOpenRepository";
import { WELCOME_FIRST_ACTION_ID } from "./ids";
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
  /** Inert until a later phase: announced as disabled but still focusable. */
  soon?: boolean;
  onClick?: () => void;
}

/**
 * Shown when no repository is open (GLOSSARY: Welcome Screen). Open Repository and the
 * recent list work; Clone and New are inert until Phase 4.
 */
export function WelcomeScreen() {
  const { t } = useTranslation();
  const variants = useReducedMotionSafe(enter);
  const titleId = useId();
  const recentId = useId();
  const tutorialId = useId();
  const openRepository = useOpenRepository();
  const recent = useRecentRepos((s) => s.items);
  const removeRecent = useRecentRepos((s) => s.remove);

  const actions: EntryAction[] = [
    {
      icon: FolderOpen,
      label: t("welcome.openRepository"),
      hint: t("welcome.openRepositoryHint"),
      onClick: () => void openRepository(),
    },
    {
      icon: CloudDownload,
      label: t("welcome.cloneRepository"),
      hint: t("welcome.cloneRepositoryHint"),
      soon: true,
    },
    {
      icon: FolderPlus,
      label: t("welcome.newRepository"),
      hint: t("welcome.newRepositoryHint"),
      soon: true,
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
        {actions.map(({ icon: Icon, label, hint, soon, onClick }, index) => {
          const button = (
            <button
              type="button"
              id={index === 0 ? WELCOME_FIRST_ACTION_ID : undefined}
              className={styles.action}
              aria-disabled={soon || undefined}
              onClick={soon ? undefined : onClick}
            >
              <span className={styles.actionIcon} aria-hidden="true">
                <Icon size={18} strokeWidth={1.75} />
              </span>
              <span className={styles.actionLabel}>{label}</span>
              <span className={styles.actionHint}>{hint}</span>
            </button>
          );
          return (
            <li key={label}>
              {soon ? <Tooltip content={t("welcome.comingSoon")}>{button}</Tooltip> : button}
            </li>
          );
        })}
      </ul>

      <div className={styles.lower}>
        <section className={styles.recent} aria-labelledby={recentId}>
          <h2 id={recentId} className={styles.sectionTitle}>
            {t("welcome.recent")}
          </h2>
          {recent.length === 0 ? (
            <div className={styles.recentEmpty}>
              <Clock aria-hidden="true" size={18} strokeWidth={1.5} />
              <p>{t("welcome.noRecent")}</p>
            </div>
          ) : (
            <ul className={styles.recentList} aria-labelledby={recentId}>
              {recent.map((item) => (
                <li key={item.path} className={styles.recentItem}>
                  <button
                    type="button"
                    className={styles.recentOpen}
                    title={item.path}
                    onClick={() => void openRepository(item.path)}
                  >
                    <span className={styles.recentName}>{item.name}</span>
                    <span className={styles.recentPath}>{item.path}</span>
                  </button>
                  <IconButton
                    icon={X}
                    size="sm"
                    label={t("welcome.removeRecent", { name: item.name })}
                    onClick={() => removeRecent(item.path)}
                  />
                </li>
              ))}
            </ul>
          )}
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
