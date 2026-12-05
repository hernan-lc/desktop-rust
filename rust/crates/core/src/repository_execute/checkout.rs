use crate::*;

impl Repository {
    pub(crate) fn handles_checkout_operation(operation: &Operation) -> bool {
        matches!(
            operation,
            Operation::SafeFetchRemotes
                | Operation::ManageRemote { .. }
                | Operation::SetGitDescription { .. }
                | Operation::WriteCreationFile { .. }
                | Operation::GitIgnore { .. }
                | Operation::GitReadSetting { .. }
                | Operation::GitIdentityValue { .. }
                | Operation::GitEffectiveIdentity { .. }
                | Operation::SetGitSetting { .. }
                | Operation::Worktrees
                | Operation::WorktreeAdd { .. }
                | Operation::RendererWorktreePreview { .. }
                | Operation::RendererWorktreeApply { .. }
                | Operation::WorktreeRemove { .. }
                | Operation::WorktreeMove { .. }
                | Operation::WorktreeLock { .. }
                | Operation::CheckoutPreview { .. }
                | Operation::RendererCheckoutDirect { .. }
                | Operation::RendererDetachPreview { .. }
                | Operation::RendererDetach { .. }
                | Operation::RendererRevertPreview { .. }
                | Operation::RendererCherryPickContinuePreview { .. }
                | Operation::RendererCherryPickStartPreview { .. }
                | Operation::RendererCherryPickStart { .. }
                | Operation::RendererCherryPickContinue { .. }
                | Operation::RendererRebaseContinuePreview { .. }
                | Operation::RendererRebaseStartPreview { .. }
                | Operation::RendererMergeStartPreview { .. }
                | Operation::RendererMixedResetPreview { .. }
                | Operation::RendererResetPreview { .. }
                | Operation::RendererReset { .. }
                | Operation::RendererFastForwardPreview { .. }
                | Operation::RendererFetchPreview { .. }
                | Operation::RendererFetch { .. }
                | Operation::RendererPullPreview { .. }
                | Operation::RendererPull { .. }
                | Operation::RendererPushPreview { .. }
                | Operation::RendererPush { .. }
                | Operation::RendererRemoteHeadPreview { .. }
                | Operation::RendererRemoteHead { .. }
                | Operation::RendererFastForward { .. }
                | Operation::RendererMixedReset { .. }
                | Operation::RendererMergeStart { .. }
                | Operation::RendererRebaseStart { .. }
                | Operation::RendererRebaseInteractive { .. }
                | Operation::RendererRebaseContinue { .. }
                | Operation::RendererRevert { .. }
        )
    }

