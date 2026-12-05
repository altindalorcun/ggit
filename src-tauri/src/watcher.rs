//! Filesystem watcher of one repository: events are batched into windows of
//! [`DEBOUNCE`] and each window becomes one [`InvalidateScope`]. Plain Rust (no Tauri
//! types).
//!
//! One thread per repository blocks on the event channel while idle (no timers, no
//! polling); the first relevant event opens a window, events are classified as they
//! arrive, and at the window's end the callbacks run once. Changes to ignored,
//! untracked paths (build output and the like) are dropped.
//!
//! Two strategies, picked by the platform's watcher ([`Strategy::for_kind`]):
//! - FSEvents and Windows watch whole trees cheaply: one recursive watch on the root
//!   (and on a git dir outside it).
//! - inotify pays one watch per directory, ignored trees and `.git/objects` included,
//!   from a per-user limit. There the watcher keeps its own set of non-recursive
//!   directory watches ([`watch_set`]), follows directories as they appear and vanish,
//!   re-diffs the set when the ignore rules or the index change, and when the limit is
//!   reached falls back to watching the git dirs only.
//!
//! Our own writes trigger events too; that is expected; the session's generation
//! logic tolerates the extra invalidation, so nothing is suppressed here.

use crate::session::InvalidateScope;
use ggit_core::ignore::IgnoreMatcher;
use notify::event::{AccessKind, AccessMode, ModifyKind, RenameMode};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher, WatcherKind};
use std::cell::{Cell, RefCell};
use std::collections::BTreeSet;
use std::ffi::OsStr;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Component, Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// Events closer together than this are delivered as one batch.
pub const DEBOUNCE: Duration = Duration::from_millis(150);

/// Reported (once) when the OS watch limit is reached and only the git dirs stay
/// watched.
pub const WATCH_LIMIT_MESSAGE: &str = "Too many folders to watch; edits in files need a manual refresh. Commits, staging and branch changes still update automatically.";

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
/// - the operation state (`MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `REBASE_HEAD`,
///   `BISECT_LOG`, `BISECT_START`, `AUTO_MERGE`, `rebase-merge/`, `rebase-apply/`,
///   `sequencer/`) → refs (it decides `operation`);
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
        (
            "MERGE_HEAD" | "CHERRY_PICK_HEAD" | "REVERT_HEAD" | "REBASE_HEAD" | "BISECT_LOG"
            | "BISECT_START" | "AUTO_MERGE",
            1,
        )
        | ("rebase-merge" | "rebase-apply" | "sequencer", _) => Some(Scope::Refs),
        ("index", 1) => Some(Scope::Worktree),
        ("config", 1) => Some(Scope::Config),
        _ => None,
    }
}

/// Whether a change at `rel` (in [`classify`]'s form) changes what git ignores or
/// tracks: any `.gitignore`, `.git/info/exclude`, `.git/index` or `.git/config`.
fn changes_ignore_rules(rel: &Path) -> bool {
    if first_name(rel) == Some(OsStr::new(".git")) {
        return [".git/info/exclude", ".git/index", ".git/config"]
            .iter()
            .any(|p| rel == Path::new(p));
    }
    is_gitignore(rel)
}

fn is_gitignore(rel: &Path) -> bool {
    rel.file_name() == Some(OsStr::new(".gitignore"))
}

/// How the working tree is covered.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Strategy {
    /// One recursive watch per root, where the OS watches trees (FSEvents, Windows).
    Recursive,
    /// One non-recursive watch per directory of [`watch_set`], plus the git dirs.
    PerDirectory,
}

impl Strategy {
    /// inotify watches each directory of a recursive watch separately, so it gets the
    /// per-directory strategy; every other backend watches trees.
    fn for_kind(kind: WatcherKind) -> Self {
        match kind {
            WatcherKind::Inotify => Self::PerDirectory,
            _ => Self::Recursive,
        }
    }
}

/// The directories one repository's watcher covers, and how their paths map onto
/// [`classify`]'s `.git/...` form.
#[derive(Clone, Debug)]
pub struct WatchTargets {
    /// Canonical working-tree root.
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

    /// The recursive strategy's watches: the root, plus each git dir that neither lies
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

    /// The per-directory strategy's git-dir watches `(dir, mode, required)`: each git
    /// dir itself (HEAD, index, config, packed-refs), the common dir's `refs/`
    /// recursively and its `info/` (`info/exclude`; optional). Never `objects/` or
    /// `logs/`.
    fn git_watches(&self) -> Vec<(PathBuf, RecursiveMode, bool)> {
        let mut out: Vec<_> = self
            .git_dirs
            .iter()
            .map(|d| (d.clone(), RecursiveMode::NonRecursive, true))
            .collect();
        if let Some(common) = self.git_dirs.last() {
            out.push((common.join("refs"), RecursiveMode::Recursive, true));
            out.push((common.join("info"), RecursiveMode::NonRecursive, false));
        }
        out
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
}

/// Lists a directory's subdirectories (absolute paths).
type ReadDir = Box<dyn Fn(&Path) -> std::io::Result<Vec<PathBuf>> + Send>;

/// The subdirectories of `dir`, not following symlinks (a link can loop, or leave the
/// working tree).
fn read_subdirs(dir: &Path) -> std::io::Result<Vec<PathBuf>> {
    Ok(std::fs::read_dir(dir)?
        .filter_map(Result::ok)
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .map(|e| e.path())
        .collect())
}

/// Whether the per-directory strategy covers the directory `dir`: it lies under `root`,
/// has no component named `.git` (git dirs are watched separately, nested repositories
/// not at all), and `ignored` (given root-relative paths) does not skip it.
fn covers(root: &Path, dir: &Path, ignored: &mut dyn FnMut(&Path) -> bool) -> bool {
    let Ok(rel) = dir.strip_prefix(root) else {
        return false;
    };
    if rel.components().any(|c| c.as_os_str() == ".git") {
        return false;
    }
    rel.as_os_str().is_empty() || !ignored(rel)
}

/// The directories at and below `root` that it covers (see [`covers`]), listed with
/// `read_dir`. One that cannot be read (e.g. it vanished during the walk) is left out
/// with everything below it.
fn walk(
    root: &Path,
    ignored: &mut dyn FnMut(&Path) -> bool,
    read_dir: &dyn Fn(&Path) -> std::io::Result<Vec<PathBuf>>,
) -> BTreeSet<PathBuf> {
    let mut out = BTreeSet::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(children) = read_dir(&dir) else {
            continue;
        };
        stack.extend(children.into_iter().filter(|c| covers(root, c, ignored)));
        out.insert(dir);
    }
    out
}

/// The working-tree directories the per-directory strategy watches: every directory
/// `matcher` does not ignore (an excluded directory holding tracked files is not
/// ignored, whatever encloses it), never one named `.git`. Pure apart from
/// `read_dir`, which lists a directory's subdirectories.
fn watch_set(
    root: &Path,
    matcher: &mut IgnoreMatcher,
    read_dir: impl Fn(&Path) -> std::io::Result<Vec<PathBuf>>,
) -> BTreeSet<PathBuf> {
    walk(root, &mut |rel| matcher.is_ignored_dir(rel), &read_dir)
}

/// Adds and removes OS watches; a trait so tests can record them and inject errors.
trait WatchBackend: Send {
    fn watch(&mut self, path: &Path, mode: RecursiveMode) -> notify::Result<()>;
    fn unwatch(&mut self, path: &Path) -> notify::Result<()>;
}

impl WatchBackend for RecommendedWatcher {
    fn watch(&mut self, path: &Path, mode: RecursiveMode) -> notify::Result<()> {
        Watcher::watch(self, path, mode)
    }

    fn unwatch(&mut self, path: &Path) -> notify::Result<()> {
        Watcher::unwatch(self, path)
    }
}

/// The OS watch limit (inotify's `max_user_watches`) was reached.
#[derive(Debug)]
struct LimitReached;

fn is_limit(e: &notify::Error) -> bool {
    matches!(e.kind, notify::ErrorKind::MaxFilesWatch)
}

/// The per-directory strategy's working-tree watches.
struct DirWatches {
    root: PathBuf,
    /// Directories with an active non-recursive watch.
    dirs: BTreeSet<PathBuf>,
    /// The watch limit was reached: only the git dirs are watched from then on.
    degraded: bool,
    read_dir: ReadDir,
}

impl DirWatches {
    /// Watches `dir`; `Ok(false)` when it cannot be watched for another reason than the
    /// limit (it vanished, or is unreadable).
    fn add(&mut self, b: &mut dyn WatchBackend, dir: &Path) -> Result<bool, LimitReached> {
        match b.watch(dir, RecursiveMode::NonRecursive) {
            Ok(()) => {
                self.dirs.insert(dir.to_path_buf());
                Ok(true)
            }
            Err(e) if is_limit(&e) => Err(LimitReached),
            Err(_) => Ok(false),
        }
    }

    /// Drops the watches of `dir` and every directory below it. Errors are ignored:
    /// the OS drops the watch of a deleted directory by itself.
    fn remove_under(&mut self, b: &mut dyn WatchBackend, dir: &Path) {
        // Path order keeps a directory's descendants right after it.
        let gone: Vec<PathBuf> = self
            .dirs
            .range(dir.to_path_buf()..)
            .take_while(|d| d.starts_with(dir))
            .cloned()
            .collect();
        for d in gone {
            self.dirs.remove(&d);
            let _ = b.unwatch(&d);
        }
    }

