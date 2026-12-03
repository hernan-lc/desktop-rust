//! Typed, repository-scoped operations exposed by the Wry host.
//!
//! Cancellable reads and explicit repository-trust requests.

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use desktop_backend::{Operation, Repository, cancellation::Cancellation};
use crate::error::{AppError, Result};
use serde::Deserialize;
use serde_json::Value;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadRequest {
    repository_path: String,
    method: ReadMethod,
    #[serde(default)]
    include_untracked: Option<bool>,
    #[serde(default)]
    prefixes: Option<Vec<String>>,
    #[serde(default)]
    branch: Option<String>,
    #[serde(default)]
    commitish: Option<String>,
    #[serde(default)]
    revisions: Option<Vec<String>>,
    #[serde(default)]
    after_date: Option<String>,
    #[serde(default)]
    limit: Option<u64>,
    #[serde(default)]
    skip: Option<u64>,
    #[serde(default)]
    first_parent: Option<bool>,
    #[serde(default)]
    exclude_remotes: Option<bool>,
    #[serde(default)]
    range: Option<String>,
    #[serde(default)]
    kind: Option<desktop_backend::StatusConflictKind>,
    #[serde(default)]
    key: Option<String>,
    #[serde(default)]
    only_local: Option<bool>,
    #[serde(default)]
    canonical_bool: Option<bool>,
    #[serde(default)]
    variable: Option<String>,
    #[serde(default)]
    revision: Option<String>,
    #[serde(default)]
    environment: Option<std::collections::BTreeMap<String, Option<String>>>,
    #[serde(default)]
    filter: Option<Vec<String>>,
    #[serde(default)]
    tree: Option<String>,
    #[serde(default)]
    sha: Option<String>,
    #[serde(default)]
    path: Option<desktop_backend::GitPath>,
    #[serde(default)]
    git_path: Option<String>,
    #[serde(default)]
    paths: Option<Vec<desktop_backend::GitPath>>,
    #[serde(default)]
    submodule_path: Option<desktop_backend::GitPath>,
    #[serde(default)]
    remote_name: Option<String>,
    #[serde(default)]
    reference: Option<String>,
    #[serde(default)]
    expected_value: Option<String>,
    #[serde(default)]
    base: Option<String>,
    #[serde(default)]
    bytes_base64: Option<String>,
    #[serde(default)]
    snapshot_id: Option<String>,
    #[serde(default)]
    size: Option<u64>,
    #[serde(default)]
    parent: Option<String>,
    #[serde(default)]
    initial_sha: Option<String>,
    #[serde(default)]
    trees: Option<Vec<String>>,
    #[serde(default)]
    messages: Option<Vec<String>>,
    #[serde(default)]
    sign_off: Option<bool>,
    #[serde(default)]
    entries: Option<Vec<desktop_backend::AssistedCommitIndexTreeEntry>>,
    #[serde(default)]
    index_entries_base64: Option<String>,
    #[serde(default)]
    include_index: Option<bool>,
    #[serde(default)]
    use_environment_index: Option<bool>,
    #[serde(default)]
    mode: Option<String>,
    #[serde(default)]
    filter_output: Option<String>,
    #[serde(default)]
    command: Option<String>,
    #[serde(default)]
    input_base64: Option<String>,
    #[serde(default)]
    interactive: Option<bool>,
    #[serde(default)]
    software_rendering: Option<bool>,
    #[serde(default)]
    message_base64: Option<String>,
    #[serde(default)]
    skip_hooks: Option<bool>,
    #[serde(default)]
    allow_empty: Option<bool>,
    #[serde(default)]
    interactive_hook_decision: Option<bool>,
    #[serde(default)]
    request_id: Option<uuid::Uuid>,
    #[serde(default)]
    deadline_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CopilotRequest {
    repository_path: String,
    operation: Operation,
    request_id: Option<uuid::Uuid>,
    deadline_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GitInfoRequest {
    operation: GitInfoOperation,
    request_id: Option<uuid::Uuid>,
    deadline_ms: Option<u64>,
}

#[derive(Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum GitInfoOperation {
    Read {},
    Version {},
    GlobalConfigPath {},
    ResolveExecutable {
        command: String,
        path: Option<String>,
    },
    OpenCopilotApp {
        executable: String,
        repository_path: String,
    },
    CopilotProbe {
        #[serde(default)]
        runtime_root: Option<String>,
    },
    RendererShellEnv {
        cwd: Option<String>,
        shell_kind: Option<String>,
    },
    AvailableEditors {},
    AvailableTerminals {},
    ReleaseChangelog {
        channel: Option<desktop_backend::ReleaseNotesChannel>,
        limit: Option<u16>,
    },
    ValidateCustomIntegration {
        path: String,
    },
    CloneDestinationStatus {
        path: String,
    },
    ParseWindowsIntegrationArguments {
        arguments: String,
    },
    ResolveMacosAppPath {
        bundle_id: String,
    },
    GitForWindowsInstallPath {},
    WindowsCopilotInstallMetadata {},
    CopilotListModels {
        account: desktop_backend::CopilotAccount,
    },
    CopilotQuotaSnapshots {
        account: desktop_backend::CopilotAccount,
    },
    OpenTerminal {
        repository_path: String,
        name: String,
        directory: String,
    },
    OpenCustomTerminal {
        repository_path: String,
        terminal: desktop_backend::DesktopCustomTerminal,
        directory: String,
    },
    RevealRepository {
        repository_path: String,
    },
    OpenGlobalGitConfigEditor {
        name: String,
    },
    OpenCustomGlobalGitConfigEditor {
        editor: desktop_backend::DesktopCustomEditor,
    },
    OpenNamedEditor {
        repository_path: String,
        path: Option<desktop_backend::GitPath>,
        name: String,
    },
    OpenCustomEditor {
        repository_path: String,
        path: Option<desktop_backend::GitPath>,
        editor: desktop_backend::DesktopCustomEditor,
    },
    CloneSelected {
        url: String,
        path: desktop_backend::GitPath,
        default_branch: Option<String>,
        account: desktop_backend::CloneAccount,
    },
    Clone {
        url: String,
        path: desktop_backend::GitPath,
        branch: Option<String>,
        default_branch: Option<String>,
        recursive: bool,
        report_progress: bool,
        proxy: Option<desktop_backend::RendererProxy>,
        allow_protocol: Option<String>,
        config_parameters: Option<String>,
        #[serde(default)]
        account: Option<desktop_backend::CloneAccount>,
    },
    ListCloneRecoveries {},
    RecoverClone {
        recovery_id: String,
    },
    ReleaseComparisonSnapshot {
        snapshot_id: String,
    },
    LfsStatus {},
    LfsInstall {
        force: bool,
    },
    LfsInstallRepository {
        repository_path: String,
        force: bool,
    },
    SetDescription {
        repository_path: String,
        description: String,
    },
    WriteCreationFile {
        repository_path: String,
        kind: desktop_backend::CreationFile,
        contents: String,
    },
    GitIgnore {
        repository_path: String,
        action: desktop_backend::GitIgnoreAction,
    },
    ReviewedDiscard {
        repository_path: String,
        operation: Operation,
    },
    BranchCreation {
        repository_path: String,
        operation: Operation,
    },
    BranchDeletion {
        repository_path: String,
        operation: Operation,
    },
    RemoteBranchDeletion {
        repository_path: String,
        operation: Operation,
    },
    BranchRename {
        repository_path: String,
        operation: Operation,
    },
    StashWorkflow {
        repository_path: String,
        operation: Operation,
    },
    BranchCheckout {
        repository_path: String,
        operation: Operation,
    },
    RevertCommit {
        repository_path: String,
        operation: Operation,
    },
    AbortGitOperation {
        repository_path: String,
        operation: Operation,
    },
    FinishMergeCommit {
        repository_path: String,
        operation: Operation,
    },
    ContinueCherryPick {
        repository_path: String,
        operation: Operation,
    },
    StartCherryPick {
        repository_path: String,
        operation: Operation,
    },
    ContinueRebase {
        repository_path: String,
        operation: Operation,
    },
    StartRebase {
        repository_path: String,
        operation: Operation,
    },
    StartMerge {
        repository_path: String,
        operation: Operation,
    },
    MixedReset {
        repository_path: String,
        operation: Operation,
    },
    Reset {
        repository_path: String,
        operation: Operation,
    },
    FastForwardBranches {
        repository_path: String,
        operation: Operation,
    },
    FetchRemote {
        repository_path: String,
        operation: Operation,
    },
    WorktreeMutation {
        repository_path: String,
        operation: Operation,
    },
    SelectedCommitPreview {
        repository_path: String,
        operation: Operation,
    },
    CommitCheckpoint {
        repository_path: String,
        operation: Operation,
    },
    InterpretTrailers {
        repository_path: String,
        operation: Operation,
    },
    MergeTreePreview {
        repository_path: String,
        operation: Operation,
    },
    MergeBase {
        repository_path: String,
        operation: Operation,
    },
    SubmoduleStatus {
        repository_path: String,
        operation: Operation,
    },
    CheckoutIndex {
        repository_path: String,
        operation: Operation,
    },
    ResetIndex {
        repository_path: String,
        operation: Operation,
    },
    UpdateIndex {
        repository_path: String,
        operation: Operation,
    },
    AssistedCommitFile {
        repository_path: String,
        operation: Operation,
    },
    DeleteInitialHead {
        repository_path: String,
        operation: Operation,
    },
    UpdateRefTransaction {
        repository_path: String,
        operation: Operation,
    },
    ResetSubmodules {
        repository_path: String,
        operation: Operation,
    },
    UpdateSubmodules {
        repository_path: String,
        operation: Operation,
    },
    TagMutation {
        repository_path: String,
        operation: Operation,
    },
    InitialCommit {
        repository_path: String,
        paths: Vec<desktop_backend::GitPath>,
    },
    ManageRemote {
        repository_path: String,
        action: desktop_backend::ManagedRemoteAction,
    },
    InitializeRepository {
        repository_path: String,
        default_branch: String,
    },
    Set {
        key: GlobalGitKey,
        value: String,
    },
    SetRepository {
        repository_path: String,
        key: GitIdentityKey,
        value: String,
    },
    UnsetRepository {
        repository_path: String,
        key: GitIdentityKey,
    },
}

#[derive(Clone, Deserialize)]
enum GlobalGitKey {
    #[serde(rename = "user.name")]
    Name,
    #[serde(rename = "user.email")]
    Email,
    #[serde(rename = "init.defaultbranch")]
    DefaultBranch,
}

impl GlobalGitKey {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Name => "user.name",
            Self::Email => "user.email",
            Self::DefaultBranch => "init.defaultbranch",
        }
    }
}

#[derive(Clone, Deserialize)]
enum GitIdentityKey {
    #[serde(rename = "user.name")]
    Name,
    #[serde(rename = "user.email")]
    Email,
}

impl GitIdentityKey {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Name => "user.name",
            Self::Email => "user.email",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum ReadMethod {
    RepositoryType,
    DirectoryExists,
    PathExists,
    CanonicalMutationPath,
    TrustRepository,
    Snapshot,
    Status,
    StatusDetailed,
    IndexChanges,
    RendererCommit,
    RendererAuthors,
    RendererHistory,
    RendererRecentBranches,
    RendererBranchCheckouts,
    RendererStashLog,
    RendererTagRefs,
    RendererCommitChanges,
    RefLockContext,
    AssistedCommitHead,
    AssistedCommitSafety,
    AssistedCommitConfig,
    AssistedCommitRefs,
    AssistedCommitIndexEntries,
    AssistedCommitIndexState,
    AssistedCommitGitPath,
    AssistedCommitAttributeSource,
    AssistedCommitTreeEntry,
    AssistedCommitBlob,
    AssistedCommitHashBlob,
    AssistedCommitVerifyCreatedCommit,
    AssistedCommitCreate,
    AssistedCommitValidateMessages,
    AssistedCommitPrivateTip,
    AssistedCommitFrozenDiff,
    AssistedCommitCertifyDiff,
    AssistedCommitNativeFullConversion,
    AssistedCommitCaptureConfig,
    AssistedCommitIndexTree,
    AssistedCommitTreeRevision,
    AssistedCommitDiffDriver,
    RendererHooks,
    RendererCredential,
    Worktrees,
    WorktreesFromGitDir,
    ProtectedResources,
    StatusContext,
    RendererLastFetch,
    RendererCherryPickState,
    RendererRebaseState,
    StatusConflictDetails,
    BranchEnumeration,
    BranchMerged,
    BranchPointsAt,
    AheadBehind,
    RevisionList,
    HasMergeCommits,
    GitIdentityValue,
    GitAuthorIdentity,
    GitCommitterIdentity,
    GitDescription,
    SafeFetchRemotes,
    SafeRemoteUrl,
    SymbolicRef,
    SubmoduleDisplayUrl,
    GitReadSetting,
    LfsStatus,
    LfsFileTracking,
}

pub struct Backend {
    runtime: tokio::runtime::Runtime,
    jobs: Arc<Mutex<HashMap<uuid::Uuid, Cancellation>>>,
    capacity: usize,
    registry: Option<desktop_backend::Registry>,
    copilot_runtime_root: Option<PathBuf>,
    comparison_owner: Arc<desktop_backend::comparison_snapshots::Owner>,
}

impl Drop for Backend {
    fn drop(&mut self) {
        self.comparison_owner.close();
    }
}

pub struct ReadJob {
    path: String,
    operation: BackendOperation,
    token: Cancellation,
    id: Option<uuid::Uuid>,
    jobs: Arc<Mutex<HashMap<uuid::Uuid, Cancellation>>>,
    pub deadline: Instant,
}

#[derive(Clone)]
enum BackendOperation {
    RepositoryType,
    DirectoryExists,
    PathExists,
    CanonicalMutationPath,
    TrustRepository,
    SafeFetchRemotes,
    Worktrees,
    WorktreesFromGitDir,
    ProtectedResources,
    SafeRemoteUrl(String),
    SymbolicRef(String),
    GitInfo(GitInfoOperation),
    Repository(Operation),
    Copilot(Operation),
}

impl Drop for ReadJob {
    fn drop(&mut self) {
        if let Some(id) = self.id {
            self.jobs
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&id);
        }
    }
}

