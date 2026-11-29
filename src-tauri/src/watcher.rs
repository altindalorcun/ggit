//! Filesystem watcher of one repository: debounced events become one
//! [`InvalidateScope`] per debounce window. Plain Rust (no Tauri types).
//!
//! Our own writes trigger events too; that is expected; the session's generation
//! logic tolerates the extra invalidation, so nothing is suppressed here.

use crate::session::InvalidateScope;
use notify::event::{AccessKind, AccessMode};
use notify::{EventKind, RecommendedWatcher, RecursiveMode};
use notify_debouncer_full::{
    new_debouncer_opt, DebounceEventResult, DebouncedEvent, Debouncer, NoCache,
};
use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

/// Events closer together than this are delivered as one batch.
pub const DEBOUNCE: Duration = Duration::from_millis(150);

/// What a changed path invalidates.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Scope {
    Refs,
    Worktree,
    Config,
}

/// Classifies a path relative to the working-tree root (git-dir paths are given as
/// `.git/...`, also for a linked worktree or submodule whose git dir lives elsewhere):
/// - `.git/HEAD`, `.git/refs/**`, `.git/packed-refs` → refs;
/// - `.git/index` → worktree; `.git/config` → config;
/// - any `*.lock`, `.git/objects/**`, `.git/logs/**` and everything else under `.git`
///   → nothing;
/// - every other path → worktree.
pub fn classify(rel: &Path) -> Option<Scope> {
    if first_name(rel)? != ".git" {
        return Some(Scope::Worktree);
    }
    let rest: Vec<&OsStr> = rel.components().skip(1).map(Component::as_os_str).collect();
    let last = Path::new(rest.last()?);
    if last.extension() == Some(OsStr::new("lock")) {
        return None;
    }
    let top = rest[0].to_str()?;
    match (top, rest.len()) {
        ("refs", _) | ("HEAD", 1) | ("packed-refs", 1) => Some(Scope::Refs),
        ("index", 1) => Some(Scope::Worktree),
        ("config", 1) => Some(Scope::Config),
        _ => None,
    }
}

/// The directories one repository's watcher covers, and how their paths map onto
/// [`classify`]'s `.git/...` form.
#[derive(Clone, Debug)]
pub struct WatchTargets {
    /// Canonical working-tree root, watched recursively.
    root: PathBuf,
    /// Canonical git directories (most specific first: the worktree's own git dir, then
    /// the common dir). Paths under them classify as `.git/<rest>`.
    git_dirs: Vec<PathBuf>,
}

impl WatchTargets {
    /// `root` is the canonical working-tree root; `git_dir` and `common_dir` are the
    /// repository's git directories (equal for a plain repository).
    pub fn new(root: PathBuf, git_dir: &Path, common_dir: &Path) -> Self {
        let canonical = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        let mut git_dirs = vec![canonical(git_dir)];
        let common = canonical(common_dir);
        if !git_dirs.contains(&common) {
            git_dirs.push(common);
        }
        Self { root, git_dirs }
    }

    /// Directories to watch recursively: the root, plus each git dir that neither lies
    /// under the root nor under another watched git dir.
    fn watch_dirs(&self) -> Vec<PathBuf> {
        let mut dirs = vec![self.root.clone()];
        for d in &self.git_dirs {
            if !dirs.iter().any(|w| d.starts_with(w)) {
                dirs.retain(|w| !w.starts_with(d));
                dirs.push(d.clone());
            }
        }
        dirs
    }

    /// `path` relative to the root in [`classify`]'s form, or `None` when it is outside
    /// every watched directory or is the main worktree's `HEAD` or `index` (in the common
    /// dir of a linked worktree; they say nothing about this worktree).
    fn relative(&self, path: &Path) -> Option<PathBuf> {
        for (i, d) in self.git_dirs.iter().enumerate() {
            if let Ok(rest) = path.strip_prefix(d) {
                if i > 0 && (rest == Path::new("HEAD") || rest == Path::new("index")) {
                    return None;
                }
                return Some(Path::new(".git").join(rest));
            }
        }
        path.strip_prefix(&self.root).ok().map(Path::to_path_buf)
    }

