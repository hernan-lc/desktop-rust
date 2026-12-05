use crate::*;

impl Repository {
    pub(crate) fn handles_branch_operation(operation: &Operation) -> bool {
        matches!(
            operation,
            Operation::CheckoutHistory
                | Operation::AcknowledgeCheckout { .. }
                | Operation::Checkout { .. }
                | Operation::StashList
                | Operation::RendererStashChanges { .. }
                | Operation::RendererStashSave { .. }
                | Operation::RendererStashPop { .. }
                | Operation::RendererStashDrop { .. }
                | Operation::StashSave { .. }
                | Operation::StashFiles { .. }
                | Operation::StashApply { .. }
                | Operation::StashDrop { .. }
                | Operation::StashMove { .. }
                | Operation::History { .. }
                | Operation::CommitFiles { .. }
                | Operation::CommitDiff { .. }
                | Operation::CreateBranchPreview { .. }
                | Operation::CreateBranch { .. }
                | Operation::DeleteBranchPreview { .. }
                | Operation::DeleteBranch { .. }
                | Operation::RemoteDeletionTargets
                | Operation::RemoteBranchDeletePreview { .. }
                | Operation::DeleteRemoteBranch { .. }
                | Operation::RemoteDeletionHistory
                | Operation::RestoreRemoteTip { .. }
                | Operation::ForgetRemoteDeletion { .. }
                | Operation::DeletedBranches
                | Operation::RestoreDeletedBranch { .. }
                | Operation::ForgetDeletedBranch { .. }
                | Operation::BranchList
                | Operation::StatusContext
                | Operation::RendererLastFetch
                | Operation::RendererCherryPickState
                | Operation::RendererRebaseState
                | Operation::StatusConflictDetails { .. }
                | Operation::BranchEnumeration { .. }
                | Operation::BranchMerged { .. }
                | Operation::BranchPointsAt { .. }
                | Operation::AheadBehind { .. }
                | Operation::RevisionList { .. }
                | Operation::HasMergeCommits { .. }
                | Operation::UpstreamSetupPreview
                | Operation::SetupUpstream { .. }
                | Operation::PublishContext { .. }
                | Operation::PublishPreview { .. }
                | Operation::PublishCreate { .. }
                | Operation::PublishContinuePreview { .. }
                | Operation::PublishContinue { .. }
                | Operation::PublishHistory {}
                | Operation::AcknowledgePublish { .. }
                | Operation::PublishOrganizations { .. }
                | Operation::RepositoryAccount
                | Operation::RepositoryAccountCatalog
                | Operation::RepositoryAccountPreview { .. }
                | Operation::SetRepositoryAccount { .. }
                | Operation::RepositoryContext
                | Operation::RefreshRepositoryContext
                | Operation::SetForkContributionTarget { .. }
                | Operation::BranchNameRules { .. }
                | Operation::BranchPolicy
                | Operation::RenameBranchPreview { .. }
                | Operation::RenameBranch { .. }
                | Operation::BranchRenameHistory
                | Operation::AcknowledgeBranchRename { .. }
                | Operation::ConflictDetail { .. }
                | Operation::StageConflict { .. }
                | Operation::ResolveConflict { .. }
                | Operation::DiscardPreview { .. }
                | Operation::DiscardBatchPreview { .. }
                | Operation::DiscardBatch { .. }
                | Operation::Discard { .. }
                | Operation::ForgetDiscard { .. }
                | Operation::ListDiscards
                | Operation::UndoDiscard { .. }
                | Operation::DiffDetail { .. }
                | Operation::SelectDiff { .. }
                | Operation::SelectRenamedDiff { .. }
        )
    }

