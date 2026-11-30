import type { UnlistenFn } from "@tauri-apps/api/event";
import { useCallback, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useTabs } from "../../app/store/tabs";
import { toast } from "../../design/primitives";
import type { RepoWatchFailed } from "../../ipc/bindings/RepoWatchFailed";
import { toIpcError } from "../../ipc/errors";
import { onRepoChanged, onRepoWatchFailed } from "../../ipc/events";
import { refreshRepository } from "../../ipc/repo";
import { invalidateRepo } from "./invalidateRepo";

/** Repositories whose watch failure was already toasted this session. */
const watchFailedToasted = new Set<string>();

/** Test helper: forget which watch failures were toasted. */
export function resetWatchFailedToasts(): void {
  watchFailedToasted.clear();
}

/** Subscribes `listen` for the component's lifetime, releasing a late subscription. */
function useSubscription(subscribe: () => Promise<UnlistenFn>, what: string) {
  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | undefined;
    subscribe()
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch((error: unknown) => {
        console.error(`ggit: could not subscribe to ${what}`, error);
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [subscribe, what]);
}

const subscribeRepoChanged = () => onRepoChanged((e) => invalidateRepo(e.repoId, e));

/**
 * Backend repository events, mounted once in App:
 * - `repo-changed` refreshes what changed (`invalidateRepo` with the event's scopes);
 * - `repo-watch-failed` says, once per repository per session, that changes made
 *   outside ggit won't show up, with a Refresh action.
 */
export function useRepoEvents(): void {
  const { t } = useTranslation();

  const subscribeWatchFailed = useCallback(
    () =>
      onRepoWatchFailed((e: RepoWatchFailed) => {
        if (watchFailedToasted.has(e.repoId)) return;
        // A tab closed meanwhile needs no warning.
        const tab = useTabs.getState().tabs.find((tb) => tb.repoId === e.repoId);
        if (!tab) return;
        watchFailedToasted.add(e.repoId);
        toast(t("repoEvents.watchFailed", { name: tab.name }), {
          kind: "error",
          duration: 15_000,
          action: {
            label: t("repoEvents.refresh"),
            onClick: () => {
              refreshRepository(e.repoId)
                .then((changed) => invalidateRepo(changed.repoId, changed))
                .catch((error: unknown) => {
                  toast(t(`gitAction.errors.${toIpcError(error).kind}`), { kind: "error" });
                });
            },
          },
        });
      }),
    [t],
  );

  useSubscription(subscribeRepoChanged, "repository changes");
  useSubscription(subscribeWatchFailed, "repository watch failures");
}
