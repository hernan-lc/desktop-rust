// Shared offline Git LFS integration fixture and helpers.
// Each integration-test crate uses a different subset of these helpers.
#![allow(dead_code)]
pub use serde_json::{Value, json};
pub use sha2::{Digest, Sha256};
pub use std::{
    ffi::{OsStr, OsString},
    fs,
    io::Write,
    path::PathBuf,
    process::{Command, Output, Stdio},
};

pub struct Scratch {
    pub root: PathBuf,
    pub path: OsString,
}
impl Scratch {
    pub fn new() -> Option<Self> {
        let supplied = std::env::var_os("GIT_LFS_BIN").map(PathBuf::from);
        let binary = supplied.clone().or_else(|| {
            std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
                .map(|dir| {
                    dir.join(if cfg!(windows) {
                        "git-lfs.exe"
                    } else {
                        "git-lfs"
                    })
                })
                .find(|path| path.is_file())
        });
        let Some(binary) = binary else {
            assert!(
                std::env::var_os("DESKTOP_TEST_REQUIRE_LFS").is_none(),
                "Git LFS is required; set GIT_LFS_BIN"
            );
            eprintln!("skipping LFS integration: set GIT_LFS_BIN to git-lfs");
            return None;
        };
        let binary = fs::canonicalize(binary).expect("resolve Git LFS binary");
        assert!(
            Command::new(&binary)
                .arg("version")
                .status()
                .expect("run Git LFS")
                .success(),
            "Git LFS is unavailable"
        );
        let mut paths = vec![binary.parent().unwrap().to_owned()];
        paths.extend(std::env::split_paths(
            &std::env::var_os("PATH").unwrap_or_default(),
        ));
        let path = std::env::join_paths(paths).expect("construct test PATH");
        let root = desktop_core::display_canonical(std::env::temp_dir().canonicalize().unwrap())
            .join(format!("desktop-lfs-diffs-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        Some(Self { root, path })
    }
}
macro_rules! require_scratch {
    ($name:ident) => {
        let Some($name) = Scratch::new() else {
            return;
        };
    };
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

pub struct Fixture<'a> {
    pub scratch: &'a Scratch,
    pub repo: PathBuf,
    pub path: OsString,
    pub exec_path: Option<PathBuf>,
    pub literal_pathspecs: bool,
}
impl<'a> Fixture<'a> {
    pub fn new(scratch: &'a Scratch, name: &str, options: &[&str]) -> Self {
        let f = Self::unconfigured(scratch, OsStr::new(name), options);
        assert_eq!(f.rpc(json!({"method":"lfs_install"}), true)["code"], 0);
        f.git(&["lfs", "track", "*.lfs"]);
        f
    }
    pub fn unconfigured(scratch: &'a Scratch, name: &OsStr, options: &[&str]) -> Self {
        let f = Self {
            scratch,
            repo: scratch.root.join(name),
            path: scratch.path.clone(),
            exec_path: None,
            literal_pathspecs: false,
        };
        let output = f
            .command("git")
            .args(["init", "-q", "-b", "main"])
            .args(options)
            .arg(&f.repo)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        f.git(&["config", "user.name", "LFS Diff Test"]);
        f.git(&["config", "user.email", "lfs@example.invalid"]);
        f.git(&["config", "commit.gpgsign", "false"]);
        f
    }
    pub fn command(&self, exe: &str) -> Command {
        let mut command = Command::new(exe);
        command
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE")
            .env_remove("GIT_CONFIG_COUNT")
            .env_remove("GIT_CONFIG_SYSTEM")
            .env_remove("GIT_CONFIG_PARAMETERS")
            .env_remove("GIT_EXEC_PATH")
            .env("PATH", &self.path)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", self.scratch.root.join("global"))
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_ASKPASS", "false")
            .env("SSH_ASKPASS", "false")
            .env("GIT_EDITOR", "true");
        if let Some(path) = &self.exec_path {
            command.env("GIT_EXEC_PATH", path);
        }
        if self.literal_pathspecs {
            command.env("GIT_LITERAL_PATHSPECS", "1");
        }
        command
    }
    pub fn git_os(&self, args: &[&OsStr], success: bool) -> Output {
        let output = self
            .command("git")
            .arg("-C")
            .arg(&self.repo)
            .args(args)
            .output()
            .unwrap();
        assert_eq!(
            output.status.success(),
            success,
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        output
    }
    pub fn git(&self, args: &[&str]) -> Output {
        self.git_os(&args.iter().map(OsStr::new).collect::<Vec<_>>(), true)
    }
    pub fn rpc(&self, value: Value, success: bool) -> Value {
        let mut child = self
            .command(env!("CARGO_BIN_EXE_desktop-rs"))
            .arg("-C")
            .arg(&self.repo)
            .args(["repo", "-"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(value.to_string().as_bytes())
            .unwrap();
        let output = child.wait_with_output().unwrap();
        assert_eq!(
            output.status.success(),
            success,
            "{value}: stdout={} stderr={}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        if !success {
            return Value::Null;
        }
        let result: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(
            result.get("code").and_then(Value::as_i64).unwrap_or(0),
            0,
            "{result}"
        );
        result
    }
    pub fn cli(&self, args: &[&str], success: bool) -> Output {
        let output = self
            .command(env!("CARGO_BIN_EXE_desktop-rs"))
            .arg("-C")
            .arg(&self.repo)
            .args(args)
            .output()
            .unwrap();
        assert_eq!(
            output.status.success(),
            success,
            "{args:?}: stdout={} stderr={}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        output
    }
    #[cfg(unix)]
    pub fn discard(&self, path: Value) -> String {
        let preview = self.rpc(json!({"method":"discard_preview","path":path}), true);
        let result = self.rpc(
            json!({"method":"discard","path":path,"basis":preview["basis"]}),
            true,
        );
        result["undo_id"].as_str().unwrap().to_owned()
    }
    #[cfg(unix)]
    pub fn undo(&self, id: &str, success: bool) {
        self.rpc(json!({"method":"undo_discard","undo_id":id}), success);
    }
    pub fn detail(&self, path: Value, staged: bool) -> Value {
        self.rpc(
            json!({"method":"diff_detail","path":path,"staged":staged}),
            true,
        )
    }
    pub fn select(&self, path: Value, view: &Value, lines: Vec<Value>, success: bool) {
        self.rpc(json!({"method":"select_diff","path":path,"staged":view["staged"],"basis":view["basis"],"lines":lines}), success);
    }
    pub fn select_all(&self, path: Value, view: &Value) {
        self.select(path, view, changes(view, None), true);
    }
    pub fn commit(&self) {
        self.git(&["add", "--all"]);
        self.git(&["commit", "-qm", "checkpoint"]);
    }
    pub fn media(&self) -> PathBuf {
        let result = self.git(&["lfs", "env"]);
        let bytes = result
            .stdout
            .split(|b| *b == b'\n')
            .find_map(|line| line.strip_prefix(b"LocalMediaDir="))
            .expect("LFS media directory");
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStringExt;
            PathBuf::from(OsString::from_vec(bytes.to_vec()))
        }
        #[cfg(not(unix))]
        {
            PathBuf::from(String::from_utf8(bytes.to_vec()).unwrap())
        }
    }
    pub fn cache(&self, data: &[u8]) -> PathBuf {
        let oid = format!("{:x}", Sha256::digest(data));
        self.media().join(&oid[..2]).join(&oid[2..4]).join(&oid)
    }
    pub fn index_os(&self, name: &OsStr) -> Vec<u8> {
        let mut arg = OsString::from(":");
        arg.push(name);
        let output = self.git_os(&[OsStr::new("show"), &arg], true).stdout;
        if output.is_empty() {
            return Vec::new();
        }
        let text = String::from_utf8(output).unwrap();
        let oid = text
            .lines()
            .find_map(|line| line.strip_prefix("oid sha256:"))
            .expect("LFS pointer");
        fs::read(self.media().join(&oid[..2]).join(&oid[2..4]).join(oid)).unwrap()
    }
    pub fn index(&self, name: &str) -> Vec<u8> {
        self.index_os(OsStr::new(name))
    }
}
pub fn changes(view: &Value, hunk: Option<usize>) -> Vec<Value> {
    view["hunks"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
        .filter(|(index, _)| hunk.is_none_or(|wanted| wanted == *index))
        .flat_map(|(_, hunk)| hunk["lines"].as_array().unwrap())
        .filter(|line| line["kind"] == "added" || line["kind"] == "deleted")
        .map(|line| line["id"].clone())
        .collect()
}

pub fn copy_tree(source: &std::path::Path, target: &std::path::Path) {
    fs::create_dir_all(target).unwrap();
    for entry in fs::read_dir(source).unwrap() {
        let entry = entry.unwrap();
        let destination = target.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_tree(&entry.path(), &destination);
        } else {
            fs::copy(entry.path(), destination).unwrap();
        }
    }
}

pub fn pointer(data: &[u8]) -> String {
    format!(
        "version https://git-lfs.github.com/spec/v1\noid sha256:{:x}\nsize {}\n",
        Sha256::digest(data),
        data.len()
    )
}

pub struct OfflineProbe {
    pub url: String,
    pub contacts: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    pub stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    pub worker: Option<std::thread::JoinHandle<()>>,
}
impl OfflineProbe {
    pub fn new() -> Self {
        use std::{
            net::TcpListener,
            sync::{
                Arc,
                atomic::{AtomicBool, AtomicUsize, Ordering},
            },
            thread,
            time::Duration,
        };
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let url = format!("http://{}/objects", listener.local_addr().unwrap());
        let contacts = Arc::new(AtomicUsize::new(0));
        let stop = Arc::new(AtomicBool::new(false));
        let thread_contacts = contacts.clone();
        let thread_stop = stop.clone();
        let worker = thread::spawn(move || {
            loop {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        thread_contacts.fetch_add(1, Ordering::Relaxed);
                        let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        if thread_stop.load(Ordering::Acquire) {
                            break;
                        }
                        thread::sleep(Duration::from_millis(5));
                    }
                    Err(error) => panic!("offline probe failed: {error}"),
                }
            }
        });
        Self {
            url,
            contacts,
            stop,
            worker: Some(worker),
        }
    }
    pub fn assert_offline(&self) {
        std::thread::sleep(std::time::Duration::from_millis(20));
        assert_eq!(self.contacts.load(std::sync::atomic::Ordering::Acquire), 0);
    }
    pub fn finish(mut self) {
        self.stop.store(true, std::sync::atomic::Ordering::Release);
        self.worker.take().unwrap().join().unwrap();
        assert_eq!(
            self.contacts.load(std::sync::atomic::Ordering::Acquire),
            0,
            "LFS preview contacted the server"
        );
    }
}
impl Drop for OfflineProbe {
    fn drop(&mut self) {
        self.stop.store(true, std::sync::atomic::Ordering::Release);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}

pub(crate) use require_scratch;