fn retained_clone_path(path: &Path) -> Value {
    let value = match path.to_str() {
        Some(text) => desktop_backend::GitPath::Text(text.to_owned()),
        None => desktop_backend::GitPath::Bytes {
            bytes: path.as_os_str().as_encoded_bytes().to_vec(),
        },
    };
    serde_json::json!(value)
}

impl Backend {
    async fn open_exact_repository(&self, repository_path: &str) -> Result<Repository> {
        let canonical = Path::new(repository_path)
            .canonicalize()
            .map_err(|error| AppError::msg(error.to_string()))?;
        let repo = Repository::open(&canonical)
            .await
            .map_err(|error| AppError::msg(error.to_string()))?;
        if repo.path() != canonical {
            return Err(AppError::msg("select a repository root, not a nested path"));
        }
        Ok(repo)
    }

    async fn open_exact_registry_repository(&self, repository_path: &str) -> Result<Repository> {
        let mut repo = self.open_exact_repository(repository_path).await?;
        if let Some(registry) = &self.registry {
            repo = repo.with_registry(registry.clone());
        }
        Ok(repo)
    }

    async fn clone_selected(
        &self,
        url: String,
        path: desktop_backend::GitPath,
        default_branch: Option<String>,
        account: desktop_backend::CloneAccount,
    ) -> Result<Value> {
        let registry = self
            .registry
            .clone()
            .ok_or_else(|| AppError::msg("Clone registry is unavailable"))?;
        let destination = desktop_backend::directory_path(path)
            .map_err(|error| AppError::msg(error.to_string()))?;
        let assigned = desktop_backend::AccountAssignment::Assigned {
            host: account.host.to_ascii_lowercase(),
            login: account.login.clone(),
            id: account.id,
        };
        let repo = desktop_backend::clone_repository_selected(
            registry.clone(),
            &url,
            &destination,
            desktop_backend::CloneOptions {
                branch: None,
                default_branch,
                recursive: false,
                report_progress: true,
                proxy: None,
                allow_protocol: None,
                config_parameters: None,
                account: None,
            },
            account,
        )
        .await
        .map_err(|error| AppError::msg(error.to_string()))?;
        let finish: Result<Value> = async {
            let account_view = repo.execute(Operation::RepositoryAccount).await.map_err(|error| AppError::msg(error.to_string()))?;
            let bound = account_view["scope_id"].as_str().ok_or_else(|| AppError::msg("Clone account binding is unavailable"))?;
            let record_root = repo.path().to_owned();
            let record = desktop_backend::cancellation::blocking(move || registry.record_for_path(&record_root)).await.map_err(|error| AppError::msg(error.to_string()))?
                .ok_or_else(|| AppError::msg("Clone account is unavailable"))?;
            if record.id != bound || record.account.assignment != assigned {
                return Err(AppError::msg("Clone account changed after completion"));
            }
            let staging = repo.retained_clone_staging().ok_or_else(|| AppError::msg("Clone staging path is unavailable"))?;
            Ok(serde_json::json!({"kind":"clone_completed_unselected", "record":record, "retained_staging":retained_clone_path(staging)}))
        }.await;
        finish.map_err(|_| {
            AppError::msg("Clone completed and was saved; inspect the destination before retrying")
        })
    }

    #[cfg(test)]
    fn read_args(&self, args: Vec<Value>) -> Result<Value> {
        self.read(self.admit(args)?)
    }
    pub fn new(capacity: usize) -> std::io::Result<Self> {
        Ok(Self {
            runtime: tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()?,
            jobs: Arc::new(Mutex::new(HashMap::new())),
            capacity,
            registry: None,
            copilot_runtime_root: None,
            comparison_owner: desktop_backend::comparison_snapshots::Owner::new(),
        })
    }

    pub fn with_registry(mut self, registry: desktop_backend::Registry) -> Self {
        self.registry = Some(registry);
        self
    }

    pub fn with_copilot_runtime_root(mut self, root: Option<PathBuf>) -> Self {
        self.copilot_runtime_root = root;
        self
    }

