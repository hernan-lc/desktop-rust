use crate::{CreationFile, RendererPullRequest};
use serde::{Deserialize, Serialize};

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

/// Typed operations shared by the CLI, browser transport, and native shell.
#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "method", rename_all = "snake_case", deny_unknown_fields)]
pub enum Operation {
    LfsTransfer {
        request: crate::LfsTransferRequest,
    },
    LfsCheckout {
        #[serde(default)]
        patterns: Vec<GitPath>,
    },
    LfsTrack {
        patterns: Vec<String>,
        #[serde(default)]
        filename: bool,
        lockable: Option<bool>,
    },
    LfsUntrack {
        patterns: Vec<String>,
    },
    LfsToolStatus,
    LfsStatus {
        #[serde(default)]
        paths: Vec<GitPath>,
    },
    LfsFileTracking {
        paths: Vec<GitPath>,
    },
    LfsInstall {
        #[serde(default)]
        scope: crate::LfsInstallScope,
        #[serde(default)]
        force: bool,
        #[serde(default)]
        skip_repo: bool,
        #[serde(default)]
        skip_smudge: bool,
    },
    Github {
        request: crate::GitHubRequest,
    },
    History {
        revision: Option<String>,
        #[serde(default)]
        offset: usize,
        #[serde(default = "history_limit")]
        limit: u16,
    },
    CommitFiles {
        commit: String,
        #[serde(default)]
        parent: usize,
    },
    CommitDiff {
        path: GitPath,
        commit: String,
        #[serde(default)]
        parent: usize,
    },
    BranchList,
    /// Renderer operation markers and the interactive rebase's original refs.
    StatusContext,
    RendererLastFetch,
    RendererCherryPickState,
    RendererRebaseState,
    RendererFinishMergeCommit,
    RendererAbortSquash {
        expected_head: String,
        expected_branch: String,
    },
    StatusConflictDetails {
        kind: StatusConflictKind,
    },
    /// Git's disambiguated names for renderer branch enumeration.
    BranchEnumeration {
        #[serde(default)]
        prefixes: Vec<String>,
    },
    BranchMerged {
        branch: String,
    },
    BranchPointsAt {
        commitish: String,
    },
    AheadBehind {
        range: String,
    },
    RevisionList {
        range: String,
    },
    HasMergeCommits {
        range: String,
    },
    BranchPolicy,
    BranchNameRules {
        name: String,
    },
    UpstreamSetupPreview,
    SetupUpstream {
        basis: Option<String>,
    },
    PublishContext {
        host: String,
    },
    PublishOrganizations {
        host: String,
        target: crate::AccountTarget,
    },
    PublishPreview {
        request: PublishPreviewRequest,
    },
    PublishCreate {
        request: PublishPreviewRequest,
        basis: String,
        acknowledge_partial: bool,
    },
    PublishContinuePreview {
        receipt_id: String,
    },
    PublishContinue {
        receipt_id: String,
        basis: String,
        acknowledge_partial: bool,
    },
    PublishHistory {},
    AcknowledgePublish {
        receipt_id: String,
    },
    RepositoryAccount,
    RepositoryAccountCatalog,
    RepositoryAccountPreview {
        target: crate::AccountTarget,
    },
    SetRepositoryAccount {
        target: crate::AccountTarget,
        basis: String,
    },
    RepositoryContext,
    RefreshRepositoryContext,
    SetForkContributionTarget {
        target: crate::ForkContributionTarget,
        basis: Option<String>,
    },
    RemoteDeletionTargets,
    RemoteBranchDeletePreview {
        request: crate::RemoteBranchDeletion,
    },
    DeleteRemoteBranch {
        request: crate::RemoteBranchDeletion,
        basis: Option<String>,
    },
    RemoteDeletionHistory,
    RestoreRemoteTip {
        receipt_id: String,
        endpoint: usize,
        name: String,
    },
    ForgetRemoteDeletion {
        receipt_id: String,
    },
    ConflictDetail {
        path: GitPath,
        #[serde(default)]
        max_working_bytes: Option<u64>,
        #[serde(default)]
        certificate_only: bool,
    },
    StageConflict {
        path: GitPath,
        basis: String,
        #[serde(default)]
        allow_markers: bool,
    },
    ResolveConflict {
        path: GitPath,
        choice: ConflictChoice,
        basis: String,
    },
    Recover {
        kind: RecoveryKind,
        action: RecoveryAction,
    },
    RendererCherryPickContinuePreview {
        expected: String,
    },
    RendererCherryPickStartPreview {
        commits: Vec<String>,
        expected_head: String,
        expected_branch: Option<String>,
    },
    RendererCherryPickStart {
        commits: Vec<String>,
        expected_head: String,
        expected_branch: Option<String>,
        basis: String,
    },
    RendererCherryPickContinue {
        expected: String,
        basis: String,
        empty: bool,
    },
    RendererRebaseContinuePreview {
        expected: String,
    },
    RendererRebaseStartPreview {
        request: RendererRebaseStartRequest,
    },
    RendererMergeStartPreview {
        request: RendererMergeStartRequest,
    },
    RendererMergeStart {
        request: RendererMergeStartRequest,
        basis: String,
    },
    RendererMixedResetPreview {
        request: RendererMixedResetRequest,
    },
    RendererResetPreview {
        target: String,
        mode: RendererResetMode,
    },
    RendererReset {
        target: String,
        mode: RendererResetMode,
        basis: String,
    },
    RendererMixedReset {
        request: RendererMixedResetRequest,
        basis: String,
    },
    RendererFastForwardPreview {
        request: RendererFastForwardRequest,
    },
    RendererFastForward {
        request: RendererFastForwardRequest,
        basis: String,
    },
    RendererFetchPreview {
        request: RendererFetchRequest,
    },
    RendererFetch {
        request: RendererFetchRequest,
        basis: String,
    },
    RendererPullPreview {
        request: RendererPullRequest,
    },
    RendererPull {
        request: RendererPullRequest,
        basis: String,
    },
    RendererPushPreview {
        request: RendererPushRequest,
    },
    RendererPush {
        request: RendererPushRequest,
        basis: String,
    },
    RendererRemoteHeadPreview {
        request: RendererFetchRequest,
    },
    RendererRemoteHead {
        request: RendererFetchRequest,
        basis: String,
    },
    RendererRebaseStart {
        request: RendererRebaseStartRequest,
        basis: String,
    },
    RendererRebaseInteractive {
        request: RendererInteractiveRebaseRequest,
    },
    RendererRebaseContinue {
        expected: String,
        basis: String,
        empty: bool,
        no_verify: bool,
    },
    RenameBranchPreview {
        name: String,
        new_name: String,
    },
    BranchRenameHistory,
    AcknowledgeBranchRename {
        receipt_id: String,
    },
    RenameBranch {
        name: String,
        new_name: String,
        basis: Option<String>,
    },
    TrackBranch {
        name: String,
        upstream: String,
    },
    Detach {
        commit: String,
    },
    GitSettings {
        #[serde(default)]
        scope: crate::ConfigScope,
    },
    GitIdentityValue {
        key: String,
        #[serde(default)]
        only_local: bool,
    },
    GitEffectiveIdentity {
        role: GitIdentityRole,
        #[serde(default)]
        environment: std::collections::BTreeMap<String, Option<String>>,
    },
    GitDescription,
    IndexChanges,
    RendererCommit {
        revision: String,
    },
    RendererAuthors {
        revisions: Vec<String>,
    },
    RendererHistory {
        revision: Option<String>,
        limit: Option<u64>,
        skip: Option<u64>,
        #[serde(default)]
        first_parent: bool,
        #[serde(default)]
        exclude_remotes: bool,
    },
    RendererRecentBranches,
    RendererBranchCheckouts {
        after_date: String,
    },
    RendererStashLog,
    RendererTagRefs,
    RendererCommitChanges {
        revision: String,
    },
    RefLockContext {
        reference: String,
        expected_value: String,
    },
    AssistedCommitHead {
        #[serde(default)]
        environment: std::collections::BTreeMap<String, Option<String>>,
    },
    AssistedCommitSafety,
    AssistedCommitConfig,
    AssistedCommitPushConfig {
        #[serde(default)]
        environment: std::collections::BTreeMap<String, Option<String>>,
    },
    AssistedCommitConfigValues {
        key: String,
        #[serde(default)]
        environment: std::collections::BTreeMap<String, Option<String>>,
    },
    AssistedCommitRemotePushUrls {
        remote: String,
        all: bool,
        #[serde(default)]
        environment: std::collections::BTreeMap<String, Option<String>>,
    },
    AssistedCommitConfigPath {
        variable: String,
        #[serde(default)]
        environment: std::collections::BTreeMap<String, Option<String>>,
    },
    AssistedCommitAttributeSource {
        variable: String,
        #[serde(default)]
        environment: std::collections::BTreeMap<String, Option<String>>,
    },
    AssistedCommitStagedConfigValues {
        key: String,
        snapshot_id: String,
        size: u64,
        #[serde(default)]
        environment: std::collections::BTreeMap<String, Option<String>>,
    },
    AssistedCommitRefFormat {
        reference: String,
    },
    AssistedCommitRefs,
    AssistedCommitIndexEntries,
    /// Read the real index state, confined to the repository's resolved index.
    AssistedCommitIndexState {
        path: GitPath,
    },
    /// Canonicalize an absolute host path; missing entries are data.
    AssistedCommitRealpath {
        path: GitPath,
    },
    /// lstat an absolute host path without following the final symlink.
    AssistedCommitStat {
        path: GitPath,
    },
    /// Read a bounded regular file as base64.
    AssistedCommitReadFile {
        path: GitPath,
        max_bytes: u64,
    },
    /// Read a symlink's target bytes.
    AssistedCommitReadLink {
        path: GitPath,
    },
    /// Verified open/read/recheck of a regular file for config certification.
    AssistedCommitVerifiedRead {
        path: GitPath,
        max_bytes: u64,
    },
    /// Verified-read several absolute host paths in one call.
    AssistedCommitVerifiedReadMany {
        paths: Vec<GitPath>,
        max_bytes: u64,
    },
    /// Create an owned temporary workspace directory.
    AssistedCommitWorkspaceCreate,
    /// Remove an owned workspace directory after identity proof.
    AssistedCommitWorkspaceRemove {
        path: GitPath,
        dev: u64,
        ino: u64,
    },
    /// Rename an absolute host path onto another.
    AssistedCommitRename {
        from: GitPath,
        to: GitPath,
    },
    /// Remove a single non-directory host path.
    AssistedCommitUnlink {
        path: GitPath,
    },
    /// Capture one selected repository file's identity and contents.
    AssistedCommitSelectedFileState {
        path: GitPath,
    },
    /// List directory entry names for routing verification.
    AssistedCommitReadDir {
        path: GitPath,
    },
    /// Verify absolute parent paths are real directories.
    AssistedCommitPushParentsVerify {
        paths: Vec<GitPath>,
    },
    /// Re-verify selected files against snapshot expectations.
    AssistedCommitSelectedFilesVerify {
        files: Vec<crate::host_fs::SelectedFileExpectation>,
    },
    /// Verify every entry under a path is a real directory.
    AssistedCommitPushDirectoryScan {
        path: GitPath,
    },
    AssistedCommitGitPath {
        git_path: String,
    },
    RendererHooks {
        filter: Option<Vec<String>>,
        #[serde(default)]
        environment: std::collections::BTreeMap<String, Option<String>>,
    },
    RendererCredential {
        command: String,
        input_base64: String,
        interactive: bool,
        software_rendering: bool,
    },
    AssistedCommitTreeEntry {
        tree: String,
        path: GitPath,
        #[serde(default)]
        environment: std::collections::BTreeMap<String, Option<String>>,
    },
    AssistedCommitBlob {
        sha: String,
        #[serde(default)]
        environment: std::collections::BTreeMap<String, Option<String>>,
    },
    AssistedCommitHashBlob {
        bytes_base64: String,
        #[serde(default)]
        snapshot_id: Option<String>,
        #[serde(default)]
        size: Option<u64>,
        #[serde(default)]
        path: Option<GitPath>,
        #[serde(default)]
        environment: std::collections::BTreeMap<String, Option<String>>,
    },
    AssistedCommitVerifyCreatedCommit {
        sha: String,
        parent: Option<String>,
        tree: String,
        #[serde(default)]
        environment: std::collections::BTreeMap<String, Option<String>>,
    },
    AssistedCommitPrivateTip {
        #[serde(default)]
        environment: std::collections::BTreeMap<String, Option<String>>,
    },
    AssistedCommitFrozenDiff {
        base: String,
        tree: String,
        paths: Vec<GitPath>,
        #[serde(default)]
        environment: std::collections::BTreeMap<String, Option<String>>,
    },
    AssistedCommitCertifyDiff {
        base: Option<String>,
        path: GitPath,
        #[serde(default)]
        environment: std::collections::BTreeMap<String, Option<String>>,
    },
    AssistedCommitNativeFullConversion {
        #[serde(rename = "base")]
        base_tree: String,
        revision: String,
        path: GitPath,
        bytes_base64: String,
        #[serde(default)]
        snapshot_id: Option<String>,
        #[serde(default)]
        size: Option<u64>,
        mode: String,
        filter_output: String,
        #[serde(default)]
        environment: std::collections::BTreeMap<String, Option<String>>,
    },
    AssistedCommitCreate {
        message_base64: String,
        skip_hooks: bool,
        sign_off: bool,
        allow_empty: bool,
        #[serde(default)]
        environment: std::collections::BTreeMap<String, Option<String>>,
        #[serde(default)]
        interactive_hook_decision: bool,
    },
    AssistedCommitValidateMessages {
        initial_sha: Option<String>,
        trees: Vec<String>,
        messages: Vec<String>,
        sign_off: bool,
        #[serde(default)]
        environment: std::collections::BTreeMap<String, Option<String>>,
    },
    AssistedCommitCaptureConfig {
        #[serde(default)]
        environment: std::collections::BTreeMap<String, Option<String>>,
    },
    AssistedCommitIndexTree {
        base: Option<String>,
        #[serde(default)]
        entries: Vec<AssistedCommitIndexTreeEntry>,
        #[serde(default)]
        index_entries_base64: Option<String>,
        #[serde(default)]
        include_index: bool,
        #[serde(default)]
        use_environment_index: bool,
        #[serde(default)]
        environment: std::collections::BTreeMap<String, Option<String>>,
    },
    AssistedCommitTreeRevision {
        revision: String,
        #[serde(default)]
        environment: std::collections::BTreeMap<String, Option<String>>,
    },
    AssistedCommitDiffDriver {
        path: GitPath,
        #[serde(default)]
        environment: std::collections::BTreeMap<String, Option<String>>,
    },
    AssistedCommitPushPaths {
        branch_ref: String,
        #[serde(default)]
        environment: std::collections::BTreeMap<String, Option<String>>,
    },
    /// Capture a reusable host-held metadata/routing certification.
    AssistedCommitFenceCapture {
        paths: Vec<String>,
        mode: AssistedCommitFenceMode,
        budget: u32,
    },
    /// Recheck a certification without consuming it.
    AssistedCommitFenceVerify {
        fence_id: String,
    },
    /// Recheck several certifications in one call; returns the first mismatch.
    AssistedCommitFenceVerifyMany {
        fence_ids: Vec<String>,
    },
    /// Retire a certification after its transaction has finished.
    AssistedCommitFenceRelease {
        fence_id: String,
    },
    /// Exclusively create a lock file and pin its (dev, ino) identity.
    AssistedCommitLockAcquire {
        path: String,
        #[serde(default)]
        mode: Option<u32>,
        #[serde(default)]
        create_parent: bool,
    },
    /// Close the pinned handle and, unless consumed, verify identity then unlink.
    AssistedCommitLockRelease {
        lock_id: u64,
        #[serde(default)]
        close_only: bool,
    },
    /// Mark a lock consumed so a later release cannot unlink a replacement.
    AssistedCommitLockConsume {
        lock_id: u64,
    },
    /// Write, chmod, utimes and/or sync a pinned lock handle in one call.
    AssistedCommitLockWrite {
        lock_id: u64,
        #[serde(default)]
        data_base64: Option<String>,
        #[serde(default)]
        chmod: Option<u32>,
        #[serde(default)]
        atime_ms: Option<f64>,
        #[serde(default)]
        mtime_ms: Option<f64>,
        #[serde(default)]
        sync: bool,
    },
    /// Verify lock identity, check the target's pre-state, then close and rename.
    AssistedCommitInstallFile {
        lock_id: u64,
        target_path: String,
        expected_pre_state: AssistedCommitInstallPreState,
    },
    /// Materialize the private assisted-commit Git directory host-side.
    AssistedCommitInitializePrivate {
        directory: String,
        work_tree: String,
        head_base64: String,
        index_path: String,
        #[serde(default)]
        passthrough: std::collections::BTreeMap<String, Option<String>>,
        /// Renderer-resolved external attribute bytes; when present the host
        /// skips its own `git var` attribute-source lookup.
        #[serde(default)]
        external_attributes_base64: Option<String>,
    },
    MergeBase {
        first: String,
        second: String,
    },
    MergeTreePreview {
        ours: String,
        theirs: String,
    },
    InterpretTrailers {
        message: String,
        #[serde(default)]
        parse: bool,
        #[serde(default)]
        unfold: bool,
        #[serde(default)]
        trailers: Vec<CommitTrailer>,
        #[serde(default)]
        environment: std::collections::BTreeMap<String, Option<String>>,
    },
    RendererCommitDiff {
        revision: String,
        path: GitPath,
        old_path: Option<GitPath>,
        #[serde(default)]
        hide_whitespace: bool,
        #[serde(default)]
        snapshot: bool,
    },
    RendererCompareDiff {
        before: String,
        after: String,
        merge_base: bool,
        path: GitPath,
        old_path: Option<GitPath>,
        #[serde(default)]
        hide_whitespace: bool,
        #[serde(default)]
        snapshot: bool,
    },
    RendererCompareChanges {
        before: String,
        after: String,
        merge_base: bool,
    },
    RendererResolutionBegin,
    RendererResolutionAppend {
        snapshot_id: String,
        offset: u64,
        data: String,
    },
    RendererResolutionDiff {
        snapshot_id: String,
        size: u64,
        path: GitPath,
        stage: Option<u8>,
        hide_whitespace: bool,
    },
    RendererCompareDiffChunk {
        snapshot_id: String,
        offset: u64,
        length: u32,
    },
    RendererCompareDiffRelease {
        snapshot_id: String,
    },
    RendererStagedDiff {
        amend_head: Option<String>,
    },
    RendererWorkingDiff {
        path: GitPath,
        base: RendererDiffBase,
        #[serde(default)]
        hide_whitespace: bool,
        #[serde(default)]
        no_textconv: bool,
    },
    RendererWorkingFile {
        path: GitPath,
        #[serde(default)]
        max_bytes: Option<u64>,
        #[serde(default)]
        sha256: bool,
        #[serde(default)]
        prefix: bool,
    },
    RendererWorkingFileMetadata {
        paths: Vec<GitPath>,
    },
    RendererWriteWorkingFile {
        path: GitPath,
        snapshot_id: String,
        size: u64,
    },
    RendererBlobPrefix {
        revision: String,
        path: GitPath,
        length: u32,
    },
    RendererBlobSnapshot {
        revision: String,
        path: GitPath,
    },
    RendererBlobChunk {
        revision: String,
        path: GitPath,
        offset: u64,
        length: u32,
        expected_oid: Option<String>,
    },
    SafeFetchRemotes,
    ManageRemote {
        action: crate::ManagedRemoteAction,
    },
    SetGitDescription {
        description: String,
    },
    WriteCreationFile {
        kind: CreationFile,
        contents: String,
    },
    GitIgnore {
        action: crate::GitIgnoreAction,
    },
    GitReadSetting {
        key: crate::GitReadSettingKey,
        #[serde(default)]
        only_local: bool,
        #[serde(default)]
        canonical_bool: bool,
    },
    SetGitSetting {
        #[serde(default)]
        scope: crate::ConfigScope,
        key: String,
        value: Option<String>,
    },
    Worktrees,
    WorktreeAdd {
        path: GitPath,
        branch: String,
        #[serde(default)]
        new_branch: bool,
        start: Option<String>,
    },
    RendererWorktreePreview {
        action: crate::renderer_worktree::WorktreeAction,
    },
    RendererWorktreeApply {
        action: crate::renderer_worktree::WorktreeAction,
        basis: String,
    },
    WorktreeRemove {
        path: GitPath,
        #[serde(default)]
        force: bool,
    },
    WorktreeMove {
        from: GitPath,
        to: GitPath,
    },
    WorktreeLock {
        path: GitPath,
        locked: bool,
        reason: Option<String>,
    },
    WorktreePrune {
        #[serde(default = "default_true")]
        dry_run: bool,
    },
    Submodules,
    RendererCheckoutIndex {
        paths: Vec<GitPath>,
    },
    RendererCheckoutHeadPaths {
        paths: Vec<GitPath>,
    },
    RendererResetIndex {
        paths: Vec<GitPath>,
    },
    RendererUpdateIndex {
        paths: Vec<GitPath>,
        force_remove: bool,
    },
    RendererUnstageAll,
    RendererRemoveIndexAll,
    RendererDeleteInitialHead {
        expected_oid: String,
    },
    RendererUpdateRefTransaction {
        reference: String,
        old_value: String,
        new_value: Option<String>,
        reason: Option<String>,
        #[serde(default)]
        environment: std::collections::BTreeMap<String, Option<String>>,
    },
    VerifySelectedIndex {
        tree: String,
        head: Option<String>,
        branch: Option<String>,
    },
    RendererSubmoduleStatus,
    RendererResetSubmodules {
        paths: Vec<GitPath>,
    },
    RendererUpdateSubmodules {
        allow_file_protocol: bool,
    },
    SubmoduleDisplayUrl {
        path: GitPath,
    },
    SubmoduleUpdate {
        #[serde(default)]
        paths: Vec<GitPath>,
        #[serde(default = "default_true")]
        recursive: bool,
    },
    SubmoduleSync {
        #[serde(default)]
        paths: Vec<GitPath>,
        #[serde(default = "default_true")]
        recursive: bool,
    },
    SubmoduleDeinit {
        paths: Vec<GitPath>,
        #[serde(default)]
        force: bool,
    },
    SubmoduleAdd {
        url: String,
        path: GitPath,
        name: Option<String>,
    },
    Status,
    /// Porcelain-v2 records for the desktop status view, preserving path bytes.
    StatusDetailed {
        #[serde(default = "default_true")]
        include_untracked: bool,
    },
    Snapshot,
    Log,
    Branches,
    Diff {
        #[serde(default)]
        staged: bool,
        path: Option<GitPath>,
    },
    DiffDetail {
        path: GitPath,
        #[serde(default)]
        staged: bool,
    },
    SelectDiff {
        path: GitPath,
        #[serde(default)]
        staged: bool,
        basis: String,
        lines: Vec<usize>,
    },
    SelectRenamedDiff {
        path: GitPath,
        original_path: GitPath,
        basis: String,
        lines: Vec<usize>,
        #[serde(default)]
        preserve_source: bool,
    },
    DiscardPreview {
        path: GitPath,
        #[serde(default)]
        scope: DiscardScope,
        selection: Option<DiscardSelection>,
    },
    Discard {
        path: GitPath,
        #[serde(default)]
        scope: DiscardScope,
        selection: Option<DiscardSelection>,
        basis: String,
    },
    DiscardBatchPreview {
        paths: Vec<GitPath>,
    },
    DiscardBatch {
        paths: Vec<GitPath>,
        basis: String,
    },
    ListDiscards,
    ForgetDiscard {
        undo_id: String,
    },
    UndoDiscard {
        undo_id: String,
    },
    Stage {
        paths: Vec<GitPath>,
    },
    Unstage {
        paths: Vec<GitPath>,
    },
    CommitPreview,
    SelectedCommitPreview {
        #[serde(default)]
        paths: Vec<GitPath>,
        #[serde(default)]
        remove_paths: Vec<GitPath>,
        #[serde(default)]
        partial_selections: Vec<CopilotLineSelection>,
        #[serde(default)]
        allow_empty: bool,
        amend_head: Option<String>,
        expected_head: Option<CopilotExpectedHead>,
    },
    PrepareSelectedCommit {
        #[serde(default)]
        paths: Vec<GitPath>,
        #[serde(default)]
        remove_paths: Vec<GitPath>,
        #[serde(default)]
        partial_selections: Vec<CopilotLineSelection>,
        #[serde(default)]
        allow_empty: bool,
        amend_head: Option<String>,
        expected_head: Option<CopilotExpectedHead>,
        basis: String,
    },
    PublishSelectedCommit {
        checkpoint_id: String,
        message: String,
        #[serde(default)]
        no_verify: bool,
        #[serde(default)]
        sign_off: bool,
        #[serde(default)]
        allow_large_files: bool,
        #[serde(default)]
        interactive_hook_decision: bool,
    },
    ListCommitCheckpoints,
    InspectCommitCheckpoint {
        checkpoint_id: String,
    },
    RevalidateCommitCheckpoint {
        checkpoint_id: String,
    },
    RecoverPublishedCommitCheckpoint {
        checkpoint_id: String,
    },
    CloseUnchangedCommitCheckpoint {
        checkpoint_id: String,
    },
    ForgetCommitCheckpoint {
        checkpoint_id: String,
    },
    InitialCommit {
        paths: Vec<GitPath>,
    },
    Commit {
        #[serde(default)]
        allow_large_files: bool,
        basis: Option<String>,
        summary: String,
        #[serde(default)]
        description: String,
    },
    CheckoutPreview {
        branch: String,
    },
    RendererCheckoutDirect {
        branch: String,
        basis: String,
        #[serde(default)]
        allow_file_protocol: bool,
    },
    RendererDetachPreview {
        commit: String,
    },
    RendererDetach {
        commit: String,
        basis: String,
        #[serde(default)]
        allow_file_protocol: bool,
    },
    CheckoutHistory,
    AcknowledgeCheckout {
        receipt_id: String,
    },
    Checkout {
        branch: String,
        #[serde(default)]
        strategy: ChangesStrategy,
        basis: Option<String>,
        #[serde(default)]
        replace_stash: bool,
        #[serde(default)]
        restore_index: bool,
    },
    CreateBranchPreview {
        name: String,
        start_point: Option<String>,
        #[serde(default)]
        no_track: bool,
        #[serde(default)]
        checkout: bool,
    },
    CreateBranch {
        name: String,
        start_point: Option<String>,
        #[serde(default)]
        no_track: bool,
        #[serde(default)]
        checkout: bool,
        #[serde(default)]
        strategy: ChangesStrategy,
        basis: Option<String>,
        #[serde(default)]
        replace_stash: bool,
        #[serde(default)]
        restore_index: bool,
    },
    DeleteBranchPreview {
        name: String,
        to_checkout: Option<String>,
        upstream: Option<crate::UpstreamDeletion>,
    },
    DeleteBranch {
        name: String,
        to_checkout: Option<String>,
        #[serde(default)]
        ref_only: bool,
        #[serde(default)]
        force: bool,
        #[serde(default)]
        strategy: ChangesStrategy,
        basis: Option<String>,
        #[serde(default)]
        replace_stash: bool,
        #[serde(default)]
        restore_index: bool,
        upstream: Option<crate::UpstreamDeletion>,
    },
    DeletedBranches,
    RestoreDeletedBranch {
        receipt_id: String,
        name: Option<String>,
    },
    ForgetDeletedBranch {
        receipt_id: String,
    },
    Fetch {
        remote: String,
    },
    Pull {
        remote: String,
        branch: String,
    },
    Push {
        remote: String,
        branch: String,
        #[serde(default)]
        set_upstream: bool,
    },
    Merge {
        branch: String,
    },
    MergeAbort,
    Rebase {
        branch: String,
    },
    RebaseAbort,
    RebaseContinue,
    CherryPick {
        commit: String,
        mainline: Option<u32>,
    },
    Revert {
        commit: String,
        mainline: Option<u32>,
    },
    RendererRevertPreview {
        commit: String,
    },
    RendererRevert {
        commit: String,
        basis: String,
    },
    StashSave {
        #[serde(default)]
        message: String,
        #[serde(default)]
        include_untracked: bool,
        #[serde(default)]
        desktop: bool,
    },
    StashList,
    RendererStashChanges {
        oid: String,
    },
    RendererStashSave {
        branch: String,
    },
    RendererStashPop {
        oid: String,
        index: u32,
        basis: String,
    },
    RendererStashDrop {
        oid: String,
        index: u32,
        basis: String,
    },
    StashFiles {
        oid: String,
    },
    StashApply {
        oid: String,
        index: Option<u32>,
        basis: Option<String>,
        #[serde(default)]
        restore_index: bool,
        #[serde(default)]
        pop: bool,
    },
    StashDrop {
        oid: String,
        index: u32,
        basis: String,
    },
    StashMove {
        oid: String,
        index: u32,
        basis: String,
        branch: String,
    },
    Tags,
    TagCreate {
        name: String,
        target: Option<String>,
    },
    TagCreateAnnotated {
        name: String,
        target: String,
    },
    TagDelete {
        name: String,
    },
    Remotes,
    AddRemote {
        name: String,
        url: String,
    },
    RemoveRemote {
        name: String,
    },
    CopilotProbe {
        #[serde(default)]
        runtime_root: Option<String>,
    },
    CopilotCreateSession {
        #[serde(default)]
        model: Option<String>,
        #[serde(default)]
        reasoning_effort: Option<String>,
        #[serde(default)]
        system_message: Option<String>,
        #[serde(default)]
        account: Option<CopilotAccount>,
        #[serde(default)]
        provider: Option<Box<CopilotProvider>>,
    },
    CopilotSendMessage {
        session_id: String,
        message: String,
        #[serde(default)]
        timeout_ms: Option<u64>,
    },
    CopilotCloseSession {
        session_id: String,
    },
    CopilotCommitDiffDetail {
        path: GitPath,
        #[serde(default)]
        original_path: Option<GitPath>,
    },
    CopilotGenerateCommitMessage {
        #[serde(default)]
        paths: Vec<GitPath>,
        #[serde(default)]
        remove_paths: Vec<GitPath>,
        #[serde(default)]
        system_prompt: Option<String>,
        #[serde(default)]
        source: CopilotDiffSource,
        #[serde(default)]
        partial_selections: Vec<CopilotLineSelection>,
        #[serde(default)]
        amend_head: Option<String>,
        #[serde(default)]
        rule_descriptions: Vec<String>,
        #[serde(default)]
        account: Option<Box<CopilotAccount>>,
        #[serde(default)]
        model: Option<String>,
        #[serde(default)]
        reasoning_effort: Option<String>,
        #[serde(default)]
        timeout_ms: Option<u64>,
        #[serde(default)]
        provider: Option<Box<CopilotProvider>>,
        #[serde(default)]
        expected_head: Option<Box<CopilotExpectedHead>>,
    },
}

#[cfg(test)]
mod compatibility_tests;
mod support_types;
pub use support_types::*;
