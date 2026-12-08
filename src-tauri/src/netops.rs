//! Network operations (fetch, pull, push, clone), the other streamed plan (the
//! mergetool), and the session-less runner for clone and init. Plain Rust (no Tauri
//! types).
//!
//! A streamed plan runs through [`GitCli::run_streaming`]: its progress goes out as
//! throttled `op-progress` events and [`Sessions::cancel_plan`] stops it. A network
//! plan's git and ssh prompts reach the UI through the askpass bridge, linked by the
//! plan id (`GGIT_ASKPASS_OP`).
//!
//! Clone and init belong to no open repository: their plans live in a registry of their
//! own ([`Sessions::plan_clone`], [`Sessions::plan_init`]) and run with
//! [`Sessions::run_detached_plan`].

use crate::askpass::AskpassServer;
use crate::events::{OpProgress, SessionEvents};
use crate::ops::{exec_error, OpPlanView};
use crate::session::{blocking, AppError, Sessions};
use ggit_core::cli::{CancellationToken, GitCli, Progress, StreamOpts, DEFAULT_INACTIVITY};
use ggit_core::error::{ErrorKind, GitError};
use ggit_core::ops::{self, classify_error, CloneDest, OpKind, OpPlan, MERGETOOL_INACTIVITY};
use ggit_core::repo::{RepoError, RepoId};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};
use ts_rs::TS;

/// Least time between two `op-progress` events of one operation (at most ten a second).
pub const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);

/// Answer of the `check_url` read.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct UrlCheck {
    pub ok: bool,
    /// Why not, as a stable code to translate (`empty`, `leadingDash`, `extTransport`,
    /// `controlCharacter`). Never the URL itself, which may hold a password.
    pub reason: Option<String>,
}

/// Whether `url` may be used as a remote or clone URL (core [`ops::check_url`]).
pub fn check_url(url: &str) -> UrlCheck {
    match ops::check_url(url) {
        Ok(()) => UrlCheck {
            ok: true,
            reason: None,
        },
        Err(RepoError::InvalidUrl { reason }) => UrlCheck {
            ok: false,
            reason: Some(reason),
        },
        Err(_) => UrlCheck {
            ok: false,
            reason: Some("invalid".into()),
        },
    }
}

/// Result of a successful `run_detached_plan`.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct DetachedResult {
    /// The new repository; the UI opens it as a Repository Tab. `None` for a plan that
    /// makes none (the global identity).
    pub repo_path: Option<String>,
}

/// What a stored clone or init plan checks again right before it runs.
#[derive(Clone, Debug)]
pub(crate) enum Detached {
    Clone(CloneDest),
    Init(PathBuf),
    /// The name and email of a `config --global` identity plan.
    Identity {
        name: String,
        email: String,
    },
}

/// A streamed operation (network or mergetool) running now: from `run_plan` taking its
/// plan (lock waits included) until it ends.
struct Running {
    cancel: CancellationToken,
    /// `None` for a clone.
    repo_id: Option<RepoId>,
}

/// The streamed operations running now, by plan id.
#[derive(Default)]
pub(crate) struct RunningOps {
    ops: Mutex<HashMap<String, Running>>,
}

impl RunningOps {
    fn lock(&self) -> MutexGuard<'_, HashMap<String, Running>> {
        self.ops.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Cancels the running operation `plan_id`; `false` when none runs under that id.
    pub(crate) fn cancel(&self, plan_id: &str) -> bool {
        match self.lock().get(plan_id) {
            Some(op) => {
                op.cancel.cancel();
                true
            }
            None => false,
        }
    }

    /// Cancels every running operation of repository `repo_id` (its tab was closed).
    pub(crate) fn cancel_repo(&self, repo_id: &str) {
        for op in self.lock().values() {
            if op.repo_id.as_deref() == Some(repo_id) {
                op.cancel.cancel();
            }
        }
    }

    #[cfg(test)]
    pub(crate) fn contains(&self, plan_id: &str) -> bool {
        self.lock().contains_key(plan_id)
    }
}

/// One streamed run's registrations: its cancel token and, for a network run, its
/// askpass op. Taken as soon as the run starts, before any lock wait, so a cancel is
/// never lost; both are dropped however the run ends.
pub(crate) struct NetOp<'a> {
    running: &'a RunningOps,
    askpass: Option<&'a AskpassServer>,
    plan_id: String,
    repo_id: Option<RepoId>,
    events: Arc<dyn SessionEvents>,
    cancel: CancellationToken,
    paused: Arc<AtomicBool>,
}

