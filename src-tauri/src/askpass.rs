//! The in-app askpass bridge.
//!
//! When git or ssh needs a password, passphrase, username or host-key confirmation, it
//! runs its askpass program: the `ggit` binary itself, with `GGIT_ASKPASS_*` set. In
//! that mode ([`run_helper_if_requested`]) the binary relays the prompt over a
//! per-launch local socket to the running app's [`AskpassServer`], which asks the UI
//! (the `askpass-prompt` event) and replies with what `answer_askpass` sent.
//!
//! Secrets: answers are zeroized right after the reply is written, and neither an
//! answer nor the token appears in any log line, error message or `Debug` output.
//! Requests without the launch's token, or for an op that is not registered, are
//! rejected and never reach the UI.

use ggit_core::repo::RepoId;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use subtle::ConstantTimeEq;
use tokio::sync::oneshot;
use ts_rs::TS;
use zeroize::Zeroizing;

/// The local socket (Unix) or pipe name (Windows) the helper connects to. Its presence
/// switches the `ggit` binary into helper mode.
pub const SOCKET_ENV: &str = "GGIT_ASKPASS_SOCKET";
/// The launch's token, which every request must carry.
pub const TOKEN_ENV: &str = "GGIT_ASKPASS_TOKEN";
/// The op (plan id) the prompt belongs to.
pub const OP_ENV: &str = "GGIT_ASKPASS_OP";

/// How long a prompt waits for an answer before it counts as cancelled.
pub const PROMPT_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// Upper bound on one request or reply line.
const MAX_MESSAGE: usize = 64 * 1024;

/// How long a connection may take to send its request line.
const REQUEST_READ_TIMEOUT: Duration = Duration::from_secs(10);

/// A leftover socket directory younger than this is never swept: another launch may be
/// binding its socket right now.
#[cfg(unix)]
const STALE_MIN_AGE: Duration = Duration::from_secs(10);

/// Socket directories are named this plus 16 lowercase hex digits.
#[cfg(unix)]
const SOCKET_DIR_PREFIX: &str = "askpass-";

/// What the helper prints to stderr when it cannot get an answer from ggit; the only
/// thing it ever prints there.
const HELPER_FAILURE: &str = "ggit: the credential prompt could not reach ggit";

/// What a prompt asks for, from its text.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "lowercase")]
#[ts(export)]
pub enum AskpassKind {
    /// A password or passphrase: typed hidden.
    Secret,
    /// A username: typed in the clear.
    Text,
    /// ssh's host-key question: answered `yes` or `no`.
    Confirm,
}

/// `confirm` for ssh's host-key question (`(yes/no`), `text` for a prompt that starts
/// with `Username`, `secret` for anything else.
pub fn prompt_kind(prompt: &str) -> AskpassKind {
    if prompt.contains("(yes/no") {
        AskpassKind::Confirm
    } else if prompt.starts_with("Username") {
        AskpassKind::Text
    } else {
        AskpassKind::Secret
    }
}

/// Payload of the `askpass-prompt` event. Answer it with `answer_askpass(requestId, …)`.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct AskpassPrompt {
    pub request_id: String,
    /// The op (plan id) whose git invocation asks.
    pub op_id: String,
    pub repo_id: Option<RepoId>,
    pub kind: AskpassKind,
    /// The prompt as git or ssh wrote it.
    pub prompt: String,
}

/// Where the server sends prompts. Plain Rust, so the server is testable without a
/// Tauri runtime; `TauriEvents` forwards them to the UI.
pub trait AskpassEvents: Send + Sync {
    fn askpass_prompt(&self, prompt: &AskpassPrompt);
}

/// How [`AskpassServer::start`] runs.
pub struct AskpassConfig {
    /// The program git and ssh run as their askpass helper.
    pub helper: PathBuf,
    /// How long a prompt waits for an answer; [`PROMPT_TIMEOUT`] in the app.
    pub prompt_timeout: Duration,
}

/// A request line, as the helper writes it. No `Debug`: it carries the token.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Request<'a> {
    token: &'a str,
    op_id: &'a str,
    prompt: &'a str,
}

