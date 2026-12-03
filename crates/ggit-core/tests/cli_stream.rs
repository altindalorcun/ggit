//! Streaming runner: progress parsing, cancellation, inactivity timeout, network args.

use ggit_core::cli::{network_args, parse_progress, Progress};

fn progress(phase: &str, percent: Option<u8>, text: &str) -> Progress {
    Progress {
        phase: phase.into(),
        percent,
        text: text.into(),
    }
}

#[test]
fn parse_progress_reads_real_git_samples() {
    let cases = [
        (
            "Receiving objects:  45% (450/1000), 1.2 MiB | 2.0 MiB/s",
            Some(progress(
                "Receiving objects",
                Some(45),
                "Receiving objects:  45% (450/1000), 1.2 MiB | 2.0 MiB/s",
            )),
        ),
        (
            "remote: Counting objects: 100% (5/5), done.",
            Some(progress(
                "Counting objects",
                Some(100),
                "remote: Counting objects: 100% (5/5), done.",
            )),
        ),
        (
            "Resolving deltas: 100% (3/3), done.",
            Some(progress(
                "Resolving deltas",
                Some(100),
                "Resolving deltas: 100% (3/3), done.",
            )),
        ),
        (
            "remote: Enumerating objects: 5",
            Some(progress(
                "Enumerating objects",
                None,
                "remote: Enumerating objects: 5",
            )),
        ),
        // Sideband lines end in an erase-to-end-of-line sequence or padding.
        (
            "remote: Compressing objects:  50% (1/2)\x1b[K",
            Some(progress(
                "Compressing objects",
                Some(50),
                "remote: Compressing objects:  50% (1/2)",
            )),
        ),
        // A free-form remote message has no phase.
        (
            "remote: Total 5 (delta 0), reused 0 (delta 0), pack-reused 0        ",
            Some(progress(
                "",
                None,
                "remote: Total 5 (delta 0), reused 0 (delta 0), pack-reused 0",
            )),
        ),
        ("Cloning into 'x'...", None),
        ("fatal: repository 'x' does not exist", None),
        ("error: failed to push some refs to 'x'", None),
        ("Enumerating objects: 5, done.", None),
        ("", None),
        ("remote:", None),
    ];
    for (line, want) in cases {
        assert_eq!(parse_progress(line), want, "line: {line:?}");
    }
}

#[test]
fn parse_progress_clamps_the_percentage() {
    let p = parse_progress("Receiving objects: 250% (5/2)").unwrap();
    assert_eq!(p.percent, Some(100));
}

#[test]
fn network_args_prepend_the_protocol_flag() {
    assert_eq!(
        network_args(["fetch", "--prune", "origin"]),
        vec![
            "-c",
            "protocol.ext.allow=never",
            "fetch",
            "--prune",
            "origin"
        ]
    );
    assert_eq!(
        network_args(Vec::<String>::new()),
        vec!["-c", "protocol.ext.allow=never"]
    );
}

#[cfg(unix)]
mod process {
    use ggit_core::cli::{
        CancellationToken, CommandLogEntry, CommandSink, GitCli, GitInvocation, StreamOpts,
    };
    use ggit_core::error::GitError;
    use ggit_core::testing::write_executable;
    use std::ffi::OsString;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    #[derive(Default)]
    struct VecSink(Mutex<Vec<CommandLogEntry>>);

    impl CommandSink for VecSink {
        fn record(&self, entry: CommandLogEntry) {
            self.0.lock().unwrap().push(entry);
        }
    }

    /// A `git` stand-in: a shell script with `body`, run in place of the real binary.
    struct FakeGit {
        dir: tempfile::TempDir,
        cli: GitCli,
        sink: Arc<VecSink>,
    }

    impl FakeGit {
        fn new(body: &str) -> FakeGit {
            let dir = tempfile::tempdir().unwrap();
            let script = dir.path().join("git");
            // Written by a child process, so no writable fd of ours can leak into a
            // concurrent test's fork and make exec fail with ETXTBSY.
            write_executable(&script, &format!("#!/bin/sh\n{body}\n"));
            let sink = Arc::new(VecSink::default());
            let cli = GitCli::with_path(script, sink.clone());
            FakeGit { dir, cli, sink }
        }

