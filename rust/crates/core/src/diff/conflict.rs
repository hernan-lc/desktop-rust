use super::*;

impl Repository {
    pub(crate) async fn commit_file_diff(
        &self,
        path: GitPath,
        revision: &str,
        parent: usize,
    ) -> Result<Value> {
        let path = validate_path(path)?;
        let commit = self.resolve_commit(revision).await?;
        let base = self.commit_parent(&commit, parent).await?;
        let files = self.commit_files(&commit, parent).await?;
        let original = files["files"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|file| {
                serde_json::from_value::<GitPath>(file["path"].clone())
                    .ok()
                    .and_then(|path| validate_path(path).ok())
                    .is_some_and(|candidate| candidate == path)
            })
            .and_then(|file| serde_json::from_value::<GitPath>(file["original_path"].clone()).ok())
            .map(validate_path)
            .transpose()?;
        let mut before = if let Some(base) = base {
            self.tree_side(&base, original.as_deref().unwrap_or(&path))
                .await?
        } else {
            self.blob_side(None).await?
        };
        let mut after = self.tree_side(&commit, &path).await?;
        self.hydrate_sides(&mut [&mut before, &mut after], true)
            .await?;
        if !before.exists() && !after.exists() {
            bail!("file is absent from both commit trees");
        }
        let scratch = Scratch::new(&self.index_path().await?)?;
        let mut view = View {
            selection_lfs: false,
            path: GitPath::Bytes {
                bytes: path.as_encoded_bytes().to_vec(),
            },
            staged: false,
            kind: "text",
            basis: commit,
            can_select: false,
            before: before.preview(),
            after: after.preview(),
            hunks: Vec::new(),
        };
        view.kind = if before.lfs_unavailable() || after.lfs_unavailable() {
            "lfs_unavailable"
        } else if before.oversized || after.oversized {
            "too_large"
        } else if before
            .entry
            .as_ref()
            .is_some_and(|entry| entry.mode == "160000")
            || after
                .entry
                .as_ref()
                .is_some_and(|entry| entry.mode == "160000")
        {
            "submodule"
        } else if !before.regular() || !after.regular() {
            "symlink"
        } else if view.before.image.is_some() || view.after.image.is_some() {
            "image"
        } else if before.bytes.contains(&0) || after.bytes.contains(&0) {
            "binary"
        } else {
            "text"
        };
        if view.kind == "text" {
            fs::write(&scratch.before, &before.bytes)?;
            fs::write(&scratch.after, &after.bytes)?;
            let diff = process::diff_files(&self.path, &scratch.before, &scratch.after).await?;
            if !matches!(diff.code, 0 | 1) {
                ensure_success(&diff)?;
            }
            view.hunks = parse_hunks(&diff.stdout)?;
        }
        Ok(serde_json::to_value(view)?)
    }

    pub(crate) async fn conflict_detail(&self, path: GitPath) -> Result<Value> {
        self.conflict_detail_bounded(path, None, false).await
    }

    pub(crate) async fn conflict_detail_bounded(
        &self,
        path: GitPath,
        max_working_bytes: Option<u64>,
        certificate_only: bool,
    ) -> Result<Value> {
        anyhow::ensure!(
            max_working_bytes
                .is_none_or(|limit| limit <= crate::comparison_snapshots::MAX_BYTES as u64),
            "Conflict file limit exceeds the supported size"
        );
        let path = crate::discard_fs::checked_path(path)?;
        let mut command = args(&["ls-files", "--unmerged", "-z", "--"]);
        command.push(path.clone());
        let output = self.run(&command).await?;
        ensure_success(&output)?;
        let mut digest = Sha256::new();
        digest.update(self.id());
        digest.update(path.as_encoded_bytes());
        digest.update(&output.stdout);
        let gitlink = output
            .stdout
            .split(|byte| *byte == 0)
            .any(|record| record.starts_with(b"160000 "));
        let working = if gitlink {
            None
        } else {
            match self.conflict_working_state(&path, max_working_bytes).await {
                Ok(state) => Some(state),
                Err(error) if error.is::<crate::discard_fs::WorkingFileTooLarge>() => {
                    return Ok(json!({"kind":"too_large"}));
                }
                Err(error) => return Err(error),
            }
        };
        let context = self.conflict_context(&path).await?;
        digest.update(serde_json::to_vec(&working)?);
        digest.update(&context);
        let mut stages = Vec::new();
        for record in output
            .stdout
            .split(|b| *b == 0)
            .filter(|record| !record.is_empty())
        {
            let (metadata, name) = split_record(record)?;
            if name != path.as_encoded_bytes() {
                continue;
            }
            let fields: Vec<_> = metadata.split_whitespace().collect();
            if fields.len() != 3 {
                bail!("invalid unmerged index entry");
            }
            if certificate_only {
                stages.push(json!({"stage":fields[2].parse::<u8>()?}));
                continue;
            }
            let mut side = self
                .blob_side(Some(Entry {
                    mode: fields[0].into(),
                    oid: fields[1].into(),
                }))
                .await?;
            self.hydrate_sides(&mut [&mut side], true).await?;
            stages.push(json!({"stage":fields[2].parse::<u8>()?,"preview":side.preview(),"text":(!side.lfs_unavailable()&&!side.oversized&&!side.bytes.contains(&0)&&side.regular()).then(||String::from_utf8_lossy(&side.bytes).into_owned())}));
        }
        if stages.is_empty() {
            bail!("file is no longer conflicted");
        }
        Ok(
            json!({"path":GitPath::Bytes{bytes:path.as_encoded_bytes().to_vec()},"basis":format!("{:x}",digest.finalize()),"stages":stages,"working":working}),
        )
    }