/// A request line, as the server reads it (owned: JSON escapes, e.g. the newlines of
/// ssh's host-key prompt, cannot be borrowed). No `Debug`: it carries the token.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IncomingRequest {
    token: String,
    op_id: String,
    prompt: String,
}

/// The reply line, as the server writes it. No `Debug`: it carries the answer.
#[derive(Serialize)]
struct Reply<'a> {
    ok: bool,
    answer: Option<&'a str>,
}

/// The reply line, as the helper reads it. No `Debug`: it carries the answer.
#[derive(Deserialize)]
struct IncomingReply {
    ok: bool,
    answer: Option<String>,
}

/// An op that may prompt: registered around each network run.
struct Op {
    repo_id: Option<RepoId>,
    paused: Arc<AtomicBool>,
    /// Prompts of this op currently waiting for an answer.
    open: usize,
    /// The op was cancelled: its later prompts (ssh asks up to three times) are rejected
    /// without reaching the UI.
    cancelled: bool,
}

/// A prompt waiting for `answer`.
struct Pending {
    op_id: String,
    reply: oneshot::Sender<Option<Zeroizing<String>>>,
}

#[derive(Default)]
struct Registry {
    ops: HashMap<String, Op>,
    pending: HashMap<String, Pending>,
}

impl Registry {
    /// Answers every open prompt of `op_id` with cancel.
    fn cancel_prompts_of(&mut self, op_id: &str) {
        let ids: Vec<String> = self
            .pending
            .iter()
            .filter(|(_, p)| p.op_id == op_id)
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            if let Some(p) = self.pending.remove(&id) {
                let _ = p.reply.send(None);
            }
        }
    }
}

struct Inner {
    /// 32 random bytes, hex. No `Debug` anywhere on the path to it.
    token: Zeroizing<String>,
    /// The socket path (Unix) or pipe name (Windows), as the helper gets it.
    endpoint: OsString,
    helper: PathBuf,
    prompt_timeout: Duration,
    events: Arc<dyn AskpassEvents>,
    registry: Mutex<Registry>,
}

impl Inner {
    fn registry(&self) -> MutexGuard<'_, Registry> {
        self.registry.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// The app side of the bridge: one per launch, listening on a private local socket.
/// No `Debug`: it holds the token.
pub struct AskpassServer {
    inner: Arc<Inner>,
    listener: tokio::task::JoinHandle<()>,
    /// The private socket directory, removed with the server.
    #[cfg_attr(not(unix), allow(dead_code))]
    dir: Option<PathBuf>,
}

impl AskpassServer {
    /// Starts the app's server under `base_dir`, with this executable as the helper and
    /// the five-minute prompt timeout. Must be called inside a Tokio runtime.
    pub fn new(base_dir: &Path, events: Arc<dyn AskpassEvents>) -> io::Result<AskpassServer> {
        let config = AskpassConfig {
            helper: std::env::current_exe()?,
            prompt_timeout: PROMPT_TIMEOUT,
        };
        AskpassServer::start(base_dir, events, config)
    }

    /// Starts listening. On Unix the socket is `<base_dir>/askpass-<random>/sock` in a
    /// directory created 0700 (leftovers of earlier launches whose socket no longer
    /// answers are removed first); on Windows it is the pipe `ggit-askpass-<random>`.
    /// Must be called inside a Tokio runtime.
    pub fn start(
        base_dir: &Path,
        events: Arc<dyn AskpassEvents>,
        config: AskpassConfig,
    ) -> io::Result<AskpassServer> {
        let mut token = Zeroizing::new([0u8; 32]);
        fill_random(&mut token[..])?;
        let mut suffix = [0u8; 8];
        fill_random(&mut suffix)?;
        let suffix = hex(&suffix);
        let (listener, endpoint, dir) = listen(base_dir, &suffix)?;
        let inner = Arc::new(Inner {
            token: Zeroizing::new(hex(&token[..])),
            endpoint,
            helper: config.helper,
            prompt_timeout: config.prompt_timeout,
            events,
            registry: Mutex::new(Registry::default()),
        });
        let accepting = inner.clone();
        let listener = tokio::spawn(async move {
            use interprocess::local_socket::traits::tokio::Listener as _;
            loop {
                match listener.accept().await {
                    Ok(conn) => {
                        tokio::spawn(serve(accepting.clone(), conn));
                    }
                    // A failed accept (e.g. out of descriptors) affects that client
                    // only; back off briefly instead of spinning.
                    Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
                }
            }
        });
        Ok(AskpassServer {
            inner,
            listener,
            dir,
        })
    }