impl<'a> NetOp<'a> {
    /// Registers the run: from here `cancel_plan(plan_id)` stops it, and its prompts
    /// reach the UI (pausing its inactivity clock while one is open).
    pub(crate) fn begin(
        running: &'a RunningOps,
        askpass: Option<&'a AskpassServer>,
        plan_id: &str,
        repo_id: Option<RepoId>,
        events: Arc<dyn SessionEvents>,
    ) -> NetOp<'a> {
        let cancel = CancellationToken::new();
        running.lock().insert(
            plan_id.to_string(),
            Running {
                cancel: cancel.clone(),
                repo_id: repo_id.clone(),
            },
        );
        let paused = Arc::new(AtomicBool::new(false));
        if let Some(server) = askpass {
            server.register_op(plan_id, repo_id.clone(), paused.clone());
        }
        NetOp {
            running,
            askpass,
            plan_id: plan_id.to_string(),
            repo_id,
            events,
            cancel,
            paused,
        }
    }

    /// Resolves once the run is cancelled.
    pub(crate) async fn cancelled(&self) {
        self.cancel.cancelled().await
    }

    pub(crate) fn is_cancelled(&self) -> bool {
        self.cancel.is_cancelled()
    }

    /// Runs the plan's invocations streamed, in `cwd` (`None` outside any repository),
    /// and stops at the first failure: a non-zero exit is classified like
    /// [`ops::execute`]'s; a cancel is `cancelled`, five quiet minutes `timeout` (24
    /// hours for the mergetool, which waits for the user). A mergetool that found
    /// nothing to merge exits 0 but is `notConflicted`.
    pub(crate) async fn run(
        &self,
        cli: &GitCli,
        cwd: Option<&Path>,
        plan: &OpPlan,
    ) -> Result<(), AppError> {
        let opts = StreamOpts {
            inactivity: match plan.kind {
                OpKind::Mergetool => MERGETOOL_INACTIVITY,
                _ => DEFAULT_INACTIVITY,
            },
            cancel: self.cancel.clone(),
            env: self
                .askpass
                .map(|a| a.env_for(&self.plan_id))
                .unwrap_or_default(),
            paused: self.paused.clone(),
            repo_id: self.repo_id.clone(),
        };
        for inv in &plan.invocations {
            let mut throttle = Throttle::new(
                self.events.clone(),
                self.plan_id.clone(),
                self.repo_id.clone(),
            );
            let out = cli
                .run_streaming(cwd, inv, opts.clone(), |p| {
                    throttle.offer(p, Instant::now())
                })
                .await;
            throttle.finish();
            let out = out?;
            // The path stopped being conflicted between the check and git's own.
            let nothing_merged = plan.kind == OpKind::Mergetool
                && classify_error(plan.kind, &out.stdout) == Some(ErrorKind::NotConflicted);
            if out.exit_code != 0 || nothing_merged {
                return Err(exec_error(
                    plan.kind,
                    GitError::Failed {
                        exit_code: out.exit_code,
                        stderr: ops::failure_text(&out),
                    },
                ));
            }
        }
        Ok(())
    }
}

impl Drop for NetOp<'_> {
    fn drop(&mut self) {
        if let Some(server) = self.askpass {
            server.unregister_op(&self.plan_id);
        }
        self.running.lock().remove(&self.plan_id);
    }
}

/// Passes progress on as `op-progress` events, at most one per [`PROGRESS_INTERVAL`];
/// an update that arrives sooner waits, replaced by any later one, and the one still
/// waiting when git ends goes out then.
struct Throttle {
    events: Arc<dyn SessionEvents>,
    plan_id: String,
    repo_id: Option<RepoId>,
    last: Option<Instant>,
    pending: Option<Progress>,
}

impl Throttle {
    fn new(events: Arc<dyn SessionEvents>, plan_id: String, repo_id: Option<RepoId>) -> Self {
        Self {
            events,
            plan_id,
            repo_id,
            last: None,
            pending: None,
        }
    }

    fn offer(&mut self, progress: Progress, now: Instant) {
        let due = self
            .last
            .is_none_or(|t| now.saturating_duration_since(t) >= PROGRESS_INTERVAL);
        if due {
            self.last = Some(now);
            self.pending = None;
            self.emit(progress);
        } else {
            self.pending = Some(progress);
        }
    }

    fn finish(&mut self) {
        if let Some(progress) = self.pending.take() {
            self.emit(progress);
        }
    }

    fn emit(&self, progress: Progress) {
        self.events.op_progress(&OpProgress {
            plan_id: self.plan_id.clone(),
            repo_id: self.repo_id.clone(),
            progress,
        });
    }
}

/// Removes a clone destination ggit created: only a real directory at exactly `path`.
/// Gone already (git cleans up after itself when it can) or replaced by a file or a
/// symlink: left alone. `remove_dir_all` never follows symlinks inside it.
fn remove_created_dest(path: &Path) {
    let is_dir = std::fs::symlink_metadata(path).is_ok_and(|m| m.is_dir());
    if is_dir {
        if let Err(e) = std::fs::remove_dir_all(path) {
            log::warn!(
                "ggit: removing the cancelled clone {} failed: {e}",
                path.display()
            );
        }
    }
}

/// The deepest existing directory on `path` (init creates the rest).
fn existing_ancestor(path: &Path) -> PathBuf {
    path.ancestors()
        .find(|a| a.is_dir())
        .unwrap_or(path)
        .to_path_buf()
}

impl Sessions {
    fn issue_detached(&self, plan: OpPlan, detached: Detached) -> OpPlanView {
        let commands = plan.view();
        let risky = plan.risky.clone();
        let plan_id = self.detached.insert(plan, detached, Instant::now());
        OpPlanView {
            plan_id,
            commands,
            risky,
        }
    }

    /// Plans `git clone` of `url` into `dest`: an absolute path that is absent (its
    /// parent must exist) or an empty directory.
    pub async fn plan_clone(&self, url: String, dest: String) -> Result<OpPlanView, AppError> {
        let (plan, dest) = blocking(move || ops::plan_clone(&url, Path::new(&dest), true)).await?;
        Ok(self.issue_detached(plan, Detached::Clone(dest)))
    }

    /// Plans `git init` of `dir`, an absolute path.
    pub async fn plan_init(&self, dir: String) -> Result<OpPlanView, AppError> {
        let dir = PathBuf::from(dir);
        let d = dir.clone();
        let plan = blocking(move || ops::plan_init(&d)).await?;
        Ok(self.issue_detached(plan, Detached::Init(dir)))
    }

    /// Plans `git config --global user.name|user.email`.
    pub async fn plan_set_identity(
        &self,
        name: String,
        email: String,
    ) -> Result<OpPlanView, AppError> {
        let (n, e) = (name.clone(), email.clone());
        let plan = blocking(move || ops::plan_set_identity(&n, &e)).await?;
        Ok(self.issue_detached(plan, Detached::Identity { name, email }))
    }

