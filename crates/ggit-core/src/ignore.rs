//! Which working-tree paths git ignores (reads via gitoxide), so a filesystem watcher
//! can skip build output and other ignored trees.

use crate::repo::{Repo, RepoError};
use std::collections::{BTreeSet, HashMap};
use std::path::{Component, Path, PathBuf};

/// The repository's exclude rules (`.gitignore` files, `.git/info/exclude`,
/// `core.excludesFile`) and its index as of [`IgnoreMatcher::new`]. Directory decisions
/// are memoized; build a new matcher when any of those inputs change.
pub struct IgnoreMatcher {
    root: PathBuf,
    repo: gix::Repository,
    index: gix::worktree::Index,
    stack: gix::worktree::Stack,
    /// Whether a directory's own path matches an exclude pattern.
    dirs: HashMap<PathBuf, bool>,
}

impl IgnoreMatcher {
    /// Fails for a bare repository or unreadable configuration or index.
    pub fn new(repo: &Repo) -> Result<IgnoreMatcher, RepoError> {
        let git = |e: &dyn std::fmt::Display| RepoError::Git(e.to_string());
        let g = repo.gix();
        if g.is_bare() {
            return Err(RepoError::Bare(repo.id()));
        }
        let index = g.index_or_empty().map_err(|e| git(&e))?;
        let stack = g
            .excludes(
                &index,
                None,
                gix::worktree::stack::state::ignore::Source::WorktreeThenIdMappingIfNotSkipped,
            )
            .map_err(|e| git(&e))?
            .detach();
        Ok(IgnoreMatcher {
            root: PathBuf::from(repo.id()),
            repo: g,
            index,
            stack,
            dirs: HashMap::new(),
        })
    }

    /// Whether a change at the repo-relative `rel` can be skipped: `rel` or one of its
    /// ancestor directories is excluded, and `rel` is not tracked (no index entry at it
    /// or below it; tracked-but-ignored files still count). A deleted path is decided by
    /// its ancestors and its own name as a file.
    pub fn is_ignored(&mut self, rel: &Path) -> bool {
        let root = self.root.clone();
        self.decide(rel, || root.join(rel).is_dir())
    }

    /// Like [`is_ignored`](Self::is_ignored) for a path known to be a directory, without
    /// touching the filesystem: whether a watcher can leave `rel` and everything below
    /// it unwatched (an excluded directory that holds tracked files is not ignored).
    pub fn is_ignored_dir(&mut self, rel: &Path) -> bool {
        self.decide(rel, || true)
    }

    fn decide(&mut self, rel: &Path, is_dir: impl FnOnce() -> bool) -> bool {
        let names: Vec<&std::ffi::OsStr> = rel
            .components()
            .filter_map(|c| match c {
                Component::Normal(n) => Some(n),
                _ => None,
            })
            .collect();
        let Some((_, parents)) = names.split_last() else {
            return false;
        };
        if self.is_tracked(rel) {
            return false;
        }
        let mut dir = PathBuf::new();
        for name in parents {
            dir.push(name);
            if self.dir_excluded(&dir) {
                return true;
            }
        }
        if is_dir() {
            self.dir_excluded(rel)
        } else {
            self.excluded(rel, gix::index::entry::Mode::FILE)
        }
    }

    /// The directories holding tracked entries at any depth, plus gitlinks (submodules)
    /// themselves, root-relative and without the root: the directories whose
    /// [`is_ignored_dir`](Self::is_ignored_dir) answer depends on the index. From the
    /// index snapshot only (no filesystem access).
    pub fn tracked_dirs(&self) -> BTreeSet<PathBuf> {
        let mut out = BTreeSet::new();
        for entry in self.index.entries() {
            let Ok(path) = gix::path::from_bstr(entry.path(&self.index)) else {
                continue;
            };
            let mut dir = if entry.mode == gix::index::entry::Mode::COMMIT {
                Some(path.as_ref())
            } else {
                path.parent()
            };
            while let Some(d) = dir.filter(|d| !d.as_os_str().is_empty()) {
                // Its ancestors are in already.
                if !out.insert(d.to_path_buf()) {
                    break;
                }
                dir = d.parent();
            }
        }
        out
    }

    /// A path that is not valid for git counts as tracked, so its event is kept.
    fn is_tracked(&self, rel: &Path) -> bool {
        let Ok(path) = gix::path::into_bstr(rel) else {
            return true;
        };
        let path = gix::path::to_unix_separators_on_windows(path);
        if self.index.entry_by_path(path.as_ref()).is_some() {
            return true;
        }
        let mut prefix = path.into_owned();
        prefix.push(b'/');
        self.index
            .prefixed_entries(prefix.as_ref())
            .is_some_and(|e| !e.is_empty())
    }

    fn dir_excluded(&mut self, dir: &Path) -> bool {
        if let Some(&hit) = self.dirs.get(dir) {
            return hit;
        }
        let hit = self.excluded(dir, gix::index::entry::Mode::DIR);
        self.dirs.insert(dir.to_path_buf(), hit);
        hit
    }

