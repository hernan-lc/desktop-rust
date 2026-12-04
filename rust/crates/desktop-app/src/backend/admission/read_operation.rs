use super::*;

pub(super) fn backend_operation_for_read_request(request: ReadRequest) -> Result<BackendOperation> {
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
                        ReadMethod::GitAuthorIdentity => desktop_backend::GitIdentityRole::Author,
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
                    path: request
                        .submodule_path
                        .ok_or_else(|| AppError::BadArgs("submodule path is required".into()))?,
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
                    expected_value: request
                        .expected_value
                        .ok_or_else(|| AppError::BadArgs("expected value is required".into()))?,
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
    Ok(operation)
}
