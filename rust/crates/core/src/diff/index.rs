use super::*;

impl Repository {
    pub(crate) async fn index_path(&self) -> Result<PathBuf> {
        let output = self
            .run(&args(&[
                "rev-parse",
                "--path-format=absolute",
                "--git-path",
                "index",
            ]))
            .await?;
        ensure_success(&output)?;
        let bytes = output.stdout.strip_suffix(b"\n").unwrap_or(&output.stdout);
        Ok(PathBuf::from(os_from_bytes(bytes)?))
    }

    pub(super) async fn intent_to_add(&self, path: &OsStr, indexed: bool) -> Result<bool> {
        if !indexed {
            return Ok(false);
        }
        let mut command = args(&[
            "diff",
            "--cached",
            "--raw",
            "--no-abbrev",
            "--no-renames",
            "--no-ext-diff",
            "--no-textconv",
            "--ita-invisible-in-index",
            "-z",
            "--",
        ]);
        command.push(path.to_owned());
        let output = self.run(&command).await?;
        ensure_success(&output)?;
        let absent = output
            .stdout
            .split(|byte| *byte == 0)
            .next()
            .and_then(|header| header.split(|byte| *byte == b' ').nth(1))
            == Some(b"000000".as_slice());
        Ok(absent || output.stdout.is_empty() && !self.head_side(path).await?.exists())
    }

    pub(super) async fn index_entry(&self, path: &OsStr) -> Result<Option<Entry>> {
        self.index_entry_at(path, None).await
    }

    pub(super) async fn index_entry_at(
        &self,
        path: &OsStr,
        index: Option<&Path>,
    ) -> Result<Option<Entry>> {
        let mut command = args(&["ls-files", "--stage", "-z", "--"]);
        command.push(path.to_owned());
        let output = process::run_git(&self.path, &command, None, index).await?;
        ensure_success(&output)?;
        let mut found = None;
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
            if fields.len() != 3 || fields[2] != "0" {
                bail!("Resolve conflicts before loading a selectable diff");
            }
            found = Some(Entry {
                mode: fields[0].to_owned(),
                oid: fields[1].to_owned(),
            });
        }
        Ok(found)
    }

    pub(super) async fn head_side(&self, path: &OsStr) -> Result<Side> {
        let head = self.run(&args(&["rev-parse", "--verify", "HEAD"])).await?;
        if head.code != 0 {
            return self.blob_side(None).await;
        }
        self.tree_side("HEAD", path).await
    }

    pub(super) async fn tree_side(&self, tree: &str, path: &OsStr) -> Result<Side> {
        let mut command = args(&["ls-tree", "-z", tree, "--"]);
        command.push(path.to_owned());
        let output = self.run(&command).await?;
        ensure_success(&output)?;
        let mut entry = None;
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
                bail!("invalid tree entry");
            }
            entry = Some(Entry {
                mode: fields[0].to_owned(),
                oid: fields[2].to_owned(),
            });
        }
        self.blob_side(entry).await
    }

    pub(super) async fn blob_side(&self, entry: Option<Entry>) -> Result<Side> {
        let mut side = Side {
            lfs: None,
            entry,
            bytes: Vec::new(),
            oversized: false,
            size: 0,
        };
        if let Some(entry) = &side.entry {
            if entry.mode == "160000" {
                return Ok(side);
            }
            let size = self.run(&args(&["cat-file", "-s", &entry.oid])).await?;
            ensure_success(&size)?;
            side.size = std::str::from_utf8(&size.stdout)?.trim().parse::<u64>()?;
            if side.size > CONTENT_LIMIT as u64 {
                side.oversized = true;
                return Ok(side);
            }
            let output = self.run(&args(&["cat-file", "blob", &entry.oid])).await?;
            ensure_success(&output)?;
            side.bytes = output.stdout;
        }
        Ok(side)
    }

    pub(super) async fn worktree_side(&self, path: &OsStr) -> Result<Side> {
        let mut file_path = self.path.clone();
        let components: Vec<_> = Path::new(path).components().collect();
        for (i, component) in components.iter().enumerate() {
            file_path.push(component.as_os_str());
            if i + 1 < components.len()
                && fs::symlink_metadata(&file_path)
                    .is_ok_and(|metadata| metadata.file_type().is_symlink())
            {
                bail!("path traverses a symlink directory");
            }
        }
        let metadata = match fs::symlink_metadata(&file_path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Side {
                    lfs: None,
                    entry: None,
                    bytes: Vec::new(),
                    oversized: false,
                    size: 0,
                });
            }
            Err(error) => return Err(error.into()),
        };
        let mut mode = if metadata.file_type().is_symlink() {
            "120000"
        } else if metadata.is_dir() {
            let entry = self.index_entry(path).await?;
            if entry.as_ref().is_some_and(|entry| entry.mode == "160000") {
                let mut entry = entry;
                if file_path.join(".git").exists() {
                    let head =
                        process::run(&file_path, &args(&["rev-parse", "--verify", "HEAD"])).await?;
                    if head.code == 0 {
                        entry.as_mut().context("missing gitlink")?.oid =
                            String::from_utf8(head.stdout)?.trim().to_owned();
                    }
                }
                return Ok(Side {
                    lfs: None,
                    entry,
                    bytes: Vec::new(),
                    oversized: false,
                    size: 0,
                });
            }
            bail!("path is a directory");
        } else {
            file_mode(&metadata)
        };
        if matches!(mode, "100644" | "100755") {
            let policy = self
                .run(&args(&["config", "--type=bool", "core.filemode"]))
                .await?;
            if policy.stdout.starts_with(b"false") {
                mode = if self
                    .index_entry(path)
                    .await?
                    .is_some_and(|entry| entry.mode == "100755")
                {
                    "100755"
                } else {
                    "100644"
                };
            }
        }
        let oversized = metadata.len() > CONTENT_LIMIT as u64;
        let bytes = if oversized {
            Vec::new()
        } else if mode == "120000" {
            fs::read_link(&file_path)?
                .as_os_str()
                .as_encoded_bytes()
                .to_vec()
        } else {
            read_bounded_file(&file_path, CONTENT_LIMIT as u64)?
        };
        let after = fs::symlink_metadata(&file_path)?;
        if metadata.len() != after.len() || metadata.modified().ok() != after.modified().ok() {
            bail!("File changed while reading; reload the diff");
        }
        Ok(Side {
            lfs: None,
            entry: Some(Entry {
                mode: mode.to_owned(),
                oid: String::new(),
            }),
            bytes,
            oversized,
            size: metadata.len(),
        })
    }
}
