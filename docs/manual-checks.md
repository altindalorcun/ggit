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
   (e.g. `GIT_CONFIG_GLOBAL=/dev/null`), try to commit. An empty global config may not be
   enough: git can still invent an identity from the user and host names (on a Mac with a
   dotted hostname such as `name@Machine.local` it commits). To reproduce "Please tell me
   who you are" there, point `GIT_CONFIG_GLOBAL` at a scratch file that sets
   `user.useConfigOnly=true` (`[user]` / `useConfigOnly = true`).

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

## Remotes

### M21. Clone over HTTPS with credential prompts (native window)
1. Make sure git has no stored credentials for a private HTTPS repository (or use a
   credential helper that asks).
2. Choose Clone Repository on the Welcome Screen, enter the repository's HTTPS URL, pick a
   location and keep the suggested folder name.
3. Press Clone, then Run in the Command Preview. Answer the username and password prompts.

Expected: the credential prompts appear in ggit's own dialog, which names the clone
("Cloning <name> is asking:"). The password field hides what you type. The clone shows its
progress in the dialog, then opens as a new Repository Tab. Neither the password nor the
token appears in the Command Log.

### M22. ssh first-connect host-key confirmation
1. Remove the host from `~/.ssh/known_hosts` (or use a host you never connected to).
2. Clone or fetch from it over ssh.

Expected: ggit shows the whole host-key question with the fingerprint in a monospaced
font, and Reject has the initial focus. Accept continues the operation and adds the host to
`known_hosts`; Reject ends it with a clear error and adds nothing.

### M23. Cancel a large clone
1. Clone a large repository into a new folder.
2. While it shows progress, press Cancel Clone.

Expected: the dialog returns to its editable form right away, no `git` process is left
running, and the folder the clone created is gone. Repeat with an empty folder that
existed before: the folder stays and is still empty.

### M24. Pull on diverged history, with "remember"
1. In a repository with `pull.rebase` and `pull.ff` unset, make a local commit and push a
   different commit to the upstream from another clone.
2. Pull. In the dialog, tick "Remember my choice for this repository" and choose Merge
   (or Rebase).
3. Diverge again and pull once more.

Expected: the first pull stops without touching the working copy and asks Merge or
Rebase. After the choice, `git config --local pull.rebase` holds it, and the second pull
follows it without asking.

### M25. Force push with lease against a moved remote
1. Rewrite the current branch's last commit (amend) so that a normal push is rejected.
2. Choose Force Push and leave the Risky Action dialog open.
3. From another clone, push a new commit to the same branch.
4. Confirm the force push. Repeat once more, this time running `git fetch` in a terminal
   between steps 3 and 4.

Expected: the Risky Action dialog says how many remote commits would be overwritten. Once
the remote moved, the force push is refused with a clear message (git's stale-info error
without the fetch, `planExpired` with it), and the remote keeps the other clone's commit.

### M26. Linux askpass under Wayland and X11 with an ssh-agent passphrase
1. On Linux, add a passphrase-protected key to a fresh `ssh-agent` session without
   unlocking it (or run with no agent), once under a Wayland session and once under X11.
2. Fetch or clone over ssh from ggit started from the desktop (not a terminal).

Expected: the passphrase prompt appears in ggit's dialog, never in the terminal or a
separate system window. The operation continues after the passphrase, and fails with a
clear error when the prompt is cancelled.

## Conflicts

### M27. Resolve by hunk in the native window, including a CRLF file
1. Make two branches that change the same lines of two files, one of them with CRLF line
   endings (`printf 'a\r\nb\r\n'`, committed with `core.autocrlf=false`), and merge one
   into the other.
2. In the Changes panel, select the first conflicted file. In the Conflict View choose
   Use Ours, Use Theirs or Use Both for each conflict, then Save and Mark Resolved.
3. Do the same for the CRLF file, once with choices only and once through Edit Result.
4. With no file left conflicted, choose Commit Merge in the banner and commit.

Expected: each conflict is a card with both sides labelled by branch; Save is enabled only
once every conflict has a choice. After saving, the view closes and focus moves to the next
conflicted row. `git diff --cached` shows only the chosen lines; the CRLF file keeps CRLF
on every line (`file` or `od -c`) and its final-newline state. Commit Merge selects the
WIP row and focuses the Summary, which holds git's merge message; the commit has two
parents.