    /// What one debounce window's events invalidate.
    fn scope_of(&self, events: &[DebouncedEvent]) -> InvalidateScope {
        let mut scope = InvalidateScope::default();
        for event in events {
            if event.need_rescan() {
                return InvalidateScope::ALL;
            }
            if is_read_only(&event.kind) {
                continue;
            }
            for path in &event.paths {
                match self.relative(path).as_deref().and_then(classify) {
                    Some(Scope::Refs) => scope.refs = true,
                    Some(Scope::Worktree) => scope.worktree = true,
                    Some(Scope::Config) => scope.config = true,
                    None => {}
                }
            }
        }
        scope
    }
}

/// Access events (opening or reading a file) change nothing; reacting to them would
/// loop, since computing status reads files. A close after writing does count.
fn is_read_only(kind: &EventKind) -> bool {
    matches!(kind, EventKind::Access(a) if *a != AccessKind::Close(AccessMode::Write))
}

/// A running watcher; dropping it stops watching.
pub struct RepoWatcher {
    _debouncer: Debouncer<RecommendedWatcher, NoCache>,
}

/// Starts watching `targets` recursively. Each debounce window that changed anything
/// calls `on_change` once with the union of what changed; watcher errors after start go
/// to `on_error`. Failing to start (e.g. the inotify watch limit) is an `Err`.
/// Blocking: on Linux this adds a watch per directory.
pub fn start(
    targets: WatchTargets,
    on_change: impl Fn(InvalidateScope) + Send + 'static,
    on_error: impl Fn(String) + Send + 'static,
) -> Result<RepoWatcher, String> {
    let dirs = targets.watch_dirs();
    let handler = move |result: DebounceEventResult| match result {
        Ok(events) => {
            let scope = targets.scope_of(&events);
            if scope.refs || scope.worktree || scope.config {
                on_change(scope);
            }
        }
        Err(errors) => {
            let messages: Vec<String> = errors.iter().map(ToString::to_string).collect();
            on_error(messages.join("; "));
        }
    };
    // No file-id cache: we only classify paths and never need rename stitching, and the
    // cache would walk the whole tree on start.
    let mut debouncer = new_debouncer_opt::<_, RecommendedWatcher, NoCache>(
        DEBOUNCE,
        None,
        handler,
        NoCache,
        notify::Config::default(),
    )
    .map_err(|e| e.to_string())?;
    for dir in dirs {
        debouncer
            .watch(&dir, RecursiveMode::Recursive)
            .map_err(|e| format!("cannot watch {}: {e}", dir.display()))?;
    }
    Ok(RepoWatcher {
        _debouncer: debouncer,
    })
}

