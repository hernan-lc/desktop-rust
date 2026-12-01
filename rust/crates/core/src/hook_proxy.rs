//! Per-Git-command hook proxy. Git remains alive while the owning UI decides
//! whether to ignore one failed interactive hook; the command is not retried.
use anyhow::{Context, Result, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use std::{
    ffi::{CString, OsString},
    fs::{self, File, OpenOptions},
    io::{Read, Write},
    os::unix::{
        ffi::OsStrExt,
        fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    },
    path::{Path, PathBuf},
};
use tokio::io::unix::AsyncFd;

const CAPTURE_LIMIT: u64 = 24 * 1024;

fn quote(value: &[u8]) -> Vec<u8> {
    let mut quoted = vec![b'\''];
    for byte in value {
        if *byte == b'\'' {
            quoted.extend_from_slice(b"'\\''");
        } else {
            quoted.push(*byte);
        }
    }
    quoted.push(b'\'');
    quoted
}

fn fifo(path: &Path) -> Result<()> {
    let name = CString::new(path.as_os_str().as_bytes())?;
    // SAFETY: name is a NUL-terminated path in our newly created private directory.
    if unsafe { libc::mkfifo(name.as_ptr(), 0o600) } != 0 {
        return Err(std::io::Error::last_os_error()).context("cannot create hook decision pipe");
    }
    Ok(())
}

fn pipe(path: &Path) -> Result<File> {
    Ok(OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_CLOEXEC)
        .open(path)?)
}

fn find_utility(name: &str) -> Result<PathBuf> {
    for directory in std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()) {
        let candidate = directory.join(name);
        if candidate.is_absolute()
            && fs::metadata(&candidate).is_ok_and(|m| m.is_file() && m.mode() & 0o111 != 0)
        {
            return Ok(candidate);
        }
    }
    anyhow::bail!("interactive hooks require the {name} utility")
}

pub(crate) struct HookProxy {
    directory: PathBuf,
    request: AsyncFd<File>,
    response: File,
    interactive: &'static [&'static str],
    sender: tokio::sync::mpsc::Sender<(u64, crate::hook_progress::CommitEvent)>,
    request_id: u64,
}
impl HookProxy {
    pub(crate) fn create(hooks: &Path, shell: &[u8]) -> Result<Option<Self>> {
        Self::create_for(hooks, shell, &["pre-push"])
    }

