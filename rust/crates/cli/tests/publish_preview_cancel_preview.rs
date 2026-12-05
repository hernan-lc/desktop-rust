#![cfg(unix)]

mod publish_preview_support;

use publish_preview_support::*;

#[test]
fn cancellation_while_waiting_for_registry_lock_is_read_only() {
    let f = Fixture::new();
    f.install_stub();
    let before = f.snapshot();
    // Prove the stub exercises a successful review before introducing contention.
    let mut baseline = f
        .preview_command()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    baseline
        .stdin
        .take()
        .unwrap()
        .write_all(f.request().to_string().as_bytes())
        .unwrap();
    let baseline = baseline.wait_with_output().unwrap();
    assert!(
        baseline.status.success(),
        "{}",
        String::from_utf8_lossy(&baseline.stderr)
    );
    assert!(serde_json::from_slice::<Value>(&baseline.stdout).unwrap()["basis"].is_string());
    assert_eq!(f.snapshot(), before);
    let real_git = String::from_utf8(f.run("sh", &["-c", "command -v git"]))
        .unwrap()
        .trim()
        .to_owned();
    let marker = f.root.join("availability");
    let count = f.root.join("count");
    executable(
        &f.bin.join("git"),
        "#!/bin/sh\n\"$REAL_GIT\" \"$@\"\nstatus=$?\nfor arg do\n if [ \"$arg\" = --absolute-git-dir ]; then\n  n=0; [ ! -f \"$COUNT\" ] || n=$(cat \"$COUNT\")\n  n=$((n+1)); printf '%s' \"$n\" > \"$COUNT\"\n  [ \"$n\" != 4 ] || printf ready > \"$MARKER\"\n fi\ndone\nexit \"$status\"\n",
    );
    let locked = f.root.join("lock-ready");
    let mut guard = f
        .command("flock")
        .args([
            "-x",
            f.registry.with_extension("lock").to_str().unwrap(),
            "sh",
            "-c",
            "printf ready > \"$LOCK_READY\"; exec cat",
        ])
        .env("LOCK_READY", &locked)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    wait_for(&locked, &mut guard, Duration::from_secs(5));
    let mut child = f
        .preview_command()
        .env("REAL_GIT", real_git)
        .env("COUNT", count)
        .env("MARKER", &marker)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(f.request().to_string().as_bytes())
        .unwrap();
    wait_for(&marker, &mut child, Duration::from_secs(45));
    thread::sleep(Duration::from_millis(300));
    assert!(child.try_wait().unwrap().is_none());
    f.run("kill", &["-INT", &child.id().to_string()]);
    let deadline = Instant::now() + Duration::from_secs(15);
    while child.try_wait().unwrap().is_none() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(20));
    }
    if child.try_wait().unwrap().is_none() {
        let _ = child.kill();
        let _ = child.wait();
        panic!("preview did not cancel");
    }
    let mut stdout = String::new();
    let mut stderr = String::new();
    child
        .stdout
        .take()
        .unwrap()
        .read_to_string(&mut stdout)
        .unwrap();
    child
        .stderr
        .take()
        .unwrap()
        .read_to_string(&mut stderr)
        .unwrap();
    assert!(!child.wait().unwrap().success());
    assert!(stdout.trim().is_empty());
    assert!(stderr.to_ascii_lowercase().contains("cancel"), "{stderr}");
    for secret in ["synthetic-secret", "c3ludGhldGljLXNlY3JldA=="] {
        assert!(!stdout.contains(secret));
        assert!(!stderr.contains(secret));
    }
    drop(guard.stdin.take());
    assert!(guard.wait().unwrap().success());
    fs::remove_file(f.bin.join("git")).unwrap();
    assert_eq!(f.snapshot(), before);
    assert!(
        !fs::read_to_string(f.root.join("gh-log"))
            .unwrap()
            .contains("POST")
    );
}

