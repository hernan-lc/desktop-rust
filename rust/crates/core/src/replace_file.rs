use anyhow::Result;
use std::{fs, path::Path};

#[cfg(windows)]
fn verbatim_wide(path: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    const VERBATIM: &[u16] = &[92, 92, 63, 92];
    const UNC_VERBATIM: &[u16] = &[92, 92, 63, 92, 85, 78, 67, 92];
    // Verbatim paths skip Win32 separator normalization, so canonicalize
    // separators before adding the prefix. `/` cannot be a filename character.
    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .map(|unit| if unit == 47 { 92 } else { unit })
        .collect();
    let mut result = if wide.starts_with(VERBATIM) {
        wide
    } else if wide.starts_with(&[92, 92]) {
        let mut converted = UNC_VERBATIM.to_vec();
        converted.extend_from_slice(&wide[2..]);
        converted
    } else {
        let mut converted = VERBATIM.to_vec();
        converted.extend_from_slice(&wide);
        converted
    };
    result.push(0);
    result
}

#[cfg(windows)]
fn backup_path(path: &Path) -> std::path::PathBuf {
    let mut value = path.as_os_str().to_owned();
    value.push(format!(".desktop-backup-{}", uuid::Uuid::new_v4()));
    std::path::PathBuf::from(value)
}

#[cfg(windows)]
pub(crate) fn replace_file(from: &Path, to: &Path) -> Result<()> {
    use anyhow::Context as _;
    use windows_sys::Win32::{
        Foundation::{ERROR_FILE_NOT_FOUND, ERROR_PATH_NOT_FOUND},
        Storage::FileSystem::{
            DeleteFileW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
            REPLACEFILE_IGNORE_ACL_ERRORS, REPLACEFILE_IGNORE_MERGE_ERRORS,
            REPLACEFILE_WRITE_THROUGH, ReplaceFileW,
        },
    };
    let backup_path = backup_path(to);
    let source = from.to_owned();
    let from = verbatim_wide(from);
    let to = verbatim_wide(to);
    let backup = verbatim_wide(&backup_path);
    // SAFETY: all paths are NUL-terminated UTF-16 strings that outlive the call.
    let replaced = unsafe {
        ReplaceFileW(
            to.as_ptr(),
            from.as_ptr(),
            backup.as_ptr(),
            REPLACEFILE_WRITE_THROUGH
                | REPLACEFILE_IGNORE_MERGE_ERRORS
                | REPLACEFILE_IGNORE_ACL_ERRORS,
            std::ptr::null(),
            std::ptr::null(),
        )
    };
    if replaced != 0 {
        // SAFETY: backup is a NUL-terminated UTF-16 string that outlives the call.
        unsafe { DeleteFileW(backup.as_ptr()) };
        return Ok(());
    }
    let error = std::io::Error::last_os_error();
    // Some ReplaceFileW failure modes leave the replaced file only under the
    // backup name. Restore it before reporting failure; when no backup was
    // created, this harmless call fails with a file-not-found error.
    // SAFETY: both paths are NUL-terminated UTF-16 strings that outlive the call.
    let restored = unsafe {
        MoveFileExW(
            backup.as_ptr(),
            to.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    } != 0;
    if !restored {
        let restore_error = std::io::Error::last_os_error();
        let restore_missing = matches!(
            restore_error.raw_os_error().map(|code| code as u32),
            Some(ERROR_FILE_NOT_FOUND) | Some(ERROR_PATH_NOT_FOUND)
        );
        if !restore_missing {
            let _ = fs::remove_file(&source);
            anyhow::bail!(
                "replace file atomically: {error}; restore original file: {restore_error}"
            );
        }
    }
    let missing_target = matches!(
        error.raw_os_error().map(|code| code as u32),
        Some(ERROR_FILE_NOT_FOUND) | Some(ERROR_PATH_NOT_FOUND)
    );
    if !missing_target {
        let _ = fs::remove_file(&source);
        return Err(error).context("replace file atomically");
    }
    // SAFETY: both paths are NUL-terminated UTF-16 strings that outlive the call.
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_WRITE_THROUGH) } == 0 {
        let error = std::io::Error::last_os_error();
        let _ = fs::remove_file(&source);
        return Err(error).context("replace file atomically");
    }
    Ok(())
}

#[cfg(not(windows))]
pub(crate) fn replace_file(from: &Path, to: &Path) -> Result<()> {
    Ok(fs::rename(from, to)?)
}