        fn path(&self) -> &Path {
            self.dir.path()
        }

        fn entries(&self) -> Vec<CommandLogEntry> {
            self.sink.0.lock().unwrap().clone()
        }
    }

    fn inv(args: &[&str]) -> GitInvocation {
        GitInvocation {
            args: args.iter().map(|a| a.to_string()).collect(),
            stdin: None,
        }
    }

    fn opts(inactivity: Duration) -> StreamOpts {
        StreamOpts {
            inactivity,
            ..StreamOpts::default()
        }
    }

    fn pid_exists(pid: i32) -> bool {
        // SAFETY: signal 0 only checks whether the process exists.
        unsafe { libc::kill(pid, 0) == 0 }
    }

    #[tokio::test]
    async fn progress_arrives_in_order_and_the_log_keeps_final_lines() {
        let git = FakeGit::new(
            r#"printf 'Receiving objects:  10%% (1/10)\r' >&2
sleep 0.05
printf 'Receiving objects:  50%% (5/10)\r' >&2
printf 'Receiving objects: 100%% (10/10), done.\n' >&2
printf 'remote: Counting objects:  50%% (1/2)\033[K\rremote: Counting objects: 100%% (2/2), done.\033[K\n' >&2
printf 'some unknown line\n' >&2
echo out"#,
        );
        let mut seen = Vec::new();
        let out = git
            .cli
            .run_streaming(
                Some(git.path()),
                &inv(&["fetch", "origin"]),
                opts(Duration::from_secs(5)),
                |p| seen.push(p),
            )
            .await
            .unwrap();
        assert_eq!(out.exit_code, 0);
        assert_eq!(out.stdout, "out\n");
        let summary: Vec<(String, Option<u8>)> =
            seen.iter().map(|p| (p.phase.clone(), p.percent)).collect();
        let phase = |s: &str, p: u8| (s.to_string(), Some(p));
        assert_eq!(
            summary,
            vec![
                phase("Receiving objects", 10),
                phase("Receiving objects", 50),
                phase("Receiving objects", 100),
                phase("Counting objects", 50),
                phase("Counting objects", 100),
            ]
        );
        let entries = git.entries();
        assert_eq!(entries.len(), 1, "one log entry, written at the end");
        let entry = &entries[0];
        assert_eq!(entry.args, vec!["fetch", "origin"]);
        assert_eq!(entry.exit_code, Some(0));
        assert_eq!(entry.stdout, "out\n");
        assert_eq!(
            entry.stderr,
            "Receiving objects: 100% (10/10), done.\n\
             remote: Counting objects: 100% (2/2), done.\n\
             some unknown line\n"
        );
    }

    #[tokio::test]
    async fn env_is_sanitized_and_extra_env_applies_last() {
        let git = FakeGit::new(
            r#"echo "prompt=$GIT_TERMINAL_PROMPT msg=$LC_MESSAGES dir=${GIT_DIR-unset} ceil=${GIT_CEILING_DIRECTORIES-unset} extra=$GGIT_EXTRA""#,
        );
        let mut o = opts(Duration::from_secs(5));
        o.env = vec![(OsString::from("GGIT_EXTRA"), OsString::from("yes"))];
        let out = git
            .cli
            .run_streaming(None, &inv(&["clone"]), o, |_| {})
            .await
            .unwrap();
        assert_eq!(
            out.stdout.trim(),
            "prompt=0 msg=C dir=unset ceil=unset extra=yes"
        );
        let parent = git.path().parent().unwrap().to_string_lossy().into_owned();
        let out = git
            .cli
            .run_streaming(
                Some(git.path()),
                &inv(&["fetch"]),
                opts(Duration::from_secs(5)),
                |_| {},
            )
            .await
            .unwrap();
        assert!(out.stdout.contains(&format!("ceil={parent} ")), "{out:?}");
        for entry in git.entries() {
            assert!(!entry.stdout.is_empty());
            assert!(!entry.args.iter().any(|a| a.contains("yes")));
        }
    }

