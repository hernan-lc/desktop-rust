//! Host-side owned file locks for assisted-commit transactions.
//!
//! The renderer used to drive `O_CREAT|O_EXCL` lock files through generic file
//! handles. These operations pin the created inode instead: the descriptor and
//! its `(dev, ino)` identity stay in this registry keyed by a lock id, and
//! staged writes, release, and installation all re-certify that identity so a
//! replaced lock is never unlinked or installed by mistake.

use std::collections::HashMap;
use std::fs::File;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};

use crate::Repository;
use crate::cancellation;
use crate::protocol::AssistedCommitInstallPreState;

/// A pinned lock file. `file` is `None` once the descriptor is closed; the
/// entry stays registered until a full release or a successful install so
/// consumed markers and cleanup ordering survive across operations.
struct LockEntry {
    path: PathBuf,
    dev: u64,
    ino: u64,
    file: Mutex<Option<File>>,
    consumed: AtomicBool,
}

fn locks() -> &'static Mutex<HashMap<u64, Arc<LockEntry>>> {
    static LOCKS: OnceLock<Mutex<HashMap<u64, Arc<LockEntry>>>> = OnceLock::new();
    LOCKS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lock_entry(lock_id: u64) -> Result<Arc<LockEntry>> {
    locks()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&lock_id)
        .cloned()
        .ok_or_else(|| anyhow::anyhow!("EBADF: bad lock descriptor, stat '{lock_id}'"))
}

fn forget(entry: &Arc<LockEntry>, lock_id: u64) {
    if Arc::strong_count(entry) >= 2 {
        locks()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&lock_id);
    }
}

/// Stable file identity: `(dev, ino)` on unix, the platform equivalents of
/// `(volume, file index)` on Windows. Never synthesizes a zero inode.
#[cfg(windows)]
fn windows_file_identity(
    handle: windows_sys::Win32::Foundation::HANDLE,
) -> std::io::Result<(u64, u64)> {
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
    };

    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    if unsafe { GetFileInformationByHandle(handle, &mut info) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok((
        info.dwVolumeSerialNumber as u64,
        ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64,
    ))
}

#[cfg(unix)]
fn file_identity(_file: &File, meta: &std::fs::Metadata) -> Result<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    Ok((meta.dev(), meta.ino()))
}

#[cfg(windows)]
fn file_identity(file: &File, _meta: &std::fs::Metadata) -> Result<(u64, u64)> {
    use std::os::windows::io::AsRawHandle;
    Ok(windows_file_identity(file.as_raw_handle() as _)?)
}

#[cfg(not(any(unix, windows)))]
fn file_identity(_file: &File, meta: &std::fs::Metadata) -> Result<(u64, u64)> {
    let _ = meta;
    Ok((0, 0))
}

#[cfg(unix)]
fn identity_at_path(_path: &std::path::Path, meta: &std::fs::Metadata) -> Result<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    Ok((meta.dev(), meta.ino()))
}

#[cfg(windows)]
fn identity_at_path(path: &std::path::Path, _meta: &std::fs::Metadata) -> Result<(u64, u64)> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
        OPEN_EXISTING,
    };

    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            OPEN_EXISTING,
            0,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(std::io::Error::last_os_error().into());
    }
    let identity = windows_file_identity(handle);
    unsafe {
        CloseHandle(handle);
    }
    Ok(identity?)
}

#[cfg(not(any(unix, windows)))]
fn identity_at_path(_path: &std::path::Path, meta: &std::fs::Metadata) -> Result<(u64, u64)> {
    let _ = meta;
    Ok((0, 0))
}

fn file_mode(meta: &std::fs::Metadata) -> u32 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        meta.mode()
    }
    #[cfg(not(unix))]
    {
        if meta.permissions().readonly() {
            0o444
        } else {
            0o666
        }
    }
}

