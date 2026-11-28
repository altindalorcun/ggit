//! Graph benchmark: `cargo run --release -p ggit-core --example bench_graph -- <repo>`
//!
//! Prints `open_ms`, `walk_ms`, `layout_ms`, `total_ms`, `commits`, `max_lanes`
//! as `key=value` lines. Generate a repo with `scripts/make-bench-repo.sh`.

use ggit_core::graph::{layout, walk_all};
use ggit_core::repo;
use std::path::PathBuf;
use std::time::Instant;

fn ms(d: std::time::Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

fn main() {
    let Some(path) = std::env::args_os().nth(1).map(PathBuf::from) else {
        eprintln!("usage: bench_graph <repo>");
        std::process::exit(2);
    };
    let t0 = Instant::now();
    let repo = repo::open(&path).unwrap_or_else(|e| {
        eprintln!("open failed: {e:?}");
        std::process::exit(1);
    });
    let open = t0.elapsed();

    let t1 = Instant::now();
    let commits = walk_all(&repo).unwrap_or_else(|e| {
        eprintln!("walk failed: {e:?}");
        std::process::exit(1);
    });
    let walk = t1.elapsed();

    let t2 = Instant::now();
    let graph = layout(&commits);
    let lay = t2.elapsed();

    println!("open_ms={:.1}", ms(open));
    println!("walk_ms={:.1}", ms(walk));
    println!("layout_ms={:.1}", ms(lay));
    println!("total_ms={:.1}", ms(t0.elapsed()));
    println!("commits={}", commits.len());
    println!("max_lanes={}", graph.max_lanes);
}