    /// Watches the new directory `start` and the covered directories below it. Each
    /// directory is watched before it is listed, so a subdirectory created meanwhile
    /// is either listed or reported by that watch. Whether anything was added.
    fn scan(
        &mut self,
        b: &mut dyn WatchBackend,
        start: &Path,
        ignored: &mut dyn FnMut(&Path) -> bool,
    ) -> Result<bool, LimitReached> {
        if self.degraded || self.dirs.contains(start) || !covers(&self.root, start, ignored) {
            return Ok(false);
        }
        let mut added = false;
        let mut stack = vec![start.to_path_buf()];
        while let Some(dir) = stack.pop() {
            if !self.add(b, &dir)? {
                continue;
            }
            added = true;
            let Ok(children) = (self.read_dir)(&dir) else {
                continue;
            };
            stack.extend(
                children
                    .into_iter()
                    .filter(|c| !self.dirs.contains(c) && covers(&self.root, c, ignored)),
            );
        }
        Ok(added)
    }

    /// Makes the watched set `want`: stale watches go first (freeing room), then the
    /// new ones are scanned, parents before children, so a directory created since
    /// `want` was computed is watched too.
    fn sync(
        &mut self,
        b: &mut dyn WatchBackend,
        want: &BTreeSet<PathBuf>,
        ignored: &mut dyn FnMut(&Path) -> bool,
    ) -> Result<(), LimitReached> {
        let stale: Vec<PathBuf> = self.dirs.difference(want).cloned().collect();
        for d in stale {
            self.dirs.remove(&d);
            let _ = b.unwatch(&d);
        }
        let fresh: Vec<PathBuf> = want.difference(&self.dirs).cloned().collect();
        for d in fresh {
            self.scan(b, &d, ignored)?;
        }
        Ok(())
    }

    /// After an index change (`old` and `new` tracked directories, root-relative, from
    /// [`IgnoreMatcher::tracked_dirs`]): unwatches directories that stopped holding
    /// tracked files and are ignored now, and scans those that started to and are not
    /// watched yet. Directories whose tracked state did not change are not touched.
    fn retrack(
        &mut self,
        b: &mut dyn WatchBackend,
        old: &BTreeSet<PathBuf>,
        new: &BTreeSet<PathBuf>,
        ignored: &mut dyn FnMut(&Path) -> bool,
    ) -> Result<(), LimitReached> {
        // Parents first: a removed parent takes its children along.
        for rel in old.difference(new) {
            let dir = self.root.join(rel);
            if self.dirs.contains(&dir) && ignored(rel) {
                self.remove_under(b, &dir);
            }
        }
        for rel in new.difference(old) {
            let dir = self.root.join(rel);
            if !self.dirs.contains(&dir) {
                self.scan(b, &dir, ignored)?;
            }
        }
        Ok(())
    }

    /// Drops every working-tree watch for good; `false` when that already happened.
    fn fall_back(&mut self, b: &mut dyn WatchBackend) -> bool {
        if self.degraded {
            return false;
        }
        self.degraded = true;
        for d in std::mem::take(&mut self.dirs) {
            let _ = b.unwatch(&d);
        }
        true
    }
}

/// Access events (opening or reading a file) change nothing; reacting to them would
/// loop, since computing status reads files. A close after writing does count.
fn is_read_only(kind: &EventKind) -> bool {
    matches!(kind, EventKind::Access(a) if *a != AccessKind::Close(AccessMode::Write))
}

/// How much of the per-directory watch set a window's changes may have changed.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord)]
enum Resync {
    #[default]
    No,
    /// Only the index changed: only directories whose tracked state changed can.
    Index,
    /// Ignore rules changed (or events were lost): walk the working tree again.
    Full,
}

/// What one window collected: constant size however many events arrive.
#[derive(Debug, Default, PartialEq, Eq)]
struct Window {
    scope: InvalidateScope,
    /// The first watcher error of the window.
    error: Option<String>,
    /// Per-directory strategy: what to recompute of the watched set when the window
    /// ends.
    resync: Resync,
    /// The git dir's `index` changed in this window.
    git_index: bool,
}

impl Window {
    fn is_empty(&self) -> bool {
        self.scope == InvalidateScope::default()
            && self.error.is_none()
            && self.resync == Resync::No
    }
}

/// Input of the batching thread.
enum Msg {
    Event(notify::Result<Event>),
    /// Sent when the [`RepoWatcher`] is dropped.
    Stop,
}

/// Where the batching loop reads from; a trait so tests can count wake-ups.
trait Source {
    /// Blocks until a message arrives; `None` once every sender is gone.
    fn recv(&self) -> Option<Msg>;
    fn recv_timeout(&self, timeout: Duration) -> Result<Msg, RecvTimeoutError>;
}

impl Source for mpsc::Receiver<Msg> {
    fn recv(&self) -> Option<Msg> {
        mpsc::Receiver::recv(self).ok()
    }

    fn recv_timeout(&self, timeout: Duration) -> Result<Msg, RecvTimeoutError> {
        mpsc::Receiver::recv_timeout(self, timeout)
    }
}

/// The batching loop. Idle, it blocks in `recv` with no timeout. An event that changes
/// something opens a window of `window`; later events join it until its deadline, then
/// `flush` runs once with what the window collected. Ends on `Stop` or when the senders
/// are gone (a window cut short that way is dropped).
fn batch_loop(
    src: &impl Source,
    window: Duration,
    mut absorb: impl FnMut(&mut Window, notify::Result<Event>),
    mut flush: impl FnMut(Window),
) {
    loop {
        let mut w = Window::default();
        while w.is_empty() {
            match src.recv() {
                Some(Msg::Event(e)) => absorb(&mut w, e),
                Some(Msg::Stop) | None => return,
            }
        }
        let deadline = Instant::now() + window;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                break;
            }
            match src.recv_timeout(left) {
                Ok(Msg::Event(e)) => absorb(&mut w, e),
                Ok(Msg::Stop) | Err(RecvTimeoutError::Disconnected) => return,
                Err(RecvTimeoutError::Timeout) => break,
            }
        }
        flush(w);
    }
}

#[cfg(test)]
type PathHook = Box<dyn FnMut(&Path) + Send>;

/// Turns events into a [`Window`]: classifies paths and drops changes to ignored,
/// untracked paths. The ignore matcher is (re)built lazily after anything that changes
/// the ignore rules or the index.
struct Classifier {
    targets: WatchTargets,
    matcher: Option<IgnoreMatcher>,
    /// The matcher must be rebuilt before the next decision.
    dirty: bool,
    #[cfg(test)]
    builds: usize,
    /// Called with every event path before it is classified.
    #[cfg(test)]
    hook: Option<PathHook>,
}

impl Classifier {
    fn new(targets: WatchTargets) -> Self {
        Self {
            targets,
            matcher: None,
            dirty: true,
            #[cfg(test)]
            builds: 0,
            #[cfg(test)]
            hook: None,
        }
    }

    fn absorb(&mut self, w: &mut Window, event: notify::Result<Event>) {
        let event = match event {
            Ok(e) => e,
            Err(e) => {
                w.error.get_or_insert_with(|| e.to_string());
                return;
            }
        };
        if event.need_rescan() {
            w.scope = InvalidateScope::ALL;
            self.dirty = true;
            return;
        }
        if is_read_only(&event.kind) {
            return;
        }
        for path in &event.paths {
            #[cfg(test)]
            if let Some(hook) = &mut self.hook {
                hook(path);
            }
            let Some(rel) = self.targets.relative(path) else {
                continue;
            };
            if changes_ignore_rules(&rel) {
                self.dirty = true;
            }
            if rel == Path::new(".git/index") {
                w.git_index = true;
            }
            match classify(&rel) {
                Some(Scope::Refs) => w.scope.refs = true,
                Some(Scope::Config) => w.scope.config = true,
                Some(Scope::Worktree) => {
                    let in_worktree = first_name(&rel) != Some(OsStr::new(".git"));
                    if in_worktree && !is_gitignore(&rel) && self.ignored(&rel) {
                        continue;
                    }
                    w.scope.worktree = true;
                }
                None => {}
            }
        }
    }

    /// Ends a window: while an operation is in progress an index change also counts as
    /// refs, since `conflictedCount` is read with them. One `exists` sweep per window.
    fn finish(&self, w: &mut Window) {
        if w.git_index && !w.scope.refs && self.operation_in_progress() {
            w.scope.refs = true;
        }
    }

    fn operation_in_progress(&self) -> bool {
        let Some(dir) = self.targets.git_dirs.first() else {
            return false;
        };
        [
            "MERGE_HEAD",
            "CHERRY_PICK_HEAD",
            "REVERT_HEAD",
            "REBASE_HEAD",
            "rebase-merge",
            "rebase-apply",
            "sequencer",
        ]
        .iter()
        .any(|n| dir.join(n).exists())
    }

    /// The current ignore matcher, rebuilt first when its inputs changed. `None` when
    /// the repository does not open.
    fn matcher(&mut self) -> Option<&mut IgnoreMatcher> {
        if self.dirty {
            self.dirty = false;
            self.matcher = self.build();
            #[cfg(test)]
            {
                self.builds += 1;
            }
        }
        self.matcher.as_mut()
    }

    /// Whether `rel` is ignored and untracked. Without a matcher, nothing is.
    fn ignored(&mut self, rel: &Path) -> bool {
        self.matcher().is_some_and(|m| m.is_ignored(rel))
    }

    /// Like [`ignored`](Self::ignored) for a directory, without touching the filesystem.
    fn ignored_dir(&mut self, rel: &Path) -> bool {
        self.matcher().is_some_and(|m| m.is_ignored_dir(rel))
    }

    fn build(&self) -> Option<IgnoreMatcher> {
        let repo = ggit_core::repo::open(&self.targets.root).ok()?;
        // Discovery walks upward; an enclosing repository's rules are not ours.
        if Path::new(&repo.id()) != self.targets.root {
            return None;
        }
        IgnoreMatcher::new(&repo).ok()
    }
}

/// One git-dir watch of the per-directory strategy.
struct GitWatch {
    path: PathBuf,
    mode: RecursiveMode,
    /// Missing directories (an optional `info/` at start, or one deleted since) are
    /// watched again once they are created.
    active: bool,
}

