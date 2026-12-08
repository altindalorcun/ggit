import i18next from "i18next";
import { create } from "zustand";
import { queryClient } from "../../app/queryClient";
import { useTabs } from "../../app/store/tabs";
import { toast } from "../../design/primitives";
import {
  closeRepository,
  createPracticeRepository,
  openRepository,
  removePracticeRepository,
} from "../../ipc/repo";
import type { PracticeRepository } from "../../ipc/bindings/PracticeRepository";
import { toIpcError } from "../../ipc/errors";
import { displayOutput } from "../actions/commandText";
import { leaveTabDiff } from "../commit-detail/diffStore";
import { useRecentRepos } from "../repo/recent";
import { closeRepositoryTab } from "../repo/useOpenRepository";
import { applyFacts, useTutorial } from "./store";

/** The practice repository's tab, if it is open. */
function practiceTabId(practice: PracticeRepository): string | undefined {
  return useTabs.getState().tabs.find((t) => t.path === practice.projectDir)?.id;
}

/**
 * Opens the practice repository in a tab (or activates it); leaving a tab with an unsaved
 * conflict result asks first. Before Mission 1 the folder is no repository: opening it
 * fails, or finds a repository that encloses it, which is closed again and never shown.
 */
async function showPracticeTab(practice: PracticeRepository): Promise<void> {
  const existing = practiceTabId(practice);
  const open = useTabs.getState().tabs.find((t) => t.id === existing);
  const { activeId } = useTabs.getState();
  if (open && open.repoId !== null) {
    if (activeId === null || activeId === open.id) useTabs.getState().activate(open.id);
    else leaveTabDiff(activeId, () => useTabs.getState().activate(open.id));
    return;
  }
  const summary = await openRepository(practice.projectDir);
  if (summary.path !== practice.projectDir) {
    // Close the session again, unless a tab of its own already uses it.
    if (!useTabs.getState().tabs.some((t) => t.repoId === summary.id)) {
      await closeRepository(summary.id);
    }
    throw new Error("the practice folder is not a repository of its own");
  }
  useTabs.getState().openTab(summary);
}

/** A launch that failed: logged, and told in a toast. */
function reportLaunchFailure(error: unknown): void {
  console.error("ggit: could not start the tutorial", error);
  toastFailure("tutorial.launchFailed", error);
}

/** An error toast saying `key`, with the reason under Details. */
function toastFailure(key: string, error: unknown): void {
  const { message } = toIpcError(error);
  toast(i18next.t(key), {
    kind: "error",
    details:
      message.trim() === ""
        ? undefined
        : { label: i18next.t("gitAction.details"), text: displayOutput(message) },
  });
}

/** Whether "Start Tutorial Again" is waiting for the user to agree to delete a kept practice. */
export const useKeptPracticeConfirm = create<{ open: boolean }>(() => ({ open: false }));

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
      // Before Mission 1 is done there is no repository to show.
      if (state.mission === 0 && !state.explaining) return;
      // Not being able to show the tab (no repository yet, say) is no failed launch.
      await showPracticeTab(state.practice).catch((error: unknown) => {
        console.error("ggit: could not open the practice repository", error);
      });
      return;
    }
    // A kept practice is the user's choice: deleting it needs their say-so.
    if (state.status === "finished" && state.practice !== null) {
      useKeptPracticeConfirm.setState({ open: true });
      return;
    }
    // A left-over practice is cleaned up before a new one starts.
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
    // No tab yet: the folder becomes a repository in Mission 1, which opens it.
  } catch (error) {
    reportLaunchFailure(error);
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
  useRecentRepos.getState().remove(practice.projectDir);
  queryClient.removeQueries({ queryKey: ["practice", practice.id] });
  try {
    await removePracticeRepository(practice.id);
  } catch (error) {
    console.error("ggit: could not remove the practice repository", error);
    toastFailure("tutorial.removeFailed", error);
  }
}

/** The user agreed to delete the kept practice: delete it and start a new Tutorial. */
export async function confirmKeptRestart(): Promise<void> {
  useKeptPracticeConfirm.setState({ open: false });
  await endTutorial();
  if (useTutorial.getState().practice !== null) return;
  await launchTutorial();
}

/** Starts over with a new Practice Repository. */
export async function restartTutorial(): Promise<void> {
  await endTutorial();
  if (useTutorial.getState().practice !== null) return;
  await launchTutorial();
}
