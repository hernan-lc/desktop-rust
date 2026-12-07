//! Recovery and inspection operations for durable selected-commit checkpoints.

use super::*;

impl Repository {
    /// Complete index installation when a recorded ref or retained prepared
    /// receipt can be verified against the actual repository state.
    pub(crate) async fn recover_published_commit_checkpoint(&self, id: &str) -> Result<Value> {
        let base = self.checkpoint_directory().await?;
        read_checkpoint(&base, id, &self.id())?;
        let _use_lock = CheckpointUse::acquire(&base, id)?;
        let mut record = read_checkpoint(&base, id, &self.id())?;
        anyhow::ensure!(
            matches!(record.state.as_str(), "publishing" | "published"),
            "checkpoint does not have a recoverable published commit"
        );
        let was_publishing = record.state == "publishing";
        let published = if was_publishing {
            read_reference_receipt(&base, &record)?
                .context("missing prepared reference receipt; checkpoint retained")?
        } else {
            record
                .published_oid
                .clone()
                .context("missing published commit")?
        };
        let expected_index = record.published_index.clone();
        let tree = record.tree.clone().context("missing reviewed tree")?;
        let index_path = self.index_path().await?;
        let mut transaction = IndexTransaction::begin(&index_path)?;
        let directory = base.join(id);
        let private_index_path = directory.join("index.commit");
        let _private_index_lock = IndexTransaction::begin(&private_index_path)?;
        let _references = self.lock_discard_refs().await?;
        self.inspect_commit_checkpoint(id).await?;
        let head = self
            .run(&args(&["rev-parse", "--verify", "--quiet", "HEAD"]))
            .await?;
        let branch = self
            .run(&args(&["symbolic-ref", "--quiet", "HEAD"]))
            .await?;
        let current_branch = if branch.code == 0 {
            Some(std::str::from_utf8(&branch.stdout)?.trim())
        } else {
            None
        };
        anyhow::ensure!(
            head.code == 0
                && std::str::from_utf8(&head.stdout)?.trim() == published
                && matches!(branch.code, 0 | 1)
                && current_branch == record.branch.as_deref(),
            "HEAD or branch changed; checkpoint retained for inspection"
        );
        let direct_head = self
            .run(&args(&["symbolic-ref", "--quiet", "--no-recurse", "HEAD"]))
            .await?;
        anyhow::ensure!(
            direct_head.code == branch.code && direct_head.stdout == branch.stdout,
            "HEAD is not a direct branch reference; checkpoint retained for inspection"
        );
        if let Some(name) = record.branch.as_deref() {
            let direct_branch = self.run(&args(&["symbolic-ref", "--quiet", name])).await?;
            anyhow::ensure!(
                direct_branch.code == 1,
                "branch is not a direct reference; checkpoint retained for inspection"
            );
        }
        let commit = self
            .run(&args(&[
                "--no-replace-objects",
                "cat-file",
                "commit",
                &published,
            ]))
            .await?;
        anyhow::ensure!(commit.code == 0, "published commit is unavailable");
        let mut headers = commit
            .stdout
            .split(|byte| *byte == b'\n')
            .take_while(|line| !line.is_empty());
        let commit_tree = headers
            .next()
            .and_then(|line| line.strip_prefix(b"tree "))
            .context("invalid published commit")?;
        let commit_parents: Vec<&[u8]> = headers
            .filter_map(|line| line.strip_prefix(b"parent "))
            .collect();
        let expected_parents = record
            .parents
            .as_ref()
            .context("missing reviewed parents")?;
        anyhow::ensure!(
            commit_tree == tree.as_bytes()
                && commit_parents
                    .iter()
                    .copied()
                    .eq(expected_parents.iter().map(|parent| parent.as_bytes())),
            "published commit differs from the reviewed tree or parents"
        );
        let live_index = read_shared_index(&index_path)?;
        let live_hash = live_index.as_deref().map(hash);
        anyhow::ensure!(
            live_hash == record.original_index
                || expected_index
                    .as_ref()
                    .is_some_and(|expected| live_hash.as_deref() == Some(expected.as_str())),
            "Index changed; checkpoint retained for inspection"
        );
        let final_index =
            read_shared_index(&private_index_path)?.context("private commit index is missing")?;
        let final_hash = hash(&final_index);
        anyhow::ensure!(
            expected_index
                .as_ref()
                .is_none_or(|expected| *expected == final_hash),
            "private commit index changed; checkpoint retained"
        );
        self.restore_shared_indexes(&directory, &record.shared)
            .await?;
        self.restore_index_objects(
            &directory,
            &record.objects,
            &record.lfs,
            &[],
            tree.len(),
            true,
        )
        .await?;
        let check_index = self
            .git_directory()
            .await?
            .join(format!("desktop-commit-recover-{}", uuid::Uuid::new_v4()));
        work::private_write(&check_index, &final_index)?;
        let _cleanup = PrivateCommitIndex {
            path: check_index.clone(),
            retain: false,
        };
        let actual = process::run_git(
            &self.path,
            &args(&["-c", "core.fsmonitor=false", "write-tree"]),
            None,
            Some(&check_index),
        )
        .await?;
        anyhow::ensure!(
            actual.code == 0 && std::str::from_utf8(&actual.stdout)?.trim() == tree,
            "private commit index does not match the reviewed tree"
        );
        anyhow::ensure!(
            serde_json::to_vec(&read_checkpoint(&base, id, &self.id())?)?
                == serde_json::to_vec(&record)?
                && read_shared_index(&index_path)?.as_deref().map(hash) == live_hash
                && read_shared_index(&private_index_path)?.as_deref()
                    == Some(final_index.as_slice())
                && (!was_publishing
                    || read_reference_receipt(&base, &record)?.as_deref()
                        == Some(published.as_str())),
            "Checkpoint or index changed during recovery"
        );
        Cancellation::current().check()?;
        if was_publishing {
            let directory =
                Dir::open_ambient_dir(&base, ambient_authority())?.open_dir_nofollow(id)?;
            let mut options = OpenOptions::new();
            options.read(true).follow(FollowSymlinks::No);
            #[cfg(unix)]
            {
                use cap_std::fs::OpenOptionsExt;
                options.custom_flags(libc::O_NONBLOCK);
            }
            let file = directory.open_with("index.commit", &options)?;
            anyhow::ensure!(
                file.metadata()?.is_file(),
                "private commit index is not a regular file"
            );
            file.sync_all()?;
            anyhow::ensure!(
                read_shared_index(&private_index_path)?.as_deref() == Some(final_index.as_slice()),
                "private commit index changed during recovery"
            );
            record.state = "published".into();
            record.published_oid = Some(published.clone());
            record.published_index = Some(final_hash.clone());
            write_checkpoint(&base, &record)?;
        }
        if live_hash.as_deref() != Some(final_hash.as_str()) {
            transaction.commit(&final_index)?;
        }
        record.state = "complete".into();
        write_checkpoint(&base, &record)?;
        Ok(json!({"id":id,"state":"complete","oid":published}))
    }

