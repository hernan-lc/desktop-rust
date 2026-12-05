#![cfg(unix)]

mod publish_preview_support;

use publish_preview_support::*;

#[test]
fn creation_requires_consent_and_performs_exactly_one_pinned_post() {
    for (owner, owner_id, effective) in [
        ("alicecase", 101, false),
        ("ExampleOrg", 987, false),
        ("environment-user", 303, true),
    ] {
        let f = Fixture::new();
        f.install_stub();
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
            &f,
            json!({"method":"publish_preview","request":request}),
            false,
        );
        let before = f.snapshot();
        preview(
            &f,
            json!({"method":"publish_create","request":request,"basis":plan["basis"],"acknowledge_partial":false}),
            true,
        );
        let basis = plan["basis"].as_str().unwrap();
        let mut cli_args = if effective {
            vec!["--effective"]
        } else {
            vec!["--login", "AliceCase"]
        };
        cli_args.extend([
            "--owner",
            owner,
            "--name",
            "example-repo",
            "--description",
            " exact description\n",
            "--basis",
            basis,
        ]);
        let denied = bounded_command(publish_command(&f, "create", &cli_args), None);
        assert!(!denied.status.success());
        assert!(!f.root.join("post-log").exists());
        let result = if owner == "ExampleOrg" {
            preview(
                &f,
                json!({"method":"publish_create","request":request,"basis":plan["basis"],"acknowledge_partial":true}),
                false,
            )
        } else {
            cli_args.push("--acknowledge-partial");
            publish_operation_cli(&f, "create", &cli_args)
        };
        assert_eq!(result["phase"], "created");
        assert!(result["receipt_id"].is_string());
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(f.root.join("post-body")).unwrap()).unwrap(),
            json!({"name":"example-repo","description":" exact description\n","private":true})
        );
        let log = fs::read_to_string(f.root.join("gh-log")).unwrap();
        let expected = if owner == "ExampleOrg" {
            "/orgs/ExampleOrg/repos"
        } else {
            "/user/repos"
        };
        assert!(
            log.lines()
                .any(|line| line.contains("--method POST") && line.contains(expected))
        );
        assert_eq!(
            fs::read_to_string(f.root.join("post-log")).unwrap(),
            "POST\n"
        );
        assert_eq!(&f.snapshot()[..4], &before[..4]);
        let history = preview(&f, json!({"method":"publish_history"}), false);
        assert_eq!(history["receipts"][0]["phase"], "created");
        preview(
            &f,
            json!({"method":"publish_create","request":request,"basis":plan["basis"],"acknowledge_partial":true}),
            true,
        );
        preview(
            &f,
            json!({"method":"acknowledge_publish","receipt_id":result["receipt_id"]}),
            false,
        );
        assert_eq!(
            preview(
                &f,
                json!({"method":"publish_preview","request":request}),
                false
            )["can_create"],
            false
        );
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
        assert_eq!(
            preview(&f, json!({"method":"publish_history"}), false)["receipts"][0]["phase"],
            "created"
        );
        assert_eq!(
            preview(
                &f,
                json!({"method":"publish_preview","request":request}),
                false
            )["can_create"],
            false
        );
        assert_eq!(
            fs::read_to_string(f.root.join("post-log")).unwrap(),
            "POST\n"
        );
    }
}

#[test]
fn cancelled_or_concurrent_creation_never_repeats_post() {
    for kind in ["cancel", "concurrent"] {
        let f = Fixture::new();
        f.install_stub();
        fs::write(
            f.root.join("repository-response.json"),
            repository_response("alicecase", 101).to_string(),
        )
        .unwrap();
        let mut request = f.request()["request"].clone();
        request["owner"] = json!("alicecase");
        request["target"] = json!({"mode":"assigned","host":"github.com","login":"AliceCase"});
        let plan = preview(
            &f,
            json!({"method":"publish_preview","request":request}),
            false,
        );
        let before = f.snapshot();
        fs::write(f.root.join("post-gate"), "on").unwrap();
        let mut first = start_creation(&f, &request, &plan);
        wait_for(
            &f.root.join("post-started"),
            &mut first,
            Duration::from_secs(15),
        );
        let registry: Value = serde_json::from_slice(&fs::read(&f.registry).unwrap()).unwrap();
        assert_eq!(registry["publication_intents"].as_array().unwrap().len(), 1);
        assert_eq!(
            registry["publication_intents"][0]["phase"],
            "creation_unknown"
        );
        assert_eq!(
            preview(&f, json!({"method":"publish_history"}), false)["receipts"][0]["phase"],
            "creation_unknown"
        );
        if kind == "cancel" {
            f.run("kill", &["-INT", &first.id().to_string()]);
            let result = finish_child(first);
            assert!(!result.status.success());
            assert!(result.stdout.is_empty());
            fs::write(f.root.join("post-release"), "release").unwrap();
            assert_eq!(
                preview(&f, json!({"method":"publish_history"}), false)["receipts"][0]["phase"],
                "creation_unknown"
            );
            preview(
                &f,
                json!({"method":"publish_create","request":request,"basis":plan["basis"],"acknowledge_partial":true}),
                true,
            );
        } else {
            let second = start_creation(&f, &request, &plan);
            fs::write(f.root.join("post-release"), "release").unwrap();
            let first = finish_child(first);
            assert!(
                first.status.success(),
                "{}",
                String::from_utf8_lossy(&first.stderr)
            );
            assert_eq!(
                serde_json::from_slice::<Value>(&first.stdout).unwrap()["phase"],
                "created"
            );
            let second = finish_child(second);
            assert!(!second.status.success());
            assert!(second.stdout.is_empty());
        }
        assert_eq!(
            fs::read_to_string(f.root.join("post-log")).unwrap(),
            "POST\n"
        );
        assert_eq!(&f.snapshot()[..4], &before[..4]);
        assert_eq!(
            fs::metadata(&f.registry).unwrap().permissions().mode() & 0o077,
            0
        );
    }
}

