import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useTabs } from "../../app/store/tabs";
import { toast } from "../../design/primitives";
import { toIpcError } from "../../ipc/errors";
import { closeRepository, openRepository, pickDirectory } from "../../ipc/repo";
import { useRecentRepos } from "./recent";

/**
 * Opens a repository into a Repository Tab. Without `path` it asks the user to pick a
 * folder; cancelling is a no-op. Failures surface as a toast, never an unhandled rejection.
 */
export function useOpenRepository(): (path?: string) => Promise<void> {
  const { t } = useTranslation();
  return useCallback(
    async (path?: string) => {
      try {
        const target = path ?? (await pickDirectory());
        if (target === null) return;
        const summary = await openRepository(target);
        useTabs.getState().openTab(summary);
        useRecentRepos.getState().add(summary);
      } catch (e) {
        const err = toIpcError(e);
        const message = err.kind === "notARepository" ? t("errors.notARepository") : err.message;
        toast(t("errors.openFailed", { message }), { kind: "error" });
      }
    },
    [t],
  );
}

/** Closes a tab and releases its backend handle. */
export function closeRepositoryTab(tabId: string): void {
  const tab = useTabs.getState().tabs.find((x) => x.id === tabId);
  useTabs.getState().closeTab(tabId);
  if (tab) {
    closeRepository(tab.repoId).catch((e: unknown) => {
      console.error("ggit: could not close repository", e);
    });
  }
}