    /// Acknowledge an interrupted attempt only while its original repository
    /// state is still present. Backups are retained; this does not assert that
    /// no ref update occurred and was later reversed by another actor.
    pub(crate) async fn close_unchanged_commit_checkpoint(&self, id: &str) -> Result<Value> {
        let base = self.checkpoint_directory().await?;
        read_checkpoint(&base, id, &self.id())?;
        let _use_lock = CheckpointUse::acquire(&base, id)?;
        let mut record = read_checkpoint(&base, id, &self.id())?;
        anyhow::ensure!(
            record.state == "publishing",
            "checkpoint is not an interrupted commit attempt"
        );
        let index_path = self.index_path().await?;
        let _index_lock = IndexTransaction::begin(&index_path)?;
        let _private_lock = IndexTransaction::begin(&base.join(id).join("index.commit"))?;
        let _references = self.lock_discard_refs().await?;
        let inspection = self.inspect_commit_checkpoint(id).await?;
        anyhow::ensure!(
            [
                "head_matches",
                "branch_matches",
                "index_matches",
                "operation_matches"
            ]
            .iter()
            .all(|field| inspection[*field] == true),
            "Repository state changed; checkpoint retained for inspection"
        );
        let direct = self
            .run(&args(&["symbolic-ref", "--quiet", "--no-recurse", "HEAD"]))
            .await?;
        match record.branch.as_deref() {
            Some(branch) => {
                anyhow::ensure!(
                    direct.code == 0 && std::str::from_utf8(&direct.stdout)?.trim() == branch,
                    "HEAD is not a direct branch reference; checkpoint retained"
                );
                let target = self
                    .run(&args(&["symbolic-ref", "--quiet", branch]))
                    .await?;
                anyhow::ensure!(
                    target.code == 1,
                    "branch is not a direct reference; checkpoint retained"
                );
            }
            None => anyhow::ensure!(
                direct.code == 1,
                "detached HEAD changed; checkpoint retained"
            ),
        }
        anyhow::ensure!(
            read_shared_index(&index_path)?.as_deref().map(hash) == record.original_index
                && serde_json::to_vec(&read_checkpoint(&base, id, &self.id())?)?
                    == serde_json::to_vec(&record)?,
            "Checkpoint or index changed; checkpoint retained"
        );
        Cancellation::current().check()?;
        record.state = "closed".into();
        write_checkpoint(&base, &record)?;
        Ok(json!({"id":id,"state":"closed"}))
    }