    /// The environment for a network invocation of op `op_id` (`StreamOpts.env`): the
    /// helper as `GIT_ASKPASS` and `SSH_ASKPASS`, `SSH_ASKPASS_REQUIRE=force`,
    /// `DISPLAY=:0` when unset (not on Windows; older OpenSSH needs it) and the
    /// `GGIT_ASKPASS_*` connection values.
    pub fn env_for(&self, op_id: &str) -> Vec<(OsString, OsString)> {
        let helper = self.inner.helper.as_os_str();
        let mut env: Vec<(OsString, OsString)> = vec![
            ("GIT_ASKPASS".into(), helper.into()),
            ("SSH_ASKPASS".into(), helper.into()),
            ("SSH_ASKPASS_REQUIRE".into(), "force".into()),
        ];
        if !cfg!(windows) && std::env::var_os("DISPLAY").is_none() {
            env.push(("DISPLAY".into(), ":0".into()));
        }
        env.push((SOCKET_ENV.into(), self.inner.endpoint.clone()));
        env.push((TOKEN_ENV.into(), self.inner.token.as_str().into()));
        env.push((OP_ENV.into(), op_id.into()));
        env
    }

    /// Lets op `op_id` prompt. While one of its prompts is open, `paused` is true.
    pub fn register_op(&self, op_id: &str, repo_id: Option<RepoId>, paused: Arc<AtomicBool>) {
        self.inner.registry().ops.insert(
            op_id.to_string(),
            Op {
                repo_id,
                paused,
                open: 0,
                cancelled: false,
            },
        );
    }

    /// Ends op `op_id`: its open prompts are cancelled and new ones rejected.
    pub fn unregister_op(&self, op_id: &str) {
        let mut registry = self.inner.registry();
        registry.ops.remove(op_id);
        registry.cancel_prompts_of(op_id);
    }

    /// Answers every open prompt of op `op_id` with cancel; its later prompts are
    /// rejected without reaching the UI until the id is registered again.
    pub fn cancel_op(&self, op_id: &str) {
        let mut registry = self.inner.registry();
        if let Some(op) = registry.ops.get_mut(op_id) {
            op.cancelled = true;
        }
        registry.cancel_prompts_of(op_id);
    }

    /// [`cancel_op`](Self::cancel_op) for every op of repository `repo_id` (its tab was
    /// closed).
    pub fn cancel_repo(&self, repo_id: &str) {
        let mut registry = self.inner.registry();
        let ops: Vec<String> = registry
            .ops
            .iter_mut()
            .filter(|(_, op)| op.repo_id.as_deref() == Some(repo_id))
            .map(|(id, op)| {
                op.cancelled = true;
                id.clone()
            })
            .collect();
        for op_id in ops {
            registry.cancel_prompts_of(&op_id);
        }
    }

    /// Op `op_id` is registered (between a run's start and its end). Only the Unix tests,
    /// whose fake `git` is a shell script, use it.
    #[cfg(all(test, unix))]
    pub(crate) fn has_op(&self, op_id: &str) -> bool {
        self.inner.registry().ops.contains_key(op_id)
    }