    /// Whether `rel` itself matches an exclude pattern. An unreadable `.gitignore` on
    /// the way counts as "not excluded", so the event is kept.
    fn excluded(&mut self, rel: &Path, mode: gix::index::entry::Mode) -> bool {
        self.stack
            .at_path(rel, Some(mode), &self.repo.objects)
            .is_ok_and(|p| p.is_excluded())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TestRepo;

    fn write(t: &TestRepo, rel: &str, content: &str) {
        let p = t.path().join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, content).unwrap();
    }

    fn matcher(t: &TestRepo) -> IgnoreMatcher {
        IgnoreMatcher::new(&crate::repo::open(t.path()).unwrap()).unwrap()
    }

    #[test]
    fn ignored_trees_and_files_are_skipped_tracked_ones_are_not() {
        let t = TestRepo::new();
        t.commit(".gitignore", "target/\n*.o\nbuild\n!keep.o\n", "ignore");
        // A tracked file inside an ignored directory.
        write(&t, "build/tracked.txt", "t");
        t.git(&["add", "-f", "build/tracked.txt"]);
        write(&t, "target/debug/app", "x");
        write(&t, "src/a.o", "x");
        write(&t, "src/keep.o", "x");
        write(&t, "src/main.rs", "x");
        write(&t, "build/new.txt", "x");
        let mut m = matcher(&t);
        let ignored = |m: &mut IgnoreMatcher, p: &str| m.is_ignored(Path::new(p));

        assert!(ignored(&mut m, "target"));
        assert!(ignored(&mut m, "target/debug/app"));
        assert!(ignored(&mut m, "target/debug/deleted.rlib"));
        assert!(ignored(&mut m, "src/a.o"));
        assert!(ignored(&mut m, "build/new.txt"));
        assert!(!ignored(&mut m, "build/tracked.txt"));
        // The directory holds a tracked file, so changes to it count.
        assert!(!ignored(&mut m, "build"));
        assert!(!ignored(&mut m, "src/keep.o"));
        assert!(!ignored(&mut m, "src/main.rs"));
        assert!(!ignored(&mut m, "src"));
        assert!(!ignored(&mut m, ".gitignore"));
        assert!(!ignored(&mut m, "new-untracked.txt"));
        assert!(!ignored(&mut m, ""));
    }

    #[test]
    fn nested_gitignore_and_info_exclude_apply() {
        let t = TestRepo::new();
        t.commit("pkg/.gitignore", "dist/\n", "nested");
        write(&t, ".git/info/exclude", "*.log\n");
        write(&t, "pkg/dist/x.js", "x");
        write(&t, "dist/y.js", "x");
        let mut m = matcher(&t);
        assert!(m.is_ignored(Path::new("pkg/dist/x.js")));
        assert!(m.is_ignored(Path::new("a/b/debug.log")));
        assert!(!m.is_ignored(Path::new("dist/y.js")));
    }

    #[test]
    fn directories_are_decided_without_the_filesystem() {
        let t = TestRepo::new();
        t.commit(".gitignore", "target/\nnode_modules\n", "ignore");
        write(&t, "vendor/target/keep.txt", "k");
        t.git(&["add", "-f", "vendor/target/keep.txt"]);
        let mut m = matcher(&t);
        // None of these exist; `target/` only matches directories.
        assert!(m.is_ignored_dir(Path::new("a/target")));
        assert!(!m.is_ignored(Path::new("a/target")));
        assert!(m.is_ignored_dir(Path::new("node_modules/x/y")));
        assert!(!m.is_ignored_dir(Path::new("src")));
        // An excluded directory holding a tracked file is not ignored.
        assert!(!m.is_ignored_dir(Path::new("vendor/target")));
        assert!(!m.is_ignored_dir(Path::new("vendor")));
        assert!(m.is_ignored_dir(Path::new("vendor/target/other")));
    }

    #[test]
    fn tracked_dirs_are_the_directories_above_tracked_entries_and_gitlinks() {
        let t = TestRepo::new();
        t.commit("top.txt", "t", "top");
        t.commit("a/b/c.txt", "c", "deep");
        t.commit("a/d.txt", "d", "shallow");
        let head = t.git(&["rev-parse", "HEAD"]);
        let head = head.trim();
        t.git(&[
            "update-index",
            "--add",
            "--cacheinfo",
            &format!("160000,{head},vendor/sub"),
        ]);
        let want: std::collections::BTreeSet<PathBuf> = ["a", "a/b", "vendor", "vendor/sub"]
            .iter()
            .map(PathBuf::from)
            .collect();
        assert_eq!(matcher(&t).tracked_dirs(), want);
    }

    #[test]
    fn a_new_matcher_sees_changed_rules() {
        let t = TestRepo::new();
        t.commit(".gitignore", "target/\n", "ignore");
        write(&t, "target/a", "x");
        assert!(matcher(&t).is_ignored(Path::new("target/a")));
        write(&t, ".gitignore", "");
        assert!(!matcher(&t).is_ignored(Path::new("target/a")));
    }
}
