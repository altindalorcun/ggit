// Refuses a release tag that does not match the version in src-tauri/tauri.conf.json.
// Usage: node scripts/check-release-version.mjs <tag>   (exits 1 with a message on mismatch)
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Returns an error message, or null when `tag` is exactly `v` + `configVersion`. */
export function checkReleaseVersion(tag, configVersion) {
  if (tag === `v${configVersion}`) return null;
  return `Release tag "${tag}" does not match tauri.conf.json version ${configVersion} (expected "v${configVersion}").`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const tag = process.argv[2];
  if (!tag) {
    console.error("usage: node scripts/check-release-version.mjs <tag>");
    process.exit(2);
  }
  const confPath = resolve(import.meta.dirname, "../src-tauri/tauri.conf.json");
  const { version } = JSON.parse(readFileSync(confPath, "utf8"));
  const message = checkReleaseVersion(tag, version);
  if (message) {
    console.error(message);
    process.exit(1);
  }
  console.log(`Tag ${tag} matches version ${version}.`);
}