    pub fn admit_git_info(&self, args: Vec<Value>) -> Result<ReadJob> {
        let [value]: [Value; 1] = args
            .try_into()
            .map_err(|_| AppError::BadArgs("Git identity requires exactly one request".into()))?;
        let request: GitInfoRequest = serde_json::from_value(value)
            .map_err(|_| AppError::BadArgs("invalid Git identity request".into()))?;
        if let GitInfoOperation::SetRepository {
            repository_path, ..
        }
        | GitInfoOperation::UnsetRepository {
            repository_path, ..
        }
        | GitInfoOperation::LfsInstallRepository {
            repository_path, ..
        }
        | GitInfoOperation::SetDescription {
            repository_path, ..
        }
        | GitInfoOperation::WriteCreationFile {
            repository_path, ..
        }
        | GitInfoOperation::GitIgnore {
            repository_path, ..
        }
        | GitInfoOperation::ReviewedDiscard {
            repository_path, ..
        }
        | GitInfoOperation::BranchCreation {
            repository_path, ..
        }
        | GitInfoOperation::BranchDeletion {
            repository_path, ..
        }
        | GitInfoOperation::RemoteBranchDeletion {
            repository_path, ..
        }
        | GitInfoOperation::BranchRename {
            repository_path, ..
        }
        | GitInfoOperation::StashWorkflow {
            repository_path, ..
        }
        | GitInfoOperation::BranchCheckout {
            repository_path, ..
        }
        | GitInfoOperation::RevertCommit {
            repository_path, ..
        }
        | GitInfoOperation::AbortGitOperation {
            repository_path, ..
        }
        | GitInfoOperation::FinishMergeCommit {
            repository_path, ..
        }
        | GitInfoOperation::ContinueCherryPick {
            repository_path, ..
        }
        | GitInfoOperation::StartCherryPick {
            repository_path, ..
        }
        | GitInfoOperation::ContinueRebase {
            repository_path, ..
        }
        | GitInfoOperation::StartRebase {
            repository_path, ..
        }
        | GitInfoOperation::StartMerge {
            repository_path, ..
        }
        | GitInfoOperation::MixedReset {
            repository_path, ..
        }
        | GitInfoOperation::Reset {
            repository_path, ..
        }
        | GitInfoOperation::FastForwardBranches {
            repository_path, ..
        }
        | GitInfoOperation::OpenNamedEditor {
            repository_path, ..
        }
        | GitInfoOperation::OpenCustomEditor {
            repository_path, ..
        }
        | GitInfoOperation::OpenTerminal {
            repository_path, ..
        }
        | GitInfoOperation::RevealRepository {
            repository_path, ..
        }
        | GitInfoOperation::FetchRemote {
            repository_path, ..
        }
        | GitInfoOperation::WorktreeMutation {
            repository_path, ..
        }
        | GitInfoOperation::SelectedCommitPreview {
            repository_path, ..
        }
        | GitInfoOperation::CommitCheckpoint {
            repository_path, ..
        }
        | GitInfoOperation::InterpretTrailers {
            repository_path, ..
        }
        | GitInfoOperation::MergeTreePreview {
            repository_path, ..
        }
        | GitInfoOperation::MergeBase {
            repository_path, ..
        }
        | GitInfoOperation::SubmoduleStatus {
            repository_path, ..
        }
        | GitInfoOperation::CheckoutIndex {
            repository_path, ..
        }
        | GitInfoOperation::ResetIndex {
            repository_path, ..
        }
        | GitInfoOperation::UpdateIndex {
            repository_path, ..
        }
        | GitInfoOperation::AssistedCommitFile {
            repository_path, ..
        }
        | GitInfoOperation::DeleteInitialHead {
            repository_path, ..
        }
        | GitInfoOperation::ResetSubmodules {
            repository_path, ..
        }
        | GitInfoOperation::UpdateSubmodules {
            repository_path, ..
        }
        | GitInfoOperation::TagMutation {
            repository_path, ..
        }
        | GitInfoOperation::InitialCommit {
            repository_path, ..
        }
        | GitInfoOperation::ManageRemote {
            repository_path, ..
        }
        | GitInfoOperation::InitializeRepository {
            repository_path, ..
        } = &request.operation
            && !Path::new(repository_path).is_absolute()
        {
            return Err(AppError::BadArgs("repository path must be absolute".into()));
        }
        if let GitInfoOperation::ReviewedDiscard { operation, .. } = &request.operation
            && !matches!(
                operation,
                Operation::DiffDetail { staged: false, .. }
                    | Operation::SelectDiff { staged: false, .. }
                    | Operation::SelectRenamedDiff { .. }
                    | Operation::RendererStagedDiff { .. }
                    | Operation::RendererWorkingDiff { .. }
                    | Operation::RendererWorkingFile { .. }
                    | Operation::RendererWorkingFileMetadata { .. }
                    | Operation::RendererBlobPrefix { .. }
                    | Operation::RendererBlobSnapshot { .. }
                    | Operation::RendererBlobChunk { .. }
                    | Operation::RendererCommitDiff { .. }
                    | Operation::RendererCompareDiff { .. }
                    | Operation::RendererCompareChanges { .. }
                    | Operation::RendererResolutionBegin
                    | Operation::RendererResolutionAppend { .. }
                    | Operation::RendererResolutionDiff { .. }
                    | Operation::RendererCompareDiffChunk { .. }
                    | Operation::RendererCompareDiffRelease { .. }
                    | Operation::DiscardPreview {
                        scope: desktop_backend::DiscardScope::WorkingTree,
                        selection: Some(_),
                        ..
                    }
                    | Operation::Discard {
                        scope: desktop_backend::DiscardScope::WorkingTree,
                        selection: Some(_),
                        ..
                    }
                    | Operation::ListDiscards
                    | Operation::DiscardBatchPreview { .. }
                    | Operation::DiscardBatch { .. }
                    | Operation::UndoDiscard { .. }
                    | Operation::ForgetDiscard { .. }
                    | Operation::ConflictDetail { .. }
                    | Operation::StageConflict { .. }
                    | Operation::ResolveConflict { .. }
                    | Operation::RendererWriteWorkingFile { .. }
            )
        {
            return Err(AppError::BadArgs(
                "unsupported reviewed discard operation".into(),
            ));
        }
        if let GitInfoOperation::AbortGitOperation { operation, .. } = &request.operation
            && !matches!(
                operation,
                Operation::Recover {
                    kind: desktop_backend::RecoveryKind::Merge
                        | desktop_backend::RecoveryKind::Rebase
                        | desktop_backend::RecoveryKind::CherryPick,
                    action: desktop_backend::RecoveryAction::Abort,
                } | Operation::RendererAbortSquash { .. }
            )
        {
            return Err(AppError::BadArgs("unsupported Git abort operation".into()));
        }
        if let GitInfoOperation::BranchCreation { operation, .. } = &request.operation
            && !matches!(
                operation,
                Operation::CreateBranchPreview {
                    checkout: false,
                    ..
                } | Operation::CreateBranch {
                    checkout: false,
                    basis: Some(_),
                    replace_stash: false,
                    restore_index: false,
                    ..
                }
            )
        {
            return Err(AppError::BadArgs(
                "unsupported branch creation operation".into(),
            ));
        }
        if let GitInfoOperation::BranchDeletion { operation, .. } = &request.operation
            && !matches!(
                operation,
                Operation::DeleteBranchPreview {
                    to_checkout: None,
                    upstream: None,
                    ..
                } | Operation::DeleteBranchPreview {
                    upstream: Some(_),
                    ..
                } | Operation::DeleteBranch {
                    to_checkout: None,
                    upstream: None,
                    ref_only: true,
                    basis: Some(_),
                    replace_stash: false,
                    restore_index: false,
                    ..
                } | Operation::DeleteBranch {
                    upstream: Some(_),
                    basis: Some(_),
                    replace_stash: false,
                    restore_index: false,
                    ..
                }
            )
        {
            return Err(AppError::BadArgs(
                "unsupported branch deletion operation".into(),
            ));
        }
        if let GitInfoOperation::RemoteBranchDeletion { operation, .. } = &request.operation
            && !matches!(
                operation,
                Operation::RemoteBranchDeletePreview { .. }
                    | Operation::DeleteRemoteBranch { basis: Some(_), .. }
                    | Operation::RemoteDeletionHistory
                    | Operation::RestoreRemoteTip { .. }
            )
        {
            return Err(AppError::BadArgs(
                "unsupported remote branch deletion operation".into(),
            ));
        }
        if let GitInfoOperation::BranchRename { operation, .. } = &request.operation
            && !matches!(
                operation,
                Operation::RenameBranchPreview { .. }
                    | Operation::RenameBranch { basis: Some(_), .. }
            )
        {
            return Err(AppError::BadArgs(
                "unsupported branch rename operation".into(),
            ));
        }
        if let GitInfoOperation::StashWorkflow { operation, .. } = &request.operation
            && !matches!(
                operation,
                Operation::StashList
                    | Operation::RendererStashChanges { .. }
                    | Operation::RendererStashSave { .. }
                    | Operation::RendererStashPop { .. }
                    | Operation::RendererStashDrop { .. }
            )
        {
            return Err(AppError::BadArgs(
                "unsupported Desktop stash operation".into(),
            ));
        }
        if let GitInfoOperation::BranchCheckout { operation, .. } = &request.operation
            && !matches!(
                operation,
                Operation::CheckoutPreview { .. }
                    | Operation::Checkout { basis: Some(_), .. }
                    | Operation::RendererCheckoutDirect { .. }
                    | Operation::RendererDetachPreview { .. }
                    | Operation::RendererDetach { .. }
            )
        {
            return Err(AppError::BadArgs(
                "unsupported branch checkout operation".into(),
            ));
        }
        if let GitInfoOperation::RevertCommit { operation, .. } = &request.operation
            && !matches!(
                operation,
                Operation::RendererRevertPreview { .. } | Operation::RendererRevert { .. }
            )
        {
            return Err(AppError::BadArgs("unsupported revert operation".into()));
        }
        if let GitInfoOperation::FinishMergeCommit { operation, .. } = &request.operation
            && !matches!(operation, Operation::RendererFinishMergeCommit)
        {
            return Err(AppError::BadArgs(
                "unsupported merge completion operation".into(),
            ));
        }
        if let GitInfoOperation::ContinueCherryPick { operation, .. } = &request.operation
            && !matches!(
                operation,
                Operation::RendererCherryPickContinuePreview { .. }
                    | Operation::RendererCherryPickContinue { .. }
            )
        {
            return Err(AppError::BadArgs(
                "unsupported cherry-pick continuation operation".into(),
            ));
        }
        if let GitInfoOperation::StartCherryPick { operation, .. } = &request.operation
            && !matches!(
                operation,
                Operation::RendererCherryPickStartPreview { .. }
                    | Operation::RendererCherryPickStart { .. }
            )
        {
            return Err(AppError::BadArgs(
                "unsupported cherry-pick start operation".into(),
            ));
        }
        if let GitInfoOperation::ContinueRebase { operation, .. } = &request.operation
            && !matches!(
                operation,
                Operation::RendererRebaseContinuePreview { .. }
                    | Operation::RendererRebaseContinue { .. }
            )
        {
            return Err(AppError::BadArgs(
                "unsupported rebase continuation operation".into(),
            ));
        }
        if let GitInfoOperation::StartRebase { operation, .. } = &request.operation
            && !matches!(
                operation,
                Operation::RendererRebaseStartPreview { .. }
                    | Operation::RendererRebaseStart { .. }
                    | Operation::RendererRebaseInteractive { .. }
            )
        {
            return Err(AppError::BadArgs(
                "unsupported rebase start operation".into(),
            ));
        }
        if let GitInfoOperation::StartMerge { operation, .. } = &request.operation
            && !matches!(
                operation,
                Operation::RendererMergeStartPreview { .. } | Operation::RendererMergeStart { .. }
            )
        {
            return Err(AppError::BadArgs(
                "unsupported merge start operation".into(),
            ));
        }
        if let GitInfoOperation::MixedReset { operation, .. } = &request.operation
            && !matches!(
                operation,
                Operation::RendererMixedResetPreview { .. } | Operation::RendererMixedReset { .. }
            )
        {
            return Err(AppError::BadArgs(
                "unsupported mixed reset operation".into(),
            ));
        }
        if let GitInfoOperation::Reset { operation, .. } = &request.operation
            && !matches!(
                operation,
                Operation::RendererResetPreview { .. } | Operation::RendererReset { .. }
            )
        {
            return Err(AppError::BadArgs("unsupported reset operation".into()));
        }
        if let GitInfoOperation::FastForwardBranches { operation, .. } = &request.operation
            && !matches!(
                operation,
                Operation::RendererFastForwardPreview { .. }
                    | Operation::RendererFastForward { .. }
            )
        {
            return Err(AppError::BadArgs(
                "unsupported branch fast-forward operation".into(),
            ));
        }
        if let GitInfoOperation::FetchRemote { operation, .. } = &request.operation
            && !matches!(
                operation,
                Operation::RendererFetchPreview { .. }
                    | Operation::RendererFetch { .. }
                    | Operation::RendererPullPreview { .. }
                    | Operation::RendererPull { .. }
                    | Operation::RendererPushPreview { .. }
                    | Operation::RendererPush { .. }
                    | Operation::RendererRemoteHeadPreview { .. }
                    | Operation::RendererRemoteHead { .. }
            )
        {
            return Err(AppError::BadArgs(
                "unsupported remote fetch operation".into(),
            ));
        }
        if let GitInfoOperation::WorktreeMutation { operation, .. } = &request.operation
            && !matches!(
                operation,
                Operation::RendererWorktreePreview { .. } | Operation::RendererWorktreeApply { .. }
            )
        {
            return Err(AppError::BadArgs("unsupported worktree operation".into()));
        }
        if let GitInfoOperation::SelectedCommitPreview { operation, .. } = &request.operation
            && !matches!(
                operation,
                Operation::SelectedCommitPreview { .. } | Operation::VerifySelectedIndex { .. }
            )
        {
            return Err(AppError::BadArgs(
                "unsupported selected commit preview operation".into(),
            ));
        }
        if let GitInfoOperation::CommitCheckpoint { operation, .. } = &request.operation
            && !matches!(
                operation,
                Operation::PrepareSelectedCommit { .. }
                    | Operation::PublishSelectedCommit { .. }
                    | Operation::ListCommitCheckpoints
                    | Operation::InspectCommitCheckpoint { .. }
                    | Operation::RevalidateCommitCheckpoint { .. }
                    | Operation::RecoverPublishedCommitCheckpoint { .. }
                    | Operation::CloseUnchangedCommitCheckpoint { .. }
                    | Operation::ForgetCommitCheckpoint { .. }
            )
        {
            return Err(AppError::BadArgs(
                "unsupported commit checkpoint operation".into(),
            ));
        }
        if let GitInfoOperation::InterpretTrailers { operation, .. } = &request.operation
            && !matches!(operation, Operation::InterpretTrailers { .. })
        {
            return Err(AppError::BadArgs("unsupported trailer operation".into()));
        }
        if let GitInfoOperation::MergeTreePreview { operation, .. } = &request.operation
            && !matches!(operation, Operation::MergeTreePreview { .. })
        {
            return Err(AppError::BadArgs(
                "unsupported merge preview operation".into(),
            ));
        }
        if let GitInfoOperation::MergeBase { operation, .. } = &request.operation
            && !matches!(operation, Operation::MergeBase { .. })
        {
            return Err(AppError::BadArgs("unsupported merge-base operation".into()));
        }
        if let GitInfoOperation::SubmoduleStatus { operation, .. } = &request.operation
            && !matches!(operation, Operation::RendererSubmoduleStatus)
        {
            return Err(AppError::BadArgs(
                "unsupported submodule status operation".into(),
            ));
        }
        if let GitInfoOperation::CheckoutIndex { operation, .. } = &request.operation
            && !matches!(
                operation,
                Operation::RendererCheckoutIndex { .. }
                    | Operation::RendererCheckoutHeadPaths { .. }
            )
        {
            return Err(AppError::BadArgs(
                "unsupported index checkout operation".into(),
            ));
        }
        if let GitInfoOperation::ResetIndex { operation, .. } = &request.operation
            && !matches!(
                operation,
                Operation::RendererResetIndex { .. }
                    | Operation::RendererUnstageAll
                    | Operation::RendererRemoveIndexAll
            )
        {
            return Err(AppError::BadArgs(
                "unsupported index reset operation".into(),
            ));
        }
        if let GitInfoOperation::DeleteInitialHead { operation, .. } = &request.operation
            && !matches!(operation, Operation::RendererDeleteInitialHead { .. })
        {
            return Err(AppError::BadArgs(
                "unsupported initial HEAD deletion".into(),
            ));
        }
        if let GitInfoOperation::UpdateRefTransaction { operation, .. } = &request.operation
            && !matches!(operation, Operation::RendererUpdateRefTransaction { .. })
        {
            return Err(AppError::BadArgs(
                "unsupported ref transaction operation".into(),
            ));
        }
        if let GitInfoOperation::UpdateIndex { operation, .. } = &request.operation
            && !matches!(operation, Operation::RendererUpdateIndex { .. })
        {
            return Err(AppError::BadArgs(
                "unsupported index update operation".into(),
            ));
        }
        if let GitInfoOperation::AssistedCommitFile { operation, .. } = &request.operation
            && !matches!(
                operation,
                Operation::AssistedCommitLockAcquire { .. }
                    | Operation::AssistedCommitLockRelease { .. }
                    | Operation::AssistedCommitLockConsume { .. }
                    | Operation::AssistedCommitLockWrite { .. }
                    | Operation::AssistedCommitInstallFile { .. }
                    | Operation::AssistedCommitFenceCapture { .. }
                    | Operation::AssistedCommitFenceVerify { .. }
                    | Operation::AssistedCommitFenceVerifyMany { .. }
                    | Operation::AssistedCommitFenceRelease { .. }
            )
        {
            return Err(AppError::BadArgs(
                "unsupported assisted-commit file operation".into(),
            ));
        }
        if let GitInfoOperation::ResetSubmodules { operation, .. } = &request.operation
            && !matches!(operation, Operation::RendererResetSubmodules { .. })
        {
            return Err(AppError::BadArgs(
                "unsupported submodule reset operation".into(),
            ));
        }
        if let GitInfoOperation::UpdateSubmodules { operation, .. } = &request.operation
            && !matches!(operation, Operation::RendererUpdateSubmodules { .. })
        {
            return Err(AppError::BadArgs(
                "unsupported submodule update operation".into(),
            ));
        }
        if let GitInfoOperation::TagMutation { operation, .. } = &request.operation
            && !matches!(
                operation,
                Operation::TagCreateAnnotated { .. } | Operation::TagDelete { .. }
            )
        {
            return Err(AppError::BadArgs("unsupported tag operation".into()));
        }
        if matches!(
            request.operation,
            GitInfoOperation::CloneSelected { .. }
                | GitInfoOperation::ListCloneRecoveries {}
                | GitInfoOperation::RecoverClone { .. }
        ) && self.registry.is_none()
        {
            return Err(AppError::BadArgs("Clone registry is unavailable".into()));
        }
        if matches!(request.operation, GitInfoOperation::RevealRepository { .. })
            && self.registry.is_none()
        {
            return Err(AppError::BadArgs(
                "Repository registry is unavailable".into(),
            ));
        }
        if let GitInfoOperation::RecoverClone { recovery_id } = &request.operation {
            if !uuid::Uuid::parse_str(recovery_id)
                .is_ok_and(|value| value.to_string() == *recovery_id)
            {
                return Err(AppError::BadArgs("Invalid clone recovery ID".into()));
            }
        }
        let is_long_remote_operation = matches!(
            &request.operation,
            GitInfoOperation::FetchRemote {
                operation: Operation::RendererFetch { .. }
                    | Operation::RendererPull { .. }
                    | Operation::RendererPush { .. }
                    | Operation::RendererRemoteHead { .. },
                ..
            } | GitInfoOperation::Clone { .. }
                | GitInfoOperation::CloneSelected { .. }
                | GitInfoOperation::RecoverClone { .. }
        );
        let maximum = if is_long_remote_operation {
            3_600_000
        } else {
            60_000
        };
        let duration = request.deadline_ms.unwrap_or(maximum);
        if !(1..=maximum).contains(&duration) {
            return Err(AppError::BadArgs(format!(
                "deadline_ms must be between 1 and {maximum}"
            )));
        }
        let token = Cancellation::default();
        if let Some(id) = request.request_id {
            let mut jobs = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
            if jobs.len() >= self.capacity || jobs.contains_key(&id) {
                return Err(AppError::Coded {
                    code: "EBUSY".into(),
                    message: "backend queue is full or request ID is already active".into(),
                });
            }
            jobs.insert(id, token.clone());
        }
        Ok(ReadJob {
            path: String::new(),
            operation: BackendOperation::GitInfo(request.operation),
            token,
            id: request.request_id,
            jobs: self.jobs.clone(),
            deadline: Instant::now() + Duration::from_millis(duration),
        })
    }

    pub fn admit_copilot(&self, args: Vec<Value>) -> Result<ReadJob> {
        let [value]: [Value; 1] = args
            .try_into()
            .map_err(|_| AppError::BadArgs("Copilot requires exactly one request".into()))?;
        // Serde diagnostics may contain malformed credential values.
        let request: CopilotRequest = serde_json::from_value(value)
            .map_err(|_| AppError::BadArgs("invalid Copilot request".into()))?;
        if !Path::new(&request.repository_path).is_absolute() {
            return Err(AppError::BadArgs("repository path must be absolute".into()));
        }
        if self.registry.is_none() {
            return Err(AppError::BadArgs(
                "Copilot account registry is unavailable".into(),
            ));
        }
        match &request.operation {
            Operation::CopilotCommitDiffDetail { .. } => {}
            Operation::CopilotGenerateCommitMessage {
                account: Some(_), ..
            } => {}
            Operation::CopilotGenerateCommitMessage { account: None, .. } => {
                return Err(AppError::BadArgs(
                    "choose a GitHub account for Copilot".into(),
                ));
            }
            _ => return Err(AppError::BadArgs("unsupported Copilot operation".into())),
        }
        let duration = request.deadline_ms.unwrap_or(170_000);
        if !(1..=330_000).contains(&duration) {
            return Err(AppError::BadArgs(
                "deadline_ms must be between 1 and 330000".into(),
            ));
        }
        let token = Cancellation::default();
        if let Some(id) = request.request_id {
            let mut jobs = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
            if jobs.len() >= self.capacity || jobs.contains_key(&id) {
                return Err(AppError::Coded {
                    code: "EBUSY".into(),
                    message: "backend queue is full or request ID is already active".into(),
                });
            }
            jobs.insert(id, token.clone());
        }
        Ok(ReadJob {
            path: request.repository_path,
            operation: BackendOperation::Copilot(request.operation),
            token,
            id: request.request_id,
            jobs: self.jobs.clone(),
            deadline: Instant::now() + Duration::from_millis(duration),
        })
    }

