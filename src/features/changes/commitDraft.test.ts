import { beforeEach, describe, expect, it } from "vitest";
import {
  EMPTY_DRAFT,
  composeMessage,
  splitForAmend,
  summaryLength,
  summaryTone,
  useCommitDraft,
} from "./commitDraft";

describe("composeMessage", () => {
  it("joins summary and description with a blank line", () => {
    expect(composeMessage("Fix the parser", "It choked on tabs.\n\nCloses #4")).toBe(
      "Fix the parser\n\nIt choked on tabs.\n\nCloses #4",
    );
  });

  it("is the summary alone without a description", () => {
    expect(composeMessage("Fix the parser", "")).toBe("Fix the parser");
  });
});

describe("splitForAmend", () => {
  it("splits at the first blank line", () => {
    expect(splitForAmend("Fix it\n\nBody one\n\nBody two\n")).toEqual({
      summary: "Fix it",
      description: "Body one\n\nBody two",
    });
  });

  it("keeps a summary-only message whole", () => {
    expect(splitForAmend("Fix it\n")).toEqual({ summary: "Fix it", description: "" });
  });

  it("joins a wrapped first paragraph into one summary line, as git does", () => {
    expect(splitForAmend("Fix it\nfor good\n  \nBody")).toEqual({
      summary: "Fix it for good",
      description: "Body",
    });
  });
});

describe("summary counter", () => {
  it("counts characters, not UTF-16 units", () => {
    expect(summaryLength("ğüşı👍")).toBe(5);
  });

  it("warns after 50 characters and turns danger after 72", () => {
    expect(summaryTone(50)).toBeUndefined();
    expect(summaryTone(51)).toBe("warning");
    expect(summaryTone(72)).toBe("warning");
    expect(summaryTone(73)).toBe("danger");
  });
});

describe("useCommitDraft", () => {
  beforeEach(() => useCommitDraft.setState({ drafts: {} }));

  it("keeps one draft per repository and drops it on clear", () => {
    const { update, clear } = useCommitDraft.getState();
    update("/r/a", { summary: "A" });
    update("/r/b", { summary: "B", description: "b" });
    expect(useCommitDraft.getState().drafts["/r/a"]).toEqual({ ...EMPTY_DRAFT, summary: "A" });
    expect(useCommitDraft.getState().drafts["/r/b"]?.description).toBe("b");

    clear("/r/a");
    expect(useCommitDraft.getState().drafts["/r/a"]).toBeUndefined();
    expect(useCommitDraft.getState().drafts["/r/b"]?.summary).toBe("B");
  });
});
