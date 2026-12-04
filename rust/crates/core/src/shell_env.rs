//! Host-owned capture of the login-shell environment used for Git hooks.
use anyhow::Result;
#[cfg(unix)]
use anyhow::{Context, bail};
use serde_json::{Value, json};
#[cfg(unix)]
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::process::{ExitStatus, Stdio};
#[cfg(unix)]
use std::time::Duration;
#[cfg(unix)]
use tokio::io::AsyncReadExt;
#[cfg(unix)]
use tokio::process::Command;
#[cfg(unix)]
use tokio::time::Instant;

#[cfg(unix)]
const OUTPUT_LIMIT: usize = 1024 * 1024;
#[cfg(unix)]
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(30);
const SHELL_KINDS: [&str; 4] = ["git-bash", "pwsh", "powershell", "cmd"];

fn validate_shell_kind(shell_kind: Option<&str>) -> Result<()> {
    if let Some(kind) = shell_kind {
        anyhow::ensure!(SHELL_KINDS.contains(&kind), "unsupported hooks shell");
    }
    Ok(())
}

#[cfg(unix)]
async fn capture(
    command: &mut Command,
    deadline: Instant,
    limit: usize,
) -> Result<(Vec<u8>, ExitStatus)> {
    let cancellation = crate::cancellation::Cancellation::current();
    cancellation.check()?;
    anyhow::ensure!(Instant::now() < deadline, "hooks shell capture timed out");
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .process_group(0)
        .spawn()?;
    let mut group = crate::process::ProcessGroup::new(&child);
    let stdout = child.stdout.take().context("capture hooks shell stdout")?;
    let mut output = Vec::new();
    let work = async {
        stdout
            .take((limit + 1) as u64)
            .read_to_end(&mut output)
            .await?;
        anyhow::ensure!(output.len() <= limit, "hooks shell output is too large");
        Ok::<_, anyhow::Error>(child.wait().await?)
    };
    let status = tokio::select! {
        biased;
        _ = cancellation.cancelled() => Err(anyhow::anyhow!(cancellation.message())),
        result = tokio::time::timeout_at(deadline, work) => match result {
            Ok(result) => result,
            Err(_) => Err(anyhow::anyhow!("hooks shell capture timed out")),
        },
    };
    match status {
        Ok(status) => {
            if status.success() {
                group.disarm();
            }
            Ok((output, status))
        }
        Err(error) => {
            group.terminate();
            let _ = child.kill().await;
            Err(error)
        }
    }
}

/// Capture the shell environment without renderer-controlled executables.
///
/// Unix is implemented first: the host executes itself in its private
/// `__printenvz` mode through the user's login shell. Windows keeps using the
/// legacy renderer path until its registry/shell discovery is migrated.
pub async fn renderer_shell_env(cwd: Option<String>, shell_kind: Option<String>) -> Result<Value> {
    validate_shell_kind(shell_kind.as_deref())?;
    renderer_shell_env_platform(cwd, shell_kind).await
}

