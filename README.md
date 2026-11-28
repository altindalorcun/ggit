# ggit (goldenbranch git)

ggit is an open-source desktop Git client built with Tauri 2, React and Rust. It targets macOS and
Debian first, with Windows to follow.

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

## License

GPL-3.0-only. See [LICENSE](LICENSE).
