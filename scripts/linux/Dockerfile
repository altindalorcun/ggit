# Debian 12 (bookworm) with the Rust toolchain, git and Tauri's Linux build
# dependencies; used by scripts/linux-check.sh to run the Rust tests on Linux.
FROM debian:bookworm

ARG RUST_VERSION=1.100.1

RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ca-certificates git \
      libwebkit2gtk-4.1-dev build-essential curl wget file libxdo-dev libssl-dev \
      libayatana-appindicator3-dev librsvg2-dev pkg-config \
 && rm -rf /var/lib/apt/lists/*

ENV RUSTUP_HOME=/usr/local/rustup \
    PATH=/usr/local/cargo/bin:$PATH
RUN curl -sSf https://sh.rustup.rs \
      | CARGO_HOME=/usr/local/cargo sh -s -- -y --no-modify-path --profile minimal --component clippy \
          --default-toolchain "$RUST_VERSION" \
 && chmod -R a+rX /usr/local/rustup /usr/local/cargo

# Tests run unprivileged, like the app (root would bypass permission checks). The
# registry and target directories exist here so that named volumes mounted on them
# start out owned by this user.
RUN useradd --create-home builder \
 && mkdir -p /home/builder/.cargo/registry /work/target \
 && chown -R builder:builder /home/builder/.cargo /work
USER builder
ENV CARGO_HOME=/home/builder/.cargo
WORKDIR /work
