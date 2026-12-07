//! ggit-core: UI-independent core of ggit. Must not depend on Tauri.

pub mod cli;
pub mod conflict;
pub mod diff;
pub mod editor;
pub mod error;
pub mod graph;
pub mod identity;
pub mod ignore;
pub mod ops;
pub mod paths;
pub mod practice;
pub mod refs;
pub mod repo;
pub mod status;
#[cfg(any(test, feature = "testing"))]
pub mod testing;

/// Crate version, as declared in the workspace manifest.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_is_semver() {
        assert_eq!(VERSION.split('.').count(), 3);
    }
}
