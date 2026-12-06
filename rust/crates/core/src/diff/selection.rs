use super::*;

impl Repository {
    pub(crate) async fn diff_detail(&self, path: GitPath, staged: bool) -> Result<Value> {
        let path = validate_path(path)?;
        let scratch = Scratch::new(&self.index_path().await?)?;
        let index_before = read_index(&scratch.index_path)?;
        let (view, _, _) = self
            .capture_diff(&path, staged, &index_before, &scratch, false, None)
            .await?;
        if read_index(&scratch.index_path)? != index_before {
            bail!("Index changed while loading diff; reload the file");
        }
        Ok(serde_json::to_value(view)?)
    }

    pub(crate) async fn select_diff(
        &self,
        path: GitPath,
        staged: bool,
        basis: &str,
        selected: Vec<usize>,
    ) -> Result<Value> {
        if selected.is_empty() {
            bail!("select at least one changed line");
        }
        let path = validate_path(path)?;
        let index_path = self.index_path().await?;
        let mut transaction = IndexTransaction::begin(&index_path)?;
        let original = read_index(&index_path)?;
        let scratch = Scratch::new(&index_path)?;
        let (view, before, after) = self
            .capture_diff(&path, staged, &original, &scratch, false, None)
            .await?;
        if !view.can_select {
            bail!("This diff does not support line selection; use whole-file staging");
        }
        if view.basis != basis {
            bail!("File or index changed; reload the diff and select lines again");
        }
        let selected: HashSet<_> = selected.into_iter().collect();
        let valid: HashSet<_> = view
            .hunks
            .iter()
            .flat_map(|hunk| &hunk.lines)
            .filter(|line| matches!(line.kind, "added" | "deleted"))
            .map(|line| line.id)
            .collect();
        if !selected.is_subset(&valid) {
            bail!("selection contains a context or unknown line");
        }
        let desired = select_content(&before.bytes, &view.hunks, &selected, staged)?;
        let destination_exists = if staged {
            before.exists() || !desired.is_empty()
        } else {
            after.exists() || !desired.is_empty()
        };
        let index_entry = self.index_entry(&path).await?;
        let (mode, oid) = if destination_exists {
            let mode = if staged {
                after.entry.as_ref().or(before.entry.as_ref())
            } else {
                before.entry.as_ref().or(after.entry.as_ref())
            }
            .context("missing file mode")?
            .mode
            .clone();
            (
                mode,
                self.hash_selection(&path, desired, view.selection_lfs)
                    .await?,
            )
        } else {
            (
                "0".to_owned(),
                "0".repeat(
                    index_entry
                        .as_ref()
                        .context("file is no longer indexed")?
                        .oid
                        .len(),
                ),
            )
        };
        // An alternate index preserves every unrelated entry, extension, and file mode.
        if let Some(original) = &original {
            scratch.write_index(original)?;
        }
        let mut instruction = format!("{mode} {oid}\t").into_bytes();
        instruction.extend(path.as_encoded_bytes());
        instruction.push(0);
        let updated = process::run_git(
            &self.path,
            &args(&["update-index", "-z", "--index-info"]),
            Some(instruction),
            Some(&scratch.alternate_index),
        )
        .await?;
        ensure_success(&updated)?;
        let replacement =
            read_index(&scratch.alternate_index)?.context("Git did not produce an index")?;
        transaction.commit(&replacement)?;
        Ok(json!({"code":0,"stdout":"","stderr":""}))
    }

