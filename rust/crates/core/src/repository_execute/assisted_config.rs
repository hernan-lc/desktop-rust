use crate::*;

impl Repository {
    pub(crate) fn handles_assisted_config_operation(operation: &Operation) -> bool {
        matches!(
            operation,
            Operation::GitSettings { .. }
                | Operation::GitDescription
                | Operation::IndexChanges
                | Operation::RendererCommit { .. }
                | Operation::RendererAuthors { .. }
                | Operation::RendererHistory { .. }
                | Operation::RendererRecentBranches
                | Operation::RendererBranchCheckouts { .. }
                | Operation::RendererStashLog
                | Operation::RendererTagRefs
                | Operation::RendererCommitChanges { .. }
                | Operation::RefLockContext { .. }
                | Operation::AssistedCommitHead { .. }
                | Operation::AssistedCommitSafety
                | Operation::AssistedCommitConfig
                | Operation::AssistedCommitPushConfig { .. }
                | Operation::AssistedCommitConfigValues { .. }
                | Operation::AssistedCommitRemotePushUrls { .. }
                | Operation::AssistedCommitConfigPath { .. }
                | Operation::AssistedCommitAttributeSource { .. }
                | Operation::AssistedCommitStagedConfigValues { .. }
                | Operation::AssistedCommitRefFormat { .. }
                | Operation::AssistedCommitRefs
                | Operation::AssistedCommitIndexEntries
                | Operation::AssistedCommitIndexState { .. }
                | Operation::AssistedCommitRealpath { .. }
                | Operation::AssistedCommitStat { .. }
                | Operation::AssistedCommitReadFile { .. }
                | Operation::AssistedCommitReadLink { .. }
                | Operation::AssistedCommitVerifiedRead { .. }
                | Operation::AssistedCommitVerifiedReadMany { .. }
                | Operation::AssistedCommitWorkspaceCreate
                | Operation::AssistedCommitWorkspaceRemove { .. }
                | Operation::AssistedCommitRename { .. }
                | Operation::AssistedCommitUnlink { .. }
                | Operation::AssistedCommitSelectedFileState { .. }
                | Operation::AssistedCommitReadDir { .. }
                | Operation::AssistedCommitPushParentsVerify { .. }
                | Operation::AssistedCommitSelectedFilesVerify { .. }
                | Operation::AssistedCommitPushDirectoryScan { .. }
                | Operation::AssistedCommitGitPath { .. }
                | Operation::RendererCredential { .. }
                | Operation::RendererHooks { .. }
        )
    }