#[test]
fn failed_or_untrusted_provider_responses_leave_unknown_receipt() {
    for kind in ["failure", "id", "owner-id", "name", "host", "token"] {
        let f = Fixture::new();
        f.install_stub();
        let mut response = repository_response("alicecase", 101);
        match kind {
            "failure" => fs::write(f.root.join("post-fail"), "on").unwrap(),
            "id" => response["id"] = json!(9007199254740992u64),
            "owner-id" => response["owner"]["id"] = json!(999),
            "name" => response["full_name"] = json!("other/example-repo"),
            "host" => {
                response["html_url"] = json!("https://private.invalid/alicecase/example-repo")
            }
            _ => {
                response["clone_url"] =
                    json!("https://github.com/alicecase/example-repo.git?token=assigned-secret")
            }
        }
        fs::write(
            f.root.join("repository-response.json"),
            response.to_string(),
        )
        .unwrap();
        let mut request = f.request()["request"].clone();
        request["owner"] = json!("alicecase");
        request["target"] = json!({"mode":"assigned","host":"github.com","login":"AliceCase"});
        let plan = preview(
            &f,
            json!({"method":"publish_preview","request":request}),
            false,
        );
        let before = f.snapshot();
        let mut child = start_creation(&f, &request, &plan);
        let deadline = Instant::now() + Duration::from_secs(15);
        while child.try_wait().unwrap().is_none() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        if child.try_wait().unwrap().is_none() {
            let _ = child.kill();
            let _ = child.wait();
            panic!("provider case timed out");
        }
        let output = child.wait_with_output().unwrap();
        if output.status.success() {
            assert_eq!(
                serde_json::from_slice::<Value>(&output.stdout).unwrap()["phase"],
                "creation_unknown"
            );
        }
        assert!(!String::from_utf8_lossy(&output.stderr).contains("assigned-secret"));
        assert_eq!(
            preview(&f, json!({"method":"publish_history"}), false)["receipts"][0]["phase"],
            "creation_unknown"
        );
        preview(
            &f,
            json!({"method":"publish_create","request":request,"basis":plan["basis"],"acknowledge_partial":true}),
            true,
        );
        assert_eq!(
            fs::read_to_string(f.root.join("post-log")).unwrap(),
            "POST\n"
        );
        assert_eq!(&f.snapshot()[..4], &before[..4]);
    }
}

