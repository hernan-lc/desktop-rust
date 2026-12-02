//! Bounded host filesystem reads for assisted-commit certification.
//!
//! Every operation takes absolute host paths (or a repository-relative selected
//! path for `selected_file_state`) and returns structured results so the
//! renderer never needs direct filesystem access. Errors that callers must
//! distinguish (missing entries, layout violations) are data, not transport
//! failures.
use crate::{GitPath, Repository, cancellation, directory_path};
use anyhow::{Context, Result};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

const MAX_READ_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_PATH_BYTES: usize = 65536;

fn invalid(message: impl Into<String>) -> Value {
    json!({"kind":"invalid", "message":message.into()})
}

fn missing() -> Value {
    json!({"kind":"missing"})
}

/// Snapshot-captured expectation for one selected repository file.
#[derive(Clone, Debug, serde::Deserialize)]
pub struct SelectedFileExpectation {
    pub path: GitPath,
    pub expected: SelectedFileExpected,
}

#[derive(Clone, Debug, serde::Deserialize)]
pub struct SelectedFileExpected {
    pub kind: String,
    pub mode: u32,
    pub dev: f64,
    pub ino: f64,
    pub mtime_ms: f64,
    pub ctime_ms: f64,
}

struct SelectedFileExpectationPath {
    path: PathBuf,
    expected: SelectedFileExpected,
}

fn path_arg(path: GitPath) -> Result<PathBuf> {
    let path = directory_path(path)?;
    anyhow::ensure!(
        path.as_os_str().len() <= MAX_PATH_BYTES,
        "path exceeds limit"
    );
    anyhow::ensure!(path.is_absolute(), "path must be absolute");
    Ok(path)
}

fn topology_error(error: &std::io::Error) -> bool {
    error.kind() == std::io::ErrorKind::NotADirectory || {
        #[cfg(unix)]
        {
            error.raw_os_error() == Some(libc::ELOOP)
        }
        #[cfg(not(unix))]
        {
            false
        }
    }
}

fn stat_json(meta: &std::fs::Metadata) -> Value {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        json!({
            "dev": meta.dev(),
            "ino": meta.ino(),
            "mode": meta.mode(),
            "size": meta.size(),
            "nlink": meta.nlink(),
            "mtime_ms": (meta.mtime() * 1000 + meta.mtime_nsec() / 1_000_000) as f64,
            "ctime_ms": (meta.ctime() * 1000 + meta.ctime_nsec() / 1_000_000) as f64,
            "is_file": meta.is_file(),
            "is_directory": meta.is_dir(),
            "is_symlink": meta.file_type().is_symlink(),
        })
    }
    #[cfg(not(unix))]
    {
        use std::os::windows::fs::MetadataExt;
        let _ = meta;
        json!({
            "dev": 0,
            "ino": 0,
            "mode": 0,
            "size": 0,
            "nlink": 0,
            "mtime_ms": meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0),
            "ctime_ms": 0.0,
            "is_file": meta.is_file(),
            "is_directory": meta.is_dir(),
            "is_symlink": meta.file_type().is_symlink(),
        })
    }
}

fn read_bounded(path: &Path, max_bytes: u64) -> std::io::Result<Vec<u8>> {
    use std::io::Read;
    let mut file = std::fs::File::open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "not a regular file",
        ));
    }
    let mut bytes = Vec::new();
    file.by_ref().take(max_bytes + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > max_bytes {
        return Err(std::io::Error::new(
            std::io::ErrorKind::FileTooLarge,
            "file exceeds read limit",
        ));
    }
    Ok(bytes)
}

