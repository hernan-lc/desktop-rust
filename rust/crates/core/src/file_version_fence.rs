//! Reusable host-held assisted-commit metadata and routing certifications.
//! Directories are identity-only certificates; legitimate ref/object creation
//! must not invalidate their mtime. Mutable routes are walked again on *every*
//! verification, rather than freezing the list of children seen at capture.
use std::{
    collections::{HashMap, HashSet},
    fs::{self, Metadata},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
};

use crate::{Repository, cancellation, protocol::AssistedCommitFenceMode};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};

#[derive(Debug)]
pub(crate) struct FenceMismatch(pub PathBuf);
impl std::fmt::Display for FenceMismatch {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "ASSISTED_COMMIT_FENCE_MISMATCH: {}",
            json!(self.0.to_string_lossy())
        )
    }
}
impl std::error::Error for FenceMismatch {}

#[derive(Debug, PartialEq, Eq)]
struct Version {
    dev: u64,
    ino: u64,
    mode: u64,
    // None for directories: their contents are intentionally not frozen.
    contents: Option<(u64, i128, i128)>,
}

fn version(path: &Path, meta: &Metadata) -> Result<(Version, u64)> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let _ = path;
        Ok((
            Version {
                dev: meta.dev(),
                ino: meta.ino(),
                mode: meta.mode().into(),
                contents: (!meta.is_dir()).then(|| {
                    (
                        meta.size(),
                        i128::from(meta.mtime()) * 1_000_000_000 + i128::from(meta.mtime_nsec()),
                        i128::from(meta.ctime()) * 1_000_000_000 + i128::from(meta.ctime_nsec()),
                    )
                }),
            },
            meta.nlink(),
        ))
    }
    #[cfg(windows)]
    {
        use std::os::windows::{
            fs::{MetadataExt, OpenOptionsExt},
            io::AsRawHandle,
        };
        use windows_sys::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, FILE_BASIC_INFO, FILE_FLAG_BACKUP_SEMANTICS,
            FILE_FLAG_OPEN_REPARSE_POINT, FileBasicInfo, GetFileInformationByHandle,
            GetFileInformationByHandleEx,
        };
        // Open the entry itself, not the target of a junction/symlink. Unlike
        // MetadataExt's optional identity methods this also supplies ChangeTime.
        let file = fs::OpenOptions::new()
            .access_mode(0)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        let mut basic = FILE_BASIC_INFO::default();
        // SAFETY: file owns a live handle, both buffers have the documented size.
        let ok = unsafe {
            GetFileInformationByHandle(file.as_raw_handle(), &mut info) != 0
                && GetFileInformationByHandleEx(
                    file.as_raw_handle(),
                    FileBasicInfo,
                    (&mut basic as *mut FILE_BASIC_INFO).cast(),
                    std::mem::size_of::<FILE_BASIC_INFO>() as u32,
                ) != 0
        };
        ensure!(
            ok,
            "Cannot inspect fence identity: {}",
            std::io::Error::last_os_error()
        );
        Ok((
            Version {
                dev: info.dwVolumeSerialNumber.into(),
                ino: (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
                mode: u64::from(meta.file_attributes()),
                contents: (!meta.is_dir()).then(|| {
                    (
                        (u64::from(info.nFileSizeHigh) << 32) | u64::from(info.nFileSizeLow),
                        i128::from(basic.LastWriteTime) * 100,
                        i128::from(basic.ChangeTime) * 100,
                    )
                }),
            },
            info.nNumberOfLinks.into(),
        ))
    }
    #[cfg(not(any(unix, windows)))]
    {
        let _ = (path, meta);
        anyhow::bail!("File version fencing is unsupported on this platform")
    }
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

fn optional_stat(path: &Path) -> Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(meta)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) if topology_error(&error) => Err(FenceMismatch(path.into()).into()),
        Err(error) => Err(error).with_context(|| format!("lstat '{}'", path.display())),
    }
}