    /// Recapture the selection as an observation, not a publication authorization.
    pub(crate) async fn revalidate_commit_checkpoint(&self, id: &str) -> Result<Value> {
        let base = self.checkpoint_directory().await?;
        read_checkpoint(&base, id, &self.id())?;
        let _use_lock = CheckpointUse::acquire(&base, id)?;
        let record = read_checkpoint(&base, id, &self.id())?;
        anyhow::ensure!(
            record.state == "prepared",
            "commit checkpoint requires recovery"
        );
        let manifest = serde_json::to_vec(&record)?;
        let request = record
            .request
            .clone()
            .context("Checkpoint does not contain its selected request; prepare it again")?;
        let index_path = self.index_path().await?;
        let _index_lock = IndexTransaction::begin(&index_path)?;
        let inspection = self.inspect_commit_checkpoint(id).await?;
        let unchanged = [
            "head_matches",
            "branch_matches",
            "index_matches",
            "operation_matches",
        ]
        .iter()
        .all(|field| inspection[*field] == true);
        let matches = if unchanged {
            let amend = request.amend_head.is_some();
            let (_, review) = self
                .capture_selected_commit_review(
                    request.paths,
                    request.remove_paths,
                    request.partial,
                    request.allow_empty,
                    request.amend_head.as_deref(),
                    request.expected_head.as_ref(),
                )
                .await?;
            let publication_matches = match (&record.tree, &record.parents) {
                (Some(tree), Some(parents)) => {
                    review["tree"].as_str() == Some(tree.as_str())
                        && self
                            .reviewed_commit_parents(record.head.as_deref(), amend)
                            .await?
                            == *parents
                }
                (None, None) => true,
                _ => false,
            };
            publication_matches && review["basis"].as_str() == Some(record.basis.as_str())
        } else {
            false
        };
        anyhow::ensure!(
            serde_json::to_vec(&read_checkpoint(&base, id, &self.id())?)? == manifest,
            "commit checkpoint changed during revalidation"
        );
        Ok(json!({"id": id, "basis": record.basis, "matches": matches}))
    }

    pub(crate) async fn list_commit_checkpoints(&self) -> Result<Value> {
        let base = self.checkpoint_directory().await?;
        let mut rows = Vec::new();
        for entry in fs::read_dir(&base)? {
            let entry = entry?;
            let id = entry.file_name().to_string_lossy().into_owned();
            if !valid_id(&id) {
                continue;
            }
            anyhow::ensure!(rows.len() < 1000, "too many commit checkpoints");
            match read_checkpoint(&base, &id, &self.id()) {
                Ok(record) => rows.push(
                    json!({"id":id,"state":record.state,"head":record.head,"branch":record.branch}),
                ),
                Err(_) => rows.push(json!({"id":id,"state":"invalid"})),
            }
        }
        Ok(json!({"checkpoints":rows}))
    }

