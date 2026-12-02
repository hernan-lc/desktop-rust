//! Host-side materialization of the assisted-commit private Git directory.
//!
//! The renderer used to write the scratch `GIT_DIR` (config, HEAD, loose and
//! packed refs, attribute sources) with generic file APIs. The host now owns
//! that materialization so the private view is built next to the credential
//! and object operations it accompanies. The directory must be a fresh empty
//! directory (the renderer's `mkdtemp` result); every write stays beneath it.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};

use crate::Repository;

const MAX_HEAD_BYTES: usize = 1024 * 1024;
const MAX_OPTIONAL_FILE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_EXTERNAL_ATTRIBUTES_BYTES: usize = 64 * 1024 * 1024;
const MAX_PASSTHROUGH_VALUE: usize = 65536;

const PASSTHROUGH_KEYS: [&str; 7] = [
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_AUTHOR_DATE",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
    "GIT_COMMITTER_DATE",
    "GIT_SHALLOW_FILE",
];

const IDENTITY_KEYS: [&str; 6] = [
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_AUTHOR_DATE",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
    "GIT_COMMITTER_DATE",
];

fn invalid(message: impl Into<String>) -> Value {
    json!({"kind":"invalid", "message":message.into()})
}

fn quote_config(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
        .replace('\t', "\\t")
}

fn write_private_file(path: &Path, bytes: &[u8]) -> Result<()> {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)
            .with_context(|| format!("create '{}'", path.display()))?;
        file.write_all(bytes)
            .with_context(|| format!("write '{}'", path.display()))?;
    }
    #[cfg(not(unix))]
    {
        fs::write(path, bytes).with_context(|| format!("write '{}'", path.display()))?;
    }
    Ok(())
}

fn read_optional_file(path: &Path) -> Result<Option<Vec<u8>>> {
    let metadata = match fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error).with_context(|| format!("stat '{}'", path.display())),
    };
    ensure!(
        metadata.is_file(),
        "'{}' is not a regular file",
        path.display()
    );
    ensure!(
        metadata.len() <= MAX_OPTIONAL_FILE_BYTES,
        "'{}' exceeds the private snapshot file limit",
        path.display()
    );
    fs::read(path)
        .map(Some)
        .with_context(|| format!("read '{}'", path.display()))
}

fn validate_absolute_path(value: &str, what: &str) -> Result<PathBuf> {
    ensure!(
        !value.is_empty() && value.len() <= 65536 && !value.contains('\0'),
        "invalid {what}"
    );
    let path = PathBuf::from(value);
    ensure!(path.is_absolute(), "{what} must be absolute");
    Ok(path)
}

fn entry_text(entries: &[Value]) -> String {
    let mut text = String::new();
    for entry in entries {
        let section = entry["section"].as_str().unwrap_or_default();
        let subsection = entry["subsection"].as_str();
        let name = entry["name"].as_str().unwrap_or_default();
        let value = entry["value"].as_str();
        text.push('[');
        text.push_str(section);
        if let Some(subsection) = subsection {
            text.push_str(" \"");
            text.push_str(&quote_config(subsection));
            text.push('"');
        }
        text.push_str("]\n\t");
        text.push_str(name);
        if let Some(value) = value {
            text.push_str(" = \"");
            text.push_str(&quote_config(value));
            text.push('"');
        }
        text.push('\n');
    }
    text
}

fn env_join(directory: &Path, name: &str) -> String {
    directory.join(name).to_string_lossy().into_owned()
}

