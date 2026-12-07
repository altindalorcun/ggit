import { queryClient } from "../../app/queryClient";
import { useTabs } from "../../app/store/tabs";
import { createPracticeRepository, openRepository, removePracticeRepository } from "../../ipc/repo";
import type { PracticeRepository } from "../../ipc/bindings/PracticeRepository";
import { closeRepositoryTab } from "../repo/useOpenRepository";
import { applyFacts, useTutorial } from "./store";

/** The practice repository's tab, if it is open. */
function practiceTabId(practice: PracticeRepository): string | undefined {
  return useTabs.getState().tabs.find((t) => t.path === practice.projectDir)?.id;
}

/** Opens the practice repository in a tab (or activates it). */
async function showPracticeTab(practice: PracticeRepository): Promise<void> {
  const existing = practiceTabId(practice);
  const open = useTabs.getState().tabs.find((t) => t.id === existing);
  if (open && open.repoId !== null) {
    useTabs.getState().activate(open.id);
    return;
  }
  const summary = await openRepository(practice.projectDir);
  useTabs.getState().openTab(summary);
}

/**
 * Starts the ggit Tutorial: a fresh Practice Repository and Mission 1, or, with one
 * running, the panel expanded and its tab in front.
 */
export async function launchTutorial(): Promise<void> {
  const state = useTutorial.getState();
  try {
    if (state.status === "active" && state.practice !== null) {
      useTutorial.setState({ collapsed: false });
      await showPracticeTab(state.practice);
      return;
    }
    const practice = await createPracticeRepository();
    applyFacts(undefined);
    useTutorial.setState({
      status: "active",
      practice,
      mission: 0,
      explaining: false,
      context: {},
      collapsed: false,
    });
    await showPracticeTab(practice);
  } catch (error) {
    console.error("ggit: could not start the tutorial", error);
  }
}

/** Ends the Tutorial: closes the practice tab and deletes the Practice Repository. */
export async function endTutorial(): Promise<void> {
  const { practice } = useTutorial.getState();
  applyFacts(undefined);
  useTutorial.setState({ status: "ended", practice: null, explaining: false });
  if (practice === null) return;
  const tabId = practiceTabId(practice);
  if (tabId !== undefined) closeRepositoryTab(tabId);
  queryClient.removeQueries({ queryKey: ["practice", practice.id] });
  try {
    await removePracticeRepository(practice.id);
  } catch (error) {
    console.error("ggit: could not remove the practice repository", error);
  }
}

/** Starts over with a new Practice Repository. */
export async function restartTutorial(): Promise<void> {
  await endTutorial();
  await launchTutorial();
}
