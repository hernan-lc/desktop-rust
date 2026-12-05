#![cfg(unix)]

mod publish_preview_support;

use publish_preview_support::*;

#[test]
fn assigned_and_effective_accounts_have_cli_parity_and_are_pinned() {
    let f = Fixture::new();
    f.install_stub();
    fs::write(
        f.root.join("orgs.json"),
        r#"[{"login":"ExampleOrg","id":987}]"#,
    )
    .unwrap();
    let before = f.snapshot();
    let mut request = f.request();
    request["request"]["target"] =
        json!({"mode":"assigned","host":"github.com","login":"AliceCase"});
    request["request"]["owner"] = json!("alicecase");
    let personal = preview(&f, request.clone(), false);
    assert_eq!(personal["actor"], json!({"login":"alicecase","id":101}));
    assert_eq!(
        personal["owner"],
        json!({"login":"alicecase","id":101,"kind":"personal"})
    );
    assert_eq!(
        publish_cli(
            &f,
            &[
                "--host",
                "github.com",
                "--login",
                "AliceCase",
                "--owner",
                "alicecase",
                "--name",
                "example-repo",
                "--description",
                " exact description\n"
            ]
        ),
        personal
    );
    request["request"]["owner"] = json!("ExampleOrg");
    let org = preview(&f, request.clone(), false);
    assert_eq!(
        org["owner"],
        json!({"login":"ExampleOrg","id":987,"kind":"organization"})
    );
    let mut effective = f.request();
    effective["request"]["owner"] = json!("ExampleOrg");
    let effective_value = preview(&f, effective.clone(), false);
    assert_eq!(
        effective_value["actor"],
        json!({"login":"environment-user","id":303})
    );
    assert_eq!(
        publish_cli(
            &f,
            &[
                "--host",
                "github.com",
                "--effective",
                "--owner",
                "ExampleOrg",
                "--name",
                "example-repo",
                "--description",
                " exact description\n"
            ]
        ),
        effective_value
    );
    effective["request"]["private"] = json!(false);
    assert_eq!(
        publish_cli(
            &f,
            &[
                "--host",
                "github.com",
                "--effective",
                "--owner",
                "ExampleOrg",
                "--name",
                "example-repo",
                "--description",
                " exact description\n",
                "--public"
            ]
        ),
        preview(&f, effective, false)
    );
    assert_eq!(f.snapshot(), before);
    let log = fs::read_to_string(f.root.join("gh-log")).unwrap();
    assert!(log.contains("auth token --hostname github.com --user AliceCase --no-refresh"));
    for method in ["POST", "PATCH", "PUT", "DELETE", "--input"] {
        assert!(!log.contains(method));
    }
}

#[test]
fn reflected_credentials_and_provider_errors_are_not_disclosed() {
    let f = Fixture::new();
    f.install_stub();
    fs::write(
        f.root.join("orgs.json"),
        r#"[{"login":"assigned-secret","id":987}]"#,
    )
    .unwrap();
    let before = f.snapshot();
    let mut request = f.request();
    request["request"]["target"] =
        json!({"mode":"assigned","host":"github.com","login":"AliceCase"});
    request["request"]["owner"] = json!("assigned-secret");
    preview(&f, request.clone(), true);
    assert_eq!(f.snapshot(), before);
    fs::write(f.root.join("gh-fail"), "on").unwrap();
    preview(&f, request, true);
    assert_eq!(f.snapshot(), before);
}

#[test]
fn publish_context_reads_description_and_catalog_safely() {
    use std::os::unix::fs::symlink;
    let f = Fixture::new();
    f.install_stub();
    let before = f.snapshot();
    let context = preview(
        &f,
        json!({"method":"publish_context","host":"github.com"}),
        false,
    );
    assert_eq!(context["saved"], true);
    assert_eq!(context["origin_exists"], false);
    assert_eq!(context["private"], true);
    assert_eq!(context["name"], "preview cancel");
    assert_eq!(context["description"], "");
    assert_eq!(context["accounts"][0]["login"], "AliceCase");
    assert_eq!(
        publish_operation_cli(&f, "context", &["--host", "github.com"]),
        context
    );
    assert_eq!(f.snapshot(), before);
    let description = f.repo.join(".git/description");
    let content = "  literal leading and trailing  \nsecond line\n";
    fs::write(&description, content).unwrap();
    let before = f.snapshot();
    assert_eq!(
        preview(
            &f,
            json!({"method":"publish_context","host":"github.com"}),
            false
        )["description"],
        content
    );
    assert_eq!(fs::read_to_string(&description).unwrap(), content);
    assert_eq!(f.snapshot(), before);
    let outside = f.root.join("outside");
    fs::write(&outside, "private outside sentinel").unwrap();
    fs::remove_file(&description).unwrap();
    symlink(&outside, &description).unwrap();
    assert_eq!(
        preview(
            &f,
            json!({"method":"publish_context","host":"github.com"}),
            false
        )["description"],
        ""
    );
    assert_eq!(
        fs::read_to_string(&outside).unwrap(),
        "private outside sentinel"
    );
    assert!(fs::symlink_metadata(&description).unwrap().is_symlink());
    fs::remove_file(&description).unwrap();
    f.run("mkfifo", &[description.to_str().unwrap()]);
    let request = json!({"method":"publish_context","host":"github.com"}).to_string();
    let mut command = f.preview_command();
    // A bounded poll makes a regression in no-follow/nonblocking handling visible.
    let mut child = command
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
        panic!("FIFO description blocked context");
    }
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success());
    assert_eq!(
        serde_json::from_slice::<Value>(&out.stdout).unwrap()["description"],
        ""
    );
    fs::remove_file(&description).unwrap();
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
    assert_eq!(
        preview(
            &f,
            json!({"method":"publish_context","host":"github.com"}),
            false
        )["saved"],
        false
    );
}