#[test]
fn publication_creation_rejects_preflight_and_physical_repository_races() {
    for kind in ["remote", "actor", "account", "gitdir", "worktree"] {
        let f = Fixture::new();
        f.install_stub();
        fs::write(
            f.root.join("repository-response.json"),
            repository_response("alicecase", 101).to_string(),
        )
        .unwrap();
        let mut request = f.request()["request"].clone();
        request["owner"] = json!("alicecase");
        request["target"] = json!({"mode":"assigned","host":"github.com","login":"AliceCase"});
        let plan = preview(
            &f,
            json!({"method":"publish_preview","request":request}),
            false,
        );
        let before = f.snapshot();
        let replacement = f.root.join("replacement");
        let parked = f.root.join("parked");
        if kind == "gitdir" || kind == "worktree" {
            f.run(
                "cp",
                &[
                    "-a",
                    f.repo.to_str().unwrap(),
                    replacement.to_str().unwrap(),
                ],
            );
        }
        fs::write(f.root.join("gh-delay"), "on").unwrap();
        let mut child = start_creation(&f, &request, &plan);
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
            "actor" => fs::write(
                f.root.join("assigned-user.json"),
                r#"{"id":999,"login":"alicecase"}"#,
            )
            .unwrap(),
            "account" => {
                let mut registry: Value =
                    serde_json::from_slice(&fs::read(&f.registry).unwrap()).unwrap();
                let row = registry["records"]
                    .as_array_mut()
                    .unwrap()
                    .iter_mut()
                    .find(|r| r["path"] == f.repo.to_str().unwrap())
                    .unwrap();
                let account = &mut row["account"];
                account["assignment"] = json!({"mode":"none"});
                account["association"] = Value::Null;
                account["source_remote"] = Value::Null;
                account["revision"] = json!(account["revision"].as_u64().unwrap() + 1);
                fs::write(&f.registry, registry.to_string()).unwrap();
                fs::set_permissions(&f.registry, fs::Permissions::from_mode(0o600)).unwrap();
            }
            "gitdir" => {
                fs::rename(f.repo.join(".git"), &parked).unwrap();
                fs::rename(replacement.join(".git"), f.repo.join(".git")).unwrap();
            }
            _ => {
                fs::rename(&f.repo, &parked).unwrap();
                fs::rename(&replacement, &f.repo).unwrap();
            }
        }
        let after = f.snapshot();
        if kind == "gitdir" || kind == "worktree" {
            assert_eq!(after, before);
        }
        fs::write(f.root.join("gh-release"), "release").unwrap();
        let output = finish_child(child);
        assert!(!output.status.success(), "{kind}");
        assert!(output.stdout.is_empty());
        assert!(!String::from_utf8_lossy(&output.stderr).contains("assigned-secret"));
        assert_eq!(f.snapshot(), after);
        assert!(!f.root.join("post-log").exists());
        let registry: Value = serde_json::from_slice(&fs::read(&f.registry).unwrap()).unwrap();
        assert!(
            registry["publication_intents"]
                .as_array()
                .is_none_or(|v| v.is_empty())
        );
    }
}

#[test]
fn changed_organization_after_intent_blocks_post() {
    let f = Fixture::new();
    f.install_stub();
    fs::write(
        f.root.join("orgs.json"),
        r#"[{"login":"ExampleOrg","id":987}]"#,
    )
    .unwrap();
    fs::write(
        f.root.join("repository-response.json"),
        repository_response("ExampleOrg", 987).to_string(),
    )
    .unwrap();
    let mut request = f.request()["request"].clone();
    request["owner"] = json!("ExampleOrg");
    request["target"] = json!({"mode":"assigned","host":"github.com","login":"AliceCase"});
    let plan = preview(
        &f,
        json!({"method":"publish_preview","request":request}),
        false,
    );
    fs::write(f.root.join("gh-log"), "").unwrap();
    fs::write(f.root.join("final-gate"), "on").unwrap();
    let mut child = start_creation(&f, &request, &plan);
    wait_for(
        &f.root.join("final-started"),
        &mut child,
        Duration::from_secs(15),
    );
    let data: Value = serde_json::from_slice(&fs::read(&f.registry).unwrap()).unwrap();
    assert_eq!(data["publication_intents"][0]["phase"], "creation_unknown");
    fs::write(
        f.root.join("orgs.json"),
        r#"[{"login":"ExampleOrg","id":999}]"#,
    )
    .unwrap();
    fs::write(f.root.join("post-release"), "release").unwrap();
    let output = finish_child(child);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&output.stdout).unwrap()["phase"],
        "creation_unknown"
    );
    assert!(!f.root.join("post-log").exists());
    assert_eq!(
        preview(&f, json!({"method":"publish_history"}), false)["receipts"][0]["phase"],
        "creation_unknown"
    );
}

#[test]
fn unknown_publication_blocks_related_worktrees_and_relocated_repository() {
    for kind in ["linked", "moved"] {
        let mut f = Fixture::new();
        let request = create_unknown(&f);
        let old = f.repo.clone();
        if kind == "linked" {
            let linked = f.root.join("linked publish worktree");
            f.git(&["worktree", "add", "-qb", "linked", linked.to_str().unwrap()]);
            f.run(
                env!("CARGO_BIN_EXE_desktop-rs"),
                &[
                    "--config",
                    f.registry.to_str().unwrap(),
                    "repositories",
                    "add",
                    linked.to_str().unwrap(),
                ],
            );
            f.repo = linked;
        } else {
            let moved = f.root.join("moved repository");
            fs::rename(&old, &moved).unwrap();
            let mut data: Value = serde_json::from_slice(&fs::read(&f.registry).unwrap()).unwrap();
            for item in data["repositories"].as_array_mut().unwrap() {
                if item == old.to_str().unwrap() {
                    *item = json!(moved);
                }
            }
            if data["selected"] == old.to_str().unwrap() {
                data["selected"] = json!(moved);
            }
            for record in data["records"].as_array_mut().unwrap() {
                if record["path"] == old.to_str().unwrap() {
                    record["path"] = json!(moved);
                }
            }
            fs::write(&f.registry, data.to_string()).unwrap();
            fs::set_permissions(&f.registry, fs::Permissions::from_mode(0o600)).unwrap();
            f.repo = moved;
        }
        assert_eq!(
            preview(
                &f,
                json!({"method":"publish_preview","request":request}),
                false
            )["can_create"],
            false,
            "{kind}"
        );
        assert_eq!(
            preview(&f, json!({"method":"publish_history"}), false)["receipts"][0]["phase"],
            "creation_unknown"
        );
        assert_eq!(
            fs::read_to_string(f.root.join("post-log")).unwrap(),
            "POST\n"
        );
    }
}

