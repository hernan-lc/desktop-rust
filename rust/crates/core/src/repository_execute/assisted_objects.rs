use crate::*;

impl Repository {
    pub(crate) fn handles_assisted_objects_operation(operation: &Operation) -> bool {
        matches!(
            operation,
            Operation::AssistedCommitTreeEntry { .. }
                | Operation::AssistedCommitBlob { .. }
                | Operation::AssistedCommitHashBlob { .. }
                | Operation::AssistedCommitVerifyCreatedCommit { .. }
                | Operation::AssistedCommitPrivateTip { .. }
                | Operation::AssistedCommitFrozenDiff { .. }
                | Operation::AssistedCommitCertifyDiff { .. }
                | Operation::AssistedCommitNativeFullConversion { .. }
                | Operation::AssistedCommitCreate { .. }
                | Operation::AssistedCommitValidateMessages { .. }
                | Operation::AssistedCommitCaptureConfig { .. }
                | Operation::AssistedCommitIndexTree { .. }
                | Operation::AssistedCommitTreeRevision { .. }
                | Operation::AssistedCommitDiffDriver { .. }
                | Operation::AssistedCommitPushPaths { .. }
                | Operation::AssistedCommitFenceCapture { .. }
                | Operation::AssistedCommitFenceVerify { .. }
                | Operation::AssistedCommitFenceVerifyMany { .. }
                | Operation::AssistedCommitFenceRelease { .. }
                | Operation::AssistedCommitLockAcquire { .. }
                | Operation::AssistedCommitLockRelease { .. }
                | Operation::AssistedCommitLockConsume { .. }
                | Operation::AssistedCommitLockWrite { .. }
                | Operation::AssistedCommitInstallFile { .. }
                | Operation::AssistedCommitInitializePrivate { .. }
        )
    }

