import { describe, expect, it } from "vitest";
import { folderNameProblem, joinPath, repoNameFromUrl } from "./paths";

describe("clone paths", () => {
  it("names a clone after the URL's last path segment, without .git", () => {
    expect(repoNameFromUrl("https://h/team/repo.git")).toBe("repo");
    expect(repoNameFromUrl("git@h:team/my-app.git")).toBe("my-app");
    expect(repoNameFromUrl("https://h/team/site/")).toBe("site");
    expect(repoNameFromUrl("  ssh://h/x/tool.git/  ")).toBe("tool");
    expect(repoNameFromUrl("C:\\src\\proje")).toBe("proje");
    expect(repoNameFromUrl("")).toBe("");
  });

  it("joins with the separator the parent uses", () => {
    expect(joinPath("/work", "repo")).toBe("/work/repo");
    expect(joinPath("/work/", "repo")).toBe("/work/repo");
    expect(joinPath("/", "repo")).toBe("/repo");
    expect(joinPath("C:\\Users\\me", "çalışma alanı")).toBe("C:\\Users\\me\\çalışma alanı");
  });

  it("refuses a folder name that is a path", () => {
    expect(folderNameProblem("repo")).toBeNull();
    expect(folderNameProblem("a/b")).toBe("separator");
    expect(folderNameProblem("a\\b")).toBe("separator");
    expect(folderNameProblem("..")).toBe("dots");
  });
});
