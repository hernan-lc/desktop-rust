//! Launch known graphical terminals at a repository root without a shell command.
use crate::{Registry, Repository, cancellation};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    ffi::{OsStr, OsString},
    path::{Path, PathBuf},
    process::Stdio,
};

#[derive(Clone, Copy)]
struct Terminal {
    name: &'static str,
    program: &'static str,
    args: &'static [&'static str],
    use_cwd: bool,
}

// Paths and arguments follow the existing Linux integrations. Never accept an
// executable or argument vector from the browser or webview.
#[cfg(target_os = "linux")]
const TERMINALS: &[Terminal] = &[
    Terminal {
        name: "GNOME Terminal",
        program: "/usr/bin/gnome-terminal",
        args: &["--working-directory"],
        use_cwd: false,
    },
    Terminal {
        name: "GNOME Console",
        program: "/usr/bin/kgx",
        args: &["--working-directory"],
        use_cwd: false,
    },
    Terminal {
        name: "Ptyxis",
        program: "/usr/bin/ptyxis",
        args: &["--new-window", "--working-directory"],
        use_cwd: false,
    },
    Terminal {
        name: "MATE Terminal",
        program: "/usr/bin/mate-terminal",
        args: &["--working-directory"],
        use_cwd: false,
    },
    Terminal {
        name: "Tilix",
        program: "/usr/bin/tilix",
        args: &["--working-directory"],
        use_cwd: false,
    },
    Terminal {
        name: "Terminator",
        program: "/usr/bin/terminator",
        args: &["--working-directory"],
        use_cwd: false,
    },
    Terminal {
        name: "URxvt",
        program: "/usr/bin/urxvt",
        args: &["-cd"],
        use_cwd: false,
    },
    Terminal {
        name: "Konsole",
        program: "/usr/bin/konsole",
        args: &["--workdir"],
        use_cwd: false,
    },
    Terminal {
        name: "XTerm",
        program: "/usr/bin/xterm",
        args: &["-e", "/bin/bash"],
        use_cwd: true,
    },
    Terminal {
        name: "Terminology",
        program: "/usr/bin/terminology",
        args: &["-d"],
        use_cwd: false,
    },
    Terminal {
        name: "Deepin Terminal",
        program: "/usr/bin/deepin-terminal",
        args: &["-w"],
        use_cwd: false,
    },
    Terminal {
        name: "Elementary Terminal",
        program: "/usr/bin/io.elementary.terminal",
        args: &["-w"],
        use_cwd: false,
    },
    Terminal {
        name: "XFCE Terminal",
        program: "/usr/bin/xfce4-terminal",
        args: &["--working-directory"],
        use_cwd: false,
    },
    Terminal {
        name: "Alacritty",
        program: "/usr/bin/alacritty",
        args: &["--working-directory"],
        use_cwd: false,
    },
    Terminal {
        name: "Kitty",
        program: "/usr/bin/kitty",
        args: &["--single-instance", "--directory"],
        use_cwd: false,
    },
    Terminal {
        name: "LXDE Terminal",
        program: "/usr/bin/lxterminal",
        args: &["--working-directory="],
        use_cwd: false,
    },
    Terminal {
        name: "Warp",
        program: "/usr/bin/warp-terminal",
        args: &[],
        use_cwd: true,
    },
    Terminal {
        name: "Ghostty",
        program: "/usr/bin/ghostty",
        args: &["--working-directory="],
        use_cwd: false,
    },
];
#[cfg(not(target_os = "linux"))]
const TERMINALS: &[Terminal] = &[];

/// A user-selected custom terminal command. Arguments are parsed before they
/// cross the host boundary; the host performs validation, target substitution,
/// repository confinement, and process creation without a shell.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DesktopCustomTerminal {
    pub program: String,
    pub args: Vec<String>,
    #[serde(default)]
    pub bundle_id: Option<String>,
}

impl DesktopCustomTerminal {
    fn validate(&self) -> Result<()> {
        ensure!(
            !self.program.is_empty() && self.program.len() <= 4096 && !self.program.contains('\0'),
            "custom terminal program must be a nonempty path"
        );
        ensure!(
            self.args.len() <= 64
                && self.args.iter().map(String::len).sum::<usize>() <= 65536
                && self.args.iter().all(|arg| !arg.contains('\0')),
            "custom terminal arguments exceed limits or contain NUL"
        );
        if let Some(bundle_id) = &self.bundle_id {
            ensure!(
                bundle_id.len() <= 256
                    && !bundle_id.is_empty()
                    && bundle_id
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-'),
                "invalid macOS terminal bundle identifier"
            );
        }
        Ok(())
    }
}

