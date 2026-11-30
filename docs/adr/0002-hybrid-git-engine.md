# Reads via gitoxide, writes via the git CLI

ggit reads repository state (commit graph, log, status, diffs) in-process with gitoxide for speed, but performs every mutating operation (commit, merge, rebase, push, stash, checkout…) by running the user's installed `git` executable. Libraries like libgit2 re-implement Git and routinely diverge from it on hooks, commit signing (GPG/SSH), credential helpers, and config semantics — the most common complaints about library-based Git GUIs. Shelling out for writes makes all of that behave exactly as in the terminal and lets the Command Log and Command Preview show the real commands that ran.

## Consequences

- A system `git` is a hard runtime requirement; ggit checks for it on first launch.
- After any write, cached read state must be invalidated and re-read through gitoxide.
- To keep status fast, a background `git update-index -q --refresh` briefly takes
  `index.lock`; a terminal git command at that exact moment can fail with "index.lock
  exists". It is throttled with exponential backoff and is roughly what `git status`
  does anyway.
- Do not "optimise" writes by moving them into gitoxide/libgit2: that breaks hooks, signing and the Command Log guarantee.