    /// Stops listening and removes this launch's socket directory (at app exit: Tauri
    /// may never drop its managed state). Dropping the server does the same.
    pub fn shutdown(&self) {
        self.listener.abort();
        #[cfg(unix)]
        if let Some(dir) = &self.dir {
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    /// Answers prompt `request_id`: `Some` is the typed answer, `None` cancels. Returns
    /// whether the prompt was still open (it may have timed out or been cancelled).
    pub fn answer(&self, request_id: &str, answer: Option<String>) -> bool {
        let answer = answer.map(Zeroizing::new);
        let pending = self.inner.registry().pending.remove(request_id);
        match pending {
            Some(p) => {
                let _ = p.reply.send(answer);
                true
            }
            None => false,
        }
    }
}

impl Drop for AskpassServer {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn fill_random(buf: &mut [u8]) -> io::Result<()> {
    getrandom::fill(buf).map_err(|e| io::Error::other(format!("no system randomness: {e}")))
}

fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    bytes
        .iter()
        .fold(String::with_capacity(bytes.len() * 2), |mut s, b| {
            let _ = write!(s, "{b:02x}");
            s
        })
}

/// Whether `given` is the launch's token, in time independent of where they differ.
fn token_matches(expected: &str, given: &str) -> bool {
    bool::from(expected.as_bytes().ct_eq(given.as_bytes()))
}

type TokioListener = interprocess::local_socket::tokio::Listener;
type TokioStream = interprocess::local_socket::tokio::Stream;

#[cfg(unix)]
fn listen(base_dir: &Path, suffix: &str) -> io::Result<(TokioListener, OsString, Option<PathBuf>)> {
    use interprocess::local_socket::{GenericFilePath, ListenerOptions, ToFsName};
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    std::fs::create_dir_all(base_dir)?;
    sweep_stale(base_dir, STALE_MIN_AGE);
    let dir = base_dir.join(format!("{SOCKET_DIR_PREFIX}{suffix}"));
    std::fs::DirBuilder::new().mode(0o700).create(&dir)?;
    // The umask can only clear bits, but make the mode exact regardless.
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))?;
    let socket = dir.join("sock");
    let created = socket
        .as_path()
        .to_fs_name::<GenericFilePath>()
        .and_then(|name| ListenerOptions::new().name(name).create_tokio());
    match created {
        Ok(listener) => Ok((listener, socket.into_os_string(), Some(dir))),
        Err(e) => {
            let _ = std::fs::remove_dir_all(&dir);
            Err(e)
        }
    }
}

#[cfg(windows)]
fn listen(
    _base_dir: &Path,
    suffix: &str,
) -> io::Result<(TokioListener, OsString, Option<PathBuf>)> {
    use interprocess::local_socket::{GenericNamespaced, ListenerOptions, ToNsName};
    let pipe = OsString::from(format!("ggit-askpass-{suffix}"));
    let name = pipe.as_os_str().to_ns_name::<GenericNamespaced>()?;
    let listener = ListenerOptions::new().name(name).create_tokio()?;
    Ok((listener, pipe, None))
}

/// A socket directory's name: `askpass-` and exactly 16 lowercase hex digits.
#[cfg(unix)]
fn is_socket_dir_name(name: &OsStr) -> bool {
    name.to_str()
        .and_then(|n| n.strip_prefix(SOCKET_DIR_PREFIX))
        .is_some_and(|hex| {
            hex.len() == 16 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        })
}

/// Removes socket directories left by earlier launches that exited without cleaning up.
/// Only a real directory (not a symlink) with a socket directory's exact name, a `sock`
/// entry, at least `min_age` old (by its last change, i.e. when its socket was made) and
/// whose socket no longer accepts connections is removed. A live launch's socket
/// accepts; a launch still creating its directory has no `sock` yet, or a young one.
#[cfg(unix)]
fn sweep_stale(base_dir: &Path, min_age: Duration) {
    let Ok(entries) = std::fs::read_dir(base_dir) else {
        return;
    };
    for entry in entries.flatten() {
        // `file_type` does not follow symlinks.
        let is_dir = entry.file_type().is_ok_and(|t| t.is_dir());
        if !is_dir || !is_socket_dir_name(&entry.file_name()) {
            continue;
        }
        let dir = entry.path();
        let sock = dir.join("sock");
        if sock.symlink_metadata().is_err() {
            continue;
        }
        let old_enough = entry
            .metadata()
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age >= min_age);
        if old_enough && std::os::unix::net::UnixStream::connect(&sock).is_err() {
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}

/// Serves one connection: one request line in, one reply line out.
async fn serve(inner: Arc<Inner>, conn: TokioStream) {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    let mut line = Vec::new();
    let mut reader = BufReader::new((&conn).take(MAX_MESSAGE as u64));
    let read = reader.read_until(b'\n', &mut line);
    let answer = match tokio::time::timeout(REQUEST_READ_TIMEOUT, read).await {
        Ok(Ok(_)) => match serde_json::from_slice::<IncomingRequest>(trim_newline(&line)) {
            Ok(request) => ask(&inner, request).await,
            Err(_) => None,
        },
        _ => None,
    };
    let reply = encode_reply(answer.as_ref().map(|a| a.as_str()));
    let _ = (&conn).write_all(&reply).await;
}

fn trim_newline(line: &[u8]) -> &[u8] {
    line.strip_suffix(b"\n").unwrap_or(line)
}

/// The reply line, in a buffer sized up front so the answer is never copied into a
/// reallocation that would escape zeroizing.
fn encode_reply(answer: Option<&str>) -> Zeroizing<Vec<u8>> {
    // JSON escapes a byte as at most six (`\u001f`).
    let capacity = answer.map_or(0, |a| a.len() * 6) + 32;
    let mut out = Zeroizing::new(Vec::with_capacity(capacity));
    let reply = Reply {
        ok: answer.is_some(),
        answer,
    };
    if serde_json::to_writer(&mut *out, &reply).is_err() {
        out.clear();
        out.extend_from_slice(br#"{"ok":false,"answer":null}"#);
    }
    out.push(b'\n');
    out
}

/// Checks the request, emits the prompt and waits for its answer. `None` for a
/// rejected request (wrong token, unknown or cancelled op), a cancel or a timeout.
async fn ask(inner: &Arc<Inner>, request: IncomingRequest) -> Option<Zeroizing<String>> {
    if !token_matches(&inner.token, &request.token) {
        return None;
    }
    let request_id = uuid::Uuid::new_v4().to_string();
    let (tx, rx) = oneshot::channel();
    let (repo_id, paused) = {
        let mut registry = inner.registry();
        let op = registry
            .ops
            .get_mut(&request.op_id)
            .filter(|op| !op.cancelled)?;
        op.open += 1;
        op.paused.store(true, Ordering::SeqCst);
        let found = (op.repo_id.clone(), op.paused.clone());
        registry.pending.insert(
            request_id.clone(),
            Pending {
                op_id: request.op_id.clone(),
                reply: tx,
            },
        );
        found
    };
    let _open = OpenPrompt {
        inner,
        request_id: &request_id,
        op_id: &request.op_id,
        paused,
    };
    inner.events.askpass_prompt(&AskpassPrompt {
        request_id: request_id.clone(),
        op_id: request.op_id.clone(),
        repo_id,
        kind: prompt_kind(&request.prompt),
        prompt: request.prompt.clone(),
    });
    match tokio::time::timeout(inner.prompt_timeout, rx).await {
        Ok(Ok(answer)) => answer,
        _ => None,
    }
}

/// Closes a prompt however `ask` ends (answer, cancel, timeout, dropped connection):
/// forgets it and unpauses its op once no other prompt of the op is open.
struct OpenPrompt<'a> {
    inner: &'a Inner,
    request_id: &'a str,
    op_id: &'a str,
    paused: Arc<AtomicBool>,
}

impl Drop for OpenPrompt<'_> {
    fn drop(&mut self) {
        let mut registry = self.inner.registry();
        registry.pending.remove(self.request_id);
        match registry.ops.get_mut(self.op_id) {
            Some(op) => {
                op.open = op.open.saturating_sub(1);
                if op.open == 0 {
                    op.paused.store(false, Ordering::SeqCst);
                }
            }
            None => self.paused.store(false, Ordering::SeqCst),
        }
    }
}

/// Helper mode. When `GGIT_ASKPASS_SOCKET` is set, the binary is git's or ssh's
/// askpass program: it sends the prompt (argv[1]) to the running app and returns the
/// exit code to end with; `None` means a normal app launch. Runs before anything
/// Tauri-related and touches nothing of it.
pub fn run_helper_if_requested() -> Option<i32> {
    let socket = std::env::var_os(SOCKET_ENV)?;
    Some(match helper(&socket) {
        Ok(true) => 0,
        // Cancelled or rejected: git reports that itself.
        Ok(false) => 1,
        Err(_) => {
            eprintln!("{HELPER_FAILURE}");
            1
        }
    })
}

/// Asks the app; `Ok(true)` once the answer is on stdout, `Ok(false)` when there is
/// none. Errors never carry the token or the answer.
fn helper(socket: &OsStr) -> io::Result<bool> {
    use interprocess::local_socket::traits::Stream as _;
    use std::io::{Read, Write};
    let missing = || io::Error::new(io::ErrorKind::InvalidInput, "incomplete environment");
    let token = Zeroizing::new(std::env::var(TOKEN_ENV).map_err(|_| missing())?);
    let op_id = std::env::var(OP_ENV).map_err(|_| missing())?;
    let prompt = std::env::args_os()
        .nth(1)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();

    let conn = interprocess::local_socket::Stream::connect(helper_name(socket)?)?;
    let mut request = Zeroizing::new(serde_json::to_vec(&Request {
        token: &token,
        op_id: &op_id,
        prompt: &prompt,
    })?);
    request.push(b'\n');
    (&conn).write_all(&request)?;

    // The server closes the connection after its reply. Sized up front, so the answer
    // is never copied into a reallocation that would escape zeroizing.
    let mut reply = Zeroizing::new(Vec::with_capacity(MAX_MESSAGE));
    (&conn).take(MAX_MESSAGE as u64).read_to_end(&mut reply)?;
    let parsed: IncomingReply = serde_json::from_slice(trim_newline(&reply))?;
    let answer = match (parsed.ok, parsed.answer) {
        (true, Some(answer)) => Zeroizing::new(answer),
        _ => return Ok(false),
    };
    let mut out = Zeroizing::new(Vec::with_capacity(answer.len() + 1));
    out.extend_from_slice(answer.as_bytes());
    out.push(b'\n');
    let mut stdout = io::stdout().lock();
    stdout.write_all(&out)?;
    stdout.flush()?;
    Ok(true)
}

#[cfg(unix)]
fn helper_name(socket: &OsStr) -> io::Result<interprocess::local_socket::Name<'_>> {
    use interprocess::local_socket::{GenericFilePath, ToFsName};
    Path::new(socket).to_fs_name::<GenericFilePath>()
}

