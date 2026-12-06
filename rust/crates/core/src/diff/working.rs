use super::*;

impl Repository {
    /// Capture the currently staged patch for commit-message generation.
    pub(crate) async fn renderer_staged_diff(&self, amend_head: Option<&str>) -> Result<Value> {
        let mut command = args(&[
            "diff",
            "--no-ext-diff",
            "--patch-with-raw",
            "--no-color",
            "--staged",
        ]);
        if let Some(head) = amend_head {
            anyhow::ensure!(
                matches!(head.len(), 40 | 64) && head.bytes().all(|byte| byte.is_ascii_hexdigit()),
                "Invalid amend commit"
            );
            command.push(format!("{head}^").into());
        }
        let permit = crate::comparison_snapshots::reserve().await?;
        let output = process::run_staged_patch(&self.path, &command).await?;
        ensure_success(&output)?;
        anyhow::ensure!(
            output.stdout.len() <= 10 * 1024 * 1024,
            "Diff is too large to render"
        );
        crate::comparison_snapshots::insert(&self.id(), output.stdout, permit)
    }

    /// Compute a tree from a private copy without refreshing the live index.
    pub(crate) async fn live_index_tree(&self) -> Result<String> {
        let index_path = self.index_path().await?;
        let original = read_index(&index_path)?;
        let scratch = Scratch::new(&index_path)?;
        if let Some(index) = &original {
            scratch.write_index(index)?;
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
        let output = process::run_git(
            &self.path,
            &args(&["write-tree"]),
            None,
            Some(&scratch.alternate_index),
        )
        .await?;
        ensure_success(&output)?;
        anyhow::ensure!(
            read_index(&index_path)? == original,
            "Index changed while checking the reviewed tree"
        );
        Ok(String::from_utf8(output.stdout)?.trim().to_owned())
    }

    /// Produce the renderer's raw working diff without exposing arbitrary Git commands.
    pub(crate) async fn renderer_working_diff(
        &self,
        path: GitPath,
        base: crate::RendererDiffBase,
        hide_whitespace: bool,
        no_textconv: bool,
    ) -> Result<Value> {
        let path = validate_path(path)?;
        let failure_path = path.clone();
        let mut command = args(&["diff"]);
        if no_textconv {
            command.extend(args(&["--no-textconv"]));
        }
        if hide_whitespace {
            command.extend(args(&["-w"]));
        }
        command.extend(args(&[
            "--no-ext-diff",
            "--patch-with-raw",
            "-z",
            "--no-color",
        ]));
        let output = match base {
            crate::RendererDiffBase::Empty => {
                // Snapshot the file before invoking Git; `--no-index` must not
                // follow a renderer-supplied path outside the repository.
                // An untracked directory (for example a nested repository) has
                // no file content of its own to compare.
                if std::fs::symlink_metadata(self.path.join(&path))
                    .is_ok_and(|metadata| metadata.is_dir())
                {
                    return Ok(json!({"stdout":"","stderr":""}));
                }
                let side = self.worktree_side(&path).await?;
                if side.entry.is_none() {
                    bail!("working file no longer exists");
                }
                if side.oversized {
                    bail!("file exceeds the working diff limit");
                }
                // `-w` combined with `--patch-with-raw` makes Git read the
                // input twice, which fails for non-seekable stdin with
                // "fatal: unable to read files to diff". Spool the snapshot
                // to a temporary file so Git can re-read it, then rewrite the
                // temporary path in the output back to the `-` token the
                // stdin form would have produced.
                let spool = std::env::temp_dir()
                    .join(format!("desktop-diff-spool-{}", uuid::Uuid::new_v4()));
                let spool_path = spool.to_string_lossy().into_owned();
                let spool_bytes = spool_path.as_bytes().to_vec();
                let write_result = std::fs::write(&spool, &side.bytes);
                let output = match write_result {
                    Ok(()) => {
                        command.push("--no-index".into());
                        command.push("--".into());
                        command.push("/dev/null".into());
                        command.push(spool_path.clone().into());
                        let output = process::run_git(&self.path, &command, None, None).await;
                        let _ = std::fs::remove_file(&spool);
                        output?
                    }
                    Err(error) => return Err(error.into()),
                };
                let forward = spool_path.replace('\\', "/").into_bytes();
                let escaped_text = spool_path.replace('\\', "\\\\");
                let escaped = escaped_text.as_bytes().to_vec();
                let quoted_a = format!("\"a/{escaped_text}\"").into_bytes();
                let quoted_b = format!("\"b/{escaped_text}\"").into_bytes();
                let stdout = replace_bytes(&output.stdout, &quoted_a, b"a-");
                let stdout = replace_bytes(&stdout, &quoted_b, b"b-");
                let stdout = replace_bytes(&stdout, &spool_bytes, b"-");
                let stdout = replace_bytes(&stdout, &forward, b"-");
                let stdout = replace_bytes(&stdout, &escaped, b"-");
                let stderr = replace_bytes(&output.stderr, &quoted_a, b"a-");
                let stderr = replace_bytes(&stderr, &quoted_b, b"b-");
                let stderr = replace_bytes(&stderr, &spool_bytes, b"-");
                let stderr = replace_bytes(&stderr, &forward, b"-");
                let stderr = replace_bytes(&stderr, &escaped, b"-");
                crate::process::RawOutput {
                    code: output.code,
                    stdout,
                    stderr,
                }
            }
            _ => {
                if matches!(base, crate::RendererDiffBase::Head) {
                    command.push("HEAD".into());
                }
                command.push("--".into());
                command.push(path);
                self.run(&command).await?
            }
        };
        if output.code != 0 && !(matches!(base, crate::RendererDiffBase::Empty) && output.code == 1)
        {
            // Surface the operation context: the bare Git stderr alone ("unable
            // to read files to diff") does not say which file or base failed.
            bail!(
                "working diff of {:?} (base {:?}) failed with code {}: {}",
                failure_path,
                base,
                output.code,
                String::from_utf8_lossy(&output.stderr)
            );
        }
        Ok(
            json!({"stdout":STANDARD.encode(output.stdout), "stderr":STANDARD.encode(output.stderr)}),
        )
    }
}