    pub(crate) async fn execute_checkout_operation(&self, operation: Operation) -> Result<Value> {
        match operation {
            Operation::SafeFetchRemotes => return self.safe_fetch_remotes().await,
            Operation::ManageRemote { action } => return self.manage_remote(action).await,
            Operation::SetGitDescription { description } => {
                return self.set_git_description(description).await;
            }
            Operation::WriteCreationFile { kind, contents } => {
                return self.write_creation_file(kind, contents).await;
            }
            Operation::GitIgnore { action } => return self.gitignore(action).await,
            Operation::GitReadSetting {
                key,
                only_local,
                canonical_bool,
            } => {
                return settings::git_read_setting(&self.path, key, only_local, canonical_bool)
                    .await;
            }
            Operation::GitIdentityValue { key, only_local } => {
                return settings::git_identity_value(&self.path, &key, only_local).await;
            }
            Operation::GitEffectiveIdentity { role, environment } => {
                return settings::git_effective_identity(&self.path, role, &environment).await;
            }
            Operation::SetGitSetting { scope, key, value } => {
                return set_git_setting(&self.path, scope, &key, value).await;
            }
            Operation::Worktrees => return self.worktrees().await,
            Operation::WorktreeAdd {
                path,
                branch,
                new_branch,
                start,
            } => return self.worktree_add(path, branch, new_branch, start).await,
            Operation::RendererWorktreePreview { action } => {
                return self.renderer_worktree_preview(&action).await;
            }
            Operation::RendererWorktreeApply { action, basis } => {
                return self.renderer_worktree_apply(action, &basis).await;
            }
            Operation::WorktreeRemove { path, force } => {
                return self.worktree_remove(path, force).await;
            }
            Operation::WorktreeMove { from, to } => return self.worktree_move(from, to).await,
            Operation::WorktreeLock {
                path,
                locked,
                reason,
            } => return self.worktree_lock(path, locked, reason).await,

            Operation::CheckoutPreview { branch } => return self.checkout_preview(&branch).await,
            Operation::RendererCheckoutDirect {
                branch,
                basis,
                allow_file_protocol,
            } => {
                return self
                    .checkout_direct_reviewed(&branch, &basis, allow_file_protocol)
                    .await;
            }
            Operation::RendererDetachPreview { commit } => {
                return self.detach_preview(&commit).await;
            }
            Operation::RendererDetach {
                commit,
                basis,
                allow_file_protocol,
            } => {
                return self
                    .detach_reviewed(&commit, &basis, allow_file_protocol)
                    .await;
            }
            Operation::RendererRevertPreview { commit } => {
                return self.renderer_revert_preview(&commit).await;
            }
            Operation::RendererCherryPickContinuePreview { expected } => {
                return self.renderer_cherry_pick_continue_preview(&expected).await;
            }
            Operation::RendererCherryPickStartPreview {
                commits,
                expected_head,
                expected_branch,
            } => {
                return self
                    .renderer_cherry_pick_start_preview(
                        &commits,
                        &expected_head,
                        expected_branch.as_deref(),
                    )
                    .await;
            }
            Operation::RendererCherryPickStart {
                commits,
                expected_head,
                expected_branch,
                basis,
            } => {
                return self
                    .renderer_cherry_pick_start(
                        &commits,
                        &expected_head,
                        expected_branch.as_deref(),
                        &basis,
                    )
                    .await;
            }
            Operation::RendererCherryPickContinue {
                expected,
                basis,
                empty,
            } => {
                return self
                    .renderer_cherry_pick_continue(&expected, &basis, empty)
                    .await;
            }
            Operation::RendererRebaseContinuePreview { expected } => {
                return self.renderer_rebase_continue_preview(&expected).await;
            }
            Operation::RendererRebaseStartPreview { request } => {
                return self.renderer_rebase_start_preview(&request).await;
            }
            Operation::RendererMergeStartPreview { request } => {
                return self.renderer_merge_start_preview(&request).await;
            }
            Operation::RendererMixedResetPreview { request } => {
                return self.renderer_mixed_reset_preview(&request).await;
            }
            Operation::RendererResetPreview { target, mode } => {
                return self.renderer_reset_preview(&target, mode).await;
            }
            Operation::RendererReset {
                target,
                mode,
                basis,
            } => return self.renderer_reset(&target, mode, &basis).await,
            Operation::RendererFastForwardPreview { request } => {
                return self.renderer_fast_forward_preview(&request).await;
            }
            Operation::RendererFetchPreview { request } => {
                return self.renderer_fetch_preview(&request).await;
            }
            Operation::RendererFetch { request, basis } => {
                return self.renderer_fetch(&request, &basis).await;
            }
            Operation::RendererPullPreview { request } => {
                return self.renderer_pull_preview(&request).await;
            }
            Operation::RendererPull { request, basis } => {
                return self.renderer_pull(&request, &basis).await;
            }
            Operation::RendererPushPreview { request } => {
                return self.renderer_push_preview(&request).await;
            }
            Operation::RendererPush { request, basis } => {
                return self.renderer_push(&request, &basis).await;
            }
            Operation::RendererRemoteHeadPreview { request } => {
                return self.renderer_remote_head_preview(&request).await;
            }
            Operation::RendererRemoteHead { request, basis } => {
                return self.renderer_remote_head(&request, &basis).await;
            }
            Operation::RendererFastForward { request, basis } => {
                return self.renderer_fast_forward(&request, &basis).await;
            }
            Operation::RendererMixedReset { request, basis } => {
                return self.renderer_mixed_reset(&request, &basis).await;
            }
            Operation::RendererMergeStart { request, basis } => {
                return self.renderer_merge_start(&request, &basis).await;
            }
            Operation::RendererRebaseStart { request, basis } => {
                return self.renderer_rebase_start(&request, &basis).await;
            }
            Operation::RendererRebaseInteractive { request } => {
                return self.renderer_rebase_interactive(&request).await;
            }
            Operation::RendererRebaseContinue {
                expected,
                basis,
                empty,
                no_verify,
            } => {
                return self
                    .renderer_rebase_continue(&expected, &basis, empty, no_verify)
                    .await;
            }
            Operation::RendererRevert { commit, basis } => {
                return self.renderer_revert(&commit, &basis).await;
            }
            _ => unreachable!(
                "operation is not part of the remote, worktree, checkout, and guarded workflow operations dispatch group"
            ),
        }
    }
}
