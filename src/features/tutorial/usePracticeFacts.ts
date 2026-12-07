import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { queryClient } from "../../app/queryClient";
import { useTabs } from "../../app/store/tabs";
import type { PracticeFacts } from "../../ipc/bindings/PracticeFacts";
import { onRepoChanged } from "../../ipc/events";
import { getPracticeFacts } from "../../ipc/repo";
import { applyFacts, useTutorial } from "./store";

/**
 * The Practice Repository's facts while the Tutorial is active, handed to the Mission
 * engine as they arrive. Refetched on the practice tab's repo-changed events, when tabs
 * open or close and on window focus.
 */
export function usePracticeFacts(): PracticeFacts | undefined {
  const status = useTutorial((s) => s.status);
  const practice = useTutorial((s) => s.practice);
  const mission = useTutorial((s) => s.mission);
  const base = useTutorial((s) => s.context.baseBranch ?? null);
  const feature = useTutorial((s) => s.context.featureBranch ?? null);
  const practiceTabRepoId = useTabs(
    (s) => s.tabs.find((t) => t.path === practice?.projectDir)?.repoId ?? null,
  );
  const tabCount = useTabs((s) => s.tabs.length);
  const enabled = status === "active" && practice !== null;

  const query = useQuery({
    queryKey: ["practice", practice?.id ?? null, base, feature],
    queryFn: () => getPracticeFacts(practice?.id ?? "", base, feature),
    enabled,
    refetchOnWindowFocus: true,
    staleTime: 0,
  });
  const facts = enabled ? query.data : undefined;

  useEffect(() => {
    if (facts !== undefined) applyFacts(facts);
  }, [facts, mission]);

  // Tabs opening or closing change what exists on disk and in the backend.
  useEffect(() => {
    if (enabled) void queryClient.invalidateQueries({ queryKey: ["practice", practice?.id] });
  }, [enabled, practice?.id, practiceTabRepoId, tabCount]);

  useEffect(() => {
    if (!enabled || practiceTabRepoId === null) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    onRepoChanged((e) => {
      if (e.repoId === practiceTabRepoId) {
        void queryClient.invalidateQueries({ queryKey: ["practice", practice?.id] });
      }
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch((error: unknown) => {
        console.error("ggit: could not subscribe to practice changes", error);
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [enabled, practice?.id, practiceTabRepoId]);

  return facts;
}
