use super::*;

impl Repository {
    pub(super) async fn hydrate_sides(&self, sides: &mut [&mut Side], enabled: bool) -> Result<()> {
        if !enabled {
            return Ok(());
        }
        let mut media = None;
        for side in sides {
            if !side.regular() {
                continue;
            }
            let Some(object) = crate::lfs::pointer(&side.bytes) else {
                continue;
            };
            let payload = if crate::lfs::has_extensions(&side.bytes) {
                crate::lfs::PreviewPayload::unavailable("extension")
            } else if object.size == 0 {
                crate::lfs::PreviewPayload::unavailable(
                    if object.oid == format!("{:x}", Sha256::digest([])) {
                        "available"
                    } else {
                        "corrupt"
                    },
                )
            } else {
                if media.is_none() {
                    media = Some(match self.lfs_media_directory().await {
                        Ok(path) => Some(path),
                        Err(_) => {
                            crate::cancellation::Cancellation::current().check()?;
                            None
                        }
                    });
                }
                match media.as_ref().and_then(|path| path.clone()) {
                    Some(path) => {
                        crate::lfs::preview_payload(path, object.clone(), CONTENT_LIMIT as u64)
                            .await?
                    }
                    None => crate::lfs::PreviewPayload::unavailable("unavailable"),
                }
            };
            side.size = object.size;
            side.bytes = payload.bytes;
            side.oversized = payload.state == "too_large";
            side.lfs = Some(LfsPreview {
                object,
                state: payload.state,
            });
        }
        Ok(())
    }

