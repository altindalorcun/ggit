//! The Practice Repository: a throwaway project and bare remote the Tutorial's
//! Missions run on, and the facts the Tutorial reads to decide a Mission is done.
//!
//! Layout: `<root>/<uuid v4>/{.ggit-practice, project/hello.txt, remote.git}`. The
//! user turns `project/` into a repository themselves (Mission 1); only `remote.git`
//! is made here, through the Command Log's `GitCli`. Facts are read with gix only.

use crate::cli::GitCli;
use crate::refs::{check_ref_name, count_exclusive, RefKind};
use crate::repo::{operation, RepoError, RepoOperation};
use gix::bstr::ByteSlice;
use gix::ObjectId;
use serde::Serialize;
use std::path::Path;
use ts_rs::TS;

pub const PRACTICE_MARKER: &str = ".ggit-practice";
pub const SEED_FILE: &str = "hello.txt";
pub const SEED_TEXT: &str = "Hello from ggit!\nThis file lives in your Practice Repository.\n";

const PROJECT_DIR: &str = "project";
const REMOTE_DIR: &str = "remote.git";
/// Ahead/behind counts are reported up to this many commits.
const AHEAD_BEHIND_CAP: u32 = 1_000;

/// A freshly created Practice Repository; both paths are canonical and absolute.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PracticeRepository {
    pub id: String,
    pub project_dir: String,
    pub remote_dir: String,
}

/// HEAD of the practice project. `branch` is the branch HEAD names, also while it is
/// unborn (no commits yet); `None` when detached.
#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PracticeHead {
    pub branch: Option<String>,
    pub oid: Option<String>,
    pub parents: Vec<String>,
    pub subject: Option<String>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PracticeBranch {
    pub name: String,
    pub oid: String,
}

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct FeatureVsBase {
    /// Commits on the feature branch not on base (capped at 1,000).
    pub ahead: u32,
    /// Commits on base not on the feature branch (capped at 1,000).
    pub behind: u32,
    /// Base already contains the feature branch's tip.
    pub base_contains_feature: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct PracticeFacts {
    /// The project directory is present.
    pub exists: bool,
    pub is_repository: bool,
    /// `hello.txt` differs from [`SEED_TEXT`]; an absent file counts as changed.
    pub seed_changed: bool,
    /// The index has `hello.txt` and its blob differs from HEAD's (or there is no HEAD).
    pub seed_staged: bool,
    pub head: PracticeHead,
    /// Local branches, by name.
    pub branches: Vec<PracticeBranch>,
    pub operation: RepoOperation,
    pub conflicted: Vec<String>,
    /// `None` unless both `feature` and `base` name existing branches.
    pub feature_vs_base: Option<FeatureVsBase>,
    /// Name of a remote whose URL resolves to the practice remote directory.
    pub remote_configured: Option<String>,
    /// The practice remote's `refs/heads/<base>`, read from the bare repository.
    pub remote_base_oid: Option<String>,
}

fn io_err(e: impl std::fmt::Display) -> RepoError {
    RepoError::Git(e.to_string())
}

/// `id` is a lowercase hyphenated UUID v4
/// (`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`).
fn is_practice_id(id: &str) -> bool {
    let b = id.as_bytes();
    b.len() == 36
        && b.iter().enumerate().all(|(i, &c)| match i {
            8 | 13 | 18 | 23 => c == b'-',
            14 => c == b'4',
            19 => matches!(c, b'8' | b'9' | b'a' | b'b'),
            _ => matches!(c, b'0'..=b'9' | b'a'..=b'f'),
        })
}

fn invalid_id(id: &str) -> RepoError {
    RepoError::InvalidPath(format!("not a practice repository id: {id}"))
}

/// Creates a Practice Repository under `root` (made if absent). A failure removes the
/// partly created directory.
pub async fn create_practice(root: &Path, git: &GitCli) -> Result<PracticeRepository, RepoError> {
    std::fs::create_dir_all(root).map_err(io_err)?;
    // `dunce`: on Windows std returns a `\\?\` path, which git's mkdir rejects and
    // which would reach the UI (and the remote URL) verbatim.
    let root = dunce::canonicalize(root).map_err(io_err)?;
    let id = uuid::Uuid::new_v4().hyphenated().to_string();
    let dir = root.join(&id);
    std::fs::create_dir(&dir).map_err(io_err)?;
    match build(&dir, &id, git).await {
        Ok(p) => Ok(p),
        Err(e) => {
            let _ = std::fs::remove_dir_all(&dir);
            Err(e)
        }
    }
}

async fn build(dir: &Path, id: &str, git: &GitCli) -> Result<PracticeRepository, RepoError> {
    std::fs::write(dir.join(PRACTICE_MARKER), b"").map_err(io_err)?;
    let project = dir.join(PROJECT_DIR);
    std::fs::create_dir(&project).map_err(io_err)?;
    std::fs::write(project.join(SEED_FILE), SEED_TEXT).map_err(io_err)?;
    let remote = dir.join(REMOTE_DIR);
    let remote_arg = remote.to_string_lossy().into_owned();
    let out = git
        .run(dir, &["init", "--bare", "--", &remote_arg])
        .await
        .map_err(io_err)?;
    if out.exit_code != 0 {
        return Err(RepoError::Git(out.stderr.trim().to_string()));
    }
    Ok(PracticeRepository {
        id: id.to_string(),
        project_dir: dunce::canonicalize(&project)
            .map_err(io_err)?
            .to_string_lossy()
            .into_owned(),
        remote_dir: dunce::canonicalize(&remote)
            .map_err(io_err)?
            .to_string_lossy()
            .into_owned(),
    })
}

/// Removes `root/<id>`. Only a real (not symlinked) directory directly under the
/// canonical `root` that holds the marker is ever deleted; anything else is
/// `InvalidPath`. A missing one is `Ok`.
pub fn remove_practice(root: &Path, id: &str) -> Result<(), RepoError> {
    if !is_practice_id(id) {
        return Err(invalid_id(id));
    }
    let dir = root.join(id);
    match std::fs::symlink_metadata(&dir) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(io_err(e)),
        Ok(m) if m.file_type().is_symlink() || !m.is_dir() => {
            return Err(RepoError::InvalidPath(format!(
                "{id} is not a practice folder"
            )))
        }
        Ok(_) => {}
    }
    let canonical = std::fs::canonicalize(&dir).map_err(io_err)?;
    let canonical_root = std::fs::canonicalize(root).map_err(io_err)?;
    if canonical.parent() != Some(canonical_root.as_path()) {
        return Err(RepoError::InvalidPath(format!(
            "{id} is outside the practice root"
        )));
    }
    match std::fs::symlink_metadata(canonical.join(PRACTICE_MARKER)) {
        Ok(m) if m.is_file() => {}
        _ => {
            return Err(RepoError::InvalidPath(format!(
                "{id} has no practice marker"
            )))
        }
    }
    std::fs::remove_dir_all(&canonical).map_err(io_err)
}

