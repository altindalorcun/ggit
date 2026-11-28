//! Status benchmark: `cargo run --release -p ggit-core --example bench_status -- <repo>`
//!
//! Prints `status_ms` plus entry counts as `key=value` lines. Generate a repo with
//! `scripts/make-bench-worktree.sh`.

use ggit_core::{repo, status::status};
use std::path::PathBuf;
use std::time::Instant;

fn main() {
    let Some(path) = std::env::args_os().nth(1).map(PathBuf::from) else {
        eprintln!("usage: bench_status <repo>");
        std::process::exit(2);
    };
    let repo = repo::open(&path).unwrap_or_else(|e| {
        eprintln!("open failed: {e:?}");
        std::process::exit(1);
    });
    let t0 = Instant::now();
    let s = status(&repo).unwrap_or_else(|e| {
        eprintln!("status failed: {e:?}");
        std::process::exit(1);
    });
    let ms = t0.elapsed().as_secs_f64() * 1000.0;
    println!("status_ms={ms:.1}");
    println!("staged={}", s.staged.len());
    println!("unstaged={}", s.unstaged.len());
    println!("untracked={}", s.untracked.len());
    println!("conflicted={}", s.conflicted.len());
}
