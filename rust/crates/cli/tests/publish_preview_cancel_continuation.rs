#![cfg(unix)]

mod publish_preview_support;

use publish_preview_support::*;

#[test]
fn continuation_verifies_repository_identity_and_never_replays_creation() {
    let f = Fixture::new();
    f.install_stub();
    let receipt = create_publication(&f, "alicecase", 101, false);
    let before = f.snapshot();
    fs::write(f.root.join("gh-log"), "").unwrap();
    let result = preview(
        &f,
        json!({"method":"publish_continue_preview","receipt_id":receipt}),
        false,
    );
    assert_eq!(result["phase"], "created");
    assert!(result["basis"].is_string());
    assert_eq!(result["can_continue"], false);
    assert_eq!(result["url"], "https://github.com/alicecase/example-repo");
    assert_eq!(result["actor"], json!({"login":"alicecase","id":101}));
    assert_eq!(result["owner"], json!({"login":"alicecase","id":101}));
    assert_eq!(result["private"], true);
    assert_eq!(
        publish_operation_cli(&f, "continue-preview", &[&receipt]),
        result
    );
    assert_eq!(
        preview(&f, json!({"method":"publish_history"}), false)["receipts"][0]["url"],
        Value::Null
    );
    assert_eq!(f.snapshot(), before);
    let original = repository_response("alicecase", 101);
    for (key, val) in [
        ("id", json!(8002)),
        ("full_name", json!("other/example-repo")),
        (
            "html_url",
            json!("https://attacker.invalid/alicecase/example-repo"),
        ),
        (
            "clone_url",
            json!("https://github.com/alicecase/example-repo.git?token=assigned-secret"),
        ),
    ] {
        let mut changed = original.clone();
        changed[key] = val;
        fs::write(f.root.join("repository-response.json"), changed.to_string()).unwrap();
        preview(
            &f,
            json!({"method":"publish_continue_preview","receipt_id":receipt}),
            true,
        );
        assert_eq!(f.snapshot(), before);
    }
    let mut wrong_owner = original.clone();
    wrong_owner["owner"]["id"] = json!(777);
    fs::write(
        f.root.join("repository-response.json"),
        wrong_owner.to_string(),
    )
    .unwrap();
    preview(
        &f,
        json!({"method":"publish_continue_preview","receipt_id":receipt}),
        true,
    );
    let mut public = original;
    public["private"] = json!(false);
    fs::write(f.root.join("repository-response.json"), public.to_string()).unwrap();
    let changed = preview(
        &f,
        json!({"method":"publish_continue_preview","receipt_id":receipt}),
        false,
    );
    assert_eq!(changed["private"], false);
    assert_ne!(changed["basis"], result["basis"]);
    assert_eq!(
        fs::read_to_string(f.root.join("post-log")).unwrap(),
        "POST\n"
    );
    assert_eq!(f.snapshot(), before);
    let log = fs::read_to_string(f.root.join("gh-log")).unwrap();
    assert!(log.contains("/repos/alicecase/example-repo"));
    assert!(!log.contains("POST"));
}

