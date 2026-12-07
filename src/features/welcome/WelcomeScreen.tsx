import {
  Clock,
  CloudDownload,
  FolderOpen,
  FolderPlus,
  GraduationCap,
  Settings,
  X,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { motion } from "motion/react";
import type { Variants } from "motion/react";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import markDark from "../../assets/brand/logo-mark-dark.svg";
import markLight from "../../assets/brand/logo-mark.svg";
import { SHORTCUTS } from "../../app/shortcuts";
import { isMac } from "../../design/platform";
import { Button, IconButton } from "../../design/primitives";
import { spring, useReducedMotionSafe } from "../../design/motion";
import { useSettingsDialog } from "../settings/useSettingsDialog";
import { SetupStep } from "../first-run/SetupStep";
import { useRecentRepos } from "../repo/recent";
import { useOpenRepository } from "../repo/useOpenRepository";
import { WELCOME_FIRST_ACTION_ID } from "./ids";
import { useRepoDialogs } from "./repoDialogs";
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
  onClick: () => void;
}

/**
 * Shown when no repository is open, and in the New Tab (GLOSSARY: Welcome Screen): Open,
 * Clone and New Repository, and the recent list.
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
  const openDialog = useRepoDialogs((s) => s.open);
  const showSettings = useSettingsDialog((s) => s.show);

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
      onClick: () => openDialog("clone"),
    },
    {
      icon: FolderPlus,
      label: t("welcome.newRepository"),
      hint: t("welcome.newRepositoryHint"),
      onClick: () => openDialog("init"),
    },
  ];

  return (
    <motion.div className={styles.welcome} variants={variants} initial="hidden" animate="shown">
      <IconButton
        icon={Settings}
        className={styles.settings}
        label={t("settings.open")}
        shortcut={isMac() ? undefined : SHORTCUTS.settings}
        onClick={showSettings}
      />
      <div className={styles.hero}>
        <img className={styles.markLight} src={markLight} alt="" width={56} height={56} />
        <img className={styles.markDark} src={markDark} alt="" width={56} height={56} />
        <h1 id={titleId} className={styles.title}>
          {t("welcome.title")}
        </h1>
        <p className={styles.subtitle}>{t("welcome.subtitle")}</p>
      </div>

      <SetupStep />

      <ul className={styles.actions} aria-label={t("welcome.actions")}>
        {actions.map(({ icon: Icon, label, hint, onClick }, index) => (
          <li key={label}>
            <button
              type="button"
              id={index === 0 ? WELCOME_FIRST_ACTION_ID : undefined}
              className={styles.action}
              onClick={onClick}
            >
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
