use crate::*;

impl Repository {
    pub(crate) fn handles_renderer_diff_operation(operation: &Operation) -> bool {
        matches!(
            operation,
            Operation::RendererCommitDiff { .. }
                | Operation::RendererCompareDiff { .. }
                | Operation::RendererCompareChanges { .. }
                | Operation::RendererResolutionBegin
                | Operation::RendererResolutionAppend { .. }
                | Operation::RendererResolutionDiff { .. }
                | Operation::RendererCompareDiffChunk { .. }
                | Operation::RendererCompareDiffRelease { .. }
                | Operation::RendererStagedDiff { .. }
                | Operation::RendererWorkingFile { .. }
                | Operation::RendererWorkingFileMetadata { .. }
                | Operation::RendererWriteWorkingFile { .. }
                | Operation::RendererWorkingDiff { .. }
                | Operation::RendererBlobPrefix { .. }
                | Operation::RendererBlobSnapshot { .. }
                | Operation::RendererBlobChunk { .. }
        )
    }

    pub(crate) async fn execute_renderer_diff_operation(
        &self,
        operation: Operation,
    ) -> Result<Value> {
        match operation {
            Operation::RendererCommitDiff {
                revision,
                path,
                old_path,
                hide_whitespace,
                snapshot,
            } => {
                return self
                    .renderer_commit_diff(&revision, path, old_path, hide_whitespace, snapshot)
                    .await;
            }
            Operation::RendererCompareDiff {
                before,
                after,
                merge_base,
                path,
                old_path,
                hide_whitespace,
                snapshot,
            } => {
                if snapshot {
                    return self
                        .renderer_compare_diff_snapshot(
                            &before,
                            &after,
                            merge_base,
                            path,
                            old_path,
                            hide_whitespace,
                        )
                        .await;
                }
                return self
                    .renderer_compare_diff(
                        &before,
                        &after,
                        merge_base,
                        path,
                        old_path,
                        hide_whitespace,
                    )
                    .await;
            }
            Operation::RendererCompareChanges {
                before,
                after,
                merge_base,
            } => {
                return self
                    .renderer_compare_changes(&before, &after, merge_base)
                    .await;
            }
            Operation::RendererResolutionBegin => {
                let permit = comparison_snapshots::reserve().await?;
                comparison_snapshots::insert_upload(&self.id(), permit)
            }
            Operation::RendererResolutionAppend {
                snapshot_id,
                offset,
                data,
            } => comparison_snapshots::append_upload(
                &self.id(),
                uuid::Uuid::parse_str(&snapshot_id)?,
                offset,
                &data,
            ),
            Operation::RendererResolutionDiff {
                snapshot_id,
                size,
                path,
                stage,
                hide_whitespace,
            } => {
                return self
                    .renderer_resolution_diff(path, stage, hide_whitespace, &snapshot_id, size)
                    .await;
            }
            Operation::RendererCompareDiffChunk {
                snapshot_id,
                offset,
                length,
            } => comparison_snapshots::chunk(
                &self.id(),
                uuid::Uuid::parse_str(&snapshot_id)?,
                offset,
                length,
            ),
            Operation::RendererCompareDiffRelease { snapshot_id } => {
                comparison_snapshots::release(&self.id(), uuid::Uuid::parse_str(&snapshot_id)?)
            }
            Operation::RendererStagedDiff { amend_head } => {
                return self.renderer_staged_diff(amend_head.as_deref()).await;
            }
            Operation::RendererWorkingFile {
                path,
                max_bytes,
                sha256,
                prefix,
            } => {
                return self
                    .renderer_working_file_with_digest(path, max_bytes, sha256, prefix)
                    .await;
            }
            Operation::RendererWorkingFileMetadata { paths } => {
                return self.renderer_working_file_metadata(paths).await;
            }
            Operation::RendererWriteWorkingFile {
                path,
                snapshot_id,
                size,
            } => {
                return self
                    .renderer_write_working_file(path, snapshot_id, size)
                    .await;
            }
            Operation::RendererWorkingDiff {
                path,
                base,
                hide_whitespace,
                no_textconv,
            } => {
                return self
                    .renderer_working_diff(path, base, hide_whitespace, no_textconv)
                    .await;
            }
            Operation::RendererBlobPrefix {
                revision,
                path,
                length,
            } => {
                return self.renderer_blob_prefix(&revision, path, length).await;
            }
            Operation::RendererBlobSnapshot { revision, path } => {
                return self.renderer_blob_snapshot(&revision, path).await;
            }
            Operation::RendererBlobChunk {
                revision,
                path,
                offset,
                length,
                expected_oid,
            } => {
                return self
                    .renderer_blob_chunk(&revision, path, offset, length, expected_oid.as_deref())
                    .await;
            }
            _ => unreachable!(
                "operation is not part of the renderer diff and comparison operations dispatch group"
            ),
        }
    }
}
