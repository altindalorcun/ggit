import { useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useTabs } from "../../app/store/tabs";
import { Button, Dialog, TextField } from "../../design/primitives";
import { applyLanguage } from "../../i18n";
import { escapeHidden } from "../actions/commandText";
import { pickDirectory } from "../../ipc/repo";
import { useMergetoolConfig } from "../conflicts/useMergetoolConfig";
import { useIdentity, useIdentityDialog } from "../first-run/useIdentity";
import { osLocale, applyTheme } from "./appearance";
import styles from "./SettingsDialog.module.css";
import { GUI_MERGETOOLS, MAX_EDITOR_COMMAND, useSettings } from "./store";
import type { LanguageSetting, MergetoolSetting, ThemeSetting } from "./store";
import { useSettingsDialog } from "./useSettingsDialog";

interface SegmentedProps<T extends string> {
  label: string;
  value: T;
  options: readonly { value: T; label: string }[];
  onChange(value: T): void;
}

/** A radiogroup shown as a segmented control; arrow keys move within it, as native radios do. */
function Segmented<T extends string>({ label, value, options, onChange }: SegmentedProps<T>) {
  const name = useId();
  return (
    <div role="radiogroup" aria-label={label} className={styles.segmented}>
      {options.map((option) => (
        <label key={option.value} className={styles.segment}>
          <input
            type="radio"
            name={name}
            value={option.value}
            checked={option.value === value}
            onChange={() => onChange(option.value)}
          />
          {option.label}
        </label>
      ))}
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className={styles.section} aria-label={title}>
      <h3 className={styles.heading}>{title}</h3>
      {children}
    </section>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={styles.row}>
      <span className={styles.label}>{label}</span>
      <div className={styles.control}>{children}</div>
    </div>
  );
}

export interface SettingsDialogProps {
  open: boolean;
  onClose(): void;
}

/**
 * Settings: one sheet. Every change applies at once and is saved (no Save button), as
 * macOS preferences do.
 */