    /// Runs a clone, init or identity plan once (`planExpired` for an unknown, used or expired
    /// id) and returns the new repository's path.
    ///
    /// A clone checks its destination again right before git starts (changed since the
    /// preview: `destinationNotEmpty`, nothing touched). When it then fails or is
    /// cancelled, the destination is removed if ggit's clone created it, unless git
    /// reported it already existed: a directory that was there before is never removed.
    pub async fn run_detached_plan(
        &self,
        plan_id: &str,
        cli: &GitCli,
        askpass: Option<&AskpassServer>,
    ) -> Result<DetachedResult, AppError> {
        let taken = self
            .detached
            .take(plan_id, Instant::now())
            .ok_or_else(AppError::plan_expired)?;
        match taken.fingerprint {
            Detached::Clone(dest) => {
                let op = NetOp::begin(&self.running, askpass, plan_id, None, self.events());
                // Immediately before spawning: a destination that changed is someone else's.
                dest.recheck()?;
                let result = op.run(cli, None, &taken.plan).await;
                drop(op);
                if let Err(e) = &result {
                    if dest.created_by_us && e.kind() != ErrorKind::DestinationNotEmpty {
                        let path = dest.path.clone();
                        blocking(move || {
                            remove_created_dest(&path);
                            Ok(())
                        })
                        .await?;
                    }
                }
                result.map(|()| DetachedResult {
                    repo_path: Some(dest.path.to_string_lossy().into_owned()),
                })
            }
            Detached::Init(dir) => {
                let d = dir.clone();
                let rebuilt = blocking(move || ops::plan_init(&d)).await?;
                if rebuilt != taken.plan {
                    return Err(AppError::PlanExpired(
                        "the folder changed since the preview; review it again".into(),
                    ));
                }
                let d = dir.clone();
                let cwd = blocking(move || Ok(existing_ancestor(&d))).await?;
                ops::execute(cli, &cwd, None, &taken.plan)
                    .await
                    .map_err(|e| exec_error(taken.plan.kind, e))?;
                Ok(DetachedResult {
                    repo_path: Some(dir.to_string_lossy().into_owned()),
                })
            }
            Detached::Identity { name, email } => {
                let rebuilt = blocking(move || ops::plan_set_identity(&name, &email)).await?;
                if rebuilt != taken.plan {
                    return Err(AppError::PlanExpired(
                        "the identity changed since the preview; review it again".into(),
                    ));
                }
                // Home when there is one; `git config --global` needs no repository.
                let cwd = std::env::home_dir()
                    .filter(|h| h.is_dir())
                    .unwrap_or_else(std::env::temp_dir);
                ops::execute(cli, &cwd, None, &taken.plan)
                    .await
                    .map_err(|e| exec_error(taken.plan.kind, e))?;
                Ok(DetachedResult { repo_path: None })
            }
        }
    }

