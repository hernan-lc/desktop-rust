use super::*;

use std::{fs, process::Command};

#[cfg(unix)]
#[test]
fn fake_wry_copilot_runtime() {
    use std::io::{BufRead, Read, Write};
    if std::env::var_os("DESKTOP_WRY_FAKE_RUNTIME").is_none() {
        return;
    }
    assert_eq!(
        std::env::var("COPILOT_SDK_AUTH_TOKEN").unwrap(),
        "wry-selected-token"
    );
    assert_eq!(std::env::var("GH_HOST").unwrap(), "github.com");
    assert!(std::env::var_os("GH_TOKEN").is_none());
    let mut input = std::io::BufReader::new(std::io::stdin());
    let mut output = fs::OpenOptions::new()
        .write(true)
        .open("/dev/fd/3")
        .unwrap();
    loop {
        let mut header = String::new();
        if input.read_line(&mut header).unwrap() == 0 {
            break;
        }
        let length: usize = header
            .trim()
            .strip_prefix("Content-Length: ")
            .unwrap()
            .parse()
            .unwrap();
        let mut blank = String::new();
        input.read_line(&mut blank).unwrap();
        assert_eq!(blank, "\r\n");
        let mut body = vec![0; length];
        input.read_exact(&mut body).unwrap();
        let request: Value = serde_json::from_slice(&body).unwrap();
        let result = match request["method"].as_str().unwrap() {
            "connect" => json!({"protocolVersion":3}),
            "session.create" => {
                assert_eq!(request["params"]["systemMessage"]["mode"], "append");
                assert_eq!(request["params"]["availableTools"], json!([]));
                json!({"sessionId":request["params"]["sessionId"]})
            }
            "session.options.update" => {
                assert_eq!(request["params"]["coauthorEnabled"], false);
                json!({})
            }
            "session.sendAndWait" => {
                let prompt = request["params"]["prompt"].as_str().unwrap();
                assert!(
                    prompt.contains("+selected content") && !prompt.contains("unselected content")
                );
                json!({"aborted":false,"response":{"type":"assistant.message","data":{"content":"{\"title\":\"Fix selected\",\"description\":\"Details\"}"}}})
            }
            _ => panic!("unexpected fixture method"),
        };
        let reply = json!({"jsonrpc":"2.0","id":request["id"],"result":result}).to_string();
        write!(output, "Content-Length: {}\r\n\r\n{}", reply.len(), reply).unwrap();
        output.flush().unwrap();
    }
}

#[cfg(all(target_os = "linux", target_arch = "x86_64", not(target_env = "musl")))]
#[test]
fn wry_copilot_probe_uses_the_host_runtime_without_a_repository() {
    let root = std::env::temp_dir().join(format!(
        "desktop-wry-copilot-probe-{}",
        uuid::Uuid::new_v4()
    ));
    let prebuild = root.join("runtime/prebuilds/linux-x64");
    fs::create_dir_all(&prebuild).unwrap();
    let executable = prebuild.join("copilot-runtime");
    fs::write(&executable, b"probe fixture").unwrap();
    let backend = Backend::new(4)
        .unwrap()
        .with_copilot_runtime_root(Some(root.join("runtime")));
    let result = backend
        .read(
            backend
                .admit_git_info(vec![json!({"operation":{"type":"copilot_probe"}})])
                .unwrap(),
        )
        .unwrap();
    assert_eq!(result["available"], true);
    assert_eq!(
        result["runtime_path"].as_str().unwrap(),
        executable.to_string_lossy()
    );
    let missing = backend
        .read(
            backend
                .admit_git_info(vec![
                    json!({"operation":{"type":"copilot_probe","runtime_root":root.join("missing")}}),
                ])
                .unwrap(),
        )
        .unwrap();
    assert_eq!(missing["available"], false);
    fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[test]
fn wry_copilot_generation_uses_host_runtime_and_verified_account() {
    use std::os::unix::fs::PermissionsExt;
    const CHILD: &str = "DESKTOP_WRY_COPILOT_TEST_CHILD";
    if let Some(root) = std::env::var_os(CHILD) {
        let root = PathBuf::from(root);
        let backend = Backend::new(4)
            .unwrap()
            .with_registry(desktop_backend::Registry::new(root.join("registry.json")))
            .with_copilot_runtime_root(Some(root.join("runtime")));
        let request = json!({"repository_path":root.join("repo"),"operation":{
            "method":"copilot_generate_commit_message", "source":"working_tree", "paths":["selected"],
            "account":{"host":"github.com","login":"alice","id":42}, "rule_descriptions":["Use an issue number"]
        }});
        let result = backend
            .read(backend.admit_copilot(vec![request]).unwrap())
            .unwrap();
        assert_eq!(result["summary"], "Fix selected");
        assert_eq!(result["description"], "Details");
        assert!(!root.join("repo/.git/index").exists());
        return;
    }
    let root =
        std::env::temp_dir().join(format!("desktop-wry-copilot-live-{}", uuid::Uuid::new_v4()));
    let repo = root.join("repo");
    let bin = root.join("bin");
    fs::create_dir_all(&bin).unwrap();
    assert!(
        Command::new("git")
            .args(["init", "-q"])
            .arg(&repo)
            .status()
            .unwrap()
            .success()
    );
    fs::write(repo.join("selected"), b"selected content\n").unwrap();
    fs::write(repo.join("unselected"), b"unselected content\n").unwrap();
    let gh = bin.join("gh");
    fs::write(&gh, r##"#!/bin/sh
case "$1 $2" in
  'auth status') [ -z "${GH_TOKEN+x}" ] || exit 90; printf '{"hosts":{"github.com":[{"login":"Alice","state":"success"}]}}\n';;
  'auth token') [ -z "${GH_TOKEN+x}" ] || exit 91; printf 'wry-selected-token\n';;
  'api --method') [ "$GH_TOKEN" = wry-selected-token ] || exit 92; printf '{"login":"Alice","id":42}\n';;
  *) exit 93;;
