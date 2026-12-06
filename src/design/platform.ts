/**
 * True when running on macOS. Drives platform conventions such as ⌘ vs Ctrl.
 * Kept as a function (not a constant) so tests can mock it per case.
 */
export function isMac(): boolean {
  if (typeof navigator === "undefined") return false;
  return (
    /Mac|iPhone|iPad/.test(navigator.platform) || /Macintosh|Mac OS X/.test(navigator.userAgent)
  );
}

/**
 * True when running on Windows. Kept as a function (not a constant) so tests can mock it
 * per case.
 */
export function isWindows(): boolean {
  if (typeof navigator === "undefined") return false;
  return /^Win/.test(navigator.platform) || /Windows/.test(navigator.userAgent);
}