    /// Stops the running streamed operation `plan_id` (a network plan, repository-bound
    /// or a clone, or the mergetool, whose process group is killed) and cancels its open
    /// credential prompts; returns at once. Its own run then fails with `cancelled`.
    /// `false` when nothing runs under that id.
    pub fn cancel_plan(&self, plan_id: &str, askpass: Option<&AskpassServer>) -> bool {
        let running = self.running.cancel(plan_id);
        if let Some(server) = askpass {
            server.cancel_op(plan_id);
        }
        running
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::events::testing::{eventually, Recorder};
    #[cfg(unix)]
    use crate::ops::PathOp;
    use crate::ops::PlanRegistry;
    use crate::ops::{ExecResult, PLAN_TTL};
    use ggit_core::cli::{CommandLogEntry, CommandSink};
    use ggit_core::error::ErrorKind as K;
    use ggit_core::ops::{PullMode, RiskyConsequence};
    use ggit_core::testing::TestRepo;

    /// Records the arguments of every git invocation.
    #[derive(Default)]
    struct LogSink(Mutex<Vec<Vec<String>>>);

    impl CommandSink for LogSink {
        fn record(&self, entry: CommandLogEntry) {
            self.0.lock().unwrap().push(entry.args);
        }
    }

    impl LogSink {
        fn ran(&self, word: &str) -> bool {
            let log = self.0.lock().unwrap();
            log.iter().any(|a| a.iter().any(|x| x == word))
        }
    }

    /// A working repository whose `main` tracks `origin/main` of a local bare remote.
    struct Net {
        remote: TestRepo,
        t: TestRepo,
        s: Arc<Sessions>,
        id: String,
        rec: Arc<Recorder>,
        cli: Arc<GitCli>,
        log: Arc<LogSink>,
    }

    async fn net() -> Net {
        let remote = TestRepo::new_bare();
        let t = TestRepo::new();
        t.commit("a.txt", "a\n", "first");
        for (k, v) in [
            ("user.name", "Test"),
            ("user.email", "test@example.com"),
            ("commit.gpgsign", "false"),
            ("core.hooksPath", ".git/hooks"),
            ("core.autocrlf", "false"),
        ] {
            t.git(&["config", k, v]);
        }
        t.git(&["remote", "add", "origin", &path_str(remote.path())]);
        t.git(&["push", "-q", "-u", "origin", "main"]);
        let s = Arc::new(Sessions::new());
        let rec = Arc::new(Recorder::default());
        s.attach(rec.clone(), false);
        let id = s.open(path_str(t.path())).await.unwrap().id;
        let log = Arc::new(LogSink::default());
        let cli = Arc::new(GitCli::discover(log.clone()).unwrap());
        Net {
            remote,
            t,
            s,
            id,
            rec,
            cli,
            log,
        }
    }

    fn path_str(p: &Path) -> String {
        p.to_string_lossy().into_owned()
    }

    impl Net {
        /// Another clone of the remote pushes a commit; returns its id.
        fn push_from_elsewhere(&self, file: &str) -> String {
            let other = self.remote.clone_to();
            let id = other.commit(file, "x\n", "elsewhere");
            other.git(&["push", "-q", "origin", "main"]);
            id
        }

        async fn run_with(&self, plan: &OpPlanView, cli: &GitCli) -> Result<ExecResult, AppError> {
            self.s.run_plan(&self.id, &plan.plan_id, cli, None).await
        }

        /// Runs `plan` with `cli` in the background.
        fn spawn_run(
            &self,
            plan: &OpPlanView,
            cli: &GitCli,
        ) -> tokio::task::JoinHandle<Result<ExecResult, AppError>> {
            let (s, id, plan_id, cli) = (
                self.s.clone(),
                self.id.clone(),
                plan.plan_id.clone(),
                cli.clone(),
            );
            tokio::spawn(async move { s.run_plan(&id, &plan_id, &cli, None).await })
        }

        fn last_change(&self) -> crate::events::RepoChanged {
            self.rec
                .changed()
                .last()
                .cloned()
                .expect("a repo-changed event")
        }
    }

    #[cfg(unix)]
    /// A `git` stand-in: a shell script with `body`; `$DIR` in it is its directory.
    struct FakeGit {
        dir: tempfile::TempDir,
        cli: GitCli,
    }

    #[cfg(unix)]
    impl FakeGit {
        fn new(body: &str) -> FakeGit {
            let dir = tempfile::tempdir().unwrap();
            let script = dir.path().join("git");
            let body = body.replace("$DIR", &path_str(dir.path()));
            ggit_core::testing::write_executable(&script, &format!("#!/bin/sh\n{body}\n"));
            let cli = GitCli::with_path(script, Arc::new(LogSink::default()));
            FakeGit { dir, cli }
        }

        fn file(&self, name: &str) -> PathBuf {
            self.dir.path().join(name)
        }

        async fn started(&self) {
            let started = self.file("started");
            eventually("the fake git to start", || started.exists()).await;
        }
    }

    #[cfg(unix)]
    /// Reports progress, records its askpass op, then hangs until it is stopped.
    const HANG: &str = r#"printf '%s' "$GGIT_ASKPASS_OP" > "$DIR/op"
printf 'Receiving objects:  10%% (1/10)\r' >&2
echo $$ > "$DIR/pid"
touch "$DIR/started"
exec sleep 30"#;

    fn kind<T: std::fmt::Debug>(r: Result<T, AppError>) -> K {
        r.unwrap_err().kind()
    }

    async fn finished<T>(task: tokio::task::JoinHandle<T>) -> T {
        tokio::time::timeout(Duration::from_secs(10), task)
            .await
            .expect("the run did not end")
            .unwrap()
    }

    #[test]
    fn check_url_reports_a_stable_reason_and_never_the_url() {
        assert_eq!(
            check_url("https://example.com/r.git"),
            UrlCheck {
                ok: true,
                reason: None
            }
        );
        assert!(check_url("https://user:pw@example.com/r.git").ok);
        for (url, reason) in [
            ("", "empty"),
            ("--upload-pack=touch x", "leadingDash"),
            ("EXT::sh -c touch% x", "extTransport"),
            ("https://example.com/\u{7}", "controlCharacter"),
        ] {
            assert_eq!(
                check_url(url),
                UrlCheck {
                    ok: false,
                    reason: Some(reason.into())
                },
                "{url:?}"
            );
        }
        let json = serde_json::to_string(&check_url("-secret-pw")).unwrap();
        assert!(!json.contains("secret"), "{json}");
    }

    #[test]
    fn progress_is_throttled_to_ten_a_second_and_the_last_update_is_kept() {
        let rec = Arc::new(Recorder::default());
        let mut th = Throttle::new(rec.clone(), "p1".into(), Some("/r".into()));
        let p = |n: u8| Progress {
            phase: if n < 100 {
                "Receiving objects"
            } else {
                "Resolving deltas"
            }
            .into(),
            percent: Some(n.min(100)),
            text: format!("{n}"),
        };
        let t0 = Instant::now();
        // One update every 5 ms for one second: 200 offers.
        for i in 0..200u32 {
            th.offer(
                p((i / 2) as u8),
                t0 + Duration::from_millis(5 * u64::from(i)),
            );
        }
        // A last update of another phase, right after the previous one.
        th.offer(p(100), t0 + Duration::from_millis(1001));
        th.finish();
        let seen = rec.progress();
        // One immediately, then at most one per 100 ms over the second, plus the trailing
        // one.
        assert!(seen.len() <= 12, "{} events", seen.len());
        assert!(seen.len() >= 10, "{} events", seen.len());
        assert_eq!(seen[0].progress.text, "0");
        let last = seen.last().unwrap();
        assert_eq!(last.progress.phase, "Resolving deltas");
        assert!(seen
            .iter()
            .all(|e| e.plan_id == "p1" && e.repo_id.as_deref() == Some("/r")));
        // Nothing waiting: finish sends nothing more.
        th.finish();
        assert_eq!(rec.progress().len(), seen.len());
    }

    #[test]
    fn the_detached_registry_is_single_use_and_expires() {
        let reg: PlanRegistry<Detached> = PlanRegistry::default();
        // Absolute on every platform ("/tmp/x" is not absolute on Windows).
        let dir = std::env::temp_dir().join("x");
        let plan = ggit_core::ops::plan_init(&dir).unwrap();
        let now = Instant::now();
        let a = reg.insert(plan.clone(), Detached::Init(dir.clone()), now);
        assert!(reg.take(&a, now).is_some());
        assert!(reg.take(&a, now).is_none(), "single use");
        let b = reg.insert(plan, Detached::Init(dir), now);
        assert!(reg.take(&b, now + PLAN_TTL).is_none(), "expired");
    }

    #[tokio::test]
    async fn fetch_over_a_local_remote_reports_progress_and_invalidates_refs() {
        let n = net().await;
        let pushed = n.push_from_elsewhere("b.txt");
        let plan = n.s.plan_fetch_all(&n.id).await.unwrap();
        assert_eq!(plan.risky, None);
        assert!(plan.commands[0].args.contains(&"--progress".to_string()));
        let before = n.rec.changed().len();
        n.run_with(&plan, &n.cli).await.unwrap();
        let progress = n.rec.progress();
        assert!(!progress.is_empty(), "no op-progress event");
        assert!(progress
            .iter()
            .all(|e| e.plan_id == plan.plan_id && e.repo_id.as_deref() == Some(n.id.as_str())));
        assert_eq!(n.rec.changed().len(), before + 1);
        let c = n.last_change();
        assert!(c.refs && !c.worktree && !c.config, "{c:?}");
        assert_eq!(n.t.git(&["rev-parse", "origin/main"]), pushed);
        assert!(!n.s.running.contains(&plan.plan_id));
        // Used once.
        assert_eq!(kind(n.run_with(&plan, &n.cli).await), K::PlanExpired);
    }

    // A fake `git` is a shell script.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_second_network_op_on_the_same_repo_is_busy() {
        let n = net().await;
        let fake = FakeGit::new(HANG);
        let first = n.s.plan_fetch_all(&n.id).await.unwrap();
        let running = n.spawn_run(&first, &fake.cli);
        fake.started().await;
        let before = n.rec.changed().len();
        let second = n.s.plan_fetch_all(&n.id).await.unwrap();
        assert_eq!(kind(n.run_with(&second, &n.cli).await), K::Busy);
        let push = n.s.plan_push(&n.id, None, false).await.unwrap();
        assert_eq!(kind(n.run_with(&push, &n.cli).await), K::Busy);
        assert!(!n.log.ran("fetch") && !n.log.ran("push"), "git never ran");
        assert_eq!(n.rec.changed().len(), before, "a refusal emits nothing");
        assert!(n.s.cancel_plan(&first.plan_id, None));
        assert_eq!(kind(finished(running).await), K::Cancelled);
    }