    /// Apply a reviewed rename selection to the live index without losing
    /// unrelated entries or including a recreated, unselected source file.
    pub(crate) async fn select_renamed_diff(
        &self,
        path: GitPath,
        original_path: GitPath,
        basis: &str,
        selected: Vec<usize>,
        preserve_source: bool,
    ) -> Result<Value> {
        anyhow::ensure!(!selected.is_empty(), "select at least one changed line");
        let path = normalized_selection_path(path)?;
        let source = normalized_selection_path(original_path)?;
        anyhow::ensure!(path != source, "invalid rename source");
        let index_path = self.index_path().await?;
        let mut transaction = IndexTransaction::begin(&index_path)?;
        let original = read_index(&index_path)?;
        let head_scratch = Scratch::new(&index_path)?;
        let (head, branch) = self.snapshot_head_index(&head_scratch).await?;
        let head_index = read_index(&head_scratch.alternate_index)?;
        let (view, before, after) = self
            .capture_diff(
                &path,
                false,
                &head_index,
                &head_scratch,
                true,
                Some(&source),
            )
            .await?;
        anyhow::ensure!(
            view.can_select && view.basis == basis,
            "File or HEAD changed; reload the diff and select lines again"
        );
        let selected: HashSet<_> = selected.into_iter().collect();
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
        let exists = after.exists() || !desired.is_empty();
        let (mode, oid) = if exists {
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
            (
                "0".to_owned(),
                "0".repeat(
                    before
                        .entry
                        .as_ref()
                        .context("missing source entry")?
                        .oid
                        .len(),
                ),
            )
        };
        let scratch = Scratch::new(&index_path)?;
        if let Some(original) = &original {
            scratch.write_index(original)?;
        } else {
            let empty = process::run_git(
                &self.path,
                &args(&["read-tree", "--empty"]),
                None,
                Some(&scratch.alternate_index),
            )
            .await?;
            ensure_success(&empty)?;
        }
        if !preserve_source {
            let mut input = source.as_encoded_bytes().to_vec();
            input.push(0);
            let updated = process::run_git(
                &self.path,
                &args(&["update-index", "--force-remove", "-z", "--stdin"]),
                Some(input),
                Some(&scratch.alternate_index),
            )
            .await?;
            ensure_success(&updated)?;
        }
        let mut instruction = format!("{mode} {oid}\t").into_bytes();
        instruction.extend(path.as_encoded_bytes());
        instruction.push(0);
        let updated = process::run_git(
            &self.path,
            &args(&["update-index", "-z", "--index-info"]),
            Some(instruction),
            Some(&scratch.alternate_index),
        )
        .await?;
        ensure_success(&updated)?;
        let replacement =
            read_index(&scratch.alternate_index)?.context("Git did not produce an index")?;
        let (current, _, _) = self
            .capture_diff(
                &path,
                false,
                &head_index,
                &head_scratch,
                true,
                Some(&source),
            )
            .await?;
        anyhow::ensure!(
            current.basis == basis && read_index(&index_path)? == original,
            "File or index changed; reload the diff and select lines again"
        );
        self.ensure_snapshot_head(&head, &branch).await?;
        crate::cancellation::Cancellation::current().check()?;
        transaction.commit(&replacement)?;
        Ok(json!({"code":0,"stdout":"","stderr":""}))
    }

    /// Build the canonical blob after reversing a certified unstaged selection.
    pub(crate) async fn discarded_selection(
        &self,
        path: &std::ffi::OsStr,
        basis: &str,
        selected: &[usize],
    ) -> Result<Option<(String, String)>> {
        if selected.is_empty() {
            bail!("select at least one changed line");
        }
        let index_path = self.index_path().await?;
        let original = read_index(&index_path)?;
        let scratch = Scratch::new(&index_path)?;
        let (view, before, after) = self
            .capture_diff(path, false, &original, &scratch, false, None)
            .await?;
        if view.basis != basis {
            bail!("File, attributes, or index changed; reload the diff");
        }
        if !view.can_select {
            bail!("This diff does not support selected-line discard");
        }
        let selected: HashSet<_> = selected.iter().copied().collect();
        let valid: HashSet<_> = view
            .hunks
            .iter()
            .flat_map(|hunk| &hunk.lines)
            .filter(|line| matches!(line.kind, "added" | "deleted"))
            .map(|line| line.id)
            .collect();
        if !selected.is_subset(&valid) {
            bail!("selection contains a context or unknown line");
        }
        let desired = select_content(&before.bytes, &view.hunks, &selected, true)?;
        if !before.exists() && desired.is_empty() {
            return Ok(None);
        }
        let mode = after
            .entry
            .as_ref()
            .or(before.entry.as_ref())
            .context("missing file mode")?
            .mode
            .clone();
        let oid = self
            .hash_selection(path, desired, view.selection_lfs)
            .await?;
        Ok(Some((mode, oid)))
    }

    pub(super) async fn hash_selection(
        &self,
        path: &OsStr,
        bytes: Vec<u8>,
        lfs: bool,
    ) -> Result<String> {
        let expected = crate::lfs::LfsObject {
            oid: format!("{:x}", Sha256::digest(&bytes)),
            size: bytes.len() as u64,
        };
        let mut command = args(&["hash-object", "-w", "--stdin"]);
        if lfs {
            command.push("--path".into());
            command.push(path.to_owned());
        }
        let output = process::run_git(&self.path, &command, Some(bytes), None).await?;
        ensure_success(&output)?;
        let oid = std::str::from_utf8(&output.stdout)?.trim().to_owned();
        if lfs {
            let blob = self.run(&args(&["cat-file", "blob", &oid])).await?;
            ensure_success(&blob)?;
            anyhow::ensure!(
                if expected.size == 0 {
                    blob.stdout.is_empty()
                } else {
                    crate::lfs::pointer(&blob.stdout).as_ref() == Some(&expected)
                        && !crate::lfs::has_extensions(&blob.stdout)
                },
                "Git LFS clean did not produce the selected content's pointer; verify LFS filters before retrying"
            );
            if expected.size != 0 {
                let payload = crate::lfs::preview_payload(
                    self.lfs_media_directory().await?,
                    expected.clone(),
                    expected.size,
                )
                .await?;
                anyhow::ensure!(
                    payload.state == "available",
                    "Git LFS did not save a verified payload; index was not changed"
                );
            }
        }
        Ok(oid)
    }
}