impl Repository {
    /// Canonicalize an absolute host path. Missing entries are data.
    pub(crate) async fn assisted_commit_realpath(&self, path: GitPath) -> Result<Value> {
        let path = path_arg(path)?;
        cancellation::blocking(move || match std::fs::canonicalize(&path) {
            Ok(resolved) => Ok(json!({
                "kind": "ok",
                "path": resolved.to_string_lossy(),
            })),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(missing()),
            Err(error) if topology_error(&error) => {
                Ok(invalid("Path has a non-directory or symlink-loop ancestor"))
            }
            Err(error) => Err(error).with_context(|| format!("realpath '{}'", path.display())),
        })
        .await
    }

    /// lstat an absolute host path without following the final symlink.
    pub(crate) async fn assisted_commit_stat(&self, path: GitPath) -> Result<Value> {
        let path = path_arg(path)?;
        cancellation::blocking(move || match std::fs::symlink_metadata(&path) {
            Ok(meta) => Ok(json!({"kind":"ok", "stat": stat_json(&meta)})),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(missing()),
            Err(error) if topology_error(&error) => {
                Ok(invalid("Path has a non-directory or symlink-loop ancestor"))
            }
            Err(error) => Err(error).with_context(|| format!("stat '{}'", path.display())),
        })
        .await
    }

    /// Read a bounded regular file. Missing entries are data.
    pub(crate) async fn assisted_commit_read_file(
        &self,
        path: GitPath,
        max_bytes: u64,
    ) -> Result<Value> {
        let path = path_arg(path)?;
        anyhow::ensure!(
            max_bytes > 0 && max_bytes <= MAX_READ_BYTES,
            "invalid read limit"
        );
        cancellation::blocking(move || match read_bounded(&path, max_bytes) {
            Ok(bytes) => Ok(json!({
                "kind": "ok",
                "bytes_base64": STANDARD.encode(&bytes),
            })),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(missing()),
            Err(error) if topology_error(&error) => {
                Ok(invalid("Path has a non-directory or symlink-loop ancestor"))
            }
            Err(error) => Err(error).with_context(|| format!("read '{}'", path.display())),
        })
        .await
    }

    /// Read a symlink's target bytes.
    pub(crate) async fn assisted_commit_read_link(&self, path: GitPath) -> Result<Value> {
        let path = path_arg(path)?;
        cancellation::blocking(move || match std::fs::read_link(&path) {
            Ok(target) => Ok(json!({
                "kind": "ok",
                "bytes_base64": STANDARD.encode(target.as_os_str().as_encoded_bytes()),
            })),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(missing()),
            Err(error) if topology_error(&error) => {
                Ok(invalid("Path has a non-directory or symlink-loop ancestor"))
            }
            Err(error) => Err(error).with_context(|| format!("readlink '{}'", path.display())),
        })
        .await
    }