    // A fake `git` is a shell script.
    #[cfg(unix)]
    #[tokio::test]
    async fn cancelling_a_long_fetch_stops_it_and_releases_the_lock() {
        let n = net().await;
        let fake = FakeGit::new(HANG);
        let plan = n.s.plan_fetch_all(&n.id).await.unwrap();
        let running = n.spawn_run(&plan, &fake.cli);
        fake.started().await;
        assert!(n.s.running.contains(&plan.plan_id));
        let started = Instant::now();
        assert!(
            n.s.cancel_plan(&plan.plan_id, None),
            "cancel returns at once"
        );
        assert!(started.elapsed() < Duration::from_millis(100));
        assert_eq!(kind(finished(running).await), K::Cancelled);
        assert!(!n.s.running.contains(&plan.plan_id));
        assert!(
            !n.s.cancel_plan(&plan.plan_id, None),
            "nothing left to cancel"
        );
        // The lock is free: the next fetch runs.
        n.push_from_elsewhere("b.txt");
        let next = n.s.plan_fetch_all(&n.id).await.unwrap();
        n.run_with(&next, &n.cli).await.unwrap();
    }

    // A fake `git` is a shell script.
    #[cfg(unix)]
    #[tokio::test]
    async fn stage_runs_during_a_fetch_but_waits_for_a_pull() {
        let n = net().await;
        let fake = FakeGit::new(HANG);
        n.t.write("a.txt", "changed\n");

        let fetch = n.s.plan_fetch_all(&n.id).await.unwrap();
        let fetching = n.spawn_run(&fetch, &fake.cli);
        fake.started().await;
        let stage =
            n.s.plan_paths(&n.id, PathOp::Stage, vec!["a.txt".into()])
                .await
                .unwrap();
        tokio::time::timeout(Duration::from_secs(5), n.run_with(&stage, &n.cli))
            .await
            .expect("stage waited for a fetch")
            .unwrap();
        n.s.cancel_plan(&fetch.plan_id, None);
        assert_eq!(kind(finished(fetching).await), K::Cancelled);

        n.t.git(&["reset", "-q"]);
        std::fs::remove_file(fake.file("started")).unwrap();
        let pull = n.s.plan_pull(&n.id, PullMode::FfOnly).await.unwrap();
        let pulling = n.spawn_run(&pull, &fake.cli);
        fake.started().await;
        let stage =
            n.s.plan_paths(&n.id, PathOp::Stage, vec!["a.txt".into()])
                .await
                .unwrap();
        let staging = n.spawn_run(&stage, &n.cli);
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert!(!staging.is_finished(), "stage ran during a pull");
        assert!(n.t.git(&["diff", "--cached", "--name-only"]).is_empty());
        n.s.cancel_plan(&pull.plan_id, None);
        assert_eq!(kind(finished(pulling).await), K::Cancelled);
        finished(staging).await.unwrap();
        assert_eq!(n.t.git(&["diff", "--cached", "--name-only"]), "a.txt");
    }