esac
"##).unwrap();
    fs::set_permissions(&gh, fs::Permissions::from_mode(0o700)).unwrap();
    let arch = match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        _ => return,
    };
    let platform = if std::env::consts::OS == "macos" {
        "darwin"
    } else {
        std::env::consts::OS
    };
    let runtime = root
        .join("runtime/prebuilds")
        .join(format!("{platform}-{arch}"));
    fs::create_dir_all(&runtime).unwrap();
    let exe = std::env::current_exe()
        .unwrap()
        .to_string_lossy()
        .replace('\'', "'\\''");
    let wrapper = runtime.join("copilot-runtime");
    fs::write(&wrapper, format!("#!/bin/sh\nexec 3>&1\nexec '{exe}' --exact backend::tests::copilot::fake_wry_copilot_runtime --nocapture >/dev/null\n")).unwrap();
    fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o700)).unwrap();
    let path = std::env::join_paths(
        std::iter::once(bin).chain(std::env::split_paths(&std::env::var_os("PATH").unwrap())),
    )
    .unwrap();
    let child = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "backend::tests::copilot::wry_copilot_generation_uses_host_runtime_and_verified_account",
            "--nocapture",
        ])
        .env(CHILD, &root)
        .env("DESKTOP_WRY_FAKE_RUNTIME", "1")
        .env("HOME", &root)
        .env("PATH", path)
        .env("GH_TOKEN", "wrong-token")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", root.join("gitconfig"))
        .output()
        .unwrap();
    assert!(
        child.status.success(),
        "host service test failed: {}",
        String::from_utf8_lossy(&child.stderr)
    );
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn scoped_copilot_admission_fences_account_and_cancellation() {
    std::thread::Builder::new()
        .stack_size(8 * 1024 * 1024)
        .spawn(scoped_copilot_admission_fences_account_and_cancellation_inner)
        .unwrap()
        .join()
        .unwrap();
}