#[cfg(unix)]
async fn renderer_shell_env_platform(
    cwd: Option<String>,
    shell_kind: Option<String>,
) -> Result<Value> {
    use std::ffi::OsString;
    use std::io::ErrorKind;
    use std::os::unix::ffi::{OsStrExt, OsStringExt};
    fn quote(value: &[u8]) -> Vec<u8> {
        let mut quoted = vec![b'\''];
        for byte in value {
            match *byte {
                b'\'' => quoted.extend_from_slice(b"'\\''"),
                // Fish interprets backslashes inside single quotes, unlike POSIX shells.
                b'\\' => quoted.extend_from_slice(b"'\\\\'"),
                _ => quoted.push(*byte),
            }
        }
        quoted.push(b'\'');
        quoted
    }

    fn shell_command(executable: &Path) -> Result<OsString> {
        let mut command = quote(executable.as_os_str().as_bytes());
        command.push(b' ');
        command.extend_from_slice(&quote(b"__printenvz"));
        Ok(OsString::from_vec(command))
    }

    fn cwd_path(cwd: Option<String>) -> Result<PathBuf> {
        let path = match cwd {
            Some(value) => {
                anyhow::ensure!(
                    !value.is_empty() && !value.contains('\0'),
                    "Invalid hooks shell directory"
                );
                let path = PathBuf::from(value);
                if path.is_absolute() {
                    path
                } else {
                    std::env::current_dir()?.join(path)
                }
            }
            None => std::env::current_dir()?,
        };
        anyhow::ensure!(path.is_dir(), "Hooks shell directory does not exist");
        Ok(path)
    }

    let cwd = cwd_path(cwd)?;
    let executable = std::env::current_exe()?.canonicalize()?;
    let shell = std::env::var_os("SHELL")
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| OsString::from("/bin/sh"));
    let deadline = Instant::now() + CAPTURE_TIMEOUT;
    let mut command = Command::new(&shell);
    command
        .args([OsString::from("-ilc"), shell_command(&executable)?])
        .current_dir(&cwd)
        .env_clear();
    let (stdout, status) = match capture(&mut command, deadline, OUTPUT_LIMIT).await {
        Ok(result) => result,
        Err(error)
            if error
                .downcast_ref::<std::io::Error>()
                .is_some_and(|cause| cause.kind() == ErrorKind::NotFound) =>
        {
            return Ok(json!({"kind":"failure","shell_kind":shell_kind}));
        }
        Err(error) => return Err(error),
    };
    if !status.success() {
        bail!("hooks shell exited unsuccessfully");
    }

    let text = String::from_utf8_lossy(&stdout);
    let start = "--printenvz--begin\n";
    let end = "\n--printenvz--end\n";
    let start_at = text
        .find(start)
        .map(|index| index + start.len())
        .context("could not find start marker in shell output")?;
    let end_at = text
        .rfind(end)
        .context("could not find end marker in shell output")?;
    anyhow::ensure!(
        start_at <= end_at,
        "could not find end marker in shell output"
    );
    let mut environment = serde_json::Map::new();
    for entry in text[start_at..end_at].split('\0') {
        if entry.is_empty() {
            continue;
        }
        if let Some((name, value)) = entry.split_once('=')
            && !name.is_empty()
        {
            environment.insert(name.to_owned(), Value::String(value.to_owned()));
        }
    }
    enrich_git_exec_path(&mut environment, &cwd, deadline).await;
    crate::cancellation::Cancellation::current().check()?;
    Ok(json!({"kind":"success","env":Value::Object(environment)}))
}

#[cfg(unix)]
async fn enrich_git_exec_path(
    environment: &mut serde_json::Map<String, Value>,
    cwd: &Path,
    deadline: Instant,
) {
    use std::os::unix::fs::PermissionsExt;

    if environment
        .get("GIT_EXEC_PATH")
        .and_then(Value::as_str)
        .is_some_and(|value| !value.is_empty())
    {
        return;
    }
    let Some(path_value) = environment.get("PATH").and_then(Value::as_str).or_else(|| {
        environment.iter().find_map(|(name, value)| {
            (name.eq_ignore_ascii_case("path"))
                .then(|| value.as_str())
                .flatten()
        })
    }) else {
        return;
    };

    for directory in std::env::split_paths(std::ffi::OsStr::new(path_value)) {
        if Instant::now() >= deadline || crate::cancellation::Cancellation::current().is_cancelled()
        {
            break;
        }
        let candidate = cwd.join(directory).join("git");
        let Ok(metadata) = std::fs::metadata(&candidate) else {
            continue;
        };
        if !metadata.is_file() || metadata.permissions().mode() & 0o111 == 0 {
            continue;
        }

        let mut command = Command::new(&candidate);
        command.arg("--exec-path").current_dir(cwd).env_clear();
        for (name, value) in environment.iter() {
            if let Some(value) = value.as_str() {
                command.env(name, value);
            }
        }
        let Ok((output, status)) = capture(&mut command, deadline, 4096).await else {
            continue;
        };
        if !status.success() {
            continue;
        }
        let stdout = String::from_utf8_lossy(&output);
        let mut exec_path = stdout.as_ref();
        if let Some(stripped) = exec_path.strip_suffix('\n') {
            exec_path = stripped.strip_suffix('\r').unwrap_or(stripped);
        }
        if exec_path.is_empty()
            || exec_path.contains('\n')
            || exec_path.contains('\r')
            || exec_path.chars().any(char::is_control)
            || !Path::new(exec_path).is_absolute()
        {
            continue;
        }
        environment.insert(
            "GIT_EXEC_PATH".to_owned(),
            Value::String(exec_path.to_owned()),
        );
        return;
    }
}