#[test]
fn continuation_fences_effective_actor_and_organization_identity() {
    for kind in ["effective", "organization"] {
        let f = Fixture::new();
        f.install_stub();
        let (owner, id, effective) = if kind == "effective" {
            ("environment-user", 303, true)
        } else {
            ("ExampleOrg", 987, false)
        };
        let receipt = create_publication(&f, owner, id, effective);
        let before = f.snapshot();
        fs::write(f.root.join("gh-log"), "").unwrap();
        let result = preview(
            &f,
            json!({"method":"publish_continue_preview","receipt_id":receipt}),
            false,
        );
        assert_eq!(result["owner"], json!({"login":owner,"id":id}));
        assert_eq!(
            result["url"],
            format!("https://github.com/{owner}/example-repo")
        );
        let user_file = if effective {
            "user.json"
        } else {
            "assigned-user.json"
        };
        let login = if effective {
            "environment-user"
        } else {
            "alicecase"
        };
        fs::write(
            f.root.join(user_file),
            json!({"id":999,"login":login}).to_string(),
        )
        .unwrap();
        fs::write(f.root.join("gh-log"), "").unwrap();
        preview(
            &f,
            json!({"method":"publish_continue_preview","receipt_id":receipt}),
            true,
        );
        assert!(
            !fs::read_to_string(f.root.join("gh-log"))
                .unwrap()
                .contains("/repos/")
        );
        if !effective {
            fs::write(f.root.join(user_file), r#"{"id":101,"login":"alicecase"}"#).unwrap();
            fs::write(
                f.root.join("orgs.json"),
                r#"[{"login":"ExampleOrg","id":999}]"#,
            )
            .unwrap();
            fs::write(f.root.join("gh-log"), "").unwrap();
            preview(
                &f,
                json!({"method":"publish_continue_preview","receipt_id":receipt}),
                true,
            );
            assert!(
                !fs::read_to_string(f.root.join("gh-log"))
                    .unwrap()
                    .contains("/repos/")
            );
        }
        assert_eq!(f.snapshot(), before);
        assert_eq!(
            fs::read_to_string(f.root.join("post-log")).unwrap(),
            "POST\n"
        );
    }
}

#[test]
fn continuation_rejects_changed_repository_state_during_remote_lookup() {
    for kind in ["origin", "config", "head", "record"] {
        let f = Fixture::new();
        f.install_stub();
        let receipt = create_publication(&f, "alicecase", 101, false);
        fs::write(f.root.join("repo-delay"), "on").unwrap();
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
            .write_all(
                json!({"method":"publish_continue_preview","receipt_id":receipt})
                    .to_string()
                    .as_bytes(),
            )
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
            "head" => {
                f.git(&["switch", "-qc", "another"]);
            }
            _ => {
                let mut registry: Value =
                    serde_json::from_slice(&fs::read(&f.registry).unwrap()).unwrap();
                let row = registry["records"]
                    .as_array_mut()
                    .unwrap()
                    .iter_mut()
                    .find(|r| r["path"] == f.repo.to_str().unwrap())
                    .unwrap();
                row["id"] = json!(uuid::Uuid::new_v4().to_string());
                fs::write(&f.registry, registry.to_string()).unwrap();
                fs::set_permissions(&f.registry, fs::Permissions::from_mode(0o600)).unwrap();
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
            panic!("continuation race timed out");
        }
        let out = child.wait_with_output().unwrap();
        assert!(!out.status.success(), "{kind}");
        assert!(out.stdout.is_empty());
        assert!(!String::from_utf8_lossy(&out.stderr).contains("assigned-secret"));
        assert_eq!(f.snapshot(), retained);
        assert_eq!(
            fs::read_to_string(f.root.join("post-log")).unwrap(),
            "POST\n"
        );
    }
}

#[test]
fn continuation_rejects_unknown_legacy_or_disabled_account_receipts() {
    use sha2::{Digest, Sha256};
    let unknown = Fixture::new();
    unknown.install_stub();
    fs::write(unknown.root.join("post-fail"), "yes").unwrap();
    fs::write(
        unknown.root.join("repository-response.json"),
        repository_response("alicecase", 101).to_string(),
    )
    .unwrap();
    let mut request = unknown.request()["request"].clone();
    request["owner"] = json!("alicecase");
    request["target"] = json!({"mode":"assigned","host":"github.com","login":"AliceCase"});
    let plan = preview(
        &unknown,
        json!({"method":"publish_preview","request":request}),
        false,
    );
    preview(
        &unknown,
        json!({"method":"publish_create","request":request,"basis":plan["basis"],"acknowledge_partial":true}),
        false,
    );
    let history = preview(&unknown, json!({"method":"publish_history"}), false);
    assert_eq!(history["receipts"][0]["phase"], "creation_unknown");
    let before = unknown.snapshot();
    fs::write(unknown.root.join("gh-log"), "").unwrap();
    preview(
        &unknown,
        json!({"method":"publish_continue_preview","receipt_id":history["receipts"][0]["id"]}),
        true,
    );
    assert!(
        !fs::read_to_string(unknown.root.join("gh-log"))
            .unwrap()
            .contains("api")
    );
    assert_eq!(unknown.snapshot(), before);
    assert_eq!(
        fs::read_to_string(unknown.root.join("post-log")).unwrap(),
        "POST\n"
    );

    let legacy = Fixture::new();
    legacy.install_stub();
    let hash = |bytes: &[u8]| format!("{:x}", Sha256::digest(bytes));
    use std::os::unix::ffi::OsStrExt;
    let registry: Value = serde_json::from_slice(&fs::read(&legacy.registry).unwrap()).unwrap();
    let record = &registry["records"][0];
    let namespace = hash(legacy.registry.as_os_str().as_bytes());
    let directory = hash(json!([namespace, record["id"]]).to_string().as_bytes());
    let base = legacy.repo.join(".git/desktop-publish-receipts");
    let dir = base.join(directory);
    fs::create_dir_all(&dir).unwrap();
    fs::set_permissions(&base, fs::Permissions::from_mode(0o700)).unwrap();
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
    let id = uuid::Uuid::new_v4().to_string();
    let legacy_receipt = json!({"version":1,"id":id,"repository_id":hash(legacy.repo.as_os_str().as_bytes()),"namespace":namespace,"record_id":record["id"],"phase":"created","host":"github.com","owner":"ExampleOrg","name":"example-repo","error":null,"acknowledged":false});
    let path = dir.join(format!("{id}.json"));
    fs::write(&path, legacy_receipt.to_string()).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
    let before = legacy.snapshot();
    fs::write(legacy.root.join("gh-log"), "").unwrap();
    preview(
        &legacy,
        json!({"method":"publish_continue_preview","receipt_id":id}),
        true,
    );
    assert!(
        !fs::read_to_string(legacy.root.join("gh-log"))
            .unwrap()
            .contains("api")
    );
    assert_eq!(legacy.snapshot(), before);

    let disabled = Fixture::new();
    disabled.install_stub();
    let id = create_publication(&disabled, "alicecase", 101, false);
    let target = json!({"mode":"none"});
    let plan = preview(
        &disabled,
        json!({"method":"repository_account_preview","target":target}),
        false,
    );
    preview(
        &disabled,
        json!({"method":"set_repository_account","target":target,"basis":plan["basis"]}),
        false,
    );
    let before = disabled.snapshot();
    fs::write(disabled.root.join("gh-log"), "").unwrap();
    preview(
        &disabled,
        json!({"method":"publish_continue_preview","receipt_id":id}),
        true,
    );
    assert!(
        !fs::read_to_string(disabled.root.join("gh-log"))
            .unwrap()
            .contains("api")
    );
    assert_eq!(disabled.snapshot(), before);
}

#[test]
fn token_like_publication_names_never_reach_creation() {
    let f = Fixture::new();
    f.install_stub();
    let before = f.snapshot();
    for token in ["assigned-secret", "YXNzaWduZWQtc2VjcmV0"] {
        let mut request = f.request()["request"].clone();
        request["target"] = json!({"mode":"assigned","host":"github.com","login":"AliceCase"});
        request["owner"] = json!("alicecase");
        request["name"] = json!(token);
        let review = preview(
            &f,
            json!({"method":"publish_preview","request":request}),
            false,
        );
        preview(
            &f,
            json!({"method":"publish_create","request":request,"basis":review["basis"],"acknowledge_partial":true}),
            true,
        );
        assert!(!f.root.join("post-log").exists());
        assert_eq!(f.snapshot(), before);
        assert!(
            !String::from_utf8_lossy(&fs::read(&f.registry).unwrap()).contains("assigned-secret")
        );
    }
}