    /// A pull waiting for the write lock (behind a slow commit hook, say) is already
    /// running for the UI: cancelling it ends the wait, and git never runs.
    #[tokio::test]
    async fn a_network_op_cancelled_while_waiting_for_the_write_lock_never_runs() {
        let n = net().await;
        n.push_from_elsewhere("b.txt");
        let head = n.t.git(&["rev-parse", "HEAD"]);
        let session = n.s.get(&n.id).unwrap();
        for plan in [
            n.s.plan_pull(&n.id, PullMode::FfOnly).await.unwrap(),
            n.s.plan_push(&n.id, None, false).await.unwrap(),
        ] {
            let held = session.write_lock.lock().await;
            let running = n.spawn_run(&plan, &n.cli);
            let id = plan.plan_id.clone();
            let ops = n.s.clone();
            eventually("the run to register", || ops.running.contains(&id)).await;
            assert!(n.s.cancel_plan(&plan.plan_id, None), "cancel found the run");
            // Resolves while the write lock is still held elsewhere.
            assert_eq!(kind(finished(running).await), K::Cancelled);
            drop(held);
            assert!(!n.s.running.contains(&plan.plan_id));
        }
        assert!(!n.log.ran("pull") && !n.log.ran("push"), "git never ran");
        assert_eq!(n.t.git(&["rev-parse", "HEAD"]), head);
        assert!(
            session.network_lock.try_lock().is_ok(),
            "network lock released"
        );
        assert!(session.write_lock.try_lock().is_ok(), "write lock released");
    }

    /// Closing the tab stops its network operation: a pull left running could overlap
    /// a write of a session opened again, which has fresh locks.
    // A fake `git` is a shell script.
    #[cfg(unix)]
    #[tokio::test]
    async fn closing_the_repository_cancels_its_running_network_ops() {
        let n = net().await;
        let fake = FakeGit::new(HANG);
        let plan = n.s.plan_fetch_all(&n.id).await.unwrap();
        let running = n.spawn_run(&plan, &fake.cli);
        fake.started().await;
        let pid = std::fs::read_to_string(fake.file("pid")).unwrap();
        let pid = pid.trim().to_string();
        n.s.close(&n.id);
        assert_eq!(kind(finished(running).await), K::Cancelled);
        assert!(!n.s.running.contains(&plan.plan_id));
        let alive = std::process::Command::new("kill")
            .args(["-0", &pid])
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap()
            .success();
        assert!(!alive, "git's process is gone");
    }