#[test]
fn preview_binds_owner_request_git_configuration_and_organization_identity() {
    let f = Fixture::new();
    f.install_stub();
    fs::write(
        f.root.join("orgs.json"),
        r#"[{"login":"ExampleOrg","id":987}]"#,
    )
    .unwrap();
    let before = f.snapshot();
    let request = f.request();
    let personal = preview(&f, request.clone(), false);
    assert_eq!(
        personal["actor"],
        json!({"login":"environment-user","id":303})
    );
    assert_eq!(
        personal["owner"],
        json!({"login":"environment-user","id":303,"kind":"personal"})
    );
    assert_eq!(personal["push_status"], "planned");
    assert_eq!(personal["pushes"].as_array().unwrap().len(), 1);
    assert_eq!(personal["pushes"][0]["branch"], "main");
    assert_eq!(
        personal["pushes"][0]["oid"],
        String::from_utf8(f.git(&["rev-parse", "HEAD"]))
            .unwrap()
            .trim()
    );
    assert_eq!(f.snapshot(), before);
    let mut org_request = request.clone();
    org_request["request"]["owner"] = json!("ExampleOrg");
    let organization = preview(&f, org_request.clone(), false);
    assert_eq!(
        organization["owner"],
        json!({"login":"ExampleOrg","id":987,"kind":"organization"})
    );
    assert_ne!(organization["basis"], personal["basis"]);
    assert_eq!(
        preview(&f, org_request.clone(), false)["basis"],
        organization["basis"]
    );
    for (key, value) in [
        ("name", json!("other-repo")),
        ("private", json!(false)),
        ("description", json!("exact description")),
    ] {
        let mut changed = org_request.clone();
        changed["request"][key] = value;
        assert_ne!(preview(&f, changed, false)["basis"], organization["basis"]);
    }
    let mut missing = org_request.clone();
    missing["request"]["owner"] = json!("MissingOrg");
    preview(&f, missing, true);
    assert_eq!(f.snapshot(), before);
    let first = organization["basis"].clone();
    f.git(&["config", "branch.main.merge", "refs/heads/alternate"]);
    let after_config = f.snapshot();
    let second = preview(&f, org_request.clone(), false)["basis"].clone();
    assert_ne!(first, second);
    assert_eq!(f.snapshot(), after_config);
    f.git(&[
        "remote",
        "add",
        "upstream",
        "https://github.com/fork/repo.git",
    ]);
    let after_remote = f.snapshot();
    let third = preview(&f, org_request.clone(), false)["basis"].clone();
    assert_ne!(second, third);
    assert_eq!(f.snapshot(), after_remote);
    fs::write(f.repo.join("file"), "second commit\n").unwrap();
    f.git(&["add", "--all"]);
    f.git(&["commit", "-qm", "second"]);
    let after_head = f.snapshot();
    let fourth = preview(&f, org_request.clone(), false)["basis"].clone();
    assert_ne!(third, fourth);
    assert_eq!(f.snapshot(), after_head);
    fs::write(
        f.root.join("orgs.json"),
        r#"[{"login":"ExampleOrg","id":988}]"#,
    )
    .unwrap();
    assert_ne!(preview(&f, org_request, false)["basis"], fourth);
    assert_eq!(f.snapshot(), after_head);
    let log = fs::read_to_string(f.root.join("gh-log")).unwrap();
    for method in ["POST", "PATCH", "PUT", "DELETE", "--input"] {
        assert!(!log.contains(method));
    }
}

#[test]
fn preview_rejects_invalid_local_state_and_provider_identifiers() {
    let f = Fixture::new();
    f.install_stub();
    let request = f.request();
    let before = f.snapshot();
    let mut no_account = request.clone();
    no_account["request"]["target"] = json!({"mode":"none"});
    preview(&f, no_account, true);
    assert_eq!(f.snapshot(), before);
    fs::write(
        f.root.join("user.json"),
        r#"{"id":9007199254740992,"login":"environment-user"}"#,
    )
    .unwrap();
    preview(&f, request.clone(), true);
    assert_eq!(f.snapshot(), before);
    fs::write(
        f.root.join("user.json"),
        r#"{"id":303,"login":"environment-user"}"#,
    )
    .unwrap();
    fs::write(
        f.root.join("orgs.json"),
        r#"[{"login":"ExampleOrg","id":9007199254740992}]"#,
    )
    .unwrap();
    let mut org = request.clone();
    org["request"]["owner"] = json!("ExampleOrg");
    preview(&f, org, true);
    assert_eq!(f.snapshot(), before);
    f.git(&[
        "remote",
        "add",
        "origin",
        "https://github.com/fork/repo.git",
    ]);
    let with_origin = f.snapshot();
    preview(&f, request.clone(), true);
    assert_eq!(f.snapshot(), with_origin);
    f.run(
        env!("CARGO_BIN_EXE_desktop-rs"),
        &[
            "--config",
            f.registry.to_str().unwrap(),
            "repositories",
            "forget",
            f.repo.to_str().unwrap(),
        ],
    );
    f.git(&["remote", "remove", "origin"]);
    let unsaved = f.snapshot();
    preview(&f, request, true);
    assert_eq!(f.snapshot(), unsaved);
}

