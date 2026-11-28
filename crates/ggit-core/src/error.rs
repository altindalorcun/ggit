//! Error type shared by the git runner, serializable for the UI.

use serde::ser::SerializeStruct;
use serde::{Serialize, Serializer};

#[derive(Debug, thiserror::Error)]
pub enum GitError {
    #[error("git executable not found on PATH")]
    NotFound,
    #[error("failed to spawn git: {0}")]
    Spawn(String),
    #[error("git exited with code {exit_code}: {stderr}")]
    Failed { exit_code: i32, stderr: String },
    #[error("io error: {0}")]
    Io(String),
    #[error("git timed out after {after_ms} ms")]
    Timeout { after_ms: u64 },
}

impl GitError {
    fn kind(&self) -> &'static str {
        match self {
            GitError::NotFound => "notFound",
            GitError::Spawn(_) => "spawn",
            GitError::Failed { .. } => "failed",
            GitError::Io(_) => "io",
            GitError::Timeout { .. } => "timeout",
        }
    }
}

/// Serializes as `{ kind, message }`.
impl Serialize for GitError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut s = serializer.serialize_struct("GitError", 2)?;
        s.serialize_field("kind", self.kind())?;
        s.serialize_field("message", &self.to_string())?;
        s.end()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_kind_and_message() {
        let v = serde_json::to_value(GitError::Failed {
            exit_code: 128,
            stderr: "boom".into(),
        })
        .unwrap();
        assert_eq!(v["kind"], "failed");
        assert!(v["message"].as_str().unwrap().contains("boom"));
    }
}