fn custom_terminal_invocation(
    terminal: &DesktopCustomTerminal,
) -> Result<(PathBuf, Vec<OsString>)> {
    terminal.validate()?;
    if let Some(bundle_id) = &terminal.bundle_id {
        #[cfg(target_os = "macos")]
        {
            let _app = crate::editors::resolved_macos_application(Path::new(&terminal.program))?;
            return Ok((
                PathBuf::from("/usr/bin/open"),
                vec![OsString::from("-b"), OsString::from(bundle_id)],
            ));
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = bundle_id;
            anyhow::bail!("macOS application terminals can only be launched on macOS")
        }
    }
    #[cfg(windows)]
    ensure!(
        crate::editors::windows_direct_executable(Path::new(&terminal.program)),
        "custom terminal must be an executable, not a shell script"
    );
    let program = crate::editors::locate_custom_in(
        OsStr::new(&terminal.program),
        &std::env::var_os("PATH").unwrap_or_default(),
    )
    .context("Configured terminal executable was not found or is not executable")?;
    #[cfg(windows)]
    ensure!(
        crate::editors::windows_direct_executable(&program),
        "resolved custom terminal must be an executable, not a shell script"
    );
    Ok((program, Vec::new()))
}

async fn launch_custom_terminal(
    terminal: DesktopCustomTerminal,
    directory: PathBuf,
) -> Result<Value> {
    let (program, mut args) = custom_terminal_invocation(&terminal)?;
    args.extend(
        terminal
            .args
            .iter()
            .map(|arg| crate::editors::substitute_desktop_target(arg, &directory)),
    );
    let mut command = tokio::process::Command::new(program);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    command.current_dir(&directory);
    #[cfg(unix)]
    command.process_group(0);
    cancellation::Cancellation::current().check()?;
    let mut child = command.spawn().context("launch custom terminal")?;
    match tokio::time::timeout(std::time::Duration::from_millis(200), child.wait()).await {
        Ok(Ok(status)) if !status.success() => {
            bail!("Terminal exited unsuccessfully. Check its installation and settings.")
        }
        Ok(Err(error)) => return Err(error).context("wait for custom terminal launch"),
        Ok(Ok(_)) => return Ok(json!({"launched": true})),
        Err(_) => {}
    }
    tokio::spawn(async move {
        let _ = child.wait().await;
    });
    Ok(json!({"launched": true}))
}

#[cfg(target_os = "macos")]
#[derive(Clone, Copy)]
enum MacLaunch {
    OpenBundle,
    Kitty,
    Alacritty,
    Tabby,
    WezTerm,
}

#[cfg(target_os = "macos")]
#[derive(Clone, Copy)]
struct MacTerminal {
    name: &'static str,
    bundle_ids: &'static [&'static str],
    executable: Option<&'static str>,
    launch: MacLaunch,
}

// macOS terminal discovery preserves Desktop's bundle-id preference order.
// The returned path is the executable path used by the legacy renderer for
// validation, while Launch Services remains the default launch mechanism.
#[cfg(target_os = "macos")]
const MAC_TERMINALS: &[MacTerminal] = &[
    MacTerminal {
        name: "Terminal",
        bundle_ids: &["com.apple.Terminal"],
        executable: None,
        launch: MacLaunch::OpenBundle,
    },
    MacTerminal {
        name: "Hyper",
        bundle_ids: &["co.zeit.hyper"],
        executable: None,
        launch: MacLaunch::OpenBundle,
    },
    MacTerminal {
        name: "iTerm2",
        bundle_ids: &["com.googlecode.iterm2"],
        executable: None,
        launch: MacLaunch::OpenBundle,
    },
    MacTerminal {
        name: "PowerShell Core",
        bundle_ids: &["com.microsoft.powershell"],
        executable: None,
        launch: MacLaunch::OpenBundle,
    },
    MacTerminal {
        name: "Ghostty",
        bundle_ids: &["com.mitchellh.ghostty"],
        executable: None,
        launch: MacLaunch::OpenBundle,
    },
    MacTerminal {
        name: "Kitty",
        bundle_ids: &["net.kovidgoyal.kitty"],
        executable: Some("Contents/MacOS/kitty"),
        launch: MacLaunch::Kitty,
    },
    MacTerminal {
        name: "Alacritty",
        bundle_ids: &["org.alacritty", "io.alacritty"],
        executable: Some("Contents/MacOS/alacritty"),
        launch: MacLaunch::Alacritty,
    },
    MacTerminal {
        name: "Tabby",
        bundle_ids: &["org.tabby"],
        executable: Some("Contents/MacOS/Tabby"),
        launch: MacLaunch::Tabby,
    },
    MacTerminal {
        name: "WezTerm",
        bundle_ids: &["com.github.wez.wezterm"],
        executable: Some("Contents/MacOS/wezterm"),
        launch: MacLaunch::WezTerm,
    },
    MacTerminal {
        name: "Warp",
        bundle_ids: &["dev.warp.Warp-Stable"],
        executable: Some("Contents/MacOS/stable"),
        launch: MacLaunch::OpenBundle,
    },
];

