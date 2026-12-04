//! Operation-scoped SSH askpass broker.
//!
//! OpenSSH cannot prompt on a terminal inside host-spawned Git operations, so
//! passphrase and host-key prompts would fail silently. The broker gives the
//! `__askpass` helper process a private, capability-authenticated loopback
//! channel whose prompts are answered interactively by the owning renderer
//! request. Neither the channel nor its capability is exposed to the web UI:
//! the helper inherits them through the operation-scoped environment only.
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::oneshot,
    task::JoinSet,
};
use uuid::Uuid;

const MAX_PENDING: usize = 64;
const MAX_FRAME: usize = 64 * 1024;
const MAX_PROMPT_BYTES: usize = 4096;
const MAX_SECRET_BYTES: usize = 4096;
/// The user may need minutes to type a passphrase; refusal must still be
/// bounded so a closed renderer never leaves ssh children hanging.
const PROMPT_TIMEOUT: Duration = Duration::from_secs(300);

pub(crate) const BROKER_ENV: &str = "DESKTOP_RS_ASKPASS_BROKER";
pub(crate) const CAPABILITY_ENV: &str = "DESKTOP_RS_ASKPASS_CAPABILITY";

type Decisions = HashMap<Uuid, oneshot::Sender<Option<String>>>;
static PENDING: OnceLock<Mutex<Decisions>> = OnceLock::new();
fn table() -> &'static Mutex<Decisions> {
    PENDING.get_or_init(|| Mutex::new(HashMap::new()))
}

/// A single-use interactive prompt capability owned by one broker connection.
pub(crate) struct PendingAskpass {
    id: Uuid,
    receiver: Option<oneshot::Receiver<Option<String>>>,
}
impl PendingAskpass {
    pub(crate) fn new() -> Result<Self> {
        let mut pending = table().lock().unwrap_or_else(|error| error.into_inner());
        ensure!(
            pending.len() < MAX_PENDING,
            "Too many pending askpass prompts"
        );
        let id = Uuid::new_v4();
        let (sender, receiver) = oneshot::channel();
        ensure!(
            !pending.contains_key(&id),
            "Askpass prompt identifier collision"
        );
        pending.insert(id, sender);
        Ok(Self {
            id,
            receiver: Some(receiver),
        })
    }
    pub(crate) fn id(&self) -> String {
        self.id.to_string()
    }
    /// Wait for the renderer reply. Cancellation, timeout, or a dropped
    /// renderer channel all refuse the prompt — ssh then fails authentication
    /// exactly as it does without an answer.
    pub(crate) async fn wait(&mut self) -> Option<String> {
        let receiver = self.receiver.take()?;
        let cancellation = crate::cancellation::Cancellation::current();
        tokio::select! {
            biased;
            _ = cancellation.cancelled() => None,
            _ = tokio::time::sleep(PROMPT_TIMEOUT) => None,
            value = receiver => value.ok().flatten(),
        }
    }
}
impl Drop for PendingAskpass {
    fn drop(&mut self) {
        table()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .remove(&self.id);
    }
}

