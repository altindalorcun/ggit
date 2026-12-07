import { beforeEach, describe, expect, it, vi } from "vitest";
import { useTabs } from "../../app/store/tabs";
import { useDiffView, type LeaveGuard } from "../commit-detail/diffStore";
import type { PracticeFacts } from "../../ipc/bindings/PracticeFacts";
import { summaryFor } from "../../test/summary";

const calls: string[] = [];
const create = vi.fn();
const remove = vi.fn();
const open = vi.fn();
vi.mock("../../ipc/repo", () => ({
  createPracticeRepository: (...a: unknown[]) => create(...a),
  removePracticeRepository: (...a: unknown[]) => remove(...a),
  openRepository: (...a: unknown[]) => open(...a),
  closeRepository: vi.fn(async () => undefined),
}));

import { endTutorial, launchTutorial, restartTutorial } from "./launch";
import { applyFacts, nextMission, TUTORIAL_STORAGE_KEY, useTutorial } from "./store";

const PRACTICE = { id: "id1", projectDir: "/p/project", remoteDir: "/p/remote.git" };
const A = "a".repeat(40);

function facts(over: Partial<PracticeFacts> = {}): PracticeFacts {
  return {
    exists: true,
    isRepository: true,
    seedChanged: false,
    seedStaged: false,
    head: { branch: "main", oid: null, parents: [], subject: null },
    branches: [],
    operation: "none",
    conflicted: [],
    featureVsBase: null,
    remoteConfigured: null,
    remoteBaseOid: null,
    ...over,
  };
}

const FRESH = {
  status: "notStarted" as const,
  practice: null,
  mission: 0,
  explaining: false,
  context: {},
  collapsed: false,
  firstLaunchSeen: false,
};

async function rehydrateWith(state: unknown) {
  localStorage.setItem(TUTORIAL_STORAGE_KEY, JSON.stringify({ state, version: 1 }));
  await useTutorial.persist.rehydrate();
  return useTutorial.getState();
}

beforeEach(() => {
  calls.length = 0;
  create.mockReset().mockResolvedValue(PRACTICE);
  remove.mockReset().mockImplementation(async () => {
    calls.push("remove");
  });
  open.mockReset().mockImplementation(async (p: string) => summaryFor(p));
  localStorage.clear();
  useTutorial.setState({ ...FRESH });
  useTabs.setState({ tabs: [], activeId: null, newTab: null });
  applyFacts(undefined);
});