#[cfg(target_os = "macos")]
struct ResolvedMacTerminal {
    name: &'static str,
    bundle_id: String,
    app: PathBuf,
    executable: PathBuf,
    launch: MacLaunch,
}

#[cfg(target_os = "macos")]
async fn resolve_mac_terminals() -> Vec<ResolvedMacTerminal> {
    let mut tasks = tokio::task::JoinSet::new();
    for (index, terminal) in MAC_TERMINALS.iter().enumerate() {
        tasks.spawn(async move {
            for bundle_id in terminal.bundle_ids {
                if let Ok(app) = crate::editors::resolve_macos_app_path((*bundle_id).into()).await {
                    let app = PathBuf::from(app);
                    let executable = terminal
                        .executable
                        .map_or_else(|| app.clone(), |suffix| app.join(suffix));
                    return Some((
                        index,
                        ResolvedMacTerminal {
                            name: terminal.name,
                            bundle_id: (*bundle_id).to_owned(),
                            app,
                            executable,
                            launch: terminal.launch,
                        },
                    ));
                }
            }
            None
        });
    }
    let mut indexed = Vec::new();
    while let Some(result) = tasks.join_next().await {
        if let Ok(Some(item)) = result {
            indexed.push(item);
        }
    }
    indexed.sort_by_key(|(index, _)| *index);
    indexed.into_iter().map(|(_, terminal)| terminal).collect()
}

#[cfg(target_os = "macos")]
async fn available_mac_terminals() -> Result<Value> {
    let terminals: Vec<_> = resolve_mac_terminals()
        .await
        .into_iter()
        .filter(|terminal| terminal.executable.is_file() || terminal.executable.is_dir())
        .map(|terminal| {
            json!({
                "name": terminal.name,
                "path": terminal.executable,
                "bundle_id": terminal.bundle_id,
            })
        })
        .collect();
    Ok(json!({"terminals": terminals}))
}

#[cfg(target_os = "macos")]
async fn launch_mac_terminal(name: String, directory: PathBuf) -> Result<Value> {
    let terminal = resolve_mac_terminals()
        .await
        .into_iter()
        .find(|terminal| terminal.name == name)
        .context("Unknown terminal")?;
    ensure!(
        terminal.executable.is_file() || terminal.executable.is_dir(),
        "Selected terminal was not found"
    );
    let mut command = match terminal.launch {
        MacLaunch::OpenBundle => {
            let mut command = tokio::process::Command::new("/usr/bin/open");
            command.arg("-b").arg(&terminal.bundle_id).arg(&directory);
            command
        }
        MacLaunch::Kitty => {
            let mut command = tokio::process::Command::new(&terminal.executable);
            command
                .arg("--single-instance")
                .arg("--directory")
                .arg(&directory);
            command
        }
        MacLaunch::Alacritty => {
            let mut command = tokio::process::Command::new(&terminal.executable);
            command.arg("--working-directory").arg(&directory);
            command
        }
        MacLaunch::Tabby => {
            let mut command = tokio::process::Command::new(&terminal.executable);
            command.arg("open").arg(&directory);
            command
        }
        MacLaunch::WezTerm => {
            let mut command = tokio::process::Command::new(&terminal.executable);
            command.arg("start").arg("--cwd").arg(&directory);
            command
        }
    };
    command
        .current_dir(&directory)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    command.process_group(0);
    cancellation::Cancellation::current().check()?;
    let mut child = command.spawn().context("launch configured terminal")?;
    match tokio::time::timeout(std::time::Duration::from_millis(200), child.wait()).await {
        Ok(Ok(status)) if !status.success() => {
            bail!("Terminal exited unsuccessfully. Check its installation and settings.")
        }
        Ok(Err(error)) => return Err(error).context("wait for terminal launch"),
        Ok(Ok(_)) => return Ok(json!({"launched": true})),
        Err(_) => {}
    }
    tokio::spawn(async move {
        let _ = child.wait().await;
    });
    Ok(json!({"launched": true}))
}

