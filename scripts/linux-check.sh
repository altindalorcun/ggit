#!/usr/bin/env bash
# Runs the Rust test suites (ggit-core and the Tauri shell, watcher tests included)
# and clippy on Debian 12 in Docker, so Linux-only code (the inotify watcher strategy) is
# exercised from macOS.
#
# The repository is mounted read-only and copied inside the container; the cargo
# registry and target directory live in named Docker volumes (ggit-linux-registry,
# ggit-linux-target), so reruns are incremental and the host checkout is never
# written to. Builds skip debug info to keep the volume small. Remove those volumes to
# start from scratch.
#
# Usage: scripts/linux-check.sh
set -euo pipefail

if ! command -v docker >/dev/null 2>&1; then
  echo "linux-check: docker is not installed" >&2
  exit 1
fi
if ! docker info >/dev/null 2>&1; then
  echo "linux-check: the docker daemon is not reachable (is Docker running?)" >&2
  exit 1
fi

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/.." && pwd)"
image="ggit-linux-check:bookworm"

docker build --tag "$image" --file "$here/linux/Dockerfile" "$here/linux"

docker run --rm \
  --volume "$repo:/src:ro" \
  --volume ggit-linux-registry:/home/builder/.cargo/registry \
  --volume ggit-linux-target:/work/target \
  --env CARGO_PROFILE_DEV_DEBUG=0 \
  "$image" \
  bash -euo pipefail -c '
    # Copy the sources (mtimes kept, so unchanged crates stay built); never the
    # host build output, dependencies or history.
    find /work -mindepth 1 -maxdepth 1 ! -name target -exec rm -rf {} +
    tar -C /src \
      --exclude=./target --exclude=./node_modules --exclude=./.git \
      -cf - . | tar -C /work -xf -
    # The shell embeds the built UI; an empty one is enough for tests.
    mkdir -p /work/dist
    echo "== $(. /etc/os-release && echo "$PRETTY_NAME"), $(uname -m), $(rustc --version), $(git --version)"
    # Both suites run even when the first fails; the exit status covers both.
    status=0
    cargo test --no-fail-fast -p ggit-core --all-features || status=1
    cargo test --no-fail-fast -p ggit || status=1
    # Linux-only code (the inotify watcher strategy) is linted nowhere else.
    cargo clippy -p ggit-core -p ggit --all-targets --all-features -- -D warnings || status=1
    exit "$status"
  '
