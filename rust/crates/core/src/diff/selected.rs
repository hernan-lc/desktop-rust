use super::*;

impl Repository {
    pub(super) async fn snapshot_head_index(
        &self,
        scratch: &Scratch,
    ) -> Result<(process::RawOutput, process::RawOutput)> {
        let head = self
            .run(&args(&["rev-parse", "--verify", "--quiet", "HEAD"]))
            .await?;
        anyhow::ensure!(
            matches!(head.code, 0 | 1),
            "cannot resolve HEAD for selected changes"
        );
        let branch = self
            .run(&args(&["symbolic-ref", "--quiet", "HEAD"]))
            .await?;
        anyhow::ensure!(
            matches!(branch.code, 0 | 1),
            "cannot resolve branch for selected changes"
        );
        let base = if head.code == 0 {
            args(&["read-tree", std::str::from_utf8(&head.stdout)?.trim()])
        } else {
            args(&["read-tree", "--empty"])
        };
        let initialized =
            process::run_git(&self.path, &base, None, Some(&scratch.alternate_index)).await?;
        anyhow::ensure!(
            initialized.code == 0,
            "cannot initialize selected-change snapshot"
        );
        Ok((head, branch))
    }

    pub(super) async fn ensure_snapshot_head(
        &self,
        head: &process::RawOutput,
        branch: &process::RawOutput,
    ) -> Result<()> {
        let now = self
            .run(&args(&["rev-parse", "--verify", "--quiet", "HEAD"]))
            .await?;
        let current = self
            .run(&args(&["symbolic-ref", "--quiet", "HEAD"]))
            .await?;
        anyhow::ensure!(
            head.code == now.code
                && head.stdout == now.stdout
                && branch.code == current.code
                && branch.stdout == current.stdout,
            "HEAD or branch changed while capturing selected changes; retry"
        );
        Ok(())
    }

    /// Preview selectable changes against HEAD regardless of the live index.
    pub(crate) async fn copilot_commit_diff_detail(
        &self,
        path: GitPath,
        original_path: Option<GitPath>,
    ) -> Result<Value> {
        let path = normalized_selection_path(path)?;
        let original_path = original_path.map(normalized_selection_path).transpose()?;
        let scratch = Scratch::new(&self.index_path().await?)?;
        let (head, branch) = self.snapshot_head_index(&scratch).await?;
        let original = read_index(&scratch.alternate_index)?;
        let (view, _, _) = self
            .capture_diff(
                &path,
                false,
                &original,
                &scratch,
                true,
                original_path.as_deref(),
            )
            .await?;
        self.ensure_snapshot_head(&head, &branch).await?;
        Ok(serde_json::to_value(view)?)
    }

    /// Snapshot reviewed working-tree selections in a private index based on
    /// HEAD, without changing the caller's real index or working tree.
    pub(crate) async fn selected_worktree_patch(
        &self,
        paths: Vec<GitPath>,
        remove_paths: Vec<GitPath>,
        partial: Vec<crate::CopilotLineSelection>,
        amend_head: Option<&str>,
        expected_head: Option<&crate::protocol::CopilotExpectedHead>,
    ) -> Result<Vec<u8>> {
        Ok(self
            .capture_selected_worktree(
                paths,
                remove_paths,
                partial,
                amend_head,
                expected_head,
                false,
                false,
            )
            .await?
            .patch)
    }

    /// Preview the exact private index that a later selected-file commit must
    /// recapture and compare before publishing. This operation does not write
    /// the live index or create a commit.
    #[cfg(test)]
    pub(super) async fn selected_commit_preview(
        &self,
        paths: Vec<GitPath>,
        remove_paths: Vec<GitPath>,
        partial: Vec<crate::CopilotLineSelection>,
        amend_head: Option<&str>,
        expected_head: Option<&crate::protocol::CopilotExpectedHead>,
    ) -> Result<Value> {
        self.selected_commit_preview_with_empty(
            paths,
            remove_paths,
            partial,
            false,
            amend_head,
            expected_head,
        )
        .await
    }

    pub(crate) async fn selected_commit_preview_with_empty(
        &self,
        paths: Vec<GitPath>,
        remove_paths: Vec<GitPath>,
        partial: Vec<crate::CopilotLineSelection>,
        allow_empty: bool,
        amend_head: Option<&str>,
        expected_head: Option<&crate::protocol::CopilotExpectedHead>,
    ) -> Result<Value> {
        Ok(self
            .capture_selected_commit_review(
                paths,
                remove_paths,
                partial,
                allow_empty,
                amend_head,
                expected_head,
            )
            .await?
            .1)
    }