    pub(super) async fn capture_diff(
        &self,
        path: &OsStr,
        staged: bool,
        original_index: &Option<Vec<u8>>,
        scratch: &Scratch,
        head_index: bool,
        original_path: Option<&OsStr>,
    ) -> Result<(View, Side, Side)> {
        // ls-files excludes ignored metadata and traversals through symlink directories.
        let mut allowed = args(&[
            "ls-files",
            "--cached",
            "--others",
            "--exclude-standard",
            "-z",
            "--",
        ]);
        allowed.push(path.to_owned());
        let allowed = self.run(&allowed).await?;
        ensure_success(&allowed)?;
        if !allowed
            .stdout
            .split(|b| *b == 0)
            .any(|item| item == path.as_encoded_bytes())
            && !self.head_side(path).await?.exists()
        {
            bail!("path is not a tracked or untracked repository file");
        }
        let index_entry = self
            .index_entry_at(
                path,
                head_index.then_some(scratch.alternate_index.as_path()),
            )
            .await?;
        let mut before = if let Some(source) = original_path {
            anyhow::ensure!(
                head_index && !staged && source != path,
                "invalid rename source"
            );
            anyhow::ensure!(
                !self.head_side(path).await?.exists(),
                "rename destination already exists in HEAD"
            );
            let side = self.head_side(source).await?;
            anyhow::ensure!(side.exists(), "rename source is not tracked in HEAD");
            side
        } else if staged {
            let renamed = self
                .run(&args(&[
                    "diff",
                    "--cached",
                    "--name-status",
                    "--find-renames",
                    "-z",
                    "--no-ext-diff",
                    "--no-textconv",
                    "--",
                ]))
                .await?;
            ensure_success(&renamed)?;
            let source = crate::history::staged_rename_source(&renamed.stdout, path)?;
            self.head_side(
                source
                    .map(validate_path)
                    .transpose()?
                    .as_deref()
                    .unwrap_or(path),
            )
            .await?
        } else {
            self.blob_side(
                if !head_index && self.intent_to_add(path, index_entry.is_some()).await? {
                    None
                } else {
                    index_entry.clone()
                },
            )
            .await?
        };
        let mut after = if staged {
            self.blob_side(index_entry).await?
        } else {
            self.worktree_side(path).await?
        };
        let raw_after = after.bytes.clone();
        let mut attributes = args(&[
            "check-attr",
            "-z",
            "filter",
            "working-tree-encoding",
            "eol",
            "text",
            "ident",
            "--",
        ]);
        attributes.push(path.to_owned());
        let attributes = self.run(&attributes).await?;
        ensure_success(&attributes)?;
        let filter = attributes
            .stdout
            .split(|b| *b == 0)
            .nth(2)
            .unwrap_or_default();
        let custom_filter = !matches!(filter, b"unspecified" | b"unset" | b"");
        let lfs_filter = filter == b"lfs";
        // Git blobs identify their content by pointer, even after attributes
        // change. Only interpret working-file pointers when LFS is selected.
        self.hydrate_sides(&mut [&mut before], true).await?;
        self.hydrate_sides(&mut [&mut after], staged || lfs_filter)
            .await?;
        let lfs_configuration = self
            .run(&args(&[
                "config",
                "--null",
                "--get-regexp",
                "^(filter\\.lfs\\.|lfs\\.extension\\.)",
            ]))
            .await?;
        if !matches!(lfs_configuration.code, 0 | 1) {
            ensure_success(&lfs_configuration)?;
        }
        let extensions_configured = lfs_configuration
            .stdout
            .split(|byte| *byte == 0)
            .any(|record| record.starts_with(b"lfs.extension."));

        if !staged && after.exists() && after.regular() && !after.oversized && !custom_filter {
            let mode = after
                .entry
                .as_ref()
                .context("missing worktree mode")?
                .mode
                .clone();
            let mut command = args(&["hash-object", "-w", "--stdin", "--path"]);
            command.push(path.to_owned());
            let hash =
                process::run_git(&self.path, &command, Some(after.bytes.clone()), None).await?;
            ensure_success(&hash)?;
            after = self
                .blob_side(Some(Entry {
                    mode,
                    oid: String::from_utf8(hash.stdout)?.trim().to_owned(),
                }))
                .await?;
        }
        let conversion = self
            .run(&args(&[
                "config",
                "--null",
                "--get-regexp",
                "^core\\.(autocrlf|eol|safecrlf|filemode|symlinks)$",
            ]))
            .await?;
        if !matches!(conversion.code, 0 | 1) {
            ensure_success(&conversion)?;
        }
        let identity = serde_json::to_vec(&(
            before.entry.as_ref().map(|entry| entry.oid.as_str()),
            after.entry.as_ref().map(|entry| entry.oid.as_str()),
            &before.lfs,
            &after.lfs,
        ))?;
        let mut digest = Sha256::new();
        for bytes in [
            identity.as_slice(),
            lfs_configuration.stdout.as_slice(),
            raw_after.as_slice(),
            attributes.stdout.as_slice(),
            conversion.stdout.as_slice(),
            path.as_encoded_bytes(),
            original_path.map_or(b"".as_slice(), OsStr::as_encoded_bytes),
            &[u8::from(staged)],
            original_index.as_deref().unwrap_or_default(),
            before.bytes.as_slice(),
            after.bytes.as_slice(),
            before
                .entry
                .as_ref()
                .map_or(b"".as_slice(), |entry| entry.mode.as_bytes()),
            after
                .entry
                .as_ref()
                .map_or(b"".as_slice(), |entry| entry.mode.as_bytes()),
        ] {
            digest.update((bytes.len() as u64).to_le_bytes());
            digest.update(bytes);
        }
        let mut view = View {
            selection_lfs: lfs_filter,
            path: GitPath::Bytes {
                bytes: path.as_encoded_bytes().to_vec(),
            },
            staged,
            kind: "text",
            basis: format!("{:x}", digest.finalize()),
            can_select: false,
            before: before.preview(),
            after: after.preview(),
            hunks: Vec::new(),
        };
        if before.lfs_unavailable() || after.lfs_unavailable() {
            view.kind = "lfs_unavailable";
        } else if before.oversized || after.oversized {
            view.kind = "too_large";
        } else if !before.regular() || !after.regular() {
            view.kind = if before
                .entry
                .as_ref()
                .is_some_and(|entry| entry.mode == "160000")
                || after
                    .entry
                    .as_ref()
                    .is_some_and(|entry| entry.mode == "160000")
            {
                "submodule"
            } else {
                "symlink"
            };
        } else if view.before.image.is_some() || view.after.image.is_some() {
            view.kind = "image";
        } else {
            let mut attr = args(&["check-attr", "-z", "diff", "--"]);
            attr.push(path.to_owned());
            let attr = self.run(&attr).await?;
            ensure_success(&attr)?;
            let binary_attribute = attr.stdout.split(|b| *b == 0).nth(2) == Some(b"unset");
            if binary_attribute || before.bytes.contains(&0) || after.bytes.contains(&0) {
                view.kind = "binary";
            } else {
                fs::write(&scratch.before, &before.bytes)?;
                fs::write(&scratch.after, &after.bytes)?;
                let diff = process::diff_files(&self.path, &scratch.before, &scratch.after).await?;
                if !matches!(diff.code, 0 | 1) {
                    ensure_success(&diff)?;
                }
                view.hunks = parse_hunks(&diff.stdout)?;
                view.can_select = !view.hunks.is_empty()
                    && (!custom_filter || lfs_filter && !extensions_configured)
                    && (lfs_filter || before.lfs.is_none() && after.lfs.is_none());
            }
        }
        Ok((view, before, after))
    }
}
