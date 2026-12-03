/**
 * The folder name a clone of `url` gets by default, as `git clone` picks it: the last
 * path segment, without a trailing `/` or `.git`. Works for `https://h/team/repo.git`,
 * `git@h:team/repo.git` and local paths.
 */
export function repoNameFromUrl(url: string): string {
  const trimmed = url.trim().replace(/[\\/]+$/, "");
  const last = trimmed.split(/[\\/:]/).pop() ?? "";
  return last.replace(/\.git$/i, "");
}

/** Why `name` can't be a single folder name, or `null` when it can. */
export function folderNameProblem(name: string): "separator" | "dots" | null {
  if (/[\\/]/.test(name)) return "separator";
  if (name === "." || name === "..") return "dots";
  return null;
}

/** `name` inside the folder `parent`, joined with the separator `parent` already uses. */
export function joinPath(parent: string, name: string): string {
  const sep = parent.includes("\\") && !parent.includes("/") ? "\\" : "/";
  const base = parent.replace(/[\\/]+$/, "");
  return `${base}${sep}${name}`;
}