/// What the per-directory strategy watches, for the real-inotify tests.
#[cfg(all(test, target_os = "linux"))]
#[derive(Clone, Debug, Default)]
struct Probe {
    dirs: BTreeSet<PathBuf>,
    git: BTreeSet<PathBuf>,
}

/// Everything the watcher thread owns: the classifier, the OS watcher and, with the
/// per-directory strategy, its directory and git-dir watches.
struct Pipeline<B> {
    classifier: Classifier,
    backend: B,
    /// `None` with the recursive strategy.
    dirs: Option<DirWatches>,
    /// Empty with the recursive strategy.
    git: Vec<GitWatch>,
    /// The next window ends with a resync even if nothing asks for one (after a
    /// panic, or a resync that had no ignore matcher).
    pending_resync: bool,
    /// The index's tracked directories as of the last scan or resync; `None` when
    /// unknown (no matcher then), which makes the next index-only resync a full one.
    tracked: Option<BTreeSet<PathBuf>>,
    #[cfg(all(test, target_os = "linux"))]
    probe: std::sync::Arc<std::sync::Mutex<Probe>>,
}

impl<B: WatchBackend> Pipeline<B> {
    /// Adds `strategy`'s watches through `backend`. Fails when the root or a required
    /// git dir cannot be watched; the flag says the watch limit was reached (only the
    /// git dirs are watched then).
    fn start(
        targets: WatchTargets,
        mut backend: B,
        strategy: Strategy,
        read_dir: ReadDir,
    ) -> Result<(Self, bool), String> {
        let cannot =
            |dir: &Path, e: &dyn std::fmt::Display| format!("cannot watch {}: {e}", dir.display());
        let root = targets.root.clone();
        let mut git = Vec::new();
        let dirs = match strategy {
            Strategy::Recursive => {
                for dir in targets.watch_dirs() {
                    backend
                        .watch(&dir, RecursiveMode::Recursive)
                        .map_err(|e| cannot(&dir, &e))?;
                }
                None
            }
            Strategy::PerDirectory => {
                // Git dirs first: they get the watch budget before the working tree.
                for (dir, mode, required) in targets.git_watches() {
                    let active = match backend.watch(&dir, mode) {
                        Ok(()) => true,
                        Err(e) if required => return Err(cannot(&dir, &e)),
                        Err(_) => false,
                    };
                    git.push(GitWatch {
                        path: dir,
                        mode,
                        active,
                    });
                }
                Some(DirWatches {
                    root: root.clone(),
                    dirs: BTreeSet::new(),
                    degraded: false,
                    read_dir,
                })
            }
        };
        let mut p = Self {
            classifier: Classifier::new(targets),
            backend,
            dirs,
            git,
            pending_resync: false,
            tracked: None,
            #[cfg(all(test, target_os = "linux"))]
            probe: Default::default(),
        };
        let limited = p.initial_scan();
        if let Some(d) = &p.dirs {
            if !d.degraded && !d.dirs.contains(&root) {
                return Err(cannot(&root, &"the folder cannot be read"));
            }
        }
        p.publish();
        Ok((p, limited))
    }

    /// Per-directory strategy: watches the working tree in one pass, each directory
    /// before it is listed. Without an ignore matcher (the repository does not open)
    /// nothing is ignored: too many watches beat none. Whether the limit was reached.
    fn initial_scan(&mut self) -> bool {
        let Some(d) = self.dirs.as_mut() else {
            return false;
        };
        let root = d.root.clone();
        let classifier = &mut self.classifier;
        let limited = match d.scan(&mut self.backend, &root, &mut |rel| {
            classifier.ignored_dir(rel)
        }) {
            Ok(_) => false,
            Err(LimitReached) => d.fall_back(&mut self.backend),
        };
        self.tracked = self.classifier.matcher().map(|m| m.tracked_dirs());
        limited
    }

    /// Per-directory strategy: brings the watches up to date with the ignore rules and
    /// the index. `Full` walks the working tree and diffs; `Index` only revisits the
    /// directories whose tracked state changed (no filesystem access when none did).
    /// On the watch limit it falls back to the git dirs; whether that happened now.
    /// Without an ignore matcher the watches stay as they are until a later window.
    fn resync(&mut self, kind: Resync) -> bool {
        let Some(d) = self.dirs.as_mut().filter(|d| !d.degraded) else {
            return false;
        };
        let Some(m) = self.classifier.matcher() else {
            self.classifier.dirty = true;
            self.pending_resync = true;
            return false;
        };
        let tracked = m.tracked_dirs();
        // `Ok`: the full set to watch; `Err`: the tracked directories to diff against.
        let plan = match (kind, self.tracked.take()) {
            (Resync::Index, Some(old)) => Err(old),
            _ => Ok(watch_set(&d.root, m, &*d.read_dir)),
        };
        let classifier = &mut self.classifier;
        let ignored = &mut |rel: &Path| classifier.ignored_dir(rel);
        let result = match plan {
            Ok(want) => d.sync(&mut self.backend, &want, ignored),
            Err(old) => d.retrack(&mut self.backend, &old, &tracked, ignored),
        };
        self.tracked = Some(tracked);
        match result {
            Ok(()) => false,
            Err(LimitReached) => d.fall_back(&mut self.backend),
        }
    }

    /// A git-dir watch whose directory is gone (`active == false`) and was created at
    /// `path` is added again; whether `path` is one of the git-dir watches.
    fn rewatch_git(&mut self, path: &Path) -> bool {
        let Some(g) = self.git.iter_mut().find(|g| g.path == path) else {
            return false;
        };
        if !g.active {
            g.active = self.backend.watch(&g.path, g.mode).is_ok();
        }
        true
    }

    fn absorb(&mut self, w: &mut Window, event: notify::Result<Event>) {
        if self.dirs.is_some() {
            match &event {
                // E.g. refs/ growing a directory past the limit.
                Err(e) if is_limit(e) => {
                    self.fall_back(w);
                    return;
                }
                Ok(e) => self.track(w, e),
                Err(_) => {}
            }
        }
        self.classifier.absorb(w, event);
        self.publish();
    }

    /// Per-directory strategy: follows directories appearing and disappearing, and
    /// asks for a resync when the ignore inputs change.
    fn track(&mut self, w: &mut Window, event: &Event) {
        if is_read_only(&event.kind) {
            return;
        }
        if event.need_rescan() {
            w.resync = Resync::Full;
            return;
        }
        let paths = &event.paths[..];
        let (gone, new) = match event.kind {
            EventKind::Create(_) | EventKind::Modify(ModifyKind::Name(RenameMode::To)) => {
                (&[][..], paths)
            }
            EventKind::Remove(_) | EventKind::Modify(ModifyKind::Name(RenameMode::From)) => {
                (paths, &[][..])
            }
            EventKind::Modify(ModifyKind::Name(RenameMode::Both)) => {
                paths.split_at(paths.len().min(1))
            }
            _ => (&[][..], &[][..]),
        };
        for rel in paths
            .iter()
            .filter_map(|p| self.classifier.targets.relative(p))
        {
            if rel == Path::new(".git/index") {
                w.resync = w.resync.max(Resync::Index);
            } else if changes_ignore_rules(&rel) {
                w.resync = Resync::Full;
            }
        }
        for g in self.git.iter_mut().filter(|g| gone.contains(&g.path)) {
            g.active = false;
            let _ = self.backend.unwatch(&g.path);
        }
        let new: Vec<&PathBuf> = new.iter().filter(|p| !self.rewatch_git(p)).collect();
        let Some(d) = self.dirs.as_mut() else {
            return;
        };
        for path in gone {
            d.remove_under(&mut self.backend, path);
        }
        let mut limited = false;
        for path in new {
            let is_dir = std::fs::symlink_metadata(path).is_ok_and(|m| m.is_dir());
            if !is_dir {
                continue;
            }
            let classifier = &mut self.classifier;
            match d.scan(&mut self.backend, path, &mut |rel| {
                classifier.ignored_dir(rel)
            }) {
                Ok(true) => w.scope.worktree = true,
                Ok(false) => {}
                Err(LimitReached) => {
                    limited = true;
                    break;
                }
            }
        }
        if limited {
            self.fall_back(w);
        }
    }

    /// Drops the working-tree watches; the first time, the window reports why.
    fn fall_back(&mut self, w: &mut Window) {
        if let Some(d) = self.dirs.as_mut() {
            if d.fall_back(&mut self.backend) {
                w.error = Some(WATCH_LIMIT_MESSAGE.to_string());
            }
        }
        self.publish();
    }

    /// Ends a window: resyncs the watched set when asked, then reports.
    fn flush(
        &mut self,
        mut w: Window,
        on_change: &dyn Fn(InvalidateScope),
        on_error: &dyn Fn(String),
    ) {
        if std::mem::take(&mut self.pending_resync) {
            w.resync = Resync::Full;
        }
        if w.resync != Resync::No && self.resync(w.resync) {
            w.error = Some(WATCH_LIMIT_MESSAGE.to_string());
        }
        self.classifier.finish(&mut w);
        self.publish();
        if let Some(e) = w.error {
            on_error(e);
        }
        if w.scope != InvalidateScope::default() {
            on_change(w.scope);
        }
    }

    /// State after a caught panic may be half-updated (a lost directory event, say):
    /// decide ignores afresh and resync the watches when the next window ends.
    fn recover(&mut self) {
        self.classifier.dirty = true;
        self.pending_resync = true;
    }

    #[cfg(all(test, target_os = "linux"))]
    fn publish(&self) {
        let dirs = self
            .dirs
            .as_ref()
            .map(|d| d.dirs.clone())
            .unwrap_or_default();
        let git = self
            .git
            .iter()
            .filter(|g| g.active)
            .map(|g| g.path.clone())
            .collect();
        *self.probe.lock().unwrap() = Probe { dirs, git };
    }

    #[cfg(not(all(test, target_os = "linux")))]
    fn publish(&self) {}
}

