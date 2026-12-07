//! The user's global Git identity: reading `user.name` / `user.email` from the config
//! files git itself would read, checking new values, and planning the write.

use gix::config::file::{includes, init, Metadata};
use gix::config::Source;
use serde::Serialize;
use std::path::PathBuf;
use ts_rs::TS;

/// Longest name or email accepted, in characters.
const MAX_LEN: usize = 256;

/// The global identity; a value that is missing or blank is `None`.
#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq, TS)]
#[serde(rename_all = "camelCase")]
#[ts(export)]
pub struct Identity {
    pub name: Option<String>,
    pub email: Option<String>,
}

fn env_flag(name: &str) -> bool {
    std::env::var_os(name).is_some_and(|v| {
        let v = v.to_string_lossy().trim().to_ascii_lowercase();
        !matches!(v.as_str(), "" | "0" | "false" | "no" | "off")
    })
}

/// The config files that make up the global scope, lowest priority first: the system
/// file (unless `GIT_CONFIG_NOSYSTEM`), then `$GIT_CONFIG_GLOBAL` — or, without it, the
/// XDG file and `~/.gitconfig`.
pub fn global_config_files() -> Vec<PathBuf> {
    let mut files = Vec::new();
    if !env_flag("GIT_CONFIG_NOSYSTEM") {
        if let Some(system) = gix::path::env::installation_config() {
            files.push(system.to_path_buf());
        }
    }
    if let Some(global) = std::env::var_os("GIT_CONFIG_GLOBAL") {
        files.push(PathBuf::from(global));
        return files;
    }
    let home = std::env::home_dir();
    let xdg = match std::env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
        Some(x) => Some(PathBuf::from(x)),
        None => home.as_ref().map(|h| h.join(".config")),
    };
    files.extend(xdg.map(|x| x.join("git").join("config")));
    files.extend(home.map(|h| h.join(".gitconfig")));
    files
}

fn trimmed(value: Option<gix::bstr::BString>) -> Option<String> {
    let s = String::from_utf8_lossy(&value?).trim().to_string();
    (!s.is_empty()).then_some(s)
}

/// Reads `user.name` / `user.email` from `files`, later files winning, following
/// `include.path`. A file that is missing, unreadable or unparsable is skipped, and so
/// is an include target that cannot be read.
pub fn identity_from_files(files: &[PathBuf]) -> Identity {
    let home = std::env::home_dir();
    let mut identity = Identity::default();
    for path in files {
        let mut includes = includes::Options::follow(
            gix::config::path::interpolate::Context {
                git_install_dir: None,
                home_dir: home.as_deref(),
                home_for_user: Some(gix::config::path::interpolate::home_for_user),
            },
            Default::default(),
        );
        includes.err_on_missing_config_path = false;
        includes.err_on_interpolation_failure = false;
        let options = init::Options {
            includes,
            lossy: true,
            ignore_io_errors: true,
        };
        let meta = Metadata::from(Source::User).at(path.clone());
        let Ok(Some(file)) = gix::config::File::from_paths_metadata([meta], options) else {
            continue;
        };
        if let Some(name) = trimmed(file.string("user.name")) {
            identity.name = Some(name);
        } else if file.string("user.name").is_some() {
            identity.name = None;
        }
        if let Some(email) = trimmed(file.string("user.email")) {
            identity.email = Some(email);
        } else if file.string("user.email").is_some() {
            identity.email = None;
        }
    }
    identity
}

/// The identity git would use outside a repository.
pub fn global_identity() -> Identity {
    identity_from_files(&global_config_files())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IdentityField {
    Name,
    Email,
}

impl IdentityField {
    pub fn code(self) -> &'static str {
        match self {
            IdentityField::Name => "name",
            IdentityField::Email => "email",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum IdentityProblem {
    Empty,
    TooLong,
    ControlChar,
    AngleBracket,
    /// Email only.
    Whitespace,
}

impl IdentityProblem {
    pub fn code(self) -> &'static str {
        match self {
            IdentityProblem::Empty => "empty",
            IdentityProblem::TooLong => "tooLong",
            IdentityProblem::ControlChar => "controlChar",
            IdentityProblem::AngleBracket => "angleBracket",
            IdentityProblem::Whitespace => "whitespace",
        }
    }
}

fn check_one(
    field: IdentityField,
    value: &str,
) -> Result<String, (IdentityField, IdentityProblem)> {
    let v = value.trim();
    let problem = if v.is_empty() {
        IdentityProblem::Empty
    } else if v.chars().count() > MAX_LEN {
        IdentityProblem::TooLong
    } else if v.chars().any(|c| c < '\u{20}' || c == '\u{7f}') {
        IdentityProblem::ControlChar
    } else if v.contains(['<', '>']) {
        IdentityProblem::AngleBracket
    } else if field == IdentityField::Email && v.chars().any(char::is_whitespace) {
        IdentityProblem::Whitespace
    } else {
        return Ok(v.to_string());
    };
    Err((field, problem))
}

/// Trims and checks a name and an email; the first problem found names its field.
pub fn check_identity(
    name: &str,
    email: &str,
) -> Result<(String, String), (IdentityField, IdentityProblem)> {
    Ok((
        check_one(IdentityField::Name, name)?,
        check_one(IdentityField::Email, email)?,
    ))
}

pub use crate::ops::plan_set_identity;
