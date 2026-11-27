//! Host-owned executable resolution for hook and shell discovery.

use anyhow::Result;
use serde_json::Value;
use std::path::PathBuf;

fn validate_input(command: &str, path: Option<&str>) -> Result<()> {
    anyhow::ensure!(
        !command.is_empty() && command.len() <= 4096 && !command.contains('\0'),
        "Invalid executable name"
    );
    if let Some(path) = path {
        anyhow::ensure!(
            path.len() <= 1024 * 1024 && !path.contains('\0'),
            "Invalid executable search path"
        );
    }
    Ok(())
}

#[cfg(windows)]
fn command_candidates(command: &str) -> Vec<String> {
    let value = std::env::var("PATHEXT").unwrap_or_else(|_| ".EXE;.CMD;.BAT;.COM".into());
    let extensions = value
        .split(';')
        .filter(|extension| !extension.is_empty())
        .collect::<Vec<_>>();
    let extensions = if extensions.is_empty() {
        vec![".EXE", ".CMD", ".BAT", ".COM"]
    } else {
        extensions
    };
    let lower = command.to_lowercase();
    if extensions
        .iter()
        .any(|extension| lower.ends_with(&extension.to_lowercase()))
    {
        return vec![command.to_owned()];
    }
    let mut candidates = vec![command.to_owned()];
    for extension in extensions {
        let candidate = format!("{command}{extension}");
        if !candidates.contains(&candidate) {
            candidates.push(candidate);
        }
    }
    candidates
}

#[cfg(not(windows))]
fn command_candidates(command: &str) -> Vec<String> {
    vec![command.to_owned()]
}

