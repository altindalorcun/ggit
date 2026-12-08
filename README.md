# ggit (goldenbranch git)

ggit is an open-source desktop Git client built with Tauri 2, React and Rust. It targets macOS and
Debian first, with Windows to follow.

## Install

Download the package for your platform from the releases page.

- **macOS (.dmg):** open it and drag ggit to Applications. The build is unsigned, so on the first launch go to
  System Settings > Privacy & Security and choose Open Anyway. The app is universal (Apple silicon and Intel).
- **Debian / Ubuntu (.deb):** `sudo apt install ./ggit_<version>_<arch>.deb`. This also installs `git`.
- **Linux (AppImage):** `chmod +x ggit_<version>_<arch>.AppImage`, then run it. Debian 12 and Ubuntu 22.04 need
  `libfuse2` (`sudo apt install libfuse2`); without it, run it with `--appimage-extract-and-run`.

## Development

```sh
npm install
npm run tauri dev      # run the app
npm test               # frontend tests (Vitest)
cargo test --workspace # Rust tests
npm run lint && npm run typecheck
npm run check:bindings # regenerate ts-rs bindings (cargo test) and fail if they differ from the committed ones
```

## Requirements

- **git >= 2.30** on `PATH` at runtime (ggit drives your own git CLI).
- **WebKit floor:** macOS 12 (Monterey) with an up-to-date Safari/WebKit >= 15.4, or Debian 12 with
  WebKitGTK 4.1. The frontend is built with Vite target `safari15.4`.

### Linux build prerequisites (Debian 12)

```sh
sudo apt install libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev \
  libssl-dev libayatana-appindicator3-dev librsvg2-dev
```

## Building packages

- **macOS universal .dmg** (on a Mac with both Rust targets installed):
  `CI=true npm run tauri build -- --target universal-apple-darwin --bundles app,dmg`.
  `CI=true` skips the AppleScript dmg styling, which needs a screen. The output is in
  `target/universal-apple-darwin/release/bundle/`.
- **Linux .deb and AppImage:** `scripts/linux-package.sh` builds both in Docker on Ubuntu 22.04 and smoke-tests
  them in fresh Debian 12 and Ubuntu 22.04 containers. The packages land in `target/linux-dist/`.
- **Releases:** pushing a tag `v*` runs `.github/workflows/release.yml`, which builds the macOS universal `.dmg`
  and the Linux `.deb` and AppImage (amd64 and arm64) and attaches them to a draft release. The tag must match the
  version in `src-tauri/tauri.conf.json`.

## Log file

ggit writes a small diagnostics log (it rotates at 1 MiB and keeps one older file). Help > Show Log File opens
its folder.

- macOS: `~/Library/Logs/dev.goldenbranch.ggit/ggit.log`
- Linux: `~/.local/share/dev.goldenbranch.ggit/logs/ggit.log` (`$XDG_DATA_HOME/dev.goldenbranch.ggit/logs` if set)

## Privacy

ggit has no telemetry and sends nothing anywhere; the only network traffic is what your own git does (fetch,
push, clone). The log stays on your machine. It holds: a start-up line (ggit version, OS, architecture, git
version), panics and uncaught UI errors with their message and stack, and a warning for each git command that
failed or was cut short (the arguments with any URL password replaced by `***`, the exit code, the duration and
the repository folder). It never holds git's output, file contents, commit messages or credentials; prompts for
passwords and passphrases are not logged.

## License

GPL-3.0-only. See [LICENSE](LICENSE).