fn physical_path(path: &Path) -> Result<PathBuf> {
    fs::canonicalize(path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound || topology_error(&error) {
            FenceMismatch(path.into()).into()
        } else {
            anyhow::Error::from(error).context(format!("realpath '{}'", path.display()))
        }
    })
}

#[derive(Debug, PartialEq, Eq)]
struct Certificate {
    version: Option<Version>,
    physical: Option<PathBuf>,
    target: Option<Version>,
}
fn certificate(path: &Path) -> Result<Certificate> {
    let Some(meta) = optional_stat(path)? else {
        return Ok(Certificate {
            version: None,
            physical: None,
            target: None,
        });
    };
    let physical = physical_path(path)?;
    let target = optional_stat(&physical)?
        .map(|meta| version(&physical, &meta).map(|v| v.0))
        .transpose()?;
    Ok(Certificate {
        version: Some(version(path, &meta)?.0),
        physical: Some(physical),
        target,
    })
}

struct Fence {
    repository: PathBuf,
    paths: Vec<PathBuf>,
    mode: AssistedCommitFenceMode,
    budget: u32,
    versions: Vec<(PathBuf, Certificate)>,
    mutable_files: Vec<(PathBuf, PathBuf)>,
}
impl Fence {
    fn capture(
        repository: PathBuf,
        paths: Vec<String>,
        mode: AssistedCommitFenceMode,
        budget: u32,
    ) -> Result<Self> {
        ensure!(paths.len() <= 65536, "Too many fence paths");
        ensure!(budget > 0 && budget <= 1_000_000, "Invalid fence budget");
        let mut seen = HashSet::new();
        let paths: Vec<PathBuf> = paths
            .into_iter()
            .map(|path| {
                ensure!(
                    !path.contains('\0') && path.len() <= 65536,
                    "Invalid fence path"
                );
                let path = PathBuf::from(path);
                ensure!(path.is_absolute(), "Fence paths must be absolute");
                Ok(path)
            })
            .collect::<Result<Vec<_>>>()?
            .into_iter()
            .filter(|path| seen.insert(path.clone()))
            .collect();
        let version_paths: Vec<PathBuf> = match mode {
            AssistedCommitFenceMode::Versions => paths.clone(),
            _ => paths
                .iter()
                .map(|p| p.parent().unwrap_or(p).to_path_buf())
                .collect(),
        };
        let versions = version_paths
            .into_iter()
            .map(|path| certificate(&path).map(|cert| (path, cert)))
            .collect::<Result<_>>()?;
        let mutable_files = if matches!(mode, AssistedCommitFenceMode::MutableFile) {
            paths
                .iter()
                .map(|path| {
                    let parent = physical_path(path.parent().unwrap_or(path))?;
                    Ok((
                        path.clone(),
                        parent.join(path.file_name().context("Fence file has no name")?),
                    ))
                })
                .collect::<Result<_>>()?
        } else {
            vec![]
        };
        let fence = Self {
            repository,
            paths,
            mode,
            budget,
            versions,
            mutable_files,
        };
        fence.verify()?;
        Ok(fence)
    }

