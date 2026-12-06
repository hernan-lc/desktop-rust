use crate::{CreationFile, RendererPullRequest};
use serde::{Deserialize, Serialize};

mod operation;
pub use operation::Operation;

/// A literal repository-relative path, preserving Unix filename bytes when needed.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(untagged)]
pub enum GitPath {
    Text(String),
    Bytes { bytes: Vec<u8> },
}

/// Source of the changes summarized by Copilot.
#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CopilotDiffSource {
    #[default]
    Staged,
    WorkingTree,
}

/// Baseline used by the renderer's working-tree diff.
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RendererDiffBase {
    Head,
    Index,
    Empty,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CommitTrailer {
    pub token: String,
    pub value: String,
}

/// A reviewed HEAD-to-working-tree line selection.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CopilotLineSelection {
    pub path: GitPath,
    #[serde(default)]
    pub original_path: Option<GitPath>,
    pub basis: String,
    pub lines: Vec<usize>,
}

/// A selected GitHub identity; credentials remain in GitHub CLI storage.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CopilotAccount {
    pub host: String,
    pub login: String,
    pub id: u64,
}

/// Branch and commit retained with a restored selection.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CopilotExpectedHead {
    #[serde(rename = "ref")]
    pub reference: Option<String>,
    pub sha: Option<String>,
}

/// Static custom-provider settings. Credentials must not appear in Debug output.
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CopilotProvider {
    #[serde(rename = "type")]
    pub provider_type: String,
    pub base_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wire_api: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bearer_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub azure: Option<CopilotProviderAzure>,
    /// Explicit provider wire model; wins over the 'auto' alias default.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wire_model: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CopilotProviderAzure {
    pub api_version: String,
}

impl std::fmt::Debug for CopilotProvider {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("CopilotProvider([redacted])")
    }
}

/// Inputs explicitly reviewed before publishing a local repository.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PublishPreviewRequest {
    pub host: String,
    pub target: crate::AccountTarget,
    pub owner: String,
    pub name: String,
    pub description: String,
    pub private: bool,
}

/// Required state of the rename target before an assisted-commit install.
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AssistedCommitInstallPreState {
    /// The target must still exist.
    Unchanged,
    /// The target may or may not exist.
    MayExist,
    /// The target must not exist.
    Missing,
}

/// One typed addition or deletion in an assisted-commit scratch index.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AssistedCommitIndexTreeEntry {
    pub path: GitPath,
    pub mode: Option<String>,
    pub sha: Option<String>,
}

/// Metadata certification policy for reusable assisted-commit fences.
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AssistedCommitFenceMode {
    Versions,
    MutableFile,
    MutableTree,
    ObjectTree,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StatusConflictKind {
    Merge,
    Rebase,
    Working,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GitIdentityRole {
    Author,
    Committer,
}

#[derive(Debug, Serialize)]
pub struct CommandOutput {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Debug, Serialize)]
pub struct FileChange {
    /// Display only; operations should send `path`, which preserves exact bytes.
    pub display_path: String,
    pub path: GitPath,
    pub original_path: Option<GitPath>,
    pub index: char,
    pub worktree: char,
    pub conflicted: bool,
    pub size: Option<u64>,
    pub modified_ns: Option<u128>,
}

/// One porcelain-v2 record. Paths and branch header values retain Git's bytes.
#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DetailedStatusRecord {
    Header {
        value: GitPath,
    },
    Entry {
        entry_kind: char,
        status_code: String,
        submodule_status_code: String,
        path: GitPath,
        old_path: Option<GitPath>,
        rename_or_copy_score: Option<u16>,
    },
}

