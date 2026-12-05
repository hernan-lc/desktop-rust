#![cfg(unix)]

mod publish_preview_support;

use publish_preview_support::*;

#[test]
fn reviewed_origin_continuation_assigns_account_once_without_pushing() {
    for (owner, owner_id, effective) in [
        ("alicecase", 101, false),
        ("ExampleOrg", 987, false),
        ("environment-user", 303, true),
    ] {
        let f = Fixture::new();
        f.install_stub();
        let (receipt, plan) = prepare_origin(&f, owner, owner_id, effective);
        let before = f.snapshot();
        assert_eq!(
            publish_operation_cli(&f, "continue-preview", &[&receipt]),
            plan
        );
        preview(
            &f,
            json!({"method":"publish_continue","receipt_id":receipt,"basis":plan["basis"],"acknowledge_partial":false}),
            true,
        );
        let no_consent = bounded_command(
            publish_command(
                &f,
                "continue",
                &[&receipt, "--basis", plan["basis"].as_str().unwrap()],
            ),
            None,
        );
        assert!(!no_consent.status.success());
        assert_eq!(f.snapshot(), before);
        let result = preview(
            &f,
            json!({"method":"publish_continue","receipt_id":receipt,"basis":plan["basis"],"acknowledge_partial":true}),
            false,
        );
        assert_eq!(result["phase"], "account_assigned");
        assert_eq!(result["receipt_id"], receipt);
        let history = preview(&f, json!({"method":"publish_history"}), false);
        assert_eq!(history["receipts"][0]["phase"], "account_assigned");
        assert_eq!(
            String::from_utf8(f.git(&["config", "--get", "remote.origin.url"]))
                .unwrap()
                .trim(),
            format!("https://github.com/{owner}/example-repo.git")
        );
        assert_eq!(
            String::from_utf8(f.git(&["config", "--get-all", "remote.origin.fetch"]))
                .unwrap()
                .trim(),
            "+refs/heads/*:refs/remotes/origin/*"
        );
        let account = preview(&f, json!({"method":"repository_account"}), false);
        assert_eq!(
            account["assignment"]["mode"],
            if effective { "effective" } else { "assigned" }
        );
        if !effective {
            assert_eq!(account["assignment"]["id"], 101);
            assert_eq!(account["assignment"]["host"], "github.com");
            assert_eq!(account["scoped_metadata"], true);
        }
        let after = f.snapshot();
        assert_eq!(&after[1..4], &before[1..4]);
        preview(
            &f,
            json!({"method":"publish_continue","receipt_id":receipt,"basis":plan["basis"],"acknowledge_partial":true}),
            true,
        );
        assert_eq!(f.snapshot(), after);
        assert_eq!(
            fs::read_to_string(f.root.join("post-log")).unwrap(),
            "POST\n"
        );
        assert!(
            !fs::read_to_string(f.root.join("gh-log"))
                .unwrap()
                .contains("POST")
        );
    }
}

#[test]
fn occupied_config_lock_records_unknown_without_replay() {
    let f = Fixture::new();
    f.install_stub();
    let (receipt, plan) = prepare_origin(&f, "alicecase", 101, false);
    let before = f.snapshot();
    let lock = f.repo.join(".git/config.lock");
    fs::write(&lock, b"other-operation-sentinel").unwrap();
    let result = preview(
        &f,
        json!({"method":"publish_continue","receipt_id":receipt,"basis":plan["basis"],"acknowledge_partial":true}),
        false,
    );
    assert_eq!(result["phase"], "origin_unknown");
    assert_eq!(fs::read(&lock).unwrap(), b"other-operation-sentinel");
    let after = f.snapshot();
    assert_eq!(&after[..4], &before[..4]);
    fs::remove_file(lock).unwrap();
    let retained = f.snapshot();
    preview(
        &f,
        json!({"method":"publish_continue","receipt_id":receipt,"basis":plan["basis"],"acknowledge_partial":true}),
        true,
    );
    assert_eq!(f.snapshot(), retained);
    assert_eq!(
        preview(&f, json!({"method":"publish_history"}), false)["receipts"][0]["phase"],
        "origin_unknown"
    );
    assert_eq!(
        fs::read_to_string(f.root.join("post-log")).unwrap(),
        "POST\n"
    );
}

