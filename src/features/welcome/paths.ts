/**
 * The repository path inside `url`, without the scheme, host and any `user:password@`,
 * so a name derived from it can never hold a credential. Empty when there is no path.
 */
function urlPath(url: string): string {
  const scheme = /^[^/]*:\/\//.exec(url);
  if (scheme) {
    // `scheme://[userinfo@]host[:port]/path`: everything before the first `/` after the
    // scheme is the authority, the password included even while it is half typed.
    const rest = url.slice(scheme[0].length);
    const slash = rest.indexOf("/");
    return slash === -1 ? "" : rest.slice(slash);
  }
  // Windows and other local paths are all path.
  if (/^[A-Za-z]:[\\/]/.test(url) || /^[\\/.]/.test(url)) return url;
  // scp-like `[user[:password]@]host:path`: drop the user part, then the host.
  const local = url.replace(/^[^/\\]*@/, "");
  if (local !== url && !local.includes(":")) return "";
  const colon = local.indexOf(":");
  const slash = local.search(/[\\/]/);
  if (colon !== -1 && (slash === -1 || colon < slash)) return local.slice(colon + 1);
  return local;
}

/**
 * The folder name a clone of `url` gets by default, as `git clone` picks it: the last
 * path segment, without a trailing `/` or `.git`. Works for `https://h/team/repo.git`,
 * `git@h:team/repo.git` and local paths. Never taken from the URL's credentials: a URL
 * with no path (`https://user:password@host`) gives `""`, and the user names the folder.
 */
export function repoNameFromUrl(url: string): string {
  const path = urlPath(url.trim()).replace(/[\\/]+$/, "");
  const last = path.split(/[\\/]/).pop() ?? "";
  return last.replace(/\.git$/i, "");
}

/** Why `name` can't be a single folder name, or `null` when it can. */
export function folderNameProblem(name: string): "separator" | "dots" | "dotGit" | null {
  if (/[\\/]/.test(name)) return "separator";
  if (name === "." || name === "..") return "dots";
  // A repository's own metadata folder; refused whatever the case (macOS, Windows).
  if (name.toLowerCase() === ".git") return "dotGit";
  return null;
}

/** `name` inside the folder `parent`, joined with the separator `parent` already uses. */
export function joinPath(parent: string, name: string): string {
  const sep = parent.includes("\\") && !parent.includes("/") ? "\\" : "/";
  const base = parent.replace(/[\\/]+$/, "");
  return `${base}${sep}${name}`;
}
