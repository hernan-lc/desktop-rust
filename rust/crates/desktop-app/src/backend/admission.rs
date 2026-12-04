use super::*;
mod read_operation;
mod repository;

impl Backend {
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
}
