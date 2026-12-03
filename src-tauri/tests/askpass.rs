//! The askpass bridge: git (or ssh) runs the `ggit` binary as its askpass helper, the
//! helper relays the prompt over the per-launch local socket, and the server answers
//! with what the UI sent through `answer_askpass`.

use ggit_lib::askpass::{
    prompt_kind, AskpassConfig, AskpassEvents, AskpassKind, AskpassPrompt, AskpassServer,
};
use std::ffi::OsString;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::mpsc;

/// The `ggit` binary built for this test run: the real helper.
fn helper_exe() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_ggit"))
}

/// Records every prompt the server emits and forwards it to the test.
struct Prompts {
    seen: Mutex<Vec<AskpassPrompt>>,
    tx: mpsc::UnboundedSender<AskpassPrompt>,
}

impl AskpassEvents for Prompts {
    fn askpass_prompt(&self, prompt: &AskpassPrompt) {
        self.seen.lock().unwrap().push(prompt.clone());
        let _ = self.tx.send(prompt.clone());
    }
}

struct Bridge {
    _dir: tempfile::TempDir,
    server: Arc<AskpassServer>,
    prompts: Arc<Prompts>,
    rx: mpsc::UnboundedReceiver<AskpassPrompt>,
}

impl Bridge {
    fn start(prompt_timeout: Duration) -> Bridge {
        let dir = tempfile::tempdir().unwrap();
        let (tx, rx) = mpsc::unbounded_channel();
        let prompts = Arc::new(Prompts {
            seen: Mutex::new(Vec::new()),
            tx,
        });
        let server = AskpassServer::start(
            dir.path(),
            prompts.clone(),
            AskpassConfig {
                helper: helper_exe(),
                prompt_timeout,
            },
        )
        .unwrap();
        Bridge {
            _dir: dir,
            server: Arc::new(server),
            prompts,
            rx,
        }
    }

    fn seen(&self) -> Vec<AskpassPrompt> {
        self.prompts.seen.lock().unwrap().clone()
    }
}

fn env_value(env: &[(OsString, OsString)], key: &str) -> OsString {
    env.iter()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.clone())
        .unwrap_or_else(|| panic!("{key} missing from the askpass env"))
}

#[test]
fn prompt_kind_table() {
    let cases = [
        ("Password for 'https://x@host': ", AskpassKind::Secret),
        ("Username for 'https://host': ", AskpassKind::Text),
        (
            "Enter passphrase for key '/home/u/.ssh/id_ed25519': ",
            AskpassKind::Secret,
        ),
        ("git@host's password: ", AskpassKind::Secret),
        (
            "The authenticity of host 'host (1.2.3.4)' can't be established.\n\
             ED25519 key fingerprint is SHA256:abc.\n\
             Are you sure you want to continue connecting (yes/no/[fingerprint])? ",
            AskpassKind::Confirm,
        ),
        ("Are you sure (yes/no)? ", AskpassKind::Confirm),
        // Only a prompt that starts with "Username" asks for plain text.
        ("Enter Username: ", AskpassKind::Secret),
        ("", AskpassKind::Secret),
    ];
    for (prompt, kind) in cases {
        assert_eq!(prompt_kind(prompt), kind, "prompt: {prompt:?}");
    }
}

#[test]
fn prompt_payload_is_camel_case_with_a_lowercase_kind() {
    let prompt = AskpassPrompt {
        request_id: "r1".into(),
        op_id: "op1".into(),
        repo_id: None,
        kind: AskpassKind::Confirm,
        prompt: "ok (yes/no)? ".into(),
    };
    let v = serde_json::to_value(&prompt).unwrap();
    assert_eq!(v["requestId"], "r1");
    assert_eq!(v["opId"], "op1");
    assert!(v["repoId"].is_null());
    assert_eq!(v["kind"], "confirm");
    assert_eq!(v["prompt"], "ok (yes/no)? ");
}

