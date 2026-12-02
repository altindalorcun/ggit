# Manual checks

Automated tests cannot cover everything that matters in a desktop app: real window
managers, system WebViews, and a real release build. Run these checks by hand in a
**release build** (`npm run tauri build`, then launch the produced app) unless a check
says otherwise. Record the outcome in the results table at the bottom.

## How to record a result

For each check, fill in the row in the results table:

- **Result**: `pass`, `fail`, or `n/a`, followed by a short note (measured numbers, OS and
  version, anything surprising).
- **Date / build**: the date and the commit SHA or app version you tested.
- If a check fails, open an issue and put its number in the note.

## Prerequisites

- A release build of ggit for the platform under test.
- A normal repository with a few commits, and a text editor of your choice.
- The 100k-commit benchmark repository: `scripts/make-bench-repo.sh` (see `docs/perf.md`).
- For the Linux checks, a Debian machine (or VM) with the WebKitGTK build dependencies.

## Core flow (macOS, release app)

### M1. Open a repository
1. Launch the app and choose Open Repository (or drop a folder).
2. Pick a repository.

Expected: a tab opens, the graph shows commits, and the sidebar lists branches.

### M2. External edit shows a WIP row within 1 s
1. With the repository open, edit a tracked file in an external editor and save.
2. Watch the graph without interacting.

Expected: a WIP row appears at the top of the graph within 1 second, and the file shows in
the Changes list.

### M3. Stage a hunk
1. Select the WIP row, open a modified file's diff.
2. Stage a single hunk.

Expected: only that hunk moves to Staged; the rest stays unstaged. The Command Log shows
the `git apply --cached` (or equivalent) command.

### M4. Commit
1. Enter a message and commit.

Expected: the commit succeeds, the WIP row disappears, and the new commit is at the top of
the graph.

### M5. Graph updates
1. Make another commit from a terminal (`git commit --allow-empty -m test`).

Expected: the graph updates without a manual refresh.

### M6. Command Log shows the commands
1. Open the Command Log (Cmd+J).
2. Review the entries for M3 and M4.

Expected: each git command ggit ran is listed with exit status and duration. With "All
repositories" off, only the active repository's commands appear. Turn it on to also see
other repositories and app-level commands.

### M7. Copy a SHA
1. Select a commit and use the Copy SHA action.
2. Paste into a text field elsewhere.

Expected: the full SHA is pasted (this checks the clipboard in the real system WebView).

### M8. Native accessibility tree (macOS)
1. Launch the release app and note its PID.
2. Run:
   `osascript -e 'tell application "System Events" to tell (first process whose unix id is <PID>) to get entire contents of window 1' | tr ',' '\n'`

Expected: the tabs, the graph, the Changes list, and the Command Log are exposed with
meaningful labels (no unlabeled buttons). Requires an unlocked session and Accessibility
permission for your terminal.

### M9. Time to first rows on the bench repository
1. Generate the bench repo with `scripts/make-bench-repo.sh` (100k commits).
2. Quit ggit, relaunch the release app, and open the bench repo.
3. Measure the time from opening to the first graph rows being visible.

Expected: first rows appear within the target in `docs/perf.md`. Record the measured time.

### M10. Finder/Dock launch uses Homebrew git
1. Quit the app. Launch it from Finder or the Dock (not from a terminal), so it does not
   inherit your shell's PATH.
2. Open the Command Log, turn on "All repositories", and find the app-level
   `git --version` entry.

Expected (pass): the entry has no "(Apple Git-" suffix and its version matches
`/opt/homebrew/bin/git --version` (Apple Silicon) or `/usr/local/bin/git --version`
(Intel).

Fail: the entry shows "(Apple Git-...)", meaning the Xcode/system git was used. If the
entry is missing altogether, record that as a failure of the Command Log backlog (the
startup entry must be recoverable), not as a pass.

## Working copy

### M11. Changes-list focus after Stage
1. In the Changes list, stage a file using the keyboard and the row button.
2. Repeat after activating a row action (Stage, Unstage, Discard) with Enter or Space.

Expected: focus stays in the list on a sensible neighbouring row; it is never lost to the
page body. Test in WKWebView (macOS) and WebKitGTK (Linux).

### M12. WIP row connector with HEAD behind origin/main
1. In a repository with an upstream, reset the local branch behind `origin/main`
   (`git reset --hard HEAD~2`, keeping the remote ref) and make a working-copy change.

Expected: the WIP row's connector line is drawn to HEAD, not to `origin/main`, and the
graph looks right with no stray lines.

### M13. Command Preview for Stage All on a large tree
1. Use a working tree with thousands of changed files (see `scripts/make-bench-worktree.sh`).
2. With Command Preview on, choose Stage All.

Expected: the preview shows the collapsed form of the command rather than thousands of
paths, the dialog stays responsive, and Run stages everything.

### M14. Commit composer
1. Press Cmd+Enter (Ctrl+Enter on Linux) with a message and staged changes.
2. Tick Amend and confirm the previous message and the amended commit.
3. On a machine or account with no `user.name`/`user.email` configured
   (e.g. `GIT_CONFIG_GLOBAL=/dev/null`), try to commit.

