//! Cancellation and process ownership through the real CLI bridge.
#![cfg(unix)]

mod bridge_cancellation_support;
mod support;

use bridge_cancellation_support::*;
use support::raw_editor_name;

fn editor_preference(f: &Fixture, editor: Value) {
    f.cli(&[
        "preferences",
        "set",
        &json!({"external_editor":editor}).to_string(),
    ]);
}

fn editor_command(f: &Fixture) -> std::process::Command {
    let mut cmd = f.command(env!("CARGO_BIN_EXE_desktop-rs"));
    cmd.arg("-C")
        .arg(&f.repo)
        .arg("--config")
        .arg(f.root.join("registry.json"));
    cmd
}

fn editor_script(path: &Path, source: &str) {
    fs::write(path, source).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

#[test]
fn editor_cli_uses_literal_raw_arguments_and_preserves_terminal_status() {
    let f = Fixture::new();
    fs::write(f.repo.join("file"), b"base\n").unwrap();
    let old_preferences = f.root.join("registry.preferences.json");
    let old = b"{\"version\":1,\"theme\":\"system\",\"poll_interval_ms\":2000}";
    fs::write(&old_preferences, old).unwrap();
    assert_eq!(
        f.cli(&["preferences"])["external_editor"],
        json!({"kind":"automatic"})
    );
    assert_eq!(fs::read(&old_preferences).unwrap(), old);
    for bad in [
        json!({"kind":"command","program":""}),
        json!({"kind":"command","program":"editor","args":vec!["x";65]}),
        json!({"kind":"unknown"}),
    ] {
        let result = editor_command(&f)
            .args([
                "preferences",
                "set",
                &json!({"external_editor":bad}).to_string(),
            ])
            .output()
            .unwrap();
        assert!(!result.status.success());
    }
    let script = f.root.join("record editor.sh");
    let marker = f.root.join("editor-args");
    editor_script(
        &script,
        "#!/bin/sh\nout=$1; shift\nprintf '%s\\0' \"$@\" > \"$out\"\npwd > \"$out.cwd\"\nif [ -t 0 ]; then printf yes > \"$out.tty\"; else printf no > \"$out.tty\"; fi\n",
    );
    let command = json!({"kind":"command","program":script,"args":[marker,"{path}","{repo}","$(touch must-not-exist)"],"terminal":false});
    editor_preference(&f, command.clone());
    let info = f.cli(&["editor", "--list"]);
    assert_eq!(info["configuration"], command);
    assert!(info["editors"].is_array());
    let raw = raw_editor_name();
    let raw_path = f.repo.join(&raw);
    fs::write(&raw_path, b"raw file\n").unwrap();
    let output = editor_command(&f).arg("editor").arg(&raw).output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let mut expected = Vec::new();
    for value in [
        raw_path.as_os_str().as_bytes(),
        f.repo.as_os_str().as_bytes(),
        b"$(touch must-not-exist)".as_slice(),
    ] {
        expected.extend(value);
        expected.push(0);
    }
    assert_eq!(fs::read(&marker).unwrap(), expected);
    assert_eq!(
        fs::read_to_string(f.root.join("editor-args.cwd"))
            .unwrap()
            .trim_end(),
        f.repo.to_str().unwrap()
    );
    assert!(!f.repo.join("must-not-exist").exists());
    editor_preference(
        &f,
        json!({"kind":"command","program":script,"args":[marker,"prefix={repo}"],"terminal":false}),
    );
    assert!(
        editor_command(&f)
            .args(["editor", "file"])
            .status()
            .unwrap()
            .success()
    );
    let mut expected = format!("prefix={}", f.repo.display()).into_bytes();
    expected.push(0);
    expected.extend(f.repo.join("file").as_os_str().as_bytes());
    expected.push(0);
    assert_eq!(fs::read(&marker).unwrap(), expected);
    let alias = f.root.join("shell-editor-alias");
    symlink("/bin/sh", &alias).unwrap();
    let argv_probe =
        r#"printf '%s\n' "$0"; for argument in "$@"; do printf '%s\n' "$argument"; done"#;
    let native = f
        .command(alias.to_str().unwrap())
        .args(["-c", argv_probe, "probe"])
        .arg(f.repo.join("file"))
        .output()
        .unwrap();
    assert!(native.status.success());
    editor_preference(
        &f,
        json!({"kind":"command","program":alias,"args":["-c",argv_probe,"probe"],"terminal":false}),
    );
    let via_editor = editor_command(&f)
        .args(["editor", "file"])
        .output()
        .unwrap();
    assert!(via_editor.status.success());
    assert_eq!(via_editor.stdout, native.stdout);
    let outside = f.root.join("outside");
    fs::write(&outside, "private").unwrap();
    symlink(outside, f.repo.join("outside-link")).unwrap();
    symlink(f.repo.join(".git/config"), f.repo.join("metadata-link")).unwrap();
    for path in [
        "../outside",
        ".git/config",
        "outside-link",
        "metadata-link",
        "missing",
    ] {
        assert!(
            !editor_command(&f)
                .args(["editor", path])
                .output()
                .unwrap()
                .status
                .success()
        );
    }
    let tty = f.root.join("tty-editor");
    editor_script(
        &tty,
        "#!/bin/sh\nread -r input\n[ -t 0 ] && exit 37\nexit 3\n",
    );
    editor_preference(
        &f,
        json!({"kind":"command","program":tty,"args":[],"terminal":true}),
    );
    let binary = shell_quote(env!("CARGO_BIN_EXE_desktop-rs"));
    let repo = shell_quote(f.repo.to_str().unwrap());
    let config = shell_quote(f.root.join("registry.json").to_str().unwrap());
    let line = format!("{binary} -C {repo} --config {config} editor file");
    let script_args: &[&str] = if cfg!(target_os = "macos") {
        &["-q", "-e", "/dev/null", "sh", "-c", &line]
    } else {
        &["-q", "-e", "-c", &line, "/dev/null"]
    };
    let mut process = f
        .command("script")
        .args(script_args)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    use std::io::Write as _;
    process
        .stdin
        .take()
        .unwrap()
        .write_all(b"terminal input\n")
        .unwrap();
    assert_eq!(process.wait().unwrap().code(), Some(37));
}

#[tokio::test]
async fn editor_bridge_fences_repository_paths_and_preserves_detached_editor() {
    let f = Fixture::new();
    fs::write(f.repo.join("file"), b"base\n").unwrap();
    let outside = f.root.join("outside");
    fs::write(&outside, b"outside").unwrap();
    symlink(&outside, f.repo.join("outside-link")).unwrap();
    symlink(f.repo.join(".git/config"), f.repo.join("metadata-link")).unwrap();
    let script = f.root.join("editor.sh");
    let marker = f.root.join("editor-args");
    editor_script(
        &script,
        "#!/bin/sh\nout=$1; shift\nprintf '%s\\0' \"$@\" > \"$out\"\nif [ -t 0 ]; then printf yes > \"$out.tty\"; else printf no > \"$out.tty\"; fi\n",
    );
    editor_preference(
        &f,
        json!({"kind":"command","program":script,"args":[marker,"{path}"],"terminal":true}),
    );
    let mut server = Command::new(env!("CARGO_BIN_EXE_desktop-rs"))
        .arg("-C")
        .arg(&f.repo)
        .arg("--config")
        .arg(f.root.join("registry.json"))
        .args(["serve", "--port", "0"])
        .env("HOME", &f.root)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", f.root.join("gitconfig"))
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .stderr(Stdio::piped())
        .stdout(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut stderr = BufReader::new(server.stderr.take().unwrap()).lines();
    let line = timeout(Duration::from_secs(10), stderr.next_line())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let (origin, token) = line
        .strip_prefix("Open ")
        .unwrap()
        .split_once("/#token=")
        .unwrap();
    let mut client = Client::connect(origin, token).await;
    client.send(json!({"id":1,"method":"snapshot"})).await;
    let snapshot = client.receive().await;
    let selected = snapshot["result"]["root_id"].as_str().unwrap();
    client
        .send(json!({"id":2,"method":"open_editor","path":"file","repository_id":selected}))
        .await;
    assert!(
        client.receive().await["error"]
            .as_str()
            .unwrap()
            .contains("interactive terminal")
    );
    client
        .send(json!({"id":3,"method":"open_editor","path":"file","repository_id":"obsolete"}))
        .await;
    assert!(client.receive().await["error"].is_string());
    let raw = raw_editor_name();
    let raw_path = f.repo.join(&raw);
    fs::write(&raw_path, b"raw\n").unwrap();
    let editor =
        json!({"kind":"command","program":script,"args":[marker,"{path}"],"terminal":false});
    editor_preference(&f, editor.clone());
    client.send(json!({"id":4,"method":"open_editor","path":{"bytes":raw.as_bytes()},"repository_id":selected})).await;
    assert_eq!(client.receive().await["result"]["code"], 0);
    wait_for("editor argument recording", || marker.exists()).await;
    let mut expected = raw_path.as_os_str().as_bytes().to_vec();
    expected.push(0);
    assert_eq!(fs::read(&marker).unwrap(), expected);
    assert_eq!(
        fs::read_to_string(f.root.join("editor-args.tty")).unwrap(),
        "no"
    );
    client
        .send(json!({"id":5,"method":"available_editors","repository_id":"obsolete"}))
        .await;
    assert_eq!(client.receive().await["result"]["configuration"], editor);
    for (id, path) in [(6, "outside-link"), (7, "metadata-link"), (8, "../outside")] {
        client
            .send(json!({"id":id,"method":"open_editor","path":path,"repository_id":selected}))
            .await;
        assert!(client.receive().await["error"].is_string());
    }
    let fail = f.root.join("fail-editor");
    editor_script(&fail, "#!/bin/sh\nexit 17\n");
    editor_preference(
        &f,
        json!({"kind":"command","program":fail,"args":[],"terminal":false}),
    );
    client
        .send(json!({"id":9,"method":"open_editor","path":"file"}))
        .await;
    assert!(
        client.receive().await["error"]
            .as_str()
            .unwrap()
            .contains("17")
    );
    let persistent = f.root.join("persistent-editor");
    let pid_file = f.root.join("editor-pid");
    let stop = f.root.join("stop-editor");
    editor_script(
        &persistent,
        "#!/bin/sh\nprintf '%s' \"$$\" > \"$1\"\nwhile [ ! -e \"$2\" ]; do sleep 0.05; done\n",
    );
    editor_preference(
        &f,
        json!({"kind":"command","program":persistent,"args":[pid_file,stop],"terminal":false}),
    );
    client
        .send(json!({"id":10,"method":"open_editor","path":"file"}))
        .await;
    let reply = timeout(Duration::from_secs(3), client.receive())
        .await
        .unwrap();
    assert_eq!(reply["result"]["code"], 0);
    wait_for("persistent editor start", || pid_file.exists()).await;
    let pid: u32 = fs::read_to_string(&pid_file).unwrap().parse().unwrap();
    let pgid = f
        .command("ps")
        .args(["-o", "pgid=", "-p", &pid.to_string()])
        .output()
        .unwrap();
    assert_eq!(
        String::from_utf8(pgid.stdout).unwrap().trim(),
        pid.to_string()
    );
    client.send(json!({"id":11,"method":"snapshot"})).await;
    assert_eq!(client.receive().await["result"]["root_id"], selected);
    client.0.close(None).await.unwrap();
    assert!(signal(server.id().unwrap(), "INT"));
    timeout(Duration::from_secs(10), server.wait())
        .await
        .unwrap()
        .unwrap();
    assert!(alive(pid));
    fs::write(stop, b"").unwrap();
    wait_for("persistent editor stopped", || !alive(pid)).await;
}