#[tokio::test]
async fn env_for_carries_exactly_the_askpass_set() {
    let bridge = Bridge::start(Duration::from_secs(60));
    let env = bridge.server.env_for("plan-7");
    let mut keys: Vec<String> = env
        .iter()
        .map(|(k, _)| k.to_string_lossy().into_owned())
        .collect();
    keys.sort();
    let mut want = vec![
        "GGIT_ASKPASS_OP",
        "GGIT_ASKPASS_SOCKET",
        "GGIT_ASKPASS_TOKEN",
        "GIT_ASKPASS",
        "SSH_ASKPASS",
        "SSH_ASKPASS_REQUIRE",
    ];
    if !cfg!(windows) && std::env::var_os("DISPLAY").is_none() {
        want.push("DISPLAY");
    }
    want.sort();
    assert_eq!(keys, want);
    assert_eq!(
        env_value(&env, "GIT_ASKPASS"),
        helper_exe().into_os_string()
    );
    assert_eq!(
        env_value(&env, "SSH_ASKPASS"),
        helper_exe().into_os_string()
    );
    assert_eq!(env_value(&env, "SSH_ASKPASS_REQUIRE"), "force");
    assert_eq!(env_value(&env, "GGIT_ASKPASS_OP"), "plan-7");
    if keys.iter().any(|k| k == "DISPLAY") {
        assert_eq!(env_value(&env, "DISPLAY"), ":0");
    }
    // 32 random bytes, hex.
    let token = env_value(&env, "GGIT_ASKPASS_TOKEN");
    let token = token.to_str().unwrap();
    assert_eq!(token.len(), 64);
    assert!(token.chars().all(|c| c.is_ascii_hexdigit()));
    // The same token for every op of this launch; a different one for another launch.
    assert_eq!(
        env_value(&bridge.server.env_for("other"), "GGIT_ASKPASS_TOKEN"),
        token
    );
    let other = Bridge::start(Duration::from_secs(60));
    assert_ne!(
        env_value(&other.server.env_for("plan-7"), "GGIT_ASKPASS_TOKEN"),
        token
    );
}

#[cfg(unix)]
#[tokio::test]
async fn the_socket_lives_in_a_private_directory() {
    use std::os::unix::fs::PermissionsExt;
    let bridge = Bridge::start(Duration::from_secs(60));
    let socket = PathBuf::from(env_value(
        &bridge.server.env_for("op"),
        "GGIT_ASKPASS_SOCKET",
    ));
    let dir = socket.parent().unwrap();
    assert!(dir
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with("askpass-"));
    assert_eq!(socket.file_name().unwrap(), "sock");
    let mode = std::fs::metadata(dir).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o700);
    let socket_dir = dir.to_path_buf();
    drop(bridge);
    assert!(
        !socket_dir.exists(),
        "the socket directory outlived the server"
    );
}

/// Runs the helper binary as git would, with `env` and `prompt`, and returns its exit
/// code, stdout and stderr.
async fn run_helper(env: &[(OsString, OsString)], prompt: &str) -> (i32, String, String) {
    let out = tokio::process::Command::new(helper_exe())
        .arg(prompt)
        .env_clear()
        .envs(env.iter().map(|(k, v)| (k, v)))
        .output()
        .await
        .unwrap();
    (
        out.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&out.stdout).into_owned(),
        String::from_utf8_lossy(&out.stderr).into_owned(),
    )
}

#[tokio::test]
async fn a_wrong_token_is_rejected_and_never_emitted() {
    let bridge = Bridge::start(Duration::from_secs(60));
    let paused = Arc::new(AtomicBool::new(false));
    bridge.server.register_op("op1", None, paused.clone());
    let mut env = bridge.server.env_for("op1");
    let token = env_value(&env, "GGIT_ASKPASS_TOKEN");
    for (key, value) in env.iter_mut() {
        if key == "GGIT_ASKPASS_TOKEN" {
            // Same length, one character off: still rejected.
            let mut wrong = value.to_str().unwrap().to_string();
            let last = if wrong.ends_with('0') { "1" } else { "0" };
            wrong.replace_range(63.., last);
            *value = wrong.into();
        }
    }
    let (code, stdout, stderr) = run_helper(&env, "Password: ").await;
    assert_eq!(code, 1);
    assert_eq!(stdout, "");
    assert!(!stderr.contains(token.to_str().unwrap()));
    // An empty token is rejected too.
    for (key, value) in env.iter_mut() {
        if key == "GGIT_ASKPASS_TOKEN" {
            *value = OsString::new();
        }
    }
    assert_eq!(run_helper(&env, "Password: ").await.0, 1);
    assert!(bridge.seen().is_empty(), "a rejected request was emitted");
    assert!(!paused.load(Ordering::SeqCst));
}