    /// Verified configuration-style read: open once, read through the handle,
    /// then prove the resolved target still names the same file. Missing
    /// entries with an existing directory ancestor are data.
    pub(crate) async fn assisted_commit_verified_read(
        &self,
        path: GitPath,
        max_bytes: u64,
    ) -> Result<Value> {
        let path = path_arg(path)?;
        anyhow::ensure!(
            max_bytes > 0 && max_bytes <= MAX_READ_BYTES,
            "invalid read limit"
        );
        cancellation::blocking(move || {
            use std::io::Read;
            let mismatch = || invalid("Verified read target changed or is unsafe");
            let meta = match std::fs::metadata(&path) {
                Ok(meta) => meta,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    // Walk ancestors with stat (following links) until a
                    // directory exists; a non-directory ancestor is unsafe.
                    let mut parent = path.parent();
                    loop {
                        let Some(candidate) = parent else {
                            return Ok(json!({"kind":"missing_parent"}));
                        };
                        match std::fs::metadata(candidate) {
                            Ok(meta) if meta.is_dir() => {
                                return Ok(json!({
                                    "kind": "ok",
                                    "physical": Value::Null,
                                    "bytes_base64": Value::Null,
                                }));
                            }
                            Ok(_) => return Ok(mismatch()),
                            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                                let next = candidate.parent();
                                if next == parent {
                                    return Ok(json!({"kind":"missing_parent"}));
                                }
                                parent = next;
                            }
                            Err(error) => {
                                return Err(error)
                                    .with_context(|| format!("stat '{}'", candidate.display()));
                            }
                        }
                    }
                }
                Err(error) if topology_error(&error) => return Ok(mismatch()),
                Err(error) => {
                    return Err(error).with_context(|| format!("stat '{}'", path.display()));
                }
            };
            if !meta.is_file() {
                return Ok(mismatch());
            }
            let mut options = std::fs::OpenOptions::new();
            options.read(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.custom_flags(libc::O_NONBLOCK);
            }
            let mut file = match options.open(&path) {
                Ok(file) => file,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    return Ok(json!({
                        "kind": "ok",
                        "physical": Value::Null,
                        "bytes_base64": Value::Null,
                    }));
                }
                Err(error) if topology_error(&error) => return Ok(mismatch()),
                Err(error) => {
                    return Err(error).with_context(|| format!("open '{}'", path.display()));
                }
            };
            let held = file.metadata()?;
            if !held.is_file() {
                return Ok(mismatch());
            }
            #[cfg(unix)]
            let (held_dev, held_ino) = {
                use std::os::unix::fs::MetadataExt;
                (held.dev(), held.ino())
            };
            #[cfg(not(unix))]
            let (held_dev, held_ino) = (0u64, 0u64);
            let physical = match std::fs::canonicalize(&path) {
                Ok(physical) => physical,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    return Ok(mismatch());
                }
                Err(error) if topology_error(&error) => return Ok(mismatch()),
                Err(error) => {
                    return Err(error).with_context(|| format!("realpath '{}'", path.display()));
                }
            };
            if held.len() > max_bytes {
                return Ok(mismatch());
            }
            let mut bytes = Vec::with_capacity(held.len() as usize);
            if let Err(error) = file.read_to_end(&mut bytes) {
                if error.kind() == std::io::ErrorKind::UnexpectedEof {
                    return Ok(mismatch());
                }
                return Err(error).with_context(|| format!("read '{}'", path.display()));
            }
            let current = match std::fs::symlink_metadata(&physical) {
                Ok(meta) => meta,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    return Ok(mismatch());
                }
                Err(error) => {
                    return Err(error).with_context(|| format!("lstat '{}'", physical.display()));
                }
            };
            if !current.is_file() {
                return Ok(mismatch());
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                if current.dev() != held_dev || current.ino() != held_ino {
                    return Ok(mismatch());
                }
            }
            Ok(json!({
                "kind": "ok",
                "physical": physical.to_string_lossy(),
                "bytes_base64": STANDARD.encode(&bytes),
            }))
        })
        .await
    }

    /// Verified-read several absolute host paths in one call.
    ///
    /// Each entry uses the same open/fstat/realpath/recheck discipline as
    /// `assisted_commit_verified_read`; the first hard error aborts the batch.
    pub(crate) async fn assisted_commit_verified_read_many(
        &self,
        paths: Vec<GitPath>,
        max_bytes: u64,
    ) -> Result<Value> {
        anyhow::ensure!(
            max_bytes > 0 && max_bytes <= MAX_READ_BYTES,
            "invalid read limit"
        );
        let mut results = Vec::with_capacity(paths.len());
        for path in paths {
            results.push(self.assisted_commit_verified_read(path, max_bytes).await?);
        }
        Ok(json!({ "results": results }))
    }

    /// Create an owned temporary workspace directory and return its identity.
    pub(crate) async fn assisted_commit_workspace_create(&self) -> Result<Value> {
        cancellation::blocking(|| {
            let base = std::env::temp_dir();
            for _ in 0..100 {
                let candidate =
                    base.join(format!("desktop-assisted-commit-{}", uuid::Uuid::new_v4()));
                match std::fs::create_dir(&candidate) {
                    Ok(()) => {
                        let meta = std::fs::symlink_metadata(&candidate)?;
                        return Ok(json!({
                            "kind": "ok",
                            "path": candidate.to_string_lossy(),
                            "stat": stat_json(&meta),
                        }));
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                    Err(error) => {
                        return Err(error).with_context(|| format!("mkdtemp '{}'", base.display()));
                    }
                }
            }
            anyhow::bail!("could not create an assisted-commit workspace")
        })
        .await
    }

    /// Remove an owned workspace directory after proving its recorded identity.
    pub(crate) async fn assisted_commit_workspace_remove(
        &self,
        path: GitPath,
        dev: u64,
        ino: u64,
    ) -> Result<Value> {
        let path = path_arg(path)?;
        cancellation::blocking(move || {
            let meta = match std::fs::symlink_metadata(&path) {
                Ok(meta) => meta,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    return Ok(json!({"kind":"ok"}));
                }
                Err(error) => {
                    return Err(error).with_context(|| format!("lstat '{}'", path.display()));
                }
            };
            #[cfg(unix)]
            let matches = {
                use std::os::unix::fs::MetadataExt;
                meta.is_dir() && meta.dev() == dev && meta.ino() == ino
            };
            #[cfg(not(unix))]
            let matches = meta.is_dir();
            if !matches {
                return Ok(invalid(
                    "Private snapshot directory ownership cannot be verified",
                ));
            }
            std::fs::remove_dir_all(&path).with_context(|| format!("rm '{}'", path.display()))?;
            Ok(json!({"kind":"ok"}))
        })
        .await
    }

    /// Rename an absolute host path onto another absolute host path.
    pub(crate) async fn assisted_commit_rename(&self, from: GitPath, to: GitPath) -> Result<Value> {
        let from = path_arg(from)?;
        let to = path_arg(to)?;
        cancellation::blocking(move || {
            std::fs::rename(&from, &to)
                .with_context(|| format!("rename '{}' -> '{}'", from.display(), to.display()))?;
            Ok(json!({"kind":"ok"}))
        })
        .await
    }

    /// Remove a single non-directory host path.
    pub(crate) async fn assisted_commit_unlink(&self, path: GitPath) -> Result<Value> {
        let path = path_arg(path)?;
        cancellation::blocking(move || match std::fs::remove_file(&path) {
            Ok(()) => Ok(json!({"kind":"ok"})),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(missing()),
            Err(error) => Err(error).with_context(|| format!("unlink '{}'", path.display())),
        })
        .await
    }

    /// Capture one selected repository file's identity and contents atomically:
    /// verify ancestors, stat, read, then re-stat to prove nothing changed.
    pub(crate) async fn assisted_commit_selected_file_state(&self, path: GitPath) -> Result<Value> {
        let relative = directory_path(path)?;
        let repository = self.path.clone();
        cancellation::blocking(move || {
            let unsafe_selection = |message: &str| json!({"kind":"unsafe","message":message});
            let changed_selection = |message: &str| json!({"kind":"changed","message":message});
            let mut parts = relative
                .components()
                .map(|component| component.as_os_str().to_string_lossy().into_owned())
                .collect::<Vec<_>>();
            let bytes_path = relative.as_os_str().as_encoded_bytes();
            if parts.is_empty()
                || relative.is_absolute()
                || bytes_path.contains(&0)
                || (cfg!(windows) && bytes_path.contains(&b'\\'))
                || parts.iter().any(|part| {
                    part.is_empty()
                        || part == "."
                        || part == ".."
                        || part.eq_ignore_ascii_case(".git")
                })
            {
                return Ok(unsafe_selection("Unsafe repository-relative selected path"));
            }
            let mut parent = repository.clone();
            for part in parts.iter().take(parts.len() - 1) {
                parent.push(part);
                match std::fs::symlink_metadata(&parent) {
                    Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => {}
                    Ok(_) => {
                        return Ok(unsafe_selection(
                            "Selected path has a non-directory or symlink ancestor",
                        ));
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        return Ok(json!({"kind":"missing"}));
                    }
                    Err(error) => {
                        return Err(error).with_context(|| format!("lstat '{}'", parent.display()));
                    }
                }
            }
            let absolute = repository.join(&relative);
            let before = match std::fs::symlink_metadata(&absolute) {
                Ok(meta) => meta,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    return Ok(json!({"kind":"missing"}));
                }
                Err(error) => {
                    return Err(error).with_context(|| format!("lstat '{}'", absolute.display()));
                }
            };
            #[cfg(unix)]
            let (before_dev, before_ino) = {
                use std::os::unix::fs::MetadataExt;
                (before.dev(), before.ino())
            };
            #[cfg(not(unix))]
            let (before_dev, before_ino) = (0u64, 0u64);
            #[cfg(unix)]
            let exec_mode = {
                use std::os::unix::fs::MetadataExt;
                before.mode() & 0o111
            };
            #[cfg(not(unix))]
            let exec_mode = 0o111;
            if before.is_dir() {
                return Ok(json!({
                    "kind": "directory",
                    "mode": exec_mode,
                }));
            }
            let is_symlink = before.file_type().is_symlink();
            if !before.is_file() && !is_symlink {
                return Ok(unsafe_selection(
                    "Selected path is not a regular file or symlink",
                ));
            }
            let bytes = if is_symlink {
                match std::fs::read_link(&absolute) {
                    Ok(target) => target.as_os_str().as_encoded_bytes().to_vec(),
                    Err(error) => {
                        return Err(error)
                            .with_context(|| format!("readlink '{}'", absolute.display()));
                    }
                }
            } else {
                match read_bounded(&absolute, MAX_READ_BYTES) {
                    Ok(bytes) => bytes,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        return Ok(json!({"kind":"missing"}));
                    }
                    Err(error) if topology_error(&error) => {
                        return Ok(changed_selection("Selected path layout changed"));
                    }
                    Err(error) => {
                        return Err(error)
                            .with_context(|| format!("read '{}'", absolute.display()));
                    }
                }
            };
            let after = match std::fs::symlink_metadata(&absolute) {
                Ok(meta) => meta,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    return Ok(json!({"kind":"missing"}));
                }
                Err(error) => {
                    return Err(error).with_context(|| format!("lstat '{}'", absolute.display()));
                }
            };
            #[cfg(unix)]
            let identity_same = {
                use std::os::unix::fs::MetadataExt;
                after.dev() == before_dev
                    && after.ino() == before_ino
                    && after.mode() == before.mode()
                    && after.size() == before.size()
                    && after.mtime() == before.mtime()
                    && after.mtime_nsec() == before.mtime_nsec()
                    && after.ctime() == before.ctime()
                    && after.ctime_nsec() == before.ctime_nsec()
            };
            #[cfg(not(unix))]
            let identity_same = true;
            if !identity_same {
                return Ok(changed_selection(
                    "Selected file changed while being captured",
                ));
            }
            let _ = parts.pop();
            #[cfg(unix)]
            let (mtime_ms, ctime_ms) = {
                use std::os::unix::fs::MetadataExt;
                (
                    (before.mtime() * 1000 + before.mtime_nsec() / 1_000_000) as f64,
                    (before.ctime() * 1000 + before.ctime_nsec() / 1_000_000) as f64,
                )
            };
            #[cfg(not(unix))]
            let (mtime_ms, ctime_ms) = (0.0, 0.0);
            Ok(json!({
                "kind": if is_symlink { "symlink" } else { "file" },
                "mode": exec_mode,
                "bytes_base64": STANDARD.encode(&bytes),
                "dev": before_dev,
                "ino": before_ino,
                "mtime_ms": mtime_ms,
                "ctime_ms": ctime_ms,
            }))
        })
        .await
    }

    /// List directory entry names for routing verification. Bounded.
    pub(crate) async fn assisted_commit_read_dir(&self, path: GitPath) -> Result<Value> {
        let path = path_arg(path)?;
        cancellation::blocking(move || {
            let read = match std::fs::read_dir(&path) {
                Ok(read) => read,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    return Ok(missing());
                }
                Err(error) if topology_error(&error) => {
                    return Ok(invalid("Path has a non-directory or symlink-loop ancestor"));
                }
                Err(error) => {
                    return Err(error).with_context(|| format!("readdir '{}'", path.display()));
                }
            };
            let mut entries = Vec::new();
            for entry in read {
                let entry = entry.with_context(|| format!("readdir '{}'", path.display()))?;
                let name = entry.file_name();
                let name = name.to_string_lossy();
                if name.len() > 4096 || name.contains('\0') {
                    return Ok(invalid("Directory entry name is unsafe"));
                }
                entries.push(name.into_owned());
                if entries.len() > 100_000 {
                    return Ok(invalid("Directory exceeds the entry limit"));
                }
            }
            entries.sort();
            Ok(json!({"kind":"ok", "entries":entries}))
        })
        .await
    }

    /// Verify that every absolute parent path is a real directory. Missing
    /// entries are tolerated, matching the renderer's push-entry contract.
    pub(crate) async fn assisted_commit_push_parents_verify(
        &self,
        paths: Vec<GitPath>,
    ) -> Result<Value> {
        let paths = paths
            .into_iter()
            .map(path_arg)
            .collect::<Result<Vec<_>>>()?;
        anyhow::ensure!(paths.len() <= 4096, "too many parent paths");
        cancellation::blocking(move || {
            for path in &paths {
                match std::fs::symlink_metadata(path) {
                    Ok(meta) => {
                        if !meta.is_dir() || meta.file_type().is_symlink() {
                            return Ok(json!({
                                "kind":"unsafe",
                                "path":path.to_string_lossy(),
                            }));
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => {
                        return Err(error).with_context(|| format!("lstat '{}'", path.display()));
                    }
                }
            }
            Ok(json!({"kind":"ok"}))
        })
        .await
    }

    /// Re-verify selected repository files against snapshot-captured
    /// expectations without reading contents.
    pub(crate) async fn assisted_commit_selected_files_verify(
        &self,
        files: Vec<SelectedFileExpectation>,
    ) -> Result<Value> {
        let repository = self.path.clone();
        anyhow::ensure!(files.len() <= 100_000, "too many selected files");
        for file in &files {
            directory_path(file.path.clone())?;
        }
        let files = files
            .into_iter()
            .map(|file| {
                Ok(SelectedFileExpectationPath {
                    path: directory_path(file.path)?,
                    expected: file.expected,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        cancellation::blocking(move || {
            for file in &files {
                let relative = &file.path;
                let mut parts = relative
                    .components()
                    .map(|component| component.as_os_str().to_string_lossy().into_owned())
                    .collect::<Vec<_>>();
                let bytes_path = relative.as_os_str().as_encoded_bytes();
                if parts.is_empty()
                    || relative.is_absolute()
                    || bytes_path.contains(&0)
                    || (cfg!(windows) && bytes_path.contains(&b'\\'))
                    || parts.iter().any(|part| {
                        part.is_empty()
                            || part == "."
                            || part == ".."
                            || part.eq_ignore_ascii_case(".git")
                    })
                {
                    return Ok(json!({
                        "kind":"unsafe",
                        "path":relative.to_string_lossy(),
                    }));
                }
                let absolute = repository.join(&relative);
                let current = match std::fs::symlink_metadata(&absolute) {
                    Ok(meta) => meta,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        if file.expected.kind == "missing" {
                            continue;
                        }
                        return Ok(json!({
                            "kind":"mismatch",
                            "path":relative.to_string_lossy(),
                        }));
                    }
                    Err(error) => {
                        return Err(error)
                            .with_context(|| format!("lstat '{}'", absolute.display()));
                    }
                };
                #[cfg(unix)]
                let (dev, ino, exec_mode, mtime_ms, ctime_ms) = {
                    use std::os::unix::fs::MetadataExt;
                    (
                        current.dev() as f64,
                        current.ino() as f64,
                        current.mode() & 0o111,
                        (current.mtime() * 1000 + current.mtime_nsec() / 1_000_000) as f64,
                        (current.ctime() * 1000 + current.ctime_nsec() / 1_000_000) as f64,
                    )
                };
                #[cfg(not(unix))]
                let (dev, ino, exec_mode, mtime_ms, ctime_ms) = (0.0, 0.0, 0o111, 0.0, 0.0);
                let _ = &mut parts;
                let matches = match file.expected.kind.as_str() {
                    "missing" => false,
                    "directory" => {
                        current.is_dir()
                            && !current.file_type().is_symlink()
                            && exec_mode == file.expected.mode
                    }
                    "file" | "symlink" => {
                        let kind_matches = if file.expected.kind == "symlink" {
                            current.file_type().is_symlink()
                        } else {
                            current.is_file() && !current.file_type().is_symlink()
                        };
                        kind_matches
                            && exec_mode == file.expected.mode
                            && dev == file.expected.dev
                            && ino == file.expected.ino
                            && mtime_ms == file.expected.mtime_ms
                            && ctime_ms == file.expected.ctime_ms
                    }
                    _ => {
                        return Ok(json!({
                            "kind":"unsafe",
                            "path":relative.to_string_lossy(),
                        }));
                    }
                };
                if !matches {
                    return Ok(json!({
                        "kind":"mismatch",
                        "path":relative.to_string_lossy(),
                    }));
                }
            }
            Ok(json!({"kind":"ok"}))
        })
        .await
    }

    /// Verify that every entry under `path` is a real directory. Used for
    /// replacement-ref routing, where a file or symlink must be refused.
    /// Missing roots are tolerated; the walk is entry-budgeted.
    pub(crate) async fn assisted_commit_push_directory_scan(&self, path: GitPath) -> Result<Value> {
        let root = path_arg(path)?;
        cancellation::blocking(move || {
            let mut pending = vec![root.clone()];
            let mut inspected = 0usize;
            while let Some(path) = pending.pop() {
                cancellation::Cancellation::current().check()?;
                inspected += 1;
                if inspected > 100_000 {
                    return Ok(json!({
                        "kind":"mismatch",
                        "path":path.to_string_lossy(),
                    }));
                }
                let meta = match std::fs::symlink_metadata(&path) {
                    Ok(meta) => meta,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        continue;
                    }
                    Err(error) if topology_error(&error) => {
                        return Ok(json!({
                            "kind":"mismatch",
                            "path":path.to_string_lossy(),
                        }));
                    }
                    Err(error) => {
                        return Err(error).with_context(|| format!("lstat '{}'", path.display()));
                    }
                };
                if !meta.is_dir() || meta.file_type().is_symlink() {
                    return Ok(json!({
                        "kind":"mismatch",
                        "path":path.to_string_lossy(),
                    }));
                }
                let children = match std::fs::read_dir(&path) {
                    Ok(children) => children,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        continue;
                    }
                    Err(error) if topology_error(&error) => {
                        return Ok(json!({
                            "kind":"mismatch",
                            "path":path.to_string_lossy(),
                        }));
                    }
                    Err(error) => {
                        return Err(error).with_context(|| format!("readdir '{}'", path.display()));
                    }
                };
                for child in children {
                    inspected += 1;
                    if inspected > 100_000 {
                        return Ok(json!({
                            "kind":"mismatch",
                            "path":path.to_string_lossy(),
                        }));
                    }
                    pending.push(child?.path());
                }
            }
            Ok(json!({"kind":"ok"}))
        })
        .await
    }
}