#[test]
fn organization_selection_is_paginated_sorted_and_pinned() {
    let f = Fixture::new();
    f.install_stub();
    let mut page: Vec<_> = (0..100)
        .map(|i| json!({"login":format!("org{i:03}"),"id":1000+i}))
        .collect();
    page[0] = json!({"login":"Zulu","id":900});
    page[1] = json!({"login":"alpha","id":901});
    fs::write(f.root.join("orgs.json"), json!(page).to_string()).unwrap();
    fs::write(
        f.root.join("orgs-page2.json"),
        json!([{"login":"last","id":5000}]).to_string(),
    )
    .unwrap();
    let before = f.snapshot();
    let assigned = json!({"mode":"assigned","host":"github.com","login":"AliceCase"});
    let result = preview(
        &f,
        json!({"method":"publish_organizations","host":"github.com","target":assigned}),
        false,
    );
    assert_eq!(result["status"], "available");
    let rows = result["organizations"].as_array().unwrap();
    assert_eq!(rows.len(), 101);
    let names: Vec<_> = rows
        .iter()
        .map(|v| v["login"].as_str().unwrap().to_ascii_lowercase())
        .collect();
    let mut sorted = names.clone();
    sorted.sort();
    assert_eq!(names, sorted);
    assert_eq!(
        publish_operation_cli(
            &f,
            "organizations",
            &["--host", "github.com", "--login", "AliceCase"]
        ),
        result
    );
    let log = fs::read_to_string(f.root.join("gh-log")).unwrap();
    assert!(log.contains("&page=1"));
    assert!(log.contains("&page=2"));
    let effective = preview(
        &f,
        json!({"method":"publish_organizations","host":"github.com","target":{"mode":"effective"}}),
        false,
    );
    assert_eq!(
        effective["actor"],
        json!({"login":"environment-user","id":303})
    );
    assert_eq!(
        publish_operation_cli(
            &f,
            "organizations",
            &["--host", "github.com", "--effective"]
        ),
        effective
    );
    preview(
        &f,
        json!({"method":"publish_organizations","host":"github.com","target":{"mode":"none"}}),
        true,
    );
    assert_eq!(f.snapshot(), before);
    fs::write(
        f.root.join("catalog.json"),
        r#"{"hosts":{"github.com":[]}}"#,
    )
    .unwrap();
    assert_eq!(
        preview(
            &f,
            json!({"method":"publish_context","host":"github.com"}),
            false
        )["accounts"],
        json!([])
    );
    assert_eq!(
        preview(
            &f,
            json!({"method":"publish_organizations","host":"github.com","target":{"mode":"effective"}}),
            false
        )["actor"]["id"],
        303
    );
}

#[test]
fn organizations_reject_duplicate_ids_and_page_limit_without_mutation() {
    let f = Fixture::new();
    f.install_stub();
    let before = f.snapshot();
    let target = json!({"mode":"assigned","host":"github.com","login":"AliceCase"});
    let request = json!({"method":"publish_organizations","host":"github.com","target":target});
    fs::write(
        f.root.join("orgs.json"),
        r#"[{"login":"First","id":9},{"login":"Second","id":9}]"#,
    )
    .unwrap();
    preview(&f, request.clone(), true);
    assert_eq!(f.snapshot(), before);
    fs::create_dir(f.root.join("pages")).unwrap();
    for page in 1..=16 {
        let values: Vec<_> = (0..100)
            .map(|i| {
                let n = (page - 1) * 100 + i;
                json!({"login":format!("org{n:04}"),"id":n+1})
            })
            .collect();
        let path = if page == 1 {
            f.root.join("orgs.json")
        } else {
            f.root.join("pages").join(format!("page-{page}.json"))
        };
        fs::write(path, json!(values).to_string()).unwrap();
    }
    fs::remove_file(f.root.join("gh-log")).unwrap();
    preview(&f, request, true);
    let log = fs::read_to_string(f.root.join("gh-log")).unwrap();
    assert_eq!(
        log.lines()
            .filter(|line| line.contains("/user/orgs?"))
            .count(),
        16
    );
    assert_eq!(f.snapshot(), before);
}