#[cfg(windows)]
#[derive(Clone)]
struct WindowsTerminal {
    name: &'static str,
    program: PathBuf,
    args: Vec<OsString>,
}

#[cfg(windows)]
fn metadata_string<'a>(metadata: &'a Value, key: &str) -> Option<&'a str> {
    metadata
        .get(key)?
        .as_str()
        .filter(|value| !value.is_empty())
}

#[cfg(windows)]
fn file_exists(path: &Path) -> bool {
    path.is_file()
}

#[cfg(windows)]
fn windows_env_path(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

#[cfg(windows)]
fn quoted_command_executable(command: &str) -> Option<String> {
    let (start, quote) = command
        .char_indices()
        .find(|(_, ch)| *ch == '"' || *ch == '\'')?;
    for (index, ch) in command
        .char_indices()
        .skip_while(|(index, _)| *index <= start)
    {
        if ch == quote {
            return Some(command[start + 1..index].to_owned());
        }
    }
    None
}

#[cfg(windows)]
fn expand_system_root(value: &str, system_root: &Path) -> PathBuf {
    const PREFIX: &str = "%systemroot%";
    if value.len() >= PREFIX.len() && value[..PREFIX.len()].eq_ignore_ascii_case(PREFIX) {
        return PathBuf::from(format!(
            "{}{}",
            system_root.display(),
            &value[PREFIX.len()..]
        ));
    }
    PathBuf::from(value)
}

#[cfg(windows)]
async fn resolve_windows_terminals() -> Result<Vec<WindowsTerminal>> {
    let metadata = crate::executable::windows_shell_registry_metadata().await?;
    let mut terminals = Vec::new();
    let system_root = windows_env_path("SystemRoot")
        .or_else(|| windows_env_path("WINDIR"))
        .unwrap_or_else(|| PathBuf::from("C:\\Windows"));
    let git = crate::executable::resolve("git", None).unwrap_or(None);
    let cmd = std::env::var_os("comspec")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("C:\\Windows\\System32\\cmd.exe"));
    let mut cmd_args = Vec::new();
    if let Some(git) = git {
        cmd_args.push(OsString::from("/K"));
        cmd_args.push(OsString::from(format!(
            "\"{}\\system32\\doskey.exe git=^\"{}^\" $*\"",
            system_root.display(),
            git
        )));
    }
    terminals.push(WindowsTerminal {
        name: "Command Prompt",
        program: cmd,
        args: cmd_args,
    });

    if let Some(value) = metadata_string(&metadata, "power_shell") {
        let path = expand_system_root(value, &system_root);
        if file_exists(&path) {
            terminals.push(WindowsTerminal {
                name: "PowerShell",
                program: path,
                args: Vec::new(),
            });
        }
    }
    if let Some(value) = metadata_string(&metadata, "power_shell_core") {
        let path = PathBuf::from(value);
        if file_exists(&path) {
            terminals.push(WindowsTerminal {
                name: "PowerShell Core",
                program: path,
                args: Vec::new(),
            });
        }
    }
    if let Some(command) = metadata_string(&metadata, "hyper_command") {
        let fallback =
            windows_env_path("LocalAppData").map(|path| path.join("hyper").join("Hyper.exe"));
        let path = quoted_command_executable(command)
            .map(PathBuf::from)
            .or(fallback);
        if let Some(path) = path.filter(|path| file_exists(path)) {
            terminals.push(WindowsTerminal {
                name: "Hyper",
                program: path,
                args: Vec::new(),
            });
        }
    }
    if let Some(value) = metadata_string(&metadata, "git_install_path") {
        let path = PathBuf::from(value).join("git-bash.exe");
        if file_exists(&path) {
            terminals.push(WindowsTerminal {
                name: "Git Bash",
                program: path,
                args: Vec::new(),
            });
        }
    }
    if let Some(value) = metadata_string(&metadata, "cygwin_rootdir") {
        let path = PathBuf::from(value).join("bin").join("mintty.exe");
        let path32 = metadata_string(&metadata, "cygwin32_rootdir")
            .map(|value| PathBuf::from(value).join("bin").join("mintty.exe"));
        if file_exists(&path) {
            terminals.push(WindowsTerminal {
                name: "Cygwin",
                program: path,
                args: Vec::new(),
            });
        } else if let Some(path) = path32.filter(|path| file_exists(path)) {
            terminals.push(WindowsTerminal {
                name: "Cygwin",
                program: path,
                args: Vec::new(),
            });
        }
    }
    if matches!(
        metadata.get("warp_value_count").and_then(Value::as_u64),
        Some(count) if count > 0
    ) {
        let installation = metadata_string(&metadata, "warp_installation_path").map(PathBuf::from);
        let local = windows_env_path("LocalAppData")
            .map(|path| path.join("warp").join("Warp").join("warp.exe"));
        let program_files =
            windows_env_path("ProgramFiles").map(|path| path.join("Warp").join("warp.exe"));
        let program_files_x86 =
            windows_env_path("ProgramFiles(x86)").map(|path| path.join("Warp").join("warp.exe"));
        let path = installation
            .filter(|path| file_exists(path))
            .or_else(|| local.filter(|path| file_exists(path)))
            .or_else(|| program_files.filter(|path| file_exists(path)))
            .or_else(|| program_files_x86.filter(|path| file_exists(path)));
        if let Some(path) = path {
            terminals.push(WindowsTerminal {
                name: "Warp",
                program: path,
                args: Vec::new(),
            });
        }
    }
    let system32 = system_root.join("System32");
    let wsl = system32.join("wsl.exe");
    let wslconfig = system32.join("wslconfig.exe");
    if file_exists(&wsl) && file_exists(&wslconfig) {
        let output = tokio::process::Command::new(&wslconfig)
            .arg("/list")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .await;
        if output.is_ok_and(|status| status.success()) {
            terminals.push(WindowsTerminal {
                name: "WSL",
                program: wsl,
                args: Vec::new(),
            });
        }
    }
    if let Some(value) = metadata_string(&metadata, "alacritty_icon") {
        let path = PathBuf::from(value);
        if file_exists(&path) {
            terminals.push(WindowsTerminal {
                name: "Alacritty",
                program: path,
                args: Vec::new(),
            });
        }
    }
    if let Some(local) = windows_env_path("LocalAppData") {
        let wt = local.join("Microsoft").join("WindowsApps").join("wt.exe");
        if file_exists(&wt) {
            terminals.push(WindowsTerminal {
                name: "Windows Terminal",
                program: wt,
                args: Vec::new(),
            });
        }
        let fluent = local
            .join("Microsoft")
            .join("WindowsApps")
            .join("flute.exe");
        if file_exists(&fluent) {
            terminals.push(WindowsTerminal {
                name: "Fluent Terminal",
                program: fluent,
                args: Vec::new(),
            });
        }
    }
    for terminal in &mut terminals {
        terminal.args.shrink_to_fit();
    }
    Ok(terminals)
}

