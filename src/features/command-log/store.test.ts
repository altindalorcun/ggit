import { beforeEach, describe, expect, it } from "vitest";
import type { CommandLogEntry } from "../../ipc/bindings/CommandLogEntry";
import { COMMAND_LOG_CAP, useCommandLog } from "./store";

function entry(id: number, overrides: Partial<CommandLogEntry> = {}): CommandLogEntry {
  return {
    id,
    cwd: "/repo",
    args: ["status"],
    startedAtMs: 0,
    durationMs: 1,
    exitCode: 0,
    stdout: "",
    stderr: "",
    repoId: null,
    stdoutTruncated: false,
    stderrTruncated: false,
    ...overrides,
  };
}

describe("useCommandLog", () => {
  beforeEach(() => {
    useCommandLog.setState({ entries: [], open: false });
  });

  it("appends entries in order", () => {
    useCommandLog.getState().append(entry(1));
    useCommandLog.getState().append(entry(2));
    expect(useCommandLog.getState().entries.map((e) => e.id)).toEqual([1, 2]);
  });

  it("caps at 1000 entries, dropping the oldest", () => {
    expect(COMMAND_LOG_CAP).toBe(1000);
    for (let id = 1; id <= 1001; id++) useCommandLog.getState().append(entry(id));
    const { entries } = useCommandLog.getState();
    expect(entries).toHaveLength(1000);
    expect(entries[0].id).toBe(2);
    expect(entries[999].id).toBe(1001);
  });

  it("clears entries", () => {
    useCommandLog.getState().append(entry(1));
    useCommandLog.getState().clear();
    expect(useCommandLog.getState().entries).toEqual([]);
  });

  it("toggles open", () => {
    useCommandLog.getState().toggle();
    expect(useCommandLog.getState().open).toBe(true);
    useCommandLog.getState().toggle();
    expect(useCommandLog.getState().open).toBe(false);
  });

  it("toggles showAll, off by default", () => {
    expect(useCommandLog.getState().showAll).toBe(false);
    useCommandLog.getState().toggleShowAll();
    expect(useCommandLog.getState().showAll).toBe(true);
  });
});