/// Node-style error codes so the renderer can keep branching on `EEXIST` and
/// friends through the typed backend error path.
fn io_error(error: &std::io::Error, context: &str) -> anyhow::Error {
    use std::io::ErrorKind as K;
    let code = match error.kind() {
        K::NotFound => "ENOENT",
        K::PermissionDenied => "EACCES",
        K::AlreadyExists => "EEXIST",
        K::NotADirectory => "ENOTDIR",
        K::IsADirectory => "EISDIR",
        K::DirectoryNotEmpty => "ENOTEMPTY",
        K::InvalidInput => "EINVAL",
        K::CrossesDevices => "EXDEV",
        K::ReadOnlyFilesystem => "EROFS",
        K::StorageFull => "ENOSPC",
        K::TimedOut => "ETIMEDOUT",
        K::Interrupted => "EINTR",
        _ => "EIO",
    };
    anyhow::anyhow!("{code}: {error}, {context}")
}

fn validate_lock_path(path: &str) -> Result<PathBuf> {
    anyhow::ensure!(
        !path.is_empty() && path.len() <= 65536 && !path.contains('\0'),
        "Invalid owned lock path"
    );
    let path = PathBuf::from(path);
    anyhow::ensure!(path.is_absolute(), "Owned lock path must be absolute");
    Ok(path)
}

fn timestamp(milliseconds: f64, what: &str) -> Result<std::time::SystemTime> {
    anyhow::ensure!(
        milliseconds.is_finite() && (0.0..=253_402_300_799_000.0).contains(&milliseconds),
        "`{what}` must be a finite non-negative number of milliseconds"
    );
    Ok(UNIX_EPOCH + Duration::from_secs_f64(milliseconds / 1000.0))
}

