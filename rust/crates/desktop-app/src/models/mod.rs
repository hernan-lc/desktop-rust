//! Rust ports of `app/src/models/*.ts`.
//!
//! All types derive `Serialize`/`Deserialize` with camelCase field names so
//! the JSON that crosses the wry bridge is drop-in compatible with the shapes
//! the existing React renderer already expects.

// These modules preserve the typed legacy port surface even where the active
// Tao/Wry shell exercises only a subset of it in a binary crate.
#![allow(dead_code)]

pub mod account;
pub mod app_state;
pub mod branch;
pub mod commit;
pub mod diff;
pub mod misc;
pub mod repository;
pub mod status;

#[allow(unused_imports)]
pub use account::{Account, ApiRepository, Email, EndpointToken, GitAccount, OAuthToken};
#[allow(unused_imports)]
pub use app_state::{
    AppState, BranchesState, ChangesState, CommitSelection, HistoryState, Preferences,
    RepositoryState, STATE_VERSION, SelectedState, SignInState,
};
#[allow(unused_imports)]
pub use branch::{Branch, BranchType, PullRequest, StashEntry, Tip};
#[allow(unused_imports)]
pub use commit::{Commit, CommitIdentity, CommitMessage, GitAuthor, Trailer};
#[allow(unused_imports)]
pub use diff::{Diff, DiffHunk, DiffLine, DiffSelection, DiffType, ImageDiffType};
#[allow(unused_imports)]
pub use misc::{
    AppMenu, AppleActionOnDoubleClick, Architecture, Banner, CrashDetails,
    DesktopNotificationPermission, FoldoutType, LaunchStats, PathType, Popup, PopupType, Progress,
    RepositorySectionTab, SelectionType, ThemeSource, WindowState,
};
#[allow(unused_imports)]
pub use repository::{
    AheadBehind, CloneOptions, CloningRepository, GitHubRepository, LocalRepositoryState, Owner,
    Remote, Repository, WorkflowPreferences, WorktreeEntry,
};
#[allow(unused_imports)]
pub use status::{AppFileStatusKind, GitStatusEntry, StatusResult, WorkingDirectoryFileChange};
