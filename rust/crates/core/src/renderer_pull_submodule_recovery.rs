//! Non-destructive recovery for submodule-to-vendored-file pull transitions.
use crate::{GitPath, Repository, args, os_from_bytes, validate_path};
use anyhow::{Context, Result, bail, ensure};
use serde_json::Value;

fn parse_ls_tree_entry(output: &[u8]) -> Option<(Vec<u8>, Vec<u8>)> {
    let first = output.split(|byte| *byte == 0).next()?;
    let tab = first.iter().position(|byte| *byte == b'\t')?;
    let metadata = &first[..tab];
    let mut fields = metadata.split(|byte| *byte == b' ');
    let mode = fields.next()?;
    let kind = fields.next()?;
    if mode.is_empty() || kind.is_empty() {
        None
    } else {
        Some((mode.to_vec(), kind.to_vec()))
    }
}

fn relative_path(from: &std::path::Path, to: &std::path::Path) -> Option<std::ffi::OsString> {
    let from = std::fs::canonicalize(from).ok()?;
    let to = std::fs::canonicalize(to).ok()?;
    let from_components = from.components().collect::<Vec<_>>();
    let to_components = to.components().collect::<Vec<_>>();
    let mut common = 0;
    while common < from_components.len()
        && common < to_components.len()
        && from_components[common] == to_components[common]
    {
        common += 1;
    }
    if common == 0 {
        return None;
    }
    let mut relative = std::path::PathBuf::new();
    for component in &from_components[common..] {
        if !matches!(component, std::path::Component::Normal(_)) {
            return None;
        }
        relative.push("..");
    }
    for component in &to_components[common..] {
        relative.push(component.as_os_str());
    }
    if relative.as_os_str().is_empty() {
        relative.push(".");
    }
    Some(relative.into_os_string())
}

impl Repository {
    /// Find initialized submodules whose HEAD gitlink is replaced by ordinary
    /// content at the same path in the current upstream commit.
    ///
    /// The comparison is structural and deliberately independent from Git's
    /// merge diagnostics: localization or future wording changes cannot hide
    /// this migration case. Only paths which are gitlinks in HEAD and become a
    /// non-gitlink entry upstream are returned; deletion of a submodule does
    /// not obstruct checkout and therefore is not a recovery candidate.
    pub(crate) async fn submodule_transition_paths(
        &self,
        remote: &str,
    ) -> Result<Vec<std::ffi::OsString>> {
        let Some(upstream) = self.upstream_pull_commit(remote).await? else {
            return Ok(Vec::new());
        };
        let submodules = self.submodules().await?;
        let mut paths = Vec::new();
        for module in submodules.as_array().into_iter().flatten() {
            if module.get("initialized").and_then(Value::as_bool) != Some(true) {
                continue;
            }
            let Some(path_value) = module.get("path").cloned() else {
                continue;
            };
            let path = validate_path(serde_json::from_value::<GitPath>(path_value)?)?;
            let head_entry = self.tree_entry("HEAD", &path).await?;
            let upstream_entry = self.tree_entry(&upstream, &path).await?;
            if head_entry.is_some_and(|(_, kind)| kind == b"commit")
                && upstream_entry.is_some_and(|(_, kind)| kind != b"commit")
            {
                paths.push(path);
            }
        }
        Ok(paths)
    }

    /// Resolve the upstream commit, but only when it belongs to the reviewed
    /// remote rather than to a local branch or another remote.
    async fn upstream_pull_commit(&self, remote: &str) -> Result<Option<String>> {
        let symbolic = self
            .run(&args(&[
                "rev-parse",
                "--symbolic-full-name",
                "--verify",
                "--quiet",
                "@{upstream}",
            ]))
            .await?;
        if symbolic.code != 0 {
            return Ok(None);
        }
        let reference = String::from_utf8_lossy(&symbolic.stdout).trim().to_owned();
        if !reference.starts_with(&format!("refs/remotes/{remote}/")) {
            return Ok(None);
        }
        let commit = self
            .run(&args(&[
                "rev-parse",
                "--verify",
                "--quiet",
                "@{upstream}^{commit}",
            ]))
            .await?;
        if commit.code != 0 {
            return Ok(None);
        }
        let commit = String::from_utf8_lossy(&commit.stdout).trim().to_owned();
        let valid_hex =
            matches!(commit.len(), 40 | 64) && commit.bytes().all(|byte| byte.is_ascii_hexdigit());
        Ok(valid_hex.then_some(commit))
    }

    /// Read the object type for one exact path in a revision. A missing or
    /// unresolvable revision is treated as no entry because this information is
    /// only supplemental recovery metadata.
    async fn tree_entry(
        &self,
        revision: &str,
        path: &std::ffi::OsString,
    ) -> Result<Option<(Vec<u8>, Vec<u8>)>> {
        let mut command = args(&["--literal-pathspecs", "ls-tree", "-z", revision, "--"]);
        command.push(path.clone());
        let output = self.run(&command).await?;
        if output.code != 0 {
            return Ok(None);
        }
        Ok(parse_ls_tree_entry(&output.stdout))
    }