/// The first path component, when it is a plain name.
fn first_name(rel: &Path) -> Option<&OsStr> {
    match rel.components().next()? {
        Component::Normal(n) => Some(n),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ggit_core::testing::TestRepo;
    use std::sync::mpsc;

    #[test]
    fn classify_table() {
        let cases: &[(&str, Option<Scope>)] = &[
            (".git/HEAD", Some(Scope::Refs)),
            (".git/refs", Some(Scope::Refs)),
            (".git/refs/heads/main", Some(Scope::Refs)),
            (".git/refs/remotes/origin/feature/x", Some(Scope::Refs)),
            (".git/refs/tags/v1", Some(Scope::Refs)),
            (".git/packed-refs", Some(Scope::Refs)),
            (".git/index", Some(Scope::Worktree)),
            (".git/config", Some(Scope::Config)),
            (".git/objects/ab/cdef", None),
            (".git/objects/pack/pack-1.pack", None),
            (".git/logs/HEAD", None),
            (".git/logs/refs/heads/main", None),
            (".git/index.lock", None),
            (".git/HEAD.lock", None),
            (".git/config.lock", None),
            (".git/packed-refs.lock", None),
            (".git/refs/heads/main.lock", None),
            (".git/ORIG_HEAD", None),
            (".git/FETCH_HEAD", None),
            (".git/COMMIT_EDITMSG", None),
            (".git/hooks/pre-commit", None),
            (".git/info/exclude", None),
            (".git/worktrees/wt/HEAD", None),
            (".git/worktrees/wt/index", None),
            (".git/modules/sub/HEAD", None),
            (".git/HEAD/x", None),
            (".git/index/x", None),
            (".git", None),
            ("src/main.rs", Some(Scope::Worktree)),
            ("a.txt", Some(Scope::Worktree)),
            ("Cargo.lock", Some(Scope::Worktree)),
            ("deps/yarn.lock", Some(Scope::Worktree)),
            ("sub/.git/HEAD", Some(Scope::Worktree)),
            (".gitignore", Some(Scope::Worktree)),
            (".github/workflows/ci.yml", Some(Scope::Worktree)),
            ("HEAD", Some(Scope::Worktree)),
            ("refs/heads/main", Some(Scope::Worktree)),
        ];
        for (rel, want) in cases {
            assert_eq!(classify(Path::new(rel)), *want, "{rel}");
        }
    }

    #[test]
    fn linked_worktree_git_dirs_map_onto_dot_git() {
        let t = TargetsFixture::linked();
        let rel = |p: PathBuf| t.targets.relative(&p);
        assert_eq!(
            rel(t.git_dir.join("HEAD")),
            Some(PathBuf::from(".git/HEAD"))
        );
        assert_eq!(
            rel(t.common.join("refs/heads/main")),
            Some(PathBuf::from(".git/refs/heads/main"))
        );
        // This worktree's git dir lies inside the common dir.
        assert_eq!(
            rel(t.common.join("worktrees/wt/index")),
            Some(PathBuf::from(".git/index"))
        );
        // The main worktree's HEAD and index are not ours; shared refs and config are.
        assert_eq!(rel(t.common.join("HEAD")), None);
        assert_eq!(rel(t.common.join("index")), None);
        assert_eq!(
            rel(t.common.join("packed-refs"))
                .as_deref()
                .and_then(classify),
            Some(Scope::Refs)
        );
        assert_eq!(
            rel(t.common.join("config")).as_deref().and_then(classify),
            Some(Scope::Config)
        );
        assert_eq!(rel(t.root.join("a.txt")), Some(PathBuf::from("a.txt")));
        assert_eq!(rel(PathBuf::from("/elsewhere/x")), None);
        // The root and the common dir (which contains the worktree's git dir).
        assert_eq!(
            t.targets.watch_dirs(),
            vec![t.root.clone(), t.common.clone()]
        );
    }

    struct TargetsFixture {
        root: PathBuf,
        git_dir: PathBuf,
        common: PathBuf,
        targets: WatchTargets,
        _main: TestRepo,
        _dir: tempfile::TempDir,
    }

    impl TargetsFixture {
        fn linked() -> Self {
            let main = TestRepo::new();
            main.commit("a.txt", "a\n", "first");
            let dir = tempfile::tempdir().unwrap();
            let wt = dir.path().join("wt");
            main.git(&["worktree", "add", "-q", &wt.to_string_lossy(), "-b", "wt"]);
            let repo = ggit_core::repo::open(&wt).unwrap();
            let g = repo.gix();
            let root = PathBuf::from(repo.id());
            let targets = WatchTargets::new(root.clone(), g.git_dir(), g.common_dir());
            let git_dir = std::fs::canonicalize(g.git_dir()).unwrap();
            let common = std::fs::canonicalize(g.common_dir()).unwrap();
            assert_ne!(git_dir, common);
            Self {
                root,
                git_dir,
                common,
                targets,
                _main: main,
                _dir: dir,
            }
        }
    }

    /// A watcher on a real repository, reporting each batch's scope on a channel.
    struct Watched {
        repo: TestRepo,
        rx: mpsc::Receiver<InvalidateScope>,
        _watcher: RepoWatcher,
    }

    /// Generous: FSEvents and inotify deliver within tens of milliseconds, plus the
    /// 150 ms debounce.
    const WAIT: Duration = Duration::from_secs(5);

    fn watched() -> Watched {
        let repo = TestRepo::new();
        repo.commit("a.txt", "a\n", "first");
        let r = ggit_core::repo::open(repo.path()).unwrap();
        let g = r.gix();
        let targets = WatchTargets::new(PathBuf::from(r.id()), g.git_dir(), g.common_dir());
        let (tx, rx) = mpsc::channel();
        let watcher = start(
            targets,
            move |scope| {
                let _ = tx.send(scope);
            },
            |e| panic!("watcher error: {e}"),
        )
        .unwrap();
        Watched {
            repo,
            rx,
            _watcher: watcher,
        }
    }

    impl Watched {
        /// Waits for a batch matching `want`, skipping unrelated ones.
        fn wait_for(&self, want: impl Fn(&InvalidateScope) -> bool) -> InvalidateScope {
            let deadline = std::time::Instant::now() + WAIT;
            loop {
                let left = deadline.saturating_duration_since(std::time::Instant::now());
                match self.rx.recv_timeout(left) {
                    Ok(s) if want(&s) => return s,
                    Ok(_) => continue,
                    Err(e) => panic!("no matching invalidation within {WAIT:?}: {e}"),
                }
            }
        }

        /// Drains whatever is queued, then waits out one quiet period.
        fn settle(&self) {
            while self.rx.recv_timeout(DEBOUNCE * 4).is_ok() {}
        }
    }

    #[test]
    fn touching_a_worktree_file_invalidates_worktree() {
        let w = watched();
        w.settle();
        let started = std::time::Instant::now();
        std::fs::write(w.repo.path().join("a.txt"), "changed\n").unwrap();
        let s = w.wait_for(|s| s.worktree);
        assert!(!s.refs && !s.config, "{s:?}");
        eprintln!("worktree invalidation after {:?}", started.elapsed());
    }

    #[test]
    fn cli_commit_invalidates_refs() {
        let w = watched();
        w.settle();
        w.repo.commit("b.txt", "b\n", "second");
        w.wait_for(|s| s.refs);
    }

    #[test]
    fn config_change_invalidates_config() {
        let w = watched();
        w.settle();
        w.repo.git(&["config", "ggit.test", "1"]);
        w.wait_for(|s| s.config);
    }

    #[test]
    fn writing_under_objects_invalidates_nothing() {
        let w = watched();
        w.settle();
        let dir = w.repo.path().join(".git/objects/zz");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("loose"), "x").unwrap();
        std::fs::write(w.repo.path().join(".git/logs/extra"), "x").unwrap();
        std::fs::write(w.repo.path().join(".git/index.lock.test.lock"), "x").unwrap();
        // Then a worktree write: the first batch we see must be that one alone.
        std::fs::write(w.repo.path().join("marker.txt"), "m").unwrap();
        let s = w.wait_for(|_| true);
        assert_eq!(
            s,
            InvalidateScope {
                refs: false,
                worktree: true,
                config: false
            }
        );
    }

    #[test]
    fn dropping_the_watcher_stops_events() {
        let w = watched();
        w.settle();
        let Watched { repo, rx, _watcher } = w;
        drop(_watcher);
        std::fs::write(repo.path().join("a.txt"), "after drop\n").unwrap();
        assert!(rx.recv_timeout(DEBOUNCE * 6).is_err());
    }
}