#[tokio::test]
async fn a_request_for_an_unregistered_op_is_rejected_and_never_emitted() {
    let bridge = Bridge::start(Duration::from_secs(60));
    bridge
        .server
        .register_op("op1", None, Arc::new(AtomicBool::new(false)));
    let env = bridge.server.env_for("not-registered");
    let (code, stdout, _) = run_helper(&env, "Password: ").await;
    assert_eq!(code, 1);
    assert_eq!(stdout, "");
    // Once unregistered, an op's requests are rejected as well.
    bridge.server.unregister_op("op1");
    let (code, _, _) = run_helper(&bridge.server.env_for("op1"), "Password: ").await;
    assert_eq!(code, 1);
    assert!(bridge.seen().is_empty());
}

/// ssh asks again after a failed answer (up to three times): once the op is cancelled,
/// none of its later prompts reach the UI.
#[tokio::test]
async fn a_cancelled_op_rejects_later_prompts_without_emitting() {
    let bridge = Bridge::start(Duration::from_secs(60));
    for (op, repo) in [("op1", "/repo"), ("op2", "/other")] {
        bridge
            .server
            .register_op(op, Some(repo.into()), Arc::new(AtomicBool::new(false)));
    }
    bridge.server.cancel_op("op1");
    bridge.server.cancel_repo("/other");
    for op in ["op1", "op2"] {
        for _ in 0..3 {
            let (code, stdout, _) = run_helper(&bridge.server.env_for(op), "Password: ").await;
            assert_eq!((code, stdout.as_str()), (1, ""), "{op}");
        }
    }
    assert!(
        bridge.seen().is_empty(),
        "a cancelled op's prompt was emitted"
    );
    // Registering the id again (a new run) starts uncancelled.
    bridge
        .server
        .register_op("op1", None, Arc::new(AtomicBool::new(false)));
    let server = bridge.server.clone();
    let env = server.env_for("op1");
    let mut bridge = bridge;
    let answerer = async {
        let prompt = bridge.rx.recv().await.unwrap();
        assert!(server.answer(&prompt.request_id, Some("pw".into())));
    };
    let ((code, stdout, _), ()) = tokio::join!(run_helper(&env, "Password: "), answerer);
    assert_eq!((code, stdout.as_str()), (0, "pw\n"));
}

#[tokio::test]
async fn the_helper_fails_with_one_generic_line_when_ggit_is_unreachable() {
    let bridge = Bridge::start(Duration::from_secs(60));
    let mut env = bridge.server.env_for("op1");
    let token = env_value(&env, "GGIT_ASKPASS_TOKEN");
    for (key, value) in env.iter_mut() {
        if key == "GGIT_ASKPASS_SOCKET" {
            let mut missing = value.clone();
            missing.push("-gone");
            *value = missing;
        }
    }
    let (code, stdout, stderr) = run_helper(&env, "Password: ").await;
    assert_eq!(code, 1);
    assert_eq!(stdout, "");
    assert_eq!(stderr.lines().count(), 1, "{stderr:?}");
    assert!(!stderr.contains(token.to_str().unwrap()));
    assert!(!stderr.contains("-gone"), "the line is generic: {stderr:?}");
}

#[cfg(unix)]
mod with_fake_git {
    use super::*;
    use ggit_core::cli::{CommandLogEntry, CommandSink, GitCli, GitInvocation, StreamOpts};
    use std::path::Path;

