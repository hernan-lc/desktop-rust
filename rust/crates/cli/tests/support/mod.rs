#![allow(dead_code)]

use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    path::PathBuf,
    process::{Command, Output, Stdio},
};

#[cfg(unix)]
use std::os::unix::ffi::OsStringExt;

pub fn copilot_prebuild_dir() -> String {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        os => os,
    };
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        arch => arch,
    };
    format!("{os}-{arch}")
}

#[cfg(unix)]
pub fn raw_editor_name() -> std::ffi::OsString {
    if cfg!(target_os = "macos") {
        std::ffi::OsString::from("raw- \" $(touch must-not-exist)\n.txt")
    } else {
        std::ffi::OsString::from_vec(b"raw-\xff \" $(touch must-not-exist)\n.txt".to_vec())
    }
}

pub struct Fixture {
    pub root: PathBuf,
    pub repo: PathBuf,
}

impl Fixture {
    pub fn new() -> Self {
        Self::with_options(&[])
    }

    pub fn with_options(options: &[&str]) -> Self {
        let root = std::env::temp_dir().join(format!("desktop-workflows-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let root = desktop_core::display_canonical(root.canonicalize().unwrap());
        let f = Self {
            repo: root.join("repo"),
            root,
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
        f.git(&["config", "user.name", "Migration Test"]);
        f.git(&["config", "user.email", "migration@example.invalid"]);
        f.git(&["config", "commit.gpgsign", "false"]);
        f
    }

    pub fn command(&self, executable: &str) -> Command {
        let mut command = Command::new(executable);
        command
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE")
            .env_remove("GIT_CONFIG_COUNT")
            .env_remove("GIT_CONFIG_SYSTEM")
            .env_remove("GIT_CONFIG_PARAMETERS")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", self.root.join("global"))
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_EDITOR", "true");
        command
    }

    pub fn git(&self, args: &[&str]) -> Output {
        let output = self
            .command("git")
            .arg("-C")
            .arg(&self.repo)
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        output
    }

    pub fn git_text(&self, args: &[&str]) -> String {
        String::from_utf8(self.git(args).stdout)
            .unwrap()
            .trim()
            .to_owned()
    }

    pub fn request(&self, value: Value, success: bool) -> Value {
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
            return serde_json::from_slice(&output.stdout).unwrap_or(Value::Null);
        }
        let result: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(
            result.get("code").and_then(Value::as_i64).unwrap_or(0),
            0,
            "{result}"
        );
        result
    }
    pub fn rpc(&self, value: Value) -> Value {
        self.request(value, true)
    }
    pub fn fails(&self, value: Value) {
        self.request(value, false);
    }
    pub fn write(&self, path: &str, contents: &str) {
        fs::write(self.repo.join(path), contents).unwrap();
    }
    pub fn stage(&self, path: &str) {
        self.rpc(json!({"method":"stage", "paths":[path]}));
    }
    pub fn commit(&self, summary: &str) {
        self.rpc(json!({"method":"commit", "summary":summary}));
    }
    pub fn checkout(&self, branch: &str) {
        self.rpc(json!({"method":"checkout", "branch":branch}));
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

pub fn path_text(path: &std::path::Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

pub fn checkout_fixture(diverge: bool) -> Fixture {
    checkout_fixture_with_options(diverge, &[])
}

pub fn checkout_fixture_with_options(diverge: bool, options: &[&str]) -> Fixture {
    let f = Fixture::with_options(options);
    f.write("file", "base\n");
    f.git(&["add", "--", "file"]);
    f.git(&["commit", "-qm", "base"]);
    f.git(&["switch", "-qc", "other"]);
    if diverge {
        f.write("file", "target\n");
        f.git(&["add", "--", "file"]);
        f.git(&["commit", "-qm", "target"]);
    }
    f.git(&["switch", "-q", "main"]);
    f
}

pub fn reviewed_checkout(
    f: &Fixture,
    branch: &str,
    strategy: &str,
    options: Value,
    success: bool,
) -> Value {
    let plan = f.rpc(json!({"method":"checkout_preview", "branch":branch}));
    let mut request =
        json!({"method":"checkout", "branch":branch, "strategy":strategy, "basis":plan["basis"]});
    request
        .as_object_mut()
        .unwrap()
        .extend(options.as_object().unwrap().clone());
    f.request(request, success)
}

pub fn stash_selection(f: &Fixture, index: usize) -> Value {
    let list = f.rpc(json!({"method":"stash_list"}));
    json!({"oid":list["entries"][index]["oid"], "index":list["entries"][index]["index"], "basis":list["basis"]})
}

pub fn selected_stash_request(method: &str, selection: &Value) -> Value {
    let mut request = selection.clone();
    request["method"] = json!(method);
    request
}
