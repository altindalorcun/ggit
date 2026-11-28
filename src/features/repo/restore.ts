import i18n from "i18next";
import { tabIdFor, useTabs } from "../../app/store/tabs";
import type { RepoTab } from "../../app/store/tabs";
import { toast } from "../../design/primitives";
import type { RepoSummary } from "../../ipc/bindings/RepoSummary";
import { closeRepository, openRepository } from "../../ipc/repo";

/**
 * Re-opens the persisted tabs once at startup (call after i18n init). Tabs whose
 * repository can't be opened are dropped, with a single toast naming them.
 *
 * The user can interact while this runs, so the final write merges into the *current*
 * state by tab id: tabs closed meanwhile stay closed (their fresh backend session is
 * released), tabs opened meanwhile are kept, and the user's active tab wins.
 */
export async function restoreTabs(): Promise<void> {
  const persisted = useTabs.getState().tabs;
  if (persisted.length === 0) return;
  useTabs.setState({ restoring: true });
  try {
    const results = await Promise.allSettled(persisted.map((t) => openRepository(t.path)));
    const opened = new Map<string, RepoSummary>(); // persisted tab id -> summary
    const failedIds = new Set<string>();
    results.forEach((r, i) => {
      if (r.status === "fulfilled") opened.set(persisted[i].id, r.value);
      else failedIds.add(persisted[i].id);
    });

    const current = useTabs.getState();
    const idMap = new Map<string, string>(); // persisted id -> canonical id
    const next: RepoTab[] = [];
    const emitted = new Set<string>();
    const failedNames: string[] = [];
    for (const tab of current.tabs) {
      const summary = opened.get(tab.id);
      if (summary) {
        const id = tabIdFor(summary.path);
        idMap.set(tab.id, id);
        if (emitted.has(id)) continue;
        emitted.add(id);
        next.push({
          id,
          repoId: summary.id,
          path: summary.path,
          name: summary.name || tab.name,
          head: summary.head,
        });
      } else if (failedIds.has(tab.id)) {
        failedNames.push(tab.name);
      } else if (!emitted.has(tab.id)) {
        emitted.add(tab.id); // opened by the user during restore
        next.push(tab);
      }
    }
    const activeId =
      current.activeId === null ? null : (idMap.get(current.activeId) ?? current.activeId);
    useTabs.setState({
      tabs: next,
      activeId: next.some((t) => t.id === activeId) ? activeId : (next[0]?.id ?? null),
    });

    // Closed by the user while we were opening it: release the session we just created,
    // unless another surviving tab shares the same backend repository.
    const kept = new Set(next.map((t) => t.repoId));
    const live = new Set(current.tabs.map((t) => t.id));
    for (const [persistedId, summary] of opened) {
      if (live.has(persistedId) || kept.has(summary.id)) continue;
      kept.add(summary.id);
      closeRepository(summary.id).catch((e: unknown) => {
        console.error("ggit: could not close repository", e);
      });
    }

    if (failedNames.length > 0) {
      toast(i18n.t("errors.restoreFailed", { names: failedNames.join(", ") }), { kind: "error" });
    }
  } finally {
    useTabs.setState({ restoring: false });
  }
}
