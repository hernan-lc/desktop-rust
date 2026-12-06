//! Shared verified upstream setup fixture and helpers.
#![allow(dead_code, unused_imports)]
pub use serde_json::{Value, json};
pub use std::{
    collections::HashMap,
    ffi::{OsStr, OsString},
    fs,
    io::Write,
    os::unix::fs::{PermissionsExt, symlink},
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
    thread,
    time::{Duration, Instant},
};

pub(crate) struct Suite {
    pub(crate) root: PathBuf,
    pub(crate) env: HashMap<OsString, OsString>,
}
impl Suite {
    pub(crate) fn new() -> Self {
        let root =
            std::env::temp_dir().join(format!("desktop-upstream-setup-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        Self {
            root,
            env: HashMap::new(),
        }
    }
    pub(crate) fn command(&self, program: &str) -> Command {
        let mut cmd = Command::new(program);
        cmd.env("HOME", &self.root)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", self.root.join("global.config"))
            .env("GIT_TERMINAL_PROMPT", "0")
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE")
            .env_remove("GIT_CONFIG_COUNT")
            .env_remove("GIT_CONFIG_PARAMETERS")
            .envs(&self.env);
        cmd
    }
    pub(crate) fn run<I, S>(
        &self,
        program: &str,
        args: I,
        input: Option<&[u8]>,
        fail: bool,
    ) -> Output
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let mut cmd = self.command(program);
        cmd.args(args)
            .stdin(if input.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = cmd.spawn().unwrap();
        if let Some(input) = input {
            child.stdin.take().unwrap().write_all(input).unwrap();
        }
        let out = child.wait_with_output().unwrap();
        assert_eq!(
            out.status.success(),
            !fail,
            "stdout={} stderr={}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        out
    }
    pub(crate) fn git<I, S>(&self, repo: &Path, args: I, fail: bool) -> Output
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        let mut argv = vec![OsString::from("-C"), repo.as_os_str().into()];
        argv.extend(args.into_iter().map(|v| v.as_ref().to_owned()));
        self.run("git", argv, None, fail)
    }
    pub(crate) fn text(&self, repo: &Path, args: &[&str]) -> String {
        String::from_utf8(self.git(repo, args, false).stdout)
            .unwrap()
            .trim()
            .to_owned()
    }
    pub(crate) fn init(&self, name: &str, options: &[&str]) -> PathBuf {
        let repo = self.root.join(name);
        let mut args: Vec<OsString> = ["init", "-q", "-b", "main"]
            .into_iter()
            .map(Into::into)
            .collect();
        args.extend(options.iter().map(OsString::from));
        args.push(repo.as_os_str().into());
        self.run("git", args, None, false);
        self.git(&repo, ["config", "user.name", "Conflict Test"], false);
        self.git(
            &repo,
            ["config", "user.email", "conflict@example.invalid"],
            false,
        );
        self.git(&repo, ["config", "commit.gpgsign", "false"], false);
        repo
    }
    pub(crate) fn commit(&self, repo: &Path) {
        self.git(repo, ["add", "--all"], false);
        self.git(repo, ["commit", "-qm", "checkpoint"], false);
    }
    pub(crate) fn rpc_raw(&self, repo: &Path, method: &str, mut body: Value, fail: bool) -> Output {
        body["method"] = json!(method);
        self.run(
            env!("CARGO_BIN_EXE_desktop-rs"),
            [
                OsString::from("-C"),
                repo.as_os_str().into(),
                OsString::from("repo"),
                OsString::from("-"),
            ],
            Some(body.to_string().as_bytes()),
            fail,
        )
    }
    pub(crate) fn rpc(&self, repo: &Path, method: &str, body: Value) -> Value {
        serde_json::from_slice(&self.rpc_raw(repo, method, body, false).stdout).unwrap()
    }
}
impl Drop for Suite {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

pub(crate) const CANONICAL: &str = "https://github.example/parent/repo.git";
pub(crate) const SECRET: &str = "SETUP_PRIVATE_SECRET_6c19";
pub(crate) fn fixture() -> Suite {
    let mut s = Suite::new();
    let bin = s.root.join("bin");
    fs::create_dir(&bin).unwrap();
    let response = s.root.join("response.json");
    fs::write(&response,json!({"nameWithOwner":"fork/repo","url":"https://github.example/fork/repo","isFork":true,"parent":{"nameWithOwner":"parent/repo","url":"https://github.example/parent/repo"}}).to_string()).unwrap();
    let gh = bin.join("gh");
    fs::write(
        &gh,
        "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$GH_LOG\"\nif [ -e \"$GH_GATE\" ]; then printf started > \"$GH_STARTED\"; while [ ! -e \"$GH_RELEASE\" ]; do sleep 0.02; done; fi\nif [ -e \"$GH_ERROR\" ]; then cat \"$GH_ERROR\" >&2; exit 4; fi\ncat \"$GH_RESPONSE\"\n",
    )
    .unwrap();
    fs::set_permissions(&gh, fs::Permissions::from_mode(0o700)).unwrap();
    let real = String::from_utf8(s.run("sh", ["-c", "command -v git"], None, false).stdout)
        .unwrap()
        .trim()
        .to_owned();
    let git = bin.join("git");
    fs::write(&git,"#!/bin/sh\nread_remote=0; get_url=0\nfor arg do case \"$arg\" in fetch|push|pull|clone) printf attempted > \"$GIT_TRANSFER\"; exit 97;; ls-remote) read_remote=1;; --get-url) get_url=1;; esac; done\nif [ \"$read_remote\" = 1 ] && [ \"$get_url\" != 1 ]; then printf attempted > \"$GIT_TRANSFER\"; exit 97; fi\ncase \"$*\" in *'remote add -- upstream '*|*'remote add upstream '*) printf 'add\\n' >> \"$GIT_ADDS\"; case \"${GIT_MODE-}\" in fail_before) printf '%s' \"$GIT_PRIVATE_DIAG\" >&2; exit 1;; partial_url) \"$REAL_GIT\" config remote.upstream.url \"$PARENT_URL\" || exit; printf '%s' \"$GIT_PRIVATE_DIAG\" >&2; exit 1;; fail_after) \"$REAL_GIT\" \"$@\" || exit; printf '%s' \"$GIT_PRIVATE_DIAG\" >&2; exit 1;; esac;; esac\nexec \"$REAL_GIT\" \"$@\"\n").unwrap();
    fs::set_permissions(&git, fs::Permissions::from_mode(0o700)).unwrap();
    let paths = std::env::join_paths(
        std::iter::once(bin).chain(std::env::split_paths(&std::env::var_os("PATH").unwrap())),
    )
    .unwrap();
    for (key, value) in [
        ("PATH", paths),
        ("REAL_GIT", real.into()),
        ("GH_RESPONSE", response.into_os_string()),
        ("GH_ERROR", s.root.join("gh-error").into_os_string()),
        ("GH_LOG", s.root.join("gh-log").into_os_string()),
        ("GH_GATE", s.root.join("gh-gate").into_os_string()),
        ("GH_STARTED", s.root.join("gh-started").into_os_string()),
        ("GH_RELEASE", s.root.join("gh-release").into_os_string()),
        ("GIT_TRANSFER", s.root.join("git-transfer").into_os_string()),
        ("GIT_ADDS", s.root.join("git-adds").into_os_string()),
        ("PARENT_URL", CANONICAL.into()),
        (
            "GIT_PRIVATE_DIAG",
            format!("https://private:{SECRET}@elsewhere.invalid/repo?token={SECRET}").into(),
        ),
    ] {
        s.env.insert(key.into(), value);
    }
    s
}
pub(crate) fn fork(s: &Suite, name: &str, options: &[&str]) -> PathBuf {
    let repo = s.init(name, options);
    fs::write(repo.join("file"), b"base\n").unwrap();
    s.commit(&repo);
    s.git(
        &repo,
        [
            "remote",
            "add",
            "origin",
            "https://github.example/fork/repo.git",
        ],
        false,
    );
    repo
}
pub(crate) fn verified_missing(s: &Suite, name: &str, options: &[&str]) -> PathBuf {
    let repo = fork(s, name, options);
    assert_eq!(
        s.rpc(&repo, "refresh_repository_context", json!({}))["status"],
        "verified"
    );
    s.git(&repo, ["remote", "remove", "upstream"], false);
    repo
}
pub(crate) fn state(s: &Suite, repo: &Path) -> [Vec<u8>; 4] {
    let index = s.text(
        repo,
        &["rev-parse", "--path-format=absolute", "--git-path", "index"],
    );
    [
        s.git(
            repo,
            [
                "for-each-ref",
                "--format=%(refname)%00%(objectname)%00%(symref)",
            ],
            false,
        )
        .stdout,
        s.git(repo, ["symbolic-ref", "--quiet", "HEAD"], false)
            .stdout,
        fs::read(index).unwrap_or_default(),
        fs::read(repo.join("file")).unwrap(),
    ]
}
pub(crate) fn review(s: &Suite, repo: &Path) -> Value {
    s.rpc(repo, "upstream_setup_preview", json!({}))
}
pub(crate) fn setup(s: &Suite, repo: &Path, basis: &Value, fail: bool) -> Output {
    s.rpc_raw(repo, "setup_upstream", json!({"basis":basis}), fail)
}
pub(crate) fn clean(value: &str) {
    for secret in [SECRET, "private:", "token="] {
        assert!(!value.contains(secret));
    }
}

pub(crate) fn private_file(path: &Path, content: &[u8]) {
    fs::write(path, content).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
}

pub(crate) fn bounded_rpc(
    s: &Suite,
    repo: &Path,
    method: &str,
    mut body: Value,
    fail: bool,
) -> Output {
    body["method"] = json!(method);
    let mut child = s
        .command(env!("CARGO_BIN_EXE_desktop-rs"))
        .arg("-C")
        .arg(repo)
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
        .write_all(body.to_string().as_bytes())
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while child.try_wait().unwrap().is_none() {
        if Instant::now() >= deadline {
            child.kill().unwrap();
            child.wait().unwrap();
            panic!("{method} blocked on unsafe metadata");
        }
        thread::sleep(Duration::from_millis(10));
    }
    let output = child.wait_with_output().unwrap();
    assert_eq!(
        output.status.success(),
        !fail,
        "stdout={} stderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    output
}

pub(crate) fn wait_for_file(path: &Path, child: &mut std::process::Child) {
    let deadline = Instant::now() + Duration::from_secs(15);
    while !path.exists() && Instant::now() < deadline {
        assert!(
            child.try_wait().unwrap().is_none(),
            "child exited before marker"
        );
        thread::sleep(Duration::from_millis(20));
    }
    if !path.exists() {
        let _ = child.kill();
        let _ = child.wait();
        panic!("marker wait timed out");
    }
}

pub(crate) fn wait_child(mut child: std::process::Child) -> Output {
    let deadline = Instant::now() + Duration::from_secs(15);
    while child.try_wait().unwrap().is_none() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(20));
    }
    if child.try_wait().unwrap().is_none() {
        let _ = child.kill();
        let _ = child.wait();
        panic!("child did not stop");
    }
    child.wait_with_output().unwrap()
}