fn no_facts() -> PracticeFacts {
    PracticeFacts {
        exists: false,
        is_repository: false,
        seed_changed: false,
        seed_staged: false,
        head: PracticeHead::default(),
        branches: Vec::new(),
        operation: RepoOperation::None,
        conflicted: Vec::new(),
        feature_vs_base: None,
        remote_configured: None,
        remote_base_oid: None,
    }
}

/// What the Tutorial can see of the practice project, read with gix (no git process).
/// A missing practice folder is `exists: false`, never an error; a malformed `id` is
/// `InvalidPath`. `base` and `feature` are branch short names; invalid or nonexistent
/// ones are treated as absent.
pub fn practice_facts(
    root: &Path,
    id: &str,
    base: Option<&str>,
    feature: Option<&str>,
) -> Result<PracticeFacts, RepoError> {
    if !is_practice_id(id) {
        return Err(invalid_id(id));
    }
    let dir = root.join(id);
    if std::fs::symlink_metadata(&dir).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(RepoError::InvalidPath(format!(
            "{id} is not a practice folder"
        )));
    }
    let project = dir.join(PROJECT_DIR);
    if !project.is_dir() {
        return Ok(no_facts());
    }
    let valid = |name: Option<&str>| {
        name.filter(|n| check_ref_name(RefKind::Branch, n).is_ok())
            .map(str::to_string)
    };
    let (base, feature) = (valid(base), valid(feature));

    let mut facts = PracticeFacts {
        exists: true,
        seed_changed: std::fs::read(project.join(SEED_FILE))
            .map_or(true, |bytes| bytes != SEED_TEXT.as_bytes()),
        ..no_facts()
    };
    // `open` does not discover upward: a project that is not a repository itself must
    // not pick up an enclosing one.
    if let Ok(repo) = gix::open(&project) {
        facts.is_repository = true;
        read_project(
            &repo,
            &project,
            &dir.join(REMOTE_DIR),
            base.as_deref(),
            feature.as_deref(),
            &mut facts,
        );
    }
    if let Some(base) = &base {
        facts.remote_base_oid = remote_branch_oid(&dir.join(REMOTE_DIR), base);
    }
    Ok(facts)
}