    #[derive(Default)]
    struct VecSink(Mutex<Vec<CommandLogEntry>>);

    impl CommandSink for VecSink {
        fn record(&self, entry: CommandLogEntry) {
            self.0.lock().unwrap().push(entry);
        }
    }

    /// A `git` stand-in: a shell script with `body`; `$DIR` in it is its directory.
    struct FakeGit {
        dir: tempfile::TempDir,
        cli: GitCli,
        sink: Arc<VecSink>,
    }

    impl FakeGit {
        fn new(body: &str) -> FakeGit {
            let dir = tempfile::tempdir().unwrap();
            let script = dir.path().join("git");
            let body = body.replace("$DIR", &dir.path().display().to_string());
            ggit_core::testing::write_executable(&script, &format!("#!/bin/sh\n{body}\n"));
            let sink = Arc::new(VecSink::default());
            let cli = GitCli::with_path(script, sink.clone());
            FakeGit { dir, cli, sink }
        }

        fn path(&self) -> &Path {
            self.dir.path()
        }

        fn read(&self, name: &str) -> String {
            std::fs::read_to_string(self.dir.path().join(name)).unwrap_or_default()
        }

        async fn fetch(&self, opts: StreamOpts) -> ggit_core::cli::CommandOutput {
            let inv = GitInvocation {
                args: vec!["fetch".into(), "origin".into()],
                stdin: None,
            };
            self.cli
                .run_streaming(Some(self.path()), &inv, opts, |_| {})
                .await
                .unwrap()
        }

        fn log_json(&self) -> String {
            serde_json::to_string(&*self.sink.0.lock().unwrap()).unwrap()
        }
    }

    /// Stream options for op `op_id` of `repo`, registered with the server.
    fn network_opts(bridge: &Bridge, op_id: &str, repo: &str, inactivity: Duration) -> StreamOpts {
        let paused = Arc::new(AtomicBool::new(false));
        bridge
            .server
            .register_op(op_id, Some(repo.to_string()), paused.clone());
        StreamOpts {
            inactivity,
            env: bridge.server.env_for(op_id),
            paused,
            repo_id: Some(repo.to_string()),
            ..StreamOpts::default()
        }
    }

    /// Captures the helper's output into `$DIR/captured`, as git does, and echoes the
    /// helper's exit code.
    const ASK_PASSWORD: &str = r#"pw=$("$GIT_ASKPASS" "Password for 'https://x@host': ")
rc=$?
printf '%s' "$pw" > "$DIR/captured"
echo "rc=$rc""#;

    #[tokio::test]
    async fn helper_round_trip_returns_the_answer_to_git() {
        let mut bridge = Bridge::start(Duration::from_secs(60));
        let git = FakeGit::new(ASK_PASSWORD);
        let opts = network_opts(&bridge, "op1", "/repo", Duration::from_secs(30));
        let token = env_value(&opts.env, "GGIT_ASKPASS_TOKEN");
        let server = bridge.server.clone();
        let answerer = async {
            let prompt = bridge.rx.recv().await.unwrap();
            assert!(server.answer(&prompt.request_id, Some("s3cret".into())));
            prompt
        };
        let (out, prompt) = tokio::join!(git.fetch(opts), answerer);
        assert_eq!(out.stdout, "rc=0\n");
        assert_eq!(git.read("captured"), "s3cret");
        assert_eq!(prompt.op_id, "op1");
        assert_eq!(prompt.repo_id.as_deref(), Some("/repo"));
        assert_eq!(prompt.kind, AskpassKind::Secret);
        assert_eq!(prompt.prompt, "Password for 'https://x@host': ");
        // A request is answered once; a second answer finds nothing to answer.
        assert!(!bridge
            .server
            .answer(&prompt.request_id, Some("again".into())));
        // Neither the secret nor the token reaches the Command Log.
        let log = git.log_json();
        assert!(log.contains("fetch"), "{log}");
        assert!(!log.contains("s3cret"), "{log}");
        assert!(!log.contains(token.to_str().unwrap()), "{log}");
    }