describe("tutorial store", () => {
  it("uses the ggit.tutorial.v1 key", () => {
    expect(TUTORIAL_STORAGE_KEY).toBe("ggit.tutorial.v1");
  });

  it("resets malformed saved state to notStarted", async () => {
    expect(
      (await rehydrateWith({ status: "active", practice: PRACTICE, mission: 99 })).status,
    ).toBe("notStarted");
    const weird = await rehydrateWith({ status: "weird", mission: 2 });
    expect(weird.status).toBe("notStarted");
    expect(weird.mission).toBe(0);
    const noPractice = await rehydrateWith({ status: "active", practice: null, mission: 2 });
    expect(noPractice.status).toBe("notStarted");
    const badCtx = await rehydrateWith({
      status: "active",
      practice: PRACTICE,
      mission: 2,
      context: { baseBranch: 5 },
    });
    expect(badCtx.context).toEqual({});
  });

  it("resets an active state missing context its mission needs", async () => {
    expect(
      (
        await rehydrateWith({
          status: "active",
          practice: PRACTICE,
          mission: 5,
          context: { baseBranch: "main" },
        })
      ).status,
    ).toBe("notStarted");
    expect(
      (await rehydrateWith({ status: "active", practice: PRACTICE, mission: 4, context: {} }))
        .status,
    ).toBe("notStarted");
    expect(
      (
        await rehydrateWith({
          status: "active",
          practice: PRACTICE,
          mission: 4,
          context: { baseBranch: "main" },
        })
      ).status,
    ).toBe("active");
  });

  it("nextMission does nothing until the mission is explained", () => {
    useTutorial.setState({ status: "active", practice: PRACTICE, mission: 2, explaining: false });
    nextMission();
    expect(useTutorial.getState().mission).toBe(2);
  });

  it("a double launch creates one repository", async () => {
    await Promise.all([launchTutorial(), launchTutorial()]);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("launch from finished removes the old practice before creating a new one", async () => {
    await launchTutorial();
    useTutorial.setState({ status: "finished" });
    create.mockImplementationOnce(async () => {
      calls.push("create");
      return { ...PRACTICE, id: "id2", projectDir: "/p2/project" };
    });
    await launchTutorial();
    expect(calls).toEqual(["remove", "create"]);
    expect(remove).toHaveBeenCalledWith("id1");
    expect(useTutorial.getState().practice?.id).toBe("id2");
    expect(useTabs.getState().tabs.map((t) => t.path)).toEqual(["/p2/project"]);
  });

  it("a tab that defers its close keeps the folder and the state (end and restart)", async () => {
    await launchTutorial();
    const tab = useTabs.getState().tabs[0];
    const guard: LeaveGuard = () => false;
    useDiffView.setState({
      open: { tabId: tab?.id ?? "" } as never,
      guard,
    });
    await endTutorial();
    await restartTutorial();
    useDiffView.setState({ open: null, guard: null });
    expect(remove).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
    expect(useTutorial.getState().status).toBe("active");
    expect(useTabs.getState().tabs).toHaveLength(1);
  });

  it("keeps a valid saved state", async () => {
    const s = await rehydrateWith({
      status: "active",
      practice: PRACTICE,
      mission: 3,
      explaining: true,
      context: { baseBranch: "main" },
      collapsed: true,
      firstLaunchSeen: true,
    });
    expect(s.mission).toBe(3);
    expect(s.context).toEqual({ baseBranch: "main" });
    expect(s.collapsed).toBe(true);
  });

  it("launch from ended creates one practice repository and opens its tab", async () => {
    useTutorial.setState({ status: "ended" });
    await launchTutorial();
    expect(create).toHaveBeenCalledTimes(1);
    const s = useTutorial.getState();
    expect(s.status).toBe("active");
    expect(s.mission).toBe(0);
    expect(s.practice).toEqual(PRACTICE);
    expect(useTabs.getState().tabs.map((t) => t.path)).toEqual([PRACTICE.projectDir]);
  });

  it("launch while active expands and activates the practice tab, creating nothing", async () => {
    await launchTutorial();
    const id = useTabs.getState().tabs[0]?.id ?? "";
    useTabs.setState({ activeId: null });
    useTutorial.setState({ collapsed: true });
    await launchTutorial();
    expect(create).toHaveBeenCalledTimes(1);
    expect(useTutorial.getState().collapsed).toBe(false);
    expect(useTabs.getState().activeId).toBe(id);
  });

  it("completing the current mission records context and explains", () => {
    useTutorial.setState({ status: "active", practice: PRACTICE, mission: 3 });
    applyFacts(facts({ head: { branch: "master", oid: A, parents: [], subject: "x" } }));
    const s = useTutorial.getState();
    expect(s.explaining).toBe(true);
    expect(s.context.baseBranch).toBe("master");
  });

  it("nextMission into an already satisfied mission explains at once", () => {
    useTutorial.setState({ status: "active", practice: PRACTICE, mission: 1, explaining: true });
    applyFacts(facts({ seedChanged: true, seedStaged: true }));
    nextMission();
    const s = useTutorial.getState();
    expect(s.mission).toBe(2);
    expect(s.explaining).toBe(true);
  });

  it("nextMission into an unsatisfied mission clears explaining", () => {
    useTutorial.setState({ status: "active", practice: PRACTICE, mission: 0, explaining: true });
    applyFacts(facts({ isRepository: true }));
    useTutorial.setState({ explaining: true });
    nextMission();
    const s = useTutorial.getState();
    expect(s.mission).toBe(1);
    expect(s.explaining).toBe(false);
  });

  it("finishing push makes the tutorial finished", () => {
    useTutorial.setState({
      status: "active",
      practice: PRACTICE,
      mission: 10,
      context: { baseBranch: "main" },
    });
    applyFacts(
      facts({
        head: { branch: "main", oid: A, parents: [], subject: "x" },
        branches: [{ name: "main", oid: A }],
        remoteBaseOid: A,
      }),
    );
    expect(useTutorial.getState().status).toBe("finished");
  });

  it("a deleted folder keeps the state", () => {
    useTutorial.setState({ status: "active", practice: PRACTICE, mission: 4 });
    applyFacts(facts({ exists: false, isRepository: false }));
    const s = useTutorial.getState();
    expect(s.status).toBe("active");
    expect(s.mission).toBe(4);
    expect(s.explaining).toBe(false);
  });

  it("endTutorial closes the tab before removing the practice repository", async () => {
    await launchTutorial();
    const closeTab = useTabs.getState().closeTab;
    useTabs.setState({
      closeTab: (id: string) => {
        calls.push("close");
        closeTab(id);
      },
    });
    await endTutorial();
    useTabs.setState({ closeTab });
    expect(calls).toEqual(["close", "remove"]);
    expect(remove).toHaveBeenCalledWith("id1");
    expect(useTutorial.getState().status).toBe("ended");
    expect(useTutorial.getState().practice).toBeNull();
  });

  it("a failed remove still ends the tutorial", async () => {
    await launchTutorial();
    remove.mockRejectedValueOnce(new Error("boom"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await endTutorial();
    spy.mockRestore();
    expect(useTutorial.getState().status).toBe("ended");
  });

  it("restart ends and launches a new practice repository", async () => {
    await launchTutorial();
    create.mockResolvedValueOnce({ ...PRACTICE, id: "id2", projectDir: "/p2/project" });
    await restartTutorial();
    expect(remove).toHaveBeenCalledWith("id1");
    expect(useTutorial.getState().practice?.id).toBe("id2");
    expect(useTutorial.getState().status).toBe("active");
  });
});