    pub(crate) async fn execute_assisted_config_operation(
        &self,
        operation: Operation,
    ) -> Result<Value> {
        match operation {
            Operation::GitSettings { scope } => return git_settings(&self.path, scope).await,
            Operation::GitDescription => return self.git_description().await,
            Operation::IndexChanges => return self.index_changes().await,
            Operation::RendererCommit { revision } => return self.renderer_commit(&revision).await,
            Operation::RendererAuthors { revisions } => {
                return self.renderer_authors(&revisions).await;
            }
            Operation::RendererHistory {
                revision,
                limit,
                skip,
                first_parent,
                exclude_remotes,
            } => {
                return self
                    .renderer_history(
                        revision.as_deref(),
                        limit,
                        skip,
                        first_parent,
                        exclude_remotes,
                    )
                    .await;
            }
            Operation::RendererRecentBranches => return self.renderer_reflog(false).await,
            Operation::RendererBranchCheckouts { after_date } => {
                return self.renderer_branch_checkouts(&after_date).await;
            }
            Operation::RendererStashLog => return self.renderer_reflog(true).await,
            Operation::RendererTagRefs => return self.renderer_tag_refs().await,
            Operation::RendererCommitChanges { revision } => {
                return self.renderer_commit_changes(&revision).await;
            }
            Operation::RefLockContext {
                reference,
                expected_value,
            } => {
                return self.ref_lock_context(&reference, &expected_value).await;
            }
            Operation::AssistedCommitHead { environment } => {
                return self.assisted_commit_head(&environment).await;
            }
            Operation::AssistedCommitSafety => {
                return self.assisted_commit_safety().await;
            }
            Operation::AssistedCommitConfig => {
                return self.assisted_commit_config().await;
            }
            Operation::AssistedCommitPushConfig { environment } => {
                return self.assisted_commit_push_config(&environment).await;
            }
            Operation::AssistedCommitConfigValues { key, environment } => {
                return self.assisted_commit_config_values(&key, &environment).await;
            }
            Operation::AssistedCommitRemotePushUrls {
                remote,
                all,
                environment,
            } => {
                return self
                    .assisted_commit_remote_push_urls(&remote, all, &environment)
                    .await;
            }
            Operation::AssistedCommitConfigPath {
                variable,
                environment,
            } => {
                return self
                    .assisted_commit_config_path(&variable, &environment)
                    .await;
            }
            Operation::AssistedCommitAttributeSource {
                variable,
                environment,
            } => {
                return self
                    .assisted_commit_attribute_source(&variable, &environment)
                    .await;
            }
            Operation::AssistedCommitStagedConfigValues {
                key,
                snapshot_id,
                size,
                environment,
            } => {
                return self
                    .assisted_commit_staged_config_values(&key, &snapshot_id, size, &environment)
                    .await;
            }
            Operation::AssistedCommitRefFormat { reference } => {
                return self.assisted_commit_ref_format(&reference).await;
            }
            Operation::AssistedCommitRefs => {
                return self.assisted_commit_refs().await;
            }
            Operation::AssistedCommitIndexEntries => {
                return self.assisted_commit_index_entries().await;
            }
            Operation::AssistedCommitIndexState { path } => {
                return self.assisted_commit_index_state(path).await;
            }
            Operation::AssistedCommitRealpath { path } => {
                return self.assisted_commit_realpath(path).await;
            }
            Operation::AssistedCommitStat { path } => {
                return self.assisted_commit_stat(path).await;
            }
            Operation::AssistedCommitReadFile { path, max_bytes } => {
                return self.assisted_commit_read_file(path, max_bytes).await;
            }
            Operation::AssistedCommitReadLink { path } => {
                return self.assisted_commit_read_link(path).await;
            }
            Operation::AssistedCommitVerifiedRead { path, max_bytes } => {
                return self.assisted_commit_verified_read(path, max_bytes).await;
            }
            Operation::AssistedCommitVerifiedReadMany { paths, max_bytes } => {
                return self
                    .assisted_commit_verified_read_many(paths, max_bytes)
                    .await;
            }
            Operation::AssistedCommitWorkspaceCreate => {
                return self.assisted_commit_workspace_create().await;
            }
            Operation::AssistedCommitWorkspaceRemove { path, dev, ino } => {
                return self.assisted_commit_workspace_remove(path, dev, ino).await;
            }
            Operation::AssistedCommitRename { from, to } => {
                return self.assisted_commit_rename(from, to).await;
            }
            Operation::AssistedCommitUnlink { path } => {
                return self.assisted_commit_unlink(path).await;
            }
            Operation::AssistedCommitSelectedFileState { path } => {
                return self.assisted_commit_selected_file_state(path).await;
            }
            Operation::AssistedCommitReadDir { path } => {
                return self.assisted_commit_read_dir(path).await;
            }
            Operation::AssistedCommitPushParentsVerify { paths } => {
                return self.assisted_commit_push_parents_verify(paths).await;
            }
            Operation::AssistedCommitSelectedFilesVerify { files } => {
                return self.assisted_commit_selected_files_verify(files).await;
            }
            Operation::AssistedCommitPushDirectoryScan { path } => {
                return self.assisted_commit_push_directory_scan(path).await;
            }
            Operation::AssistedCommitGitPath { git_path } => {
                return self.assisted_commit_git_path(&git_path).await;
            }
            Operation::RendererCredential {
                command,
                input_base64,
                interactive,
                software_rendering,
            } => {
                return self
                    .renderer_credential(&command, &input_base64, interactive, software_rendering)
                    .await;
            }
            Operation::RendererHooks {
                filter,
                environment,
            } => {
                return self.renderer_hooks(&filter, &environment).await;
            }
            _ => unreachable!(
                "operation is not part of the repository metadata and assisted-commit configuration/file operations dispatch group"
            ),
        }
    }
}