/// Fills in what the project repository says. A part that cannot be read keeps its
/// default: a half-broken repository must not stop the Tutorial from showing a hint.
fn read_project(
    repo: &gix::Repository,
    project: &Path,
    remote_dir: &Path,
    base: Option<&str>,
    feature: Option<&str>,
    facts: &mut PracticeFacts,
) {
    facts.operation = operation(repo);
    let head_commit = read_head(repo, &mut facts.head);
    facts.branches = local_branches(repo);
    facts.conflicted = conflicted_paths(repo);
    facts.seed_staged = seed_staged(repo, head_commit);
    let tip = |name: &str| facts.branches.iter().find(|b| b.name == name);
    if let (Some(b), Some(f)) = (base.and_then(tip), feature.and_then(tip)) {
        facts.feature_vs_base = feature_vs_base(repo, &b.oid, &f.oid);
    }
    facts.remote_configured = configured_remote(repo, project, remote_dir);
}

fn read_head<'r>(repo: &'r gix::Repository, out: &mut PracticeHead) -> Option<gix::Commit<'r>> {
    let mut head = repo.head().ok()?;
    out.branch = head.referent_name().map(|n| n.shorten().to_string());
    let id = head.try_peel_to_id().ok()??;
    let commit = repo.find_commit(id.detach()).ok()?;
    out.oid = Some(id.to_string());
    out.parents = commit.parent_ids().map(|p| p.to_string()).collect();
    out.subject = commit.message_raw().ok().map(|m| {
        m.lines()
            .next()
            .unwrap_or_default()
            .to_str_lossy()
            .into_owned()
    });
    Some(commit)
}

fn local_branches(repo: &gix::Repository) -> Vec<PracticeBranch> {
    let mut out = Vec::new();
    let Ok(platform) = repo.references() else {
        return out;
    };
    let Ok(iter) = platform.local_branches() else {
        return out;
    };
    for reference in iter.flatten() {
        let name = reference.name().shorten().to_string();
        if let Ok(id) = reference.clone().into_fully_peeled_id() {
            out.push(PracticeBranch {
                name,
                oid: id.to_string(),
            });
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

fn conflicted_paths(repo: &gix::Repository) -> Vec<String> {
    let Ok(index) = repo.index_or_empty() else {
        return Vec::new();
    };
    let mut paths: Vec<String> = index
        .entries()
        .iter()
        .filter(|e| e.flags.stage() != gix::index::entry::Stage::Unconflicted)
        .map(|e| e.path(&index).to_str_lossy().into_owned())
        .collect();
    paths.sort();
    paths.dedup();
    paths
}

fn seed_staged(repo: &gix::Repository, head: Option<gix::Commit<'_>>) -> bool {
    let Ok(index) = repo.index_or_empty() else {
        return false;
    };
    let Some(staged) =
        index.entry_by_path_and_stage(SEED_FILE.into(), gix::index::entry::Stage::Unconflicted)
    else {
        return false;
    };
    let in_head = head
        .and_then(|c| c.tree().ok())
        .and_then(|t| t.lookup_entry_by_path(SEED_FILE).ok().flatten())
        .map(|e| e.object_id());
    in_head != Some(staged.id)
}

fn feature_vs_base(repo: &gix::Repository, base: &str, feature: &str) -> Option<FeatureVsBase> {
    let base = ObjectId::from_hex(base.as_bytes()).ok()?;
    let feature = ObjectId::from_hex(feature.as_bytes()).ok()?;
    let ahead = count_exclusive(repo, feature, [base]).ok()?;
    let behind = count_exclusive(repo, base, [feature]).ok()?;
    Some(FeatureVsBase {
        ahead: ahead.min(AHEAD_BEHIND_CAP),
        behind: behind.min(AHEAD_BEHIND_CAP),
        // Exact: the walk of an uncapped-to-zero side is empty.
        base_contains_feature: ahead == 0,
    })
}

/// The remote whose fetch URL (a path or `file://` URL) resolves to `remote_dir`. Both
/// sides are canonicalized, so `/var` and `/private/var` spellings agree.
fn configured_remote(repo: &gix::Repository, project: &Path, remote_dir: &Path) -> Option<String> {
    let want = std::fs::canonicalize(remote_dir).ok()?;
    for name in repo.remote_names() {
        let Ok(remote) = repo.find_remote(name.as_bstr()) else {
            continue;
        };
        let Some(url) = remote.url(gix::remote::Direction::Fetch) else {
            continue;
        };
        if url.scheme != gix::url::Scheme::File {
            continue;
        }
        let Ok(path) = gix::path::from_bstr(url.path.as_bstr()) else {
            continue;
        };
        let path = project.join(path); // an absolute path replaces the base
        if std::fs::canonicalize(path).is_ok_and(|p| p == want) {
            return Some(name.to_string());
        }
    }
    None
}

fn remote_branch_oid(remote_dir: &Path, base: &str) -> Option<String> {
    let repo = gix::open(remote_dir).ok()?;
    let reference = repo
        .try_find_reference(format!("refs/heads/{base}").as_str())
        .ok()??;
    Some(reference.into_fully_peeled_id().ok()?.to_string())
}
