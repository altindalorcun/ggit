#!/usr/bin/env bash
# Generate a synthetic working tree for the status benchmark.
#
# Usage: scripts/make-bench-worktree.sh <target-dir> [file-count]
#
# Commits N files (default 50,000) across nested directories, then modifies ~1% of
# them, adds ~0.5% untracked files and stages ~0.5% of the modifications. Fixed
# dates and author. Portable: bash, git, awk (BSD or GNU); refuses non-empty targets.
set -euo pipefail

if [ $# -lt 1 ] || [ $# -gt 2 ]; then
  echo "usage: $0 <target-dir> [file-count]" >&2
  exit 2
fi
target="$1"
count="${2:-50000}"

if [ -e "$target" ] && [ -n "$(ls -A "$target" 2>/dev/null)" ]; then
  echo "refusing to write into non-empty path: $target" >&2
  exit 1
fi
mkdir -p "$target"
git init -q "$target"
git -C "$target" symbolic-ref HEAD refs/heads/main

export LC_ALL=C
cd "$target"

# Path of file i: d<a>/d<b>/d<c>/f<i>.txt (10 x 10 x 10 directories at most).

# Create all files in one awk pass (portable, avoids a fork per file).
awk -v n="$count" 'BEGIN {
  for (i = 0; i < n; i++) {
    dir = sprintf("d%d/d%d/d%d", i % 10, int(i / 10) % 10, int(i / 100) % 10)
    if (!(dir in made)) { made[dir] = 1; print dir }
  }
}' | while IFS= read -r d; do mkdir -p "$d"; done
awk -v n="$count" 'BEGIN {
  for (i = 0; i < n; i++) {
    f = sprintf("d%d/d%d/d%d/f%d.txt", i % 10, int(i / 10) % 10, int(i / 100) % 10, i)
    printf "file %d\nsome content for the benchmark\n", i > f
    close(f)
  }
}'

export GIT_AUTHOR_NAME=Bench GIT_AUTHOR_EMAIL=bench@example.com
export GIT_COMMITTER_NAME=Bench GIT_COMMITTER_EMAIL=bench@example.com
export GIT_AUTHOR_DATE="1577836800 +0000" GIT_COMMITTER_DATE="1577836800 +0000"
git add -A
git -c commit.gpgsign=false commit -q -m "bench: $count files"

# ~1% modified (every 100th), of which every other one is staged (~0.5%).
# ~0.5% untracked (every 200th, new files).
awk -v n="$count" 'BEGIN {
  for (i = 0; i < n; i += 100) {
    f = sprintf("d%d/d%d/d%d/f%d.txt", i % 10, int(i / 10) % 10, int(i / 100) % 10, i)
    printf "modified %d\n", i >> f
    close(f)
    if ((i / 100) % 2 == 0) print f > "/dev/stderr"
  }
  for (i = 0; i < n; i += 200) {
    f = sprintf("d%d/d%d/d%d/untracked%d.txt", i % 10, int(i / 10) % 10, int(i / 100) % 10, i)
    printf "untracked %d\n", i > f
    close(f)
  }
}' 2>.git/bench-staged.list
xargs git add -- <.git/bench-staged.list