impl Repository {
    /// Materialize the private Git directory for an assisted-commit snapshot.
    ///
    /// `directory` must be an existing empty directory; `work_tree` must
    /// canonicalize to this repository's worktree root; `index_path` must live
    /// directly inside `directory`. Returns the private `GIT_*` environment.
    pub(crate) async fn assisted_commit_initialize_private(
        &self,
        directory: &str,
        work_tree: &str,
        head_base64: &str,
        index_path: &str,
        passthrough: &BTreeMap<String, Option<String>>,
        external_attributes_base64: Option<&str>,
    ) -> Result<Value> {
        let directory = validate_absolute_path(directory, "private directory")?;
        ensure!(
            fs::metadata(&directory)
                .map(|metadata| metadata.is_dir())
                .unwrap_or(false),
            "private directory must exist"
        );
        ensure!(
            fs::read_dir(&directory)?.next().is_none(),
            "private directory must be empty"
        );
        let work_tree = validate_absolute_path(work_tree, "work tree")?;
        ensure!(
            fs::canonicalize(&work_tree)? == fs::canonicalize(&self.path)?,
            "work tree does not match the repository"
        );
        let index_path = validate_absolute_path(index_path, "private index path")?;
        ensure!(
            index_path.parent() == Some(directory.as_path()),
            "private index path must live inside the private directory"
        );
        let head = STANDARD
            .decode(head_base64)
            .context("invalid private HEAD encoding")?;
        ensure!(
            head.len() <= MAX_HEAD_BYTES,
            "private HEAD exceeds the size limit"
        );
        for (key, value) in passthrough {
            ensure!(
                PASSTHROUGH_KEYS.contains(&key.as_str()),
                "unsupported private environment key"
            );
            if let Some(value) = value {
                ensure!(
                    value.len() <= MAX_PASSTHROUGH_VALUE && !value.contains('\0'),
                    "invalid private environment value"
                );
            }
        }

        let config = self.assisted_commit_config().await?;
        let entries = config["entries"].as_array().cloned().unwrap_or_default();
        let refs = self.assisted_commit_refs().await?;
        let ref_entries = refs["refs"].as_array().cloned().unwrap_or_default();
        let git_path = |name: &'static str| async move {
            self.assisted_commit_git_path(name)
                .await
                .map(|value| value["path"].as_str().unwrap_or_default().to_owned())
        };
        let objects = git_path("objects").await?;
        let attributes_path = git_path("info/attributes").await?;
        let hooks_path = git_path("hooks").await?;
        let default_shallow = git_path("shallow").await?;

        let shallow_source = match passthrough
            .get("GIT_SHALLOW_FILE")
            .and_then(|v| v.as_deref())
        {
            Some(value) if !value.is_empty() => {
                let path = PathBuf::from(value);
                if path.is_absolute() {
                    path
                } else {
                    self.path.join(path)
                }
            }
            _ => PathBuf::from(default_shallow),
        };
        let attributes = read_optional_file(Path::new(&attributes_path))?;
        let shallow = read_optional_file(&shallow_source)?;

        let mut text = entry_text(&entries);
        text.push_str(
            "[core]\n\tbare = false\n\tsplitIndex = false\n\tfsmonitor = false\n\tuntrackedCache = false\n",
        );
        text.push_str("[extensions]\n\tworktreeConfig = false\n");
        // The private ref view must never prune the original repository's objects.
        text.push_str("[gc]\n\tauto = 0\n\tautoDetach = false\n[maintenance]\n\tauto = false\n");
        text.push_str(&format!(
            "[core]\n\thooksPath = \"{}\"\n",
            quote_config(&hooks_path)
        ));

        fs::create_dir_all(directory.join("refs"))?;
        fs::create_dir_all(directory.join("info"))?;
        write_private_file(&directory.join("config"), text.as_bytes())?;
        write_private_file(&directory.join("HEAD"), &head)?;

        let mut packed_refs = String::new();
        for entry in &ref_entries {
            let sha = entry["object_id"].as_str().unwrap_or_default();
            let name = entry["name"].as_str().unwrap_or_default();
            let target = entry["target"].as_str();
            let per_worktree = ["refs/bisect/", "refs/worktree/", "refs/rewritten/"]
                .iter()
                .any(|prefix| name.starts_with(prefix));
            if target.is_none() && !per_worktree {
                packed_refs.push_str(&format!("{sha} {name}\n"));
            } else {
                let ref_path = name
                    .split('/')
                    .fold(directory.clone(), |path, part| path.join(part));
                if let Some(parent) = ref_path.parent() {
                    fs::create_dir_all(parent)?;
                }
                let content = match target {
                    None => format!("{sha}\n"),
                    Some(target) => format!("ref: {target}\n"),
                };
                write_private_file(&ref_path, content.as_bytes())?;
            }
        }
        write_private_file(&directory.join("packed-refs"), packed_refs.as_bytes())?;
        write_private_file(&directory.join("empty-config"), b"")?;
        if let Some(attributes) = &attributes {
            write_private_file(&directory.join("info").join("attributes"), attributes)?;
        }
        if let Some(shallow) = &shallow {
            write_private_file(&directory.join("shallow"), shallow)?;
        }