/// The text of a panic payload.
fn panic_message(payload: &(dyn std::any::Any + Send)) -> &str {
    payload
        .downcast_ref::<&str>()
        .copied()
        .or_else(|| payload.downcast_ref::<String>().map(String::as_str))
        .unwrap_or("unknown panic")
}

/// The watcher thread's body: batches what `src` delivers through `pipeline` until
/// stopped. A panic while handling an event or ending a window is caught; the first
/// one is reported through `on_error`, and the thread goes on.
fn run<B: WatchBackend>(
    src: &impl Source,
    pipeline: Pipeline<B>,
    window: Duration,
    on_change: impl Fn(InvalidateScope),
    on_error: impl Fn(String),
) {
    let pipeline = RefCell::new(pipeline);
    let panicked = Cell::new(false);
    let guarded = |f: &mut dyn FnMut(&mut Pipeline<B>)| {
        let result = catch_unwind(AssertUnwindSafe(|| f(&mut pipeline.borrow_mut())));
        if let Err(payload) = result {
            if let Ok(mut p) = pipeline.try_borrow_mut() {
                p.recover();
            }
            if !panicked.replace(true) {
                on_error(format!(
                    "the file watcher hit an internal error: {}",
                    panic_message(&*payload)
                ));
            }
        }
    };
    batch_loop(
        src,
        window,
        |w, e| {
            let mut e = Some(e);
            guarded(&mut |p| {
                if let Some(e) = e.take() {
                    p.absorb(w, e);
                }
            });
        },
        |w| {
            let mut w = Some(w);
            guarded(&mut |p| {
                if let Some(w) = w.take() {
                    p.flush(w, &on_change, &on_error);
                }
            });
        },
    );
}

/// A running watcher; dropping it stops watching and joins its thread.
pub struct RepoWatcher {
    stop: mpsc::Sender<Msg>,
    thread: Option<JoinHandle<()>>,
    #[cfg(all(test, target_os = "linux"))]
    probe: std::sync::Arc<std::sync::Mutex<Probe>>,
}

impl Drop for RepoWatcher {
    fn drop(&mut self) {
        // The thread owns the OS watcher and drops it on its way out.
        let _ = self.stop.send(Msg::Stop);
        if let Some(thread) = self.thread.take() {
            // The last session reference can be dropped by a callback on this very thread.
            if thread.thread().id() != std::thread::current().id() {
                let _ = thread.join();
            }
        }
    }
}

/// Starts watching `targets` with the platform's [`Strategy`]. Each window that
/// changed anything calls `on_error` (first error) and/or `on_change` (union of what
/// changed) once; reaching the watch limit calls `on_error` with
/// [`WATCH_LIMIT_MESSAGE`] once and keeps the git dirs watched. Failing to start is an
/// `Err`. Blocking: the per-directory strategy walks the working tree.
pub fn start(
    targets: WatchTargets,
    on_change: impl Fn(InvalidateScope) + Send + 'static,
    on_error: impl Fn(String) + Send + 'static,
) -> Result<RepoWatcher, String> {
    let (tx, rx) = mpsc::channel();
    let events = tx.clone();
    let watcher = notify::recommended_watcher(move |res| {
        let _ = events.send(Msg::Event(res));
    })
    .map_err(|e| e.to_string())?;
    let strategy = Strategy::for_kind(RecommendedWatcher::kind());
    let (pipeline, limited) = Pipeline::start(targets, watcher, strategy, Box::new(read_subdirs))?;
    spawn(pipeline, limited, tx, rx, on_change, on_error)
}