fn scoped_copilot_admission_fences_account_and_cancellation_inner() {
    use desktop_backend::{AccountAssignment, StoredAccount};
    let root = std::env::temp_dir().join(format!("desktop-wry-copilot-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    assert!(
        Command::new("git")
            .args(["init", "-q"])
            .arg(&root)
            .status()
            .unwrap()
            .success()
    );
    fs::write(root.join("selected.txt"), b"selected line\n").unwrap();
    let registry = desktop_backend::Registry::new(root.join("state/registry.json"));
    let record = registry.add(root.clone(), true).unwrap().records.remove(0);
    registry
        .compare_and_replace_account(
            &record.id,
            0,
            StoredAccount {
                revision: 1,
                assignment: AccountAssignment::None {},
                association: None,
                source_remote: None,
            },
        )
        .unwrap();
    let backend = Backend::new(1).unwrap().with_registry(registry);
    let preview = || json!({"repository_path":root,"operation":{"method":"copilot_commit_diff_detail","path":"selected.txt"}});
    let value = backend
        .read(backend.admit_copilot(vec![preview()]).unwrap())
        .unwrap();
    assert_eq!(value["can_select"], true);
    assert_eq!(value["hunks"][0]["lines"][0]["text"], "selected line");
    for operation in [
        json!({"method":"stage","paths":["selected.txt"]}),
        json!({"method":"copilot_generate_commit_message"}),
        json!({"method":"copilot_generate_commit_message","account":{"host":"github.com","login":"alice","id":1,"token":"not-allowed"}}),
    ] {
        assert!(
            backend
                .admit_copilot(vec![json!({"repository_path":root,"operation":operation})])
                .is_err()
        );
    }
    let malformed = backend.admit_copilot(vec![json!({"repository_path":root,"operation":{
        "method":"copilot_generate_commit_message", "account":{"host":"github.com","login":"alice","id":1},
        "provider":{"type":"azure","baseUrl":"https://provider.example","azure":"synthetic-private-credential"}
    }})]);
    match malformed {
        Ok(_) => panic!("malformed provider was accepted"),
        Err(error) => assert!(!error.to_string().contains("synthetic-private-credential")),
    }
    let job = backend.admit_copilot(vec![json!({"repository_path":root,"operation":{"method":"copilot_generate_commit_message","account":{"host":"github.com","login":"alice","id":1},"source":"working_tree","paths":["selected.txt"]}})]).unwrap();
    assert!(
        backend
            .read(job)
            .unwrap_err()
            .to_string()
            .contains("No GitHub account")
    );
    assert!(backend.admit_copilot(vec![json!({"repository_path":"relative","operation":{"method":"copilot_commit_diff_detail","path":"x"}})]).is_err());
    assert!(backend.admit_copilot(vec![json!({"repository_path":root,"operation":{"method":"copilot_commit_diff_detail","path":"x"},"deadline_ms":330001})]).is_err());
    let id = uuid::Uuid::new_v4();
    let mut request = preview();
    request["request_id"] = json!(id);
    let job = backend.admit_copilot(vec![request.clone()]).unwrap();
    assert!(backend.admit_copilot(vec![request]).is_err());
    backend.cancel(&[json!({"request_id":id})]).unwrap();
    assert!(matches!(backend.read(job), Err(AppError::Coded { code, .. }) if code == "cancelled"));
    let git = |arguments: &[&str]| {
        let output = Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(arguments)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        output.stdout
    };
    git(&["add", "--", "selected.txt"]);
    git(&[
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-qm",
        "initial",
    ]);
    git(&["mv", "--", "selected.txt", "renamed.txt"]);
    fs::write(root.join("renamed.txt"), b"changed line\n").unwrap();
    fs::write(root.join("selected.txt"), b"replacement\n").unwrap();
    git(&["reset", "--quiet", "HEAD", "--", "."]);
    let diff = backend.read(backend.admit_copilot(vec![json!({"repository_path":root,"operation":{"method":"copilot_commit_diff_detail","path":"renamed.txt","original_path":"selected.txt"}})]).unwrap()).unwrap();
    let lines: Vec<_> = diff["hunks"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|hunk| hunk["lines"].as_array().unwrap())
        .filter(|line| line["kind"] != "context")
        .map(|line| line["id"].clone())
        .collect();
    let stage = backend.admit_git_info(vec![json!({"operation":{"type":"reviewed_discard","repository_path":root,"operation":{"method":"select_renamed_diff","path":"renamed.txt","original_path":"selected.txt","basis":diff["basis"],"lines":lines}}})]).unwrap();
    assert_eq!(backend.read(stage).unwrap()["code"], 0);
    assert_eq!(git(&["show", ":renamed.txt"]), b"changed line\n");
    assert!(
        !Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["cat-file", "-e", ":selected.txt"])
            .output()
            .unwrap()
            .status
            .success()
    );
    assert_eq!(
        fs::read(root.join("selected.txt")).unwrap(),
        b"replacement\n"
    );
    fs::remove_dir_all(root).unwrap();
}