    /// Move each obstructing submodule working copy to a collision-free sibling
    /// backup. Moving (rather than deinitializing) preserves uncommitted,
    /// ignored, and unpushed content in the submodule. Backup names remain at
    /// the same depth so relative `.git` gitdir links remain valid.
    pub(crate) async fn move_submodule_transitions_aside(&self, remote: &str) -> Result<()> {
        let paths = self.submodule_transition_paths(remote).await?;
        let mut moved = Vec::new();
        for path in &paths {
            match self.move_submodule_aside(path) {
                Ok(pair) => moved.push(pair),
                Err(error) => {
                    // No gitdir metadata has been retargeted yet, so restoring
                    // the moved directories is safe if a later move fails.
                    for (source, backup, _) in moved.iter().rev() {
                        let _ = std::fs::rename(backup, source);
                    }
                    return Err(error);
                }
            }
        }

        // Only retarget metadata after every move succeeds. If a metadata
        // update fails, the already preserved working copies are left in their
        // backup locations rather than restoring them with inconsistent links.
        for (_, backup, gitdir) in &moved {
            if let Some(gitdir) = gitdir {
                let worktree = relative_path(gitdir, backup)
                    .unwrap_or_else(|| backup.as_os_str().to_os_string());
                let mut command = args(&["--git-dir"]);
                command.push(gitdir.as_os_str().to_os_string());
                command.extend(args(&["config", "core.worktree"]));
                command.push(worktree);
                // The old core.worktree path is missing while it is being
                // retargeted. Give Git any existing directory merely so the
                // local config command can start; it performs no worktree
                // operation.
                let environment = std::collections::BTreeMap::from([(
                    "GIT_WORK_TREE".to_owned(),
                    Some(".".to_owned()),
                )]);
                let output = self.run_with_environment(&command, &environment).await?;
                ensure!(
                    output.code == 0,
                    "Unable to preserve submodule worktree metadata"
                );
            }
        }

        // Fetch recursion treats any registered initialized submodule as a
        // child repository and would fail to chdir to the path we just moved.
        // Unregister only the transitioned submodules after preserving their
        // working copies; unaffected registered submodules continue to use the
        // pull's normal recursive behavior. These submodules are removed from
        // .gitmodules upstream, so unregistration also matches the target state.
        for path in paths {
            let mut command = args(&[
                "--literal-pathspecs",
                "submodule",
                "deinit",
                "--force",
                "--",
            ]);
            command.push(path);
            let output = self.run(&command).await?;
            ensure!(
                output.code == 0,
                "Unable to unregister a submodule after preserving it"
            );
        }
        Ok(())
    }

    fn move_submodule_aside(
        &self,
        path: &std::ffi::OsString,
    ) -> Result<(
        std::path::PathBuf,
        std::path::PathBuf,
        Option<std::path::PathBuf>,
    )> {
        let relative = std::path::Path::new(path);
        let mut cursor = self.path.clone();
        for component in relative.components() {
            cursor.push(component.as_os_str());
            let metadata = std::fs::symlink_metadata(&cursor)
                .with_context(|| format!("inspect submodule path {}", relative.display()))?;
            if metadata.file_type().is_symlink() {
                bail!("submodule path must not traverse a symlink");
            }
        }
        let source = self.path.join(relative);
        if !source.is_dir() {
            bail!("initialized submodule working copy is missing");
        }
        let parent = source
            .parent()
            .context("submodule path must have a parent directory")?;
        let name = source
            .file_name()
            .context("submodule path must have a final component")?;
        let mut backup = None;
        for attempt in 0..100 {
            let mut candidate_name = name.to_os_string();
            if attempt == 0 {
                candidate_name.push(".pre-pull-backup");
            } else {
                candidate_name.push(format!(".pre-pull-backup-{attempt}"));
            }
            let candidate = parent.join(candidate_name);
            match std::fs::symlink_metadata(&candidate) {
                Ok(_) => continue,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    backup = Some(candidate);
                    break;
                }
                Err(error) => return Err(error.into()),
            }
        }
        let backup = backup.context("could not find an unused submodule backup name")?;
        let gitfile = source.join(".git");
        let gitdir = if gitfile
            .symlink_metadata()
            .is_ok_and(|metadata| metadata.file_type().is_file())
        {
            let contents = std::fs::read(&gitfile).context("read submodule gitdir link")?;
            let raw = contents
                .strip_prefix(b"gitdir: ")
                .and_then(|line| line.split(|byte| *byte == b'\n').next())
                .map(|line| line.strip_suffix(b"\r").unwrap_or(line))
                .filter(|line| !line.is_empty())
                .context("parse submodule gitdir link")?;
            let raw = std::path::PathBuf::from(os_from_bytes(raw)?);
            let gitdir = if raw.is_absolute() {
                raw
            } else {
                source.join(raw)
            };
            Some(crate::display_canonical(
                std::fs::canonicalize(gitdir)
                    .context("resolve submodule gitdir before preserving it")?,
            ))
        } else {
            None
        };
        std::fs::rename(&source, &backup).with_context(|| {
            format!(
                "move submodule {} aside as {}",
                relative.display(),
                backup.display()
            )
        })?;
        Ok((source, backup, gitdir))
    }
}
