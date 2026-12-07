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

let launching: Promise<void> | null = null;

/**
 * Starts the ggit Tutorial: a fresh Practice Repository and Mission 1, or, with one
 * running, the panel expanded and its tab in front. A launch already under way is reused.
 */
export function launchTutorial(): Promise<void> {
  launching ??= launch().finally(() => {
    launching = null;
  });
  return launching;
}

async function launch(): Promise<void> {
  try {
    const state = useTutorial.getState();
    if (state.status === "active" && state.practice !== null) {
      useTutorial.setState({ collapsed: false });
      await showPracticeTab(state.practice);
      return;
    }
    // A finished (or otherwise left-over) practice is cleaned up before a new one starts.
    if (state.practice !== null) {
      await endTutorial();
      if (useTutorial.getState().practice !== null) return;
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

/**
 * Ends the Tutorial: closes the practice tab and deletes the Practice Repository. A tab
 * that asks the user first (unsaved Conflict View work) holds everything: nothing is
 * removed and the state stays as it was.
 */
export async function endTutorial(): Promise<void> {
  const { practice } = useTutorial.getState();
  if (practice !== null) {
    const tabId = practiceTabId(practice);
    if (tabId !== undefined && !closeRepositoryTab(tabId)) return;
  }
  applyFacts(undefined);
  useTutorial.setState({ status: "ended", practice: null, explaining: false });
  if (practice === null) return;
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
  if (useTutorial.getState().practice !== null) return;
  await launchTutorial();
}