    // A fake `git` is a shell script.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_network_run_is_linked_to_its_askpass_op() {
        struct Silent;
        impl crate::askpass::AskpassEvents for Silent {
            fn askpass_prompt(&self, _: &crate::askpass::AskpassPrompt) {}
        }
        let base = tempfile::tempdir().unwrap();
        let server = Arc::new(
            AskpassServer::start(
                base.path(),
                Arc::new(Silent),
                crate::askpass::AskpassConfig {
                    helper: PathBuf::from("/bin/false"),
                    prompt_timeout: Duration::from_secs(5),
                },
            )
            .unwrap(),
        );
        let n = net().await;
        let fake = FakeGit::new(HANG);
        let plan = n.s.plan_fetch_all(&n.id).await.unwrap();
        let running = {
            let (s, id, plan_id, cli, server) = (
                n.s.clone(),
                n.id.clone(),
                plan.plan_id.clone(),
                fake.cli.clone(),
                server.clone(),
            );
            tokio::spawn(async move { s.run_plan(&id, &plan_id, &cli, Some(&server)).await })
        };
        fake.started().await;
        assert_eq!(
            std::fs::read_to_string(fake.file("op")).unwrap(),
            plan.plan_id
        );
        assert!(server.has_op(&plan.plan_id), "registered before git ran");
        assert!(n.s.cancel_plan(&plan.plan_id, Some(&server)));
        assert_eq!(kind(finished(running).await), K::Cancelled);
        assert!(
            !server.has_op(&plan.plan_id),
            "unregistered once the run ended"
        );
    }

    #[tokio::test]
    async fn force_with_lease_expires_once_the_remote_tracking_ref_moves() {
        let n = net().await;
        let local = n.t.commit("mine.txt", "m\n", "local only");
        let plan = n.s.plan_push(&n.id, None, true).await.unwrap();
        assert!(matches!(
            plan.risky,
            Some(RiskyConsequence::OverwriteRemote { .. })
        ));
        let theirs = n.push_from_elsewhere("theirs.txt");
        n.t.git(&["fetch", "-q", "origin"]);
        assert_eq!(kind(n.run_with(&plan, &n.cli).await), K::PlanExpired);
        assert!(!n.log.ran("push"));
        assert_eq!(n.remote.git(&["rev-parse", "main"]), theirs);
        // Reviewed again, the push overwrites the remote branch.
        let plan = n.s.plan_push(&n.id, None, true).await.unwrap();
        assert_eq!(
            plan.risky,
            Some(RiskyConsequence::OverwriteRemote {
                remote: "origin".into(),
                branch: "main".into(),
                commits: 1
            })
        );
        n.run_with(&plan, &n.cli).await.unwrap();
        assert_eq!(n.remote.git(&["rev-parse", "main"]), local);
        let c = n.last_change();
        assert!(c.refs && !c.worktree, "{c:?}");
    }

    #[tokio::test]
    async fn pull_expires_when_head_moves_and_then_fast_forwards() {
        let n = net().await;
        let theirs = n.push_from_elsewhere("b.txt");
        let plan = n.s.plan_pull(&n.id, PullMode::FfOnly).await.unwrap();
        n.t.git(&["switch", "-q", "-c", "other"]);
        assert_eq!(kind(n.run_with(&plan, &n.cli).await), K::PlanExpired);
        n.t.git(&["switch", "-q", "main"]);
        let plan = n.s.plan_pull(&n.id, PullMode::FfOnly).await.unwrap();
        n.run_with(&plan, &n.cli).await.unwrap();
        assert_eq!(n.t.git(&["rev-parse", "HEAD"]), theirs);
        let c = n.last_change();
        assert!(c.refs && c.worktree, "{c:?}");
    }

    #[tokio::test]
    async fn remote_plans_are_rebuilt_before_they_run() {
        let n = net().await;
        let url = path_str(n.remote.path());
        let add =
            n.s.plan_add_remote(&n.id, "up".into(), url.clone())
                .await
                .unwrap();
        n.t.git(&["remote", "add", "up", &url]);
        // What the watcher does on a config change (tests run without one).
        let all = crate::session::InvalidateScope::ALL;
        n.s.invalidate(&n.id, all).await.unwrap();
        assert_eq!(kind(n.run_with(&add, &n.cli).await), K::PlanExpired);
        assert!(!n.log.ran("remote"), "git never ran");
        let remove = n.s.plan_remove_remote(&n.id, "up".into()).await.unwrap();
        n.run_with(&remove, &n.cli).await.unwrap();
        let c = n.last_change();
        assert!(c.refs && c.config && !c.worktree, "{c:?}");
        assert!(!n.t.git(&["remote"]).contains("up"));
        let remember = n.s.plan_remember_pull(&n.id, true).await.unwrap();
        n.run_with(&remember, &n.cli).await.unwrap();
        assert_eq!(n.t.git(&["config", "--local", "pull.rebase"]), "true");
    }

    /// Leaves a rebase of `main` onto `other` stopped on a conflict in `a.txt`.
    fn conflicting_rebase(t: &TestRepo) {
        t.git(&["switch", "-q", "-c", "other"]);
        t.commit("a.txt", "theirs\n", "theirs");
        t.git(&["switch", "-q", "main"]);
        t.commit("a.txt", "ours\n", "ours");
        assert!(t.try_git(&["rebase", "other"]).is_err());
    }

    #[tokio::test]
    async fn rebase_abort_is_rebuilt_and_compared_before_it_runs() {
        let n = net().await;
        conflicting_rebase(&n.t);
        let plan = n.s.plan_rebase_abort(&n.id).await.unwrap();
        assert_eq!(
            plan.risky,
            Some(RiskyConsequence::AbortRebase {
                changed: 1,
                conflicted: 1
            })
        );
        // Resolving the conflict changes what the abort throws away.
        n.t.write("a.txt", "resolved\n");
        n.t.git(&["add", "a.txt"]);
        assert_eq!(kind(n.run_with(&plan, &n.cli).await), K::PlanExpired);
        let plan = n.s.plan_rebase_abort(&n.id).await.unwrap();
        n.run_with(&plan, &n.cli).await.unwrap();
        let c = n.last_change();
        assert!(c.refs && c.worktree, "{c:?}");
        assert_eq!(kind(n.s.plan_rebase_abort(&n.id).await), K::NotRebasing);
        // An abort planned for a rebase that has since ended expires.
        conflicting_rebase_again(&n.t);
        let plan = n.s.plan_rebase_abort(&n.id).await.unwrap();
        n.t.git(&["rebase", "--abort"]);
        assert_eq!(kind(n.run_with(&plan, &n.cli).await), K::PlanExpired);
    }

    /// git mergetool exits 0 when it finds nothing to merge (the file was resolved
    /// after ggit's last check): the run is `notConflicted`, not a success.
    // A fake `git` is a shell script.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_mergetool_that_found_nothing_to_merge_is_not_conflicted() {
        let n = net().await;
        conflicting_rebase(&n.t);
        n.t.git(&["config", "merge.guitool", "meld"]);
        n.s.invalidate(&n.id, crate::session::InvalidateScope::ALL)
            .await
            .unwrap();
        let plan =
            n.s.plan_mergetool(&n.id, "a.txt".into(), None)
                .await
                .unwrap();
        let fake = FakeGit::new("echo 'No files need merging'; exit 0");
        let before = n.rec.changed().len();
        assert_eq!(kind(n.run_with(&plan, &fake.cli).await), K::NotConflicted);
        assert_eq!(n.rec.changed().len(), before + 1, "git ran: invalidated");
    }

    fn conflicting_rebase_again(t: &TestRepo) {
        assert!(t.try_git(&["rebase", "other"]).is_err());
    }

    #[tokio::test]
    async fn a_detached_plan_id_is_unknown_to_run_plan() {
        let n = net().await;
        let dir = tempfile::tempdir().unwrap();
        let plan =
            n.s.plan_init(path_str(&dir.path().join("x")))
                .await
                .unwrap();
        // A detached plan id is unknown to the repository.
        assert_eq!(kind(n.run_with(&plan, &n.cli).await), K::PlanExpired);
        assert!(!dir.path().join("x").exists());
    }

    #[cfg(unix)]
    /// Clones into the last argument: creates it (and something inside), then hangs.
    const HANG_CLONING: &str = r#"for a; do dest=$a; done
