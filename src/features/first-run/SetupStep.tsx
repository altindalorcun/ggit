import { Copy, TriangleAlert, UserRound } from "lucide-react";
import { motion } from "motion/react";
import type { Variants } from "motion/react";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { spring, useReducedMotionSafe } from "../../design/motion";
import { isMac, isWindows } from "../../design/platform";
import { Button, toast } from "../../design/primitives";
import { gitVersionNumber, useGitReady } from "../git/useGitReady";
import { useIdentity, useIdentityDialog } from "./useIdentity";
import styles from "./SetupStep.module.css";

// The same materialize-in as the Git status capsule, settling from just below.
const card: Variants = {
  hidden: { opacity: 0, y: 8, scale: 0.98 },
  visible: { opacity: 1, y: 0, scale: 1, transition: spring.default },
};

function installCommands(): string[] {
  if (isMac()) return ["xcode-select --install", "brew install git"];
  if (isWindows()) return [];
  return ["sudo apt install git"];
}

function CopyableCommand({ command }: { command: string }) {
  const { t } = useTranslation();
  async function copy() {
    try {
      if (!navigator.clipboard) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(command);
      toast(t("common.copied"), { kind: "success" });
    } catch {
      toast(t("detail.copyFailed"), { kind: "error" });
    }
  }
  return (
    <li className={styles.command}>
      <code className={styles.code}>{command}</code>
      <Button
        size="sm"
        variant="ghost"
        aria-label={t("firstRun.setup.copyCommand", { command })}
        onClick={() => void copy()}
      >
        <Copy aria-hidden="true" size={12} strokeWidth={2.25} />
        {t("firstRun.setup.copy")}
      </Button>
    </li>
  );
}

/**
 * The first unmet need on the Welcome Screen, as one card: Git missing or too old (with
 * how to install it, and Retry), then an incomplete identity. Nothing while Git is being
 * probed, or once Git is ready and the identity is complete.
 */
export function SetupStep() {
  const { t } = useTranslation();
  const { status, version, retry } = useGitReady();
  const { identity, complete } = useIdentity();
  const showDialog = useIdentityDialog((s) => s.show);
  const variants = useReducedMotionSafe(card);
  const titleId = useId();

  if (status === "missing" || status === "tooOld") {
    const commands = installCommands();
    const tooOld = status === "tooOld";
    return (
      <motion.section
        key="git"
        className={styles.card}
        aria-labelledby={titleId}
        variants={variants}
        initial="hidden"
        animate="visible"
      >
        <TriangleAlert aria-hidden="true" size={18} strokeWidth={2} className={styles.warn} />
        <div className={styles.body}>
          <h2 id={titleId} className={styles.title}>
            {tooOld
              ? t("firstRun.setup.tooOldTitle", { version: gitVersionNumber(version) })
              : t("firstRun.setup.missingTitle")}
          </h2>
          <p className={styles.text}>
            {t(tooOld ? "firstRun.setup.tooOldBody" : "firstRun.setup.missingBody")}
          </p>
          {commands.length > 0 ? (
            <ul className={styles.commands} aria-label={t("firstRun.setup.commands")}>
              {commands.map((c) => (
                <CopyableCommand key={c} command={c} />
              ))}
            </ul>
          ) : (
            <p className={styles.text}>{t("firstRun.setup.windowsHint")}</p>
          )}
        </div>
        <Button onClick={retry}>{t("common.retry")}</Button>
      </motion.section>
    );
  }

  if (status === "ready" && identity !== undefined && !complete) {
    return (
      <motion.section
        key="identity"
        className={styles.card}
        aria-labelledby={titleId}
        variants={variants}
        initial="hidden"
        animate="visible"
      >
        <UserRound aria-hidden="true" size={18} strokeWidth={1.75} className={styles.accent} />
        <div className={styles.body}>
          <h2 id={titleId} className={styles.title}>
            {t("firstRun.setup.identityTitle")}
          </h2>
          <p className={styles.text}>{t("firstRun.setup.identityBody")}</p>
        </div>
        <Button variant="primary" onClick={() => showDialog()}>
          {t("firstRun.setup.identityAction")}
        </Button>
      </motion.section>
    );
  }

  return null;
}