    #[tokio::test]
    async fn cancel_kills_the_whole_process_group() {
        let git = FakeGit::new(
            r#"sleep 30 &
echo $!
echo $! > "$GGIT_PIDFILE"
wait"#,
        );
        let pidfile = git.path().join("pid");
        let cancel = CancellationToken::new();
        let mut o = opts(Duration::from_secs(60));
        o.cancel = cancel.clone();
        o.env = vec![(OsString::from("GGIT_PIDFILE"), pidfile.clone().into())];
        let clone = inv(&["clone"]);
        let run = git.cli.run_streaming(Some(git.path()), &clone, o, |_| {});
        let trigger = async {
            let pid = wait_for_pid(&pidfile).await;
            let at = Instant::now();
            cancel.cancel();
            (pid, at)
        };
        let (result, (pid, cancelled_at)) = tokio::join!(run, trigger);
        let elapsed = cancelled_at.elapsed();
        assert!(matches!(result, Err(GitError::Cancelled)), "{result:?}");
        assert!(elapsed < Duration::from_millis(2500), "took {elapsed:?}");
        assert!(!pid_exists(pid), "grandchild {pid} survived the cancel");
        let entries = git.entries();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].exit_code, None);
        assert!(
            entries[0].stdout.contains(&pid.to_string()),
            "{:?}",
            entries[0]
        );
    }

    /// The runner may get no chance to read output git wrote just before the cancel
    /// (here the runtime is blocked meanwhile); that output must still be kept.
    #[tokio::test]
    async fn cancel_keeps_output_written_before_it() {
        let git = FakeGit::new(
            r#"echo before-cancel
echo remote: still here >&2
: > "$GGIT_READY"
sleep 30"#,
        );
        let ready = git.path().join("ready");
        let cancel = CancellationToken::new();
        let mut o = opts(Duration::from_secs(60));
        o.cancel = cancel.clone();
        o.env = vec![(OsString::from("GGIT_READY"), ready.clone().into())];
        let fetch = inv(&["fetch"]);
        let mut run = std::pin::pin!(git.cli.run_streaming(Some(git.path()), &fetch, o, |_| {}));
        // One poll spawns git; the runner is then pending on its pipes.
        tokio::select! {
            biased;
            r = &mut run => panic!("finished early: {r:?}"),
            _ = std::future::ready(()) => {}
        }
        // Block this current-thread runtime until git has written, so the runner
        // cannot read before it sees the cancel.
        let start = Instant::now();
        while !ready.exists() {
            assert!(
                start.elapsed() < Duration::from_secs(10),
                "git never got ready"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
        cancel.cancel();
        let result = run.await;
        assert!(matches!(result, Err(GitError::Cancelled)), "{result:?}");
        let entries = git.entries();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].stdout, "before-cancel\n", "{:?}", entries[0]);
        assert_eq!(
            entries[0].stderr, "remote: still here\ncancelled",
            "{:?}",
            entries[0]
        );
    }

    /// Once git has exited and been reaped, its group id may be reused: dropping the
    /// future during the pipe grace must not signal that group.
    #[tokio::test]
    async fn dropping_the_future_after_git_exited_signals_nothing() {
        // The grandchild keeps stdout open, so the runner sits in its pipe grace.
        let git = FakeGit::new(
            r#"sleep 30 &
echo $! > "$GGIT_PIDFILE"
echo $$ > "$GGIT_PIDFILE.git"
exit 0"#,
        );
        let pidfile = git.path().join("pid");
        let mut o = opts(Duration::from_secs(60));
        o.env = vec![(OsString::from("GGIT_PIDFILE"), pidfile.clone().into())];
        let fetch = inv(&["fetch"]);
        let mut run = Box::pin(git.cli.run_streaming(Some(git.path()), &fetch, o, |_| {}));
        // Drive the runner until it has reaped git (a zombie still answers kill(0) on
        // Linux and macOS, so a vanished pid means reaped); the grandchild holds stdout,
        // so the runner is now in its pipe grace.
        let reaped = async {
            let git_pid = wait_for_pid(&git.path().join("pid.git")).await;
            while pid_exists(git_pid) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        tokio::select! {
            r = &mut run => panic!("finished before the drop: {r:?}"),
            () = reaped => {}
        }
        drop(run);
        let pid = wait_for_pid(&pidfile).await;
        // A killed process can linger briefly as a zombie; give it time to go.
        let mut survived = true;
        for _ in 0..25 {
            if !pid_exists(pid) {
                survived = false;
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        // SAFETY: cleanup of the test's own grandchild.
        unsafe { libc::kill(pid, libc::SIGKILL) };
        assert!(
            survived,
            "the dropped future killed a group whose leader was gone"
        );
    }

    async fn wait_for_pid(pidfile: &PathBuf) -> i32 {
        let start = Instant::now();
        loop {
            if let Ok(s) = std::fs::read_to_string(pidfile) {
                if let Ok(pid) = s.trim().parse() {
                    return pid;
                }
            }
            assert!(start.elapsed() < Duration::from_secs(10), "no pid written");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    #[tokio::test]
    async fn silence_past_the_inactivity_limit_times_out() {
        let git = FakeGit::new("sleep 30");
        let start = Instant::now();
        let result = git
            .cli
            .run_streaming(
                Some(git.path()),
                &inv(&["fetch"]),
                opts(Duration::from_millis(300)),
                |_| {},
            )
            .await;
        assert!(
            matches!(result, Err(GitError::Timeout { after_ms: 300 })),
            "{result:?}"
        );
        assert!(
            start.elapsed() < Duration::from_millis(2500),
            "{:?}",
            start.elapsed()
        );
        assert_eq!(git.entries().len(), 1);
    }

    #[tokio::test]
    async fn output_keeps_the_inactivity_clock_from_running_out() {
        // 1.5 s of steady output against a 1 s limit (wide margins: CI may be loaded).
        let git =
            FakeGit::new("i=0; while [ $i -lt 15 ]; do echo tick; sleep 0.1; i=$((i + 1)); done");
        let out = git
            .cli
            .run_streaming(
                Some(git.path()),
                &inv(&["fetch"]),
                opts(Duration::from_secs(1)),
                |_| {},
            )
            .await
            .unwrap();
        assert_eq!(out.exit_code, 0);
    }

    /// Time spent inside `on_progress` is the caller's, not git's silence.
    #[tokio::test]
    async fn a_slow_progress_callback_is_not_inactivity() {
        // git exits while the callback runs; after it returns, the runner has the full
        // limit to notice the exit.
        let git = FakeGit::new("printf 'Receiving objects:  10%% (1/10)\\r' >&2");
        let out = git
            .cli
            .run_streaming(
                Some(git.path()),
                &inv(&["fetch"]),
                opts(Duration::from_secs(1)),
                |_| std::thread::sleep(Duration::from_millis(1500)),
            )
            .await
            .unwrap();
        assert_eq!(out.exit_code, 0);
    }

    #[tokio::test]
    async fn paused_stops_the_inactivity_clock() {
        let git = FakeGit::new("sleep 1");
        let o = opts(Duration::from_millis(300));
        o.paused.store(true, Ordering::SeqCst);
        let out = git
            .cli
            .run_streaming(Some(git.path()), &inv(&["fetch"]), o, |_| {})
            .await
            .unwrap();
        assert_eq!(out.exit_code, 0);
    }

    #[tokio::test]
    async fn unpausing_restarts_the_clock_from_that_moment() {
        let git = FakeGit::new("sleep 30");
        let paused = Arc::new(AtomicBool::new(true));
        let mut o = opts(Duration::from_millis(300));
        o.paused = paused.clone();
        let start = Instant::now();
        let fetch = inv(&["fetch"]);
        let run = git.cli.run_streaming(Some(git.path()), &fetch, o, |_| {});
        let unpause = async {
            tokio::time::sleep(Duration::from_secs(1)).await;
            paused.store(false, Ordering::SeqCst);
        };
        let (result, ()) = tokio::join!(run, unpause);
        let elapsed = start.elapsed();
        assert!(
            matches!(result, Err(GitError::Timeout { .. })),
            "{result:?}"
        );
        assert!(elapsed >= Duration::from_millis(1250), "{elapsed:?}");
        assert!(elapsed < Duration::from_millis(3000), "{elapsed:?}");
    }
}