#[cfg(windows)]
async fn available_windows_terminals() -> Result<Value> {
    let terminals: Vec<_> = resolve_windows_terminals()
        .await?
        .into_iter()
        .map(|terminal| json!({"name": terminal.name, "path": terminal.program}))
        .collect();
    Ok(json!({"terminals": terminals}))
}

#[cfg(windows)]
async fn launch_windows_terminal(name: String, directory: PathBuf) -> Result<Value> {
    let terminal = resolve_windows_terminals()
        .await?
        .into_iter()
        .find(|terminal| terminal.name == name)
        .context("Unknown terminal")?;
    let mut command = tokio::process::Command::new(&terminal.program);
    command
        .current_dir(&directory)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    match terminal.name {
        "PowerShell Core" => {
            command.arg("-WorkingDirectory").arg(&directory);
        }
        "Hyper" => {
            command.arg(&directory);
        }
        "Alacritty" => {
            command.arg("--working-directory").arg(&directory);
        }
        "Git Bash" => {
            command.arg(format!("--cd={}", directory.display()));
        }
        "Cygwin" => {
            command
                .arg("/bin/sh")
                .arg("-lc")
                .arg("cd -- \"$(cygpath -- \"$GITHUB_DESKTOP_CYGWIN_OPEN_PATH\")\" && exec bash")
                .env("GITHUB_DESKTOP_CYGWIN_OPEN_PATH", &directory);
        }
        "Warp" => {
            command.arg(format!(
                "warp://action/new_tab?path=\"{}\"",
                directory.display()
            ));
        }
        "Command Prompt" => {
            command.args(&terminal.args);
        }
        "Windows Terminal" => {
            command.arg("-d").arg(".");
        }
        "Fluent Terminal" => {
            command.arg("new");
        }
        _ => {}
    }
    cancellation::Cancellation::current().check()?;
    let mut child = command.spawn().context("launch configured terminal")?;
    match tokio::time::timeout(std::time::Duration::from_millis(200), child.wait()).await {
        Ok(Ok(status)) if !status.success() => {
            bail!("Terminal exited unsuccessfully. Check its installation and settings.")
        }
        Ok(Err(error)) => return Err(error).context("wait for terminal launch"),
        Ok(Ok(_)) => return Ok(json!({"launched": true})),
        Err(_) => {}
    }
    tokio::spawn(async move {
        let _ = child.wait().await;
    });
    Ok(json!({"launched": true}))
}