    pub(crate) async fn execute_assisted_objects_operation(
        &self,
        operation: Operation,
    ) -> Result<Value> {
        match operation {
            Operation::AssistedCommitTreeEntry {
                tree,
                path,
                environment,
            } => {
                return self
                    .assisted_commit_tree_entry(&tree, path, &environment)
                    .await;
            }
            Operation::AssistedCommitBlob { sha, environment } => {
                return self.assisted_commit_blob(&sha, &environment).await;
            }
            Operation::AssistedCommitHashBlob {
                bytes_base64,
                snapshot_id,
                size,
                path,
                environment,
            } => {
                return self
                    .assisted_commit_hash_blob(
                        &bytes_base64,
                        snapshot_id.as_deref(),
                        size,
                        path,
                        &environment,
                    )
                    .await;
            }
            Operation::AssistedCommitVerifyCreatedCommit {
                sha,
                parent,
                tree,
                environment,
            } => {
                return self
                    .assisted_commit_verify_created_commit(
                        &sha,
                        parent.as_deref(),
                        &tree,
                        &environment,
                    )
                    .await;
            }
            Operation::AssistedCommitPrivateTip { environment } => {
                return self.assisted_commit_private_tip(&environment).await;
            }
            Operation::AssistedCommitFrozenDiff {
                base,
                tree,
                paths,
                environment,
            } => {
                return self
                    .assisted_commit_frozen_diff(&base, &tree, &paths, &environment)
                    .await;
            }
            Operation::AssistedCommitCertifyDiff {
                base,
                path,
                environment,
            } => {
                return self
                    .assisted_commit_certify_diff(base.as_deref(), &path, &environment)
                    .await;
            }
            Operation::AssistedCommitNativeFullConversion {
                base_tree,
                revision,
                path,
                bytes_base64,
                snapshot_id,
                size,
                mode,
                filter_output,
                environment,
            } => {
                return self
                    .assisted_commit_native_full_conversion(
                        &base_tree,
                        &revision,
                        &path,
                        &bytes_base64,
                        snapshot_id.as_deref(),
                        size,
                        &mode,
                        &filter_output,
                        &environment,
                    )
                    .await;
            }
            Operation::AssistedCommitCreate {
                message_base64,
                skip_hooks,
                sign_off,
                allow_empty,
                environment,
                interactive_hook_decision,
            } => {
                return self
                    .assisted_commit_create(
                        &message_base64,
                        skip_hooks,
                        sign_off,
                        allow_empty,
                        &environment,
                        interactive_hook_decision,
                    )
                    .await;
            }
            Operation::AssistedCommitValidateMessages {
                initial_sha,
                trees,
                messages,
                sign_off,
                environment,
            } => {
                return self
                    .assisted_commit_validate_messages(
                        initial_sha.as_deref(),
                        &trees,
                        &messages,
                        sign_off,
                        &environment,
                    )
                    .await;
            }
            Operation::AssistedCommitCaptureConfig { environment } => {
                return self.assisted_commit_capture_config(&environment).await;
            }
            Operation::AssistedCommitIndexTree {
                base,
                entries,
                index_entries_base64,
                include_index,
                use_environment_index,
                environment,
            } => {
                return self
                    .assisted_commit_index_tree(
                        base.as_deref(),
                        &entries,
                        index_entries_base64.as_deref(),
                        include_index,
                        use_environment_index,
                        &environment,
                    )
                    .await;
            }
            Operation::AssistedCommitTreeRevision {
                revision,
                environment,
            } => {
                return self
                    .assisted_commit_tree_revision(&revision, &environment)
                    .await;
            }
            Operation::AssistedCommitDiffDriver { path, environment } => {
                return self.assisted_commit_diff_driver(path, &environment).await;
            }
            Operation::AssistedCommitPushPaths {
                branch_ref,
                environment,
            } => {
                return self
                    .assisted_commit_push_paths(&branch_ref, &environment)
                    .await;
            }
            Operation::AssistedCommitFenceCapture {
                paths,
                mode,
                budget,
            } => {
                return self
                    .assisted_commit_fence_capture(paths, mode, budget)
                    .await;
            }
            Operation::AssistedCommitFenceVerify { fence_id } => {
                return self.assisted_commit_fence_verify(fence_id).await;
            }
            Operation::AssistedCommitFenceVerifyMany { fence_ids } => {
                return self.assisted_commit_fence_verify_many(fence_ids).await;
            }
            Operation::AssistedCommitFenceRelease { fence_id } => {
                self.assisted_commit_fence_release(&fence_id)
            }
            Operation::AssistedCommitLockAcquire {
                path,
                mode,
                create_parent,
            } => {
                return self
                    .assisted_commit_lock_acquire(&path, mode, create_parent)
                    .await;
            }
            Operation::AssistedCommitLockRelease {
                lock_id,
                close_only,
            } => {
                return self.assisted_commit_lock_release(lock_id, close_only).await;
            }
            Operation::AssistedCommitLockConsume { lock_id } => {
                return self.assisted_commit_lock_consume(lock_id).await;
            }
            Operation::AssistedCommitLockWrite {
                lock_id,
                data_base64,
                chmod,
                atime_ms,
                mtime_ms,
                sync,
            } => {
                return self
                    .assisted_commit_lock_write(
                        lock_id,
                        data_base64,
                        chmod,
                        atime_ms,
                        mtime_ms,
                        sync,
                    )
                    .await;
            }
            Operation::AssistedCommitInstallFile {
                lock_id,
                target_path,
                expected_pre_state,
            } => {
                return self
                    .assisted_commit_install_file(lock_id, &target_path, expected_pre_state)
                    .await;
            }
            Operation::AssistedCommitInitializePrivate {
                directory,
                work_tree,
                head_base64,
                index_path,
                passthrough,
                external_attributes_base64,
            } => {
                return self
                    .assisted_commit_initialize_private(
                        &directory,
                        &work_tree,
                        &head_base64,
                        &index_path,
                        &passthrough,
                        external_attributes_base64.as_deref(),
                    )
                    .await;
            }
            _ => unreachable!(
                "operation is not part of the assisted-commit object, fence, and lock operations dispatch group"
            ),
        }
    }
}