impl Repository {
    /// Exclusively create the lock file, pin its identity, and keep the
    /// descriptor in the registry. `mode` applies to unix creation only.
    pub(crate) async fn assisted_commit_lock_acquire(
        &self,
        path: &str,
        mode: Option<u32>,
        create_parent: bool,
    ) -> Result<Value> {
        cancellation::Cancellation::current().check()?;
        let path = validate_lock_path(path)?;
        let target = path.clone();
        let (file, meta) = cancellation::blocking(move || {
            if create_parent && let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| io_error(&e, &format!("mkdir '{}'", parent.display())))?;
            }
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            if let Some(mode) = mode {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(mode);
            }
            let file = options
                .open(&target)
                .map_err(|e| io_error(&e, &format!("open '{}'", target.display())))?;
            // A failure between creation and identity observation must not
            // leave an orphaned lock file; mirror the legacy unwind.
            let meta = match file.metadata() {
                Ok(meta) => meta,
                Err(error) => {
                    let _ = std::fs::remove_file(&target);
                    return Err(io_error(&error, &format!("stat '{}'", target.display())));
                }
            };
            Ok((file, meta))
        })
        .await?;
        let (dev, ino) = file_identity(&file, &meta)?;
        let mode_bits = file_mode(&meta);
        static NEXT: AtomicU64 = AtomicU64::new(1);
        let lock_id = NEXT.fetch_add(1, Ordering::Relaxed);
        locks().lock().unwrap_or_else(|e| e.into_inner()).insert(
            lock_id,
            Arc::new(LockEntry {
                path,
                dev,
                ino,
                file: Mutex::new(Some(file)),
                consumed: AtomicBool::new(false),
            }),
        );
        Ok(json!({
            "lock_id": lock_id,
            "dev": dev,
            // Inode numbers can exceed 2^53; identity comparisons need the
            // exact value, so it travels as a decimal string.
            "ino": ino.to_string(),
            "mode": mode_bits,
        }))
    }

    /// Close the pinned descriptor and, unless the lock was consumed or
    /// `close_only` was requested, re-verify the path's identity and unlink it.
    /// A replaced or already-removed lock is marked consumed and reported, so
    /// a retry can distinguish an unfinished cleanup from a bad lock.
    pub(crate) async fn assisted_commit_lock_release(
        &self,
        lock_id: u64,
        close_only: bool,
    ) -> Result<Value> {
        cancellation::Cancellation::current().check()?;
        let entry = lock_entry(lock_id)?;
        cancellation::blocking(move || {
            // Closing first matches the legacy release order; a filesystem
            // failure below then still leaves the descriptor released.
            entry.file.lock().unwrap_or_else(|e| e.into_inner()).take();
            if close_only {
                return Ok(Value::Null);
            }
            if entry.consumed.load(Ordering::SeqCst) {
                forget(&entry, lock_id);
                return Ok(Value::Null);
            }
            let outcome = (|| match std::fs::symlink_metadata(&entry.path) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    entry.consumed.store(true, Ordering::SeqCst);
                    Err(io_error(
                        &error,
                        &format!("lstat '{}'", entry.path.display()),
                    ))
                }
                Err(error) => Err(io_error(
                    &error,
                    &format!("lstat '{}'", entry.path.display()),
                )),
                Ok(meta) => {
                    if identity_at_path(&entry.path, &meta)? != (entry.dev, entry.ino) {
                        entry.consumed.store(true, Ordering::SeqCst);
                        anyhow::bail!("Owned file lock was replaced: {}", entry.path.display());
                    }
                    std::fs::remove_file(&entry.path)
                        .map_err(|e| io_error(&e, &format!("unlink '{}'", entry.path.display())))?;
                    entry.consumed.store(true, Ordering::SeqCst);
                    Ok(())
                }
            })();
            forget(&entry, lock_id);
            outcome?;
            Ok(Value::Null)
        })
        .await
    }

    /// Mark a lock consumed. A closed, consumed entry leaves the registry, so
    /// an installed or released lock cannot later unlink a path that was
    /// recreated under the same name.
    pub(crate) async fn assisted_commit_lock_consume(&self, lock_id: u64) -> Result<Value> {
        cancellation::Cancellation::current().check()?;
        let entry = lock_entry(lock_id)?;
        cancellation::blocking(move || {
            entry.consumed.store(true, Ordering::SeqCst);
            if entry
                .file
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_none()
            {
                forget(&entry, lock_id);
            }
            Ok(Value::Null)
        })
        .await
    }

    /// Apply staged lock mutations on the pinned descriptor: write, chmod,
    /// atime/mtime and sync, in that order.
    pub(crate) async fn assisted_commit_lock_write(
        &self,
        lock_id: u64,
        data_base64: Option<String>,
        chmod: Option<u32>,
        atime_ms: Option<f64>,
        mtime_ms: Option<f64>,
        sync: bool,
    ) -> Result<Value> {
        cancellation::Cancellation::current().check()?;
        let data = data_base64
            .map(|data| STANDARD.decode(data).context("invalid lock write data"))
            .transpose()?;
        anyhow::ensure!(
            atime_ms.is_some() == mtime_ms.is_some(),
            "lock timestamps require both atime_ms and mtime_ms"
        );
        let atime = atime_ms.map(|v| timestamp(v, "atime_ms")).transpose()?;
        let mtime = mtime_ms.map(|v| timestamp(v, "mtime_ms")).transpose()?;
        let entry = lock_entry(lock_id)?;
        cancellation::blocking(move || {
            let mut guard = entry.file.lock().unwrap_or_else(|e| e.into_inner());
            let file = guard
                .as_mut()
                .ok_or_else(|| anyhow::anyhow!("EBADF: lock descriptor is closed"))?;
            if let Some(data) = data {
                file.write_all(&data)
                    .map_err(|e| io_error(&e, &format!("write '{}'", entry.path.display())))?;
            }
            if let Some(mode) = chmod {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    file.set_permissions(std::fs::Permissions::from_mode(mode))
                        .map_err(|e| io_error(&e, &format!("chmod '{}'", entry.path.display())))?;
                }
                #[cfg(not(unix))]
                let _ = mode;
            }
            if let (Some(atime), Some(mtime)) = (atime, mtime) {
                let times = std::fs::FileTimes::new()
                    .set_accessed(atime)
                    .set_modified(mtime);
                file.set_times(times)
                    .map_err(|e| io_error(&e, &format!("utimes '{}'", entry.path.display())))?;
            }
            if sync {
                file.sync_all()
                    .map_err(|e| io_error(&e, &format!("sync '{}'", entry.path.display())))?;
            }
            Ok(Value::Null)
        })
        .await
    }

    /// Verify the lock still owns its pinned inode, check the rename target's
    /// pre-state, close the descriptor and install the lock with a rename.
    pub(crate) async fn assisted_commit_install_file(
        &self,
        lock_id: u64,
        target_path: &str,
        expected_pre_state: AssistedCommitInstallPreState,
    ) -> Result<Value> {
        cancellation::Cancellation::current().check()?;
        let target = validate_lock_path(target_path)?;
        let entry = lock_entry(lock_id)?;
        cancellation::blocking(move || {
            match std::fs::symlink_metadata(&entry.path) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    entry.consumed.store(true, Ordering::SeqCst);
                    return Err(io_error(
                        &error,
                        &format!("lstat '{}'", entry.path.display()),
                    ));
                }
                Err(error) => {
                    return Err(io_error(
                        &error,
                        &format!("lstat '{}'", entry.path.display()),
                    ));
                }
                Ok(meta) => {
                    if identity_at_path(&entry.path, &meta)? != (entry.dev, entry.ino) {
                        entry.consumed.store(true, Ordering::SeqCst);
                        bail!("Owned file lock was replaced: {}", entry.path.display());
                    }
                }
            }
            match expected_pre_state {
                AssistedCommitInstallPreState::Unchanged => {
                    std::fs::symlink_metadata(&target)
                        .map_err(|e| io_error(&e, &format!("lstat '{}'", target.display())))?;
                }
                AssistedCommitInstallPreState::Missing => {
                    match std::fs::symlink_metadata(&target) {
                        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                        Err(error) => {
                            return Err(io_error(&error, &format!("lstat '{}'", target.display())));
                        }
                        Ok(_) => {
                            bail!(
                                "EEXIST: install target already exists: {}",
                                target.display()
                            );
                        }
                    }
                }
                AssistedCommitInstallPreState::MayExist => {}
            }
            entry.file.lock().unwrap_or_else(|e| e.into_inner()).take();
            std::fs::rename(&entry.path, &target).map_err(|e| {
                io_error(
                    &e,
                    &format!(
                        "rename '{}' to '{}'",
                        entry.path.display(),
                        target.display()
                    ),
                )
            })?;
            entry.consumed.store(true, Ordering::SeqCst);
            forget(&entry, lock_id);
            Ok(Value::Null)
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            let root =
                std::env::temp_dir().join(format!("desktop-owned-lock-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&root).unwrap();
            let output = std::process::Command::new("git")
                .arg("-C")
                .arg(&root)
                .args(["init", "-q", "-b", "main"])
                .output()
                .unwrap();
            assert!(output.status.success());
            Self(root)
        }

        async fn repository(&self) -> Repository {
            Repository::open(&self.0).await.unwrap()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn message(error: anyhow::Error) -> String {
        format!("{error:#}")
    }

    #[tokio::test]
    async fn acquire_is_exclusive_and_release_unlinks() {
        let fixture = Fixture::new();
        let repository = fixture.repository().await;
        let lock = fixture.0.join("index.lock");
        let path = lock.to_string_lossy().into_owned();
        let acquired = repository
            .assisted_commit_lock_acquire(&path, Some(0o644), false)
            .await
            .unwrap();
        let lock_id = acquired["lock_id"].as_u64().unwrap();
        assert!(lock.exists());
        let expected_mode = if cfg!(windows) { 0o666 } else { 0o644 };
        assert_eq!(acquired["mode"].as_u64().unwrap() & 0o777, expected_mode);
        assert!(acquired["ino"].as_str().unwrap().parse::<u64>().unwrap() > 0);

        let conflict = repository
            .assisted_commit_lock_acquire(&path, None, false)
            .await
            .unwrap_err();
        assert!(message(conflict).starts_with("EEXIST:"));

        repository
            .assisted_commit_lock_release(lock_id, false)
            .await
            .unwrap();
        assert!(!lock.exists());
        assert!(
            repository
                .assisted_commit_lock_release(lock_id, false)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn acquire_creates_missing_parents() {
        let fixture = Fixture::new();
        let repository = fixture.repository().await;
        let lock = fixture.0.join("refs/heads/topic.lock");
        let path = lock.to_string_lossy().into_owned();
        let acquired = repository
            .assisted_commit_lock_acquire(&path, None, true)
            .await
            .unwrap();
        assert!(lock.exists());
        repository
            .assisted_commit_lock_release(acquired["lock_id"].as_u64().unwrap(), false)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn write_stages_contents_mode_and_timestamps() {
        let fixture = Fixture::new();
        let repository = fixture.repository().await;
        let lock = fixture.0.join("index.lock");
        let path = lock.to_string_lossy().into_owned();
        let acquired = repository
            .assisted_commit_lock_acquire(&path, None, false)
            .await
            .unwrap();
        let lock_id = acquired["lock_id"].as_u64().unwrap();
        repository
            .assisted_commit_lock_write(
                lock_id,
                Some(STANDARD.encode(b"index-bytes")),
                Some(0o600),
                Some(1_700_000_000_000.0),
                Some(1_700_000_000_500.0),
                true,
            )
            .await
            .unwrap();
        assert_eq!(fs::read(&lock).unwrap(), b"index-bytes");
        let meta = fs::symlink_metadata(&lock).unwrap();
        let expected_mode = if cfg!(windows) { 0o666 } else { 0o600 };
        assert_eq!(file_mode(&meta) & 0o777, expected_mode);
        let mtime_ms = meta
            .modified()
            .unwrap()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis();
        assert_eq!(mtime_ms, 1_700_000_000_500);
        repository
            .assisted_commit_lock_release(lock_id, false)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn release_refuses_to_unlink_a_replaced_lock() {
        let fixture = Fixture::new();
        let repository = fixture.repository().await;
        let lock = fixture.0.join("index.lock");
        let path = lock.to_string_lossy().into_owned();
        let acquired = repository
            .assisted_commit_lock_acquire(&path, None, false)
            .await
            .unwrap();
        let lock_id = acquired["lock_id"].as_u64().unwrap();
        fs::remove_file(&lock).unwrap();
        fs::write(&lock, b"impostor").unwrap();

        let error = repository
            .assisted_commit_lock_release(lock_id, false)
            .await
            .unwrap_err();
        assert!(message(error).contains("replaced"));
        assert_eq!(fs::read(&lock).unwrap(), b"impostor");
    }

    #[tokio::test]
    async fn release_reports_a_missing_lock() {
        let fixture = Fixture::new();
        let repository = fixture.repository().await;
        let lock = fixture.0.join("index.lock");
        let path = lock.to_string_lossy().into_owned();
        let acquired = repository
            .assisted_commit_lock_acquire(&path, None, false)
            .await
            .unwrap();
        let lock_id = acquired["lock_id"].as_u64().unwrap();
        fs::remove_file(&lock).unwrap();
        let error = repository
            .assisted_commit_lock_release(lock_id, false)
            .await
            .unwrap_err();
        assert!(message(error).starts_with("ENOENT:"));
    }

    #[tokio::test]
    async fn consume_then_release_never_unlinks() {
        let fixture = Fixture::new();
        let repository = fixture.repository().await;
        let lock = fixture.0.join("index.lock");
        let path = lock.to_string_lossy().into_owned();
        let acquired = repository
            .assisted_commit_lock_acquire(&path, None, false)
            .await
            .unwrap();
        let lock_id = acquired["lock_id"].as_u64().unwrap();
        // Simulate a rename: the path is gone but a replacement may appear.
        fs::rename(&lock, fixture.0.join("index")).unwrap();
        fs::write(&lock, b"replacement").unwrap();
        repository
            .assisted_commit_lock_consume(lock_id)
            .await
            .unwrap();
        repository
            .assisted_commit_lock_release(lock_id, false)
            .await
            .unwrap();
        assert_eq!(fs::read(&lock).unwrap(), b"replacement");
    }

    #[tokio::test]
    async fn install_renames_after_verifying_both_sides() {
        let fixture = Fixture::new();
        let repository = fixture.repository().await;
        let lock = fixture.0.join("index.lock");
        let target = fixture.0.join("index");
        fs::write(&target, b"previous").unwrap();
        let acquired = repository
            .assisted_commit_lock_acquire(&lock.to_string_lossy(), None, false)
            .await
            .unwrap();
        let lock_id = acquired["lock_id"].as_u64().unwrap();
        repository
            .assisted_commit_lock_write(
                lock_id,
                Some(STANDARD.encode(b"staged")),
                None,
                None,
                None,
                true,
            )
            .await
            .unwrap();
        repository
            .assisted_commit_install_file(
                lock_id,
                &target.to_string_lossy(),
                AssistedCommitInstallPreState::MayExist,
            )
            .await
            .unwrap();
        assert!(!lock.exists());
        assert_eq!(fs::read(&target).unwrap(), b"staged");
        // The registry forgot the entry; cleanup cannot touch anything.
        assert!(
            repository
                .assisted_commit_lock_release(lock_id, false)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn install_enforces_target_pre_state() {
        let fixture = Fixture::new();
        let repository = fixture.repository().await;
        let lock = fixture.0.join("index.lock");
        let target = fixture.0.join("index");
        fs::write(&target, b"previous").unwrap();
        let acquired = repository
            .assisted_commit_lock_acquire(&lock.to_string_lossy(), None, false)
            .await
            .unwrap();
        let lock_id = acquired["lock_id"].as_u64().unwrap();
        let error = repository
            .assisted_commit_install_file(
                lock_id,
                &target.to_string_lossy(),
                AssistedCommitInstallPreState::Missing,
            )
            .await
            .unwrap_err();
        assert!(message(error).starts_with("EEXIST:"));
        assert!(lock.exists());
        repository
            .assisted_commit_lock_release(lock_id, false)
            .await
            .unwrap();

        let acquired = repository
            .assisted_commit_lock_acquire(&lock.to_string_lossy(), None, false)
            .await
            .unwrap();
        let lock_id = acquired["lock_id"].as_u64().unwrap();
        fs::remove_file(&target).unwrap();
        let error = repository
            .assisted_commit_install_file(
                lock_id,
                &target.to_string_lossy(),
                AssistedCommitInstallPreState::Unchanged,
            )
            .await
            .unwrap_err();
        assert!(message(error).starts_with("ENOENT:"));
        repository
            .assisted_commit_install_file(
                lock_id,
                &target.to_string_lossy(),
                AssistedCommitInstallPreState::Missing,
            )
            .await
            .unwrap();
        assert!(target.exists());
    }

    #[tokio::test]
    async fn install_refuses_a_replaced_lock() {
        let fixture = Fixture::new();
        let repository = fixture.repository().await;
        let lock = fixture.0.join("index.lock");
        let target = fixture.0.join("index");
        let acquired = repository
            .assisted_commit_lock_acquire(&lock.to_string_lossy(), None, false)
            .await
            .unwrap();
        let lock_id = acquired["lock_id"].as_u64().unwrap();
        fs::remove_file(&lock).unwrap();
        fs::write(&lock, b"impostor").unwrap();
        let error = repository
            .assisted_commit_install_file(
                lock_id,
                &target.to_string_lossy(),
                AssistedCommitInstallPreState::MayExist,
            )
            .await
            .unwrap_err();
        assert!(message(error).contains("replaced"));
        assert_eq!(fs::read(&lock).unwrap(), b"impostor");
        assert!(!target.exists());
    }

    #[tokio::test]
    async fn write_and_close_only_release_keep_the_entry() {
        let fixture = Fixture::new();
        let repository = fixture.repository().await;
        let lock = fixture.0.join("config.lock");
        let acquired = repository
            .assisted_commit_lock_acquire(&lock.to_string_lossy(), None, false)
            .await
            .unwrap();
        let lock_id = acquired["lock_id"].as_u64().unwrap();
        repository
            .assisted_commit_lock_release(lock_id, true)
            .await
            .unwrap();
        assert!(lock.exists());
        let error = repository
            .assisted_commit_lock_write(lock_id, None, None, None, None, true)
            .await
            .unwrap_err();
        assert!(message(error).starts_with("EBADF:"));
        // A full release still owns the path cleanup after a close-only release.
        repository
            .assisted_commit_lock_release(lock_id, false)
            .await
            .unwrap();
        assert!(!lock.exists());
    }
}