fn executable(path: &Path) -> bool {
    let Ok(metadata) = path.metadata() else {
        return false;
    };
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
}

/// List only known terminals installed on the host.
pub async fn available_terminals() -> Result<Value> {
    #[cfg(target_os = "macos")]
    return available_mac_terminals().await;
    #[cfg(windows)]
    return available_windows_terminals().await;
    #[cfg(all(not(target_os = "macos"), not(windows)))]
    cancellation::blocking(|| {
        let terminals: Vec<_> = TERMINALS
            .iter()
            .filter(|item| executable(Path::new(item.program)))
            .map(|item| json!({"name": item.name, "path": item.program}))
            .collect();
        Ok(json!({"terminals": terminals}))
    })
    .await
}

/// Launch only from a repository already saved in the native registry.
pub async fn open_registered_terminal(
    registry: Registry,
    repository_path: PathBuf,
    name: String,
    directory: PathBuf,
) -> Result<Value> {
    ensure!(
        repository_path.is_absolute(),
        "repository path must be absolute"
    );
    let canonical = cancellation::blocking(move || {
        repository_path
            .canonicalize()
            .context("resolve repository root")
    })
    .await?;
    let root = canonical.clone();
    let saved = cancellation::blocking(move || registry.record_for_path(&root)).await?;
    ensure!(
        saved.is_some(),
        "Repository is not saved in the native registry; add it before opening a terminal"
    );
    let repository = Repository::open(&canonical).await?;
    ensure!(
        repository.path() == canonical,
        "select a repository root, not a nested path"
    );
    repository.open_terminal(name, directory).await
}

/// Launch a validated custom terminal from a repository saved in the native registry.
pub async fn open_registered_custom_terminal(
    registry: Registry,
    repository_path: PathBuf,
    terminal: DesktopCustomTerminal,
    directory: PathBuf,
) -> Result<Value> {
    ensure!(
        repository_path.is_absolute(),
        "repository path must be absolute"
    );
    let canonical = cancellation::blocking(move || {
        repository_path
            .canonicalize()
            .context("resolve repository root")
    })
    .await?;
    let root = canonical.clone();
    let saved = cancellation::blocking(move || registry.record_for_path(&root)).await?;
    ensure!(
        saved.is_some(),
        "Repository is not saved in the native registry; add it before opening a terminal"
    );
    let repository = Repository::open(&canonical).await?;
    ensure!(
        repository.path() == canonical,
        "select a repository root, not a nested path"
    );
    repository.open_custom_terminal(terminal, directory).await
}

