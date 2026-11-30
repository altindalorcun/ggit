//! A user's global pathspec setting must not break path plans: git refuses
//! `--literal-pathspecs` next to `GIT_GLOB_PATHSPECS`, `GIT_NOGLOB_PATHSPECS` or
//! `GIT_ICASE_PATHSPECS`. Its own test binary: it changes this process's environment.

use ggit_core::cli::{CommandLogEntry, CommandSink, GitCli};
use ggit_core::ops::{execute, plan_stage, plan_unstage};
use ggit_core::repo::open;
use ggit_core::testing::TestRepo;
use std::sync::Arc;

struct NullSink;
impl CommandSink for NullSink {
    fn record(&self, _entry: CommandLogEntry) {}
}

#[tokio::test]
async fn path_plans_run_with_a_global_pathspec_setting_in_the_environment() {
    let t = TestRepo::new();
    t.commit("a.txt", "a\n", "first");
    for (key, value) in [
        ("GIT_GLOB_PATHSPECS", "1"),
        ("GIT_NOGLOB_PATHSPECS", "1"),
        ("GIT_ICASE_PATHSPECS", "1"),
    ] {
        // The only test in this binary, so nothing else reads the environment meanwhile.
        std::env::set_var(key, value);
        std::fs::write(t.path().join("a.txt"), format!("{key}\n")).unwrap();
        let repo = open(t.path()).unwrap();
        let git = GitCli::discover(Arc::new(NullSink)).expect("git on PATH");

        let stage = plan_stage(&repo, &["a.txt"]).unwrap();
        execute(&git, t.path(), None, &stage)
            .await
            .unwrap_or_else(|e| panic!("stage with {key}: {e}"));
        std::env::remove_var(key);
        assert_eq!(
            t.git(&["diff", "--cached", "--name-only"]),
            "a.txt",
            "{key}"
        );

        std::env::set_var(key, value);
        let unstage = plan_unstage(&repo, &["a.txt"]).unwrap();
        execute(&git, t.path(), None, &unstage)
            .await
            .unwrap_or_else(|e| panic!("unstage with {key}: {e}"));
        std::env::remove_var(key);
        assert_eq!(t.git(&["diff", "--cached", "--name-only"]), "", "{key}");
    }
}