#[test]
fn origin_preview_rejects_rewrites_occupied_config_and_fork_metadata() {
    for kind in [
        "insteadOf",
        "pushInsteadOf",
        "pushurl",
        "fetch",
        "fork",
        "global",
        "worktree",
        "include",
        "trailing",
    ] {
        let f = Fixture::new();
        f.install_stub();
        let (receipt, _) = prepare_origin(&f, "alicecase", 101, false);
        match kind {
            "insteadOf" | "pushInsteadOf" => {
                f.git(&[
                    "config",
                    &format!("url.ssh://untrusted.invalid/.{kind}"),
                    "https://github.com/",
                ]);
            }
            "pushurl" => {
                f.git(&[
                    "config",
                    "--add",
                    "remote.origin.pushurl",
                    "https://assigned-secret@untrusted.invalid/foreign.git",
                ]);
            }
            "fetch" => {
                f.git(&[
                    "config",
                    "--add",
                    "remote.origin.fetch",
                    "+refs/heads/*:refs/remotes/origin/*",
                ]);
            }
            "fork" => {
                let mut response = repository_response("alicecase", 101);
                response["fork"] = json!(true);
                response["parent"] =
                    json!({"full_name":"other/base","html_url":"https://github.com/other/base"});
                fs::write(
                    f.root.join("repository-response.json"),
                    response.to_string(),
                )
                .unwrap();
            }
            "global" => {
                fs::write(
                    f.root.join("global"),
                    "[url \"ssh://untrusted.invalid/\"]\n insteadOf = https://github.com/\n",
                )
                .unwrap();
            }
            "worktree" => {
                f.git(&["config", "extensions.worktreeConfig", "true"]);
                f.git(&[
                    "config",
                    "--worktree",
                    "remote.origin.fetch",
                    "+refs/heads/*:refs/remotes/origin/*",
                ]);
            }
            "include" => {
                let include = f.root.join("included-config");
                fs::write(
                    &include,
                    "[remote \"origin\"]\n fetch = +refs/heads/*:refs/remotes/origin/*\n",
                )
                .unwrap();
                use std::io::Write as _;
                let mut config = fs::OpenOptions::new()
                    .append(true)
                    .open(f.repo.join(".git/config"))
                    .unwrap();
                writeln!(
                    config,
                    "[includeIf \"gitdir:{}\"]\n path = {}",
                    f.repo.join(".git").display(),
                    include.display()
                )
                .unwrap();
            }
            _ => {
                use std::io::Write as _;
                let mut config = fs::OpenOptions::new()
                    .append(true)
                    .open(f.repo.join(".git/config"))
                    .unwrap();
                write!(config, "[user]\n name = dangling\\").unwrap();
            }
        }
        let before = if kind == "trailing" {
            None
        } else {
            Some(f.snapshot())
        };
        let request = json!({"method":"publish_continue_preview","receipt_id":receipt});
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
        if output.status.success() {
            let value: Value = serde_json::from_slice(&output.stdout).unwrap();
            assert_eq!(value["can_continue"], false, "{kind}");
        } else {
            assert!(output.stdout.is_empty(), "{kind}");
        }
        assert!(!String::from_utf8_lossy(&output.stderr).contains("assigned-secret"));
        if let Some(before) = before {
            assert_eq!(f.snapshot(), before, "{kind}");
        }
        assert_eq!(
            fs::read_to_string(f.root.join("post-log")).unwrap(),
            "POST\n"
        );
    }
}

