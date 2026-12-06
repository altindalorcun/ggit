# ggit

ggit (goldenbranch git) is a desktop Git client that lets people use Git through a visual interface instead of the terminal. Teaching is a supporting feature, not the product's purpose.

## Language

### Product

**Action**:
A user-triggered operation in the interface (a button, menu item, shortcut or drag) that maps to one or more Git commands.
_Avoid_: Button, operation, task

**Command Log**:
The always-available record of every Git command ggit ran on the user's behalf, with its output.
_Avoid_: Console, terminal, history

**Command Preview**:
The exact Git command(s) an Action will run, shown to the user before it runs.
_Avoid_: Dry run, simulation

**Risky Action**:
An Action that can discard work or rewrite shared history (force push, branch delete, hard reset, discard changes) and therefore requires explicit confirmation explaining what will be lost.
_Avoid_: Dangerous operation, destructive command

**Welcome Screen**:
The screen shown when no repository is open: recent repositories, open/clone/init, and the entry point to the Tutorial.
_Avoid_: Home, start page, dashboard

**Repository Tab**:
One open repository within the ggit window; several can be open at once and are restored on relaunch.
_Avoid_: Workspace, project

### Conflicts

**Conflict View**:
The view, shown over the graph, where one conflicted file is resolved: a whole side, a choice per conflict, the result edited by hand, or the external mergetool.
_Avoid_: Merge editor, resolver

**Ours / Theirs**:
Git's two sides of a conflict (`--ours` / `--theirs`): Ours is the branch you are on, Theirs is what is coming in. During a rebase they swap meaning: Ours is the branch being built on, and Theirs is your own commit being replayed onto it.
_Avoid_: Mine / yours, local / remote

### Onboarding

**Tutorial**:
The optional, skippable guided sequence that teaches Git by having the user perform Missions in the interface.
_Avoid_: Onboarding tour, walkthrough, wizard

**Mission**:
One step of the Tutorial: a goal the user completes by performing an Action, after which ggit explains what happened and its terminal equivalent.
_Avoid_: Lesson, step, challenge

**Practice Repository**:
A throwaway local repository created for the Tutorial, paired with a local bare repository that stands in for a remote.
_Avoid_: Sandbox, demo repo, test repo