#[test]
fn unsafe_registry_locations_cannot_authorize_publication() {
    use std::os::unix::fs::symlink;
    for kind in ["worktree", "gitdir", "symlink", "linked-common"] {
        let mut f = Fixture::new();
        f.install_stub();
        let original = f.repo.clone();
        let config = match kind {
            "worktree" => original.join("metadata/registry.json"),
            "gitdir" => original.join(".git/unsafe/registry.json"),
            "symlink" => {
                let outside = f.root.join("outside-registry");
                fs::create_dir(&outside).unwrap();
                fs::set_permissions(&outside, fs::Permissions::from_mode(0o700)).unwrap();
                let alias = f.root.join("registry-alias");
                symlink(outside, &alias).unwrap();
                alias.join("registry.json")
            }
            _ => {
                let linked = f.root.join("unsafe linked worktree");
                f.git(&[
                    "worktree",
                    "add",
                    "-qb",
                    "unsafe-linked",
                    linked.to_str().unwrap(),
                ]);
                f.repo = linked;
                original.join(".git/common-registry/registry.json")
            }
        };
        f.run(
            env!("CARGO_BIN_EXE_desktop-rs"),
            &[
                "--config",
                config.to_str().unwrap(),
                "repositories",
                "add",
                f.repo.to_str().unwrap(),
            ],
        );
        f.registry = config;
        let mut request = f.request()["request"].clone();
        request["owner"] = json!("alicecase");
        request["target"] = json!({"mode":"assigned","host":"github.com","login":"AliceCase"});
        let plan = preview(
            &f,
            json!({"method":"publish_preview","request":request}),
            false,
        );
        assert_eq!(plan["can_create"], false, "{kind}");
        if kind == "worktree" || kind == "gitdir" {
            preview(
                &f,
                json!({"method":"publish_create","request":request,"basis":plan["basis"],"acknowledge_partial":true}),
                true,
            );
        }
        assert!(!f.root.join("post-log").exists());
    }
}

#[test]
fn durable_creation_receipt_wins_over_forged_legacy_record() {
    use sha2::{Digest, Sha256};
    use std::os::unix::ffi::OsStrExt;
    let f = Fixture::new();
    f.install_stub();
    let id = create_publication(&f, "alicecase", 101, false);
    let registry: Value = serde_json::from_slice(&fs::read(&f.registry).unwrap()).unwrap();
    let record = &registry["records"][0];
    let hash = |v: &[u8]| format!("{:x}", Sha256::digest(v));
    let namespace = hash(f.registry.as_os_str().as_bytes());
    let dir_id = hash(json!([namespace, record["id"]]).to_string().as_bytes());
    let base = f.repo.join(".git/desktop-publish-receipts");
    let directory = base.join(dir_id);
    fs::create_dir_all(&directory).unwrap();
    fs::set_permissions(&base, fs::Permissions::from_mode(0o700)).unwrap();
    fs::set_permissions(&directory, fs::Permissions::from_mode(0o700)).unwrap();
    let forged = json!({"version":1,"id":id,"repository_id":hash(f.repo.as_os_str().as_bytes()),"namespace":namespace,"record_id":record["id"],"phase":"complete","host":"github.com","owner":"ExampleOrg","name":"example-repo","error":null,"acknowledged":false});
    let path = directory.join(format!("{id}.json"));
    fs::write(&path, forged.to_string()).unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    let history = preview(&f, json!({"method":"publish_history"}), false);
    assert_eq!(history["receipts"].as_array().unwrap().len(), 1);
    assert_eq!(history["receipts"][0]["id"], id);
    assert_eq!(history["receipts"][0]["phase"], "created");
    assert_eq!(
        fs::read_to_string(f.root.join("post-log")).unwrap(),
        "POST\n"
    );
}
