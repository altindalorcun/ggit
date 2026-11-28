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
```

## License

GPL-3.0-only. See [LICENSE](LICENSE).