    #[tokio::test]
    async fn a_cancelled_prompt_makes_the_helper_exit_1() {
        let mut bridge = Bridge::start(Duration::from_secs(60));
        let git = FakeGit::new(ASK_PASSWORD);
        let opts = network_opts(&bridge, "op1", "/repo", Duration::from_secs(30));
        let paused = opts.paused.clone();
        let server = bridge.server.clone();
        let answerer = async {
            let prompt = bridge.rx.recv().await.unwrap();
            assert!(server.answer(&prompt.request_id, None));
        };
        let (out, ()) = tokio::join!(git.fetch(opts), answerer);
        assert_eq!(out.stdout, "rc=1\n");
        assert_eq!(git.read("captured"), "");
        assert!(!paused.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn closing_the_repo_cancels_its_open_prompts() {
        let mut bridge = Bridge::start(Duration::from_secs(60));
        let git = FakeGit::new(ASK_PASSWORD);
        let opts = network_opts(&bridge, "op1", "/repo", Duration::from_secs(30));
        let server = bridge.server.clone();
        let closer = async {
            bridge.rx.recv().await.unwrap();
            server.cancel_repo("/other");
            server.cancel_repo("/repo");
        };
        let (out, ()) = tokio::join!(git.fetch(opts), closer);
        assert_eq!(out.stdout, "rc=1\n");
    }

    #[tokio::test]
    async fn cancelling_the_op_cancels_its_open_prompt() {
        let mut bridge = Bridge::start(Duration::from_secs(60));
        let git = FakeGit::new(ASK_PASSWORD);
        let opts = network_opts(&bridge, "op1", "/repo", Duration::from_secs(30));
        let server = bridge.server.clone();
        let canceller = async {
            let prompt = bridge.rx.recv().await.unwrap();
            server.cancel_op("op1");
            prompt
        };
        let (out, prompt) = tokio::join!(git.fetch(opts), canceller);
        assert_eq!(out.stdout, "rc=1\n");
        assert!(!bridge
            .server
            .answer(&prompt.request_id, Some("late".into())));
    }

    #[tokio::test]
    async fn an_unanswered_prompt_times_out_as_a_cancel() {
        let bridge = Bridge::start(Duration::from_millis(300));
        let git = FakeGit::new(ASK_PASSWORD);
        let opts = network_opts(&bridge, "op1", "/repo", Duration::from_secs(30));
        let paused = opts.paused.clone();
        let out = git.fetch(opts).await;
        assert_eq!(out.stdout, "rc=1\n");
        assert_eq!(bridge.seen().len(), 1);
        assert!(!paused.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn an_open_prompt_pauses_the_inactivity_clock() {
        // The first exec of a freshly linked binary can be slow (macOS scans it), and
        // the time until the prompt opens counts against the 300 ms. Warm it up.
        let _ = run_helper(&[(OsString::from("GGIT_ASKPASS_SOCKET"), "".into())], "").await;
        let mut bridge = Bridge::start(Duration::from_secs(60));
        let git = FakeGit::new(ASK_PASSWORD);
        let opts = network_opts(&bridge, "op1", "/repo", Duration::from_millis(300));
        let paused = opts.paused.clone();
        let server = bridge.server.clone();
        let slow = async {
            let prompt = bridge.rx.recv().await.unwrap();
            assert!(
                paused.load(Ordering::SeqCst),
                "not paused while the prompt is open"
            );
            tokio::time::sleep(Duration::from_millis(600)).await;
            assert!(server.answer(&prompt.request_id, Some("s3cret".into())));
        };
        let (out, ()) = tokio::join!(git.fetch(opts), slow);
        assert_eq!(out.exit_code, 0);
        assert_eq!(out.stdout, "rc=0\n");
        assert_eq!(git.read("captured"), "s3cret");
        assert!(
            !paused.load(Ordering::SeqCst),
            "still paused after the answer"
        );
    }
}