#[cfg(unix)]
fn is_executable(path: &std::path::Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path)
        .is_ok_and(|metadata| metadata.is_file() && metadata.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn is_executable(path: &std::path::Path) -> bool {
    std::fs::metadata(path).is_ok_and(|metadata| metadata.is_file())
}

pub(crate) fn resolve(command: &str, search_path: Option<&str>) -> Result<Option<String>> {
    validate_input(command, search_path)?;
    let has_separator = command.contains('/') || command.contains('\\');
    let mut candidates = Vec::new();
    if has_separator {
        candidates.push(PathBuf::from(command));
    } else {
        let search = search_path
            .map(std::ffi::OsString::from)
            .or_else(|| std::env::var_os("PATH"))
            .unwrap_or_default();
        for directory in std::env::split_paths(&search) {
            for command in command_candidates(command) {
                candidates.push(directory.join(command));
            }
        }
    }
    for candidate in candidates {
        if is_executable(&candidate)
            && let Ok(path) = candidate.into_os_string().into_string()
        {
            return Ok(Some(path));
        }
    }
    Ok(None)
}

#[cfg(windows)]
fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
fn registry_string(
    root: windows_sys::Win32::System::Registry::HKEY,
    subkey: &str,
    value: &str,
    flags: u32,
) -> Result<Option<String>> {
    use windows_sys::Win32::{
        Foundation::ERROR_SUCCESS,
        System::Registry::{REG_EXPAND_SZ, REG_SZ, RegGetValueW},
    };
    let subkey = wide(subkey);
    let value = wide(value);
    let mut value_type = 0;
    let mut byte_len = 0_u32;
    let status = unsafe {
        RegGetValueW(
            root,
            subkey.as_ptr(),
            value.as_ptr(),
            flags,
            &mut value_type,
            std::ptr::null_mut(),
            &mut byte_len,
        )
    };
    if status != ERROR_SUCCESS {
        return Ok(None);
    }
    anyhow::ensure!(
        value_type == REG_SZ || value_type == REG_EXPAND_SZ,
        "invalid registry string type"
    );
    anyhow::ensure!(
        byte_len >= 2 && byte_len <= 8192 && byte_len % 2 == 0,
        "invalid registry string data"
    );
    let mut data = vec![0_u16; byte_len as usize / 2];
    let mut actual_len = byte_len;
    let status = unsafe {
        RegGetValueW(
            root,
            subkey.as_ptr(),
            value.as_ptr(),
            flags,
            &mut value_type,
            data.as_mut_ptr().cast(),
            &mut actual_len,
        )
    };
    anyhow::ensure!(status == ERROR_SUCCESS, "could not read registry string");
    anyhow::ensure!(
        actual_len >= 2 && actual_len <= byte_len && actual_len % 2 == 0,
        "invalid registry string data"
    );
    data.truncate(actual_len as usize / 2);
    while data.last() == Some(&0) {
        data.pop();
    }
    let value = String::from_utf16(&data)?;
    anyhow::ensure!(
        value.len() <= 4096 && !value.contains('\0'),
        "invalid registry string"
    );
    Ok(Some(value))
}

#[cfg(windows)]
fn registry_value_count(
    root: windows_sys::Win32::System::Registry::HKEY,
    subkey: &str,
) -> Option<u32> {
    use windows_sys::Win32::{
        Foundation::ERROR_SUCCESS,
        System::Registry::{KEY_READ, RegCloseKey, RegOpenKeyExW, RegQueryInfoKeyW},
    };
    let subkey = wide(subkey);
    let mut key = std::ptr::null_mut();
    let status = unsafe { RegOpenKeyExW(root, subkey.as_ptr(), 0, KEY_READ, &mut key) };
    if status != ERROR_SUCCESS {
        return None;
    }
    let mut count = 0_u32;
    let status = unsafe {
        RegQueryInfoKeyW(
            key,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut count,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    unsafe {
        RegCloseKey(key);
    }
    (status == ERROR_SUCCESS).then_some(count)
}

/// Read Git for Windows' install location without exposing registry access to the renderer.
pub async fn git_for_windows_install_path() -> Result<Value> {
    crate::cancellation::blocking(|| {
        #[cfg(windows)]
        {
            use windows_sys::Win32::System::Registry::HKEY_LOCAL_MACHINE;
            return Ok(registry_string(
                HKEY_LOCAL_MACHINE,
                "SOFTWARE\\GitForWindows",
                "InstallPath",
                windows_sys::Win32::System::Registry::RRF_RT_REG_SZ,
            )?
            .filter(|path| !path.is_empty())
            .map_or(Value::Null, Value::String));
        }
        #[cfg(not(windows))]
        Ok(Value::Null)
    })
    .await
}

/// Read the fixed Copilot uninstall metadata used for Windows installation discovery.
pub async fn windows_copilot_install_metadata() -> Result<Value> {
    crate::cancellation::blocking(|| {
        #[cfg(windows)]
        {
            use windows_sys::Win32::System::Registry::HKEY_CURRENT_USER;
            const KEY: &str =
                "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\GitHub Copilot";
            let read = |name: &str| -> Result<Value> {
                Ok(registry_string(
                    HKEY_CURRENT_USER,
                    KEY,
                    name,
                    windows_sys::Win32::System::Registry::RRF_RT_REG_SZ,
                )?
                .map_or(Value::Null, Value::String))
            };
            return Ok(serde_json::json!({
                "display_name": read("DisplayName")?,
                "publisher": read("Publisher")?,
                "install_location": read("InstallLocation")?,
                "main_binary_name": read("MainBinaryName")?,
                "display_icon": read("DisplayIcon")?,
            }));
        }
        #[cfg(not(windows))]
        Ok(serde_json::json!({
            "display_name": null,
            "publisher": null,
            "install_location": null,
            "main_binary_name": null,
            "display_icon": null,
        }))
    })
    .await
}

/// Read the fixed registry metadata used for Windows terminal discovery.
pub async fn windows_shell_registry_metadata() -> Result<Value> {
    crate::cancellation::blocking(|| {
        #[cfg(windows)]
        {
            use windows_sys::Win32::System::Registry::{
                HKEY_CLASSES_ROOT, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, RRF_NOEXPAND,
                RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ,
            };
            let string_flags = RRF_RT_REG_SZ;
            let expandable_flags = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_NOEXPAND;
            let read = |root, key: &str, name: &str, flags| -> Result<Value> {
                Ok(registry_string(root, key, name, flags)?
                    .filter(|value| !value.is_empty())
                    .map_or(Value::Null, Value::String))
            };
            return Ok(serde_json::json!({
                "power_shell": read(HKEY_LOCAL_MACHINE, "Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\PowerShell.exe", "", expandable_flags)?,
                "power_shell_core": read(HKEY_LOCAL_MACHINE, "Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\pwsh.exe", "", string_flags)?,
                "hyper_command": read(HKEY_CURRENT_USER, "Software\\Classes\\Directory\\Background\\shell\\Hyper\\command", "", string_flags)?,
                "git_install_path": read(HKEY_LOCAL_MACHINE, "SOFTWARE\\GitForWindows", "InstallPath", string_flags)?,
                "cygwin_rootdir": read(HKEY_LOCAL_MACHINE, "SOFTWARE\\Cygwin\\setup", "rootdir", string_flags)?,
                "cygwin32_rootdir": read(HKEY_LOCAL_MACHINE, "SOFTWARE\\WOW6432Node\\Cygwin\\setup", "rootdir", string_flags)?,
                "warp_installation_path": read(HKEY_CURRENT_USER, "Software\\Warp.dev\\Warp", "InstallationPath", string_flags)?,
                "warp_value_count": registry_value_count(HKEY_CURRENT_USER, "Software\\Warp.dev\\Warp"),
                "alacritty_icon": read(HKEY_CLASSES_ROOT, "Directory\\Background\\shell\\Open Alacritty here", "Icon", string_flags)?,
            }));
        }
        #[cfg(not(windows))]
        Ok(serde_json::json!({
            "power_shell": null,
            "power_shell_core": null,
            "hyper_command": null,
            "git_install_path": null,
            "cygwin_rootdir": null,
            "cygwin32_rootdir": null,
            "warp_installation_path": null,
            "warp_value_count": null,
            "alacritty_icon": null,
        }))
    })
    .await
}

/// Resolve the first executable matching a command in a PATH-style list.
pub async fn resolve_executable(command: String, path: Option<String>) -> Result<Value> {
    let resolved =
        crate::cancellation::blocking(move || resolve(&command, path.as_deref())).await?;
    Ok(resolved.map_or(Value::Null, Value::String))
}

#[cfg(all(test, unix))]
mod tests {
    use super::resolve;
    use std::os::unix::fs::PermissionsExt;

    struct Fixture(std::path::PathBuf);
    impl Fixture {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "desktop-executable-test-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn resolves_the_first_executable_in_a_custom_path() {
        let fixture = Fixture::new();
        let first = fixture.0.join("first");
        let second = fixture.0.join("second");
        std::fs::create_dir_all(&first).unwrap();
        std::fs::create_dir_all(&second).unwrap();
        std::fs::write(first.join("tool"), "first").unwrap();
        std::fs::write(second.join("tool"), "second").unwrap();
        std::fs::set_permissions(second.join("tool"), std::fs::Permissions::from_mode(0o755))
            .unwrap();
        let search = format!("{}:{}", first.display(), second.display());
        assert_eq!(
            resolve("tool", Some(&search)).unwrap(),
            Some(second.join("tool").to_string_lossy().into_owned())
        );
    }

    #[test]
    fn requires_execute_permission_and_accepts_explicit_paths() {
        let fixture = Fixture::new();
        let tool = fixture.0.join("tool");
        std::fs::write(&tool, "tool").unwrap();
        assert_eq!(
            resolve("tool", Some(fixture.0.to_str().unwrap())).unwrap(),
            None
        );
        std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            resolve(tool.to_str().unwrap(), None).unwrap(),
            Some(tool.to_string_lossy().into_owned())
        );
    }
}