/// Runs `pipeline` on its own thread, reading `rx` (`stop` is its sender). `limited`
/// (the watch limit was reached while starting) is reported first.
fn spawn<B: WatchBackend + 'static>(
    pipeline: Pipeline<B>,
    limited: bool,
    stop: mpsc::Sender<Msg>,
    rx: mpsc::Receiver<Msg>,
    on_change: impl Fn(InvalidateScope) + Send + 'static,
    on_error: impl Fn(String) + Send + 'static,
) -> Result<RepoWatcher, String> {
    if limited {
        on_error(WATCH_LIMIT_MESSAGE.to_string());
    }
    #[cfg(all(test, target_os = "linux"))]
    let probe = pipeline.probe.clone();
    let thread = std::thread::Builder::new()
        .name("ggit-watch".into())
        .spawn(move || run(&rx, pipeline, DEBOUNCE, on_change, on_error))
        .map_err(|e| e.to_string())?;
    Ok(RepoWatcher {
        stop,
        thread: Some(thread),
        #[cfg(all(test, target_os = "linux"))]
        probe,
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
    use notify::event::{Flag, ModifyKind};
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    use std::sync::Arc;

    // ---- batching loop, with synthetic events ----

    /// A [`Source`] that counts how often the loop wakes up.
    struct Counting {
        rx: mpsc::Receiver<Msg>,
        recvs: Arc<AtomicUsize>,
        timed: Arc<AtomicUsize>,
    }

    impl Source for Counting {
        fn recv(&self) -> Option<Msg> {
            self.recvs.fetch_add(1, SeqCst);
            self.rx.recv().ok()
        }

        fn recv_timeout(&self, timeout: Duration) -> Result<Msg, RecvTimeoutError> {
            self.timed.fetch_add(1, SeqCst);
            self.rx.recv_timeout(timeout)
        }
    }

    /// Synthetic classification: path `w` → worktree, `r` → refs, anything else nothing.
    fn absorb_synthetic(w: &mut Window, e: notify::Result<Event>) {
        match e {
            Ok(e) => {
                for p in &e.paths {
                    match p.to_str() {
                        Some("w") => w.scope.worktree = true,
                        Some("r") => w.scope.refs = true,
                        _ => {}
                    }
                }
            }
            Err(e) => {
                w.error.get_or_insert_with(|| e.to_string());
            }
        }
    }

    fn ev(path: &str) -> Msg {
        Msg::Event(Ok(
            Event::new(EventKind::Modify(ModifyKind::Any)).add_path(path.into())
        ))
    }

    /// A running [`batch_loop`] with a short window.
    struct Loop {
        tx: mpsc::Sender<Msg>,
        flushed: mpsc::Receiver<Window>,
        recvs: Arc<AtomicUsize>,
        timed: Arc<AtomicUsize>,
        thread: JoinHandle<()>,
    }

    const WINDOW: Duration = Duration::from_millis(60);

    fn spawn_loop() -> Loop {
        let (tx, rx) = mpsc::channel();
        let (out, flushed) = mpsc::channel();
        let (recvs, timed) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let src = Counting {
            rx,
            recvs: recvs.clone(),
            timed: timed.clone(),
        };
        let thread = std::thread::spawn(move || {
            batch_loop(&src, WINDOW, absorb_synthetic, |w| {
                let _ = out.send(w);
            })
        });
        Loop {
            tx,
            flushed,
            recvs,
            timed,
            thread,
        }
    }

    impl Loop {
        fn next(&self) -> Window {
            self.flushed
                .recv_timeout(Duration::from_secs(5))
                .expect("a flush")
        }

        fn assert_quiet(&self) {
            assert!(self.flushed.recv_timeout(WINDOW * 4).is_err());
        }

        fn join(self) {
            let deadline = Instant::now() + Duration::from_secs(5);
            while !self.thread.is_finished() {
                assert!(Instant::now() < deadline, "the loop did not exit");
                std::thread::sleep(Duration::from_millis(5));
            }
            self.thread.join().unwrap();
        }
    }

    fn scope(refs: bool, worktree: bool) -> InvalidateScope {
        InvalidateScope {
            refs,
            worktree,
            config: false,
        }
    }

    #[test]
    fn idle_loop_blocks_without_waking() {
        let l = spawn_loop();
        std::thread::sleep(WINDOW * 5);
        // One blocking receive, no timed waits, no callbacks.
        assert_eq!(l.recvs.load(SeqCst), 1);
        assert_eq!(l.timed.load(SeqCst), 0);
        assert!(l.flushed.try_recv().is_err());
        // Events that change nothing do not open a window either.
        l.tx.send(ev("x")).unwrap();
        l.tx.send(ev("x")).unwrap();
        l.assert_quiet();
        assert_eq!(l.timed.load(SeqCst), 0);
        l.tx.send(Msg::Stop).unwrap();
        l.join();
    }

    #[test]
    fn a_burst_becomes_one_batch_and_windows_are_separate() {
        let l = spawn_loop();
        for i in 0..200 {
            l.tx.send(ev(if i == 150 { "r" } else { "w" })).unwrap();
        }
        assert_eq!(
            l.next(),
            Window {
                scope: scope(true, true),
                ..Window::default()
            }
        );
        l.assert_quiet();
        // The next event opens a new window: one batch per window.
        l.tx.send(ev("w")).unwrap();
        assert_eq!(l.next().scope, scope(false, true));
        l.assert_quiet();
        l.tx.send(Msg::Stop).unwrap();
        l.join();
    }

    #[test]
    fn errors_are_reported_once_per_window() {
        let l = spawn_loop();
        l.tx.send(Msg::Event(Err(notify::Error::generic("first"))))
            .unwrap();
        l.tx.send(Msg::Event(Err(notify::Error::generic("second"))))
            .unwrap();
        l.tx.send(ev("w")).unwrap();
        let w = l.next();
        assert_eq!(w.scope, scope(false, true));
        assert!(w.error.as_deref().unwrap().contains("first"), "{w:?}");
        l.assert_quiet();
        l.tx.send(Msg::Stop).unwrap();
        l.join();
    }

    #[test]
    fn disconnect_ends_the_loop_even_mid_window() {
        let l = spawn_loop();
        l.tx.send(ev("w")).unwrap();
        let Loop {
            tx,
            flushed,
            thread,
            ..
        } = l;
        drop(tx);
        let deadline = Instant::now() + Duration::from_secs(5);
        while !thread.is_finished() {
            assert!(Instant::now() < deadline, "the loop did not exit");
            std::thread::sleep(Duration::from_millis(5));
        }
        thread.join().unwrap();
        // A window cut short by the disconnect is dropped.
        assert!(flushed.try_recv().is_err());
    }

    // ---- classifier, with synthetic events on a real repository ----

    fn modify(path: PathBuf) -> notify::Result<Event> {
        Ok(Event::new(EventKind::Modify(ModifyKind::Any)).add_path(path))
    }

    fn classifier(t: &TestRepo) -> Classifier {
        let r = ggit_core::repo::open(t.path()).unwrap();
        let g = r.gix();
        Classifier::new(WatchTargets::new(
            PathBuf::from(r.id()),
            g.git_dir(),
            g.common_dir(),
        ))
    }

    fn write(t: &TestRepo, rel: &str, content: &str) -> PathBuf {
        let p = std::fs::canonicalize(t.path()).unwrap().join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(&p, content).unwrap();
        p
    }

    fn absorbed(c: &mut Classifier, events: Vec<notify::Result<Event>>) -> Window {
        let mut w = Window::default();
        for e in events {
            c.absorb(&mut w, e);
        }
        w
    }

    #[test]
    fn classifier_drops_ignored_untracked_paths_only() {
        let t = TestRepo::new();
        t.commit(".gitignore", "target/\nbuild/\n", "ignore");
        let tracked = write(&t, "build/keep.txt", "k");
        t.git(&["add", "-f", "build/keep.txt"]);
        let mut c = classifier(&t);
        let out = write(&t, "target/debug/app", "x");
        let w = absorbed(
            &mut c,
            vec![modify(out.clone()), modify(out.parent().unwrap().into())],
        );
        assert!(w.is_empty(), "{w:?}");
        // A tracked file inside an ignored directory still counts.
        assert_eq!(
            absorbed(&mut c, vec![modify(tracked)]).scope,
            scope(false, true)
        );
        // `.gitignore` itself always counts.
        let gi = std::fs::canonicalize(t.path()).unwrap().join(".gitignore");
        assert_eq!(absorbed(&mut c, vec![modify(gi)]).scope, scope(false, true));
        // The first watcher error of a window is kept.
        let w = absorbed(
            &mut c,
            vec![
                Err(notify::Error::generic("first")),
                Err(notify::Error::generic("second")),
            ],
        );
        assert!(w.error.as_deref().unwrap().contains("first"), "{w:?}");
        // A rescan invalidates everything.
        let rescan = Ok(Event::new(EventKind::Other).set_flag(Flag::Rescan));
        assert_eq!(absorbed(&mut c, vec![rescan]).scope, InvalidateScope::ALL);
    }

    #[test]
    fn classifier_rebuilds_its_matcher_when_ignore_inputs_change() {
        let t = TestRepo::new();
        t.commit(".gitignore", "target/\n", "ignore");
        let root = std::fs::canonicalize(t.path()).unwrap();
        let mut c = classifier(&t);
        let a = write(&t, "target/a", "x");
        assert!(absorbed(&mut c, vec![modify(a.clone())]).is_empty());
        assert!(absorbed(&mut c, vec![modify(a.clone())]).is_empty());
        assert_eq!(c.builds, 1, "decisions reuse the matcher");

        // Un-ignore `target/`: the `.gitignore` event counts and later events in it too.
        let gi = write(&t, ".gitignore", "");
        assert_eq!(absorbed(&mut c, vec![modify(gi)]).scope, scope(false, true));
        assert_eq!(
            absorbed(&mut c, vec![modify(a.clone())]).scope,
            scope(false, true)
        );
        assert_eq!(c.builds, 2);

        // `.git/info/exclude` changes the rules without being a scope of its own.
        let ex = write(&t, ".git/info/exclude", "target/\n");
        assert!(absorbed(&mut c, vec![modify(ex)]).is_empty());
        assert!(absorbed(&mut c, vec![modify(a.clone())]).is_empty());
        assert_eq!(c.builds, 3);

        // Index and config changes rebuild it too (they count as worktree / config).
        let w = absorbed(
            &mut c,
            vec![modify(root.join(".git/index")), modify(a.clone())],
        );
        assert_eq!(w.scope, scope(false, true));
        assert_eq!(c.builds, 4);
        let w = absorbed(&mut c, vec![modify(root.join(".git/config")), modify(a)]);
        assert!(w.scope.config && !w.scope.worktree, "{w:?}");
        assert_eq!(c.builds, 5);
    }

    #[test]
    fn index_change_counts_as_refs_only_during_an_operation() {
        let t = TestRepo::new();
        t.commit("a.txt", "a", "init");
        let mut c = classifier(&t);
        let git_dir = std::fs::canonicalize(t.path()).unwrap().join(".git");
        let finished = |c: &mut Classifier| {
            let mut w = absorbed(c, vec![modify(git_dir.join("index"))]);
            assert!(w.scope.worktree, "{w:?}");
            c.finish(&mut w);
            w.scope
        };
        assert_eq!(finished(&mut c), scope(false, true));
        std::fs::write(git_dir.join("MERGE_HEAD"), "0".repeat(40)).unwrap();
        assert_eq!(finished(&mut c), scope(true, true));
        std::fs::remove_file(git_dir.join("MERGE_HEAD")).unwrap();
        std::fs::create_dir(git_dir.join("rebase-merge")).unwrap();
        assert_eq!(finished(&mut c), scope(true, true));
        std::fs::remove_dir(git_dir.join("rebase-merge")).unwrap();
        assert_eq!(finished(&mut c), scope(false, true));
        // A worktree edit alone never triggers the check.
        std::fs::write(git_dir.join("CHERRY_PICK_HEAD"), "0").unwrap();
        let mut w = absorbed(
            &mut c,
            vec![modify(git_dir.parent().unwrap().join("a.txt"))],
        );
        c.finish(&mut w);
        assert_eq!(w.scope, scope(false, true));
    }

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
            (".git/MERGE_HEAD", Some(Scope::Refs)),
            (".git/CHERRY_PICK_HEAD", Some(Scope::Refs)),
            (".git/REVERT_HEAD", Some(Scope::Refs)),
            (".git/REBASE_HEAD", Some(Scope::Refs)),
            (".git/BISECT_LOG", Some(Scope::Refs)),
            (".git/BISECT_START", Some(Scope::Refs)),
            (".git/AUTO_MERGE", Some(Scope::Refs)),
            (".git/rebase-merge", Some(Scope::Refs)),
            (".git/rebase-merge/git-rebase-todo", Some(Scope::Refs)),
            (".git/rebase-apply", Some(Scope::Refs)),
            (".git/rebase-apply/next", Some(Scope::Refs)),
            (".git/sequencer", Some(Scope::Refs)),
            (".git/sequencer/todo", Some(Scope::Refs)),
            (".git/MERGE_HEAD.lock", None),
            (".git/MERGE_MSG", None),
            (".git/MERGE_HEAD/x", None),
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
        watcher: Option<RepoWatcher>,
    }

    /// Generous: FSEvents and inotify deliver within tens of milliseconds, plus the
    /// 150 ms window.
    const WAIT: Duration = Duration::from_secs(5);

    fn watched() -> Watched {
        watched_with(|_| {})
    }

    /// Like [`watched`], running `setup` on the repository before watching starts.
    fn watched_with(setup: impl FnOnce(&TestRepo)) -> Watched {
        let repo = TestRepo::new();
        repo.commit("a.txt", "a\n", "first");
        setup(&repo);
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
        let w = Watched {
            repo,
            rx,
            watcher: Some(watcher),
        };
        w.settle();
        w
    }

    impl Watched {
        fn path(&self, rel: &str) -> PathBuf {
            self.repo.path().join(rel)
        }

        fn write(&self, rel: &str, content: &str) {
            let p = self.path(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, content).unwrap();
        }

        /// Waits for a batch matching `want`, skipping unrelated ones.
        fn wait_for(&self, want: impl Fn(&InvalidateScope) -> bool) -> InvalidateScope {
            let deadline = Instant::now() + WAIT;
            loop {
                let left = deadline.saturating_duration_since(Instant::now());
                match self.rx.recv_timeout(left) {
                    Ok(s) if want(&s) => return s,
                    Ok(_) => continue,
                    Err(e) => panic!("no matching invalidation within {WAIT:?}: {e}"),
                }
            }
        }

        /// Asserts that no batch arrives for a while.
        fn assert_quiet(&self) {
            if let Ok(s) = self.rx.recv_timeout(DEBOUNCE * 6) {
                panic!("unexpected batch {s:?}");
            }
        }

        /// Drains whatever is queued, then waits out one quiet period.
        fn settle(&self) {
            while self.rx.recv_timeout(DEBOUNCE * 4).is_ok() {}
        }

        /// Proves the watcher is alive: a marker write produces a worktree batch.
        fn assert_alive(&self) {
            self.write("marker.txt", &format!("{:?}", Instant::now()));
            self.wait_for(|s| s.worktree);
        }
    }

    fn worktree_only() -> InvalidateScope {
        scope(false, true)
    }

    #[test]
    fn touching_a_worktree_file_invalidates_worktree() {
        let w = watched();
        let started = Instant::now();
        w.write("a.txt", "changed\n");
        let s = w.wait_for(|s| s.worktree);
        assert!(!s.refs && !s.config, "{s:?}");
        eprintln!("worktree invalidation after {:?}", started.elapsed());
    }

    #[test]
    fn cli_commit_invalidates_refs() {
        let w = watched();
        w.repo.commit("b.txt", "b\n", "second");
        w.wait_for(|s| s.refs);
    }

    #[test]
    fn cli_merge_start_and_abort_invalidate_refs() {
        let w = watched_with(|r| {
            r.git(&["checkout", "-b", "other"]);
            r.commit("a.txt", "theirs\n", "theirs");
            r.git(&["checkout", "-"]);
            r.commit("a.txt", "ours\n", "ours");
        });
        assert!(
            w.repo.try_git(&["merge", "other"]).is_err(),
            "must conflict"
        );
        w.wait_for(|s| s.refs);
        w.settle();
        w.repo.git(&["merge", "--abort"]);
        w.wait_for(|s| s.refs);
    }

    #[test]
    fn config_change_invalidates_config() {
        let w = watched();
        w.repo.git(&["config", "ggit.test", "1"]);
        w.wait_for(|s| s.config);
    }

    #[test]
    fn writing_under_objects_invalidates_nothing() {
        let w = watched();
        w.write(".git/objects/zz/loose", "x");
        w.write(".git/logs/extra", "x");
        w.write(".git/index.lock.test.lock", "x");
        w.assert_quiet();
        // Only then a worktree write, which must arrive on its own.
        w.write("marker.txt", "m");
        assert_eq!(w.wait_for(|_| true), worktree_only());
    }

    #[test]
    fn writes_under_an_ignored_tree_produce_no_batch() {
        let w = watched_with(|t| {
            t.commit(".gitignore", "target/\n", "ignore");
        });
        w.write("target/debug/build/out.o", "x");
        w.write("target/debug/app", "x");
        w.assert_quiet();
        w.assert_alive();
    }

    #[test]
    fn a_tracked_file_in_an_ignored_tree_still_counts() {
        let w = watched_with(|t| {
            t.commit(".gitignore", "build/\n", "ignore");
            std::fs::create_dir_all(t.path().join("build")).unwrap();
            std::fs::write(t.path().join("build/keep.txt"), "k").unwrap();
            t.git(&["add", "-f", "build/keep.txt"]);
            t.git(&["commit", "-q", "-m", "keep"]);
        });
        w.write("build/keep.txt", "edited");
        assert_eq!(w.wait_for(|_| true), worktree_only());
    }

    #[test]
    fn un_ignoring_a_tree_makes_its_events_count() {
        let w = watched_with(|t| {
            t.commit(".gitignore", "target/\n", "ignore");
        });
        w.write("target/a", "x");
        w.assert_quiet();
        w.write(".gitignore", "");
        w.wait_for(|s| s.worktree);
        w.settle();
        w.write("target/b", "x");
        assert_eq!(w.wait_for(|_| true), worktree_only());
    }

    #[test]
    fn dropping_the_watcher_stops_events() {
        let mut w = watched();
        w.assert_alive();
        w.settle();
        drop(w.watcher.take());
        w.write("a.txt", "after drop\n");
        assert!(w.rx.recv_timeout(DEBOUNCE * 6).is_err());
    }

    // ---- strategy selection ----

    #[test]
    fn only_inotify_watches_per_directory() {
        assert_eq!(
            Strategy::for_kind(WatcherKind::Inotify),
            Strategy::PerDirectory
        );
        for kind in [
            WatcherKind::Fsevent,
            WatcherKind::ReadDirectoryChangesWatcher,
            WatcherKind::Kqueue,
            WatcherKind::PollWatcher,
        ] {
            assert_eq!(Strategy::for_kind(kind), Strategy::Recursive, "{kind:?}");
        }
    }

    // ---- per-directory strategy: the directory set ----

    fn targets_of(t: &TestRepo) -> WatchTargets {
        let r = ggit_core::repo::open(t.path()).unwrap();
        let g = r.gix();
        WatchTargets::new(PathBuf::from(r.id()), g.git_dir(), g.common_dir())
    }

    fn root_of(t: &TestRepo) -> PathBuf {
        PathBuf::from(ggit_core::repo::open(t.path()).unwrap().id())
    }

    fn mkdir(t: &TestRepo, rel: &str) -> PathBuf {
        let p = root_of(t).join(rel);
        std::fs::create_dir_all(&p).unwrap();
        p
    }

    /// A `read_dir` over a made-up tree of root-relative directories; a leading `-`
    /// marks one its parent lists but that is gone by the time it is read.
    fn fake_tree(root: &Path, dirs: &[&str]) -> impl Fn(&Path) -> std::io::Result<Vec<PathBuf>> {
        let root = root.to_path_buf();
        let all: Vec<(PathBuf, bool)> = dirs
            .iter()
            .map(|d| match d.strip_prefix('-') {
                Some(gone) => (root.join(gone), false),
                None => (root.join(d), true),
            })
            .collect();
        move |dir| {
            if dir != root && !all.iter().any(|(p, readable)| p == dir && *readable) {
                return Err(std::io::ErrorKind::NotFound.into());
            }
            Ok(all
                .iter()
                .filter(|(p, _)| p.parent() == Some(dir))
                .map(|(p, _)| p.clone())
                .collect())
        }
    }

    #[test]
    fn watch_set_covers_unignored_and_tracked_directories() {
        let t = TestRepo::new();
        t.commit(".gitignore", "node_modules/\ntarget\nbuild/\n", "ignore");
        write(&t, "build/keep/k.txt", "k");
        t.git(&["add", "-f", "build/keep/k.txt"]);
        let root = root_of(&t);
        let mut m = IgnoreMatcher::new(&ggit_core::repo::open(&root).unwrap()).unwrap();
        let tree = fake_tree(
            &root,
            &[
                "src",
                "src/a",
                "src/a/target",
                "-src/vanished",
                "node_modules",
                "node_modules/x",
                "build",
                "build/keep",
                "build/keep/deeper",
                "build/out",
                ".git",
                ".git/objects",
                "vendor",
                "vendor/.git",
                "-gone",
            ],
        );
        let want: BTreeSet<PathBuf> = ["", "src", "src/a", "build", "build/keep", "vendor"]
            .iter()
            .map(|d| root.join(d))
            .collect();
        assert_eq!(watch_set(&root, &mut m, &tree), want);
        // A root that cannot be read gives nothing to watch.
        let unreadable = |_: &Path| -> std::io::Result<Vec<PathBuf>> {
            Err(std::io::ErrorKind::NotFound.into())
        };
        assert!(watch_set(&root, &mut m, unreadable).is_empty());
    }

    #[test]
    fn linked_worktrees_watch_both_git_dirs_and_the_shared_refs() {
        use RecursiveMode::{NonRecursive, Recursive};
        let t = TargetsFixture::linked();
        assert_eq!(
            t.targets.git_watches(),
            vec![
                (t.git_dir.clone(), NonRecursive, true),
                (t.common.clone(), NonRecursive, true),
                (t.common.join("refs"), Recursive, true),
                (t.common.join("info"), NonRecursive, false),
            ]
        );
    }

    // ---- per-directory strategy: watches, with a fake backend ----

    /// Records active watches like inotify would; `limit` caps how many may be active.
    #[derive(Clone, Default)]
    struct Fake(Arc<std::sync::Mutex<FakeState>>);

    #[derive(Default)]
    struct FakeState {
        active: std::collections::BTreeMap<PathBuf, RecursiveMode>,
        limit: Option<usize>,
    }

    impl Fake {
        fn limited(limit: usize) -> Self {
            let f = Fake::default();
            f.0.lock().unwrap().limit = Some(limit);
            f
        }

        /// Active watches as root-relative strings ("" is the root) with their modes,
        /// `/`-separated on every platform so expectations read the same on Windows.
        fn watches(&self, root: &Path) -> Vec<(String, RecursiveMode)> {
            let s = self.0.lock().unwrap();
            s.active
                .iter()
                .map(|(p, m)| {
                    let rel = p.strip_prefix(root).expect("a watch under the root");
                    let parts: Vec<_> = rel
                        .components()
                        .map(|c| c.as_os_str().to_string_lossy().into_owned())
                        .collect();
                    (parts.join("/"), *m)
                })
                .collect()
        }
    }

    impl WatchBackend for Fake {
        fn watch(&mut self, path: &Path, mode: RecursiveMode) -> notify::Result<()> {
            let mut s = self.0.lock().unwrap();
            if s.limit.is_some_and(|l| s.active.len() >= l) {
                return Err(notify::Error::new(notify::ErrorKind::MaxFilesWatch)
                    .add_path(path.to_path_buf()));
            }
            if !path.is_dir() {
                return Err(notify::Error::path_not_found().add_path(path.to_path_buf()));
            }
            s.active.insert(path.to_path_buf(), mode);
            Ok(())
        }

        fn unwatch(&mut self, path: &Path) -> notify::Result<()> {
            let mut s = self.0.lock().unwrap();
            match s.active.remove(path) {
                Some(_) => Ok(()),
                None => Err(notify::Error::watch_not_found()),
            }
        }
    }

    const N: RecursiveMode = RecursiveMode::NonRecursive;

    /// The git-dir watches of a plain repository, then `dirs` (non-recursive).
    fn expect(dirs: &[&str]) -> Vec<(String, RecursiveMode)> {
        let mut all: Vec<(String, RecursiveMode)> = [
            (".git", N),
            (".git/info", N),
            (".git/refs", RecursiveMode::Recursive),
        ]
        .iter()
        .chain(dirs.iter().map(|d| (*d, N)).collect::<Vec<_>>().iter())
        .map(|(d, m)| (d.to_string(), *m))
        .collect();
        all.sort_by(|a, b| Path::new(&a.0).cmp(Path::new(&b.0)));
        all
    }

    fn per_directory(t: &TestRepo, fake: &Fake) -> (Pipeline<Fake>, bool) {
        Pipeline::start(
            targets_of(t),
            fake.clone(),
            Strategy::PerDirectory,
            Box::new(read_subdirs),
        )
        .unwrap()
    }

    fn event(kind: EventKind, path: PathBuf) -> notify::Result<Event> {
        Ok(Event::new(kind).add_path(path))
    }

    fn fed(p: &mut Pipeline<Fake>, events: Vec<notify::Result<Event>>) -> Window {
        let mut w = Window::default();
        for e in events {
            p.absorb(&mut w, e);
        }
        w
    }

    /// Ends a window the way the watcher thread does; nothing may be reported.
    fn flushed(p: &mut Pipeline<Fake>, w: Window) {
        p.flush(w, &|s| panic!("unexpected change {s:?}"), &|e| {
            panic!("unexpected error {e}")
        });
    }

    #[test]
    fn per_directory_watches_git_dirs_and_covered_directories_only() {
        let t = TestRepo::new();
        t.commit(".gitignore", "node_modules/\nbuild/\n", "ignore");
        write(&t, "build/keep.txt", "k");
        t.git(&["add", "-f", "build/keep.txt"]);
        for d in [
            "src/a",
            "node_modules/pkg/lib",
            "build/out",
            ".git/objects/zz",
        ] {
            mkdir(&t, d);
        }
        let fake = Fake::default();
        let (_p, limited) = per_directory(&t, &fake);
        assert!(!limited);
        assert_eq!(
            fake.watches(&root_of(&t)),
            expect(&["", "build", "src", "src/a"])
        );
    }

    #[test]
    fn per_directory_follows_directories_as_they_come_and_go() {
        use notify::event::{CreateKind, RemoveKind};
        let t = TestRepo::new();
        t.commit(".gitignore", "node_modules/\n", "ignore");
        mkdir(&t, "src/a");
        mkdir(&t, "node_modules");
        let root = root_of(&t);
        let fake = Fake::default();
        let (mut p, _) = per_directory(&t, &fake);

        // A new tree is watched down to directories made before its watch existed.
        mkdir(&t, "src/new/deep/er");
        let w = fed(
            &mut p,
            vec![event(
                EventKind::Create(CreateKind::Folder),
                root.join("src/new"),
            )],
        );
        assert!(w.scope.worktree, "{w:?}");
        assert_eq!(
            fake.watches(&root),
            expect(&[
                "",
                "src",
                "src/a",
                "src/new",
                "src/new/deep",
                "src/new/deep/er"
            ])
        );

        // One inside an ignored tree is not.
        let ignored = mkdir(&t, "node_modules/pkg");
        let w = fed(
            &mut p,
            vec![event(EventKind::Create(CreateKind::Folder), ignored)],
        );
        assert!(w.is_empty(), "{w:?}");

        // A removed directory's watches go, with everything below it.
        std::fs::remove_dir_all(root.join("src/new")).unwrap();
        fed(
            &mut p,
            vec![event(
                EventKind::Remove(RemoveKind::Folder),
                root.join("src/new"),
            )],
        );
        assert_eq!(fake.watches(&root), expect(&["", "src", "src/a"]));

        // A renamed one moves; notify reports From, To and Both.
        std::fs::rename(root.join("src/a"), root.join("src/b")).unwrap();
        let name = |m| EventKind::Modify(ModifyKind::Name(m));
        fed(
            &mut p,
            vec![
                event(name(RenameMode::From), root.join("src/a")),
                event(name(RenameMode::To), root.join("src/b")),
                Ok(Event::new(name(RenameMode::Both))
                    .add_path(root.join("src/a"))
                    .add_path(root.join("src/b"))),
            ],
        );
        assert_eq!(fake.watches(&root), expect(&["", "src", "src/b"]));

        // Files, vanished paths and symlinks add nothing.
        let file = write(&t, "src/f.txt", "f");
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("src"), root.join("link")).unwrap();
        fed(
            &mut p,
            vec![
                event(EventKind::Create(CreateKind::File), file),
                event(EventKind::Create(CreateKind::Folder), root.join("ghost")),
                event(EventKind::Create(CreateKind::Any), root.join("link")),
            ],
        );
        assert_eq!(fake.watches(&root), expect(&["", "src", "src/b"]));
    }

    #[test]
    fn per_directory_resyncs_when_ignore_inputs_change() {
        let t = TestRepo::new();
        t.commit(".gitignore", "node_modules/\n", "ignore");
        for d in ["src/a", "lib", "node_modules/pkg"] {
            mkdir(&t, d);
        }
        let root = root_of(&t);
        let fake = Fake::default();
        let (mut p, _) = per_directory(&t, &fake);
        assert_eq!(fake.watches(&root), expect(&["", "lib", "src", "src/a"]));

        // Ignoring `src/` drops its watches once the window ends.
        let gi = write(&t, ".gitignore", "node_modules/\nsrc/\n");
        let w = fed(&mut p, vec![modify(gi)]);
        assert!(w.resync == Resync::Full && w.scope.worktree, "{w:?}");
        let w = Window {
            scope: InvalidateScope::default(),
            ..w
        };
        flushed(&mut p, w);
        assert_eq!(fake.watches(&root), expect(&["", "lib"]));

        // `.git/info/exclude` changes nothing visible, yet still resyncs.
        let ex = write(&t, ".git/info/exclude", "lib/\n");
        let w = fed(&mut p, vec![modify(ex)]);
        assert!(
            w.resync == Resync::Full && w.scope == InvalidateScope::default(),
            "{w:?}"
        );
        flushed(&mut p, w);
        assert_eq!(fake.watches(&root), expect(&[""]));

        // A file force-added under an ignored tree brings its directories in.
        write(&t, "node_modules/pkg/keep.js", "k");
        t.git(&["add", "-f", "node_modules/pkg/keep.js"]);
        let w = fed(&mut p, vec![modify(root.join(".git/index"))]);
        assert_eq!(w.resync, Resync::Index);
        let w = Window {
            scope: InvalidateScope::default(),
            ..w
        };
        flushed(&mut p, w);
        assert_eq!(
            fake.watches(&root),
            expect(&["", "node_modules", "node_modules/pkg"])
        );
    }

    #[test]
    fn hitting_the_watch_limit_at_start_keeps_only_the_git_dirs() {
        use notify::event::CreateKind;
        let t = TestRepo::new();
        mkdir(&t, "src/a");
        mkdir(&t, "src/b");
        let root = root_of(&t);
        // The three git-dir watches and two of the four directories fit.
        let fake = Fake::limited(5);
        let (mut p, limited) = per_directory(&t, &fake);
        assert!(limited);
        assert_eq!(fake.watches(&root), expect(&[]));
        // From then on nothing is added, and nothing is reported again.
        let c = mkdir(&t, "src/c");
        let w = fed(
            &mut p,
            vec![
                event(EventKind::Create(CreateKind::Folder), c),
                Err(notify::Error::new(notify::ErrorKind::MaxFilesWatch)),
            ],
        );
        assert_eq!(w.error, None);
        assert_eq!(fake.watches(&root), expect(&[]));
    }

    #[test]
    fn hitting_the_watch_limit_later_falls_back_and_reports_once() {
        use notify::event::CreateKind;
        let t = TestRepo::new();
        mkdir(&t, "src");
        let root = root_of(&t);
        let fake = Fake::limited(5);
        let (mut p, limited) = per_directory(&t, &fake);
        assert!(!limited);
        assert_eq!(fake.watches(&root), expect(&["", "src"]));
        let new = mkdir(&t, "src/new");
        let w = fed(
            &mut p,
            vec![event(EventKind::Create(CreateKind::Folder), new)],
        );
        assert_eq!(w.error.as_deref(), Some(WATCH_LIMIT_MESSAGE));
        assert_eq!(fake.watches(&root), expect(&[]));
        let w = fed(
            &mut p,
            vec![Err(notify::Error::new(notify::ErrorKind::MaxFilesWatch))],
        );
        assert_eq!(w.error, None);
    }

    #[test]
    fn a_watch_limit_error_from_the_os_falls_back_too() {
        let t = TestRepo::new();
        let root = root_of(&t);
        let fake = Fake::default();
        let (mut p, _) = per_directory(&t, &fake);
        let w = fed(
            &mut p,
            vec![Err(notify::Error::new(notify::ErrorKind::MaxFilesWatch))],
        );
        assert_eq!(w.error.as_deref(), Some(WATCH_LIMIT_MESSAGE));
        assert_eq!(fake.watches(&root), expect(&[]));
    }

    // ---- the watcher thread, with a fake backend and synthetic events ----

    struct Spawned {
        tx: mpsc::Sender<Msg>,
        changed: mpsc::Receiver<InvalidateScope>,
        errors: mpsc::Receiver<String>,
        _watcher: RepoWatcher,
    }

    fn spawned(p: Pipeline<Fake>, limited: bool) -> Spawned {
        let (tx, rx) = mpsc::channel();
        let (changes, changed) = mpsc::channel();
        let (errs, errors) = mpsc::channel();
        let watcher = spawn(
            p,
            limited,
            tx.clone(),
            rx,
            move |s| {
                let _ = changes.send(s);
            },
            move |e| {
                let _ = errs.send(e);
            },
        )
        .unwrap();
        Spawned {
            tx,
            changed,
            errors,
            _watcher: watcher,
        }
    }

    #[test]
    fn the_watch_limit_at_start_is_reported_once() {
        let t = TestRepo::new();
        mkdir(&t, "src");
        let fake = Fake::limited(3);
        let (p, limited) = per_directory(&t, &fake);
        let s = spawned(p, limited);
        assert_eq!(s.errors.recv_timeout(WAIT).unwrap(), WATCH_LIMIT_MESSAGE);
        s.tx.send(Msg::Event(Err(notify::Error::new(
            notify::ErrorKind::MaxFilesWatch,
        ))))
        .unwrap();
        // Git-dir changes still arrive.
        s.tx.send(Msg::Event(modify(root_of(&t).join(".git/HEAD"))))
            .unwrap();
        assert!(s.changed.recv_timeout(WAIT).unwrap().refs);
        assert!(s.errors.try_recv().is_err());
    }

    #[test]
    fn a_panic_while_handling_events_is_reported_once_and_the_thread_goes_on() {
        let t = TestRepo::new();
        t.commit("a.txt", "a\n", "first");
        let root = root_of(&t);
        let (mut p, limited) = Pipeline::start(
            targets_of(&t),
            Fake::default(),
            Strategy::Recursive,
            Box::new(read_subdirs),
        )
        .unwrap();
        // `resume_unwind` skips the panic hook, so the test output stays clean.
        p.classifier.hook = Some(Box::new(|path: &Path| {
            if path.ends_with("boom") {
                std::panic::resume_unwind(Box::new("injected failure"));
            }
        }));
        let s = spawned(p, limited);
        s.tx.send(Msg::Event(modify(root.join("boom")))).unwrap();
        let e = s.errors.recv_timeout(WAIT).unwrap();
        assert!(e.contains("injected failure"), "{e}");
        s.tx.send(Msg::Event(modify(root.join("a.txt")))).unwrap();
        assert_eq!(s.changed.recv_timeout(WAIT).unwrap(), worktree_only());
        // A second panic is not reported again; the thread keeps going.
        s.tx.send(Msg::Event(modify(root.join("boom")))).unwrap();
        s.tx.send(Msg::Event(modify(root.join("a.txt")))).unwrap();
        assert_eq!(s.changed.recv_timeout(WAIT).unwrap(), worktree_only());
        assert!(s.errors.try_recv().is_err());
    }

    // ---- review fixes: start race, missing matcher, panic recovery, late info/ ----

    impl Fake {
        fn is_watched(&self, path: &Path) -> bool {
            self.0.lock().unwrap().active.contains_key(path)
        }
    }

    /// Ends a window the way the watcher thread does, accepting any change; an error
    /// fails the test.
    fn flushed_quietly(p: &mut Pipeline<Fake>, w: Window) {
        p.flush(w, &|_| {}, &|e| panic!("unexpected error {e}"));
    }

    #[test]
    fn start_watches_each_directory_before_listing_it() {
        let t = TestRepo::new();
        mkdir(&t, "src/a");
        let root = root_of(&t);
        let fake = Fake::default();
        let (seen, src) = (fake.clone(), root.join("src"));
        let read_dir: ReadDir = Box::new(move |dir: &Path| {
            assert!(
                seen.is_watched(dir),
                "{} listed before watched",
                dir.display()
            );
            // Made after `src` is watched and before it is listed: the listing finds it.
            if dir == src {
                std::fs::create_dir_all(src.join("late")).unwrap();
            }
            read_subdirs(dir)
        });
        let (_p, limited) = Pipeline::start(
            targets_of(&t),
            fake.clone(),
            Strategy::PerDirectory,
            read_dir,
        )
        .unwrap();
        assert!(!limited);
        assert_eq!(
            fake.watches(&root),
            expect(&["", "src", "src/a", "src/late"])
        );
    }

    #[test]
    fn a_resync_without_a_matcher_keeps_the_watches_and_retries_later() {
        let t = TestRepo::new();
        t.commit(".gitignore", "node_modules/\n", "ignore");
        mkdir(&t, "src");
        mkdir(&t, "node_modules/pkg");
        let root = root_of(&t);
        let fake = Fake::default();
        let (mut p, _) = per_directory(&t, &fake);
        assert_eq!(fake.watches(&root), expect(&["", "src"]));

        // The repository does not open while `src/` becomes ignored.
        std::fs::rename(root.join(".git"), root.join("git-away")).unwrap();
        let gi = write(&t, ".gitignore", "node_modules/\nsrc/\n");
        let w = fed(&mut p, vec![modify(gi)]);
        flushed_quietly(&mut p, w);
        // Not "nothing is ignored": node_modules/ stays unwatched, src/ watched.
        assert_eq!(fake.watches(&root), expect(&["", "src"]));

        // Back again: the next window resyncs, with whatever it is about.
        std::fs::rename(root.join("git-away"), root.join(".git")).unwrap();
        let w = fed(&mut p, vec![modify(root.join("a.txt"))]);
        flushed_quietly(&mut p, w);
        assert_eq!(fake.watches(&root), expect(&[""]));
    }

    #[test]
    fn a_panic_resyncs_the_watches_at_the_next_window() {
        let t = TestRepo::new();
        t.commit("a.txt", "a\n", "first");
        mkdir(&t, "src");
        let root = root_of(&t);
        let fake = Fake::default();
        let (mut p, limited) = per_directory(&t, &fake);
        p.classifier.hook = Some(Box::new(|path: &Path| {
            if path.ends_with("boom") {
                std::panic::resume_unwind(Box::new("injected failure"));
            }
        }));
        let s = spawned(p, limited);
        // A directory whose event was lost, as if in the panicking window.
        mkdir(&t, "src/missed");
        s.tx.send(Msg::Event(modify(root.join("boom")))).unwrap();
        assert!(s.errors.recv_timeout(WAIT).unwrap().contains("injected"));
        s.tx.send(Msg::Event(modify(root.join("a.txt")))).unwrap();
        assert_eq!(s.changed.recv_timeout(WAIT).unwrap(), worktree_only());
        assert_eq!(fake.watches(&root), expect(&["", "src", "src/missed"]));
    }

    #[test]
    fn a_late_info_directory_gets_its_watch() {
        use notify::event::CreateKind;
        let t = TestRepo::new();
        let root = root_of(&t);
        std::fs::remove_dir_all(root.join(".git/info")).unwrap();
        let fake = Fake::default();
        let (mut p, _) = per_directory(&t, &fake);
        let without_info = |w: Vec<(String, RecursiveMode)>| -> Vec<(String, RecursiveMode)> {
            w.into_iter().filter(|(d, _)| d != ".git/info").collect()
        };
        assert_eq!(fake.watches(&root), without_info(expect(&[""])));
        let info = root.join(".git/info");
        std::fs::create_dir(&info).unwrap();
        fed(
            &mut p,
            vec![event(EventKind::Create(CreateKind::Folder), info)],
        );
        assert_eq!(fake.watches(&root), expect(&[""]));
    }

    #[test]
    fn an_index_change_walks_only_directories_whose_tracked_state_changed() {
        let t = TestRepo::new();
        t.commit(".gitignore", "node_modules/\n", "ignore");
        t.commit("src/a.txt", "a\n", "src");
        mkdir(&t, "node_modules/pkg");
        let root = root_of(&t);
        let fake = Fake::default();
        let reads = Arc::new(AtomicUsize::new(0));
        let counted = reads.clone();
        let read_dir: ReadDir = Box::new(move |dir: &Path| {
            counted.fetch_add(1, SeqCst);
            read_subdirs(dir)
        });
        let (mut p, _) = Pipeline::start(
            targets_of(&t),
            fake.clone(),
            Strategy::PerDirectory,
            read_dir,
        )
        .unwrap();
        let index = root.join(".git/index");
        let index_window = |p: &mut Pipeline<Fake>| {
            let w = fed(p, vec![modify(index.clone())]);
            assert_eq!(w.resync, Resync::Index);
            flushed_quietly(p, w);
        };
        assert_eq!(fake.watches(&root), expect(&["", "src"]));

        // Staging a file where tracked files already live: no directory is listed.
        write(&t, "src/b.txt", "b");
        t.git(&["add", "src/b.txt"]);
        reads.store(0, SeqCst);
        index_window(&mut p);
        assert_eq!(reads.load(SeqCst), 0);
        assert_eq!(fake.watches(&root), expect(&["", "src"]));

        // A tracked file in a new directory of an ignored tree: just that directory.
        write(&t, "node_modules/keep.js", "k");
        t.git(&["add", "-f", "node_modules/keep.js"]);
        index_window(&mut p);
        assert_eq!(fake.watches(&root), expect(&["", "node_modules", "src"]));
        assert_eq!(reads.load(SeqCst), 1);

        // Untracked again: its watch goes, still without a walk.
        t.git(&["rm", "-q", "--cached", "node_modules/keep.js"]);
        index_window(&mut p);
        assert_eq!(fake.watches(&root), expect(&["", "src"]));
        assert_eq!(reads.load(SeqCst), 1);
    }

    // ---- real inotify (Linux; run on macOS through scripts/linux-check.sh) ----

    #[cfg(target_os = "linux")]
    impl Watched {
        fn root(&self) -> PathBuf {
            root_of(&self.repo)
        }

        fn probe(&self) -> Probe {
            let w = self.watcher.as_ref().expect("a running watcher");
            w.probe.lock().unwrap().clone()
        }

        fn watched_dirs(&self) -> BTreeSet<PathBuf> {
            self.probe().dirs
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn inotify_watches_directories_created_after_start() {
        let w = watched();
        std::fs::create_dir_all(w.path("new/nested/deeper")).unwrap();
        w.wait_for(|s| s.worktree);
        w.settle();
        w.write("new/nested/deeper/f.txt", "x");
        assert_eq!(w.wait_for(|_| true), worktree_only());
        assert!(w
            .watched_dirs()
            .contains(&w.root().join("new/nested/deeper")));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn inotify_leaves_ignored_trees_and_git_internals_unwatched() {
        let w = watched_with(|t| {
            t.commit(".gitignore", "node_modules/\n", "ignore");
            std::fs::create_dir_all(t.path().join("node_modules/a/b")).unwrap();
        });
        std::fs::create_dir_all(w.path("node_modules/c/d")).unwrap();
        w.write("node_modules/c/d/x.js", "x");
        w.assert_quiet();
        let root = w.root();
        let Probe { dirs, git } = w.probe();
        assert!(dirs.contains(&root), "{dirs:?}");
        assert!(
            dirs.iter()
                .all(|d| !d.starts_with(root.join("node_modules"))
                    && !d.starts_with(root.join(".git"))),
            "{dirs:?}"
        );
        // The git dir itself, refs/ (recursive) and info/: never objects/ or logs/.
        let dot_git = root.join(".git");
        let want: BTreeSet<PathBuf> = [dot_git.clone(), dot_git.join("refs"), dot_git.join("info")]
            .into_iter()
            .collect();
        assert_eq!(git, want);
        w.assert_alive();
    }
}
