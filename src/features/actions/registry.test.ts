import { describe, expect, it } from "vitest";
import en from "../../i18n/locales/en.json";
import tr from "../../i18n/locales/tr.json";
import { ACTION_IDS, ACTION_SPECS } from "./registry";
import { describeCommand } from "./commandText";

type Copy = Record<string, { title?: unknown; description?: unknown } | undefined>;

describe("action registry", () => {
  it("gives every git Action a command, and every Action an en and tr title and description", () => {
    for (const locale of [en, tr]) {
      const actions = (locale as { actions: Copy }).actions;
      for (const id of ACTION_IDS) {
        const copy = actions[id];
        expect(copy?.title, `${id} title`).toEqual(expect.stringMatching(/\S/));
        expect(copy?.description, `${id} description`).toEqual(expect.stringMatching(/\S/));
      }
    }
    for (const id of ACTION_IDS) {
      const { command, git } = ACTION_SPECS[id];
      if (git) expect(command && describeCommand(command), id).toMatch(/^git \S/);
      else expect(command, id).toBeNull();
    }
  });

  it("marks only branch, tag, stash and remote removal, and force push, as destructive", () => {
    const destructive = ACTION_IDS.filter((id) => ACTION_SPECS[id].destructive);
    expect(destructive.sort()).toEqual([
      "deleteBranch",
      "deleteTag",
      "dropStash",
      "forcePush",
      "removeRemote",
    ]);
  });

  it("marks exactly fetch, pull and the pushes as network Actions", () => {
    const network = ACTION_IDS.filter((id) => ACTION_SPECS[id].network);
    expect(network.sort()).toEqual(["fetch", "forcePush", "pull", "push"]);
  });
});
