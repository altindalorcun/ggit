#!/usr/bin/env bash
# Builds the Linux .deb and AppImage on Ubuntu 22.04 in Docker, then installs and
# starts them in fresh debian:bookworm and ubuntu:22.04 containers (four smoke passes).
# The packages are for the host's architecture (arm64 on Apple Silicon); x86_64 is
# verified in CI.
#
# The repository is mounted read-only and copied inside the container; the cargo
# registry, target directory and npm cache live in named volumes (ggit-pkg-registry,
# ggit-pkg-target, ggit-pkg-npm). Packages land in target/linux-dist/. Exits non-zero
# on any failed build or smoke.
#
# Usage: scripts/linux-package.sh
set -euo pipefail

if ! command -v docker >/dev/null 2>&1; then
  echo "linux-package: docker is not installed" >&2
  exit 1
fi
if ! docker info >/dev/null 2>&1; then
  echo "linux-package: the docker daemon is not reachable (is Docker running?)" >&2
  exit 1
fi

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/.." && pwd)"
dist="$repo/target/linux-dist"
image="ggit-linux-package:jammy"

docker build --tag "$image" --file "$here/linux/Dockerfile.package" "$here/linux"

mkdir -p "$dist"
find "$dist" -mindepth 1 -delete

echo "== build"
docker run --rm \
  --volume "$repo:/src:ro" \
  --volume "$dist:/out" \
  --volume ggit-pkg-registry:/home/builder/.cargo/registry \
  --volume ggit-pkg-target:/work/target \
  --volume ggit-pkg-npm:/home/builder/.npm \
  --env CARGO_PROFILE_RELEASE_DEBUG=0 \
  --env CARGO_INCREMENTAL=0 \
  "$image" \
  bash -euo pipefail -c '
    find /work -mindepth 1 -maxdepth 1 ! -name target -exec rm -rf {} +
    tar -C /src \
      --exclude=./target --exclude=./node_modules --exclude=./.git \
      -cf - . | tar -C /work -xf -
    echo "== $(. /etc/os-release && echo "$PRETTY_NAME"), $(uname -m), $(node --version), $(rustc --version)"
    npm ci
    # The target volume persists; stale bundles from an older version must not ship.
    rm -rf target/release/bundle
    APPIMAGE_EXTRACT_AND_RUN=1 npm run tauri build -- --bundles deb,appimage
    for ext in deb AppImage; do
      found="$(find target/release/bundle -name "*.$ext")"
      if [ "$(printf "%s\n" "$found" | grep -c .)" -ne 1 ]; then
        echo "linux-package: expected exactly one .$ext, found: ${found:-none}" >&2
        exit 1
      fi
      cp -v "$found" /out/
    done
  '

ls "$dist"/*.deb "$dist"/*.AppImage >/dev/null
ls -l "$dist"

smoke() {
  local base="$1"
  echo "== smoke: $base"
  docker run --rm --volume "$dist:/dist:ro" "$base" bash -euo pipefail -c '
    export DEBIAN_FRONTEND=noninteractive
    # Environment workarounds for WebKitGTK under Xvfb in a container (smoke only).
    export WEBKIT_DISABLE_COMPOSITING_MODE=1 LIBGL_ALWAYS_SOFTWARE=1
    apt-get update -qq
    apt-get install -y -qq /dist/*.deb xvfb xauth dbus-x11 >/dev/null

    ver="$(dpkg-query -W -f="\${Version}" git)"
    dpkg --compare-versions "$ver" ge 1:2.30 || { echo "git $ver is older than 2.30"; exit 1; }
    echo "git $ver (pulled in as a dependency)"
    test -x /usr/bin/ggit
    grep -q "^Categories=.*Development" /usr/share/applications/ggit.desktop
    test -n "$(find /usr/share/icons/hicolor -name "ggit*" -print -quit)"

    useradd --create-home smoke
    cp /dist/*.AppImage /home/smoke/ggit.AppImage
    chmod 755 /home/smoke/ggit.AppImage
    chown smoke /home/smoke/ggit.AppImage

    run_alive() {
      local label="$1"; shift
      local code=0 out
      out="$(su smoke -c "export WEBKIT_DISABLE_COMPOSITING_MODE=1 LIBGL_ALWAYS_SOFTWARE=1; cd ~; $*" 2>&1)" || code=$?
      if [ "$code" -ne 124 ]; then
        echo "$label exited with $code (expected 124, still alive):" >&2
        echo "$out" >&2
        exit 1
      fi
      echo "SMOKE PASS: $label stayed alive for 15s"
    }
    run_alive "'"$base"' deb" "xvfb-run -a timeout 15 ggit"
    run_alive "'"$base"' AppImage" "xvfb-run -a timeout 15 /home/smoke/ggit.AppImage --appimage-extract-and-run"
  '
}

smoke debian:bookworm
smoke ubuntu:22.04
echo "== all four smoke passes succeeded; packages in $dist"
