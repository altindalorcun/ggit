import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { NEW_TAB_ID, useTabs } from "../../app/store/tabs";
import { toast } from "../../design/primitives";
import { toIpcError } from "../../ipc/errors";
import { closeRepository, openRepository, pickDirectory } from "../../ipc/repo";
import { leaveTabDiff } from "../commit-detail/diffStore";
import { forgetRepo } from "./forgetRepo";
import { useRecentRepos } from "./recent";

/** Opens in flight (key: path, or "" for the picker): a double-click must not stack dialogs. */
const inFlight = new Set<string>();

export interface OpenRepositoryOptions {
  /**
   * Whether the repository takes the New Tab's place; by default, whether the New Tab is
   * active now. A clone decides it when its dialog opened.
   */
  replaceNewTab?: boolean;
}

/**
 * Opens a repository into a Repository Tab. Without `path` it asks the user to pick a
 * folder; cancelling is a no-op. Failures surface as a toast, never an unhandled rejection.
 * Started from the New Tab, the repository takes the New Tab's place. An open repository
 * is activated instead.
 */
export function useOpenRepository(): (
  path?: string,
  options?: OpenRepositoryOptions,
) => Promise<void> {
  const { t } = useTranslation();
  return useCallback(
    async (path?: string, options?: OpenRepositoryOptions) => {
      const key = path ?? "";
      if (inFlight.has(key)) return;
      inFlight.add(key);
      // Decided now: the user may switch tabs while the picker or the open is pending.
      const fromNewTab = options?.replaceNewTab ?? useTabs.getState().activeId === NEW_TAB_ID;
      try {
        const target = path ?? (await pickDirectory());
        if (target === null) return;
        const summary = await openRepository(target);
        useTabs.getState().openTab(summary, { replaceNewTab: fromNewTab });
        useRecentRepos.getState().add(summary);
      } catch (e) {
        const err = toIpcError(e);
        const message = err.kind === "notARepository" ? t("errors.notARepository") : err.message;
        toast(t("errors.openFailed", { message }), { kind: "error" });
      } finally {
        inFlight.delete(key);
      }
    },
    [t],
  );
}

/**
 * Closes a tab and releases its backend handle. Returns whether a tab was closed: not
 * (yet) when its Conflict View holds an unsaved result, which asks first and closes the
 * tab once the user agrees.
 */
export function closeRepositoryTab(tabId: string): boolean {
  if (!useTabs.getState().tabs.some((x) => x.id === tabId)) return false;
  let closed = false;
  leaveTabDiff(tabId, () => {
    closed = closeTabNow(tabId);
  });
  return closed;
}

function closeTabNow(tabId: string): boolean {
  const tab = useTabs.getState().tabs.find((x) => x.id === tabId);
  if (!tab) return false;
  useTabs.getState().closeTab(tabId);
  // Not restored yet: there is no backend session to release.
  if (tab.repoId !== null) {
    forgetRepo(tab.repoId, tab.id);
    closeRepository(tab.repoId).catch((e: unknown) => {
      console.error("ggit: could not close repository", e);
    });
  }
  return true;
}