#[test]
fn preview_refuses_concurrent_repository_and_registry_changes() {
    for kind in ["remote", "config", "head", "saved-record", "account"] {
        let f = Fixture::new();
        f.install_stub();
        fs::write(
            f.root.join("orgs.json"),
            r#"[{"login":"ExampleOrg","id":987}]"#,
        )
        .unwrap();
        fs::write(f.root.join("gh-delay"), "on").unwrap();
        let mut request = f.request();
        request["request"]["owner"] = json!("ExampleOrg");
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
        wait_for(
            &f.root.join("gh-started"),
            &mut child,
            Duration::from_secs(15),
        );
        match kind {
            "remote" => {
                f.git(&[
                    "remote",
                    "add",
                    "upstream",
                    "https://github.com/fork/repo.git",
                ]);
            }
            "config" => {
                f.git(&["config", "branch.main.merge", "refs/heads/changed"]);
            }
            "head" => {
                f.git(&["switch", "-qc", "other"]);
            }
            "account" => {
                let target = json!({"mode":"none"});
                let plan = preview(
                    &f,
                    json!({"method":"repository_account_preview","target":target}),
                    false,
                );
                assert_eq!(plan["can_apply"], true);
                preview(
                    &f,
                    json!({"method":"set_repository_account","target":target,"basis":plan["basis"]}),
                    false,
                );
            }
            _ => {
                let mut registry: Value =
                    serde_json::from_slice(&fs::read(&f.registry).unwrap()).unwrap();
                registry["records"] = json!([]);
                fs::write(&f.registry, registry.to_string()).unwrap();
            }
        }
        let after = f.snapshot();
        fs::write(f.root.join("gh-release"), "release").unwrap();
        let deadline = Instant::now() + Duration::from_secs(15);
        while child.try_wait().unwrap().is_none() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        if child.try_wait().unwrap().is_none() {
            let _ = child.kill();
            let _ = child.wait();
            panic!("preview race did not finish");
        }
        let output = child.wait_with_output().unwrap();
        assert!(!output.status.success(), "{kind}");
        assert!(output.stdout.is_empty(), "{kind}");
        for secret in [
            "synthetic-secret",
            "assigned-secret",
            "YXNzaWduZWQtc2VjcmV0",
        ] {
            assert!(!String::from_utf8_lossy(&output.stderr).contains(secret));
            assert!(!String::from_utf8_lossy(&output.stdout).contains(secret));
        }
        assert_eq!(f.snapshot(), after, "{kind}");
    }
}

#[test]
fn preview_plans_unborn_detached_and_tracking_branches_read_only() {
    let unborn = Fixture::new();
    unborn.install_stub();
    unborn.git(&["update-ref", "-d", "refs/heads/main"]);
    let before = unborn.snapshot();
    let value = preview(&unborn, unborn.request(), false);
    assert_eq!(value["push_status"], "unborn");
    assert_eq!(value["pushes"], json!([]));
    assert_eq!(unborn.snapshot(), before);
    let detached = Fixture::new();
    detached.install_stub();
    detached.git(&["switch", "--detach", "-q"]);
    let before = detached.snapshot();
    let value = preview(&detached, detached.request(), false);
    assert_eq!(value["push_status"], "detached");
    assert_eq!(value["pushes"], json!([]));
    assert_eq!(detached.snapshot(), before);
    let current = Fixture::new();
    current.install_stub();
    current.git(&["switch", "-qc", "feature"]);
    fs::write(current.repo.join("file"), "feature commit\n").unwrap();
    current.git(&["add", "--all"]);
    current.git(&["commit", "-qm", "feature"]);
    let before = current.snapshot();
    let value = preview(&current, current.request(), false);
    let pushes = value["pushes"].as_array().unwrap();
    assert_eq!(pushes.last().unwrap()["branch"], "feature");
    assert_eq!(
        pushes.last().unwrap()["oid"],
        String::from_utf8(current.git(&["rev-parse", "HEAD"]))
            .unwrap()
            .trim()
    );
    assert_eq!(current.snapshot(), before);
    let tracked = Fixture::new();
    tracked.install_stub();
    tracked.git(&["branch", "tracked"]);
    tracked.git(&[
        "remote",
        "add",
        "upstream",
        "https://github.com/fork/repo.git",
    ]);
    let tip = String::from_utf8(tracked.git(&["rev-parse", "tracked"])).unwrap();
    tracked.git(&["update-ref", "refs/remotes/upstream/stable", tip.trim()]);
    tracked.git(&[
        "symbolic-ref",
        "refs/remotes/upstream/HEAD",
        "refs/remotes/upstream/stable",
    ]);
    tracked.git(&["config", "branch.tracked.remote", "upstream"]);
    tracked.git(&["config", "branch.tracked.merge", "refs/heads/stable"]);
    let before = tracked.snapshot();
    let value = preview(&tracked, tracked.request(), false);
    assert_eq!(value["push_status"], "planned");
    assert_eq!(
        value["pushes"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| (
                item["branch"].as_str().unwrap(),
                item["role"].as_str().unwrap()
            ))
            .collect::<Vec<_>>(),
        vec![("tracked", "default"), ("main", "current")]
    );
    assert_eq!(value["pushes"][0]["oid"], tip.trim());
    assert_eq!(tracked.snapshot(), before);
}