Expected: the shortcut commits; amend rewrites the last commit; with no identity, the
composer shows the help explaining how to set `user.name` and `user.email` instead of a
raw git error.

### M15. Linux file watcher (Debian)
1. Run `scripts/linux-check.sh` for the automated part and note its result.
2. In the app on Debian, edit a file externally, create a new file, and delete one.

Expected: the script passes, and the WIP row and Changes list update within 1 second for
each change, with idle CPU near zero afterwards.

## Branches, tags, stash and merge

### M16. Command palette in the native window
1. Press Cmd+K (Ctrl+K on Linux) with focus on a graph row, then again with focus in the
   commit message field.
2. Type a query, move with the arrow keys and run an Action with Enter. Open the palette
   again and press Esc.
3. Choose Check Out Branch…, then press Esc, and once more Backspace on an empty query.
4. Switch to an input method that composes text (Japanese or Pinyin, for example) and
   type in the palette. Press Enter and Esc while a composition is still open.
5. With focus in a text field, press Cmd+J, Cmd+Shift+N, Cmd+Shift+S and Cmd+Shift+P.

Expected: the palette opens at the top centre with focus in its search field, and the
results update as you type. Esc and Backspace go back one step from the picker. Closing
the palette returns focus to the element that had it. During a composition, Enter and Esc
only confirm or cancel the composition: they never run an Action or close the palette.
Shortcuts other than Cmd+K do nothing while focus is in a text field or a dialog is open.

### M17. Context menu from the Menu key (Linux)
1. On Linux, focus a branch in the sidebar and press the Menu key, then Shift+F10.
2. Repeat on a graph row.

Expected: the context menu opens at the focused row. The arrow keys move through its
items, and Esc closes it and returns focus to the row.

### M18. Checkout with conflicting changes
1. Change a file that differs between the current branch and another branch, without
   committing.
2. Check out the other branch from the sidebar or the palette.

Expected: git refuses the checkout. ggit shows a translated message that lists the files
git named, with a "Stash changes" action, and the working copy is unchanged. Local changes
that don't conflict carry over silently, as they do in git.

### M19. Merge conflict banner and Abort
1. Make two branches that change the same line, then merge one into the other.
2. Choose Abort Merge in the banner and confirm.

Expected: a Merge in progress banner shows the number of conflicted files, and other write
Actions are disabled with the reason. Abort asks first, then restores the state from
before the merge. The graph, status and refs refresh, and no control is left disabled.

### M20. Remote with a `/` in its name
1. Add a remote named `team/alpha` and fetch it, or create a ref by hand with
   `git update-ref refs/remotes/team/alpha/feature/x HEAD`.
2. Check out `team/alpha/feature/x`, then merge it from another branch.

Expected: the sidebar lists `feature/x` under `team/alpha`. Checking it out creates a
local `feature/x` that tracks `team/alpha/feature/x`, and the merge names the right branch.

## Known behaviour

- When a status read finds stat-only changes, ggit runs `git update-index -q --refresh`
  in the background, which briefly takes `.git/index.lock`. A git command run in a
  terminal at that exact moment can fail with "index.lock exists"; running it again
  works. The refresh is throttled (at most every 30 s, backing off exponentially up to
  10 minutes) and is roughly what `git status` itself does.

## Results

| ID | Check | Platform | Date / build | Result |
| --- | --- | --- | --- | --- |
| M1 | Open a repository | macOS | | |
| M2 | External edit shows WIP row within 1 s | macOS | | |
| M3 | Stage a hunk | macOS | | |
| M4 | Commit | macOS | | |
| M5 | Graph updates after an external commit | macOS | | |
| M6 | Command Log shows the commands (per-repo filter and All toggle) | macOS | | |
| M7 | Copy SHA works in WKWebView | macOS | | |
| M8 | Native AX dump of the main window | macOS | | |
| M9 | Release-app time-to-first-rows on the 100k-commit bench repo | macOS | | |
| M10 | Finder/Dock launch uses Homebrew git | macOS | | |
| M11 | Changes-list focus recovery after Stage and keyboard row actions | macOS (WKWebView), Linux (WebKitGTK) | | |
| M12 | WIP row connector with HEAD behind origin/main | macOS | | |
| M13 | Command Preview collapsed form for Stage All on a large tree | macOS | | |
| M14 | Commit composer: Cmd+Enter, amend, identity help | macOS | | |
| M15 | Linux watcher on Debian (`scripts/linux-check.sh` + manual) | Linux | | |
| M16 | Command palette in the native window: focus return, IME, shortcuts in text fields | macOS, Linux | | |
| M17 | Context menu from the Menu key and Shift+F10 | Linux | | |
| M18 | Checkout with conflicting changes: files listed, nothing lost | macOS | | |
| M19 | Merge conflict banner and Abort | macOS | | |
| M20 | Remote with a `/` in its name: grouping, checkout, merge | macOS | | |
