mod lfs_support;

use lfs_support::*;

#[cfg(unix)]
#[test]
fn lfs_setup_and_status_preserve_hooks_and_configuration() {
    use std::os::unix::fs::PermissionsExt;
    require_scratch!(scratch);
    let f = Fixture::unconfigured(&scratch, OsStr::new("inspection"), &[]);
    let hooks = f.repo.join(".git/hooks/pre-push");
    let local = f.repo.join(".git/config");
    let before = fs::read(&local).unwrap();
    let status = f.rpc(json!({"method":"lfs_status"}), true);
    assert_eq!(status["available"], true);
    assert_eq!(status["using_lfs"], false);
    assert!(!hooks.exists());
    assert_eq!(fs::read(&local).unwrap(), before);
    let attributes = f.repo.join(".gitattributes");
    fs::write(
        &attributes,
        "*.bin filter=lfs lockable\n*.excluded -filter\n",
    )
    .unwrap();
    let status = f.rpc(
        json!({"method":"lfs_status","paths":["payload.bin","payload.excluded"]}),
        true,
    );
    assert_eq!(status["using_lfs"], true);
    assert_eq!(status["files"][0]["tracked"], true);
    assert_eq!(status["files"][1]["tracked"], false);
    assert_eq!(
        status["patterns"],
        json!([
            {"pattern":"*.bin","source":".gitattributes","lockable":true,"tracked":true},
            {"pattern":"*.excluded","source":".gitattributes","lockable":false,"tracked":false}
        ])
    );
    assert_eq!(fs::read(&local).unwrap(), before);
    assert!(!hooks.exists());
    assert!(!f.repo.join(".git/lfs").exists());
    assert_eq!(
        fs::read_to_string(&attributes).unwrap(),
        "*.bin filter=lfs lockable\n*.excluded -filter\n"
    );
    fs::remove_file(&attributes).unwrap();
    assert_eq!(f.rpc(json!({"method":"lfs_install"}), true)["code"], 0);
    assert!(hooks.exists());
    assert_eq!(
        f.git(&["config", "--local", "filter.lfs.required"]).stdout,
        b"true\n"
    );
    assert!(!scratch.root.join("global").exists());
    f.git(&["lfs", "track", "*.bin"]);
    fs::write(f.repo.join("data.bin"), b"committed LFS body\n").unwrap();
    f.commit();
    let status = f.rpc(json!({"method":"lfs_status","paths":["data.bin","data.bin.txt",{"bytes":[255,46,98,105,110]}]}), true);
    assert_eq!(status["using_lfs"], true);
    assert_eq!(
        status["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["tracked"].clone())
            .collect::<Vec<_>>(),
        vec![json!(true), json!(false), json!(true)]
    );
    assert_eq!(status["patterns"][0]["source"], ".gitattributes");
    fs::remove_file(&hooks).unwrap();
    f.rpc(json!({"method":"lfs_status"}), true);
    assert!(!hooks.exists());
    f.rpc(json!({"method":"lfs_status","paths":["../outside"]}), false);
    f.rpc(json!({"method":"lfs_install","scope":"system"}), false);
    fs::write(&hooks, "#!/bin/sh\necho custom-hook\n").unwrap();
    fs::set_permissions(&hooks, fs::Permissions::from_mode(0o700)).unwrap();
    let failed = f.cli(
        &["repo", &json!({"method":"lfs_install"}).to_string()],
        false,
    );
    let failed: Value = serde_json::from_slice(&failed.stdout).unwrap();
    assert_ne!(failed["code"], 0);
    assert!(fs::read_to_string(&hooks).unwrap().contains("custom-hook"));
    assert_eq!(
        f.rpc(json!({"method":"lfs_install","force":true}), true)["code"],
        0
    );
    assert!(
        fs::read_to_string(&hooks)
            .unwrap()
            .contains("git lfs pre-push")
    );
    f.cli(
        &["lfs", "install", "--global", "--skip-repo", "--skip-smudge"],
        true,
    );
    assert!(
        String::from_utf8(f.git(&["config", "--global", "filter.lfs.smudge"]).stdout)
            .unwrap()
            .contains("--skip")
    );
    fs::remove_file(scratch.root.join("global")).unwrap();
}
#[cfg(unix)]
#[test]
fn lfs_global_install_preserves_private_hooks_and_custom_filters() {
    use std::os::unix::fs::PermissionsExt;
    require_scratch!(scratch);
    let f = Fixture::unconfigured(&scratch, OsStr::new("global-hooks"), &[]);
    let hook = f.repo.join(".git/hooks/pre-push");
    let secret = "synthetic-hook-secret";
    fs::write(&hook, format!("#!/bin/sh\necho {secret}\n")).unwrap();
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o700)).unwrap();
    let result = f.cli(
        &[
            "repo",
            &json!({"method":"lfs_install","scope":"global"}).to_string(),
        ],
        false,
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&result.stdout).unwrap()["error_kind"],
        "configuration"
    );
    assert!(fs::read_to_string(&hook).unwrap().contains(secret));
    assert!(!String::from_utf8_lossy(&result.stdout).contains(secret));
    assert!(!String::from_utf8_lossy(&result.stderr).contains(secret));
    assert_eq!(
        f.git(&["config", "--global", "filter.lfs.required"]).stdout,
        b"true\n"
    );
    assert_eq!(
        f.rpc(
            json!({"method":"lfs_install","scope":"global","force":true}),
            true
        )["code"],
        0
    );
    let updated = fs::read_to_string(&hook).unwrap();
    assert!(updated.contains("git lfs pre-push") && !updated.contains(secret));
    fs::remove_file(scratch.root.join("global")).unwrap();

    let outside = scratch.root.join("not a repository");
    fs::create_dir(&outside).unwrap();
    let secret = "custom-clean-synthetic-filter-secret -- %f";
    f.git(&["config", "--global", "filter.lfs.clean", secret]);
    let install = |force: bool| {
        let mut command = f.command(env!("CARGO_BIN_EXE_desktop-rs"));
        command
            .arg("-C")
            .arg(&outside)
            .args(["lfs", "install", "--global", "--skip-repo"]);
        if force {
            command.arg("--force");
        }
        command.output().unwrap()
    };
    let failed = install(false);
    assert!(!failed.status.success());
    assert_eq!(
        serde_json::from_slice::<Value>(&failed.stdout).unwrap()["error_kind"],
        "configuration"
    );
    assert!(!String::from_utf8_lossy(&failed.stdout).contains(secret));
    assert!(!String::from_utf8_lossy(&failed.stderr).contains(secret));
    assert_eq!(
        String::from_utf8(f.git(&["config", "--global", "filter.lfs.clean"]).stdout)
            .unwrap()
            .trim(),
        secret
    );
    let forced = install(true);
    assert!(
        forced.status.success(),
        "{}",
        String::from_utf8_lossy(&forced.stderr)
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&forced.stdout).unwrap()["code"],
        0
    );
    assert_eq!(
        f.git(&["config", "--global", "filter.lfs.clean"]).stdout,
        b"git-lfs clean -- %f\n"
    );
}
#[cfg(unix)]
#[tokio::test]
async fn lfs_standalone_and_empty_bridge_work_without_a_repository() {
    use futures_util::{SinkExt, StreamExt};
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt, BufReader};
    use tokio::time::timeout;
    use tokio_tungstenite::tungstenite::{Message, client::IntoClientRequest};
    require_scratch!(scratch);
    let f = Fixture::unconfigured(&scratch, OsStr::new("command-fixture"), &[]);
    let outside = scratch.root.join("not a repository");
    fs::create_dir(&outside).unwrap();
    let global = scratch.root.join("global");
    let cli = |args: &[&str], success: bool| {
        let result = f
            .command(env!("CARGO_BIN_EXE_desktop-rs"))
            .arg("-C")
            .arg(&outside)
            .args(args)
            .output()
            .unwrap();
        assert_eq!(
            result.status.success(),
            success,
            "{args:?}: {}",
            String::from_utf8_lossy(&result.stderr)
        );
        serde_json::from_slice::<Value>(&result.stdout).unwrap_or(Value::Null)
    };
    assert_eq!(cli(&["lfs", "tool-status"], true)["available"], true);
    assert_eq!(
        cli(
            &["repo", &json!({"method":"lfs_tool_status"}).to_string()],
            true
        )["available"],
        true
    );
    assert_eq!(cli(&["lfs"], true)["available"], true);
    assert!(!global.exists());
    cli(&["lfs", "install", "--global"], false);
    assert!(!global.exists());
    assert_eq!(
        cli(
            &["lfs", "install", "--global", "--skip-repo", "--skip-smudge"],
            true
        )["code"],
        0
    );
    assert!(
        String::from_utf8(f.git(&["config", "--global", "filter.lfs.smudge"]).stdout)
            .unwrap()
            .contains("--skip")
    );
    assert_eq!(
        cli(
            &[
                "repo",
                &json!({"method":"lfs_install","scope":"global","skip_repo":true,"force":true})
                    .to_string()
            ],
            true
        )["code"],
        0
    );
    fs::remove_file(&global).unwrap();

    let mut server = tokio::process::Command::new(env!("CARGO_BIN_EXE_desktop-rs"))
        .arg("-C")
        .arg(&outside)
        .arg("--config")
        .arg(scratch.root.join("registry.json"))
        .args(["serve", "--empty", "--port", "0"])
        .current_dir(&outside)
        .env("HOME", &scratch.root)
        .env("PATH", &scratch.path)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", &global)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_CONFIG_COUNT")
        .env_remove("GIT_CONFIG_PARAMETERS")
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut lines = BufReader::new(server.stderr.take().unwrap()).lines();
    let line = timeout(Duration::from_secs(10), lines.next_line())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let (origin, token) = line
        .strip_prefix("Open ")
        .unwrap()
        .split_once("/#token=")
        .unwrap();
    let authority = origin.strip_prefix("http://").unwrap();
    let mut request = format!("ws://{authority}/ws")
        .into_client_request()
        .unwrap();
    request
        .headers_mut()
        .insert("Origin", origin.parse().unwrap());
    let (mut socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
    socket
        .send(Message::text(json!({"token":token}).to_string()))
        .await
        .unwrap();
    let ready = timeout(Duration::from_secs(10), socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(ready.to_text().unwrap()).unwrap()["ready"],
        true
    );
    for request in [
        json!({"id":1,"method":"lfs_status"}),
        json!({"id":2,"method":"lfs_install","scope":"global","skip_repo":true}),
        json!({"id":3,"method":"lfs_install","scope":"local"}),
        json!({"id":4,"method":"lfs_checkout"}),
        json!({"id":5,"method":"lfs_status","paths":["file"]}),
        json!({"id":6,"method":"snapshot"}),
        json!({"id":7,"method":"lfs_tool_status","repository_id":"an obsolete repository"}),
    ] {
        socket
            .send(Message::text(request.to_string()))
            .await
            .unwrap();
        let message = timeout(Duration::from_secs(10), socket.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let reply: Value = serde_json::from_str(message.to_text().unwrap()).unwrap();
        assert_eq!(reply["id"], request["id"]);
        match request["id"].as_u64().unwrap() {
            1 | 7 => assert_eq!(reply["result"]["available"], true),
            2 => assert_eq!(reply["result"]["code"], 0),
            3..=5 => assert!(reply.get("error").is_some(), "{reply}"),
            6 => assert!(reply["result"].is_null()),
            _ => unreachable!(),
        }
    }
    socket.close(None).await.unwrap();
    assert!(
        Command::new("kill")
            .args(["-INT", &server.id().unwrap().to_string()])
            .status()
            .unwrap()
            .success()
    );
    assert!(
        timeout(Duration::from_secs(10), server.wait())
            .await
            .unwrap()
            .unwrap()
            .success()
    );
}
#[cfg(unix)]
#[test]
fn lfs_tracking_preserves_index_permissions_and_attribute_boundaries() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    require_scratch!(scratch);
    let f = Fixture::unconfigured(&scratch, OsStr::new("lock-rules"), &[]);
    f.rpc(json!({"method":"lfs_install"}), true);
    let file = f.repo.join("file.asset");
    fs::write(&file, b"existing regular Git content").unwrap();
    f.commit();
    let original = f.git(&["show", ":file.asset"]).stdout;
    assert_eq!(
        f.rpc(
            json!({"method":"lfs_track","patterns":["*.asset"],"lockable":true}),
            true
        )["code"],
        0
    );
    assert_eq!(fs::read(&file).unwrap(), original);
    assert_eq!(fs::metadata(&file).unwrap().permissions().mode() & 0o222, 0);
    assert_eq!(f.git(&["show", ":file.asset"]).stdout, original);
    assert_eq!(
        f.rpc(
            json!({"method":"lfs_track","patterns":["*.asset"],"lockable":false}),
            true
        )["code"],
        0
    );
    assert_ne!(fs::metadata(&file).unwrap().permissions().mode() & 0o200, 0);
    assert_eq!(
        f.rpc(json!({"method":"lfs_untrack","patterns":["*.asset"]}), true)["code"],
        0
    );

    let f = Fixture::unconfigured(&scratch, OsStr::new("tracking"), &[]);
    f.rpc(json!({"method":"lfs_install"}), true);
    let attributes = f.repo.join(".gitattributes");
    fs::write(&attributes, "# preserve this comment\nordinary text=auto\n").unwrap();
    f.commit();
    let result = f.cli(
        &["lfs", "track", "--filename", "--", "literal[1]*.bin"],
        true,
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&result.stdout).unwrap()["code"],
        0
    );
    let status = f.rpc(
        json!({"method":"lfs_status","paths":["literal[1]*.bin","literal11foo.bin"]}),
        true,
    );
    assert_eq!(status["files"][0]["tracked"], true);
    assert_eq!(status["files"][1]["tracked"], false);
    let text = fs::read_to_string(&attributes).unwrap();
    assert!(text.contains("# preserve this comment") && text.contains("ordinary text=auto"));
    assert!(
        f.git(&["diff", "--cached", "--name-only"])
            .stdout
            .is_empty()
    );
    assert_eq!(
        f.rpc(
            json!({"method":"lfs_track","patterns":["-leading.bin"]}),
            true
        )["code"],
        0
    );
    assert_eq!(
        f.rpc(
            json!({"method":"lfs_status","paths":["-leading.bin"]}),
            true
        )["files"][0]["tracked"],
        true
    );
    assert_eq!(
        f.rpc(
            json!({"method":"lfs_untrack","patterns":["-leading.bin"]}),
            true
        )["code"],
        0
    );
    assert_eq!(
        f.rpc(
            json!({"method":"lfs_status","paths":["-leading.bin"]}),
            true
        )["files"][0]["tracked"],
        false
    );
    for patterns in [json!(["../outside"]), json!(["bad\npattern"]), json!([])] {
        f.rpc(json!({"method":"lfs_track","patterns":patterns}), false);
    }
    let previous = fs::read(&attributes).unwrap();
    fs::remove_file(&attributes).unwrap();
    let sentinel = scratch.root.join("outside-attributes");
    fs::write(&sentinel, b"outside").unwrap();
    symlink(&sentinel, &attributes).unwrap();
    f.rpc(json!({"method":"lfs_track","patterns":["*.bad"]}), false);
    assert_eq!(fs::read(&sentinel).unwrap(), b"outside");
    fs::remove_file(&attributes).unwrap();
    fs::write(attributes, previous).unwrap();
}
