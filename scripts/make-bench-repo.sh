#!/usr/bin/env bash
# Generate a deterministic synthetic repository for the graph benchmark.
#
# Usage: scripts/make-bench-repo.sh <target-dir> [commit-count]
#
# 100,000 commits (default) over `main` plus 19 long-lived branches; every 50th
# commit is a merge of a rotating branch into main (branches keep growing after
# being merged). Fixed dates and author, so the same arguments always produce the
# same commit ids. Portable: bash, git, awk (BSD or GNU), no GNU-only flags.
set -euo pipefail

if [ $# -lt 1 ] || [ $# -gt 2 ]; then
  echo "usage: $0 <target-dir> [commit-count]" >&2
  exit 2
fi
target="$1"
count="${2:-100000}"

if [ -e "$target" ] && [ -n "$(ls -A "$target" 2>/dev/null)" ]; then
  echo "refusing to write into non-empty path: $target" >&2
  exit 1
fi
mkdir -p "$target"
git init -q "$target"
git -C "$target" symbolic-ref HEAD refs/heads/main

export LC_ALL=C
awk -v count="$count" '
function rnd() { seed = (seed * 1103515245 + 12345) % 2147483648; return int(seed / 65536) }
function msg(   len, s, w, r, body, nb, i) {
  len = 20 + rnd() % 53           # summary length 20..72
  s = ""
  while (length(s) < len) {
    w = words[rnd() % nw + 1]
    s = (s == "" ? w : s " " w)
  }
  s = substr(s, 1, len)
  sub(/ +$/, "", s)
  if (length(s) < 20) s = s "xxxxxxxxxxxxxxxxxxxx"
  r = rnd() % 4
  if (r == 0) {                    # ~25% have a body
    nb = 1 + rnd() % 3
    body = ""
    for (i = 0; i < nb; i++) {
      body = body "\n" words[rnd() % nw + 1] " " words[rnd() % nw + 1] " " words[rnd() % nw + 1] " " words[rnd() % nw + 1] " " words[rnd() % nw + 1] " " words[rnd() % nw + 1] "."
    }
    s = s "\n" body
  }
  return s
}
BEGIN {
  seed = 42
  nw = split("fix add update remove refactor graph layout lane commit branch merge parser cache render scroll tooltip diff index status config error handle test docs build lint type model view state event queue worker timeout retry fetch clone rebase stash tag remote", words, " ")
  nb = 20; made[0] = 1; mergeno = 0
  for (n = 1; n <= count; n++) {
    ts = 1600000000 + n * 600
    mk = 0
    if (n % 50 == 0) {
      for (j = 0; j < nb - 1; j++) {
        kk = 1 + ((mergeno + j) % (nb - 1))
        if (made[kk]) { mk = kk; break }
      }
    }
    if (mk > 0) {
      k = mk; mergeno++
      body = substr("Merge branch b" k ": " msg(), 1, 60)
      sub(/ +$/, "", body)
      printf "commit refs/heads/main\n"
      printf "author Bench <bench@example.com> %d +0000\ncommitter Bench <bench@example.com> %d +0000\n", ts, ts
      printf "data %d\n%s\n", length(body) + 1, body
      printf "merge refs/heads/b%d\n", k
      printf "M 644 inline m.txt\ndata %d\n%d\n", length(n "") + 1, n
      continue
    }
    k = (n == 1) ? 0 : rnd() % nb
    ref = (k == 0) ? "refs/heads/main" : "refs/heads/b" k
    body = msg()
    printf "commit %s\n", ref
    printf "author Bench <bench@example.com> %d +0000\ncommitter Bench <bench@example.com> %d +0000\n", ts, ts
    printf "data %d\n%s\n", length(body) + 1, body
    if (!made[k]) { printf "from refs/heads/main\n"; made[k] = 1 }
    printf "M 644 inline f%d.txt\ndata %d\n%d\n", k, length(n "") + 1, n
  }
}' | git -C "$target" fast-import --quiet
git -C "$target" checkout -q -f main 2>/dev/null || true
echo "generated $(git -C "$target" rev-list --all --count) commits in $target"