### M28. External mergetool opens, and Cancel stops the wait
1. Set `git config merge.tool opendiff` (macOS) or `meld` (Linux), then make a conflict.
2. Choose Open in Mergetool in the Conflict View (or in the conflicted row's menu).
3. Save the merge in the tool and quit it. Repeat, and this time press Cancel in the
   Conflict View while the tool is open.
4. Unset `merge.tool` and `merge.guitool` and open the Conflict View again.

Expected: the tool opens on the file and the view shows "Waiting for opendiff…" with
Cancel; other write controls wait. Quitting after saving resolves the file and closes the
view. Cancel ends the wait at once ("Stopped waiting for the mergetool"), the file stays
conflicted, and no `git mergetool` process is left. With no tool configured, Open in
Mergetool is disabled and its tooltip says to set merge.tool.

Known limit: GUI launchers that hand off to another process (macOS `opendiff` → FileMerge,
`code --wait`, `bcomp`) may stay open after Cancel; ggit stops waiting but cannot close
that window.

Windows: not offered yet. Cancel can't stop the tool there (no job object kills its
process tree), so Open in Mergetool is disabled with the tooltip "The external mergetool
isn't supported on Windows yet", and the backend refuses the plan (`mergetoolUnavailable`).
On Windows, check only that the button is disabled with that tooltip.

### M29. Pull --rebase conflict, resolve, Continue Rebase
1. Make a local commit and push a conflicting commit to the upstream from another clone.
2. Pull with Rebase (`pull.rebase=true`, or Rebase in the diverged dialog).
3. Resolve the conflicted file in the Conflict View.
4. Choose Continue Rebase in the banner.

Expected: the banner says a rebase is in progress, and Continue Rebase is disabled with
"Resolve all conflicts first." while a file is conflicted (and with the unstaged-changes
reason while a tracked file has unstaged changes). The composer is disabled with "Continue
Rebase commits your staged changes". Take Ours shows the upstream's side (Ours is the
branch being built on). Continue Rebase runs `git rebase --continue` without opening an
editor; the banner goes, and the graph shows the local commit on top of the upstream.

### M30. Stash pop conflict resolved with Take Theirs
1. Stash a change to a file, commit a conflicting change to the same lines, then Pop Stash.
2. In the Changes panel, open the conflicted row's menu (right-click, or the Menu key) and
   choose Take Theirs.

Expected: the pop reports conflicts calmly and the stash is kept. Take Theirs runs
`git checkout --theirs -- <file>` then `git add -A -- <file>` (the Command Preview lists
both); the file then holds the stashed version and leaves the Conflicts section. Selecting
two conflicted rows and choosing Take Theirs resolves both in one plan.

### M31. Turkish locale pass over the Conflict View
1. Switch the app to Turkish and repeat a merge conflict.
2. Go through the Conflicts section, the row menu, the Conflict View, the banner and the
   composer, including the disabled reasons and tooltips.

Expected: every label is Turkish in the formal register, with "merge", "rebase" and
"commit" kept as git terms; Ours/Theirs read "Bizimkini al" / "Onlarınkini al"; nothing is
cut off or overlaps at the window's minimum width; tooltips still show the git commands.

## First run, Settings and Tutorial (Phase 6)

### M32. Full Tutorial run on the release build (macOS, English)
Setup: a release build launched from Finder, with the app language set to English (Settings >
Language), and no Tutorial in progress. The Practice Repository lives in
`~/Library/Application Support/dev.goldenbranch.ggit/practice/<uuid>` (the app data dir plus
`practice`).
1. On the Welcome Screen, choose Start Tutorial. A Practice Repository opens in a tab with a
   "Practice" badge, and the Tutorial panel shows "Mission 1 of 11".
2. Complete all eleven Missions in order, using only the real UI.
3. During the commit Missions, check that the Tutorial panel never covers the commit composer,
   and narrow the window to its minimum width (960 px) and check the panel still leaves the
   composer and the highlighted target reachable.
4. Check the "Practice" badge is vertically aligned with the other tabs' labels and close
   buttons.
5. On the "Tutorial complete" screen choose Keep It. Check the panel disappears and the folder
   `.../practice/<uuid>` is still on disk. Then start the Tutorial again from the Welcome Screen
   or Help > ggit Tutorial.
6. Work to the "Tutorial complete" screen again and choose Delete Practice Repository (the
   Tutorial options menu's End Tutorial does the same mid-run, after a confirmation).

Expected: each Mission completes only when its real Git state is reached; the spotlight points
at the right control; the panel never hides the composer. After step 5 the Keep It panel is
gone and the folder remains; starting again deletes the kept folder and creates a fresh one
(a new `<uuid>`) back at Mission 1. After step 6 the Tutorial panel is gone and no folder is
left under `.../practice/` (`ls` shows it empty or absent).

### M33. First launch with an empty global Git config
1. In a terminal: `export GIT_CONFIG_GLOBAL=$(mktemp)`, then launch the release binary from that
   same shell: `target/release/ggit` (or `.../ggit.app/Contents/MacOS/ggit`).
2. The Welcome Screen shows the "Tell Git who you are" card with "Set Up Identity…". Enter a
   name and email and save.
3. Run `cat "$GIT_CONFIG_GLOBAL"`: it must contain `[user]` with that name and email.
4. Open any repository, stage a change and commit.

Expected: the card appears only while identity is missing and goes away after saving; the
values are written to that file (and the Command Log shows the `git config --global` runs); the
commit succeeds with that identity.

### M34. Settings: Türkçe + Dark, relaunch, native menu (macOS)
1. Open Settings with the app menu's Settings... item and, separately, with Cmd+, (each must open
   it exactly once). Set Language to Türkçe and Theme to Dark.