    pub fn admit(&self, args: Vec<Value>) -> Result<ReadJob> {
        let [value]: [Value; 1] = args
            .try_into()
            .map_err(|_| AppError::BadArgs("backend read requires exactly one request".into()))?;
        let request: ReadRequest = serde_json::from_value(value)?;
        let maximum = if matches!(&request.method, ReadMethod::AssistedCommitCreate) {
            3_600_000
        } else {
            60_000
        };
        if !matches!(&request.method, ReadMethod::RendererAuthors) && request.revisions.is_some() {
            return Err(AppError::BadArgs(
                "revisions only apply to author reads".into(),
            ));
        }
        if !matches!(&request.method, ReadMethod::RendererBranchCheckouts)
            && request.after_date.is_some()
        {
            return Err(AppError::BadArgs(
                "after_date only applies to checkout history".into(),
            ));
        }
        if !matches!(&request.method, ReadMethod::RendererHistory)
            && (request.limit.is_some()
                || request.skip.is_some()
                || request.first_parent.is_some()
                || request.exclude_remotes.is_some())
        {
            return Err(AppError::BadArgs(
                "history options only apply to history reads".into(),
            ));
        }
        if !Path::new(&request.repository_path).is_absolute() {
            return Err(AppError::BadArgs("repository path must be absolute".into()));
        }
        if !matches!(
            &request.method,
            ReadMethod::AheadBehind | ReadMethod::RevisionList | ReadMethod::HasMergeCommits
        ) && request.range.is_some()
        {
            return Err(AppError::BadArgs(
                "range only applies to revision reads".into(),
            ));
        }
        if !matches!(&request.method, ReadMethod::StatusConflictDetails) && request.kind.is_some() {
            return Err(AppError::BadArgs(
                "kind only applies to conflict detail reads".into(),
            ));
        }
        if !matches!(
            &request.method,
            ReadMethod::GitIdentityValue | ReadMethod::GitReadSetting
        ) && (request.key.is_some() || request.only_local.is_some())
        {
            return Err(AppError::BadArgs(
                "identity options only apply to Git identity reads".into(),
            ));
        }
        if !matches!(&request.method, ReadMethod::GitReadSetting)
            && request.canonical_bool.is_some()
        {
            return Err(AppError::BadArgs(
                "boolean parsing only applies to Git setting reads".into(),
            ));
        }
        if !matches!(&request.method, ReadMethod::AssistedCommitGitPath)
            && request.git_path.is_some()
        {
            return Err(AppError::BadArgs(
                "git_path only applies to assisted-commit Git path reads".into(),
            ));
        }
        if !matches!(&request.method, ReadMethod::RendererHooks) && request.filter.is_some() {
            return Err(AppError::BadArgs(
                "filter only applies to renderer hook discovery".into(),
            ));
        }
        if !matches!(
            &request.method,
            ReadMethod::AssistedCommitTreeEntry
                | ReadMethod::AssistedCommitVerifyCreatedCommit
                | ReadMethod::AssistedCommitFrozenDiff
        ) && request.tree.is_some()
        {
            return Err(AppError::BadArgs(
                "tree only applies to assisted tree entry reads and commit verification".into(),
            ));
        }
        if !matches!(
            &request.method,
            ReadMethod::AssistedCommitBlob | ReadMethod::AssistedCommitVerifyCreatedCommit
        ) && request.sha.is_some()
        {
            return Err(AppError::BadArgs(
                "sha only applies to assisted blob reads and commit verification".into(),
            ));
        }
        if !matches!(&request.method, ReadMethod::AssistedCommitAttributeSource)
            && request.variable.is_some()
        {
            return Err(AppError::BadArgs(
                "variable only applies to assisted attribute source reads".into(),
            ));
        }
        if !matches!(
            &request.method,
            ReadMethod::AssistedCommitTreeRevision | ReadMethod::AssistedCommitNativeFullConversion
        ) && request.revision.is_some()
        {
            return Err(AppError::BadArgs(
                "revision only applies to assisted tree revision and native conversion reads"
                    .into(),
            ));
        }
        if !matches!(
            &request.method,
            ReadMethod::AssistedCommitIndexTree
                | ReadMethod::AssistedCommitFrozenDiff
                | ReadMethod::AssistedCommitCertifyDiff
                | ReadMethod::AssistedCommitNativeFullConversion
        ) && request.base.is_some()
        {
            return Err(AppError::BadArgs(
                "base only applies to assisted index tree and frozen diff reads".into(),
            ));
        }
        if !matches!(&request.method, ReadMethod::AssistedCommitIndexTree) {
            if request.entries.is_some() {
                return Err(AppError::BadArgs(
                    "entries only apply to assisted index tree reads".into(),
                ));
            }
            if request.index_entries_base64.is_some() {
                return Err(AppError::BadArgs(
                    "index_entries_base64 only applies to assisted index tree reads".into(),
                ));
            }
            if request.include_index.is_some() {
                return Err(AppError::BadArgs(
                    "include_index only applies to assisted index tree reads".into(),
                ));
            }
            if request.use_environment_index.is_some() {
                return Err(AppError::BadArgs(
                    "use_environment_index only applies to assisted index tree reads".into(),
                ));
            }
        }
        if !matches!(
            &request.method,
            ReadMethod::AssistedCommitTreeEntry
                | ReadMethod::AssistedCommitDiffDriver
                | ReadMethod::AssistedCommitHashBlob
                | ReadMethod::AssistedCommitCertifyDiff
                | ReadMethod::AssistedCommitNativeFullConversion
        ) && request.path.is_some()
        {
            return Err(AppError::BadArgs(
                "path only applies to assisted tree entry and diff driver reads".into(),
            ));
        }
        if !matches!(&request.method, ReadMethod::AssistedCommitCreate) {
            if request.message_base64.is_some() {
                return Err(AppError::BadArgs(
                    "message_base64 only applies to assisted commit creation".into(),
                ));
            }
            if request.skip_hooks.is_some() {
                return Err(AppError::BadArgs(
                    "skip_hooks only applies to assisted commit creation".into(),
                ));
            }
            if request.allow_empty.is_some() {
                return Err(AppError::BadArgs(
                    "allow_empty only applies to assisted commit creation".into(),
                ));
            }
            if request.interactive_hook_decision.is_some() {
                return Err(AppError::BadArgs(
                    "interactive_hook_decision only applies to assisted commit creation".into(),
                ));
            }
        }
        if !matches!(
            &request.method,
            ReadMethod::AssistedCommitValidateMessages | ReadMethod::AssistedCommitCreate
        ) && request.sign_off.is_some()
        {
            return Err(AppError::BadArgs(
                "sign_off only applies to assisted commit creation or message validation".into(),
            ));
        }
        if !matches!(&request.method, ReadMethod::AssistedCommitValidateMessages) {
            if request.initial_sha.is_some() {
                return Err(AppError::BadArgs(
                    "initial_sha only applies to assisted message validation".into(),
                ));
            }
            if request.trees.is_some() {
                return Err(AppError::BadArgs(
                    "trees only applies to assisted message validation".into(),
                ));
            }
            if request.messages.is_some() {
                return Err(AppError::BadArgs(
                    "messages only applies to assisted message validation".into(),
                ));
            }
        }
        if !matches!(
            &request.method,
            ReadMethod::AssistedCommitVerifyCreatedCommit
        ) && request.parent.is_some()
        {
            return Err(AppError::BadArgs(
                "parent only applies to assisted commit verification".into(),
            ));
        }
        if !matches!(
            &request.method,
            ReadMethod::AssistedCommitHashBlob | ReadMethod::AssistedCommitNativeFullConversion
        ) {
            if request.bytes_base64.is_some() {
                return Err(AppError::BadArgs(
                    "bytes_base64 only applies to assisted blob writes and native conversion"
                        .into(),
                ));
            }
            if request.snapshot_id.is_some() || request.size.is_some() {
                return Err(AppError::BadArgs(
                    "snapshot input only applies to assisted blob writes and native conversion"
                        .into(),
                ));
            }
        }
        if !matches!(
            &request.method,
            ReadMethod::AssistedCommitNativeFullConversion
        ) {
            if request.mode.is_some() {
                return Err(AppError::BadArgs(
                    "mode only applies to assisted native conversion".into(),
                ));
            }
            if request.filter_output.is_some() {
                return Err(AppError::BadArgs(
                    "filter_output only applies to assisted native conversion".into(),
                ));
            }
        }
        if !matches!(
            &request.method,
            ReadMethod::LfsFileTracking | ReadMethod::AssistedCommitFrozenDiff
        ) && request.paths.is_some()
        {
            return Err(AppError::BadArgs(
                "paths only apply to file-tracking and frozen diff reads".into(),
            ));
        }
        if !matches!(&request.method, ReadMethod::RendererCredential) {
            if request.command.is_some() {
                return Err(AppError::BadArgs(
                    "command only applies to renderer credentials".into(),
                ));
            }
            if request.input_base64.is_some() {
                return Err(AppError::BadArgs(
                    "input_base64 only applies to renderer credentials".into(),
                ));
            }
            if request.interactive.is_some() {
                return Err(AppError::BadArgs(
                    "interactive only applies to renderer credentials".into(),
                ));
            }
            if request.software_rendering.is_some() {
                return Err(AppError::BadArgs(
                    "software_rendering only applies to renderer credentials".into(),
                ));
            }
        }
        if !matches!(&request.method, ReadMethod::SubmoduleDisplayUrl)
            && request.submodule_path.is_some()
        {
            return Err(AppError::BadArgs(
                "submodule_path only applies to submodule URL reads".into(),
            ));
        }
        if !matches!(&request.method, ReadMethod::SafeRemoteUrl) && request.remote_name.is_some() {
            return Err(AppError::BadArgs(
                "remote_name only applies to remote URL reads".into(),
            ));
        }
        if !matches!(
            &request.method,
            ReadMethod::SymbolicRef | ReadMethod::RefLockContext
        ) && request.reference.is_some()
        {
            return Err(AppError::BadArgs(
                "reference only applies to symbolic or locked ref reads".into(),
            ));
        }
        if !matches!(&request.method, ReadMethod::RefLockContext)
            && request.expected_value.is_some()
        {
            return Err(AppError::BadArgs(
                "expected_value only applies to locked ref reads".into(),
            ));
        }
        let operation = if matches!(
            &request.method,
            ReadMethod::RepositoryType
                | ReadMethod::DirectoryExists
                | ReadMethod::PathExists
                | ReadMethod::CanonicalMutationPath
                | ReadMethod::TrustRepository
                | ReadMethod::SafeFetchRemotes
                | ReadMethod::Worktrees
                | ReadMethod::WorktreesFromGitDir
                | ReadMethod::ProtectedResources
                | ReadMethod::SafeRemoteUrl
                | ReadMethod::SymbolicRef
        ) && request.include_untracked.is_none()
            && request.prefixes.is_none()
            && request.branch.is_none()
            && request.commitish.is_none()
        {
            match request.method {
                ReadMethod::RepositoryType => BackendOperation::RepositoryType,
                ReadMethod::DirectoryExists => BackendOperation::DirectoryExists,
                ReadMethod::PathExists => BackendOperation::PathExists,
                ReadMethod::CanonicalMutationPath => BackendOperation::CanonicalMutationPath,
                ReadMethod::TrustRepository => BackendOperation::TrustRepository,
                ReadMethod::SafeFetchRemotes => BackendOperation::SafeFetchRemotes,
                ReadMethod::Worktrees => BackendOperation::Worktrees,
                ReadMethod::WorktreesFromGitDir => BackendOperation::WorktreesFromGitDir,
                ReadMethod::ProtectedResources => BackendOperation::ProtectedResources,
                ReadMethod::SafeRemoteUrl => BackendOperation::SafeRemoteUrl(
                    request
                        .remote_name
                        .ok_or_else(|| AppError::BadArgs("remote name is required".into()))?,
                ),
                ReadMethod::SymbolicRef => BackendOperation::SymbolicRef(
                    request
                        .reference
                        .ok_or_else(|| AppError::BadArgs("symbolic ref is required".into()))?,
                ),
                _ => unreachable!(),
            }
        } else {
            BackendOperation::Repository(match request.method {
                ReadMethod::GitAuthorIdentity | ReadMethod::GitCommitterIdentity
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none() =>
                {
                    Operation::GitEffectiveIdentity {
                        role: match request.method {
                            ReadMethod::GitAuthorIdentity => {
                                desktop_backend::GitIdentityRole::Author
                            }
                            ReadMethod::GitCommitterIdentity => {
                                desktop_backend::GitIdentityRole::Committer
                            }
                            _ => unreachable!(),
                        },
                        environment: request.environment.unwrap_or_default(),
                    }
                }
                ReadMethod::SubmoduleDisplayUrl
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none() =>
                {
                    Operation::SubmoduleDisplayUrl {
                        path: request.submodule_path.ok_or_else(|| {
                            AppError::BadArgs("submodule path is required".into())
                        })?,
                    }
                }
                ReadMethod::GitDescription
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none() =>
                {
                    Operation::GitDescription
                }
                ReadMethod::GitReadSetting
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none() =>
                {
                    let key = request
                        .key
                        .ok_or_else(|| AppError::BadArgs("setting key is required".into()))?;
                    let key = serde_json::from_value(Value::String(key))
                        .map_err(|_| AppError::BadArgs("unsupported Git setting".into()))?;
                    Operation::GitReadSetting {
                        key,
                        only_local: request.only_local.unwrap_or(false),
                        canonical_bool: request.canonical_bool.unwrap_or(false),
                    }
                }
                ReadMethod::LfsStatus
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none() =>
                {
                    Operation::LfsStatus { paths: vec![] }
                }
                ReadMethod::LfsFileTracking
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none() =>
                {
                    Operation::LfsFileTracking {
                        paths: request
                            .paths
                            .ok_or_else(|| AppError::BadArgs("paths are required".into()))?,
                    }
                }
                ReadMethod::Snapshot
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none() =>
                {
                    Operation::Snapshot
                }
                ReadMethod::GitIdentityValue
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none() =>
                {
                    let key = request
                        .key
                        .ok_or_else(|| AppError::BadArgs("identity key is required".into()))?;
                    if !matches!(key.as_str(), "user.name" | "user.email") {
                        return Err(AppError::BadArgs("unsupported Git identity field".into()));
                    }
                    Operation::GitIdentityValue {
                        key,
                        only_local: request.only_local.unwrap_or(false),
                    }
                }
                ReadMethod::Status
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none() =>
                {
                    Operation::Status
                }
                ReadMethod::StatusDetailed
                    if request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none() =>
                {
                    Operation::StatusDetailed {
                        include_untracked: request.include_untracked.unwrap_or(true),
                    }
                }
                ReadMethod::IndexChanges
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none() =>
                {
                    Operation::IndexChanges
                }
                ReadMethod::RendererRecentBranches | ReadMethod::RendererStashLog
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none() =>
                {
                    match request.method {
                        ReadMethod::RendererRecentBranches => Operation::RendererRecentBranches,
                        ReadMethod::RendererStashLog => Operation::RendererStashLog,
                        _ => unreachable!(),
                    }
                }
                ReadMethod::RendererBranchCheckouts
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none() =>
                {
                    Operation::RendererBranchCheckouts {
                        after_date: request
                            .after_date
                            .ok_or_else(|| AppError::BadArgs("after_date is required".into()))?,
                    }
                }
                ReadMethod::RendererTagRefs
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none() =>
                {
                    Operation::RendererTagRefs
                }
                ReadMethod::RendererCommitChanges
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none() =>
                {
                    Operation::RendererCommitChanges {
                        revision: request
                            .commitish
                            .ok_or_else(|| AppError::BadArgs("commitish is required".into()))?,
                    }
                }
                ReadMethod::RefLockContext
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none()
                        && request.paths.is_none() =>
                {
                    Operation::RefLockContext {
                        reference: request
                            .reference
                            .ok_or_else(|| AppError::BadArgs("reference is required".into()))?,
                        expected_value: request.expected_value.ok_or_else(|| {
                            AppError::BadArgs("expected value is required".into())
                        })?,
                    }
                }
                ReadMethod::AssistedCommitGitPath
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none()
                        && request.paths.is_none()
                        && request.reference.is_none()
                        && request.expected_value.is_none() =>
                {
                    Operation::AssistedCommitGitPath {
                        git_path: request
                            .git_path
                            .ok_or_else(|| AppError::BadArgs("git_path is required".into()))?,
                    }
                }
                ReadMethod::AssistedCommitSafety
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none()
                        && request.paths.is_none()
                        && request.reference.is_none()
                        && request.expected_value.is_none() =>
                {
                    Operation::AssistedCommitSafety
                }
                ReadMethod::AssistedCommitConfig
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none()
                        && request.paths.is_none()
                        && request.reference.is_none()
                        && request.expected_value.is_none() =>
                {
                    Operation::AssistedCommitConfig
                }
                ReadMethod::AssistedCommitRefs
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none()
                        && request.paths.is_none()
                        && request.reference.is_none()
                        && request.expected_value.is_none() =>
                {
                    Operation::AssistedCommitRefs
                }
                ReadMethod::AssistedCommitIndexEntries
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none()
                        && request.paths.is_none()
                        && request.reference.is_none()
                        && request.expected_value.is_none() =>
                {
                    Operation::AssistedCommitIndexEntries
                }
                ReadMethod::AssistedCommitIndexState
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none()
                        && request.revisions.is_none()
                        && request.after_date.is_none()
                        && request.limit.is_none()
                        && request.skip.is_none()
                        && request.first_parent.is_none()
                        && request.exclude_remotes.is_none()
                        && request.range.is_none()
                        && request.kind.is_none()
                        && request.key.is_none()
                        && request.only_local.is_none()
                        && request.canonical_bool.is_none()
                        && request.filter.is_none()
                        && request.tree.is_none()
                        && request.sha.is_none()
                        && request.git_path.is_none()
                        && request.paths.is_none()
                        && request.submodule_path.is_none()
                        && request.remote_name.is_none()
                        && request.reference.is_none()
                        && request.expected_value.is_none()
                        && request.environment.is_none() =>
                {
                    Operation::AssistedCommitIndexState {
                        path: request
                            .path
                            .ok_or_else(|| AppError::BadArgs("path is required".into()))?,
                    }
                }
                ReadMethod::AssistedCommitHead
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none()
                        && request.paths.is_none()
                        && request.reference.is_none()
                        && request.expected_value.is_none() =>
                {
                    Operation::AssistedCommitHead {
                        environment: request.environment.unwrap_or_default(),
                    }
                }
                ReadMethod::AssistedCommitTreeEntry
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none()
                        && request.revisions.is_none()
                        && request.after_date.is_none()
                        && request.limit.is_none()
                        && request.skip.is_none()
                        && request.first_parent.is_none()
                        && request.exclude_remotes.is_none()
                        && request.range.is_none()
                        && request.kind.is_none()
                        && request.key.is_none()
                        && request.only_local.is_none()
                        && request.canonical_bool.is_none()
                        && request.filter.is_none()
                        && request.sha.is_none()
                        && request.git_path.is_none()
                        && request.paths.is_none()
                        && request.submodule_path.is_none()
                        && request.remote_name.is_none()
                        && request.reference.is_none()
                        && request.expected_value.is_none() =>
                {
                    Operation::AssistedCommitTreeEntry {
                        tree: request
                            .tree
                            .ok_or_else(|| AppError::BadArgs("tree is required".into()))?,
                        path: request
                            .path
                            .ok_or_else(|| AppError::BadArgs("path is required".into()))?,
                        environment: request.environment.unwrap_or_default(),
                    }
                }
                ReadMethod::AssistedCommitBlob
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none()
                        && request.revisions.is_none()
                        && request.after_date.is_none()
                        && request.limit.is_none()
                        && request.skip.is_none()
                        && request.first_parent.is_none()
                        && request.exclude_remotes.is_none()
                        && request.range.is_none()
                        && request.kind.is_none()
                        && request.key.is_none()
                        && request.only_local.is_none()
                        && request.canonical_bool.is_none()
                        && request.filter.is_none()
                        && request.tree.is_none()
                        && request.path.is_none()
                        && request.git_path.is_none()
                        && request.paths.is_none()
                        && request.submodule_path.is_none()
                        && request.remote_name.is_none()
                        && request.reference.is_none()
                        && request.expected_value.is_none() =>
                {
                    Operation::AssistedCommitBlob {
                        sha: request
                            .sha
                            .ok_or_else(|| AppError::BadArgs("sha is required".into()))?,
                        environment: request.environment.unwrap_or_default(),
                    }
                }
                ReadMethod::AssistedCommitAttributeSource
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none()
                        && request.revisions.is_none()
                        && request.after_date.is_none()
                        && request.limit.is_none()
                        && request.skip.is_none()
                        && request.first_parent.is_none()
                        && request.exclude_remotes.is_none()
                        && request.range.is_none()
                        && request.kind.is_none()
                        && request.key.is_none()
                        && request.only_local.is_none()
                        && request.canonical_bool.is_none()
                        && request.filter.is_none()
                        && request.tree.is_none()
                        && request.sha.is_none()
                        && request.path.is_none()
                        && request.git_path.is_none()
                        && request.paths.is_none()
                        && request.submodule_path.is_none()
                        && request.remote_name.is_none()
                        && request.reference.is_none()
                        && request.expected_value.is_none() =>
                {
                    Operation::AssistedCommitAttributeSource {
                        variable: request
                            .variable
                            .ok_or_else(|| AppError::BadArgs("variable is required".into()))?,
                        environment: request.environment.unwrap_or_default(),
                    }
                }
                ReadMethod::AssistedCommitHashBlob
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none()
                        && request.revisions.is_none()
                        && request.after_date.is_none()
                        && request.limit.is_none()
                        && request.skip.is_none()
                        && request.first_parent.is_none()
                        && request.exclude_remotes.is_none()
                        && request.range.is_none()
                        && request.kind.is_none()
                        && request.key.is_none()
                        && request.only_local.is_none()
                        && request.canonical_bool.is_none()
                        && request.filter.is_none()
                        && request.tree.is_none()
                        && request.sha.is_none()
                        && request.git_path.is_none()
                        && request.paths.is_none()
                        && request.submodule_path.is_none()
                        && request.remote_name.is_none()
                        && request.reference.is_none()
                        && request.expected_value.is_none() =>
                {
                    Operation::AssistedCommitHashBlob {
                        bytes_base64: request
                            .bytes_base64
                            .ok_or_else(|| AppError::BadArgs("bytes_base64 is required".into()))?,
                        snapshot_id: request.snapshot_id,
                        size: request.size,
                        path: request.path,
                        environment: request.environment.unwrap_or_default(),
                    }
                }
                ReadMethod::AssistedCommitVerifyCreatedCommit
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none()
                        && request.revisions.is_none()
                        && request.after_date.is_none()
                        && request.limit.is_none()
                        && request.skip.is_none()
                        && request.first_parent.is_none()
                        && request.exclude_remotes.is_none()
                        && request.range.is_none()
                        && request.kind.is_none()
                        && request.key.is_none()
                        && request.only_local.is_none()
                        && request.canonical_bool.is_none()
                        && request.filter.is_none()
                        && request.path.is_none()
                        && request.git_path.is_none()
                        && request.paths.is_none()
                        && request.submodule_path.is_none()
                        && request.remote_name.is_none()
                        && request.reference.is_none()
                        && request.expected_value.is_none()
                        && request.bytes_base64.is_none() =>
                {
                    Operation::AssistedCommitVerifyCreatedCommit {
                        sha: request
                            .sha
                            .ok_or_else(|| AppError::BadArgs("sha is required".into()))?,
                        parent: request.parent,
                        tree: request
                            .tree
                            .ok_or_else(|| AppError::BadArgs("tree is required".into()))?,
                        environment: request.environment.unwrap_or_default(),
                    }
                }
                ReadMethod::AssistedCommitCreate => Operation::AssistedCommitCreate {
                    message_base64: request
                        .message_base64
                        .ok_or_else(|| AppError::BadArgs("message_base64 is required".into()))?,
                    skip_hooks: request.skip_hooks.unwrap_or(false),
                    sign_off: request.sign_off.unwrap_or(false),
                    allow_empty: request.allow_empty.unwrap_or(false),
                    environment: request.environment.unwrap_or_default(),
                    interactive_hook_decision: request.interactive_hook_decision.unwrap_or(false),
                },
                ReadMethod::AssistedCommitValidateMessages
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none()
                        && request.revisions.is_none()
                        && request.after_date.is_none()
                        && request.limit.is_none()
                        && request.skip.is_none()
                        && request.first_parent.is_none()
                        && request.exclude_remotes.is_none()
                        && request.range.is_none()
                        && request.kind.is_none()
                        && request.key.is_none()
                        && request.only_local.is_none()
                        && request.canonical_bool.is_none()
                        && request.filter.is_none()
                        && request.tree.is_none()
                        && request.sha.is_none()
                        && request.path.is_none()
                        && request.git_path.is_none()
                        && request.paths.is_none()
                        && request.submodule_path.is_none()
                        && request.remote_name.is_none()
                        && request.reference.is_none()
                        && request.expected_value.is_none()
                        && request.bytes_base64.is_none()
                        && request.parent.is_none() =>
                {
                    Operation::AssistedCommitValidateMessages {
                        initial_sha: request.initial_sha,
                        trees: request
                            .trees
                            .ok_or_else(|| AppError::BadArgs("trees are required".into()))?,
                        messages: request
                            .messages
                            .ok_or_else(|| AppError::BadArgs("messages are required".into()))?,
                        sign_off: request.sign_off.unwrap_or(false),
                        environment: request.environment.unwrap_or_default(),
                    }
                }
                ReadMethod::AssistedCommitPrivateTip
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none()
                        && request.paths.is_none()
                        && request.reference.is_none()
                        && request.expected_value.is_none() =>
                {
                    Operation::AssistedCommitPrivateTip {
                        environment: request.environment.unwrap_or_default(),
                    }
                }
                ReadMethod::AssistedCommitFrozenDiff
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none()
                        && request.revisions.is_none()
                        && request.after_date.is_none()
                        && request.limit.is_none()
                        && request.skip.is_none()
                        && request.first_parent.is_none()
                        && request.exclude_remotes.is_none()
                        && request.range.is_none()
                        && request.kind.is_none()
                        && request.key.is_none()
                        && request.only_local.is_none()
                        && request.canonical_bool.is_none()
                        && request.filter.is_none()
                        && request.sha.is_none()
                        && request.path.is_none()
                        && request.git_path.is_none()
                        && request.submodule_path.is_none()
                        && request.remote_name.is_none()
                        && request.reference.is_none()
                        && request.expected_value.is_none()
                        && request.bytes_base64.is_none()
                        && request.parent.is_none()
                        && request.entries.is_none()
                        && request.index_entries_base64.is_none()
                        && request.include_index.is_none()
                        && request.use_environment_index.is_none() =>
                {
                    Operation::AssistedCommitFrozenDiff {
                        base: request
                            .base
                            .ok_or_else(|| AppError::BadArgs("base is required".into()))?,
                        tree: request
                            .tree
                            .ok_or_else(|| AppError::BadArgs("tree is required".into()))?,
                        paths: request
                            .paths
                            .ok_or_else(|| AppError::BadArgs("paths are required".into()))?,
                        environment: request.environment.unwrap_or_default(),
                    }
                }
                ReadMethod::AssistedCommitCertifyDiff
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none()
                        && request.revisions.is_none()
                        && request.paths.is_none()
                        && request.after_date.is_none()
                        && request.limit.is_none()
                        && request.skip.is_none()
                        && request.first_parent.is_none()
                        && request.exclude_remotes.is_none()
                        && request.range.is_none()
                        && request.kind.is_none()
                        && request.key.is_none()
                        && request.only_local.is_none()
                        && request.canonical_bool.is_none()
                        && request.filter.is_none()
                        && request.sha.is_none()
                        && request.tree.is_none()
                        && request.git_path.is_none()
                        && request.submodule_path.is_none()
                        && request.remote_name.is_none()
                        && request.reference.is_none()
                        && request.expected_value.is_none()
                        && request.bytes_base64.is_none()
                        && request.parent.is_none()
                        && request.entries.is_none()
                        && request.index_entries_base64.is_none()
                        && request.include_index.is_none()
                        && request.use_environment_index.is_none() =>
                {
                    Operation::AssistedCommitCertifyDiff {
                        base: request.base,
                        path: request
                            .path
                            .ok_or_else(|| AppError::BadArgs("path is required".into()))?,
                        environment: request.environment.unwrap_or_default(),
                    }
                }
                ReadMethod::AssistedCommitNativeFullConversion
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none()
                        && request.revisions.is_none()
                        && request.paths.is_none()
                        && request.after_date.is_none()
                        && request.limit.is_none()
                        && request.skip.is_none()
                        && request.first_parent.is_none()
                        && request.exclude_remotes.is_none()
                        && request.range.is_none()
                        && request.kind.is_none()
                        && request.key.is_none()
                        && request.only_local.is_none()
                        && request.canonical_bool.is_none()
                        && request.filter.is_none()
                        && request.sha.is_none()
                        && request.tree.is_none()
                        && request.git_path.is_none()
                        && request.submodule_path.is_none()
                        && request.remote_name.is_none()
                        && request.reference.is_none()
                        && request.expected_value.is_none()
                        && request.parent.is_none()
                        && request.entries.is_none()
                        && request.index_entries_base64.is_none()
                        && request.include_index.is_none()
                        && request.use_environment_index.is_none() =>
                {
                    Operation::AssistedCommitNativeFullConversion {
                        base_tree: request
                            .base
                            .ok_or_else(|| AppError::BadArgs("base is required".into()))?,
                        revision: request
                            .revision
                            .ok_or_else(|| AppError::BadArgs("revision is required".into()))?,
                        path: request
                            .path
                            .ok_or_else(|| AppError::BadArgs("path is required".into()))?,
                        bytes_base64: request
                            .bytes_base64
                            .ok_or_else(|| AppError::BadArgs("bytes_base64 is required".into()))?,
                        snapshot_id: request.snapshot_id,
                        size: request.size,
                        mode: request
                            .mode
                            .ok_or_else(|| AppError::BadArgs("mode is required".into()))?,
                        filter_output: request.filter_output.unwrap_or_default(),
                        environment: request.environment.unwrap_or_default(),
                    }
                }
                ReadMethod::AssistedCommitCaptureConfig
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none()
                        && request.revisions.is_none()
                        && request.after_date.is_none()
                        && request.limit.is_none()
                        && request.skip.is_none()
                        && request.first_parent.is_none()
                        && request.exclude_remotes.is_none()
                        && request.range.is_none()
                        && request.kind.is_none()
                        && request.key.is_none()
                        && request.only_local.is_none()
                        && request.canonical_bool.is_none()
                        && request.filter.is_none()
                        && request.tree.is_none()
                        && request.sha.is_none()
                        && request.path.is_none()
                        && request.git_path.is_none()
                        && request.paths.is_none()
                        && request.submodule_path.is_none()
                        && request.remote_name.is_none()
                        && request.reference.is_none()
                        && request.expected_value.is_none() =>
                {
                    Operation::AssistedCommitCaptureConfig {
                        environment: request.environment.unwrap_or_default(),
                    }
                }
                ReadMethod::AssistedCommitIndexTree
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none()
                        && request.revisions.is_none()
                        && request.after_date.is_none()
                        && request.limit.is_none()
                        && request.skip.is_none()
                        && request.first_parent.is_none()
                        && request.exclude_remotes.is_none()
                        && request.range.is_none()
                        && request.kind.is_none()
                        && request.key.is_none()
                        && request.only_local.is_none()
                        && request.canonical_bool.is_none()
                        && request.filter.is_none()
                        && request.tree.is_none()
                        && request.sha.is_none()
                        && request.path.is_none()
                        && request.git_path.is_none()
                        && request.paths.is_none()
                        && request.submodule_path.is_none()
                        && request.remote_name.is_none()
                        && request.reference.is_none()
                        && request.expected_value.is_none() =>
                {
                    Operation::AssistedCommitIndexTree {
                        base: request.base,
                        entries: request.entries.unwrap_or_default(),
                        index_entries_base64: request.index_entries_base64,
                        include_index: request.include_index.unwrap_or(false),
                        use_environment_index: request.use_environment_index.unwrap_or(false),
                        environment: request.environment.unwrap_or_default(),
                    }
                }
                ReadMethod::AssistedCommitTreeRevision
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none()
                        && request.revisions.is_none()
                        && request.after_date.is_none()
                        && request.limit.is_none()
                        && request.skip.is_none()
                        && request.first_parent.is_none()
                        && request.exclude_remotes.is_none()
                        && request.range.is_none()
                        && request.kind.is_none()
                        && request.key.is_none()
                        && request.only_local.is_none()
                        && request.canonical_bool.is_none()
                        && request.filter.is_none()
                        && request.tree.is_none()
                        && request.sha.is_none()
                        && request.path.is_none()
                        && request.git_path.is_none()
                        && request.paths.is_none()
                        && request.submodule_path.is_none()
                        && request.remote_name.is_none()
                        && request.reference.is_none()
                        && request.expected_value.is_none() =>
                {
                    Operation::AssistedCommitTreeRevision {
                        revision: request
                            .revision
                            .ok_or_else(|| AppError::BadArgs("revision is required".into()))?,
                        environment: request.environment.unwrap_or_default(),
                    }
                }
                ReadMethod::AssistedCommitDiffDriver
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none()
                        && request.revisions.is_none()
                        && request.after_date.is_none()
                        && request.limit.is_none()
                        && request.skip.is_none()
                        && request.first_parent.is_none()
                        && request.exclude_remotes.is_none()
                        && request.range.is_none()
                        && request.kind.is_none()
                        && request.key.is_none()
                        && request.only_local.is_none()
                        && request.canonical_bool.is_none()
                        && request.filter.is_none()
                        && request.tree.is_none()
                        && request.sha.is_none()
                        && request.git_path.is_none()
                        && request.paths.is_none()
                        && request.submodule_path.is_none()
                        && request.remote_name.is_none()
                        && request.reference.is_none()
                        && request.expected_value.is_none() =>
                {
                    Operation::AssistedCommitDiffDriver {
                        path: request
                            .path
                            .ok_or_else(|| AppError::BadArgs("path is required".into()))?,
                        environment: request.environment.unwrap_or_default(),
                    }
                }
                ReadMethod::RendererCredential
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none()
                        && request.revisions.is_none()
                        && request.paths.is_none()
                        && request.path.is_none()
                        && request.tree.is_none()
                        && request.sha.is_none()
                        && request.environment.is_none()
                        && request.bytes_base64.is_none() =>
                {
                    Operation::RendererCredential {
                        command: request
                            .command
                            .ok_or_else(|| AppError::BadArgs("command is required".into()))?,
                        input_base64: request
                            .input_base64
                            .ok_or_else(|| AppError::BadArgs("input_base64 is required".into()))?,
                        interactive: request.interactive.unwrap_or(false),
                        software_rendering: request.software_rendering.unwrap_or(false),
                    }
                }
                ReadMethod::RendererHooks
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none()
                        && request.revisions.is_none()
                        && request.after_date.is_none()
                        && request.limit.is_none()
                        && request.skip.is_none()
                        && request.first_parent.is_none()
                        && request.exclude_remotes.is_none()
                        && request.range.is_none()
                        && request.kind.is_none()
                        && request.key.is_none()
                        && request.only_local.is_none()
                        && request.canonical_bool.is_none()
                        && request.git_path.is_none()
                        && request.paths.is_none()
                        && request.submodule_path.is_none()
                        && request.remote_name.is_none()
                        && request.reference.is_none()
                        && request.expected_value.is_none() =>
                {
                    Operation::RendererHooks {
                        filter: request.filter,
                        environment: request.environment.unwrap_or_default(),
                    }
                }
                ReadMethod::RendererCommit
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none() =>
                {
                    Operation::RendererCommit {
                        revision: request
                            .commitish
                            .ok_or_else(|| AppError::BadArgs("commitish is required".into()))?,
                    }
                }
                ReadMethod::RendererAuthors
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none() =>
                {
                    Operation::RendererAuthors {
                        revisions: request
                            .revisions
                            .ok_or_else(|| AppError::BadArgs("revisions are required".into()))?,
                    }
                }
                ReadMethod::RendererHistory
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none() =>
                {
                    Operation::RendererHistory {
                        revision: request.commitish,
                        limit: request.limit,
                        skip: request.skip,
                        first_parent: request.first_parent.unwrap_or(false),
                        exclude_remotes: request.exclude_remotes.unwrap_or(false),
                    }
                }
                ReadMethod::StatusContext
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none() =>
                {
                    Operation::StatusContext
                }
                ReadMethod::RendererLastFetch
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none() =>
                {
                    Operation::RendererLastFetch
                }
                ReadMethod::RendererCherryPickState
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none() =>
                {
                    Operation::RendererCherryPickState
                }
                ReadMethod::RendererRebaseState
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none() =>
                {
                    Operation::RendererRebaseState
                }
                ReadMethod::StatusConflictDetails
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none() =>
                {
                    Operation::StatusConflictDetails {
                        kind: request
                            .kind
                            .ok_or_else(|| AppError::BadArgs("kind is required".into()))?,
                    }
                }
                ReadMethod::BranchEnumeration
                    if request.include_untracked.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none() =>
                {
                    Operation::BranchEnumeration {
                        prefixes: request.prefixes.unwrap_or_default(),
                    }
                }
                ReadMethod::BranchMerged
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.commitish.is_none() =>
                {
                    Operation::BranchMerged {
                        branch: request
                            .branch
                            .ok_or_else(|| AppError::BadArgs("branch is required".into()))?,
                    }
                }
                ReadMethod::BranchPointsAt
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none() =>
                {
                    Operation::BranchPointsAt {
                        commitish: request
                            .commitish
                            .ok_or_else(|| AppError::BadArgs("commitish is required".into()))?,
                    }
                }
                ReadMethod::AheadBehind
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none() =>
                {
                    Operation::AheadBehind {
                        range: request
                            .range
                            .ok_or_else(|| AppError::BadArgs("range is required".into()))?,
                    }
                }
                ReadMethod::RevisionList
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none() =>
                {
                    Operation::RevisionList {
                        range: request
                            .range
                            .ok_or_else(|| AppError::BadArgs("range is required".into()))?,
                    }
                }
                ReadMethod::HasMergeCommits
                    if request.include_untracked.is_none()
                        && request.prefixes.is_none()
                        && request.branch.is_none()
                        && request.commitish.is_none() =>
                {
                    Operation::HasMergeCommits {
                        range: request
                            .range
                            .ok_or_else(|| AppError::BadArgs("range is required".into()))?,
                    }
                }
                _ => {
                    return Err(AppError::BadArgs(
                        "invalid options for repository read".into(),
                    ));
                }
            })
        };
        let duration = request.deadline_ms.unwrap_or(maximum);
        if !(1..=maximum).contains(&duration) {
            return Err(AppError::BadArgs(format!(
                "deadline_ms must be between 1 and {maximum}"
            )));
        }
        let token = Cancellation::default();
        if let Some(id) = request.request_id {
            let mut jobs = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
            if jobs.len() >= self.capacity || jobs.contains_key(&id) {
                return Err(AppError::Coded {
                    code: "EBUSY".into(),
                    message: "backend read queue is full or request ID is already active".into(),
                });
            }
            jobs.insert(id, token.clone());
        }
        Ok(ReadJob {
            path: request.repository_path,
            operation,
            token,
            id: request.request_id,
            jobs: self.jobs.clone(),
            deadline: Instant::now() + Duration::from_millis(duration),
        })
    }