    fn verify(&self) -> Result<()> {
        for (path, expected) in &self.versions {
            cancellation::Cancellation::current().check()?;
            if certificate(path)? != *expected {
                return Err(FenceMismatch(path.clone()).into());
            }
        }
        for (path, physical) in &self.mutable_files {
            if let Some(meta) = optional_stat(path)? {
                if !meta.is_file()
                    || meta.file_type().is_symlink()
                    || version(path, &meta)?.1 != 1
                    || physical_path(path)? != *physical
                {
                    return Err(FenceMismatch(path.clone()).into());
                }
            }
        }
        if matches!(
            self.mode,
            AssistedCommitFenceMode::MutableTree | AssistedCommitFenceMode::ObjectTree
        ) {
            let allow_hard_links = matches!(self.mode, AssistedCommitFenceMode::ObjectTree);
            let budget = if allow_hard_links {
                self.budget.min(4096)
            } else {
                self.budget
            };
            let mut pending = self.paths.clone();
            let mut inspected = pending.len();
            while let Some(path) = pending.pop() {
                cancellation::Cancellation::current().check()?;
                if inspected > budget as usize {
                    return Err(FenceMismatch(path).into());
                }
                let Some(meta) = optional_stat(&path)? else {
                    continue;
                };
                if meta.file_type().is_symlink()
                    || (!meta.is_dir()
                        && (!meta.is_file()
                            || (!allow_hard_links && version(&path, &meta)?.1 != 1)))
                {
                    return Err(FenceMismatch(path).into());
                }
                if meta.is_dir() {
                    // read_dir is streamed; stop before allocating an unbounded
                    // list of names in a large object directory.
                    let children = match fs::read_dir(&path) {
                        Ok(children) => children,
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                        Err(error) if topology_error(&error) => {
                            return Err(FenceMismatch(path).into());
                        }
                        Err(error) => return Err(error.into()),
                    };
                    for child in children {
                        inspected += 1;
                        if inspected > budget as usize {
                            return Err(FenceMismatch(path).into());
                        }
                        pending.push(child?.path());
                    }
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use AssistedCommitFenceMode::*;

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("desktop-fence-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
        fn capture(
            &self,
            paths: &[&str],
            mode: AssistedCommitFenceMode,
            budget: u32,
        ) -> Result<Fence> {
            Fence::capture(
                self.0.clone(),
                paths
                    .iter()
                    .map(|p| self.0.join(p).to_str().unwrap().into())
                    .collect(),
                mode,
                budget,
            )
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn versions_are_reusable_and_detect_write_and_delete() {
        let f = Fixture::new();
        fs::write(f.0.join("file"), "before").unwrap();
        let fence = f.capture(&["file"], Versions, 100).unwrap();
        fence.verify().unwrap();
        fence.verify().unwrap();
        // Change only mtime (same identity, contents and length).
        let file = fs::OpenOptions::new()
            .write(true)
            .open(f.0.join("file"))
            .unwrap();
        file.set_times(fs::FileTimes::new().set_modified(std::time::UNIX_EPOCH))
            .unwrap();
        assert!(fence.verify().unwrap_err().is::<FenceMismatch>());
        let fence = f.capture(&["file"], Versions, 100).unwrap();
        fs::remove_file(f.0.join("file")).unwrap();
        assert!(fence.verify().unwrap_err().is::<FenceMismatch>());
        let missing = f.capture(&["missing"], Versions, 100).unwrap();
        missing.verify().unwrap();
        fs::write(f.0.join("missing"), "new").unwrap();
        assert!(missing.verify().is_err());
    }

    #[test]
    fn directory_contents_are_not_versioned() {
        let f = Fixture::new();
        fs::create_dir(f.0.join("dir")).unwrap();
        let fence = f.capture(&["dir"], Versions, 100).unwrap();
        fs::write(f.0.join("dir/new"), "content").unwrap();
        fence.verify().unwrap();
    }

    #[test]
    fn mutable_file_allows_replacement_and_deletion_but_not_hardlinks() {
        let f = Fixture::new();
        fs::write(f.0.join("file"), "before").unwrap();
        let fence = f.capture(&["file"], MutableFile, 100).unwrap();
        fs::remove_file(f.0.join("file")).unwrap();
        fence.verify().unwrap();
        fs::write(f.0.join("file"), "after").unwrap();
        fence.verify().unwrap();
        fs::hard_link(f.0.join("file"), f.0.join("link")).unwrap();
        assert!(fence.verify().unwrap_err().is::<FenceMismatch>());
        assert!(f.capture(&["file"], MutableFile, 100).is_err());
    }

    #[test]
    fn mutable_tree_walks_new_entries_and_object_tree_allows_hardlinks() {
        let f = Fixture::new();
        let tree = f.capture(&["tree"], MutableTree, 100).unwrap();
        fs::create_dir_all(f.0.join("tree/child")).unwrap();
        fs::write(f.0.join("tree/child/file"), "data").unwrap();
        tree.verify().unwrap();
        fs::hard_link(f.0.join("tree/child/file"), f.0.join("tree/link")).unwrap();
        assert!(tree.verify().unwrap_err().is::<FenceMismatch>());
        f.capture(&["tree"], ObjectTree, 100)
            .unwrap()
            .verify()
            .unwrap();
    }

    #[test]
    fn budgets_are_checked_on_capture_and_on_repeated_verify() {
        let f = Fixture::new();
        fs::create_dir(f.0.join("tree")).unwrap();
        let fence = f.capture(&["tree"], ObjectTree, 2).unwrap();
        fs::write(f.0.join("tree/a"), "a").unwrap();
        fence.verify().unwrap();
        fs::write(f.0.join("tree/b"), "b").unwrap();
        assert!(fence.verify().unwrap_err().is::<FenceMismatch>());
        assert!(f.capture(&["tree"], MutableTree, 2).is_err());
        assert!(f.capture(&["tree"], Versions, 0).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn symlink_swaps_and_realpath_changes_are_detected() {
        use std::os::unix::fs::symlink;
        let f = Fixture::new();
        fs::create_dir(f.0.join("a")).unwrap();
        fs::create_dir(f.0.join("b")).unwrap();
        fs::write(f.0.join("a/file"), "data").unwrap();
        fs::hard_link(f.0.join("a/file"), f.0.join("b/file")).unwrap();
        symlink("a", f.0.join("route")).unwrap();
        let fence = f.capture(&["route/file"], Versions, 100).unwrap();
        fs::remove_file(f.0.join("route")).unwrap();
        symlink("b", f.0.join("route")).unwrap();
        assert!(fence.verify().unwrap_err().is::<FenceMismatch>());
        fs::create_dir(f.0.join("tree")).unwrap();
        let fence = f.capture(&["tree"], MutableTree, 100).unwrap();
        symlink("../a", f.0.join("tree/link")).unwrap();
        assert!(fence.verify().unwrap_err().is::<FenceMismatch>());
        assert!(f.capture(&["tree"], ObjectTree, 100).is_err());
    }

    #[tokio::test]
    async fn registry_is_repository_bound_reusable_and_releasable() {
        let f = Fixture::new();
        let other = Fixture::new();
        for path in [&f.0, &other.0] {
            assert!(
                std::process::Command::new("git")
                    .arg("-C")
                    .arg(path)
                    .args(["init", "-q"])
                    .status()
                    .unwrap()
                    .success()
            );
        }
        let repo = Repository::open(&f.0).await.unwrap();
        let other_repo = Repository::open(&other.0).await.unwrap();
        let captured = repo
            .assisted_commit_fence_capture(
                vec![f.0.join("file").to_str().unwrap().into()],
                Versions,
                100,
            )
            .await
            .unwrap();
        let id = captured["fence_id"].as_str().unwrap().to_owned();
        assert!(
            repo.assisted_commit_fence_verify(id.clone()).await.unwrap()["mismatched_path"]
                .is_null()
        );
        assert!(
            other_repo
                .assisted_commit_fence_verify(id.clone())
                .await
                .is_err()
        );
        assert!(other_repo.assisted_commit_fence_release(&id).is_err());
        fs::write(f.0.join("file"), "drift").unwrap();
        assert!(
            !repo.assisted_commit_fence_verify(id.clone()).await.unwrap()["mismatched_path"]
                .is_null()
        );
        assert!(
            !repo.assisted_commit_fence_verify(id.clone()).await.unwrap()["mismatched_path"]
                .is_null()
        );
        repo.assisted_commit_fence_release(&id).unwrap();
        repo.assisted_commit_fence_release(&id).unwrap();
        assert!(repo.assisted_commit_fence_verify(id).await.is_err());
    }
}

fn fences() -> &'static Mutex<HashMap<String, Arc<Fence>>> {
    static FENCES: OnceLock<Mutex<HashMap<String, Arc<Fence>>>> = OnceLock::new();
    FENCES.get_or_init(|| Mutex::new(HashMap::new()))
}

impl Repository {
    /// A mutation precondition, deliberately synchronous so no await separates
    /// the final metadata check from command spawn. Hold Arc references while
    /// verifying so a concurrent release cannot turn a check into a no-op.
    pub(crate) fn verify_assisted_commit_fences(&self, ids: &[String]) -> Result<()> {
        ensure!(ids.len() <= 65536, "Too many fence preconditions");
        let certificates = {
            let entries = fences().lock().unwrap_or_else(|e| e.into_inner());
            ids.iter()
                .map(|id| {
                    let fence = entries.get(id).context("Unknown or released fence")?;
                    ensure!(
                        fence.repository == self.path,
                        "Fence belongs to another repository"
                    );
                    Ok(Arc::clone(fence))
                })
                .collect::<Result<Vec<_>>>()?
        };
        for fence in certificates {
            fence.verify()?;
        }
        Ok(())
    }

    pub(crate) async fn assisted_commit_fence_capture(
        &self,
        paths: Vec<String>,
        mode: AssistedCommitFenceMode,
        budget: u32,
    ) -> Result<Value> {
        let repository = self.path.clone();
        cancellation::blocking(move || {
            let fence = Fence::capture(repository, paths, mode, budget)?;
            let id = uuid::Uuid::new_v4().to_string();
            fences()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(id.clone(), Arc::new(fence));
            Ok(json!({"fence_id": id}))
        })
        .await
    }

    /// Verify several fences in one call, returning the first mismatched path.
    /// Used by renderer verification windows where each round trip is costly.
    pub(crate) async fn assisted_commit_fence_verify_many(
        &self,
        fence_ids: Vec<String>,
    ) -> Result<Value> {
        let repository = self.path.clone();
        cancellation::blocking(move || {
            ensure!(fence_ids.len() <= 65536, "Too many fence preconditions");
            let certificates = {
                let entries = fences().lock().unwrap_or_else(|e| e.into_inner());
                fence_ids
                    .iter()
                    .map(|id| {
                        let fence = entries.get(id).context("Unknown or released fence")?;
                        ensure!(
                            fence.repository == repository,
                            "Fence belongs to another repository"
                        );
                        Ok(Arc::clone(fence))
                    })
                    .collect::<Result<Vec<_>>>()?
            };
            for fence in certificates {
                if let Err(error) = fence.verify() {
                    return match error.downcast_ref::<FenceMismatch>() {
                        Some(mismatch) => {
                            Ok(json!({"mismatched_path": mismatch.0.to_string_lossy()}))
                        }
                        None => Err(error),
                    };
                }
            }
            Ok(json!({"mismatched_path": null}))
        })
        .await
    }

    pub(crate) async fn assisted_commit_fence_verify(&self, fence_id: String) -> Result<Value> {
        let repository = self.path.clone();
        cancellation::blocking(move || {
            let fence = fences()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&fence_id)
                .cloned()
                .context("Unknown or released fence")?;
            ensure!(
                fence.repository == repository,
                "Fence belongs to another repository"
            );
            match fence.verify() {
                Ok(()) => Ok(json!({"mismatched_path": null})),
                Err(error) => match error.downcast_ref::<FenceMismatch>() {
                    Some(mismatch) => Ok(json!({"mismatched_path": mismatch.0.to_string_lossy()})),
                    None => Err(error),
                },
            }
        })
        .await
    }

    pub(crate) fn assisted_commit_fence_release(&self, fence_id: &str) -> Result<Value> {
        let mut entries = fences().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(fence) = entries.get(fence_id) {
            ensure!(
                fence.repository == self.path,
                "Fence belongs to another repository"
            );
            entries.remove(fence_id);
        }
        Ok(json!({}))
    }
}
