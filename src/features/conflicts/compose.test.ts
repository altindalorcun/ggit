import { describe, expect, it } from "vitest";
import type { Eol } from "../../ipc/bindings/Eol";
import type { Region } from "../../ipc/bindings/Region";
import { composeResult, countMarkers } from "./compose";
import type { RegionsText } from "./compose";

const common = (text: string): Region => ({ kind: "common", text });

type Conflict = Extract<Region, { kind: "conflict" }>;

function conflict(ours: string, theirs: string, base: string | null = null): Conflict {
  return { kind: "conflict", ours, theirs, base, oursLabel: "HEAD", theirsLabel: "feat" };
}

function textOf(regions: Region[], eol: Eol, extra: Partial<RegionsText> = {}): RegionsText {
  return {
    kind: "regions",
    eol,
    regions,
    markerSize: 7,
    oursNoFinalNewline: false,
    theirsNoFinalNewline: false,
    ...extra,
  };
}

describe("composeResult", () => {
  const regions = [
    common("a\n"),
    conflict("o1\n", "t1\n"),
    common("b\n"),
    conflict("o2\n", "t2\n"),
  ];
  const lf = textOf(regions, "lf");

  it("takes the common text verbatim and the chosen side of each conflict", () => {
    expect(composeResult(lf, ["ours", "theirs"])).toBe("a\no1\nb\nt2\n");
    expect(composeResult(lf, ["theirs", "ours"])).toBe("a\nt1\nb\no2\n");
  });

  it("puts ours then theirs for Both", () => {
    expect(composeResult(lf, ["both", "both"])).toBe("a\no1\nt1\nb\no2\nt2\n");
  });

  it("inserts the file's line break after an ours without a final one (Both)", () => {
    const unterminated = [conflict("o", "t\r\n")];
    expect(composeResult(textOf(unterminated, "crlf"), ["both"])).toBe("o\r\nt\r\n");
    expect(composeResult(textOf(unterminated, "mixed"), ["both"])).toBe("o\nt\r\n");
    expect(composeResult(textOf([conflict("o", "t\n")], "lf"), ["both"])).toBe("o\nt\n");
    expect(composeResult(textOf([conflict("o", "t")], "none"), ["both"])).toBe("o\nt");
  });

  it("adds nothing between an empty ours and theirs (Both)", () => {
    expect(composeResult(textOf([conflict("", "t\n")], "lf"), ["both"])).toBe("t\n");
  });

  it("keeps CRLF text byte for byte", () => {
    const crlf = textOf([common("a\r\n"), conflict("o\r\n", "t\r\n"), common("z\r\n")], "crlf");
    expect(composeResult(crlf, ["ours"])).toBe("a\r\no\r\nz\r\n");
    expect(composeResult(crlf, ["both"])).toBe("a\r\no\r\nt\r\nz\r\n");
  });

  it("keeps an unchosen conflict's markers, with the file's line break", () => {
    expect(composeResult(lf, ["ours", null])).toBe(
      "a\no1\nb\n<<<<<<< HEAD\no2\n=======\nt2\n>>>>>>> feat\n",
    );
    const crlf = textOf([common("a\r\n"), conflict("o\r\n", "t\r\n", "b\r\n")], "crlf");
    expect(composeResult(crlf, [null])).toBe(
      "a\r\n<<<<<<< HEAD\r\no\r\n|||||||\r\nb\r\n=======\r\nt\r\n>>>>>>> feat\r\n",
    );
  });

  it("writes the markers as long as the path's conflict-marker-size", () => {
    const sized = textOf([conflict("o\n", "t\n", "b\n")], "lf", { markerSize: 10 });
    expect(composeResult(sized, [null])).toBe(
      "<<<<<<<<<< HEAD\no\n||||||||||\nb\n==========\nt\n>>>>>>>>>> feat\n",
    );
    expect(countMarkers(composeResult(sized, [null]), 10)).toBe(4);
    expect(countMarkers(composeResult(sized, [null]), 7)).toBe(0);
  });

  it("treats missing choices as unchosen and keeps empty sides empty", () => {
    expect(composeResult(textOf([conflict("", "t\n", "")], "lf"), [])).toBe(
      "<<<<<<< HEAD\n|||||||\n=======\nt\n>>>>>>> feat\n",
    );
  });

  it("writes a bare marker for an empty label", () => {
    const region: Region = { ...conflict("o\n", "t\n"), oursLabel: "", theirsLabel: "" };
    expect(composeResult(textOf([region], "lf"), [null])).toBe("<<<<<<<\no\n=======\nt\n>>>>>>>\n");
  });

  describe("a file that ends in a conflict", () => {
    // git added a final newline to each side whose stage has none (as the backend's R3).
    const ending = [common("a\n"), conflict("OURS\n", "THEIRS\n")];

    it("drops the line break git added to ours when the result ends with ours", () => {
      const text = textOf(ending, "lf", { oursNoFinalNewline: true });
      expect(composeResult(text, ["ours"])).toBe("a\nOURS");
      // Theirs' stage ends with a newline: kept.
      expect(composeResult(text, ["theirs"])).toBe("a\nTHEIRS\n");
      expect(composeResult(text, ["both"])).toBe("a\nOURS\nTHEIRS\n");
    });

    it("drops the line break git added to theirs when the result ends with theirs", () => {
      const text = textOf(ending, "lf", { theirsNoFinalNewline: true });
      expect(composeResult(text, ["theirs"])).toBe("a\nTHEIRS");
      expect(composeResult(text, ["both"])).toBe("a\nOURS\nTHEIRS");
      expect(composeResult(text, ["ours"])).toBe("a\nOURS\n");
    });

    it("looks at ours for Both when theirs is empty, and strips CRLF whole", () => {
      const text = textOf([common("a\r\n"), conflict("OURS\r\n", "")], "crlf", {
        oursNoFinalNewline: true,
      });
      expect(composeResult(text, ["both"])).toBe("a\r\nOURS");
      expect(composeResult(text, ["theirs"])).toBe("a\r\n");
    });

    it("keeps the markers' line break while the last conflict is unchosen", () => {
      const text = textOf(ending, "lf", { oursNoFinalNewline: true, theirsNoFinalNewline: true });
      expect(composeResult(text, [null])).toBe(
        "a\n<<<<<<< HEAD\nOURS\n=======\nTHEIRS\n>>>>>>> feat\n",
      );
    });
  });
});

describe("countMarkers", () => {
  it("counts every marker line of the size, in a block or stray", () => {
    const block = "a\n<<<<<<< HEAD\nO\n||||||| base\nB\n=======\nT\n>>>>>>> feat\nz\n";
    expect(countMarkers(block, 7)).toBe(4);
    expect(countMarkers(">>>>>>> x\r\n=======\n", 7)).toBe(2);
  });

  it("ignores longer runs, a labelled separator and plain text, as the backend does", () => {
    expect(countMarkers("<<<<<<<< x\n======= x\nresolved\n", 7)).toBe(0);
    expect(countMarkers("<<<<<<<<<< HEAD\n=======\n", 10)).toBe(1);
    expect(countMarkers("", 7)).toBe(0);
    // A last line without `\n` keeps its `\r`.
    expect(countMarkers("x\n=======\r", 7)).toBe(0);
  });
});
