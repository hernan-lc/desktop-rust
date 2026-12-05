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
pub(crate) fn replace_file(from: &Path, to: &Path) -> Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH, MoveFileExW,
    };
    let from = verbatim_wide(from);
    let to = verbatim_wide(to);
    // SAFETY: both paths are NUL-terminated UTF-16 strings that outlive the call.
    if unsafe {
        MoveFileExW(
            from.as_ptr(),
            to.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    } == 0
    {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(())
}

#[cfg(not(windows))]
pub(crate) fn replace_file(from: &Path, to: &Path) -> Result<()> {
    Ok(fs::rename(from, to)?)
}