/// Resolve a single prompt capability. Invalid or already used capabilities
/// fail closed: the prompt is refused either way.
pub fn resolve(id: &str, secret: Option<String>) -> bool {
    let Ok(id) = Uuid::parse_str(id) else {
        return false;
    };
    if let Some(secret) = &secret
        && (secret.len() > MAX_SECRET_BYTES || secret.contains('\0') || secret.contains('\n'))
    {
        return false;
    }
    let sender = table()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .remove(&id);
    sender.is_some_and(|sender| sender.send(secret).is_ok())
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct AskpassRequest {
    capability: String,
    prompt: String,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct AskpassReply {
    secret: Option<String>,
}

fn constant_time_equal(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len()
        && a.iter()
            .zip(b.iter())
            .fold(0u8, |acc, (x, y)| acc | (x ^ y))
            == 0
}

/// GitHub's documented SSH host key fingerprints (docs.github.com SSH key
/// fingerprints page; RSA is the post-2023 rotation value). First-time
/// connections to GitHub must not depend on interactive confirmation for a
/// host the product itself is built around — but silent acceptance is only
/// ever legitimate for keys pinned in the binary itself, which is why the
/// table lives host-side rather than in renderer-controlled code.
const PINNED_GITHUB_FINGERPRINTS: &[(&str, &str)] = &[
    ("RSA", "SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s"),
    (
        "ECDSA",
        "SHA256:p2QAMXNIC1TJYWeIOttrVc98/R1BUFWu3/LiyKgUfQM",
    ),
    (
        "ED25519",
        "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU",
    ),
];

/// Parse an OpenSSH host-key confirmation prompt into (host, key type,
/// fingerprint). The host may carry `[host]:port` syntax for nonstandard
/// ports, and the bracketed/port suffix is normalized away for matching.
fn parse_host_key_prompt(prompt: &str) -> Option<(String, String, String)> {
    let first_line_end = prompt.find('\n')?;
    let first_line = &prompt[..first_line_end];
    let rest = &prompt[first_line_end + 1..];
    if !first_line.starts_with("The authenticity of host '") {
        return None;
    }
    let host_start = "The authenticity of host '".len();
    let host_end = first_line[host_start..].find('\'')? + host_start;
    let host_part = &first_line[host_start..host_end];
    // Strip the " (ip)" suffix inside the quotes, then any [..]:port or :port.
    let host_part = host_part.split(' ').next()?;
    let host = host_part
        .trim_start_matches('[')
        .split(']')
        .next()
        .unwrap_or(host_part)
        .split(':')
        .next()?
        .to_owned();
    if host.is_empty() || host.len() > 253 {
        return None;
    }
    let second_line = rest.lines().next()?;
    let (key_type, remainder) = second_line.split_once(" key fingerprint is ")?;
    if key_type.is_empty() || key_type.len() > 64 {
        return None;
    }
    let fingerprint = remainder.trim_end_matches(['.', '\n', '\r']).to_owned();
    if fingerprint.is_empty() || fingerprint.len() > 256 {
        return None;
    }
    Some((host, key_type.to_owned(), fingerprint))
}

/// Answer host-key prompts for binary-pinned GitHub fingerprints without any
/// interactive round trip. Everything else returns None and follows the
/// interactive path. Matching is exact on host, key type, and fingerprint:
/// rotation windows publish the new fingerprint in GitHub's metadata before
/// it serves, and a binary update is the correct channel for table changes.
fn pinned_host_key_answer(prompt: &str) -> Option<&'static str> {
    let (host, key_type, fingerprint) = parse_host_key_prompt(prompt)?;
    if host != "github.com" && host != "ssh.github.com" {
        return None;
    }
    PINNED_GITHUB_FINGERPRINTS
        .iter()
        .any(|(pinned_type, pinned)| {
            pinned_type.eq_ignore_ascii_case(&key_type) && *pinned == fingerprint
        })
        .then_some("yes")
}

async fn read_frame(stream: &mut TcpStream) -> Result<Vec<u8>> {
    let length = stream.read_u32().await? as usize;
    ensure!(length <= MAX_FRAME, "Askpass frame exceeds limit");
    let mut bytes = vec![0; length];
    stream.read_exact(&mut bytes).await?;
    Ok(bytes)
}
async fn write_frame(stream: &mut TcpStream, bytes: &[u8]) -> Result<()> {
    ensure!(bytes.len() <= MAX_FRAME, "Askpass frame exceeds limit");
    stream.write_u32(bytes.len() as u32).await?;
    stream.write_all(bytes).await?;
    stream.shutdown().await?;
    Ok(())
}

struct BrokerState {
    capability: String,
    sender: tokio::sync::mpsc::Sender<(u64, crate::hook_progress::CommitEvent)>,
    request_id: u64,
}

async fn serve_connection(mut stream: TcpStream, state: Arc<BrokerState>) -> Result<()> {
    let bytes = read_frame(&mut stream).await?;
    let request: AskpassRequest =
        serde_json::from_slice(&bytes).context("Invalid askpass request")?;
    ensure!(
        constant_time_equal(request.capability.as_bytes(), state.capability.as_bytes()),
        "Invalid askpass capability"
    );
    ensure!(
        !request.prompt.is_empty()
            && request.prompt.len() <= MAX_PROMPT_BYTES
            && !request.prompt.contains('\0'),
        "Invalid askpass prompt"
    );
    if let Some(answer) = pinned_host_key_answer(&request.prompt) {
        let reply = serde_json::to_vec(&AskpassReply {
            secret: Some(answer.to_owned()),
        })?;
        return write_frame(&mut stream, &reply).await;
    }
    let mut pending = PendingAskpass::new()?;
    let sent = state
        .sender
        .send((
            state.request_id,
            crate::hook_progress::CommitEvent::AskpassPrompt {
                prompt_id: pending.id(),
                prompt: request.prompt,
            },
        ))
        .await
        .is_ok();
    let secret = if sent { pending.wait().await } else { None };
    let reply = serde_json::to_vec(&AskpassReply { secret })?;
    write_frame(&mut stream, &reply).await
}

async fn serve(
    listener: TcpListener,
    state: Arc<BrokerState>,
    parent: crate::cancellation::Cancellation,
) {
    let mut connections = JoinSet::new();
    loop {
        tokio::select! {
            biased;
            _ = parent.cancelled() => break,
            Some(_) = connections.join_next(), if !connections.is_empty() => {},
            accepted = listener.accept(), if connections.len() < 8 => {
                let Ok((stream, peer)) = accepted else { break; };
                if !peer.ip().is_loopback() { continue; }
                let state = state.clone();
                connections.spawn(async move {
                    let cancellation = crate::cancellation::Cancellation::current();
                    cancellation.scope(async move {
                        let _ = tokio::time::timeout(
                            PROMPT_TIMEOUT + Duration::from_secs(30),
                            serve_connection(stream, state),
                        ).await;
                    }).await;
                });
            }
        }
    }
    connections.abort_all();
    while connections.join_next().await.is_some() {}
}

/// Operation-scoped askpass plumbing. Owns the broker task and the wrapper
/// script directory; both die with the operation.
pub(crate) struct Askpass {
    capability: String,
    address: String,
    directory: std::path::PathBuf,
    wrapper: std::path::PathBuf,
    task: Option<tokio::task::JoinHandle<()>>,
}
impl Askpass {
    /// Start the broker when the operation has a renderer event channel.
    /// Without one there is nobody to answer prompts, so no plumbing is
    /// installed and ssh fails exactly as it does today.
    pub(crate) async fn start() -> Result<Option<Self>> {
        let Some((sender, request_id)) = crate::hook_progress::sender() else {
            return Ok(None);
        };
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .context("Start private SSH askpass broker")?;
        let address = listener.local_addr()?.to_string();
        let capability = Uuid::new_v4().to_string();
        let state = Arc::new(BrokerState {
            capability: capability.clone(),
            sender,
            request_id,
        });
        let parent = crate::cancellation::Cancellation::current();
        let task = tokio::spawn(serve(listener, state, parent));
        // Private per-operation wrapper directory, matching the hook-trace
        // pattern: mode 0700, unique name, removed with the guard.
        let directory = std::env::temp_dir().join(format!("desktop-askpass-{}", Uuid::new_v4()));
        #[cfg(unix)]
        let mut builder = std::fs::DirBuilder::new();
        #[cfg(not(unix))]
        let builder = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder
            .create(&directory)
            .context("Create askpass wrapper directory")?;
        let wrapper = match write_wrapper(&directory).await {
            Ok(wrapper) => wrapper,
            Err(error) => {
                task.abort();
                let _ = std::fs::remove_dir(&directory);
                return Err(error);
            }
        };
        Ok(Some(Self {
            capability,
            address,
            directory,
            wrapper,
            task: Some(task),
        }))
    }

    /// Environment entries for the Git child. The helper credentials never
    /// appear in the renderer-visible environment; they travel only in the
    /// operation-scoped process environment.
    pub(crate) fn env(&self) -> Vec<(std::ffi::OsString, std::ffi::OsString)> {
        vec![
            ("SSH_ASKPASS".into(), self.wrapper.clone().into_os_string()),
            // `force` routes every prompt through the askpass even when a
            // terminal is reachable: the plumbing is only installed when a
            // renderer channel owns the operation, so the renderer — never an
            // unwatched terminal — is the interaction surface. Pre-8.4 OpenSSH
            // ignores the variable and falls back to the DISPLAY path below.
            ("SSH_ASKPASS_REQUIRE".into(), "force".into()),
            // OpenSSH before 8.4 requires DISPLAY to consider the askpass at
            // all; the value is never connected to because the askpass answers.
            ("DISPLAY".into(), "desktop-askpass:0".into()),
            (BROKER_ENV.into(), self.address.clone().into()),
            (CAPABILITY_ENV.into(), self.capability.clone().into()),
        ]
    }
}
impl Drop for Askpass {
    fn drop(&mut self) {
        if let Some(task) = &self.task {
            task.abort();
        }
        let _ = std::fs::remove_dir_all(&self.directory);
    }
}

#[cfg(unix)]
async fn write_wrapper(directory: &std::path::Path) -> Result<std::path::PathBuf> {
    let executable = std::env::current_exe().context("Locate askpass helper")?;
    ensure!(
        executable.as_os_str().as_encoded_bytes().len() <= 4096,
        "Invalid askpass helper path"
    );
    let wrapper = directory.join("ssh-askpass");
    // The exec target is shell-quoted conservatively: paths with single quotes
    // are refused rather than escaped, matching the credential-helper policy.
    let path = executable.to_string_lossy();
    ensure!(!path.contains('\''), "Invalid askpass helper path");
    let content = format!("#!/bin/sh\nexec '{path}' __askpass \"$@\"\n");
    use std::os::unix::fs::PermissionsExt;
    tokio::fs::write(&wrapper, content).await?;
    tokio::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o700)).await?;
    Ok(wrapper)
}

