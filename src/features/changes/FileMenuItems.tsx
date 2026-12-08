import { useTranslation } from "react-i18next";
import { isMac } from "../../design/platform";
import { MenuItem, MenuSeparator } from "../../design/primitives";
import { toastGitError } from "../actions/useGitAction";
import { openInEditor, revealInFolder } from "../../ipc/repo";
import { useSettings } from "../settings/store";

/**
 * Open in Editor (the editor setting; the system default app when it is empty) and Show
 * in Finder / Files for one working-tree file, optionally after a separator. Failures toast.
 */
export function FileMenuItems({
  repoId,
  path,
  separated = false,
  canOpen = true,
}: {
  repoId: string | null;
  path: string;
  /** Set the items apart from others above them. */
  separated?: boolean;
  /** False when the file may not exist in the working tree (a conflict with a deleted side). */
  canOpen?: boolean;
}) {
  const { t } = useTranslation();
  const editorCommand = useSettings((s) => s.editorCommand);
  const report = (e: unknown) => toastGitError(e, t);
  return (
    <>
      {separated && <MenuSeparator />}
      {canOpen && (
        <MenuItem
          disabled={repoId === null}
          onSelect={() => {
            if (repoId !== null) void openInEditor(repoId, path, editorCommand).catch(report);
          }}
        >
          {t("files.openInEditor")}
        </MenuItem>
      )}
      <MenuItem
        disabled={repoId === null}
        onSelect={() => {
          if (repoId !== null) void revealInFolder(repoId, path).catch(report);
        }}
      >
        {isMac() ? t("files.showInFinder") : t("files.showInFiles")}
      </MenuItem>
    </>
  );
}
