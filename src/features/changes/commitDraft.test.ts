import { beforeEach, describe, expect, it } from "vitest";
import {
  EMPTY_DRAFT,
  composeMessage,
  draftMessage,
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

describe("draftMessage", () => {
  const raw = "Fix bug\n- a\n- b\n\nWhy.\n";
  const fields = splitForAmend(raw);
  const amending = { ...EMPTY_DRAFT, ...fields, amend: true, prefill: fields, prefillRaw: raw };

  it("is HEAD's raw message for an unedited amend", () => {
    expect(draftMessage(amending)).toBe(raw);
  });

  it("composes the fields once the amend message is edited, or without amend", () => {
    expect(draftMessage({ ...amending, summary: "Fix bug" })).toBe("Fix bug\n\nWhy.");
    expect(draftMessage({ ...amending, amend: false })).toBe(
      composeMessage(fields.summary, "Why."),
    );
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
  beforeEach(() => useCommitDraft.setState({ drafts: {}, mergePrefill: {} }));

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

describe("merge prefill", () => {
  const fields = { summary: "Merge branch 'feature'", description: "Brings it in." };
  beforeEach(() => useCommitDraft.setState({ drafts: {}, mergePrefill: {} }));

  it("drops the draft once the merge ended, while it still holds the prefill", () => {
    useCommitDraft.getState().prefillMerge("/r", fields);
    expect(useCommitDraft.getState().drafts["/r"]).toMatchObject(fields);
    useCommitDraft.getState().mergeEnded("/r");
    expect(useCommitDraft.getState().drafts["/r"]).toBeUndefined();
    expect(useCommitDraft.getState().mergePrefill["/r"]).toBeUndefined();
  });

  it("keeps an edited draft, and does nothing without a prefill", () => {
    useCommitDraft.getState().prefillMerge("/r", fields);
    useCommitDraft.getState().update("/r", { description: "Mine." });
    useCommitDraft.getState().mergeEnded("/r");
    expect(useCommitDraft.getState().drafts["/r"]?.description).toBe("Mine.");
    expect(useCommitDraft.getState().mergePrefill["/r"]).toBeUndefined();

    useCommitDraft.getState().update("/s", fields);
    useCommitDraft.getState().mergeEnded("/s");
    expect(useCommitDraft.getState().drafts["/s"]).toMatchObject(fields);
  });
});