impl Repository {
    /// Open a known terminal in an existing directory within the repository.
    pub async fn open_terminal(&self, name: String, directory: PathBuf) -> Result<Value> {
        ensure!(
            !name.is_empty() && name.len() <= 256 && !name.chars().any(char::is_control),
            "invalid terminal name"
        );
        #[cfg(all(not(target_os = "macos"), not(windows)))]
        let terminal = TERMINALS
            .iter()
            .copied()
            .find(|item| item.name == name)
            .context("Unknown terminal")?;
        #[cfg(all(not(target_os = "macos"), not(windows)))]
        ensure!(
            executable(Path::new(terminal.program)),
            "Selected terminal was not found"
        );
        let root = self.path().to_owned();
        let directory =
            cancellation::blocking(move || confined_directory(&root, &directory)).await?;
        #[cfg(target_os = "macos")]
        return launch_mac_terminal(name, directory).await;
        #[cfg(windows)]
        return launch_windows_terminal(name, directory).await;
        #[cfg(all(not(target_os = "macos"), not(windows)))]
        launch_terminal(terminal, directory).await
    }

    /// Open a validated custom terminal in an existing directory within the repository.
    pub async fn open_custom_terminal(
        &self,
        terminal: DesktopCustomTerminal,
        directory: PathBuf,
    ) -> Result<Value> {
        let root = self.path().to_owned();
        let directory =
            cancellation::blocking(move || confined_directory(&root, &directory)).await?;
        launch_custom_terminal(terminal, directory).await
    }
}

fn confined_directory(root: &Path, directory: &Path) -> Result<PathBuf> {
    let root = root.canonicalize().context("resolve repository root")?;
    ensure!(
        directory.is_absolute(),
        "terminal directory must be absolute"
    );
    let directory = directory
        .canonicalize()
        .context("resolve terminal directory")?;
    ensure!(
        directory.starts_with(&root) && directory.is_dir(),
        "terminal directory must be within the selected repository"
    );
    Ok(directory)
}