#[test]
fn unsafe_git_config_paths_are_rejected_before_mutation() {
    use std::os::unix::fs::symlink;
    for kind in ["symlink", "hardlink", "fifo"] {
        let f = Fixture::new();
        f.install_stub();
        let (receipt, plan) = prepare_origin(&f, "alicecase", 101, false);
        let config = f.repo.join(".git/config");
        let original = fs::read(&config).unwrap();
        let outside = f.root.join("outside-config");
        match kind {
            "symlink" => {
                fs::write(&outside, &original).unwrap();
                fs::remove_file(&config).unwrap();
                symlink(&outside, &config).unwrap();
            }
            "hardlink" => {
                fs::hard_link(&config, &outside).unwrap();
            }
            _ => {
                fs::remove_file(&config).unwrap();
                f.run("mkfifo", &[config.to_str().unwrap()]);
            }
        }
        let request = json!({"method":"publish_continue","receipt_id":receipt,"basis":plan["basis"],"acknowledge_partial":true}).to_string();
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
            .write_all(request.as_bytes())
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(8);
        while child.try_wait().unwrap().is_none() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        if child.try_wait().unwrap().is_none() {
            let _ = child.kill();
            let _ = child.wait();
            panic!("{kind} config blocked continuation");
        }
        let output = child.wait_with_output().unwrap();
        if output.status.success() {
            let result: Value = serde_json::from_slice(&output.stdout).unwrap();
            assert!(result["phase"] == "created" || result["phase"] == "origin_unknown");
        } else {
            assert!(output.stdout.is_empty());
        }
        if kind == "fifo" {
            let cli = bounded_command(
                publish_command(
                    &f,
                    "continue",
                    &[
                        &receipt,
                        "--basis",
                        plan["basis"].as_str().unwrap(),
                        "--acknowledge-partial",
                    ],
                ),
                None,
            );
            assert!(!cli.status.success());
            assert!(cli.stdout.is_empty());
        } else {
            assert_eq!(fs::read(&outside).unwrap(), original);
        }
        if kind == "symlink" {
            assert!(fs::symlink_metadata(&config).unwrap().is_symlink());
        }
        if kind == "hardlink" {
            assert_eq!(fs::read(&config).unwrap(), original);
        }
        assert_eq!(
            fs::read_to_string(f.root.join("post-log")).unwrap(),
            "POST\n"
        );
    }
}

#[test]
fn fifo_includes_and_unsafe_system_configuration_fail_promptly() {
    use std::os::unix::fs::symlink;
    for kind in [
        "local-include",
        "global-include",
        "system-fifo",
        "system-symlink",
        "system-writable",
        "system-default",
    ] {
        let f = Fixture::new();
        f.install_stub();
        let (receipt, plan) = prepare_origin(&f, "alicecase", 101, false);
        let config = f.repo.join(".git/config");
        let original = fs::read(&config).unwrap();
        let path = f.root.join("unsafe-config");
        match kind {
            "local-include" | "global-include" => {
                f.run("mkfifo", &[path.to_str().unwrap()]);
                let include = format!("[include]\n path = {}\n", path.display());
                if kind == "local-include" {
                    use std::io::Write as _;
                    let mut file = fs::OpenOptions::new().append(true).open(&config).unwrap();
                    write!(file, "\n{include}").unwrap();
                } else {
                    fs::write(f.root.join("global"), include).unwrap();
                    fs::set_permissions(f.root.join("global"), fs::Permissions::from_mode(0o600))
                        .unwrap();
                }
            }
            "system-fifo" => {
                f.run("mkfifo", &[path.to_str().unwrap()]);
            }
            "system-symlink" => {
                let target = f.root.join("system-target");
                fs::write(&target, "private system sentinel").unwrap();
                symlink(&target, &path).unwrap();
            }
            "system-writable" => {
                fs::write(&path, "[core]\n autocrlf = false\n").unwrap();
                fs::set_permissions(&path, fs::Permissions::from_mode(0o666)).unwrap();
            }
            _ => {}
        }
        let payload = json!({"method":"publish_continue","receipt_id":receipt,"basis":plan["basis"],"acknowledge_partial":true});
        let mut command = f.preview_command();
        if kind.starts_with("system-") {
            command.env_remove("GIT_CONFIG_NOSYSTEM");
            if kind != "system-default" {
                command.env("GIT_CONFIG_SYSTEM", &path);
            } else {
                command.env_remove("GIT_CONFIG_SYSTEM");
                let shadow = f.root.join("no-system-git");
                fs::create_dir(&shadow).unwrap();
                executable(
                    &shadow.join("git"),
                    "#!/bin/sh\nprintf blocked > \"$GIT_MARKER\"\nexit 97\n",
                );
                let mut paths = vec![shadow, f.bin.clone()];
                paths.extend(std::env::split_paths(&std::env::var_os("PATH").unwrap()));
                command
                    .env("PATH", std::env::join_paths(paths).unwrap())
                    .env("GIT_MARKER", f.root.join("git-invoked"));
            }
        }
        let output = bounded_command(command, Some(&payload));
        if kind == "local-include" || kind == "global-include" {
            let output = bounded_command(
                publish_command(
                    &f,
                    "continue",
                    &[
                        &receipt,
                        "--basis",
                        plan["basis"].as_str().unwrap(),
                        "--acknowledge-partial",
                    ],
                ),
                None,
            );
            assert!(!output.status.success(), "CLI {kind}");
            assert!(output.stdout.is_empty());
        }
        assert!(!output.status.success(), "{kind}");
        assert!(output.stdout.is_empty());
        if kind == "system-default" {
            assert!(
                String::from_utf8_lossy(&output.stderr)
                    .to_ascii_lowercase()
                    .contains("system")
            );
            assert!(!f.root.join("git-invoked").exists());
        }
        if kind == "system-symlink" {
            assert_eq!(
                fs::read_to_string(f.root.join("system-target")).unwrap(),
                "private system sentinel"
            );
            assert!(fs::symlink_metadata(&path).unwrap().is_symlink());
        }
        if kind == "local-include" {
            fs::write(&config, &original).unwrap();
        }
        if kind == "global-include" {
            fs::remove_file(f.root.join("global")).unwrap();
        }
        assert_eq!(fs::read(&config).unwrap(), original);
        assert_eq!(
            preview(&f, json!({"method":"publish_history"}), false)["receipts"][0]["phase"],
            "created"
        );
        assert_eq!(
            fs::read_to_string(f.root.join("post-log")).unwrap(),
            "POST\n"
        );
    }
}