#[derive(Debug, Serialize)]
pub struct Snapshot {
    pub root: String,
    pub root_id: String,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub files: Vec<FileChange>,
    pub branch_policy: Option<crate::BranchPermissions>,
    pub default_branch: Option<crate::DefaultBranch>,
    pub repository_context: crate::RepositoryContext,
    pub repository_account: crate::RepositoryAccount,
    pub upstream: Option<String>,
    pub ahead: Option<u64>,
    pub behind: Option<u64>,
    pub operation: Option<crate::OperationState>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RendererRebaseStartRequest {
    pub base_ref: String,
    pub base_head: String,
    pub target_ref: String,
    pub target_head: String,
    pub current_head: String,
    pub current_branch: Option<String>,
}

/// A renderer-generated interactive rebase program. The host owns the temporary
/// editor files so shell editor strings and renderer temporary paths leave the wire.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RendererInteractiveRebaseRequest {
    pub todo: String,
    pub retained_commit: Option<String>,
    pub expected_head: String,
    pub no_verify: bool,
    pub commit_message: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RendererMergeStartRequest {
    pub source_ref: String,
    pub source_head: String,
    pub current_ref: String,
    pub current_head: String,
    pub squash: bool,
    pub no_verify: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RendererResetMode {
    Hard,
    Soft,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RendererMixedResetRequest {
    pub target: String,
    pub head: String,
    pub branch: Option<String>,
    pub undo: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RendererFastForwardRequest {
    pub branches: Vec<RendererTrackingBranch>,
    pub recurse_submodules: bool,
}

/// Proxy settings explicitly resolved for one remote operation. Values may
/// contain credentials and must never appear in diagnostics.
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RendererProxy {
    #[serde(default)]
    pub http: Option<String>,
    #[serde(default)]
    pub https: Option<String>,
}

impl RendererProxy {
    pub(crate) fn validate(&self) -> anyhow::Result<()> {
        for value in [&self.http, &self.https].into_iter().flatten() {
            anyhow::ensure!(
                !value.is_empty() && value.len() <= 4096 && !value.chars().any(char::is_control),
                "Invalid proxy URL"
            );
        }
        Ok(())
    }
}

impl std::fmt::Debug for RendererProxy {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("RendererProxy")
            .field("http", &self.http.as_ref().map(|_| "<redacted>"))
            .field("https", &self.https.as_ref().map(|_| "<redacted>"))
            .finish()
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RendererFetchRequest {
    pub remote: String,
    pub expected_url: String,
    pub recurse_submodules: bool,
    #[serde(default)]
    pub is_background_task: bool,
    #[serde(default)]
    pub report_progress: bool,
    #[serde(default)]
    pub expected_saml_owner: Option<String>,
    #[serde(default)]
    pub refspec: Option<String>,
    #[serde(default)]
    pub proxy: Option<RendererProxy>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RendererAssistedPush {
    pub expected_tip: String,
    pub remote_ref: String,
    pub raw_push_url: String,
    pub push_url_source: String,
    /// Exact configured fetch URL used to prove the remote identity. The
    /// request-level expected URL remains the effective push destination.
    pub configured_url: String,
    /// Renderer-owned inherited configuration plus the exact assisted remote pin.
    pub config_parameters: String,
}

impl std::fmt::Debug for RendererAssistedPush {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RendererAssistedPush")
            .field("expected_tip", &self.expected_tip)
            .field("remote_ref", &self.remote_ref)
            .field("raw_push_url", &"<redacted>")
            .field("push_url_source", &self.push_url_source)
            .field("configured_url", &"<redacted>")
            .field("config_parameters", &"<redacted>")
            .finish()
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RendererPushRequest {
    /// Host certificates rechecked after renderer entry approval and before spawn.
    #[serde(default)]
    pub fence_ids: Vec<String>,
    pub remote: String,
    pub expected_url: String,
    pub local_branch: String,
    pub remote_branch: Option<String>,
    pub tags: Vec<String>,
    pub force_with_lease: bool,
    pub no_verify: bool,
    pub report_progress: bool,
    pub require_hook_callbacks: bool,
    #[serde(default)]
    pub interactive_hook_decision: bool,
    #[serde(default)]
    pub proxy: Option<RendererProxy>,
    /// An explicitly chosen stored GitHub account for a repository that cannot
    /// yet resolve its saved assignment, such as a not-yet-registered tutorial
    /// repository. Only the account identity crosses this boundary; the
    /// credential broker opens the stored session natively.
    #[serde(default)]
    pub account: Option<crate::CloneAccount>,
    #[serde(default)]
    pub assisted: Option<RendererAssistedPush>,
}

impl std::fmt::Debug for RendererPushRequest {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("RendererPushRequest")
            .field("remote", &self.remote)
            .field("expected_url", &"<redacted>")
            .field("local_branch", &self.local_branch)
            .field("remote_branch", &self.remote_branch)
            .field("tags", &self.tags)
            .field("force_with_lease", &self.force_with_lease)
            .field("no_verify", &self.no_verify)
            .field("report_progress", &self.report_progress)
            .field("require_hook_callbacks", &self.require_hook_callbacks)
            .field("interactive_hook_decision", &self.interactive_hook_decision)
            .field("proxy", &self.proxy)
            .field("account", &self.account)
            .field("assisted", &self.assisted)
            .finish()
    }
}

impl std::fmt::Debug for RendererFetchRequest {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("RendererFetchRequest")
            .field("remote", &self.remote)
            .field("expected_url", &"<redacted>")
            .field("recurse_submodules", &self.recurse_submodules)
            .field("is_background_task", &self.is_background_task)
            .field("report_progress", &self.report_progress)
            .field("expected_saml_owner", &self.expected_saml_owner)
            .field("refspec", &self.refspec.as_ref().map(|_| "<redacted>"))
            .field("proxy", &self.proxy)
            .finish()
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RendererTrackingBranch {
    #[serde(rename = "ref")]
    pub reference: String,
    pub sha: String,
    pub upstream_ref: String,
    pub upstream_sha: String,
}

fn history_limit() -> u16 {
    30
}
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConflictChoice {
    Ours,
    Theirs,
    Delete,
}
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryKind {
    Merge,
    Rebase,
    CherryPick,
    Revert,
    Am,
}
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecoveryAction {
    Continue,
    Abort,
    Skip,
    Quit,
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DiscardScope {
    #[default]
    AllChanges,
    WorkingTree,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DiscardSelection {
    pub basis: String,
    pub lines: Vec<usize>,
}

/// Values match the shared upstream UncommittedChangesStrategy model.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub enum ChangesStrategy {
    #[default]
    AskForConfirmation,
    StashOnCurrentBranch,
    MoveToNewBranch,
}

#[cfg(test)]
mod compatibility_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn renderer_proxy_validation_and_debug_protect_credentials() {
        let valid = RendererProxy {
            http: Some("http://user:proxy-secret@proxy.invalid:8080".into()),
            https: None,
        };
        valid.validate().unwrap();
        let debug = format!("{valid:?}");
        assert!(!debug.contains("proxy-secret"));
        assert!(!debug.contains("proxy.invalid"));
        for invalid in ["", "http://proxy.invalid/\nforge", &"x".repeat(4097)] {
            assert!(
                RendererProxy {
                    http: Some(invalid.into()),
                    https: None,
                }
                .validate()
                .is_err()
            );
        }

        let mut push: RendererPushRequest = serde_json::from_value(json!({
            "remote":"origin",
            "expected_url":"https://example.invalid/owner/repo",
            "local_branch":"main",
            "remote_branch":null,
            "tags":[],
            "force_with_lease":false,
            "no_verify":false,
            "report_progress":false,
            "require_hook_callbacks":false
        }))
        .unwrap();
        assert!(push.proxy.is_none());
        push.proxy = Some(valid);
        let debug = format!("{push:?}");
        assert!(!debug.contains("proxy-secret"));
        assert!(!debug.contains("proxy.invalid"));
    }

    #[test]
    fn old_conflict_and_working_file_requests_keep_their_defaults() {
        let conflict: Operation =
            serde_json::from_value(json!({"method":"conflict_detail", "path":"file"})).unwrap();
        assert!(matches!(
            conflict,
            Operation::ConflictDetail {
                max_working_bytes: None,
                certificate_only: false,
                ..
            }
        ));
        let working: Operation =
            serde_json::from_value(json!({"method":"renderer_working_file", "path":"file"}))
                .unwrap();
        assert!(matches!(
            working,
            Operation::RendererWorkingFile {
                max_bytes: None,
                sha256: false,
                ..
            }
        ));
    }
}