mkdir -p "$dest"
echo partial > "$dest/partial"
touch "$DIR/started"
exec sleep 30"#;

    #[cfg(unix)]
    fn spawn_detached(
        s: &Arc<Sessions>,
        plan: &OpPlanView,
        cli: &GitCli,
    ) -> tokio::task::JoinHandle<Result<DetachedResult, AppError>> {
        let (s, plan_id, cli) = (s.clone(), plan.plan_id.clone(), cli.clone());
        tokio::spawn(async move { s.run_detached_plan(&plan_id, &cli, None).await })
    }

    // A fake `git` records its argv; the real one would write the user's ~/.gitconfig.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_identity_plan_runs_two_config_commands_and_returns_no_path() {
        let n = net().await;
        let fake = FakeGit::new(r#"printf '%s\n' "$*" >> "$DIR/argv""#);
        let plan =
            n.s.plan_set_identity("  -İlker Şahin ".into(), "i@e.com".into())
                .await
                .unwrap();
        assert_eq!(plan.commands.len(), 2);
        let done =
            n.s.run_detached_plan(&plan.plan_id, &fake.cli, None)
                .await
                .unwrap();
        assert_eq!(done.repo_path, None);
        let argv = std::fs::read_to_string(fake.file("argv")).unwrap();
        assert_eq!(
            argv,
            "config --global user.name -İlker Şahin\nconfig --global user.email i@e.com\n"
        );
        assert_eq!(
            kind(n.s.run_detached_plan(&plan.plan_id, &fake.cli, None).await),
            K::PlanExpired
        );
        let bad = n.s.plan_set_identity("a\nb".into(), "i@e.com".into()).await;
        assert_eq!(kind(bad), K::InvalidIdentity);
    }

    // A fake `git` is a shell script.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_cancelled_clone_removes_only_a_destination_it_created() {
        let n = net().await;
        let url = path_str(n.remote.path());
        let parent = tempfile::tempdir().unwrap();

        let fake = FakeGit::new(HANG_CLONING);
        let dest = parent.path().join("new clone ü");
        let plan = n.s.plan_clone(url.clone(), path_str(&dest)).await.unwrap();
        let running = spawn_detached(&n.s, &plan, &fake.cli);
        fake.started().await;
        assert!(dest.join("partial").exists());
        assert!(n.s.cancel_plan(&plan.plan_id, None));
        assert_eq!(kind(finished(running).await), K::Cancelled);
        assert!(!dest.exists(), "the clone ggit created is removed");
        assert!(parent.path().is_dir());

        let fake = FakeGit::new(HANG_CLONING);
        let existing = parent.path().join("empty before");
        std::fs::create_dir(&existing).unwrap();
        let plan = n.s.plan_clone(url, path_str(&existing)).await.unwrap();
        let running = spawn_detached(&n.s, &plan, &fake.cli);
        fake.started().await;
        n.s.cancel_plan(&plan.plan_id, None);
        assert_eq!(kind(finished(running).await), K::Cancelled);
        assert!(existing.is_dir(), "a folder that existed before stays");
    }

    // A fake `git` is a shell script.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_clone_never_removes_what_it_did_not_create() {
        let n = net().await;
        let url = path_str(n.remote.path());
        let parent = tempfile::tempdir().unwrap();

        // Filled between the preview and the run: refused before git starts.
        let fake = FakeGit::new(HANG_CLONING);
        let dest = parent.path().join("raced");
        let plan = n.s.plan_clone(url.clone(), path_str(&dest)).await.unwrap();
        std::fs::create_dir(&dest).unwrap();
        std::fs::write(dest.join("theirs.txt"), "keep\n").unwrap();
        let r = n.s.run_detached_plan(&plan.plan_id, &fake.cli, None).await;
        assert_eq!(kind(r), K::DestinationNotEmpty);
        assert!(!fake.file("started").exists(), "git never ran");
        assert!(dest.join("theirs.txt").exists());

        // git itself finds the destination taken: someone else's, kept.
        let fake = FakeGit::new(
            r#"for a; do dest=$a; done
mkdir -p "$dest"; echo theirs > "$dest/theirs.txt"
echo "fatal: destination path '$dest' already exists and is not an empty directory." >&2
exit 128"#,
        );
        let dest = parent.path().join("taken");
        let plan = n.s.plan_clone(url.clone(), path_str(&dest)).await.unwrap();
        let r = n.s.run_detached_plan(&plan.plan_id, &fake.cli, None).await;
        assert_eq!(kind(r), K::DestinationNotEmpty);
        assert!(dest.join("theirs.txt").exists());

        // Replaced by a symlink: neither it nor what it points to is touched.
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("keep.txt"), "keep\n").unwrap();
        let fake = FakeGit::new(&format!(
            r#"for a; do dest=$a; done
ln -s '{}' "$dest"
exit 1"#,
            path_str(outside.path())
        ));
        let dest = parent.path().join("linked");
        let plan = n.s.plan_clone(url, path_str(&dest)).await.unwrap();
        let r = n.s.run_detached_plan(&plan.plan_id, &fake.cli, None).await;
        assert_eq!(kind(r), K::Failed);
        assert!(outside.path().join("keep.txt").exists());
    }

    #[tokio::test]
    async fn clone_and_init_run_detached_and_return_the_new_repository() {
        let n = net().await;
        let parent = tempfile::tempdir().unwrap();
        let dest = parent.path().join("klon ş");
        let plan =
            n.s.plan_clone(path_str(n.remote.path()), path_str(&dest))
                .await
                .unwrap();
        assert!(plan.commands[0].args.contains(&"--progress".to_string()));
        let done =
            n.s.run_detached_plan(&plan.plan_id, &n.cli, None)
                .await
                .unwrap();
        assert_eq!(done.repo_path.as_deref(), Some(path_str(&dest).as_str()));
        assert!(dest.join(".git").is_dir());
        let opened = n.s.open(done.repo_path.unwrap()).await.unwrap();
        assert!(opened.id.ends_with("klon ş"));
        assert!(n.rec.progress().iter().all(|e| e.repo_id.is_none()));
        assert_eq!(
            kind(n.s.run_detached_plan(&plan.plan_id, &n.cli, None).await),
            K::PlanExpired
        );

        let dir = parent.path().join("yeni");
        let plan = n.s.plan_init(path_str(&dir)).await.unwrap();
        let done =
            n.s.run_detached_plan(&plan.plan_id, &n.cli, None)
                .await
                .unwrap();
        assert_eq!(done.repo_path.as_deref(), Some(path_str(&dir).as_str()));
        assert!(dir.join(".git").is_dir());
        // A folder that became a repository after the preview is refused.
        let other = parent.path().join("other");
        let plan = n.s.plan_init(path_str(&other)).await.unwrap();
        let made = std::process::Command::new("git")
            .args(["init", "-q"])
            .arg(&other)
            .status()
            .unwrap();
        assert!(made.success());
        assert_eq!(
            kind(n.s.run_detached_plan(&plan.plan_id, &n.cli, None).await),
            K::AlreadyRepository
        );
    }
}