2. Quit and relaunch. Watch the very first frame of the window: there must be no light theme and
   no English text flash before the Türkçe + Dark UI appears.
3. Open the native menu bar: the items read Düzen, Görünüm, Pencere, Yardım, the app menu has
   "Ayarlar…" and Yardım has "ggit Eğitimi". Focus a text field (the commit Summary), type some
   text, select it, and use Düzen > Kopyala then Düzen > Yapıştır (the Edit items are native
   system items, so their wording follows the system language).
4. Press Cmd+K once: the Command Palette opens (one palette, not two, and not toggled shut).
   Press Esc, then Cmd+J once: the Command Log opens; press Cmd+J again and it closes. Repeat
   Cmd+K and Cmd+J with a text field focused.

Expected: both settings persist across relaunch with no flash. The native menu is Turkish right
after the language change and after relaunch. Cmd+, opens Settings once, Cmd+K opens the
palette once and Cmd+J toggles the log once per press (no double-fire from the WKWebView
accelerator being consumed twice). Copy and paste work in the text field.

### M35. External editor and Show in Finder (macOS)
Prerequisite: the VS Code `code` shell command is installed and on a login-shell PATH
(VS Code > Command Palette > "Shell Command: Install 'code' command in PATH").
1. Launch the app from Finder (not from a terminal). In Settings > External editor, enter
   `code`.
2. In a repository with an unstaged change, open a file's menu in the Changes list and choose
   Open in Editor.
3. Choose Show in Finder on the same file.
4. To make a deleted file: with that change still listed in Changes, delete the file from a
   terminal (`rm`), then choose Show in Finder on its row.