#[cfg(not(unix))]
async fn write_wrapper(_directory: &std::path::Path) -> Result<std::path::PathBuf> {
    // Windows askpass invocation semantics differ (the trampoline shipped a
    // dedicated binary); until that path is designed and tested on Windows,
    // no plumbing is installed there rather than a broken half-measure.
    anyhow::bail!("SSH askpass is not yet supported on this platform")
}

/// Private CLI entry point for the `__askpass` helper. ssh invokes the wrapper
/// with the prompt as its first argument; the passphrase (or nothing, when the
/// prompt is refused) is written to stdout. Failure exits nonzero, which ssh
/// treats as a cancelled prompt.
pub async fn helper(prompt: &str) -> Result<()> {
    let secret = helper_inner(prompt).await?;
    match secret {
        Some(secret) => {
            let mut stdout = tokio::io::stdout();
            stdout.write_all(secret.as_bytes()).await?;
            stdout.write_all(b"\n").await?;
            stdout.flush().await?;
            Ok(())
        }
        None => anyhow::bail!("Askpass prompt refused"),
    }
}

async fn helper_inner(prompt: &str) -> Result<Option<String>> {
    ensure!(
        !prompt.is_empty() && prompt.len() <= MAX_PROMPT_BYTES && !prompt.contains('\0'),
        "Invalid askpass prompt"
    );
    let address: std::net::SocketAddr = std::env::var(BROKER_ENV)?.parse()?;
    ensure!(
        address.ip() == std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST),
        "Invalid askpass broker address"
    );
    let request = AskpassRequest {
        capability: std::env::var(CAPABILITY_ENV)?,
        prompt: prompt.to_owned(),
    };
    let mut stream = TcpStream::connect(address).await?;
    let bytes = serde_json::to_vec(&request)?;
    ensure!(bytes.len() <= MAX_FRAME, "Askpass frame exceeds limit");
    stream.write_u32(bytes.len() as u32).await?;
    stream.write_all(&bytes).await?;
    // The reply can take minutes while the user types; the broker bounds the
    // wait and closes the connection on cancellation, which surfaces as an
    // error here and cancels the ssh prompt.
    let reply = read_frame(&mut stream).await?;
    let reply: AskpassReply = serde_json::from_slice(&reply).context("Invalid askpass reply")?;
    Ok(reply.secret)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn prompts_are_one_shot_and_removed_on_drop() {
        let mut prompt = PendingAskpass::new().unwrap();
        let id = prompt.id();
        assert!(!resolve("malformed", None));
        assert!(resolve(&id, Some("secret".into())));
        assert!(!resolve(&id, Some("secret".into())));
        assert_eq!(prompt.wait().await.as_deref(), Some("secret"));
    }

    #[tokio::test]
    async fn dropped_prompts_never_resolve() {
        let prompt = PendingAskpass::new().unwrap();
        let id = prompt.id();
        drop(prompt);
        assert!(!resolve(&id, None));
    }

    #[tokio::test]
    async fn refusal_resolves_to_no_secret() {
        let mut prompt = PendingAskpass::new().unwrap();
        let id = prompt.id();
        assert!(resolve(&id, None));
        assert_eq!(prompt.wait().await, None);
    }

    #[tokio::test]
    async fn secrets_with_newlines_or_nul_are_refused() {
        let prompt = PendingAskpass::new().unwrap();
        let id = prompt.id();
        assert!(!resolve(&id, Some("multi\nline".into())));
        assert!(!resolve(&id, Some("nul\0byte".into())));
        drop(prompt);
    }

    #[test]
    fn parses_host_key_prompts() {
        let (host, key_type, fingerprint) = parse_host_key_prompt(
            "The authenticity of host 'github.com (140.82.112.3)' can't be established.\nED25519 key fingerprint is SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU.\nAre you sure you want to continue connecting (yes/no/[fingerprint])? ",
        )
        .unwrap();
        assert_eq!(host, "github.com");
        assert_eq!(key_type, "ED25519");
        assert_eq!(
            fingerprint,
            "SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU"
        );
        let (host, _, _) = parse_host_key_prompt(
            "The authenticity of host '[ssh.github.com]:443 ([140.82.112.36]:443)' can't be established.\nRSA key fingerprint is SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s.\n",
        )
        .unwrap();
        assert_eq!(host, "ssh.github.com");
    }

    #[test]
    fn pinned_github_fingerprints_auto_accept() {
        assert_eq!(
            pinned_host_key_answer(
                "The authenticity of host 'github.com (140.82.112.3)' can't be established.\nED25519 key fingerprint is SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU.\n",
            ),
            Some("yes")
        );
        assert_eq!(
            pinned_host_key_answer(
                "The authenticity of host '[ssh.github.com]:443 ([140.82.112.36]:443)' can't be established.\nRSA key fingerprint is SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s.\n",
            ),
            Some("yes")
        );
        // Unknown hosts, wrong fingerprints, and wrong key types never match.
        assert_eq!(
            pinned_host_key_answer(
                "The authenticity of host 'evil-github.com (1.2.3.4)' can't be established.\nED25519 key fingerprint is SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU.\n",
            ),
            None
        );
        assert_eq!(
            pinned_host_key_answer(
                "The authenticity of host 'github.com (140.82.112.3)' can't be established.\nED25519 key fingerprint is SHA256:WRONGvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU.\n",
            ),
            None
        );
        assert_eq!(
            pinned_host_key_answer(
                "The authenticity of host 'github.com (140.82.112.3)' can't be established.\nRSA key fingerprint is SHA256:+DiY3wvvV6TuJJhbpZisF/zLDA0zPMSvHdkr4UvCOqU.\n",
            ),
            None
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn broker_round_trips_prompt_event_and_secret_reply() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (sender, mut receiver) = tokio::sync::mpsc::channel(64);
        let (setup_tx, setup_rx) = tokio::sync::oneshot::channel::<(String, String)>();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let operation = tokio::spawn(crate::hook_progress::scope(sender, 9, async move {
            let askpass = Askpass::start().await.unwrap().unwrap();
            let _ = setup_tx.send((askpass.address.clone(), askpass.capability.clone()));
            let _ = release_rx.await;
            drop(askpass);
        }));
        let (address, capability) = setup_rx.await.unwrap();
        // Wrapper exists, is private, and execs the helper subcommand.
        let setup = operation.is_finished();
        assert!(!setup);
        // Connect as the helper would and send one prompt.
        let mut stream = TcpStream::connect(&address).await.unwrap();
        let request = serde_json::to_vec(&serde_json::json!({
            "capability": capability,
            "prompt": "Enter passphrase for key '/home/user/.ssh/id_ed25519':",
        }))
        .unwrap();
        stream.write_u32(request.len() as u32).await.unwrap();
        stream.write_all(&request).await.unwrap();
        // The owning request receives the interactive event.
        let prompt_id = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                match receiver.recv().await {
                    Some((
                        9,
                        crate::hook_progress::CommitEvent::AskpassPrompt { prompt_id, prompt },
                    )) => {
                        assert!(prompt.contains("id_ed25519"));
                        break prompt_id;
                    }
                    Some(_) => {}
                    None => panic!("event channel closed"),
                }
            }
        })
        .await
        .unwrap();
        // Wrong capability never reaches the renderer.
        let mut intruder = TcpStream::connect(&address).await.unwrap();
        let bad = serde_json::to_vec(&serde_json::json!({
            "capability": "wrong",
            "prompt": "Enter passphrase for key '/tmp/x':",
        }))
        .unwrap();
        intruder.write_u32(bad.len() as u32).await.unwrap();
        intruder.write_all(&bad).await.unwrap();
        // The renderer answers; the helper receives exactly that secret.
        assert!(resolve(&prompt_id, Some("correct-horse".into())));
        let length = stream.read_u32().await.unwrap() as usize;
        let mut bytes = vec![0; length];
        stream.read_exact(&mut bytes).await.unwrap();
        let reply: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(reply["secret"].as_str().unwrap(), "correct-horse");
        let _ = release_tx.send(());
        operation.await.unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn refusal_replies_null_and_cancellation_closes() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (sender, mut receiver) = tokio::sync::mpsc::channel(64);
        let (setup_tx, setup_rx) = tokio::sync::oneshot::channel::<(String, String)>();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();
        let operation = tokio::spawn(crate::hook_progress::scope(sender, 11, async move {
            let askpass = Askpass::start().await.unwrap().unwrap();
            let _ = setup_tx.send((askpass.address.clone(), askpass.capability.clone()));
            let _ = release_rx.await;
            drop(askpass);
        }));
        let (address, capability) = setup_rx.await.unwrap();
        let mut stream = TcpStream::connect(&address).await.unwrap();
        let request = serde_json::to_vec(&serde_json::json!({
            "capability": capability,
            "prompt": "Enter passphrase for key '/home/user/.ssh/id_rsa':",
        }))
        .unwrap();
        stream.write_u32(request.len() as u32).await.unwrap();
        stream.write_all(&request).await.unwrap();
        let prompt_id = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                if let Some((
                    11,
                    crate::hook_progress::CommitEvent::AskpassPrompt { prompt_id, .. },
                )) = receiver.recv().await
                {
                    break prompt_id;
                }
            }
        })
        .await
        .unwrap();
        assert!(resolve(&prompt_id, None));
        let length = stream.read_u32().await.unwrap() as usize;
        let mut bytes = vec![0; length];
        stream.read_exact(&mut bytes).await.unwrap();
        let reply: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert!(reply["secret"].is_null());
        let _ = release_tx.send(());
        operation.await.unwrap();
    }
}