    pub(super) async fn conflict_working_state(
        &self,
        path: &OsStr,
        limit: Option<u64>,
    ) -> Result<crate::discard_fs::FileState> {
        let root = self.path.clone();
        let path = path.to_owned();
        crate::cancellation::blocking(move || {
            let root = cap_std::fs::Dir::open_ambient_dir(root, cap_std::ambient_authority())?;
            match limit {
                Some(limit) => crate::discard_fs::capture_bounded(&root, Path::new(&path), limit),
                None => crate::discard_fs::capture(&root, Path::new(&path), None),
            }
        })
        .await
    }

    pub(super) async fn conflict_context(&self, path: &OsStr) -> Result<Vec<u8>> {
        let head = self.run(&args(&["rev-parse", "--verify", "HEAD"])).await?;
        ensure_success(&head)?;
        let symbolic = self
            .run(&args(&["symbolic-ref", "--quiet", "HEAD"]))
            .await?;
        let directory = self.git_directory().await?;
        let operation = crate::cancellation::blocking(move || {
            crate::discard::operation_certificate(&directory)
        })
        .await?;
        let mut attributes = args(&["check-attr", "-z", "--all", "--"]);
        attributes.push(path.to_owned());
        let attributes = self.run(&attributes).await?;
        ensure_success(&attributes)?;
        let configuration = self.run(&args(&["config", "--null", "--get-regexp", "^(filter\\.|lfs\\.extension\\.|core\\.(autocrlf|eol|safecrlf|filemode|symlinks|checkroundtripencoding))"])).await?;
        if !matches!(configuration.code, 0 | 1) {
            ensure_success(&configuration)?;
        }
        Ok(serde_json::to_vec(&(
            head.stdout,
            symbolic.stdout,
            operation,
            attributes.stdout,
            configuration.stdout,
        ))?)
    }

    /// Stage the externally edited version through a private index, preserving
    /// unrelated staged entries and refusing stale file/operation certificates.
    pub(crate) async fn stage_conflict(
        &self,
        path: GitPath,
        basis: &str,
        allow_markers: bool,
    ) -> Result<Value> {
        let checked = crate::discard_fs::checked_path(path.clone())?;
        let index_path = self.index_path().await?;
        let transaction = IndexTransaction::begin(&index_path)?;
        let original = read_index(&index_path)?.context("missing conflicted index")?;
        let detail = self.conflict_detail(path.clone()).await?;
        anyhow::ensure!(
            detail["basis"].as_str() == Some(basis),
            "Conflict or working file changed; refresh and review the edited resolution"
        );
        anyhow::ensure!(
            detail["stages"].as_array().is_some_and(|stages| stages
                .iter()
                .all(|entry| entry["preview"]["mode"] != "160000")),
            "Use the submodule conflict workflow for gitlinks"
        );
        let scratch = Scratch::new(&index_path)?;
        scratch.write_index(&original)?;
        let mut add = args(&["add", "--"]);
        add.push(checked.clone());
        let output =
            process::run_git(&self.path, &add, None, Some(&scratch.alternate_index)).await?;
        ensure_success(&output)?;
        let mut check = args(&[
            "diff",
            "--cached",
            "--check",
            "--no-ext-diff",
            "--no-textconv",
            "--",
        ]);
        check.push(checked);
        let diagnostic =
            process::conflict_markers(&self.path, &check, Some(&scratch.alternate_index)).await?;
        anyhow::ensure!(
            matches!(diagnostic.code, 0 | 2),
            "cannot check edited resolution for conflict markers"
        );
        let markers = diagnostic
            .stdout
            .split(|byte| *byte == b'\n')
            .filter(|line| line.ends_with(b": leftover conflict marker"))
            .count();
        if markers > 0 && !allow_markers {
            return Ok(
                json!({"code":2,"stdout":"","stderr":"Conflict markers remain. Edit the file and refresh, or explicitly stage the reviewed contents with markers.","requires_confirmation":true,"markers":markers}),
            );
        }
        let replacement = read_index(&scratch.alternate_index)?
            .context("Git did not produce a resolved index")?;
        anyhow::ensure!(
            self.conflict_detail(path.clone()).await?["basis"].as_str() == Some(basis)
                && read_index(&index_path)?.as_ref() == Some(&original),
            "Conflict, working file or filters changed while staging; refresh and review again"
        );
        crate::cancellation::Cancellation::current().check()?;
        self.publish_edited_conflict_with_undo(path, basis, original, replacement, transaction)
            .await
    }

    pub(crate) async fn resolve_conflict(
        &self,
        path: GitPath,
        choice: crate::ConflictChoice,
        basis: &str,
    ) -> Result<Value> {
        self.resolve_conflict_with_undo(path, choice, basis).await
    }
}