#[test]
fn explicit_private_system_config_is_preserved_during_continuation() {
    let f = Fixture::new();
    f.install_stub();
    let (receipt, _) = prepare_origin(&f, "alicecase", 101, false);
    let config = f.root.join("system-config");
    fs::write(&config, "[core]\n autocrlf = false\n").unwrap();
    fs::set_permissions(&config, fs::Permissions::from_mode(0o600)).unwrap();
    let original = fs::read(&config).unwrap();
    let mut command = f.preview_command();
    command
        .env_remove("GIT_CONFIG_NOSYSTEM")
        .env("GIT_CONFIG_SYSTEM", &config);
    let output = bounded_command(
        command,
        Some(&json!({"method":"publish_continue_preview","receipt_id":receipt})),
    );
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let plan: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(plan["can_continue"], true);
    let mut command = f.preview_command();
    command
        .env_remove("GIT_CONFIG_NOSYSTEM")
        .env("GIT_CONFIG_SYSTEM", &config);
    let output = bounded_command(
        command,
        Some(
            &json!({"method":"publish_continue","receipt_id":receipt,"basis":plan["basis"],"acknowledge_partial":true}),
        ),
    );
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&output.stdout).unwrap()["phase"],
        "account_assigned"
    );
    assert_eq!(fs::read(config).unwrap(), original);
    assert_eq!(
        fs::read_to_string(f.root.join("post-log")).unwrap(),
        "POST\n"
    );
}

