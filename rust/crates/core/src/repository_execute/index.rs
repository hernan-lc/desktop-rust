use crate::*;

impl Repository {
    pub(crate) fn handles_index_operation(operation: &Operation) -> bool {
        matches!(
            operation,
            Operation::LfsTransfer { .. }
                | Operation::LfsCheckout { .. }
                | Operation::LfsTrack { .. }
                | Operation::LfsUntrack { .. }
                | Operation::LfsToolStatus
                | Operation::LfsStatus { .. }
                | Operation::LfsFileTracking { .. }
                | Operation::LfsInstall { .. }
                | Operation::Submodules
                | Operation::RendererCheckoutIndex { .. }
                | Operation::RendererCheckoutHeadPaths { .. }
                | Operation::RendererResetIndex { .. }
                | Operation::RendererUpdateIndex { .. }
                | Operation::RendererUnstageAll
                | Operation::RendererRemoveIndexAll
                | Operation::RendererDeleteInitialHead { .. }
                | Operation::RendererUpdateRefTransaction { .. }
                | Operation::VerifySelectedIndex { .. }
                | Operation::RendererSubmoduleStatus
                | Operation::RendererResetSubmodules { .. }
                | Operation::RendererUpdateSubmodules { .. }
                | Operation::SubmoduleDisplayUrl { .. }
                | Operation::SubmoduleUpdate { .. }
                | Operation::SubmoduleSync { .. }
                | Operation::SubmoduleDeinit { .. }
                | Operation::SubmoduleAdd { .. }
        )
    }

    pub(crate) async fn execute_index_operation(&self, operation: Operation) -> Result<Value> {
        match operation {
            Operation::LfsTransfer { request } => return self.lfs_transfer(request).await,
            Operation::LfsCheckout { patterns } => return self.lfs_checkout(patterns).await,
            Operation::LfsTrack {
                patterns,
                filename,
                lockable,
            } => return self.lfs_track(patterns, filename, lockable, false).await,
            Operation::LfsUntrack { patterns } => {
                return self.lfs_track(patterns, false, None, true).await;
            }
            Operation::LfsToolStatus => return lfs_tool_status(&self.path).await,
            Operation::LfsStatus { paths } => return self.lfs_status(paths).await,
            Operation::LfsFileTracking { paths } => return self.lfs_file_tracking(paths).await,
            Operation::LfsInstall {
                scope,
                force,
                skip_repo,
                skip_smudge,
            } => return lfs_install(&self.path, scope, force, skip_repo, skip_smudge).await,
            Operation::Submodules => return self.submodules().await,
            Operation::RendererCheckoutIndex { paths } => {
                return self.renderer_checkout_index(paths).await;
            }
            Operation::RendererCheckoutHeadPaths { paths } => {
                return self.renderer_checkout_head_paths(paths).await;
            }
            Operation::RendererResetIndex { paths } => {
                return self.renderer_reset_index(paths).await;
            }
            Operation::RendererUpdateIndex {
                paths,
                force_remove,
            } => {
                return self.renderer_update_index(paths, force_remove).await;
            }
            Operation::RendererUnstageAll => {
                return self.renderer_unstage_all().await;
            }
            Operation::RendererRemoveIndexAll => {
                return self.renderer_remove_index_all().await;
            }
            Operation::RendererDeleteInitialHead { expected_oid } => {
                return self.renderer_delete_initial_head(&expected_oid).await;
            }
            Operation::RendererUpdateRefTransaction {
                reference,
                old_value,
                new_value,
                reason,
                environment,
            } => {
                return self
                    .renderer_update_ref_transaction(
                        &reference,
                        &old_value,
                        new_value.as_deref(),
                        reason.as_deref(),
                        &environment,
                    )
                    .await
                    .map(|()| Value::Null);
            }
            Operation::VerifySelectedIndex { tree, head, branch } => {
                return self
                    .verify_selected_index(&tree, head.as_deref(), branch.as_deref())
                    .await;
            }
            Operation::RendererSubmoduleStatus => return self.renderer_submodule_status().await,
            Operation::RendererResetSubmodules { paths } => {
                return self.renderer_reset_submodules(paths).await;
            }
            Operation::RendererUpdateSubmodules {
                allow_file_protocol,
            } => {
                return self.renderer_update_submodules(allow_file_protocol).await;
            }
            Operation::SubmoduleDisplayUrl { path } => {
                return self.submodule_display_url(path).await;
            }
            Operation::SubmoduleUpdate { paths, recursive } => {
                return self
                    .submodule_command("update", paths, recursive, false)
                    .await;
            }
            Operation::SubmoduleSync { paths, recursive } => {
                return self
                    .submodule_command("sync", paths, recursive, false)
                    .await;
            }
            Operation::SubmoduleDeinit { paths, force } => {
                return self.submodule_command("deinit", paths, false, force).await;
            }
            Operation::SubmoduleAdd { url, path, name } => {
                return self.submodule_add(url, path, name).await;
            }

            _ => unreachable!(
                "operation is not part of the LFS, index, and submodule operations dispatch group"
            ),
        }
    }
}