export function SettingsDialog({ open, onClose }: SettingsDialogProps) {
  const { t } = useTranslation();
  const settings = useSettings();
  const { identity } = useIdentity();
  const repoId = useTabs((s) => s.tabs.find((tab) => tab.id === s.activeId)?.repoId ?? null);
  const configured = useMergetoolConfig(repoId).data?.tool ?? null;
  const chooseRef = useRef<HTMLButtonElement>(null);
  const editorId = useId();
  const editorHintId = useId();
  const mergetoolId = useId();
  const [pickFailed, setPickFailed] = useState(false);

  const identityText = [identity?.name, identity?.email ? `<${identity.email}>` : null]
    .filter((part): part is string => !!part)
    .join(" ");

  function changeLanguage(language: LanguageSetting) {
    settings.setLanguage(language);
    // At once: this dialog's own copy changes with it.
    void osLocale().then((os) => applyLanguage(language, os));
  }

  function changeTheme(theme: ThemeSetting) {
    settings.setTheme(theme);
    applyTheme(theme);
  }

  async function chooseFolder() {
    setPickFailed(false);
    try {
      const picked = await pickDirectory();
      if (picked) settings.setCloneDirectory(picked);
    } catch (e) {
      console.error("ggit: could not show the folder picker", e);
      setPickFailed(true);
    }
  }

  const mergetoolOptions: readonly MergetoolSetting[] = ["gitConfig", ...GUI_MERGETOOLS];

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={t("settings.title")}
      size="wide"
      actions={<Button onClick={onClose}>{t("settings.done")}</Button>}
    >
      <div className={styles.sections}>
        <Section title={t("settings.general.title")}>
          <Row label={t("settings.language.label")}>
            <Segmented
              label={t("settings.language.label")}
              value={settings.language}
              onChange={changeLanguage}
              options={[
                { value: "system", label: t("settings.system") },
                { value: "en", label: "English" },
                { value: "tr", label: "Türkçe" },
              ]}
            />
          </Row>
          <Row label={t("settings.theme.label")}>
            <Segmented
              label={t("settings.theme.label")}
              value={settings.theme}
              onChange={changeTheme}
              options={[
                { value: "system", label: t("settings.system") },
                { value: "light", label: t("settings.theme.light") },
                { value: "dark", label: t("settings.theme.dark") },
              ]}
            />
          </Row>
        </Section>

        <Section title={t("settings.git.title")}>
          <Row label={t("settings.identity.label")}>
            <span className={styles.value} data-empty={identityText === "" ? "" : undefined}>
              {identityText === "" ? t("settings.identity.notSet") : escapeHidden(identityText)}
            </span>
            <Button size="sm" onClick={() => useIdentityDialog.getState().show()}>
              {t("settings.identity.edit")}
            </Button>
          </Row>
          <Row label={t("settings.commandPreview.label")}>
            <label className={styles.check}>
              <input
                type="checkbox"
                checked={settings.showCommandPreview}
                onChange={(e) => settings.setShowCommandPreview(e.target.checked)}
              />
              <span>{t("settings.commandPreview.toggle")}</span>
            </label>
          </Row>
          <Row label={t("settings.mergetool.label")}>
            <select
              id={mergetoolId}
              aria-label={t("settings.mergetool.label")}
              className={styles.select}
              value={settings.mergetool}
              onChange={(e) => {
                const next = mergetoolOptions.find((o) => o === e.target.value);
                if (next) settings.setMergetool(next);
              }}
            >
              {mergetoolOptions.map((option) => (
                <option key={option} value={option}>
                  {option === "gitConfig"
                    ? configured
                      ? t("settings.mergetool.gitConfigCurrent", { tool: escapeHidden(configured) })
                      : t("settings.mergetool.gitConfig")
                    : option}
                </option>
              ))}
            </select>
          </Row>
        </Section>

        <Section title={t("settings.folders.title")}>
          <div className={`${styles.row} ${styles.stack}`}>
            <TextField
              label={t("settings.editor.label")}
              value={settings.editorCommand}
              onChange={settings.setEditorCommand}
              /* An example editor command, not UI copy: stays untranslated. */
              placeholder="code"
              maxLength={MAX_EDITOR_COMMAND}
              aria-describedby={editorHintId}
              id={editorId}
            />
            <p id={editorHintId} className={styles.hint}>
              {t("settings.editor.hint")}
            </p>
          </div>
          <Row label={t("settings.cloneFolder.label")}>
            <span
              className={styles.value}
              title={settings.cloneDirectory ?? undefined}
              data-empty={settings.cloneDirectory === null ? "" : undefined}
            >
              {settings.cloneDirectory === null
                ? t("welcome.folder.none")
                : escapeHidden(settings.cloneDirectory)}
            </span>
            <Button ref={chooseRef} size="sm" onClick={() => void chooseFolder()}>
              {t("welcome.folder.choose")}
            </Button>
            <Button
              size="sm"
              disabled={settings.cloneDirectory === null}
              onClick={() => {
                settings.setCloneDirectory(null);
                // The button disables itself: keep keyboard focus in the dialog.
                chooseRef.current?.focus();
              }}
            >
              {t("settings.cloneFolder.clear")}
            </Button>
          </Row>
          {pickFailed && <p className={styles.hint}>{t("settings.cloneFolder.pickFailed")}</p>}
        </Section>
      </div>
    </Dialog>
  );
}

/** Shows the Settings dialog as `useSettingsDialog` says. Mount once. */
export function SettingsDialogHost() {
  const open = useSettingsDialog((s) => s.open);
  const hide = useSettingsDialog((s) => s.hide);
  const [everOpened, setEverOpened] = useState(false);
  if (open && !everOpened) setEverOpened(true);
  if (!everOpened) return null;
  return <SettingsDialog open={open} onClose={hide} />;
}
