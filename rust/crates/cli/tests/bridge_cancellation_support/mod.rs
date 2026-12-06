// Shared offline bridge cancellation fixture and helpers.
#![allow(dead_code, unused_imports)]

pub use futures_util::{SinkExt, StreamExt};
pub use serde_json::{Value, json};
pub use std::{
    collections::HashMap,
    fs::{self, OpenOptions},
    os::unix::{
        ffi::OsStrExt,
        fs::{PermissionsExt, symlink},
    },
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
pub use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::TcpStream,
    process::Command,
    time::{Instant, sleep, timeout},
};
pub use tokio_tungstenite::{
    MaybeTlsStream, WebSocketStream, connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};

pub struct Fixture {
    pub root: PathBuf,
    pub repo: PathBuf,
    pub log: PathBuf,
}

impl Fixture {
    pub fn new() -> Self {
        let root = desktop_core::display_canonical(std::env::temp_dir().canonicalize().unwrap())
            .join(format!("desktop-bridge-cancel-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let repo = root.join("repo");
        let log = root.join("processes");
        let fixture = Self { root, repo, log };
        fixture.git(&["init", "-q", "-b", "main", fixture.repo.to_str().unwrap()]);
        fixture.repo_git(&["config", "user.name", "Cancellation Test"]);
        fixture.repo_git(&["config", "user.email", "cancel@example.invalid"]);
        fixture.repo_git(&["config", "commit.gpgsign", "false"]);
        fixture
    }

    pub fn command(&self, executable: &str) -> std::process::Command {
        let mut cmd = std::process::Command::new(executable);
        cmd.env("HOME", &self.root)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", self.root.join("gitconfig"))
            .env("GIT_TERMINAL_PROMPT", "0")
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE")
            .env_remove("GIT_CONFIG_COUNT")
            .env_remove("GIT_CONFIG_PARAMETERS");
        cmd
    }

    pub fn git(&self, args: &[&str]) -> String {
        let output = self.command("git").args(args).output().unwrap();
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap()
    }

    pub fn repo_git(&self, args: &[&str]) -> String {
        let mut command = vec!["-C", self.repo.to_str().unwrap()];
        command.extend_from_slice(args);
        self.git(&command)
    }

    pub fn cli(&self, args: &[&str]) -> Value {
        let output = self
            .command(env!("CARGO_BIN_EXE_desktop-rs"))
            .arg("--config")
            .arg(self.root.join("registry.json"))
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "CLI {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        serde_json::from_slice(&output.stdout).unwrap()
    }

    pub fn records(&self) -> Vec<Vec<u32>> {
        fs::read_to_string(&self.log)
            .unwrap_or_default()
            .split_inclusive('\n')
            .filter(|line| line.ends_with('\n'))
            .filter_map(|line| {
                let values: Vec<_> = line
                    .split_whitespace()
                    .filter_map(|value| value.parse().ok())
                    .collect();
                (values.len() == 2).then_some(values)
            })
            .collect()
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        for pid in self.records().into_iter().flatten() {
            if alive(pid) {
                let _ = signal(pid, "KILL");
            }
        }
        let _ = fs::remove_dir_all(&self.root);
    }
}

pub fn signal(pid: u32, name: &str) -> bool {
    std::process::Command::new("kill")
        .args([format!("-{name}"), pid.to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

pub fn alive(pid: u32) -> bool {
    if !signal(pid, "0") {
        return false;
    }
    let pid_text = pid.to_string();
    !std::process::Command::new("ps")
        .args(["-o", "stat=", "-p", pid_text.as_str()])
        .output()
        .is_ok_and(|output| output.stdout.starts_with(b"Z"))
}

pub async fn wait_for(label: &str, mut predicate: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !predicate() {
        assert!(Instant::now() < deadline, "{label}");
        sleep(Duration::from_millis(20)).await;
    }
}

pub fn executable(path: &Path) {
    let program = "#!/bin/sh\nready=\"$CANCELLATION_LOG.$$.ready\"\n(trap '' INT; printf ready > \"$ready\"; exec sleep 60) &\nchild=$!\nwhile [ ! -f \"$ready\" ]; do sleep 0.02; done\nprintf '%s %s\\n' \"$$\" \"$child\" >> \"$CANCELLATION_LOG\"\nwait \"$child\"\n";
    fs::write(path, program).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
}

pub struct Client(pub WebSocketStream<MaybeTlsStream<TcpStream>>);

impl Client {
    pub async fn connect(origin: &str, token: &str) -> Self {
        let address = origin.strip_prefix("http://").unwrap();
        let mut request = format!("ws://{address}/ws").into_client_request().unwrap();
        request
            .headers_mut()
            .insert("Origin", origin.parse().unwrap());
        let (socket, _) = connect_async(request).await.unwrap();
        let mut client = Self(socket);
        client.send(json!({"token":token})).await;
        let ready = client.receive().await;
        assert_eq!(ready["ready"], true);
        assert_eq!(ready["capabilities"]["cancel"], true);
        assert_eq!(ready["capabilities"]["max_pending"], 32);
        client
    }
    pub async fn send(&mut self, value: Value) {
        self.0.send(Message::text(value.to_string())).await.unwrap();
    }
    pub async fn receive(&mut self) -> Value {
        loop {
            let message = timeout(Duration::from_secs(20), self.0.next())
                .await
                .expect("bridge reply timed out")
                .expect("socket closed")
                .expect("socket error");
            if let Message::Text(text) = message {
                let value: Value = serde_json::from_str(&text).unwrap();
                if value.get("event").is_none() {
                    return value;
                }
            }
        }
    }
    pub async fn replies(&mut self, ids: &[u64]) -> HashMap<u64, Value> {
        let mut replies = HashMap::new();
        while ids.iter().any(|id| !replies.contains_key(id)) {
            let value = self.receive().await;
            let id = value["id"].as_u64().expect("reply missing ID");
            assert!(
                replies.insert(id, value).is_none(),
                "duplicate response {id}"
            );
        }
        replies
    }
    pub async fn gh(&mut self, id: u64) {
        self.send(json!({"id":id,"method":"github","request":{"action":{"type":"auth_status"}}}))
            .await;
    }
}
