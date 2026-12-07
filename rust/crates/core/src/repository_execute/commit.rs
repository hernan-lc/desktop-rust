use crate::*;

impl Repository {
    pub(crate) fn handles_commit_operation(operation: &Operation) -> bool {
        matches!(
            operation,
            Operation::CommitPreview
                | Operation::MergeBase { .. }
                | Operation::MergeTreePreview { .. }
                | Operation::InterpretTrailers { .. }
                | Operation::SelectedCommitPreview { .. }
                | Operation::PrepareSelectedCommit { .. }
                | Operation::ListCommitCheckpoints
                | Operation::PublishSelectedCommit { .. }
                | Operation::InspectCommitCheckpoint { .. }
                | Operation::RevalidateCommitCheckpoint { .. }
                | Operation::RecoverPublishedCommitCheckpoint { .. }
                | Operation::CloseUnchangedCommitCheckpoint { .. }
                | Operation::ForgetCommitCheckpoint { .. }
                | Operation::InitialCommit { .. }
                | Operation::RendererFinishMergeCommit
                | Operation::RendererAbortSquash { .. }
                | Operation::Commit { .. }
        )
    }

    pub(crate) async fn execute_commit_operation(&self, operation: Operation) -> Result<Value> {
        match operation {
            Operation::CommitPreview => return self.commit_preview().await,
            Operation::MergeBase { first, second } => {
                return self.merge_base(&first, &second).await;
            }
            Operation::MergeTreePreview { ours, theirs } => {
                return self.merge_tree_preview(&ours, &theirs).await;
            }
            Operation::InterpretTrailers {
                message,
                parse,
                unfold,
                trailers,
                environment,
            } => {
                return self
                    .interpret_trailers(message, parse, unfold, trailers, &environment)
                    .await;
            }
            Operation::SelectedCommitPreview {
                paths,
                remove_paths,
                partial_selections,
                allow_empty,
                amend_head,
                expected_head,
            } => {
                return self
                    .selected_commit_preview_with_empty(
                        paths,
                        remove_paths,
                        partial_selections,
                        allow_empty,
                        amend_head.as_deref(),
                        expected_head.as_ref(),
                    )
                    .await;
            }
            Operation::PrepareSelectedCommit {
                paths,
                remove_paths,
                partial_selections,
                allow_empty,
                amend_head,
                expected_head,
                basis,
            } => {
                return self
                    .prepare_selected_commit(
                        paths,
                        remove_paths,
                        partial_selections,
                        allow_empty,
                        amend_head.as_deref(),
                        expected_head.as_ref(),
                        &basis,
                    )
                    .await;
            }
            Operation::ListCommitCheckpoints => return self.list_commit_checkpoints().await,
            Operation::PublishSelectedCommit {
                checkpoint_id,
                message,
                no_verify,
                sign_off,
                allow_large_files,
                interactive_hook_decision,
            } => {
                return self
                    .publish_selected_checkpoint(
                        &checkpoint_id,
                        message,
                        no_verify,
                        sign_off,
                        allow_large_files,
                        interactive_hook_decision,
                    )
                    .await;
            }
            Operation::InspectCommitCheckpoint { checkpoint_id } => {
                return self.inspect_commit_checkpoint(&checkpoint_id).await;
            }
            Operation::RevalidateCommitCheckpoint { checkpoint_id } => {
                return self.revalidate_commit_checkpoint(&checkpoint_id).await;
            }
            Operation::RecoverPublishedCommitCheckpoint { checkpoint_id } => {
                return self
                    .recover_published_commit_checkpoint(&checkpoint_id)
                    .await;
            }
            Operation::CloseUnchangedCommitCheckpoint { checkpoint_id } => {
                return self.close_unchanged_commit_checkpoint(&checkpoint_id).await;
            }
            Operation::ForgetCommitCheckpoint { checkpoint_id } => {
                return self.forget_commit_checkpoint(&checkpoint_id).await;
            }
            Operation::InitialCommit { paths } => return self.initial_commit(paths).await,
            Operation::RendererFinishMergeCommit => {
                return self.renderer_finish_merge_commit().await;
            }
            Operation::RendererAbortSquash {
                expected_head,
                expected_branch,
            } => {
                return self
                    .renderer_abort_squash(&expected_head, &expected_branch)
                    .await;
            }
            Operation::Commit {
                summary,
                description,
                allow_large_files,
                basis,
            } => {
                return self
                    .reviewed_commit(summary, description, allow_large_files, basis)
                    .await;
            }
            _ => unreachable!(
                "operation is not part of the commit creation and commit-review operations dispatch group"
            ),
        }
    }
}
