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

  it("never takes the name from the URL's credentials", () => {
    expect(repoNameFromUrl("https://alice:s3cr3t@git.example.com")).toBe("");
    expect(repoNameFromUrl("https://alice:s3cr3t@git.example.com/")).toBe("");
    expect(repoNameFromUrl("https://u:p@h/team/repo.git")).toBe("repo");
    expect(repoNameFromUrl("ssh://git@h:22/team/repo.git")).toBe("repo");
    expect(repoNameFromUrl("git@h:team/repo.git")).toBe("repo");
    expect(repoNameFromUrl("alice:s3cr3t@h:team/repo.git")).toBe("repo");
    expect(repoNameFromUrl("alice:s3cr3t@h")).toBe("");
    // Typed one character at a time: no prefix of the password is ever a name.
    const url = "https://u:hunter2@h/team/repo.git";
    for (let i = 1; i <= url.length; i++) {
      const name = repoNameFromUrl(url.slice(0, i));
      expect(name, url.slice(0, i)).not.toMatch(/hun|u:/);
    }
    expect(repoNameFromUrl("https://u:hun")).toBe("");
    // A URL with no path names nothing: the user types the name.
    expect(repoNameFromUrl("https://git.example.com")).toBe("");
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
    expect(folderNameProblem(".git")).toBe("dotGit");
    expect(folderNameProblem(".GIT")).toBe("dotGit");
    expect(folderNameProblem("repo.git")).toBeNull();
  });
});
