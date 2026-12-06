import { describe, expect, it } from "vitest";
import type { Region } from "../../ipc/bindings/Region";
import { composeResult } from "./compose";

const common = (text: string): Region => ({ kind: "common", text });

type Conflict = Extract<Region, { kind: "conflict" }>;

function conflict(ours: string, theirs: string, base: string | null = null): Conflict {
  return { kind: "conflict", ours, theirs, base, oursLabel: "HEAD", theirsLabel: "feat" };
}

describe("composeResult", () => {
  const regions = [
    common("a\n"),
    conflict("o1\n", "t1\n"),
    common("b\n"),
    conflict("o2\n", "t2\n"),
  ];

  it("takes the common text verbatim and the chosen side of each conflict", () => {
    expect(composeResult(regions, ["ours", "theirs"], "lf")).toBe("a\no1\nb\nt2\n");
    expect(composeResult(regions, ["theirs", "ours"], "lf")).toBe("a\nt1\nb\no2\n");
  });

  it("puts ours then theirs for Both", () => {
    expect(composeResult(regions, ["both", "both"], "lf")).toBe("a\no1\nt1\nb\no2\nt2\n");
  });

  it("inserts the file's line break after an ours without a final one (Both)", () => {
    const unterminated = [conflict("o", "t\r\n")];
    expect(composeResult(unterminated, ["both"], "crlf")).toBe("o\r\nt\r\n");
    expect(composeResult(unterminated, ["both"], "mixed")).toBe("o\nt\r\n");
    expect(composeResult([conflict("o", "t\n")], ["both"], "lf")).toBe("o\nt\n");
    expect(composeResult([conflict("o", "t")], ["both"], "none")).toBe("o\nt");
  });

  it("adds nothing between an empty ours and theirs (Both)", () => {
    expect(composeResult([conflict("", "t\n")], ["both"], "lf")).toBe("t\n");
  });

  it("keeps CRLF text byte for byte", () => {
    const crlf = [common("a\r\n"), conflict("o\r\n", "t\r\n"), common("z\r\n")];
    expect(composeResult(crlf, ["ours"], "crlf")).toBe("a\r\no\r\nz\r\n");
    expect(composeResult(crlf, ["both"], "crlf")).toBe("a\r\no\r\nt\r\nz\r\n");
  });

  it("keeps an unchosen conflict's markers, with the file's line break", () => {
    expect(composeResult(regions, ["ours", null], "lf")).toBe(
      "a\no1\nb\n<<<<<<< HEAD\no2\n=======\nt2\n>>>>>>> feat\n",
    );
    const crlf = [common("a\r\n"), conflict("o\r\n", "t\r\n", "b\r\n")];
    expect(composeResult(crlf, [null], "crlf")).toBe(
      "a\r\n<<<<<<< HEAD\r\no\r\n|||||||\r\nb\r\n=======\r\nt\r\n>>>>>>> feat\r\n",
    );
  });

  it("treats missing choices as unchosen and keeps empty sides empty", () => {
    expect(composeResult([conflict("", "t\n", "")], [], "lf")).toBe(
      "<<<<<<< HEAD\n|||||||\n=======\nt\n>>>>>>> feat\n",
    );
  });

  it("writes a bare marker for an empty label", () => {
    const region: Region = { ...conflict("o\n", "t\n"), oursLabel: "", theirsLabel: "" };
    expect(composeResult([region], [null], "lf")).toBe("<<<<<<<\no\n=======\nt\n>>>>>>>\n");
  });
});