#[test]
fn origin_continuation_rejects_concurrent_changes_and_cancellation() {
    for kind in ["origin", "config", "record", "account", "cancel"] {
        let f = Fixture::new();
        f.install_stub();
        let (receipt, plan) = prepare_origin(&f, "alicecase", 101, false);
        fs::write(f.root.join("repo-delay"), "on").unwrap();
        let payload = json!({"method":"publish_continue","receipt_id":receipt,"basis":plan["basis"],"acknowledge_partial":true});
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
            .write_all(payload.to_string().as_bytes())
            .unwrap();
        wait_for(
            &f.root.join("gh-started"),
            &mut child,
            Duration::from_secs(15),
        );
        match kind {
            "origin" => {
                f.git(&[
                    "remote",
                    "add",
                    "origin",
                    "https://github.com/other/repo.git",
                ]);
            }
            "config" => {
                f.git(&["config", "branch.main.merge", "refs/heads/other"]);
            }
            "record" | "account" => {
                let mut data: Value =
                    serde_json::from_slice(&fs::read(&f.registry).unwrap()).unwrap();
                let row = data["records"]
                    .as_array_mut()
                    .unwrap()
                    .iter_mut()
                    .find(|r| r["path"] == f.repo.to_str().unwrap())
                    .unwrap();
                if kind == "record" {
                    row["id"] = json!(uuid::Uuid::new_v4().to_string());
                } else {
                    let account = &mut row["account"];
                    account["assignment"] = json!({"mode":"none"});
                    account["association"] = Value::Null;
                    account["source_remote"] = Value::Null;
                    account["revision"] = json!(account["revision"].as_u64().unwrap() + 1);
                }
                fs::write(&f.registry, data.to_string()).unwrap();
                fs::set_permissions(&f.registry, fs::Permissions::from_mode(0o600)).unwrap();
            }
            _ => {
                f.run("kill", &["-INT", &child.id().to_string()]);
            }
        }
        let retained = f.snapshot();
        fs::write(f.root.join("gh-release"), "release").unwrap();
        let deadline = Instant::now() + Duration::from_secs(15);
        while child.try_wait().unwrap().is_none() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        if child.try_wait().unwrap().is_none() {
            let _ = child.kill();
            let _ = child.wait();
            panic!("origin {kind} did not finish");
        }
        let output = child.wait_with_output().unwrap();
        if output.status.success() {
            let result: Value = serde_json::from_slice(&output.stdout).unwrap();
            assert_ne!(result["phase"], "account_assigned");
        } else {
            assert!(output.stdout.is_empty());
        }
        assert!(!String::from_utf8_lossy(&output.stderr).contains("assigned-secret"));
        assert_eq!(f.snapshot(), retained);
        assert_eq!(
            fs::read_to_string(f.root.join("post-log")).unwrap(),
            "POST\n"
        );
    }
}

#[test]
fn replaced_config_lock_is_not_removed_or_committed() {
    let f = Fixture::new();
    f.install_stub();
    let (receipt, plan) = prepare_origin(&f, "alicecase", 101, false);
    let before = f.snapshot();
    let lock = f.repo.join(".git/config.lock");
    let parked = f.root.join("original-config-lock");
    fs::write(f.root.join("lock-gate"), "on").unwrap();
    let mut child = f
        .preview_command()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(json!({"method":"publish_continue","receipt_id":receipt,"basis":plan["basis"],"acknowledge_partial":true}).to_string().as_bytes()).unwrap();
    wait_for(
        &f.root.join("gh-started"),
        &mut child,
        Duration::from_secs(15),
    );
    assert!(lock.is_file());
    assert_eq!(
        preview(&f, json!({"method":"publish_history"}), false)["receipts"][0]["phase"],
        "origin_unknown"
    );
    fs::rename(&lock, &parked).unwrap();
    fs::write(&lock, b"foreign-lock-sentinel").unwrap();
    fs::write(f.root.join("gh-release"), "release").unwrap();
    let deadline = Instant::now() + Duration::from_secs(15);
    while child.try_wait().unwrap().is_none() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(20));
    }
    if child.try_wait().unwrap().is_none() {
        let _ = child.kill();
        let _ = child.wait();
        panic!("config lock replacement did not finish");
    }
    let output = child.wait_with_output().unwrap();
    if output.status.success() {
        assert_eq!(
            serde_json::from_slice::<Value>(&output.stdout).unwrap()["phase"],
            "origin_unknown"
        );
    } else {
        assert!(output.stdout.is_empty());
    }
    assert_eq!(fs::read(&lock).unwrap(), b"foreign-lock-sentinel");
    let after = f.snapshot();
    assert_eq!(&after[..4], &before[..4]);
    assert_eq!(
        preview(&f, json!({"method":"publish_history"}), false)["receipts"][0]["phase"],
        "origin_unknown"
    );
    assert!(f.git(&["remote"]).is_empty());
    assert_eq!(
        fs::read_to_string(f.root.join("post-log")).unwrap(),
        "POST\n"
    );
}