#[test]
fn organization_reads_expire_if_actor_remote_or_assignment_changes() {
    for kind in ["actor", "remote", "url", "account"] {
        let f = Fixture::new();
        f.install_stub();
        fs::write(
            f.root.join("orgs.json"),
            r#"[{"login":"TrustedOrg","id":42}]"#,
        )
        .unwrap();
        if kind == "url" {
            f.git(&[
                "remote",
                "add",
                "upstream",
                "https://github.com/fork/repo.git?initial-marker=1",
            ]);
        }
        fs::write(f.root.join("gh-delay"), "on").unwrap();
        let target = if kind == "actor" {
            json!({"mode":"effective"})
        } else {
            json!({"mode":"assigned","host":"github.com","login":"AliceCase"})
        };
        let request = json!({"method":"publish_organizations","host":"github.com","target":target})
            .to_string();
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
        wait_for(
            &f.root.join("gh-started"),
            &mut child,
            Duration::from_secs(15),
        );
        match kind {
            "actor" => fs::write(
                f.root.join("user.json"),
                r#"{"id":999,"login":"environment-user"}"#,
            )
            .unwrap(),
            "remote" => {
                f.git(&[
                    "remote",
                    "add",
                    "origin",
                    "https://github.com/other/repo.git",
                ]);
            }
            "url" => {
                f.git(&[
                    "remote",
                    "set-url",
                    "upstream",
                    "https://github.com/fork/repo?changed-marker=2",
                ]);
            }
            _ => {
                let target = json!({"mode":"none"});
                let plan = preview(
                    &f,
                    json!({"method":"repository_account_preview","target":target}),
                    false,
                );
                preview(
                    &f,
                    json!({"method":"set_repository_account","target":target,"basis":plan["basis"]}),
                    false,
                );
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
            panic!("organization read did not finish");
        }
        let out = child.wait_with_output().unwrap();
        assert!(!out.status.success(), "{kind}");
        assert!(out.stdout.is_empty());
        let stderr = String::from_utf8_lossy(&out.stderr);
        for secret in [
            "synthetic-secret",
            "assigned-secret",
            "initial-marker",
            "changed-marker",
        ] {
            assert!(!stderr.contains(secret));
        }
        assert_eq!(f.snapshot(), retained);
    }
}

#[test]
fn retained_assigned_account_rejects_changed_numeric_actor() {
    let f = Fixture::new();
    f.install_stub();
    f.git(&[
        "remote",
        "add",
        "origin",
        "https://github.com/fork/repo.git",
    ]);
    let target = json!({"mode":"assigned","host":"github.com","login":"AliceCase"});
    let plan = preview(
        &f,
        json!({"method":"repository_account_preview","target":target}),
        false,
    );
    assert_eq!(plan["can_apply"], true, "{plan}");
    preview(
        &f,
        json!({"method":"set_repository_account","target":target,"basis":plan["basis"]}),
        false,
    );
    f.git(&["remote", "remove", "origin"]);
    assert_eq!(
        preview(&f, json!({"method":"repository_account"}), false)["assignment"]["id"],
        101
    );
    let before = f.snapshot();
    fs::write(
        f.root.join("assigned-user.json"),
        r#"{"id":999,"login":"alicecase"}"#,
    )
    .unwrap();
    fs::write(
        f.root.join("orgs.json"),
        r#"[{"login":"WrongActor","id":444}]"#,
    )
    .unwrap();
    fs::write(f.root.join("gh-log"), "").unwrap();
    preview(
        &f,
        json!({"method":"publish_organizations","host":"github.com","target":target}),
        true,
    );
    assert!(
        !fs::read_to_string(f.root.join("gh-log"))
            .unwrap()
            .contains("/user/orgs?")
    );
    assert_eq!(f.snapshot(), before);
}

#[test]
fn organization_reflections_and_unrelated_corrupt_cache_are_fenced() {
    let f = Fixture::new();
    f.install_stub();
    let target = json!({"mode":"assigned","host":"github.com","login":"AliceCase"});
    let request = json!({"method":"publish_organizations","host":"github.com","target":target});
    let before = f.snapshot();
    for secret in ["assigned-secret", "YXNzaWduZWQtc2VjcmV0"] {
        fs::write(
            f.root.join("orgs.json"),
            json!([{"login":secret,"id":400}]).to_string(),
        )
        .unwrap();
        preview(&f, request.clone(), true);
        assert_eq!(f.snapshot(), before);
    }
    let cache = f.repo.join(".git/desktop-repository.json");
    fs::write(&cache, b"{broken unrelated association cache").unwrap();
    fs::write(
        f.root.join("orgs.json"),
        r#"[{"login":"VerifiedOrg","id":88}]"#,
    )
    .unwrap();
    assert_eq!(
        preview(
            &f,
            json!({"method":"publish_context","host":"github.com"}),
            false
        )["status"],
        "available"
    );
    assert_eq!(
        preview(&f, request, false)["organizations"],
        json!([{"login":"VerifiedOrg","id":88}])
    );
    assert_eq!(
        fs::read(cache).unwrap(),
        b"{broken unrelated association cache"
    );
    assert_eq!(f.snapshot(), before);
}