#[cfg(windows)]
fn helper_name(socket: &OsStr) -> io::Result<interprocess::local_socket::Name<'_>> {
    use interprocess::local_socket::{GenericNamespaced, ToNsName};
    socket.to_ns_name::<GenericNamespaced>()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn token_comparison_needs_every_byte_and_the_length() {
        let token = "ab".repeat(32);
        assert!(token_matches(&token, &token.clone()));
        let mut last_off = token.clone();
        last_off.replace_range(63.., "c");
        assert!(!token_matches(&token, &last_off));
        let mut first_off = token.clone();
        first_off.replace_range(..1, "c");
        assert!(!token_matches(&token, &first_off));
        assert!(!token_matches(&token, &token[..63]));
        assert!(!token_matches(&token, &format!("{token}a")));
        assert!(!token_matches(&token, ""));
    }

    #[test]
    fn hex_is_lowercase_and_two_digits_a_byte() {
        assert_eq!(hex(&[0x00, 0x0f, 0xa0, 0xff]), "000fa0ff");
    }

    #[test]
    fn replies_round_trip_and_cancel_has_no_answer() {
        let ok = encode_reply(Some("s3\"cr\u{1}et"));
        assert!(ok.ends_with(b"\n"));
        let parsed: IncomingReply = serde_json::from_slice(trim_newline(&ok)).unwrap();
        assert!(parsed.ok);
        assert_eq!(parsed.answer.as_deref(), Some("s3\"cr\u{1}et"));
        let cancel = encode_reply(None);
        assert_eq!(&cancel[..], b"{\"ok\":false,\"answer\":null}\n");
        let parsed: IncomingReply = serde_json::from_slice(trim_newline(&cancel)).unwrap();
        assert!(!parsed.ok && parsed.answer.is_none());
    }

    #[cfg(unix)]
    mod sweep {
        use super::super::*;
        use std::time::Duration;

        const HEX16: &str = "0123456789abcdef";

        /// `base/<name>` with a regular file as its `sock` (a dead socket: connecting
        /// fails), unless `sock` is false.
        fn socket_dir(base: &Path, name: &str, sock: bool) -> PathBuf {
            let dir = base.join(name);
            std::fs::create_dir(&dir).unwrap();
            if sock {
                std::fs::write(dir.join("sock"), "").unwrap();
            }
            dir
        }

        #[test]
        fn removes_only_real_dirs_named_askpass_and_16_lowercase_hex() {
            let base = tempfile::tempdir().unwrap();
            let stale = socket_dir(base.path(), &format!("askpass-{HEX16}"), true);
            // Distinct digits each: the test may run on a case-insensitive filesystem.
            let kept: Vec<PathBuf> = [
                "askpass-ABCDEF0123456789".to_string(),
                format!("askpass-{HEX16}0"),
                "askpass-0123456789abcde".to_string(),
                "askpass-0123456789abcdeg".to_string(),
                "Askpass-2222222222222222".to_string(),
                format!("x-askpass-{HEX16}"),
                "unrelated".to_string(),
            ]
            .iter()
            .map(|name| socket_dir(base.path(), name, true))
            .collect();
            // A symlink with a matching name, to a dead socket dir elsewhere.
            let elsewhere = tempfile::tempdir().unwrap();
            let target = socket_dir(elsewhere.path(), "target", true);
            let link = base.path().join("askpass-1111111111111111");
            std::os::unix::fs::symlink(&target, &link).unwrap();

            sweep_stale(base.path(), Duration::ZERO);

            assert!(!stale.exists(), "the stale socket dir is removed");
            for dir in kept {
                assert!(dir.join("sock").exists(), "{dir:?} was touched");
            }
            assert!(link.symlink_metadata().is_ok(), "the symlink stays");
            assert!(target.join("sock").exists(), "the link's target stays");
        }

        #[test]
        fn skips_dirs_without_a_socket_or_younger_than_the_minimum_age() {
            let base = tempfile::tempdir().unwrap();
            // A launch that created its dir but not yet its socket.
            let creating = socket_dir(base.path(), "askpass-00000000000000aa", false);
            sweep_stale(base.path(), Duration::ZERO);
            assert!(creating.exists());

            // A dead socket only just created: a concurrent launch may be binding it.
            let young = socket_dir(base.path(), "askpass-00000000000000bb", true);
            sweep_stale(base.path(), STALE_MIN_AGE);
            assert!(young.join("sock").exists());
            sweep_stale(base.path(), Duration::ZERO);
            assert!(!young.exists());
        }

        #[tokio::test]
        async fn a_live_socket_is_kept_and_shutdown_removes_this_launchs_dir() {
            struct Silent;
            impl AskpassEvents for Silent {
                fn askpass_prompt(&self, _: &AskpassPrompt) {}
            }
            let base = tempfile::tempdir().unwrap();
            let config = || AskpassConfig {
                helper: PathBuf::from("/bin/false"),
                prompt_timeout: Duration::from_secs(1),
            };
            let live = AskpassServer::start(base.path(), Arc::new(Silent), config()).unwrap();
            let dir = live.dir.clone().unwrap();
            sweep_stale(base.path(), Duration::ZERO);
            assert!(dir.join("sock").exists(), "a live launch's socket is kept");
            live.shutdown();
            assert!(!dir.exists(), "shutdown removes the socket dir");
            // Idempotent with the drop that follows.
            drop(live);
        }
    }

    #[test]
    fn requests_with_escapes_parse() {
        let line = serde_json::to_vec(&Request {
            token: "t",
            op_id: "op",
            prompt: "The authenticity of host…\nAre you sure (yes/no)? ",
        })
        .unwrap();
        let parsed: IncomingRequest = serde_json::from_slice(&line).unwrap();
        assert_eq!(parsed.token, "t");
        assert_eq!(parsed.op_id, "op");
        assert_eq!(prompt_kind(&parsed.prompt), AskpassKind::Confirm);
    }
}
