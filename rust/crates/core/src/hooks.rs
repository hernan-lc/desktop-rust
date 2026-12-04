//! Typed Git hook discovery. The host owns repository configuration probing and
//! executable-file inspection so renderer hook interception does not need a
//! generic Git runner or direct filesystem access.
use crate::{Repository, args, assisted_head::assisted_push_config_environment_key, os_from_bytes};
use anyhow::{Context, Result};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

pub(crate) const HOOK_NAMES: &[&str] = &[
    "applypatch-msg",
    "pre-applypatch",
    "post-applypatch",
    "pre-commit",
    "pre-merge-commit",
    "prepare-commit-msg",
    "commit-msg",
    "post-commit",
    "pre-rebase",
    "post-checkout",
    "post-merge",
    "pre-push",
    "pre-receive",
    "update",
    "proc-receive",
    "post-receive",
    "post-update",
    "reference-transaction",
    "push-to-checkout",
    "pre-auto-gc",
    "post-rewrite",
    "sendemail-validate",
    "fsmonitor-watchman",
    "p4-changelist",
    "p4-prepare-changelist",
    "p4-post-changelist",
    "p4-pre-submit",
    "post-index-change",
];

fn resolve_repository_path(repository: &Path, value: &[u8]) -> Result<PathBuf> {
    anyhow::ensure!(
        value.len() <= 65536 && !value.contains(&0),
        "Invalid hooks path"
    );
    if value.is_empty() {
        return Ok(repository.to_path_buf());
    }
    let path = PathBuf::from(os_from_bytes(value)?);
    // Lexically collapsing `..` would change paths through symlinked directories.
    Ok(if path.is_absolute() {
        path
    } else {
        repository.join(path)
    })
}

fn output_line<'a>(output: &'a [u8], what: &str) -> Result<&'a [u8]> {
    anyhow::ensure!(output.len() <= 65536, "{what} exceeds limit");
    let text = output
        .strip_suffix(b"\n")
        .context("missing Git hooks path terminator")?;
    #[cfg(windows)]
    let text = text.strip_suffix(b"\r").unwrap_or(text);
    anyhow::ensure!(!text.is_empty() && !text.contains(&0), "invalid {what}");
    Ok(text)
}

fn is_hook_file(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|metadata| {
        if !metadata.is_file() {
            return false;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            metadata.permissions().mode() & 0o111 != 0
        }
        #[cfg(not(unix))]
        {
            true
        }
    })
}

impl Repository {
    pub(crate) async fn resolve_hooks_path(
        &self,
        environment: &BTreeMap<String, Option<String>>,
    ) -> Result<PathBuf> {
        let configured = self
            .run_with_environment(
                &args(&["config", "-z", "--type=path", "--get", "core.hooksPath"]),
                environment,
            )
            .await?;
        let path = match configured.code {
            0 => resolve_repository_path(
                &self.path,
                configured
                    .stdout
                    .strip_suffix(b"\0")
                    .context("missing Git hooks path terminator")?,
            )?,
            1 => {
                let fallback = self
                    .run_with_environment(&args(&["rev-parse", "--git-path", "hooks"]), environment)
                    .await?;
                anyhow::ensure!(fallback.code == 0, "Cannot resolve the hooks path");
                resolve_repository_path(&self.path, output_line(&fallback.stdout, "hooks path")?)?
            }
            _ => anyhow::bail!("Cannot resolve configured Git hooks path"),
        };
        anyhow::ensure!(path.as_os_str().len() <= 65536, "Hooks path exceeds limit");
        Ok(path)
    }

    pub(crate) async fn renderer_hooks(
        &self,
        filter: &Option<Vec<String>>,
        environment: &BTreeMap<String, Option<String>>,
    ) -> Result<Value> {
        for key in environment.keys() {
            anyhow::ensure!(
                assisted_push_config_environment_key(key),
                "unsupported hook discovery environment key"
            );
        }
        if let Some(filter) = filter {
            anyhow::ensure!(filter.len() <= 256, "Invalid hook filter");
            for name in filter {
                anyhow::ensure!(
                    !name.is_empty() && name.len() <= 256 && !name.contains('\0'),
                    "Invalid hook filter"
                );
            }
        }

        let path = self.resolve_hooks_path(environment).await?;
        let display_path = path
            .to_str()
            .context("Git hooks path cannot be represented by the renderer")?;

        let mut hooks = Vec::new();
        let all = filter
            .as_ref()
            .is_none_or(|names| names.iter().any(|name| name == "*"));
        for &name in HOOK_NAMES {
            if !all
                && !filter
                    .as_ref()
                    .is_some_and(|names| names.iter().any(|item| item == name))
            {
                continue;
            }
            let found = is_hook_file(&path.join(name));
            #[cfg(windows)]
            let found = found || is_hook_file(&path.join(format!("{name}.exe")));
            if found {
                hooks.push(name);
            }
        }
        hooks.sort_unstable();
        Ok(json!({
            "path": display_path,
            "hooks": hooks,
        }))
    }
}
