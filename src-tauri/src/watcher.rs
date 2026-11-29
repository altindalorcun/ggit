//! Filesystem watcher of one repository: events are batched into windows of
//! [`DEBOUNCE`] and each window becomes one [`InvalidateScope`]. Plain Rust (no Tauri
//! types).
//!
//! One thread per repository blocks on the event channel while idle (no timers, no
//! polling); the first relevant event opens a window, events are classified as they
//! arrive, and at the window's end the callbacks run once. Changes to ignored,
//! untracked paths (build output and the like) are dropped.
//!
//! Our own writes trigger events too; that is expected; the session's generation
//! logic tolerates the extra invalidation, so nothing is suppressed here.

use crate::session::InvalidateScope;
use ggit_core::ignore::IgnoreMatcher;
use notify::event::{AccessKind, AccessMode};
use notify::{Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use std::ffi::OsStr;
use std::path::{Component, Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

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
}

/// Access events (opening or reading a file) change nothing; reacting to them would
/// loop, since computing status reads files. A close after writing does count.
fn is_read_only(kind: &EventKind) -> bool {
    matches!(kind, EventKind::Access(a) if *a != AccessKind::Close(AccessMode::Write))
}

/// What one window collected: constant size however many events arrive.
#[derive(Debug, Default, PartialEq, Eq)]
struct Window {
    scope: InvalidateScope,
    /// The first watcher error of the window.
    error: Option<String>,
}

impl Window {
    fn is_empty(&self) -> bool {
        self.scope == InvalidateScope::default() && self.error.is_none()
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
}

impl Classifier {
    fn new(targets: WatchTargets) -> Self {
        Self {
            targets,
            matcher: None,
            dirty: true,
            #[cfg(test)]
            builds: 0,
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
            let Some(rel) = self.targets.relative(path) else {
                continue;
            };
            if changes_ignore_rules(&rel) {
                self.dirty = true;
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

    /// Whether `rel` is ignored and untracked. Without a matcher (the repository does
    /// not open), nothing is.
    fn ignored(&mut self, rel: &Path) -> bool {
        if self.dirty {
            self.dirty = false;
            self.matcher = self.build();
            #[cfg(test)]
            {
                self.builds += 1;
            }
        }
        self.matcher.as_mut().is_some_and(|m| m.is_ignored(rel))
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

/// A running watcher; dropping it stops watching and joins its thread.
pub struct RepoWatcher {
    watcher: Option<RecommendedWatcher>,
    stop: mpsc::Sender<Msg>,
    thread: Option<JoinHandle<()>>,
}

impl Drop for RepoWatcher {
    fn drop(&mut self) {
        let _ = self.stop.send(Msg::Stop);
        drop(self.watcher.take());
        if let Some(thread) = self.thread.take() {
            // The last session reference can be dropped by a callback on this very thread.
            if thread.thread().id() != std::thread::current().id() {
                let _ = thread.join();
            }
        }
    }
}

/// Starts watching `targets` recursively. Each window that changed anything calls
/// `on_error` (first error) and/or `on_change` (union of what changed) once. Failing to
/// start (e.g. the inotify watch limit) is an `Err`. Blocking: on Linux this adds a
/// watch per directory.
pub fn start(
    targets: WatchTargets,
    on_change: impl Fn(InvalidateScope) + Send + 'static,
    on_error: impl Fn(String) + Send + 'static,
) -> Result<RepoWatcher, String> {
    let (tx, rx) = mpsc::channel();
    let events = tx.clone();
    let mut watcher = notify::recommended_watcher(move |res| {
        let _ = events.send(Msg::Event(res));
    })
    .map_err(|e| e.to_string())?;
    for dir in targets.watch_dirs() {
        watcher
            .watch(&dir, RecursiveMode::Recursive)
            .map_err(|e| format!("cannot watch {}: {e}", dir.display()))?;
    }
    let mut classifier = Classifier::new(targets);
    let thread = std::thread::Builder::new()
        .name("ggit-watch".into())
        .spawn(move || {
            batch_loop(
                &rx,
                DEBOUNCE,
                |w, e| classifier.absorb(w, e),
                |w| {
                    if let Some(e) = w.error {
                        on_error(e);
                    }
                    if w.scope != InvalidateScope::default() {
                        on_change(w.scope);
                    }
                },
            )
        })
        .map_err(|e| e.to_string())?;
    Ok(RepoWatcher {
        watcher: Some(watcher),
        stop: tx,
        thread: Some(thread),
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
                error: None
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
}