    pub fn cancel(&self, args: &[Value]) -> Result<()> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Cancel {
            request_id: uuid::Uuid,
        }
        let [value] = args else {
            return Err(AppError::BadArgs(
                "backend cancel requires one request".into(),
            ));
        };
        let request: Cancel = serde_json::from_value(value.clone())?;
        if let Some(token) = self
            .jobs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&request.request_id)
        {
            token.cancel();
        }
        Ok(())
    }

    pub fn cancel_all(&self) {
        for token in self.jobs.lock().unwrap_or_else(|e| e.into_inner()).values() {
            token.cancel();
        }
    }

    #[cfg(test)]
    pub fn read(&self, job: ReadJob) -> Result<Value> {
        std::thread::scope(|scope| {
            std::thread::Builder::new()
                .stack_size(8 * 1024 * 1024)
                .spawn_scoped(scope, || self.read_with_progress(job, None))
                .unwrap()
                .join()
                .unwrap()
        })
    }

    pub fn read_with_progress(
        &self,
        job: ReadJob,
        progress: Option<Arc<dyn Fn(desktop_backend::hook_progress::CommitEvent) + Send + Sync>>,
    ) -> Result<Value> {
        let progress = if request_progress_operations(&job.operation) {
            progress
        } else {
            None
        };
        let token = job.token.clone();
        let identity_write = matches!(
            job.operation,
            BackendOperation::GitInfo(
                GitInfoOperation::Set {
                    key: GlobalGitKey::Name | GlobalGitKey::Email,
                    ..
                } | GitInfoOperation::SetRepository { .. }
                    | GitInfoOperation::UnsetRepository { .. }
            )
        );
        let settings_write = matches!(
            job.operation,
            BackendOperation::GitInfo(GitInfoOperation::Set {
                key: GlobalGitKey::DefaultBranch,
                ..
            })
        );
        let config_path_write = matches!(
            job.operation,
            BackendOperation::GitInfo(GitInfoOperation::GlobalConfigPath {})
        );
        let description_write = matches!(
            job.operation,
            BackendOperation::GitInfo(GitInfoOperation::SetDescription { .. })
        );
        let creation_write = matches!(
            job.operation,
            BackendOperation::GitInfo(
                GitInfoOperation::WriteCreationFile { .. } | GitInfoOperation::InitialCommit { .. }
            )
        );
        let remote_write = matches!(
            job.operation,
            BackendOperation::GitInfo(GitInfoOperation::ManageRemote { .. })
        );
        let gitignore_write = matches!(
            job.operation,
            BackendOperation::GitInfo(GitInfoOperation::GitIgnore {
                action: desktop_backend::GitIgnoreAction::Save { .. }
                    | desktop_backend::GitIgnoreAction::Append { .. },
                ..
            })
        );
        let discard_write = matches!(
            job.operation,
            BackendOperation::GitInfo(GitInfoOperation::ReviewedDiscard {
                operation: Operation::Discard { .. }
                    | Operation::DiscardBatch { .. }
                    | Operation::UndoDiscard { .. }
                    | Operation::ForgetDiscard { .. }
                    | Operation::StageConflict { .. }
                    | Operation::ResolveConflict { .. }
                    | Operation::RendererWriteWorkingFile { .. },
                ..
            })
        );
        let recovery_write = matches!(
            job.operation,
            BackendOperation::GitInfo(
                GitInfoOperation::AbortGitOperation { .. }
                    | GitInfoOperation::UpdateRefTransaction { .. }
                    | GitInfoOperation::FinishMergeCommit { .. }
                    | GitInfoOperation::ContinueCherryPick {
                        operation: Operation::RendererCherryPickContinue { .. },
                        ..
                    }
                    | GitInfoOperation::StartCherryPick {
                        operation: Operation::RendererCherryPickStart { .. },
                        ..
                    }
                    | GitInfoOperation::ContinueRebase {
                        operation: Operation::RendererRebaseContinue { .. },
                        ..
                    }
                    | GitInfoOperation::StartRebase {
                        operation: Operation::RendererRebaseStart { .. },
                        ..
                    }
                    | GitInfoOperation::StartMerge {
                        operation: Operation::RendererMergeStart { .. },
                        ..
                    }
                    | GitInfoOperation::MixedReset {
                        operation: Operation::RendererMixedReset { .. },
                        ..
                    }
                    | GitInfoOperation::Reset {
                        operation: Operation::RendererReset { .. },
                        ..
                    }
                    | GitInfoOperation::FastForwardBranches {
                        operation: Operation::RendererFastForward { .. },
                        ..
                    }
                    | GitInfoOperation::FetchRemote {
                        operation: Operation::RendererFetch { .. }
                            | Operation::RendererPull { .. }
                            | Operation::RendererPush { .. }
                            | Operation::RendererRemoteHead { .. },
                        ..
                    }
                    | GitInfoOperation::WorktreeMutation {
                        operation: Operation::RendererWorktreeApply { .. },
                        ..
                    }
                    | GitInfoOperation::BranchCreation {
                        operation: Operation::CreateBranch { .. },
                        ..
                    }
                    | GitInfoOperation::BranchDeletion {
                        operation: Operation::DeleteBranch { .. },
                        ..
                    }
                    | GitInfoOperation::RemoteBranchDeletion {
                        operation: Operation::DeleteRemoteBranch { .. }
                            | Operation::RestoreRemoteTip { .. },
                        ..
                    }
                    | GitInfoOperation::BranchRename {
                        operation: Operation::RenameBranch { .. },
                        ..
                    }
                    | GitInfoOperation::StashWorkflow {
                        operation: Operation::RendererStashSave { .. }
                            | Operation::RendererStashPop { .. }
                            | Operation::RendererStashDrop { .. },
                        ..
                    }
                    | GitInfoOperation::BranchCheckout {
                        operation: Operation::Checkout { .. }
                            | Operation::RendererCheckoutDirect { .. }
                            | Operation::RendererDetach { .. },
                        ..
                    }
                    | GitInfoOperation::RevertCommit {
                        operation: Operation::RendererRevert { .. },
                        ..
                    }
            )
        );
        let checkpoint_write = matches!(
            job.operation,
            BackendOperation::GitInfo(GitInfoOperation::CommitCheckpoint {
                operation: Operation::PrepareSelectedCommit { .. }
                    | Operation::PublishSelectedCommit { .. }
                    | Operation::RecoverPublishedCommitCheckpoint { .. }
                    | Operation::CloseUnchangedCommitCheckpoint { .. }
                    | Operation::ForgetCommitCheckpoint { .. },
                ..
            })
        );
        let initialization = matches!(
            job.operation,
            BackendOperation::GitInfo(GitInfoOperation::InitializeRepository { .. })
        );
        let clone_write = matches!(
            job.operation,
            BackendOperation::GitInfo(
                GitInfoOperation::Clone { .. }
                    | GitInfoOperation::CloneSelected { .. }
                    | GitInfoOperation::RecoverClone { .. }
            )
        );
        let lfs_write = matches!(
            job.operation,
            BackendOperation::GitInfo(
                GitInfoOperation::LfsInstall { .. } | GitInfoOperation::LfsInstallRepository { .. }
            )
        );
        let work = token.clone().scope(async {
            if token.is_cancelled() { return Err(AppError::Coded { code: "cancelled".into(), message: "backend operation cancelled before start".into() }); }
            let remaining = job.deadline.saturating_duration_since(Instant::now());
            let work = async {
                let (operation, scoped) = match job.operation.clone() {
                    BackendOperation::RepositoryType => {
                        let path = desktop_backend::user_host_path(desktop_backend::GitPath::Text(job.path.clone())).map_err(|error| AppError::msg(error.to_string()))?;
                        return desktop_backend::repository_type(&path).await.map_err(|error| AppError::msg(error.to_string()))
                    }
                    BackendOperation::DirectoryExists => {
                        let path = desktop_backend::user_host_path(desktop_backend::GitPath::Text(job.path.clone())).map_err(|error| AppError::msg(error.to_string()))?;
                        return desktop_backend::directory_exists(&path).await.map(serde_json::Value::Bool).map_err(|error| AppError::msg(error.to_string()))
                    }
                    BackendOperation::PathExists => {
                        let path = desktop_backend::user_host_path(desktop_backend::GitPath::Text(job.path.clone())).map_err(|error| AppError::msg(error.to_string()))?;
                        return desktop_backend::path_exists(&path).await.map(serde_json::Value::Bool).map_err(|error| AppError::msg(error.to_string()))
                    }
                    BackendOperation::CanonicalMutationPath => return desktop_backend::canonical_mutation_path(Path::new(&job.path)).await.map(serde_json::Value::String).map_err(|error| AppError::msg(error.to_string())),
                    BackendOperation::TrustRepository => return desktop_backend::trust_repository(Path::new(&job.path)).await.map_err(|error| AppError::msg(error.to_string())),
                    BackendOperation::SafeFetchRemotes => return desktop_backend::safe_fetch_remotes(Path::new(&job.path)).await.map_err(|error| AppError::msg(error.to_string())),
                    BackendOperation::Worktrees => return desktop_backend::worktrees_at(Path::new(&job.path)).await.map_err(|error| AppError::msg(error.to_string())),
                    BackendOperation::WorktreesFromGitDir => return desktop_backend::worktrees_from_git_dir(Path::new(&job.path)).await.map_err(|error| AppError::msg(error.to_string())),
                    BackendOperation::ProtectedResources => return desktop_backend::protected_resources(Path::new(&job.path)).await.and_then(|resources| serde_json::to_value(resources).map_err(Into::into)).map_err(|error| AppError::msg(error.to_string())),
                    BackendOperation::SafeRemoteUrl(name) => return desktop_backend::safe_remote_url(Path::new(&job.path), &name).await.map_err(|error| AppError::msg(error.to_string())),
                    BackendOperation::SymbolicRef(reference) => return desktop_backend::symbolic_ref(Path::new(&job.path), &reference).await.map_err(|error| AppError::msg(error.to_string())),
                    BackendOperation::GitInfo(operation) => {
                        return match operation {
                            GitInfoOperation::Version {} => desktop_backend::git_version().await.map(serde_json::Value::String),
                            GitInfoOperation::GlobalConfigPath {} => desktop_backend::git_global_config_path().await.map(serde_json::Value::String),
                            GitInfoOperation::ResolveExecutable { command, path } => desktop_backend::resolve_executable(command, path).await,
                            GitInfoOperation::OpenCopilotApp { executable, repository_path } => desktop_backend::open_copilot_app(executable, repository_path).await,
                            GitInfoOperation::CopilotProbe { runtime_root } => desktop_backend::copilot_runtime_probe(runtime_root.as_deref(), self.copilot_runtime_root.as_deref()).await,
                            GitInfoOperation::RendererShellEnv { cwd, shell_kind } => desktop_backend::renderer_shell_env(cwd, shell_kind).await,
                            GitInfoOperation::AvailableEditors {} => desktop_backend::available_editors(desktop_backend::ExternalEditor::Automatic).await,
                            GitInfoOperation::AvailableTerminals {} => desktop_backend::available_terminals().await,
                            GitInfoOperation::ReleaseChangelog { channel, limit } => desktop_backend::release_changelog(channel, limit).await,
                            GitInfoOperation::ValidateCustomIntegration { path } => desktop_backend::validate_custom_integration_path(path).await,
                            GitInfoOperation::CloneDestinationStatus { path } => desktop_backend::clone_destination_status(Path::new(&path)).await.map(|status| serde_json::json!(status)),
                            GitInfoOperation::ParseWindowsIntegrationArguments { arguments } => desktop_backend::parse_windows_integration_arguments(arguments).await.map(|args| serde_json::json!(args)),
                            GitInfoOperation::ResolveMacosAppPath { bundle_id } => desktop_backend::resolve_macos_app_path(bundle_id).await.map(serde_json::Value::String),
                            GitInfoOperation::GitForWindowsInstallPath {} => desktop_backend::git_for_windows_install_path().await,
                            GitInfoOperation::WindowsCopilotInstallMetadata {} => desktop_backend::windows_copilot_install_metadata().await,
                            GitInfoOperation::CopilotListModels { account } => desktop_backend::copilot_list_models(account, self.copilot_runtime_root.as_deref()).await,
                            GitInfoOperation::CopilotQuotaSnapshots { account } => desktop_backend::copilot_quota_snapshots(account, self.copilot_runtime_root.as_deref()).await,
                            GitInfoOperation::OpenTerminal { repository_path, name, directory } => {
                                let requested = PathBuf::from(repository_path);
                                let canonical = desktop_backend::cancellation::blocking(move || Ok(requested.canonicalize()?)).await.map_err(|error| AppError::msg(error.to_string()))?;
                                let repo = Repository::open(&canonical).await.map_err(|error| AppError::msg(error.to_string()))?;
                                if repo.path() != canonical { return Err(AppError::msg("select a repository root, not a nested path")); }
                                repo.open_terminal(name, directory.into()).await
                            }
                            GitInfoOperation::OpenCustomTerminal { repository_path, terminal, directory } => {
                                let repo = self.open_exact_repository(&repository_path).await?;
                                repo.open_custom_terminal(terminal, directory.into()).await
                            }
                            GitInfoOperation::RevealRepository { repository_path } => {
                                let registry = self.registry.clone().ok_or_else(|| AppError::msg("Repository registry is unavailable"))?;
                                desktop_backend::reveal_registered_repository(registry, PathBuf::from(repository_path)).await
                            }
                            GitInfoOperation::OpenGlobalGitConfigEditor { name } => desktop_backend::open_global_git_config_editor(name).await,
                            GitInfoOperation::OpenCustomGlobalGitConfigEditor { editor } => desktop_backend::open_global_git_config_custom_editor(editor).await,
                            GitInfoOperation::OpenNamedEditor { repository_path, path, name } => {
                                let repo = self.open_exact_repository(&repository_path).await?;
                                repo.open_editor(path, desktop_backend::ExternalEditor::Named { name }).await
                            }
                            GitInfoOperation::OpenCustomEditor { repository_path, path, editor } => {
                                let repo = self.open_exact_repository(&repository_path).await?;
                                repo.open_desktop_custom_editor(path, editor).await
                            }
                            GitInfoOperation::Clone { url, path, branch, default_branch, recursive, report_progress, proxy, allow_protocol, config_parameters, account } => {
                                let destination = desktop_backend::directory_path(path).map_err(|error| AppError::msg(error.to_string()))?;
                                desktop_backend::clone_repository_with_options(&url, &destination, desktop_backend::CloneOptions {
                                    branch,
                                    default_branch,
                                    recursive,
                                    report_progress,
                                    proxy,
                                    allow_protocol,
                                    config_parameters,
                                    account,
                                }).await.map_err(|error| AppError::msg(error.to_string()))?;
                                return Ok(serde_json::Value::Null);
                            }
                            GitInfoOperation::CloneSelected { url, path, default_branch, account } => {
                                return self.clone_selected(url, path, default_branch, account).await;
                            }
                            GitInfoOperation::ListCloneRecoveries {} => {
                                let registry = self.registry.clone().ok_or_else(|| AppError::msg("Clone registry is unavailable"))?;
                                desktop_backend::cancellation::blocking(move || registry.clone_recovery_records()).await
                            }
                            GitInfoOperation::RecoverClone { recovery_id } => {
                                let registry = self.registry.clone().ok_or_else(|| AppError::msg("Clone registry is unavailable"))?;
                                let (record, staging) = desktop_backend::recover_selected_clone_with_staging(registry, &recovery_id).await.map_err(|error| AppError::msg(error.to_string()))?;
                                let mut value = serde_json::to_value(record).map_err(|_| AppError::msg("Clone was recovered and saved; inspect the destination before retrying"))?;
                                value.as_object_mut().ok_or_else(|| AppError::msg("Clone was recovered and saved; inspect the destination before retrying"))?
                                    .insert("retained_staging".into(), retained_clone_path(&staging));
                                return Ok(value);
                            }
                            GitInfoOperation::LfsStatus {} => {
                                let cwd = std::env::current_dir().map_err(|error| AppError::msg(error.to_string()))?;
                                desktop_backend::lfs_tool_status(&cwd).await
                            }
                            GitInfoOperation::LfsInstall { force } => {
                                let cwd = std::env::current_dir().map_err(|error| AppError::msg(error.to_string()))?;
                                desktop_backend::lfs_install(&cwd, desktop_backend::LfsInstallScope::Global, force, true, false).await
                            }
                            GitInfoOperation::LfsInstallRepository { repository_path, force } => {
                                let repo = Repository::open(Path::new(&repository_path)).await.map_err(|error| AppError::msg(error.to_string()))?;
                                repo.execute(Operation::LfsInstall { scope: desktop_backend::LfsInstallScope::Global, force, skip_repo: false, skip_smudge: false }).await
                            }
                            GitInfoOperation::SetDescription { repository_path, description } => {
                                let repo = Repository::open(Path::new(&repository_path)).await.map_err(|error| AppError::msg(error.to_string()))?;
                                repo.execute(Operation::SetGitDescription { description }).await
                            }
                            GitInfoOperation::WriteCreationFile { repository_path, kind, contents } => {
                                let repo = self.open_exact_repository(&repository_path).await?;
                                repo.execute(Operation::WriteCreationFile { kind, contents }).await
                            }
                            GitInfoOperation::GitIgnore { repository_path, action } => {
                                let repo = self.open_exact_repository(&repository_path).await?;
                                repo.execute(Operation::GitIgnore { action }).await
                            }
                            GitInfoOperation::ReleaseComparisonSnapshot { snapshot_id } => {
                                desktop_backend::comparison_snapshots::release_owned(&snapshot_id)
                            }
                            GitInfoOperation::ReviewedDiscard { repository_path, operation } => {
                                let mut repo = self.open_exact_repository(&repository_path).await?;
                                if matches!(operation, Operation::ConflictDetail { .. } | Operation::StageConflict { .. } | Operation::ResolveConflict { .. }) {
                                    if let Some(registry) = &self.registry { repo = repo.with_registry(registry.clone()); }
                                }
                                repo.execute(operation).await
                            }
                            GitInfoOperation::BranchCreation { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::BranchDeletion { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::RemoteBranchDeletion { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::BranchRename { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::StashWorkflow { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::BranchCheckout { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::RevertCommit { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::AbortGitOperation { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::FinishMergeCommit { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::ContinueCherryPick { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::StartCherryPick { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::ContinueRebase { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::StartRebase { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::StartMerge { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::MixedReset { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::Reset { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::FastForwardBranches { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::FetchRemote { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::WorktreeMutation { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::SelectedCommitPreview { repository_path, operation } => {
                                let repo = self.open_exact_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::CommitCheckpoint { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::InterpretTrailers { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::MergeTreePreview { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::MergeBase { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::SubmoduleStatus { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::CheckoutIndex { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::ResetIndex { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::UpdateIndex { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::AssistedCommitFile { repository_path, operation } => {
                                let repo = self.open_exact_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::DeleteInitialHead { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::UpdateRefTransaction { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::ResetSubmodules { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::UpdateSubmodules { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::TagMutation { repository_path, operation } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(operation).await
                            }
                            GitInfoOperation::InitialCommit { repository_path, paths } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(Operation::InitialCommit { paths }).await
                            }
                            GitInfoOperation::ManageRemote { repository_path, action } => {
                                let repo = self.open_exact_registry_repository(&repository_path).await?;
                                repo.execute(Operation::ManageRemote { action }).await
                            }
                            GitInfoOperation::InitializeRepository { repository_path, default_branch } => {
                                desktop_backend::initialize_desktop_repository(Path::new(&repository_path), &default_branch).await.map(|()| Value::Null)
                            }
                            GitInfoOperation::Read {} => {
                                let cwd = std::env::current_dir().map_err(|error| AppError::msg(error.to_string()))?;
                                desktop_backend::git_settings(&cwd, desktop_backend::ConfigScope::Global).await
                            }
                            GitInfoOperation::Set { key, value } => {
                                let cwd = std::env::current_dir().map_err(|error| AppError::msg(error.to_string()))?;
                                desktop_backend::set_git_setting(&cwd, desktop_backend::ConfigScope::Global, key.as_str(), Some(value)).await
                            }
                            GitInfoOperation::SetRepository { repository_path, key, value } => {
                                let repo = Repository::open(Path::new(&repository_path)).await.map_err(|error| AppError::msg(error.to_string()))?;
                                repo.execute(Operation::SetGitSetting { scope: desktop_backend::ConfigScope::Local, key: key.as_str().into(), value: Some(value) }).await
                            }
                            GitInfoOperation::UnsetRepository { repository_path, key } => {
                                let repo = Repository::open(Path::new(&repository_path)).await.map_err(|error| AppError::msg(error.to_string()))?;
                                repo.execute(Operation::SetGitSetting { scope: desktop_backend::ConfigScope::Local, key: key.as_str().into(), value: None }).await
                            }
                        }.map_err(|error| AppError::msg(error.to_string()));
                    }
                    BackendOperation::Repository(operation) => (operation, false),
                    BackendOperation::Copilot(operation) => (operation, true),
                };
                let mut repo = Repository::open(Path::new(&job.path))
                    .await
                    .map_err(|error| AppError::msg(error.to_string()))?;
                if scoped {
                    repo = repo.with_registry(self.registry.clone().ok_or_else(|| AppError::BadArgs("Copilot account registry is unavailable".into()))?);
                    if let Some(root) = &self.copilot_runtime_root {
                        repo = repo.with_copilot_runtime_root(root.clone());
                    }
                }
                repo.execute(operation)
                    .await
                    .map_err(|error| AppError::msg(error.to_string()))
            };
            let mut work = Box::pin(work);
            tokio::select! {
                result = &mut work => if token.is_cancelled() { Err(AppError::Coded { code: "cancelled".into(), message: if recovery_write { "Git operation cancelled; inspect the repository before retrying" } else if identity_write { "Git identity update cancelled; inspect Git settings before retrying" } else if settings_write { "Git setting update cancelled; inspect Git settings before retrying" } else if config_path_write { "Git config preparation cancelled; check the configuration file before retrying" } else if description_write { "Description update cancelled; inspect the repository description before retrying" } else if creation_write { "Repository creation operation cancelled; inspect the repository and index before retrying" } else if discard_write { "Discard operation cancelled; inspect the file and discard recovery history before retrying" } else if checkpoint_write { "Commit operation cancelled; inspect commit checkpoints before retrying" } else if gitignore_write { "Ignore file update cancelled; inspect .gitignore before retrying" } else if remote_write { "Remote update cancelled; inspect Git configuration before retrying" } else if clone_write { "Clone cancelled; inspect the destination and recovery history before retrying" } else if initialization { "Repository initialization cancelled; inspect the destination before retrying" } else if lfs_write { "Git LFS setup cancelled; inspect Git settings and hooks before retrying" } else { "backend operation cancelled" }.into() }) } else { result },
                _ = tokio::time::sleep(remaining) => {
                    token.cancel();
                    if clone_write {
                        // Clone publication and its blocking filesystem work must
                        // settle before the renderer releases its destination.
                        let _ = (&mut work).await;
                    } else {
                        let _ = tokio::time::timeout(Duration::from_secs(3), &mut work).await;
                    }
                    Err(AppError::Coded { code: "ETIMEDOUT".into(), message: if recovery_write { "Git operation timed out; inspect the repository before retrying" } else if identity_write { "Git identity update timed out; inspect Git settings before retrying" } else if settings_write { "Git setting update timed out; inspect Git settings before retrying" } else if config_path_write { "Git config preparation timed out; check the configuration file before retrying" } else if description_write { "Description update timed out; inspect the repository description before retrying" } else if creation_write { "Repository creation operation timed out; inspect the repository and index before retrying" } else if discard_write { "Discard operation timed out; inspect the file and discard recovery history before retrying" } else if checkpoint_write { "Commit operation timed out; inspect commit checkpoints before retrying" } else if gitignore_write { "Ignore file update timed out; inspect .gitignore before retrying" } else if remote_write { "Remote update timed out; inspect Git configuration before retrying" } else if clone_write { "Clone timed out; inspect the destination and recovery history before retrying" } else if initialization { "Repository initialization timed out; inspect the destination before retrying" } else if lfs_write { "Git LFS setup timed out; inspect Git settings and hooks before retrying" } else { "backend operation timed out" }.into() })
                }
            }
        });
        let work =
            desktop_backend::comparison_snapshots::scope(self.comparison_owner.clone(), work);
        if let Some(progress) = progress {
            let (sender, mut receiver) = tokio::sync::mpsc::channel::<(
                u64,
                desktop_backend::hook_progress::CommitEvent,
            )>(64);
            let forward = self.runtime.spawn(async move {
                while let Some((_, event)) = receiver.recv().await {
                    progress(event);
                }
            });
            let result = self
                .runtime
                .block_on(desktop_backend::hook_progress::scope(sender, 0, work));
            let _ = self.runtime.block_on(forward);
            result
        } else {
            self.runtime.block_on(work)
        }
    }
}

/// Operations that emit request-scoped commit, fetch or hook events and must
/// keep the progress callback instead of letting it be broadcast.
fn request_progress_operations(operation: &BackendOperation) -> bool {
    matches!(
        operation,
        BackendOperation::GitInfo(GitInfoOperation::CommitCheckpoint {
            operation: Operation::PublishSelectedCommit { .. },
            ..
        }) | BackendOperation::GitInfo(GitInfoOperation::FetchRemote {
            operation: Operation::RendererFetch { .. }
                | Operation::RendererPull { .. }
                | Operation::RendererPush { .. },
            ..
        }) | BackendOperation::GitInfo(
            GitInfoOperation::Clone { .. }
                | GitInfoOperation::CloneSelected { .. }
                | GitInfoOperation::UpdateRefTransaction { .. }
        ) | BackendOperation::Repository(Operation::AssistedCommitCreate { .. })
            | BackendOperation::GitInfo(
                GitInfoOperation::ContinueCherryPick {
                    operation: Operation::RendererCherryPickContinue { .. },
                    ..
                } | GitInfoOperation::StartCherryPick {
                    operation: Operation::RendererCherryPickStart { .. },
                    ..
                } | GitInfoOperation::ContinueRebase {
                    operation: Operation::RendererRebaseContinue { .. },
                    ..
                } | GitInfoOperation::StartRebase {
                    operation: Operation::RendererRebaseStart { .. }
                        | Operation::RendererRebaseInteractive { .. },
                    ..
                }
            )
    )
}

#[cfg(test)]
mod tests;