    /// Check every recorded backup without modifying the repository. The
    /// current-state flags are observations, not publication locks.
    pub(crate) async fn inspect_commit_checkpoint(&self, id: &str) -> Result<Value> {
        let base = self.checkpoint_directory().await?;
        let record = read_checkpoint(&base, id, &self.id())?;
        let format = self
            .run(&args(&["rev-parse", "--show-object-format"]))
            .await?;
        anyhow::ensure!(format.code == 0, "cannot determine Git object format");
        let length = match format.stdout.strip_suffix(b"\n").unwrap_or(&format.stdout) {
            b"sha1" => 40,
            b"sha256" => 64,
            _ => anyhow::bail!("unsupported Git object format"),
        };
        let base_for_check = base.clone();
        let record = cancellation::blocking(move || {
            verify_checkpoint_files(&base_for_check, &record, length)?;
            Ok(record)
        })
        .await?;
        self.verify_index_coverage(&base, &record, length).await?;
        let reread = read_checkpoint(&base, id, &self.id())?;
        anyhow::ensure!(
            serde_json::to_vec(&record)? == serde_json::to_vec(&reread)?,
            "commit checkpoint changed during inspection"
        );
        let index_path = self.index_path().await?;
        let head = self
            .run(&args(&["rev-parse", "--verify", "--quiet", "HEAD"]))
            .await?;
        let branch = self
            .run(&args(&["symbolic-ref", "--quiet", "HEAD"]))
            .await?;
        anyhow::ensure!(
            matches!(head.code, 0 | 1) && matches!(branch.code, 0 | 1),
            "cannot inspect repository HEAD"
        );
        let current_head = if head.code == 0 {
            Some(std::str::from_utf8(&head.stdout)?.trim().to_owned())
        } else {
            None
        };
        let current_branch = if branch.code == 0 {
            Some(std::str::from_utf8(&branch.stdout)?.trim().to_owned())
        } else {
            None
        };
        let index = read_index(&index_path)?.as_deref().map(hash);
        let git_directory = self.git_directory().await?;
        let operation =
            cancellation::blocking(move || crate::discard::operation_certificate(&git_directory))
                .await?;
        let prepared_oid = read_reference_receipt(&base, &record)?;
        Ok(
            json!({"id":id,"state":record.state,"basis":record.basis,"prepared_oid":prepared_oid,"publication_metadata_present":record.tree.is_some() && record.parents.is_some(),"recorded_files_verified":true,"index_coverage_verified":true,"objects_verified":record.objects.len(),"lfs_verified":record.lfs.len(),"shared_indexes_verified":record.shared.len(),"head_matches":current_head == record.head,"branch_matches":current_branch == record.branch,"index_matches":index == record.original_index,"operation_matches":operation == record.operation}),
        )
    }

    /// Only pre-publication checkpoints can be removed. Any later phase must
    /// provide explicit guarded recovery instead of using this operation.
    pub(crate) async fn forget_commit_checkpoint(&self, id: &str) -> Result<Value> {
        let base = self.checkpoint_directory().await?;
        let record = read_checkpoint(&base, id, &self.id())?;
        anyhow::ensure!(
            record.state == "prepared",
            "commit checkpoint requires recovery"
        );
        let directory = base.join(id);
        let _lock = CheckpointUse::acquire(&base, id)?;
        let record = read_checkpoint(&base, id, &self.id())?;
        anyhow::ensure!(
            record.state == "prepared",
            "commit checkpoint requires recovery"
        );
        fs::remove_dir_all(directory)?;
        sync_directory(&base)?;
        Ok(json!({"id":id,"forgotten":true}))
    }
}
