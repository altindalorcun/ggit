import i18n from "i18next";
import { NEW_TAB_ID, tabIdFor, useTabs } from "../../app/store/tabs";
import type { RepoTab } from "../../app/store/tabs";
import { toast } from "../../design/primitives";
import type { RepoSummary } from "../../ipc/bindings/RepoSummary";
import { closeRepository, openRepository } from "../../ipc/repo";
import { forgetRepo } from "./forgetRepo";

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
    // Sessions opened for a folder that resolved to a different repository (it lost its
    // own `.git` and discovery walked up to an enclosing one): failures, released below.
    const stray: [string, RepoSummary][] = [];
    results.forEach((r, i) => {
      if (r.status !== "fulfilled") {
        failedIds.add(persisted[i].id);
      } else if (r.value.path !== persisted[i].path) {
        // Persisted paths are canonical, so a different path means a different repository.
        failedIds.add(persisted[i].id);
        stray.push([persisted[i].id, r.value]);
      } else {
        opened.set(persisted[i].id, r.value);
      }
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
        });
      } else if (failedIds.has(tab.id)) {
        failedNames.push(tab.name);
      } else if (!emitted.has(tab.id)) {
        emitted.add(tab.id); // opened by the user during restore
        next.push(tab);
      }
    }
    const mapId = (id: string | null) => (id === null ? null : (idMap.get(id) ?? id));
    // A New Tab opened meanwhile stays (and stays active), unless no tab is left beside it.
    const newTab =
      current.newTab && next.length > 0
        ? {
            index: Math.min(current.newTab.index, next.length),
            returnTo: mapId(current.newTab.returnTo),
          }
        : null;
    const activeId = mapId(current.activeId);
    const keepActive =
      next.some((t) => t.id === activeId) || (activeId === NEW_TAB_ID && newTab !== null);
    useTabs.setState({
      tabs: next,
      activeId: keepActive ? activeId : (next[0]?.id ?? null),
      newTab,
    });

    // Closed by the user while we were opening it: release the session we just created,
    // unless another surviving tab shares the same backend repository.
    const kept = new Set(next.map((t) => t.repoId));
    const live = new Set(current.tabs.map((t) => t.id));
    for (const [persistedId, summary] of [...opened, ...stray]) {
      if (live.has(persistedId) && opened.has(persistedId)) continue;
      if (kept.has(summary.id)) continue;
      kept.add(summary.id);
      forgetRepo(summary.id, persistedId);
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