        let empty_config = env_join(&directory, "empty-config");
        let directory_text = directory.to_string_lossy().into_owned();
        let mut environment: BTreeMap<String, Option<String>> = BTreeMap::new();
        environment.insert("GIT_DIR".into(), Some(directory_text.clone()));
        environment.insert("GIT_COMMON_DIR".into(), Some(directory_text));
        environment.insert(
            "GIT_WORK_TREE".into(),
            Some(work_tree.to_string_lossy().into_owned()),
        );
        environment.insert(
            "GIT_INDEX_FILE".into(),
            Some(index_path.to_string_lossy().into_owned()),
        );
        environment.insert("GIT_OBJECT_DIRECTORY".into(), Some(objects));
        environment.insert("GIT_CONFIG_GLOBAL".into(), Some(empty_config.clone()));
        environment.insert("GIT_CONFIG_SYSTEM".into(), Some(empty_config));
        environment.insert("GIT_CONFIG_NOSYSTEM".into(), Some("1".into()));
        environment.insert("GIT_CONFIG".into(), None);
        environment.insert("GIT_CONFIG_COUNT".into(), Some("0".into()));
        environment.insert("GIT_CONFIG_PARAMETERS".into(), Some(String::new()));
        for key in IDENTITY_KEYS {
            environment.insert(
                key.to_string(),
                passthrough.get(key).cloned().unwrap_or(None),
            );
        }
        environment.insert("GIT_LITERAL_PATHSPECS".into(), Some("1".into()));
        environment.insert(
            "GIT_SHALLOW_FILE".into(),
            Some(env_join(&directory, "shallow")),
        );
        environment.insert("GIT_NO_REPLACE_OBJECTS".into(), Some("1".into()));
        environment.insert(
            "GIT_GRAFT_FILE".into(),
            Some(
                directory
                    .join("info")
                    .join("grafts")
                    .to_string_lossy()
                    .into_owned(),
            ),
        );

        // Attribute sources resolve under the private view but before the
        // private attributes file is wired in, matching the renderer order.
        // The renderer may resolve them itself (to certify each lookup) and
        // hand the concatenated bytes over instead.
        let external_attributes = match external_attributes_base64 {
            Some(encoded) => {
                let bytes = STANDARD
                    .decode(encoded)
                    .context("invalid external attributes encoding")?;
                ensure!(
                    bytes.len() <= MAX_EXTERNAL_ATTRIBUTES_BYTES,
                    "external attributes exceed the size limit"
                );
                bytes
            }
            None => {
                let mut source_environment = environment.clone();
                source_environment.remove("GIT_LITERAL_PATHSPECS");
                let mut external_attributes: Vec<u8> = Vec::new();
                for variable in ["GIT_ATTR_SYSTEM", "GIT_ATTR_GLOBAL"] {
                    let result = self
                        .assisted_commit_attribute_source(variable, &source_environment)
                        .await?;
                    let exit_code = result["exit_code"].as_i64().unwrap_or(-1);
                    let stdout = result["stdout"].as_str().unwrap_or_default();
                    let stderr = result["stderr"].as_str().unwrap_or_default();
                    if exit_code == 1 {
                        if !stdout.is_empty() || !stderr.is_empty() {
                            return Ok(invalid(format!(
                                "Could not capture Git attribute source {variable}"
                            )));
                        }
                        continue;
                    }
                    ensure!(
                        exit_code == 0,
                        "Cannot read Git attribute source {variable}"
                    );
                    let source_path = stdout.strip_suffix("\r\n").unwrap_or(stdout);
                    let source_path = source_path.strip_suffix('\n').unwrap_or(source_path);
                    if source_path.is_empty() {
                        continue;
                    }
                    let source = {
                        let path = PathBuf::from(source_path);
                        if path.is_absolute() {
                            path
                        } else {
                            work_tree.join(source_path)
                        }
                    };
                    if let Some(bytes) = read_optional_file(&source)? {
                        external_attributes.extend_from_slice(&bytes);
                        external_attributes.push(b'\n');
                    }
                }
                external_attributes
            }
        };
        let external_attributes_path = directory.join("external-attributes");
        write_private_file(&external_attributes_path, &external_attributes)?;
        text.push_str(&format!(
            "[core]\n\tattributesFile = \"{}\"\n",
            quote_config(&external_attributes_path.to_string_lossy())
        ));
        write_private_file(&directory.join("config"), text.as_bytes())?;
        environment.insert("GIT_ATTR_NOSYSTEM".into(), Some("1".into()));

        Ok(json!({
            "kind": "ok",
            "environment": environment
                .into_iter()
                .map(|(key, value)| (key, value.map_or(Value::Null, Value::from)))
                .collect::<serde_json::Map<String, Value>>(),
        }))
    }
}