#[cfg(not(unix))]
async fn renderer_shell_env_platform(
    _cwd: Option<String>,
    shell_kind: Option<String>,
) -> Result<Value> {
    Ok(json!({"kind":"failure","shell_kind":shell_kind}))
}

#[cfg(test)]
mod tests {
    #[test]
    fn validates_shell_names() {
        assert!(super::validate_shell_kind(None).is_ok());
        assert!(super::validate_shell_kind(Some("git-bash")).is_ok());
        assert!(super::validate_shell_kind(Some("sh")).is_err());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn discovers_git_exec_path_from_shell_path() {
        use std::os::unix::fs::PermissionsExt;

        let root =
            std::env::temp_dir().join(format!("desktop-shell-env-test-{}", uuid::Uuid::new_v4()));
        let bin = root.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let git = bin.join("git");
        std::fs::write(
            &git,
            "#!/bin/sh
printf '/opt/host-git/libexec/git-core\n'
",
        )
        .unwrap();
        let mut permissions = std::fs::metadata(&git).unwrap().permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&git, permissions).unwrap();

        let deadline = tokio::time::Instant::now() + super::CAPTURE_TIMEOUT;
        let mut environment = serde_json::Map::new();
        environment.insert(
            "PATH".to_owned(),
            serde_json::Value::String("bin".to_owned()),
        );
        super::enrich_git_exec_path(&mut environment, &root, deadline).await;
        assert_eq!(
            environment.get("GIT_EXEC_PATH").and_then(|v| v.as_str()),
            Some("/opt/host-git/libexec/git-core")
        );

        environment.insert(
            "GIT_EXEC_PATH".to_owned(),
            serde_json::Value::String(String::new()),
        );
        super::enrich_git_exec_path(&mut environment, &root, deadline).await;
        assert_eq!(
            environment.get("GIT_EXEC_PATH").and_then(|v| v.as_str()),
            Some("/opt/host-git/libexec/git-core")
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn capture_rejects_output_over_the_limit() {
        let mut command = tokio::process::Command::new("/bin/sh");
        command.args(["-c", "printf 123456789"]);
        let deadline = tokio::time::Instant::now() + super::CAPTURE_TIMEOUT;

        let error = super::capture(&mut command, deadline, 8).await.unwrap_err();

        assert!(error.to_string().contains("output is too large"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn capture_timeout_terminates_the_process_group() {
        let root = std::env::temp_dir().join(format!(
            "desktop-shell-env-timeout-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&root).unwrap();
        let marker = root.join("marker");
        let mut command = tokio::process::Command::new("/bin/sh");
        command
            .args(["-c", "(sleep 1; : > marker) & wait"])
            .current_dir(&root);
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(250);

        let error = super::capture(&mut command, deadline, 4096)
            .await
            .unwrap_err();

        assert!(error.to_string().contains("timed out"));
        tokio::time::sleep(std::time::Duration::from_secs(1)).await;
        assert!(!marker.exists());
        let _ = std::fs::remove_dir_all(&root);
    }
}
