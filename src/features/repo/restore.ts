import i18n from "i18next";
import { tabIdFor, useTabs } from "../../app/store/tabs";
import type { RepoTab } from "../../app/store/tabs";
import { toast } from "../../design/primitives";
import { openRepository } from "../../ipc/repo";

/**
 * Re-opens the persisted tabs once at startup (call after i18n init). Tabs whose
 * repository can't be opened are dropped, with a single toast naming them.
 */
export async function restoreTabs(): Promise<void> {
  const { tabs: persisted, activeId } = useTabs.getState();
  if (persisted.length === 0) return;
  useTabs.setState({ restoring: true });
  try {
    const results = await Promise.allSettled(persisted.map((t) => openRepository(t.path)));
    const restored: RepoTab[] = [];
    const failed: string[] = [];
    results.forEach((r, i) => {
      const old = persisted[i];
      if (r.status === "fulfilled") {
        restored.push({
          id: tabIdFor(r.value.path),
          repoId: r.value.id,
          path: r.value.path,
          name: r.value.name || old.name,
        });
      } else {
        failed.push(old.name);
      }
    });
    const keep = restored.find((t) => t.id === activeId) ?? restored[0] ?? null;
    useTabs.setState({ tabs: restored, activeId: keep?.id ?? null });
    if (failed.length > 0) {
      toast(i18n.t("errors.restoreFailed", { names: failed.join(", ") }), { kind: "error" });
    }
  } finally {
    useTabs.setState({ restoring: false });
  }
}