    pub(crate) async fn capture_selected_commit_review(
        &self,
        paths: Vec<GitPath>,
        remove_paths: Vec<GitPath>,
        partial: Vec<crate::CopilotLineSelection>,
        allow_empty: bool,
        amend_head: Option<&str>,
        expected_head: Option<&crate::protocol::CopilotExpectedHead>,
    ) -> Result<(SelectedWorktreeSnapshot, Value)> {
        let requested = serde_json::to_vec(&(
            &paths,
            &remove_paths,
            &partial,
            allow_empty,
            amend_head,
            expected_head,
        ))?;
        anyhow::ensure!(
            requested.len() <= 1024 * 1024,
            "selected commit review request is too large"
        );
        let snapshot = self
            .capture_selected_worktree(
                paths,
                remove_paths,
                partial,
                amend_head,
                expected_head,
                true,
                allow_empty,
            )
            .await?;
        let review = snapshot
            .review
            .as_ref()
            .context("missing selected-index review")?;
        let review_bytes = serde_json::to_vec(review)?;
        anyhow::ensure!(
            review_bytes.len() <= 1024 * 1024,
            "selected commit review is too large; split the selection"
        );
        let mut digest = Sha256::new();
        digest.update(b"desktop-selected-commit-preview-v3\0");
        let repository_id = self.id();
        for value in [
            repository_id.as_bytes(),
            &requested[..],
            &snapshot.head,
            &snapshot.branch,
            snapshot.operation.as_bytes(),
            &snapshot.index,
            &review_bytes,
        ] {
            digest.update((value.len() as u64).to_be_bytes());
            digest.update(value);
        }
        match &snapshot.live_index {
            Some(index) => {
                digest.update([1]);
                digest.update((index.len() as u64).to_be_bytes());
                digest.update(index);
            }
            None => digest.update([0]),
        }
        let result = json!({"basis":format!("{:x}", digest.finalize()), "tree":snapshot.tree, "head": if snapshot.head.is_empty() { None } else { Some(std::str::from_utf8(&snapshot.head)?.trim().to_owned()) }, "branch": if snapshot.branch.is_empty() { None } else { Some(std::str::from_utf8(&snapshot.branch)?.trim().to_owned()) }, "review":review});
        Ok((snapshot, result))
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "Selection and review options are independently verified"
    )]
    pub(super) async fn capture_selected_worktree(
        &self,
        paths: Vec<GitPath>,
        remove_paths: Vec<GitPath>,
        partial: Vec<crate::CopilotLineSelection>,
        amend_head: Option<&str>,
        expected_head: Option<&crate::protocol::CopilotExpectedHead>,
        certify_live_index: bool,
        allow_empty: bool,
    ) -> Result<SelectedWorktreeSnapshot> {
        anyhow::ensure!(
            !paths.is_empty()
                || !remove_paths.is_empty()
                || !partial.is_empty()
                || amend_head.is_some()
                || allow_empty,
            "select at least one working-tree file"
        );
        let mut path_bytes = Vec::new();
        let mut remove_bytes = Vec::new();
        let mut removed_names = HashSet::new();
        for path in remove_paths {
            let path = normalized_selection_path(path)?;
            anyhow::ensure!(
                removed_names.insert(path.as_encoded_bytes().to_vec()),
                "removed paths must not repeat"
            );
            remove_bytes.extend_from_slice(path.as_encoded_bytes());
            remove_bytes.push(0);
            anyhow::ensure!(
                remove_bytes.len() <= 1024 * 1024,
                "removed paths are too large"
            );
        }
        let mut names = HashSet::new();
        for path in paths {
            let path = normalized_selection_path(path)?;
            let absolute = self.path.join(&path);
            if let Ok(metadata) = fs::symlink_metadata(&absolute) {
                anyhow::ensure!(
                    !metadata.is_dir(),
                    "select individual files, not directories"
                );
            }
            anyhow::ensure!(
                names.insert(path.as_encoded_bytes().to_vec()),
                "selected paths must not overlap"
            );
            path_bytes.extend_from_slice(path.as_encoded_bytes());
            path_bytes.push(0);
            anyhow::ensure!(
                path_bytes.len() <= 1024 * 1024,
                "selected paths are too large"
            );
        }
        let scratch = Scratch::new(&self.index_path().await?)?;
        let live_index = if certify_live_index {
            read_index(&scratch.index_path)?
        } else {
            None
        };
        let git_directory = if certify_live_index {
            Some(self.git_directory().await?)
        } else {
            None
        };
        let operation = if let Some(directory) = &git_directory {
            let directory = directory.clone();
            crate::cancellation::blocking(move || crate::discard::operation_certificate(&directory))
                .await?
        } else {
            String::new()
        };
        let (head, branch) = self.snapshot_head_index(&scratch).await?;
        if let Some(expected) = expected_head {
            let oid = (head.code == 0)
                .then(|| std::str::from_utf8(&head.stdout).map(str::trim))
                .transpose()?;
            let reference = (branch.code == 0)
                .then(|| std::str::from_utf8(&branch.stdout).map(str::trim))
                .transpose()?;
            anyhow::ensure!(
                expected.sha.as_deref() == oid && expected.reference.as_deref() == reference,
                "HEAD or branch changed since selection was restored; review selected changes"
            );
        }
        let head_oid = std::str::from_utf8(&head.stdout)?.trim();
        let parent = if let Some(expected) = amend_head {
            anyhow::ensure!(
                head.code == 0 && expected == head_oid,
                "HEAD changed since the amend request was prepared"
            );
            let result = self
                .run(&args(&[
                    "rev-parse",
                    "--verify",
                    "--quiet",
                    &format!("{head_oid}^"),
                ]))
                .await?;
            if result.code == 0 {
                Some(String::from_utf8(result.stdout)?.trim().to_owned())
            } else {
                anyhow::ensure!(result.code == 1, "cannot resolve the amend parent");
                // A failed parent lookup may also mean a shallow or damaged
                // history. Only use the empty tree after inspecting the raw
                // commit and proving it really has no parent.
                let commit = self
                    .run(&args(&[
                        "--no-replace-objects",
                        "cat-file",
                        "commit",
                        head_oid,
                    ]))
                    .await?;
                anyhow::ensure!(commit.code == 0, "cannot inspect the amend commit");
                let header = commit
                    .stdout
                    .split(|b| *b == b'\n')
                    .take_while(|line| !line.is_empty());
                anyhow::ensure!(
                    !header.into_iter().any(|line| line.starts_with(b"parent ")),
                    "cannot amend a commit whose parent is unavailable"
                );
                let empty = process::run_git(
                    &self.path,
                    &args(&["hash-object", "-w", "-t", "tree", "--stdin"]),
                    Some(Vec::new()),
                    None,
                )
                .await?;
                anyhow::ensure!(
                    empty.code == 0,
                    "cannot create the empty tree for amend review"
                );
                let oid = String::from_utf8(empty.stdout)?.trim().to_owned();
                anyhow::ensure!(
                    oid.len() == head_oid.len() && oid.bytes().all(|b| b.is_ascii_hexdigit()),
                    "invalid empty tree object ID"
                );
                Some(oid)
            }
        } else {
            None
        };
        let original = read_index(&scratch.alternate_index)?;
        let mut instructions = Vec::new();
        let partial = partial
            .into_iter()
            .map(|selection| {
                let path = normalized_selection_path(selection.path)?;
                anyhow::ensure!(
                    names.insert(path.as_encoded_bytes().to_vec()),
                    "selected paths must not overlap"
                );
                Ok((
                    path,
                    selection
                        .original_path
                        .map(normalized_selection_path)
                        .transpose()?,
                    selection.basis,
                    selection.lines,
                ))
            })
            .collect::<Result<Vec<_>>>()?;
        let partial_names: HashSet<_> = partial
            .iter()
            .map(|(path, _, _, _)| path.as_encoded_bytes().to_vec())
            .collect();
        let mut rename_sources = HashSet::new();
        for (path, original_path, basis, lines) in partial {
            if let Some(source) = original_path.as_deref() {
                anyhow::ensure!(
                    !partial_names.contains(source.as_encoded_bytes())
                        && rename_sources.insert(source.as_encoded_bytes().to_vec()),
                    "rename source overlaps another selection"
                );
                // A recreated source is excluded unless it was selected as a
                // separate file. Never leak it into the generated prompt.
                if !names.contains(source.as_encoded_bytes())
                    && removed_names.insert(source.as_encoded_bytes().to_vec())
                {
                    remove_bytes.extend_from_slice(source.as_encoded_bytes());
                    remove_bytes.push(0);
                    anyhow::ensure!(
                        remove_bytes.len() <= 1024 * 1024,
                        "removed paths are too large"
                    );
                }
            }
            anyhow::ensure!(!lines.is_empty(), "select at least one changed line");
            let (view, before, after) = self
                .capture_diff(
                    &path,
                    false,
                    &original,
                    &scratch,
                    true,
                    original_path.as_deref(),
                )
                .await?;
            anyhow::ensure!(
                view.can_select,
                "This diff does not support line selection; use whole-file staging"
            );
            anyhow::ensure!(
                view.basis == basis,
                "File or HEAD changed; reload the diff and select lines again"
            );
            let selected: HashSet<_> = lines.into_iter().collect();
            let valid: HashSet<_> = view
                .hunks
                .iter()
                .flat_map(|hunk| &hunk.lines)
                .filter(|line| matches!(line.kind, "added" | "deleted"))
                .map(|line| line.id)
                .collect();
            anyhow::ensure!(
                selected.is_subset(&valid),
                "selection contains a context or unknown line"
            );
            let desired = select_content(&before.bytes, &view.hunks, &selected, false)?;
            let destination_exists = after.exists() || !desired.is_empty();
            let (mode, oid) = if destination_exists {
                let mode = before
                    .entry
                    .as_ref()
                    .or(after.entry.as_ref())
                    .context("missing file mode")?
                    .mode
                    .clone();
                (
                    mode,
                    self.hash_selection(&path, desired, view.selection_lfs)
                        .await?,
                )
            } else {
                let length = before
                    .entry
                    .as_ref()
                    .context("file is no longer tracked")?
                    .oid
                    .len();
                ("0".to_owned(), "0".repeat(length))
            };
            instructions.extend_from_slice(format!("{mode} {oid}\t").as_bytes());
            instructions.extend_from_slice(path.as_encoded_bytes());
            instructions.push(0);
            anyhow::ensure!(
                instructions.len() <= 1024 * 1024,
                "selected paths are too large"
            );
        }
        if !remove_bytes.is_empty() {
            let removed = process::run_git(
                &self.path,
                &args(&["update-index", "--force-remove", "-z", "--stdin"]),
                Some(remove_bytes),
                Some(&scratch.alternate_index),
            )
            .await?;
            anyhow::ensure!(
                removed.code == 0,
                "cannot snapshot removed working-tree files"
            );
        }
        if !path_bytes.is_empty() {
            let updated = process::run_git(
                &self.path,
                &args(&[
                    "update-index",
                    "--add",
                    "--remove",
                    "--replace",
                    "-z",
                    "--stdin",
                ]),
                Some(path_bytes),
                Some(&scratch.alternate_index),
            )
            .await?;
            anyhow::ensure!(
                updated.code == 0,
                "cannot snapshot selected working-tree files"
            );
        }
        if !instructions.is_empty() {
            let updated = process::run_git(
                &self.path,
                &args(&["update-index", "-z", "--index-info"]),
                Some(instructions),
                Some(&scratch.alternate_index),
            )
            .await?;
            anyhow::ensure!(updated.code == 0, "cannot snapshot selected lines");
        }
        let tree = if certify_live_index {
            let output = process::run_git(
                &self.path,
                &args(&["write-tree"]),
                None,
                Some(&scratch.alternate_index),
            )
            .await?;
            ensure_success(&output)?;
            let oid = String::from_utf8(output.stdout)?.trim().to_owned();
            anyhow::ensure!(
                matches!(oid.len(), 40 | 64) && oid.bytes().all(|b| b.is_ascii_hexdigit()),
                "Invalid selected tree ID"
            );
            Some(oid)
        } else {
            None
        };
        let selected_index =
            read_index(&scratch.alternate_index)?.context("selected index is missing")?;
        let review = if certify_live_index {
            Some(
                self.review_staged_index(Some(&scratch.alternate_index), parent.as_deref())
                    .await?,
            )
        } else {
            None
        };
        let mut command = args(&[
            "diff",
            "--cached",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
        ]);
        if let Some(parent) = parent {
            command.push(parent.into());
        }
        command.push("--".into());
        let patch = if certify_live_index {
            Vec::new()
        } else {
            let patch =
                process::run_git(&self.path, &command, None, Some(&scratch.alternate_index))
                    .await?;
            anyhow::ensure!(
                patch.code == 0,
                "cannot compare selected working-tree files"
            );
            patch.stdout
        };
        self.ensure_snapshot_head(&head, &branch).await?;
        if certify_live_index {
            anyhow::ensure!(
                read_index(&scratch.alternate_index)?.as_ref() == Some(&selected_index),
                "Selected index changed during review; retry"
            );
            anyhow::ensure!(
                read_index(&scratch.index_path)? == live_index,
                "Index changed while reviewing selected changes; retry"
            );
            let directory = git_directory.context("missing Git directory")?;
            let now = crate::cancellation::blocking(move || {
                crate::discard::operation_certificate(&directory)
            })
            .await?;
            anyhow::ensure!(
                now == operation,
                "Repository operation changed while reviewing selected changes; retry"
            );
        }
        Ok(SelectedWorktreeSnapshot {
            patch,
            index: selected_index,
            live_index,
            head: if head.code == 0 {
                head.stdout
            } else {
                Vec::new()
            },
            branch: if branch.code == 0 {
                branch.stdout
            } else {
                Vec::new()
            },
            operation,
            tree,
            review,
        })
    }
}