    pub(crate) fn create_for(
        hooks: &Path,
        shell: &[u8],
        interactive: &'static [&'static str],
    ) -> Result<Option<Self>> {
        ensure!(
            !interactive.is_empty()
                && interactive
                    .iter()
                    .all(|name| crate::hooks::HOOK_NAMES.contains(name)),
            "invalid interactive hooks"
        );
        ensure!(
            shell.starts_with(b"/") && !shell.iter().any(u8::is_ascii_whitespace),
            "unsupported Git shell"
        );
        let mut any = false;
        for &name in interactive {
            let metadata = match fs::metadata(hooks.join(name)) {
                Ok(metadata) => metadata,
                Err(error)
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                    ) =>
                {
                    continue;
                }
                Err(error) => return Err(error.into()),
            };
            any |= metadata.is_file() && metadata.mode() & 0o111 != 0;
        }
        if !any {
            return Ok(None);
        }
        let (sender, request_id) = crate::hook_progress::sender()
            .context("interactive hooks require a request-owned progress channel")?;
        let tee = find_utility("tee")?;
        let dd = find_utility("dd")?;
        let cat = find_utility("cat")?;
        let directory =
            std::env::temp_dir().join(format!("desktop-push-hooks-{}", uuid::Uuid::new_v4()));
        let mut builder = fs::DirBuilder::new();
        builder.mode(0o700).create(&directory)?;
        let result = (|| -> Result<Self> {
            let request_path = directory.join("decision-request");
            let response_path = directory.join("decision-response");
            fifo(&request_path)?;
            fifo(&response_path)?;
            // SAFETY: File owns this stable descriptor for the AsyncFd lifetime.
            let request = unsafe {
                AsyncFd::register_with_interest(pipe(&request_path)?, tokio::io::Interest::READABLE)
            }?;
            let response = pipe(&response_path)?;
            // A hook may be installed while Git waits for the decision. Proxy
            // the standard hook names too, checking the original path at call
            // time. Server-side hooks are resolved in the remote repository.
            for &name in crate::hooks::HOOK_NAMES {
                let destination = directory.join(name);
                let source = hooks.join(name);
                let quoted = quote(source.as_os_str().as_bytes());
                let mut script = b"#!".to_vec();
                script.extend_from_slice(shell);
                script.extend_from_slice(b"\nif [ \"${DESKTOP_RS_GIT_BASE_PARAMETERS_PRESENT:-0}\" = 1 ]; then\n GIT_CONFIG_PARAMETERS=$DESKTOP_RS_GIT_BASE_PARAMETERS\nelse\n GIT_CONFIG_PARAMETERS=\nfi\nGIT_CONFIG_PARAMETERS=\"${GIT_CONFIG_PARAMETERS:+$GIT_CONFIG_PARAMETERS }'color.ui'='false'\"\nexport GIT_CONFIG_PARAMETERS\n");
                if interactive.contains(&name) {
                    if name != "pre-push" {
                        script.extend_from_slice(b"if [ ! -f ");
                        script.extend(&quoted);
                        script.extend_from_slice(b" ] || [ ! -x ");
                        script.extend(&quoted);
                        script.extend_from_slice(b" ]; then exit 0; fi\n");
                    }
                    let capture = directory.join(format!("hook-output-{name}"));
                    let status = directory.join(format!("hook-status-{name}"));
                    script.extend_from_slice(b"( ");
                    script.extend(&quoted);
                    script.extend_from_slice(b" \"$@\"; printf '%s\\n' \"$?\" > ");
                    script.extend(quote(status.as_os_str().as_bytes()));
                    // Save only a bounded prefix, then keep draining the pipe
                    // so a verbose hook is never killed by SIGPIPE.
                    script.extend_from_slice(b" ) 2>&1 | ");
                    script.extend(quote(tee.as_os_str().as_bytes()));
                    script.extend_from_slice(b" /dev/stderr | { ");
                    script.extend(quote(dd.as_os_str().as_bytes()));
                    script.extend_from_slice(b" bs=1024 count=1024 of=");
                    script.extend(quote(capture.as_os_str().as_bytes()));
                    script.extend_from_slice(b" 2>/dev/null; capture_status=$?; ");
                    script.extend(quote(cat.as_os_str().as_bytes()));
                    script.extend_from_slice(b" >/dev/null; drain_status=$?; [ \"$capture_status\" -eq 0 ] && [ \"$drain_status\" -eq 0 ]; }\npipe_status=$?\nIFS= read -r status < ");
                    script.extend(quote(status.as_os_str().as_bytes()));
                    script.extend_from_slice(b" || exit 1\n[ \"$pipe_status\" -eq 0 ] || exit 1\n[ \"$status\" -eq 0 ] && exit 0\nprintf '%s\\n' ");
                    script.extend(quote(name.as_bytes()));
                    script.extend_from_slice(b" > ");
                    script.extend(quote(request_path.as_os_str().as_bytes()));
                    script.extend_from_slice(b" || exit \"$status\"\nIFS= read -r decision < ");
                    script.extend(quote(response_path.as_os_str().as_bytes()));
                    script.extend_from_slice(b" || exit \"$status\"\n");
                    if name == "pre-push" {
                        script.extend_from_slice(b"[ \"$decision\" = ignore ] && exit 0\n");
                    } else {
                        script.extend_from_slice(
                            b"if [ \"$decision\" = ignore ]; then\n printf '%s\\n' ",
                        );
                        script.extend(quote(
                            format!("{name} hook failure ignored by user").as_bytes(),
                        ));
                        script.extend_from_slice(b" >&2\n exit 0\nfi\n");
                    }
                    script.extend_from_slice(b"exit \"$status\"\n");
                } else {
                    script.extend_from_slice(b"if [ -f ");
                    script.extend(&quoted);
                    script.extend_from_slice(b" ] && [ -x ");
                    script.extend(&quoted);
                    script.extend_from_slice(b" ]; then exec ");
                    script.extend(&quoted);
                    script.extend_from_slice(b" \"$@\"; fi\nexit 0\n");
                }
                let mut file = OpenOptions::new()
                    .write(true)
                    .create_new(true)
                    .mode(0o700)
                    .open(destination)?;
                file.write_all(&script)?;
                file.set_permissions(fs::Permissions::from_mode(0o700))?;
            }
            Ok(Self {
                directory: directory.clone(),
                request,
                response,
                interactive,
                sender,
                request_id,
            })
        })();
        if result.is_err() {
            let _ = fs::remove_dir_all(&directory);
        }
        result.map(Some)
    }
    pub(crate) fn configuration(&self) -> Vec<OsString> {
        let mut setting = OsString::from("core.hooksPath=");
        setting.push(&self.directory);
        vec!["-c".into(), setting]
    }
    pub(crate) async fn decide(&mut self) -> Result<()> {
        let mut bytes = [0u8; 32];
        let mut request = Vec::new();
        let name = loop {
            let mut ready = self.request.readable().await?;
            match ready.try_io(|fd| fd.get_ref().read(&mut bytes)) {
                Ok(Ok(0)) | Err(_) => continue,
                Ok(Ok(size)) => {
                    request.extend_from_slice(&bytes[..size]);
                    if let Some(line) = request.strip_suffix(b"\n") {
                        break self
                            .interactive
                            .iter()
                            .copied()
                            .find(|name| name.as_bytes() == line)
                            .context("invalid hook decision request")?;
                    }
                    ensure!(
                        self.interactive
                            .iter()
                            .any(|name| name.as_bytes().starts_with(&request)),
                        "invalid hook decision request"
                    );
                }
                Ok(Err(error)) => return Err(error.into()),
            }
        };
        let file = File::open(self.directory.join(format!("hook-output-{name}")))?;
        ensure!(
            file.metadata()?.len() <= 2 * 1024 * 1024,
            "hook output exceeds limit"
        );
        let mut bytes = Vec::new();
        file.take(2 * 1024 * 1024 + 1).read_to_end(&mut bytes)?;
        ensure!(bytes.len() <= 2 * 1024 * 1024, "hook output exceeds limit");
        let secrets = crate::git_credentials::live_output_secrets(true)
            .await
            .context("cannot safely redact hook output")?;
        let mut redactor = crate::stream_redaction::StreamRedactor::new();
        let mut safe = redactor.push(&bytes, Some(secrets.clone()));
        safe.extend(redactor.finish(secrets));
        if safe.len() > CAPTURE_LIMIT as usize {
            safe.drain(..safe.len() - CAPTURE_LIMIT as usize);
        }
        let mut decision = crate::hook_decision::PendingDecision::new()?;
        let event = crate::hook_progress::CommitEvent::HookDecision {
            decision_id: decision.id(),
            output: STANDARD.encode(safe),
            hook_name: Some(name),
        };
        let cancellation = crate::cancellation::Cancellation::current();
        let sent = tokio::select! {
            biased;
            _ = cancellation.cancelled() => false,
            value = self.sender.send((self.request_id, event)) => value.is_ok(),
        };
        let ignore = sent && decision.wait().await;
        self.response
            .write_all(if ignore { b"ignore\n" } else { b"abort\n" })?;
        Ok(())
    }
}
impl Drop for HookProxy {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.directory);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn interactive_commit_hooks_request_separate_decisions() {
        use base64::Engine as _;
        use std::os::unix::fs::PermissionsExt;
        struct Cleanup(PathBuf);
        impl Drop for Cleanup {
            fn drop(&mut self) {
                let _ = fs::remove_dir_all(&self.0);
            }
        }
        let root = std::env::temp_dir().join(format!(
            "desktop-hook-proxy-commit-{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir(&root).unwrap();
        let _cleanup = Cleanup(root.clone());
        let init = std::process::Command::new("git")
            .args(["init", "-q"])
            .current_dir(&root)
            .status()
            .unwrap();
        assert!(init.success());
        let hooks = root.join(".git/hooks");
        for (name, message) in [
            ("pre-commit", "first failed"),
            ("commit-msg", "second failed"),
        ] {
            let hook = hooks.join(name);
            fs::write(&hook, format!("#!/bin/sh\necho {message} >&2\nexit 1\n")).unwrap();
            fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let (sender, mut receiver) = tokio::sync::mpsc::channel(64);
        let operation_root = root.clone();
        let operation = tokio::spawn(crate::hook_progress::scope(sender, 42, async move {
            let mut proxy =
                HookProxy::create_for(&hooks, b"/bin/sh", &["pre-commit", "commit-msg"])?
                    .expect("interactive commit hooks require a proxy");
            let mut command = tokio::process::Command::new("git");
            command
                .args(proxy.configuration())
                .args([
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.invalid",
                    "-c",
                    "commit.gpgsign=false",
                    "commit",
                    "--allow-empty",
                    "-m",
                    "message",
                ])
                .current_dir(&operation_root)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::piped())
                .kill_on_drop(true);
            let child = command.spawn()?;
            tokio::time::timeout(std::time::Duration::from_secs(15), async move {
                let work = child.wait_with_output();
                tokio::pin!(work);
                let decisions = async {
                    loop {
                        proxy.decide().await?;
                    }
                    #[allow(unreachable_code)]
                    Ok::<(), anyhow::Error>(())
                };
                tokio::pin!(decisions);
                let output = tokio::select! {
                    output = &mut work => output?,
                    result = &mut decisions => {
                        result?;
                        unreachable!("hook decision driver stopped")
                    }
                };
                Ok::<_, anyhow::Error>(output)
            })
            .await?
        }));
        let mut decisions = Vec::new();
        for (expected, text, ignore) in [
            ("pre-commit", "first failed", true),
            ("commit-msg", "second failed", false),
        ] {
            let decision = tokio::time::timeout(std::time::Duration::from_secs(10), async {
                loop {
                    if let Some((
                        42,
                        crate::hook_progress::CommitEvent::HookDecision {
                            decision_id,
                            output,
                            hook_name,
                        },
                    )) = receiver.recv().await
                    {
                        break (decision_id, output, hook_name);
                    }
                }
            })
            .await
            .unwrap();
            assert_eq!(decision.2, Some(expected));
            let output = STANDARD.decode(decision.1).unwrap();
            assert!(
                String::from_utf8_lossy(&output).contains(text),
                "{}",
                String::from_utf8_lossy(&output)
            );
            assert!(crate::hook_decision::resolve(&decision.0, ignore));
            decisions.push(decision.0);
        }
        let output = tokio::time::timeout(std::time::Duration::from_secs(10), operation)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(!output.status.success());
        assert_ne!(decisions[0], decisions[1]);
        while let Ok((_, event)) = receiver.try_recv() {
            assert!(
                !matches!(
                    event,
                    crate::hook_progress::CommitEvent::HookDecision { .. }
                ),
                "unexpected extra hook decision"
            );
        }
        let head = std::process::Command::new("git")
            .args(["rev-parse", "--verify", "HEAD"])
            .current_dir(&root)
            .output()
            .unwrap();
        assert!(!head.status.success());
    }
}