    pub(crate) async fn execute_branch_operation(&self, operation: Operation) -> Result<Value> {
        match operation {
            Operation::CheckoutHistory => return self.checkout_history().await,
            Operation::AcknowledgeCheckout { receipt_id } => {
                return self.acknowledge_checkout(&receipt_id).await;
            }
            Operation::Checkout {
                branch,
                strategy,
                basis,
                replace_stash,
                restore_index,
            } => {
                return self
                    .checkout_reviewed(
                        &branch,
                        strategy,
                        basis.as_deref(),
                        replace_stash,
                        restore_index,
                    )
                    .await;
            }
            Operation::StashList => return self.stash_list().await,
            Operation::RendererStashChanges { oid } => {
                return self.renderer_stash_changes(&oid).await;
            }
            Operation::RendererStashSave { branch } => {
                return self.renderer_stash_save(&branch).await;
            }
            Operation::RendererStashPop { oid, index, basis } => {
                return self.renderer_stash_action(&oid, index, &basis, true).await;
            }
            Operation::RendererStashDrop { oid, index, basis } => {
                return self.renderer_stash_action(&oid, index, &basis, false).await;
            }
            Operation::StashSave {
                message,
                include_untracked,
                desktop,
            } => return self.stash_save(message, include_untracked, desktop).await,
            Operation::StashFiles { oid } => return self.stash_files(&oid).await,
            Operation::StashApply {
                oid,
                index,
                basis,
                restore_index,
                pop,
            } => {
                return self
                    .stash_apply(&oid, index, basis.as_deref(), restore_index, pop)
                    .await;
            }
            Operation::StashDrop { oid, index, basis } => {
                return self.stash_drop(&oid, index, &basis).await;
            }
            Operation::StashMove {
                oid,
                index,
                basis,
                branch,
            } => return self.stash_move(&oid, index, &basis, &branch).await,
            Operation::History {
                revision,
                offset,
                limit,
            } => return self.history(revision, offset, limit).await,
            Operation::CommitFiles { commit, parent } => {
                return self.commit_files(&commit, parent).await;
            }
            Operation::CommitDiff {
                path,
                commit,
                parent,
            } => return self.commit_file_diff(path, &commit, parent).await,
            Operation::CreateBranchPreview {
                name,
                start_point,
                no_track,
                checkout,
            } => {
                return self
                    .create_branch_preview(&name, start_point, no_track, checkout)
                    .await;
            }
            Operation::CreateBranch {
                name,
                start_point,
                no_track,
                checkout,
                strategy,
                basis,
                replace_stash,
                restore_index,
            } => {
                return self
                    .create_branch_reviewed(
                        &name,
                        stash::checkout::CreationRequest {
                            start_point,
                            no_track,
                            track_direct: false,
                            checkout,
                        },
                        strategy,
                        basis.as_deref(),
                        replace_stash,
                        restore_index,
                    )
                    .await;
            }
            Operation::DeleteBranchPreview {
                name,
                to_checkout,
                upstream,
            } => {
                return self
                    .delete_branch_preview(&name, to_checkout.as_deref(), upstream.as_ref())
                    .await;
            }
            Operation::DeleteBranch {
                name,
                to_checkout,
                ref_only,
                force,
                strategy,
                basis,
                replace_stash,
                restore_index,
                upstream,
            } => {
                return self
                    .delete_branch_reviewed(
                        &name,
                        stash::checkout::DeletionRequest {
                            to_checkout,
                            ref_only,
                            force,
                            strategy,
                            basis,
                            replace_stash,
                            restore_index,
                            upstream,
                        },
                    )
                    .await;
            }
            Operation::RemoteDeletionTargets => return self.remote_deletion_targets().await,
            Operation::RemoteBranchDeletePreview { request } => {
                return self.remote_branch_delete_preview(request).await;
            }
            Operation::DeleteRemoteBranch { request, basis } => {
                return self.delete_remote_branch(request, basis.as_deref()).await;
            }
            Operation::RemoteDeletionHistory => return self.remote_deletion_history().await,
            Operation::RestoreRemoteTip {
                receipt_id,
                endpoint,
                name,
            } => return self.restore_remote_tip(&receipt_id, endpoint, &name).await,
            Operation::ForgetRemoteDeletion { receipt_id } => {
                return self.forget_remote_deletion(&receipt_id).await;
            }
            Operation::DeletedBranches => return self.deleted_branches().await,
            Operation::RestoreDeletedBranch { receipt_id, name } => {
                return self
                    .restore_deleted_branch(&receipt_id, name.as_deref())
                    .await;
            }
            Operation::ForgetDeletedBranch { receipt_id } => {
                return self.forget_deleted_branch(&receipt_id).await;
            }
            Operation::BranchList => return self.branch_list_with_policy().await,
            Operation::StatusContext => return self.status_context().await,
            Operation::RendererLastFetch => return self.renderer_last_fetch().await,
            Operation::RendererCherryPickState => return self.renderer_cherry_pick_state().await,
            Operation::RendererRebaseState => return self.renderer_rebase_state().await,
            Operation::StatusConflictDetails { kind } => {
                return self.status_conflict_details(kind).await;
            }
            Operation::BranchEnumeration { prefixes } => {
                return self.branch_enumeration(&prefixes).await;
            }
            Operation::BranchMerged { branch } => return self.branches_merged(&branch).await,
            Operation::BranchPointsAt { commitish } => {
                return self.branches_pointing_at(&commitish).await;
            }
            Operation::AheadBehind { range } => return self.ahead_behind(&range).await,
            Operation::RevisionList { range } => return self.revision_list(&range).await,
            Operation::HasMergeCommits { range } => return self.has_merge_commits(&range).await,
            Operation::UpstreamSetupPreview => return self.upstream_setup_preview().await,
            Operation::SetupUpstream { basis } => {
                return self.setup_upstream(basis.as_deref()).await;
            }
            Operation::PublishContext { host } => return self.publish_context(&host).await,
            Operation::PublishPreview { request } => return self.publish_preview(&request).await,
            Operation::PublishCreate {
                request,
                basis,
                acknowledge_partial,
            } => {
                return self
                    .publish_create(&request, &basis, acknowledge_partial)
                    .await;
            }
            Operation::PublishContinuePreview { receipt_id } => {
                return self.publish_continue_preview(&receipt_id).await;
            }
            Operation::PublishContinue {
                receipt_id,
                basis,
                acknowledge_partial,
            } => {
                return self
                    .publish_continue(&receipt_id, &basis, acknowledge_partial)
                    .await;
            }
            Operation::PublishHistory {} => return self.publish_history().await,
            Operation::AcknowledgePublish { receipt_id } => {
                return self.acknowledge_publish(&receipt_id).await;
            }
            Operation::PublishOrganizations { host, target } => {
                return self.publish_organizations(&host, target).await;
            }
            Operation::RepositoryAccount => return self.repository_account().await,
            Operation::RepositoryAccountCatalog => return self.repository_account_catalog().await,
            Operation::RepositoryAccountPreview { target } => {
                return self.repository_account_preview(target).await;
            }
            Operation::SetRepositoryAccount { target, basis } => {
                return self.set_repository_account(target, &basis).await;
            }
            Operation::RepositoryContext => return self.repository_context().await,
            Operation::RefreshRepositoryContext => return self.refresh_repository_context().await,
            Operation::SetForkContributionTarget { target, basis } => {
                return self
                    .set_fork_contribution_target(target, basis.as_deref())
                    .await;
            }
            Operation::BranchNameRules { name } => {
                return Ok(serde_json::to_value(self.branch_name_rules(&name).await?)?);
            }
            Operation::BranchPolicy => {
                return Ok(serde_json::to_value(self.branch_policy().await?)?);
            }
            Operation::RenameBranchPreview { name, new_name } => {
                return self.rename_branch_preview(&name, &new_name).await;
            }
            Operation::RenameBranch {
                name,
                new_name,
                basis,
            } => return self.rename_branch(&name, &new_name, basis.as_deref()).await,
            Operation::BranchRenameHistory => return self.branch_rename_history().await,
            Operation::AcknowledgeBranchRename { receipt_id } => {
                return self.acknowledge_branch_rename(&receipt_id).await;
            }
            Operation::ConflictDetail {
                path,
                max_working_bytes,
                certificate_only,
            } => {
                return self
                    .conflict_detail_bounded(path, max_working_bytes, certificate_only)
                    .await;
            }
            Operation::StageConflict {
                path,
                basis,
                allow_markers,
            } => return self.stage_conflict(path, &basis, allow_markers).await,
            Operation::ResolveConflict {
                path,
                choice,
                basis,
            } => return self.resolve_conflict(path, choice, &basis).await,

            Operation::DiscardPreview {
                path,
                scope,
                selection,
            } => return Box::pin(self.discard_preview(path, scope, selection)).await,
            Operation::DiscardBatchPreview { paths } => {
                return Box::pin(self.discard_batch_preview(paths)).await;
            }
            Operation::DiscardBatch { paths, basis } => {
                return Box::pin(self.discard_batch(paths, &basis)).await;
            }
            Operation::Discard {
                path,
                scope,
                selection,
                basis,
            } => return Box::pin(self.discard(path, scope, selection, &basis)).await,
            Operation::ForgetDiscard { undo_id } => return self.forget_discard(&undo_id).await,
            Operation::ListDiscards => return self.list_discards().await,
            Operation::UndoDiscard { undo_id } => {
                return Box::pin(self.undo_discard(&undo_id)).await;
            }
            Operation::DiffDetail { path, staged } => return self.diff_detail(path, staged).await,
            Operation::SelectDiff {
                path,
                staged,
                basis,
                lines,
            } => return self.select_diff(path, staged, &basis, lines).await,
            Operation::SelectRenamedDiff {
                path,
                original_path,
                basis,
                lines,
                preserve_source,
            } => {
                return Box::pin(self.select_renamed_diff(
                    path,
                    original_path,
                    &basis,
                    lines,
                    preserve_source,
                ))
                .await;
            }
            _ => unreachable!(
                "operation is not part of the stash, branch, publish, conflict, and discard operations dispatch group"
            ),
        }
    }
}