Expected: the file opens in VS Code even though a Finder-launched app has a minimal PATH. Show
in Finder reveals the file. For the deleted file an error shows with neutral copy ("ggit couldn't
open or show this file ..."), not the editor-setting message. With the editor setting empty,
Open in Editor opens a text file in TextEdit (`open -t`) and never runs a `.command` or
executable file.

### M36. Mergetool picker with no `merge.tool` (macOS)
Prerequisite: Xcode (or its command line tools with FileMerge) installed so `opendiff` exists
(`which opendiff`).
1. In a repository with no `merge.tool` in any Git config, create a merge conflict.
2. In Settings, set Mergetool to `opendiff`, then choose Open in Mergetool on the conflicted
   file and run the Command Preview.
3. While FileMerge is open and ggit says "Waiting for opendiff…", click Cancel in the Conflict
   View.

Expected: the picker applies `opendiff` without needing `merge.tool`; FileMerge opens; Cancel
stops the wait ("Stopped waiting for the mergetool"), re-enables the other actions and returns
focus to Open in Mergetool.

### M37. Linux Help button and Ctrl+, (Debian 12)
Run the release build by hand on Debian 12. `scripts/linux-check.sh` is not a substitute: it runs
the automated tests and clippy, it does not exercise the UI.
1. Press Ctrl+, and use the in-window Help button (Linux has no native menu).

Expected: Ctrl+, opens Settings exactly once; the Help button offers ggit Tutorial; both are
keyboard reachable.

### M38. Install the .dmg on a clean Mac (macOS)
Prerequisite: a Mac without the dev environment (no Rust, Node or Homebrew git needed), and the `.dmg` from a
release build (`CI=true npm run tauri build -- --target universal-apple-darwin --bundles app,dmg`).
1. Open the `.dmg` and drag ggit to Applications.
2. Launch it from Finder. The build is unsigned: if macOS blocks it, open System Settings > Privacy & Security
   and choose Open Anyway.
3. Open Settings or the Command Log and look at the first git entry (`git --version`).

Expected: the app launches after the Open Anyway step, and git is found even though a Finder launch has a
minimal PATH (login-shell PATH resolution); a missing git shows the first-run git screen, not a crash.

### M39. Universal app under Intel or Rosetta (macOS)
Prerequisite: an Intel Mac, or an Apple-silicon Mac with Rosetta.
1. Run `lipo -archs ggit.app/Contents/MacOS/ggit` (expect `x86_64 arm64`).
2. Launch the app on the Intel Mac, or on Apple silicon with Get Info > "Open using Rosetta" ticked.
3. Open a repository and stage and commit a change.

Expected: the app launches and works in both architectures; the log line `ggit 0.1.0 on macos/x86_64` appears
under Rosetta.

### M40. Install the .deb on desktop Linux (Debian 12 or Ubuntu 22.04)
Prerequisite: a desktop session (not Docker/Xvfb) and `ggit_<v>_<arch>.deb`.
1. `sudo apt install ./ggit_<v>_<arch>.deb` (this pulls in `git`).
2. Launch ggit from the application grid.
3. Check the icon in the grid, the dock/taskbar and the window.
4. Open Help (the in-window Help button on Linux) > Show Log File.

Expected: the install succeeds and `git` is installed with it; the app launches with its icon; Show Log File
opens the folder holding `ggit.log` (`~/.local/share/dev.goldenbranch.ggit/logs`).

### M41. AppImage on desktop Linux (Debian 12 or Ubuntu 22.04)
Run on the same machine as M40.
1. `chmod +x ggit_<v>_<arch>.AppImage` and run it. On these releases `libfuse2` is needed
   (`sudo apt install libfuse2`); without it run `./ggit_<v>_<arch>.AppImage --appimage-extract-and-run`.
2. Open a repository and check Show Log File.

Expected: the app launches both ways and works like the `.deb` install.

### M42. Keyboard-only pass with a screen reader (macOS VoiceOver, Linux Orca)
1. With a screen reader on, use only the keyboard: Welcome Screen > open a repository > move through the graph
   rows > stage a file > write a message and commit > open the Push dialog.
2. In the graph, listen to a few rows.

Expected: every step is reachable with the keyboard, focus is always visible and never lost, dialogs return focus
when closed, and each graph row is read with its summary, author, date and refs.

### M43. 20 open tabs (macOS, Linux)
1. Open 20 repositories (or the same one from different folders) so the tab strip overflows.
2. Switch to a tab far to the right with Cmd/Ctrl+number or by opening a new one; scroll the strip with the mouse
   wheel and a trackpad.

Expected: the active tab stays visible in the strip, the wheel scrolls it sideways, and no tab is unreachable.

## Known behaviour

- When a status read finds stat-only changes, ggit runs `git update-index -q --refresh`
  in the background, which briefly takes `.git/index.lock`. A git command run in a
  terminal at that exact moment can fail with "index.lock exists"; running it again
  works. The refresh is throttled (at most every 30 s, backing off exponentially up to
  10 minutes) and is roughly what `git status` itself does.

## Results

| ID | Check | Platform | Date / build | Result |
| --- | --- | --- | --- | --- |
| M1 | Open a repository | macOS | 2026-12-02 / c45779c | pass: automated via AX. Opened a 5-commit scratch repo through Open Repository + the native open sheet (Cmd+Shift+G). Tab "repo1" opened, graph rows present, sidebar lists `feature` and `main` (current). Graph lines (canvas) not visually verified (no screen capture). |
| M2 | External edit shows WIP row within 1 s | macOS | 2026-12-02 / c45779c | pass: automated via AX. Shell edit of a tracked file → WIP row ("Uncommitted changes") in the AX tree 226-233 ms after the write started (3 runs, 50 ms polling); the file appears in the Changes list (Unstaged). |
| M3 | Stage a hunk | macOS | 2026-12-02 / c45779c | pass: automated via AX. a.txt with 2 hunks; AXPress "Stage hunk" on the first → Command Preview shows `git apply --cached --whitespace=nowarn -` → Run. `git diff --cached` has only the first hunk; the second stays unstaged; file listed under both Staged and Unstaged. |
| M4 | Commit | macOS | 2026-12-02 / c45779c | pass: automated via AX. Typed summary, Cmd+Enter → preview (`git -c i18n.commitEncoding=UTF-8 commit --cleanup=whitespace --file=-`) → Run; `git log -1` = "M4 commit from ggit", new commit at top. Second commit via the Commit button with everything staged: WIP row gone, tree clean. |
| M5 | Graph updates after an external commit | macOS | 2026-12-02 / c45779c | pass: automated via AX. `git commit --allow-empty` from the shell, 3 runs: new subject appeared in the graph 242-251 ms after the command started, no refresh. |
| M6 | Command Log shows the commands (per-repo filter and All toggle) | macOS | 2026-12-02 / c45779c | pass: automated via AX. Cmd+J opens the log; entries show command, status ("Succeeded"), duration; expanded entry shows exit code 0 and directory. All repositories off: only the active repo (repo2) entries; on: repo1/repo2 entries tagged by repo plus app-level `git --version`. |
| M7 | Copy SHA works in WKWebView | macOS | 2026-12-02 / c45779c | pass: automated via AX. Detail panel "Copy SHA" → `pbpaste` = full 40-char SHA, identical to `git rev-parse HEAD`; "Copied" status shown. (The row context menu has no Copy SHA item; the detail button was used.) |
| M8 | Native AX dump of the main window | macOS | 2026-12-02 / c45779c | pass: automated via AX. Full dump (tabs, graph grid, Changes list, composer, Command Log): every button/checkbox/text field/popup has a label. Only nameless elements: graph AXRow elements (row text is in the cells) and the native traffic-light buttons (labelled by role description). |
| M9 | Release-app time-to-first-rows on the 100k-commit bench repo | macOS | 2026-12-02 / c45779c | pass: automated via AX. 100k bench repo, fresh launch each run, open → first row text in AX: via Open sheet button 720/721/733 ms (median 721 ms); via Recent entry 417/422/426 ms (median 422 ms). Target < 1 s (docs/perf.md). ~70 ms polling resolution. |
| M10 | Finder/Dock launch uses Homebrew git | macOS | 2026-12-02 / c45779c | n/a: Homebrew git is not installed on this Mac (`/opt/homebrew/bin/git` and `/usr/local/bin/git` missing; `which -a git` = `/usr/bin/git`). App launched via `open -n` (parent launchd): app-level `git --version` entry present = "git version 2.54.0 (Apple Git-157)", matching `/usr/bin/git`. Re-run after `brew install git`. |
| M11 | Changes-list focus recovery after Stage and keyboard row actions | macOS (WKWebView), Linux (WebKitGTK) | macOS: 2026-12-02 / c45779c (release); Linux: 2026-12-02 / c45779c (debug build); macOS re-check: 2026-12-02 / 7700cb6 (release) | macOS: **fail** (release app, WKWebView, automated via AX, Command Preview on). Stage via the row's Stage button with Enter (f2 → focus on f3) and with Space (f4 → f5), and Unstage via the button with Enter (focus to the next Staged row): pass. Fails: (1) Space on a row, then Run in Command Preview: focus goes to the main region (`repo-panel` tabpanel), 2/2. (2) Discard via the row's button (Space or Enter), then confirm in the Risky dialog: focus goes to the main region, 2/2. Never lost to the body. Preview-off not tested: the app has no control to turn the preview back on once "Don't show this again" is ticked. Linux: **fail** (WebKitGTK 2.50.6, Debian 12 in Docker/Xvfb, automated via AT-SPI). Stage/Unstage via the row button (Enter, Space, mouse) keeps focus on the neighbouring row, with or without Command Preview, and so does Space on a row with Preview off. Fails: (1) Space on a row, then Run in Command Preview: focus goes to the main region (graph tabpanel), 4/4. (2) Discard, then confirm: focus goes to the main region, 3/3, with Preview on or off. (3) After (2), the next Unstage via the button puts focus on a row in the Unstaged list, 2/2. Never lost to body. **Re-check after Task 4.0c (macOS, release 7700cb6, automated via AX, Command Preview on): pass.** Space on f1 + Run → focus on f2 (Unstaged); Space on f2 + Run → f3; Discard f3 via row button (Space) + confirm (Space) → f4; Discard f4 (Enter) + confirm (Enter) → f5; then Unstage staged f1 via button (Enter) + Run → f2 in **Staged** (the follow-on case); Space on the last staged row f2 + Run → f6, the last Unstaged row; Stage button (Space) on f5 + Run → f6. Never the main region or the body. Linux not re-run. |
| M12 | WIP row connector with HEAD behind origin/main | macOS | 2026-12-02 / c45779c | pass (AX part): automated via AX. Bare remote + clone, `main` reset to `HEAD~2` behind `origin/main` ("2 commit geride (upstream: origin/main)"), one file edited. Graph rows in order: WIP ("Uncommitted changes", row 0), `conflict-br`, `other`, `origin/main` c5 (row 3), c4, `main` c3 (HEAD, row 5): HEAD and `origin/main` are distinct rows, HEAD below `origin/main`. The connector line itself is canvas: visual not verifiable (no screen capture). |
| M13 | Command Preview collapsed form for Stage All on a large tree | macOS | 2026-12-02 / c45779c | pass: automated via AX. `make-bench-worktree.sh` with 5,000 files, then every file edited: 5,025 unstaged paths. Stage All → Command Preview in 114 ms, titled "Run these Git commands?", showing only the first `git --literal-pathspecs add -- …` with its first 50 paths, then "4 komutta +4975 yol daha" (+4975 more paths in 4 commands) and Copy all commands. Run → "Staged 5025" / "Unstaged 0" in 3.4 s (4 × `git add` at 695-780 ms each); the AX tree answered all 54 polls during the run. `git status`: 5000 M, 25 A. |
| M14 | Commit composer: Cmd+Enter, amend, identity help | macOS | 2026-12-02 / c45779c | pass: automated via AX. Summary + Cmd+Enter → preview → Run: `git log` = "M14 cmd enter commit" (3 files). Ticking Amend prefilled "M14 cmd enter commit"; edited summary + Cmd+Enter ran `commit … --amend`: one commit "M14 cmd enter commit amended" with 4 files, reflog `commit (amend)`. No identity: app launched with `open -n --env GIT_CONFIG_GLOBAL=<scratch file>` on a repo with no local user: the composer showed "Git doesn't know who you are yet", the hint, the two `git config --global user.name/user.email` commands and Copy commands; no raw error toast, no commit made. Note: with an empty global config this Mac's git invents an identity from the hostname (`…@Orcuns-MacBook-Pro.local`) and the commit succeeds, so the scratch file set `user.useConfigOnly=true` to get git's "Please tell me who you are". |
| M15 | Linux watcher on Debian (`scripts/linux-check.sh` + manual) | Linux | 2026-12-02 / c45779c (debug build) | **pass**. `linux-check.sh` exit 0: Debian 12 aarch64, rustc 1.100.1, 420 tests passed, 1 ignored, clippy clean. App under Xvfb (WebKitGTK 2.50.6, automated via AT-SPI): WIP row and Changes list updated after an edit in 313 ms, a create in 335 ms, a delete in 336 ms, and an edit in 347 ms. A new nested dir plus file took 251 ms, and a file in that new dir 259 ms. These are upper bounds that include the ~100 ms poll. Idle CPU over 10 s: app 0-0.1%, WebKitWebProcess 0.1-0.2%. |
| M16 | Command palette in the native window: focus return, IME, shortcuts in text fields | macOS, Linux | macOS: 2026-12-02 / c45779c (release); Linux: 2026-12-02 / c45779c (debug build) | macOS: **pass** except IME **n/a** (no CJK input source enabled; none added). Automated via AX. Cmd+K from a graph row and from the Summary field: palette at top centre (dialog centre x = window centre, 96 px from the top), focus in "Eylem ara". Typing filters ("stash" → 3 results). The arrow keys move, including over disabled Actions, and Enter ran Show/Hide Command Log. Esc and running an Action return focus to the row or field. Check Out Branch…: Esc, and Backspace on an empty query, go back to the Action list; Backspace with text only deletes. Cmd+J and Cmd+Shift+N/S/P do nothing in Summary, Description or an open dialog, and work from the graph. Linux: **pass** except IME **n/a** (no IBus/Fcitx in the Docker/Xvfb container; xdotool cannot compose). Automated via AT-SPI, plus Xvfb screenshots. Ctrl+K opens the palette at the top centre from a graph row and from the Summary field. Typing filters, the arrow keys move, and Enter runs the Action. Esc and running an Action return focus to the row or field. In the Check Out picker, Esc and Backspace on an empty query go back one step. Ctrl+J, Ctrl+Shift+N/S/P do nothing in Summary, Description, Filter or an open dialog, and work on the graph. |
| M17 | Context menu from the Menu key and Shift+F10 | Linux | 2026-12-02 / c45779c (debug build) | **pass** (Debian 12 Docker/Xvfb, WebKitGTK 2.50.6, automated via AT-SPI, plus Xvfb screenshots). Menu and Shift+F10 on sidebar branches and on graph rows open one menu under the focused row, with the first item focused. Up and Down move through the items. Esc closes the menu and returns focus to the row. No native GTK menu appears. |
| M18 | Checkout with conflicting changes: files listed, nothing lost | macOS | 2026-12-02 / c45779c | pass: automated via AX. `shared.txt` differs between `main` and `other`; uncommitted edit to it plus a non-conflicting edit to `f5.txt`. Enter on sidebar `other` → preview `git switch other` → Run: alert "Şu dosyalardaki yerel değişiklikleriniz üzerine yazılacak: shared.txt. …" (Your local changes to shared.txt would be overwritten) with Ayrıntılar (git's stderr), "Değişiklikleri stash'le" (Stash changes, opens the Stash dialog) and Gizle. Branch still `main`; both files' md5 unchanged. Palette Check Out → `conflict-br` (no overlap) switched and carried both edits over silently. |
| M19 | Merge conflict banner and Abort | macOS | 2026-12-02 / c45779c; focus re-check: 2026-12-02 / 7700cb6 (release) | pass: automated via AX. `main` and `conflict-br` change the same line; Shift+F10 on sidebar `conflict-br` → "Merge Et: conflict-br → main" → Run: `UU conflict.txt`. Banner "Merge sürüyor · 1 çakışmalı dosya" (Merge in progress · 1 conflicted file) + hint + "Merge'ü İptal Et". Toolbar Branch/Stash/Pop disabled (`aria-disabled`, still focusable); Branch's tooltip gives "Devam eden bir merge var. Önce onu bitirin ya da iptal edin." Palette lists New Branch, Check Out, Stash, Pop, Merge disabled with the same reason, Abort Merge enabled. Abort → Risky dialog ("1 dosyadaki değişiklikleriniz (1 tanesi hâlâ çakışmalı) merge öncesi haline sıfırlanacak.", `git merge --abort`, Cancel focused) → confirm: no MERGE_HEAD, tree clean, HEAD unchanged, banner gone, Branch/Pop enabled again. Side note: after Abort, focus is on the document body (the banner button is gone). **Re-check after Task 4.0c:** Abort via the banner button (Enter, Tab, Enter) → focus on the commit graph grid (`AXTable "Commit grafiği"`), MERGE_HEAD gone. |
| M20 | Remote with a `/` in its name: grouping, checkout, merge | macOS | 2026-12-02 / c45779c; re-check: 2026-12-02 / 7700cb6 (release) | **fail**: automated via AX. `update-ref refs/remotes/team/alpha/feature/x` + `remote.team/alpha.*` config. Sidebar: Remotes → `origin` and `team/alpha` groups, `feature/x` under `team/alpha` (pass). Checkout (Shift+F10 → "Checkout: team/alpha/feature/x"; Enter on a remote row does nothing by design) ran `git switch --track team/alpha/feature/x`, which created local **`alpha/feature/x`**, not `feature/x` (git's `--track` name guess strips only the first path component). Its `@{u}` is `team/alpha/feature/x` (correct). Merge from `main` via the remote's menu: `merge --no-edit team/alpha/feature/x` → "Merge remote-tracking branch 'team/alpha/feature/x'" (pass). **Re-check after Task 4.0c: pass** (automated via AX). Shift+F10 on `feature/x` under `team/alpha` → "Checkout: team/alpha/feature/x" → the preview shows `git switch -c feature/x --track team/alpha/feature/x` → Run: HEAD `feature/x`, `@{u}` = `team/alpha/feature/x`, `branch.feature/x.remote=team/alpha`, `branch.feature/x.merge=refs/heads/feature/x`; no `alpha/feature/x` branch. Sidebar: "feature/x , geçerli branch". |
| M21 | Clone over HTTPS with credential-helper prompts (native window) | macOS | | |
| M22 | ssh first-connect host-key confirmation | macOS | | |
| M23 | Cancel a large clone: the folder it created is removed | macOS | | |
| M24 | Pull on diverged history with "remember" | macOS | | |
| M25 | Force push with lease against a moved remote | macOS | | |
| M26 | Linux askpass under Wayland and X11 with an `ssh-agent` passphrase | Linux | | |
| M27 | Resolve by hunk in the native window, including a CRLF file | macOS | 2026-12-06 / 6ff9f41 (debug) | **pass**: automated via AX + CGEvent clicks, Turkish locale. Merge with two conflicted files, `win.txt` CRLF (`core.autocrlf=false`). Each conflict is a card, sides labelled Bizimki `main` / Onlarınki `feature`; Save disabled at "0 / 1 seçildi", enabled at 1 / 1. `notes.txt` with Use Theirs → Command Preview (`git apply --whitespace=nowarn -`, `git --literal-pathspecs add -A -- notes.txt`) → Run: view closed, focus on the next conflicted row (win.txt), `git diff --cached` only the chosen lines. `win.txt` with Use Both, and again (after `git checkout -m`) with Use Ours + Edit Result + one typed line: `od -c` on the index blob shows `\r\n` on every line, including the typed one, and the final newline kept. Commit Merge in the banner → focus in Summary holding "Merge branch 'feature'" → commit has two parents (45d7832 d7b630c). |
| M28 | External mergetool opens, and Cancel stops the wait (Windows: disabled, with why) | macOS, Linux, Windows | 2026-12-07 / 54ac09c (debug) | **pass on macOS**; Linux and Windows not run. Automated via AX + CGEvent clicks, Turkish locale, `merge.tool=opendiff` in the repo config (Xcode FileMerge). Open in Mergetool → Command Preview `git --literal-pathspecs -c mergetool.writeToTemp=true mergetool --no-prompt -- colors.txt` → FileMerge opened on the file; the view showed "opendiff bekleniyor…" with İptal, and every other write control (Take Ours/Theirs, Mark Resolved, Save, Stage All, Commit Merge, Pull/Push/Fetch/Branch/Stash/Pop) was disabled. Cmd+S then Cmd+Q in FileMerge: the file was resolved (`M  colors.txt`), the view closed and focus went to the next conflicted row. Repeat on `second.txt`, then İptal: toast "Mergetool artık beklenmiyor", file still `UU`, no `git mergetool`/`opendiff` process left; the FileMerge window stayed open (the known limit). With `merge.tool` unset (no `merge.guitool`), Open in Mergetool is disabled with the merge.tool tooltip. Note: a successful merge leaves `colors.txt.orig` untracked, as git's default `mergetool.keepBackup=true` does; ggit respects that setting by design. Since f8500a4: ggit sets `mergetool.keepBackup=false` unless the user set it, so no `.orig` is left. |
| M29 | Pull --rebase conflict, resolve, Continue Rebase | macOS | 2026-12-07 / 54ac09c (debug); toast fix: 0f115a5 | **pass**, with a toast fixed afterwards. Automated via AX, Turkish locale. Bare remote + two clones; local commit in the work clone, conflicting commit pushed from the other; `pull.rebase=true`. Pull → `git -c protocol.ext.allow=never pull --progress` → banner "Rebase sürüyor", "Rebase'e Devam Et" disabled with "Önce tüm çakışmaları çözün."; with a tracked file edited after resolving, the reason became "Önce stage edilmemiş değişiklikleri stage edin veya atın."; composer disabled with the rebase hint. In the Conflict View, Bizimki is the upstream commit (`c047940`, `line2-UPSTREAM`), Onlarınki the local commit. Resolved with Use Theirs; Continue Rebase → `git rebase --continue` ran with no editor; the banner went and the graph shows `local change` (5ac0f7e) on top of `upstream change` (`origin/main`). Found: the toast said "Merge çakışmalar yüzünden durdu." for this rebase stop; fixed on this branch to the rebase wording with the conflicted count. The Turkish composer hint was reworded at the same time. |
| M30 | Stash pop conflict resolved with Take Theirs | macOS | 2026-12-07 / 54ac09c (debug) | **pass**. Automated via AX + CGEvent clicks, Turkish locale. Stash of two files, then conflicting commit, then Pop → `git stash pop 'stash@{0}'` → info toast "Stash korundu. Değişiklikleri dosyalarınızla çakışıyor; çakışmalar çalışma dizininde işaretlendi.", `stash@{0}` still listed. Right-click on `a.txt` → Onlarınkini al → the preview listed `git --literal-pathspecs checkout --theirs -- a.txt` and `git --literal-pathspecs add -A -- a.txt` → Run: `a.txt` holds the stashed version (`TWO-stash`), left the Conflicts section, focus on the next conflicted row. After a reset and pop again, shift-click selected both rows → Take Theirs → one plan `checkout --theirs -- a.txt b.txt` + `add -A -- a.txt b.txt`; both resolved to the stashed side, the Conflicts section went away. |
| M31 | Turkish locale pass over the Conflict View | macOS | 2026-12-06 / 6ff9f41 (debug); re-check: 2026-12-06 / 6b4539d (debug) | **fail**, then **pass on re-check**: automated via AX, Turkish system locale. Copy: Conflicts section, row menu (with the mergetool disabled reason), Conflict View, banner and composer are Turkish in the formal register, git terms kept, "Bizimkini al" / "Onlarınkini al"; tooltips show the git commands (`git checkout --ours`, `git apply -`, `git mergetool --no-prompt`, `git merge --abort`). Fail at 960×600 (358 px centre column): the whole-file row did not wrap, so the view grew to 521 px and "Çözüldü olarak işaretle" sat under the Details panel, unclickable (same in English, "Mark Resolved"); banner "Merge'ü Commit Et" vs composer "Merge'ü commit et". **Re-check after 6b4539d**: with branches `feature/login-form` / `bugfix/session-timeout`, the view is 358 px, the row wraps to three lines, the footer counter takes its own line, every control lies inside the column and Mark Resolved answers hover with its tooltip; wide window with short names unchanged (one row); banner and composer both "Merge'ü Commit Et"; Edit Result focuses the result editor and Back to Choices returns focus to Edit Result. |
| M32 | Full Tutorial run, Keep It, badge alignment, panel vs composer | macOS | | |
| M33 | First launch with empty GIT_CONFIG_GLOBAL, identity setup, commit | macOS | | |
| M34 | Settings Türkçe + Dark persist, native menu Turkish, Cmd+K/J/, once, Edit menu | macOS | | |
| M35 | External editor `code` from Finder launch, Show in Finder | macOS | | |
| M36 | Mergetool picker `opendiff` with no merge.tool | macOS | | |
| M37 | Linux Help button and Ctrl+, under Debian 12 | Linux | | |
| M38 | .dmg install on a clean Mac, Finder launch, Open Anyway, git via login-shell PATH | macOS | | |
| M39 | Universal app on Intel or under Rosetta | macOS | | |
| M40 | .deb install on desktop Debian 12 / Ubuntu 22.04, icon, Show Log File | Linux | | |
| M41 | AppImage on the same machine (libfuse2 or --appimage-extract-and-run) | Linux | | |
| M42 | Keyboard-only pass with VoiceOver / Orca reading the graph rows | macOS, Linux | | |
| M43 | 20 open tabs: active tab visible, wheel scrolls | macOS, Linux | | |