async fn launch_terminal(terminal: Terminal, directory: PathBuf) -> Result<Value> {
    let mut command = tokio::process::Command::new(terminal.program);
    command
        .current_dir(&directory)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if terminal.use_cwd {
        command.args(terminal.args);
    } else if terminal.args.last() == Some(&"--working-directory=") {
        command.args(&terminal.args[..terminal.args.len() - 1]);
        let mut option = std::ffi::OsString::from("--working-directory=");
        option.push(&directory);
        command.arg(option);
    } else {
        command.args(terminal.args).arg(&directory);
    }
    #[cfg(unix)]
    command.process_group(0);
    cancellation::Cancellation::current().check()?;
    let mut child = command.spawn().context("launch configured terminal")?;
    match tokio::time::timeout(std::time::Duration::from_millis(200), child.wait()).await {
        Ok(Ok(status)) if !status.success() => {
            bail!("Terminal exited unsuccessfully. Check its installation and settings.")
        }
        Ok(Err(error)) => return Err(error).context("wait for terminal launch"),
        Ok(Ok(_)) => return Ok(json!({"launched": true})),
        Err(_) => {}
    }
    tokio::spawn(async move {
        let _ = child.wait().await;
    });
    Ok(json!({"launched": true}))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn terminal_directory_must_be_a_directory_inside_the_repository() {
        use std::os::unix::fs::symlink;
        let root =
            std::env::temp_dir().join(format!("desktop-terminal-path-{}", uuid::Uuid::new_v4()));
        let repository = root.join("repository");
        let nested = repository.join("nested");
        let outside = root.join("repository-other");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(repository.join("file"), "x").unwrap();
        symlink(&outside, repository.join("link-out")).unwrap();
        assert_eq!(
            confined_directory(&repository, &nested).unwrap(),
            nested.canonicalize().unwrap()
        );
        assert!(confined_directory(&repository, Path::new("nested")).is_err());
        assert!(confined_directory(&repository, &outside).is_err());
        assert!(confined_directory(&repository, &repository.join("link-out")).is_err());
        assert!(confined_directory(&repository, &repository.join("file")).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn custom_terminal_receives_literal_confined_target_arguments() {
        let root =
            std::env::temp_dir().join(format!("desktop-custom-terminal-{}", uuid::Uuid::new_v4()));
        let repository = root.join("repo with spaces");
        let nested = repository.join("nested directory");
        std::fs::create_dir_all(&nested).unwrap();
        assert!(
            std::process::Command::new("git")
                .args(["init", "-q"])
                .arg(&repository)
                .status()
                .unwrap()
                .success()
        );
        let script = root.join("custom terminal");
        let output = root.join("arguments");
        let marker = root.join("injected");
        std::fs::write(
            &script,
            format!(
                "#!/bin/sh\nprintf '%s\\n' \"$@\" > '{}'\n",
                output.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).unwrap();
        let repo = Repository::open(&repository).await.unwrap();
        repo.open_custom_terminal(
            DesktopCustomTerminal {
                program: script.to_str().unwrap().into(),
                args: vec![
                    "literal".into(),
                    "--open=%TARGET_PATH%".into(),
                    format!("$(touch {})", marker.display()),
                    "before%TARGET_PATH%after%TARGET_PATH%".into(),
                    "\"%TARGET_PATH%\"".into(),
                ],
                bundle_id: None,
            },
            nested.clone(),
        )
        .await
        .unwrap();
        let target = nested.canonicalize().unwrap();
        let target = target.to_str().unwrap();
        assert_eq!(
            std::fs::read_to_string(&output).unwrap(),
            format!(
                "literal\n--open={target}\n$(touch {})\nbefore{target}after{target}\n{target}\n",
                marker.display()
            )
        );
        assert!(!marker.exists());
        assert!(
            repo.open_custom_terminal(
                DesktopCustomTerminal {
                    program: script.to_str().unwrap().into(),
                    args: vec!["%TARGET_PATH%".into()],
                    bundle_id: None,
                },
                root.clone(),
            )
            .await
            .is_err()
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn terminal_receives_literal_repository_path_and_runs_at_its_root() {
        let root = std::env::temp_dir().join(format!("desktop-terminal-{}", uuid::Uuid::new_v4()));
        let repository = root.join("repo with spaces ; dollar $()");
        std::fs::create_dir_all(&repository).unwrap();
        let root = root.canonicalize().unwrap();
        let repository = root.join("repo with spaces ; dollar $()");
        let script = root.join("terminal");
        let output = root.join("result");
        std::fs::write(
            &script,
            format!(
                "#!/bin/sh\nprintf '%s\\n' \"$PWD\" \"$@\" > '{}'\n",
                output.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).unwrap();
        let program: &'static str =
            Box::leak(script.to_string_lossy().into_owned().into_boxed_str());
        let terminal = Terminal {
            name: "fixture",
            program,
            args: &["--working-directory"],
            use_cwd: false,
        };
        launch_terminal(terminal, repository.clone()).await.unwrap();
        assert_eq!(
            std::fs::read_to_string(output).unwrap(),
            format!(
                "{}\n--working-directory\n{}\n",
                repository.display(),
                repository.display()
            )
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn unknown_terminal_names_cannot_launch_a_program() {
        let root =
            std::env::temp_dir().join(format!("desktop-terminal-repo-{}", uuid::Uuid::new_v4()));
        let result = std::process::Command::new("git")
            .args(["-c", "init.templateDir=", "init", "-q"])
            .arg(&root)
            .status()
            .unwrap();
        assert!(result.success());
        let repository = Repository::open(&root).await.unwrap();
        assert!(
            repository
                .open_terminal("/bin/sh".into(), root.clone())
                .await
                .is_err()
        );
        assert!(
            repository
                .open_terminal("invalid\nname".into(), root.clone())
                .await
                .is_err()
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn explicit_terminal_requests_require_a_saved_repository() {
        let root = std::env::temp_dir().join(format!(
            "desktop-terminal-registry-{}",
            uuid::Uuid::new_v4()
        ));
        let repository = root.join("repository");
        std::fs::create_dir_all(&root).unwrap();
        assert!(
            std::process::Command::new("git")
                .args(["-c", "init.templateDir=", "init", "-q"])
                .arg(&repository)
                .status()
                .unwrap()
                .success()
        );
        let registry = Registry::new(root.join("registry.json"));
        let error = open_registered_terminal(
            registry.clone(),
            repository.clone(),
            "/bin/sh".into(),
            repository.clone(),
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("not saved"));
        registry
            .add(repository.clone().canonicalize().unwrap(), false)
            .unwrap();
        let error = open_registered_terminal(
            registry.clone(),
            repository.clone(),
            "/bin/sh".into(),
            repository,
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("Unknown terminal"));
        assert!(registry.read().unwrap().selected.is_none());
        std::fs::remove_dir_all(root).unwrap();
    }
}
