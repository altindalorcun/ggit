//! Global identity: reading the user's config files, checking input, planning the write.

use ggit_core::error::ErrorKind;
use ggit_core::identity::{
    check_identity, identity_from_files, plan_set_identity, IdentityField, IdentityProblem,
};
use std::path::{Path, PathBuf};
use std::process::Command;

fn write(dir: &Path, name: &str, body: &str) -> PathBuf {
    let p = dir.join(name);
    std::fs::write(&p, body).unwrap();
    p
}

#[test]
fn a_later_file_wins() {
    let d = tempfile::tempdir().unwrap();
    let system = write(
        d.path(),
        "system",
        "[user]\n\tname = Sys\n\temail = sys@x\n",
    );
    let global = write(d.path(), "global", "[user]\n\tname = Glob\n");
    let id = identity_from_files(&[system, global]);
    assert_eq!(id.name.as_deref(), Some("Glob"));
    assert_eq!(id.email.as_deref(), Some("sys@x"));
}

#[test]
fn an_include_target_is_read() {
    let d = tempfile::tempdir().unwrap();
    let inc = write(d.path(), "inc", "[user]\n\temail = inc@x\n");
    let global = write(
        d.path(),
        "global",
        &format!(
            "[include]\n\tpath = {}\n[user]\n\tname = A\n",
            // Forward slashes: `\` starts an escape in git config values.
            inc.display().to_string().replace('\\', "/")
        ),
    );
    let id = identity_from_files(&[global]);
    assert_eq!(id.name.as_deref(), Some("A"));
    assert_eq!(id.email.as_deref(), Some("inc@x"));
}

#[test]
fn blank_values_are_none_and_missing_files_are_skipped() {
    let d = tempfile::tempdir().unwrap();
    let global = write(
        d.path(),
        "global",
        "[user]\n\tname = \"  \"\n\temail = e@x\n",
    );
    let id = identity_from_files(&[d.path().join("absent"), global]);
    assert_eq!(id.name, None);
    assert_eq!(id.email.as_deref(), Some("e@x"));
}

#[test]
fn a_missing_include_target_does_not_hide_the_rest() {
    let d = tempfile::tempdir().unwrap();
    let global = write(
        d.path(),
        "global",
        "[include]\n\tpath = /nonexistent/zzz\n[user]\n\tname = A\n",
    );
    assert_eq!(identity_from_files(&[global]).name.as_deref(), Some("A"));
}

#[test]
fn turkish_text_round_trips_through_git() {
    let d = tempfile::tempdir().unwrap();
    let global = d.path().join("gc");
    let plan = plan_set_identity("İlker Şahin", "ilker@örnek.com").unwrap();
    for inv in &plan.invocations {
        let out = Command::new("git")
            .args(&inv.args)
            .current_dir(d.path())
            .env("HOME", d.path())
            .env("GIT_CONFIG_GLOBAL", &global)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
    let read = Command::new("git")
        .args(["config", "--global", "--get", "user.name"])
        .env("HOME", d.path())
        .env("GIT_CONFIG_GLOBAL", &global)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .unwrap();
    assert_eq!(
        String::from_utf8(read.stdout).unwrap().trim_end(),
        "İlker Şahin"
    );
    let id = identity_from_files(&[global]);
    assert_eq!(id.name.as_deref(), Some("İlker Şahin"));
    assert_eq!(id.email.as_deref(), Some("ilker@örnek.com"));
}

#[test]
fn check_identity_table() {
    use IdentityField::{Email, Name};
    use IdentityProblem::*;
    assert_eq!(check_identity("a\nb", "a@b"), Err((Name, ControlChar)));
    assert_eq!(check_identity("a\u{7f}", "a@b"), Err((Name, ControlChar)));
    assert_eq!(check_identity("x <y>", "a@b"), Err((Name, AngleBracket)));
    assert_eq!(check_identity("a", "a b@c"), Err((Email, Whitespace)));
    assert_eq!(check_identity("  ", "a@b"), Err((Name, Empty)));
    assert_eq!(check_identity("a", " "), Err((Email, Empty)));
    assert_eq!(
        check_identity(&"x".repeat(257), "a@b"),
        Err((Name, TooLong))
    );
    assert_eq!(check_identity("a", &"x".repeat(257)), Err((Email, TooLong)));
    assert_eq!(
        check_identity(" -dash ", " d@e "),
        Ok(("-dash".to_string(), "d@e".to_string()))
    );
}

#[test]
fn the_plan_is_two_config_commands() {
    let plan = plan_set_identity("-dash", "d@e").unwrap();
    let argv: Vec<_> = plan.invocations.iter().map(|i| i.args.clone()).collect();
    assert_eq!(
        argv,
        vec![
            vec!["config", "--global", "user.name", "-dash"],
            vec!["config", "--global", "user.email", "d@e"],
        ]
    );
}

#[test]
fn a_rejected_identity_names_the_field_and_problem() {
    let e = plan_set_identity("a\nb", "d@e").unwrap_err();
    assert_eq!(e.kind(), ErrorKind::InvalidIdentity);
    assert!(e.to_string().contains("name:controlChar"), "{e}");
    let e = plan_set_identity("a", "d e").unwrap_err();
    assert!(e.to_string().contains("email:whitespace"), "{e}");
}
