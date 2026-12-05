// Shared integration fixture and helpers for the split publish/preview suites.
// Each integration-test crate uses a different subset of these helpers.
#![allow(dead_code)]

//! Cancellation during the final publication availability check.
#![cfg(unix)]
pub use serde_json::{Value, json};
pub use std::{
    fs,
    io::{Read, Write},
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

pub struct Fixture {
    pub root: PathBuf,
    pub repo: PathBuf,
    pub registry: PathBuf,
    pub bin: PathBuf,
}
impl Fixture {
    pub fn new() -> Self {
        let root =
            std::env::temp_dir().join(format!("desktop-publish-cancel-{}", uuid::Uuid::new_v4()));
        let bin = root.join("bin");
        fs::create_dir_all(&bin).unwrap();
        let root = desktop_core::display_canonical(root.canonicalize().unwrap());
        let bin = root.join("bin");
        let repo = root.join("preview cancel");
        let registry = root.join("accounts/repositories.json");
        let f = Self {
            root,
            repo,
            registry,
            bin,
        };
        f.run(
            "git",
            &["init", "-q", "-b", "main", f.repo.to_str().unwrap()],
        );
        f.git(&["config", "user.name", "Preview Cancel"]);
        f.git(&["config", "user.email", "preview@example.invalid"]);
        f.git(&["config", "commit.gpgsign", "false"]);
        fs::write(f.repo.join("file"), "base\n").unwrap();
        f.git(&["add", "--all"]);
        f.git(&["commit", "-qm", "base"]);
        f.run(
            env!("CARGO_BIN_EXE_desktop-rs"),
            &[
                "--config",
                f.registry.to_str().unwrap(),
                "repositories",
                "add",
                f.repo.to_str().unwrap(),
            ],
        );
        f
    }
    pub fn command(&self, program: &str) -> Command {
        let mut c = Command::new(program);
        let mut paths = vec![self.bin.clone()];
        paths.extend(std::env::split_paths(&std::env::var_os("PATH").unwrap()));
        c.env("HOME", &self.root)
            .env("PATH", std::env::join_paths(paths).unwrap())
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", self.root.join("global"))
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GH_CONFIG_DIR", self.root.join("gh-config"))
            .env("GH_TOKEN", "synthetic-secret")
            .env("GITHUB_TOKEN", "synthetic-secret")
            .env("GH_ENTERPRISE_TOKEN", "synthetic-secret")
            .env("GITHUB_ENTERPRISE_TOKEN", "synthetic-secret")
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .env_remove("GIT_INDEX_FILE")
            .env_remove("GIT_CONFIG_COUNT")
            .env_remove("GIT_CONFIG_PARAMETERS")
            .env_remove("GH_HOST")
            .env_remove("GH_REPO");
        c
    }
    pub fn run(&self, program: &str, args: &[&str]) -> Vec<u8> {
        let o = self.command(program).args(args).output().unwrap();
        assert!(
            o.status.success(),
            "{program} {args:?}: {}",
            String::from_utf8_lossy(&o.stderr)
        );
        o.stdout
    }
    pub fn git(&self, args: &[&str]) -> Vec<u8> {
        let mut full = vec!["-C", self.repo.to_str().unwrap()];
        full.extend(args);
        self.run("git", &full)
    }
    pub fn install_stub(&self) {
        fs::write(self.root.join("orgs.json"), "[]").unwrap();
        fs::write(self.root.join("orgs-page2.json"), "[]").unwrap();
        fs::write(self.root.join("catalog.json"), r#"{"hosts":{"github.com":[{"host":"github.com","login":"AliceCase","active":true,"state":"success","gitProtocol":"https"}]}}"#).unwrap();
        fs::write(
            self.root.join("user.json"),
            r#"{"id":303,"login":"environment-user"}"#,
        )
        .unwrap();
        fs::write(
            self.root.join("assigned-user.json"),
            r#"{"id":101,"login":"alicecase"}"#,
        )
        .unwrap();
        executable(
            &self.bin.join("gh"),
            "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$GH_LOG\"\ncase \"$*\" in\n *'--method POST'*) [ \"$GH_TOKEN\" = \"$GITHUB_TOKEN\" ] && [ \"$GH_TOKEN\" = \"$GH_ENTERPRISE_TOKEN\" ] && [ \"$GH_TOKEN\" = \"$GITHUB_ENTERPRISE_TOKEN\" ] || exit 93; cat > \"$GH_BODY\"; printf 'POST\\n' >> \"$GH_POST_LOG\"; printf started > \"$GH_POST_STARTED\"; if [ -e \"$GH_POST_GATE\" ]; then while [ ! -e \"$GH_POST_RELEASE\" ]; do sleep 0.02; done; fi; if [ -e \"$GH_POST_FAIL\" ]; then printf '%s' \"$GH_TOKEN\" >&2; exit 1; fi; cat \"$GH_REPOSITORY\";;\n *'auth status'*) cat \"$GH_CATALOG\";;\n *'auth token'*'--user'*) printf 'assigned-secret\\n';;\n *'auth token'*) printf 'synthetic-secret\\n';;\n *'/user/orgs?'*) if [ -e \"$GH_FINAL_GATE\" ] && [ \"$(grep -c '/user/orgs?' \"$GH_LOG\")\" = 3 ]; then printf started > \"$GH_FINAL_STARTED\"; while [ ! -e \"$GH_POST_RELEASE\" ]; do sleep 0.02; done; fi; [ \"$GH_TOKEN\" = \"$GITHUB_TOKEN\" ] && [ \"$GH_TOKEN\" = \"$GH_ENTERPRISE_TOKEN\" ] && [ \"$GH_TOKEN\" = \"$GITHUB_ENTERPRISE_TOKEN\" ] || exit 93; if [ -e \"$GH_FAIL\" ]; then printf '%s' \"$GH_TOKEN\" >&2; exit 1; fi; if [ -e \"$GH_DELAY\" ]; then printf started > \"$GH_STARTED\"; while [ ! -e \"$GH_RELEASE\" ]; do sleep 0.02; done; fi; case \"$*\" in *'&page=1') cat \"$GH_ORGS\";; *) for arg do endpoint=$arg; done; page=${endpoint##*page=}; if [ -e \"$GH_PAGES/page-$page.json\" ]; then cat \"$GH_PAGES/page-$page.json\"; elif [ -e \"$GH_REPEAT\" ]; then cat \"$GH_ORGS\"; else cat \"$GH_ORGS2\"; fi;; esac;;\n *'/repos/'*'/example-repo'*) if [ -e \"$GH_LOCK_GATE\" ] && [ -e \"$GH_CONFIG_LOCK\" ]; then printf started > \"$GH_STARTED\"; while [ ! -e \"$GH_RELEASE\" ]; do sleep 0.02; done; fi; if [ -e \"$GH_REPO_DELAY\" ]; then printf started > \"$GH_STARTED\"; while [ ! -e \"$GH_RELEASE\" ]; do sleep 0.02; done; fi; cat \"$GH_REPOSITORY\";;\n *'/repos/fork/repo'*) printf '{\"id\":2001,\"name\":\"repo\",\"full_name\":\"fork/repo\",\"html_url\":\"https://github.com/fork/repo\",\"owner\":{\"login\":\"fork\"},\"private\":true,\"fork\":false,\"parent\":null}\\n';;\n *'/user'*) if [ \"$GH_TOKEN\" = assigned-secret ]; then cat \"$GH_ASSIGNED_USER\"; else cat \"$GH_USER\"; fi;;\n *) printf 'unexpected gh command\\n' >&2; exit 42;;\nesac\n",
        );
    }
    pub fn request(&self) -> Value {
        json!({"method":"publish_preview","request":{"host":"github.com","target":{"mode":"effective"},"owner":"environment-user","name":"example-repo","description":" exact description\n","private":true}})
    }
    pub fn preview_command(&self) -> Command {
        let mut c = self.command(env!("CARGO_BIN_EXE_desktop-rs"));
        c.args([
            "--config",
            self.registry.to_str().unwrap(),
            "-C",
            self.repo.to_str().unwrap(),
            "repo",
            "-",
        ])
        .env("GH_LOG", self.root.join("gh-log"))
        .env("GH_ORGS", self.root.join("orgs.json"))
        .env("GH_ORGS2", self.root.join("orgs-page2.json"))
        .env("GH_REPEAT", self.root.join("gh-repeat"))
        .env("GH_PAGES", self.root.join("pages"))
        .env("GH_CATALOG", self.root.join("catalog.json"))
        .env("GH_USER", self.root.join("user.json"))
        .env("GH_ASSIGNED_USER", self.root.join("assigned-user.json"))
        .env("GH_DELAY", self.root.join("gh-delay"))
        .env("GH_STARTED", self.root.join("gh-started"))
        .env("GH_RELEASE", self.root.join("gh-release"))
        .env("GH_FAIL", self.root.join("gh-fail"))
        .env("GH_POST_LOG", self.root.join("post-log"))
        .env("GH_BODY", self.root.join("post-body"))
        .env("GH_POST_STARTED", self.root.join("post-started"))
        .env("GH_POST_GATE", self.root.join("post-gate"))
        .env("GH_FINAL_GATE", self.root.join("final-gate"))
        .env("GH_FINAL_STARTED", self.root.join("final-started"))
        .env("GH_POST_RELEASE", self.root.join("post-release"))
        .env("GH_POST_FAIL", self.root.join("post-fail"))
        .env("GH_REPOSITORY", self.root.join("repository-response.json"))
        .env("GH_REPO_DELAY", self.root.join("repo-delay"))
        .env("GH_LOCK_GATE", self.root.join("lock-gate"))
        .env("GH_CONFIG_LOCK", self.repo.join(".git/config.lock"));
        c
    }
    pub fn snapshot(&self) -> [Vec<u8>; 5] {
        [
            fs::read(self.repo.join(".git/config")).unwrap(),
            fs::read(self.repo.join(".git/HEAD")).unwrap(),
            self.git(&["for-each-ref", "--format=%(refname) %(objectname)"]),
            fs::read(self.repo.join(".git/index")).unwrap_or_default(),
            fs::read(&self.registry).unwrap(),
        ]
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

pub fn executable(path: &Path, source: &str) {
    fs::write(path, source).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
}

pub fn wait_for(path: &Path, child: &mut Child, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    while !path.exists() && Instant::now() < deadline {
        assert!(
            child.try_wait().unwrap().is_none(),
            "child exited before {}",
            path.display()
        );
        thread::sleep(Duration::from_millis(20));
    }
    assert!(path.exists(), "timed out waiting for {}", path.display());
}

pub fn preview(f: &Fixture, request: Value, fail: bool) -> Value {
    let mut child = f
        .preview_command()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(request.to_string().as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert_eq!(
        output.status.success(),
        !fail,
        "stdout={} stderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    for secret in [
        "synthetic-secret",
        "assigned-secret",
        "YXNzaWduZWQtc2VjcmV0",
    ] {
        assert!(!String::from_utf8_lossy(&output.stderr).contains(secret));
        assert!(!String::from_utf8_lossy(&output.stdout).contains(secret));
    }
    if fail {
        assert!(output.stdout.is_empty());
        Value::Null
    } else {
        serde_json::from_slice(&output.stdout).unwrap()
    }
}

pub fn publish_cli(f: &Fixture, options: &[&str]) -> Value {
    publish_operation_cli(f, "preview", options)
}

pub fn publish_command(f: &Fixture, operation: &str, options: &[&str]) -> Command {
    let mut command = f.command(env!("CARGO_BIN_EXE_desktop-rs"));
    command
        .args([
            "--config",
            f.registry.to_str().unwrap(),
            "-C",
            f.repo.to_str().unwrap(),
            "publish",
            operation,
        ])
        .args(options)
        .env("GH_LOG", f.root.join("gh-log"))
        .env("GH_ORGS", f.root.join("orgs.json"))
        .env("GH_ORGS2", f.root.join("orgs-page2.json"))
        .env("GH_REPEAT", f.root.join("gh-repeat"))
        .env("GH_PAGES", f.root.join("pages"))
        .env("GH_CATALOG", f.root.join("catalog.json"))
        .env("GH_USER", f.root.join("user.json"))
        .env("GH_ASSIGNED_USER", f.root.join("assigned-user.json"))
        .env("GH_DELAY", f.root.join("gh-delay"))
        .env("GH_STARTED", f.root.join("gh-started"))
        .env("GH_RELEASE", f.root.join("gh-release"))
        .env("GH_FAIL", f.root.join("gh-fail"))
        .env("GH_POST_LOG", f.root.join("post-log"))
        .env("GH_BODY", f.root.join("post-body"))
        .env("GH_POST_STARTED", f.root.join("post-started"))
        .env("GH_POST_GATE", f.root.join("post-gate"))
        .env("GH_FINAL_GATE", f.root.join("final-gate"))
        .env("GH_FINAL_STARTED", f.root.join("final-started"))
        .env("GH_POST_RELEASE", f.root.join("post-release"))
        .env("GH_POST_FAIL", f.root.join("post-fail"))
        .env("GH_REPOSITORY", f.root.join("repository-response.json"))
        .env("GH_REPO_DELAY", f.root.join("repo-delay"))
        .env("GH_LOCK_GATE", f.root.join("lock-gate"))
        .env("GH_CONFIG_LOCK", f.repo.join(".git/config.lock"));
    command
}

pub fn publish_operation_cli(f: &Fixture, operation: &str, options: &[&str]) -> Value {
    let out = publish_command(f, operation, options).output().unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    serde_json::from_slice(&out.stdout).unwrap()
}

pub fn repository_response(owner: &str, id: u64) -> Value {
    json!({"id":8001,"name":"example-repo","full_name":format!("{owner}/example-repo"),"owner":{"login":owner,"id":id},"html_url":format!("https://github.com/{owner}/example-repo"),"clone_url":format!("https://github.com/{owner}/example-repo.git"),"private":true})
}

pub fn create_publication(f: &Fixture, owner: &str, owner_id: u64, effective: bool) -> String {
    fs::write(
        f.root.join("orgs.json"),
        r#"[{"login":"ExampleOrg","id":987}]"#,
    )
    .unwrap();
    fs::write(
        f.root.join("repository-response.json"),
        repository_response(owner, owner_id).to_string(),
    )
    .unwrap();
    let mut request = f.request()["request"].clone();
    request["owner"] = json!(owner);
    if !effective {
        request["target"] = json!({"mode":"assigned","host":"github.com","login":"AliceCase"});
    }
    let plan = preview(
        f,
        json!({"method":"publish_preview","request":request}),
        false,
    );
    let result = preview(
        f,
        json!({"method":"publish_create","request":request,"basis":plan["basis"],"acknowledge_partial":true}),
        false,
    );
    assert_eq!(result["phase"], "created");
    result["receipt_id"].as_str().unwrap().to_owned()
}

pub fn prepare_origin(f: &Fixture, owner: &str, owner_id: u64, effective: bool) -> (String, Value) {
    let id = create_publication(f, owner, owner_id, effective);
    let mut repository = repository_response(owner, owner_id);
    repository["fork"] = json!(false);
    repository["parent"] = Value::Null;
    fs::write(
        f.root.join("repository-response.json"),
        repository.to_string(),
    )
    .unwrap();
    fs::write(f.root.join("gh-log"), "").unwrap();
    let plan = preview(
        f,
        json!({"method":"publish_continue_preview","receipt_id":id}),
        false,
    );
    assert_eq!(plan["can_continue"], true);
    (id, plan)
}

pub fn bounded_command(mut command: Command, payload: Option<&Value>) -> std::process::Output {
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    if let Some(payload) = payload {
        child
            .stdin
            .take()
            .unwrap()
            .write_all(payload.to_string().as_bytes())
            .unwrap();
    } else {
        drop(child.stdin.take());
    }
    let deadline = Instant::now() + Duration::from_secs(10);
    while child.try_wait().unwrap().is_none() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(20));
    }
    if child.try_wait().unwrap().is_none() {
        let _ = child.kill();
        let _ = child.wait();
        panic!("unsafe Git configuration blocked continuation");
    }
    child.wait_with_output().unwrap()
}

pub fn start_creation(f: &Fixture, request: &Value, plan: &Value) -> Child {
    let mut child = f
        .preview_command()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(json!({"method":"publish_create","request":request,"basis":plan["basis"],"acknowledge_partial":true}).to_string().as_bytes()).unwrap();
    child
}

pub fn finish_child(mut child: Child) -> std::process::Output {
    let deadline = Instant::now() + Duration::from_secs(20);
    while child.try_wait().unwrap().is_none() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(20));
    }
    if child.try_wait().unwrap().is_none() {
        let _ = child.kill();
        let _ = child.wait();
        panic!("publication child timed out");
    }
    child.wait_with_output().unwrap()
}

pub fn create_unknown(f: &Fixture) -> Value {
    f.install_stub();
    fs::write(f.root.join("post-fail"), "on").unwrap();
    fs::write(
        f.root.join("repository-response.json"),
        repository_response("alicecase", 101).to_string(),
    )
    .unwrap();
    let mut request = f.request()["request"].clone();
    request["owner"] = json!("alicecase");
    request["target"] = json!({"mode":"assigned","host":"github.com","login":"AliceCase"});
    let plan = preview(
        f,
        json!({"method":"publish_preview","request":request}),
        false,
    );
    let result = preview(
        f,
        json!({"method":"publish_create","request":request,"basis":plan["basis"],"acknowledge_partial":true}),
        false,
    );
    assert_eq!(result["phase"], "creation_unknown");
    request
}
