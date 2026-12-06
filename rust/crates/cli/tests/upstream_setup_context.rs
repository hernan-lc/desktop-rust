//! Verified upstream setup integration tests.
#![cfg(unix)]
mod upstream_setup_support;
use upstream_setup_support::*;

#[test]
fn cached_fork_selection_survives_nonorigin_remote_and_legacy_cache() {
    for target in ["parent", "self"] {
        let s = fixture();
        let repo = fork(&s, target, &[]);
        s.git(&repo, ["remote", "rename", "origin", "z-fork"], false);
        let ctx = s.rpc(&repo, "repository_context", json!({}));
        s.rpc(
            &repo,
            "set_fork_contribution_target",
            json!({"target":target,"basis":ctx["basis"]}),
        );
        let ctx = s.rpc(&repo, "refresh_repository_context", json!({}));
        assert_eq!(ctx["status"], "verified");
        assert_eq!(ctx["remote"], "z-fork");
        assert_eq!(ctx["fork_contribution_target"], target);
        assert_eq!(
            ctx["contribution_remote"],
            if target == "parent" {
                "upstream"
            } else {
                "z-fork"
            }
        );
        assert_eq!(
            s.rpc(&repo, "refresh_repository_context", json!({}))["status"],
            "verified"
        );
        assert!(
            fs::read_to_string(s.root.join("gh-log"))
                .unwrap()
                .lines()
                .last()
                .unwrap()
                .ends_with("github.example/fork/repo")
        );
        let path = repo.join(".git/desktop-repository.json");
        let mut cache: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        cache["association"]
            .as_object_mut()
            .unwrap()
            .remove("remote_name");
        fs::write(&path, cache.to_string()).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
        s.git(&repo, ["remote", "remove", "upstream"], false);
        let ctx = s.rpc(&repo, "repository_context", json!({}));
        assert_eq!(ctx["status"], "verified");
        assert_eq!(ctx["remote"], "z-fork");
        let plan = review(&s, &repo);
        assert_eq!(plan["status"], "add");
        let calls = fs::read_to_string(s.root.join("gh-log")).unwrap();
        let result: Value =
            serde_json::from_slice(&setup(&s, &repo, &plan["basis"], false).stdout).unwrap();
        assert_eq!(result["status"], "added");
        assert_eq!(result["context"]["status"], "verified");
        assert_eq!(result["context"]["remote"], "z-fork");
        assert_eq!(fs::read_to_string(s.root.join("gh-log")).unwrap(), calls);
        s.git(
            &repo,
            [
                "remote",
                "add",
                "origin",
                "https://github.example/explicit/repo.git",
            ],
            false,
        );
        let ctx = s.rpc(&repo, "repository_context", json!({}));
        assert_eq!(ctx["remote"], "origin");
        assert_eq!(ctx["status"], "stale");
        let config = fs::read(repo.join(".git/config")).unwrap();
        assert_eq!(review(&s, &repo)["status"], "blocked");
        s.rpc_raw(&repo, "setup_upstream", json!({}), true);
        assert_eq!(fs::read(repo.join(".git/config")).unwrap(), config);
    }
}
#[test]
fn repository_context_is_read_only_until_verified_and_preferences_are_reviewed() {
    let s = fixture();
    let empty = s.init("no-remote", &[]);
    fs::write(empty.join("file"), b"base\n").unwrap();
    s.commit(&empty);
    let context = s.rpc(&empty, "repository_context", json!({}));
    assert_eq!(context["status"], "unverified");
    assert!(context["remote"].is_null());
    assert!(context["contribution_remote"].is_null());
    assert!(context["repository"].is_null());
    assert_eq!(
        s.rpc(&empty, "branch_policy", json!({}))["default_branch"]["name"],
        "main"
    );
    s.rpc_raw(&empty, "refresh_repository_context", json!({}), true);
    for name in [
        "desktop-repository.json",
        "desktop-repository.lock",
        "desktop-repository.id",
    ] {
        assert!(!empty.join(".git").join(name).exists());
    }
    assert!(!s.root.join("gh-log").exists());
    let repo = fork(&s, "readonly", &[]);
    let tip = s.text(&repo, &["rev-parse", "HEAD"]);
    for (remote, branch, url) in [
        ("origin", "fork-main", ""),
        ("upstream", "parent-main", CANONICAL),
    ] {
        if remote == "upstream" {
            s.git(&repo, ["remote", "add", remote, url], false);
        }
        s.git(
            &repo,
            [
                "update-ref",
                &format!("refs/remotes/{remote}/{branch}"),
                &tip,
            ],
            false,
        );
        s.git(
            &repo,
            [
                "symbolic-ref",
                &format!("refs/remotes/{remote}/HEAD"),
                &format!("refs/remotes/{remote}/{branch}"),
            ],
            false,
        );
        s.git(&repo, ["branch", branch], false);
        s.git(
            &repo,
            [
                "branch",
                "--set-upstream-to",
                &format!("{remote}/{branch}"),
                branch,
            ],
            false,
        );
    }
    let record = repo.join(".git/desktop-repository.json");
    let lock = repo.join(".git/desktop-repository.lock");
    let marker = repo.join(".git/desktop-repository.id");
    let before = s
        .git(
            &repo,
            ["for-each-ref", "--format=%(refname) %(objectname)"],
            false,
        )
        .stdout;
    let context = s.rpc(&repo, "repository_context", json!({}));
    assert_eq!(context["status"], "unverified");
    assert_eq!(context["remote"], "origin");
    assert_eq!(context["fork_contribution_target"], "parent");
    assert_eq!(context["contribution_remote"], "origin");
    assert_eq!(
        s.rpc(&repo, "branch_policy", json!({}))["default_branch"]["name"],
        "fork-main"
    );
    assert_eq!(
        s.rpc(&repo, "snapshot", json!({}))["repository_context"],
        context
    );
    assert!(!record.exists() && !lock.exists() && !marker.exists());
    assert!(!s.root.join("gh-log").exists());
    s.rpc_raw(
        &repo,
        "set_fork_contribution_target",
        json!({"target":"self","is_fork":true}),
        true,
    );
    assert!(!record.exists());
    let verified = s.rpc(&repo, "refresh_repository_context", json!({}));
    assert_eq!(verified["status"], "verified");
    assert_eq!(
        verified["repository"]["identity"],
        json!({"host":"github.example","owner":"fork","name":"repo"})
    );
    assert_eq!(verified["upstream_status"], "matches_parent");
    assert_eq!(verified["contribution_remote"], "upstream");
    assert_eq!(
        s.rpc(&repo, "branch_policy", json!({}))["default_branch"]["name"],
        "parent-main"
    );
    for path in [&record, &lock, &marker] {
        assert_eq!(
            fs::metadata(path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    assert_eq!(
        s.git(
            &repo,
            ["for-each-ref", "--format=%(refname) %(objectname)"],
            false
        )
        .stdout,
        before
    );
    let changed = s.rpc(
        &repo,
        "set_fork_contribution_target",
        json!({"target":"self","basis":verified["basis"]}),
    );
    assert_eq!(changed["contribution_remote"], "origin");
    assert_ne!(changed["basis"], verified["basis"]);
    let saved = fs::read(&record).unwrap();
    s.rpc_raw(
        &repo,
        "set_fork_contribution_target",
        json!({"target":"parent","basis":verified["basis"]}),
        true,
    );
    assert_eq!(fs::read(&record).unwrap(), saved);
    let changed = s.rpc(
        &repo,
        "set_fork_contribution_target",
        json!({"target":"parent","basis":changed["basis"]}),
    );
    assert_eq!(changed["contribution_remote"], "upstream");
    let cli = |args: &[&str], fail| {
        let mut command = vec![
            OsString::from("-C"),
            repo.as_os_str().into(),
            OsString::from("repository-context"),
        ];
        command.extend(args.iter().map(OsString::from));
        s.run(env!("CARGO_BIN_EXE_desktop-rs"), command, None, fail)
    };
    let refreshed: Value = serde_json::from_slice(&cli(&["--refresh"], false).stdout).unwrap();
    assert_eq!(refreshed["status"], "verified");
    cli(&["--refresh", "--target", "self"], true);
    let basis = refreshed["basis"].as_str().unwrap();
    let selected: Value =
        serde_json::from_slice(&cli(&["--target", "self", "--basis", basis], false).stdout)
            .unwrap();
    assert_eq!(selected["fork_contribution_target"], "self");
    let basis = selected["basis"].as_str().unwrap();
    cli(&["--target", "parent", "--basis", basis], false);
    s.git(
        &repo,
        ["symbolic-ref", "--delete", "refs/remotes/upstream/HEAD"],
        false,
    );
    assert_eq!(
        s.rpc(&repo, "branch_policy", json!({}))["default_branch"]["name"],
        "main"
    );
    s.git(
        &repo,
        [
            "remote",
            "set-url",
            "upstream",
            "https://github.example/unrelated/repo.git",
        ],
        false,
    );
    let config = fs::read(repo.join(".git/config")).unwrap();
    assert_eq!(
        s.rpc(&repo, "repository_context", json!({}))["upstream_status"],
        "mismatch"
    );
    assert_eq!(
        s.rpc(&repo, "branch_policy", json!({}))["default_branch"]["name"],
        "main"
    );
    assert_eq!(fs::read(repo.join(".git/config")).unwrap(), config);
    s.git(&repo, ["remote", "set-url", "upstream", CANONICAL], false);
    s.git(
        &repo,
        [
            "symbolic-ref",
            "refs/remotes/upstream/HEAD",
            "refs/remotes/upstream/parent-main",
        ],
        false,
    );
    fs::write(s.root.join("response.json"), json!({"nameWithOwner":"fork/repo","url":"https://github.example/fork/repo","isFork":false,"parent":null}).to_string()).unwrap();
    let nonfork = s.rpc(&repo, "refresh_repository_context", json!({}));
    assert!(nonfork["repository"]["parent"].is_null());
    assert_eq!(nonfork["contribution_remote"], "origin");
    assert_eq!(
        s.rpc(&repo, "branch_policy", json!({}))["default_branch"]["name"],
        "fork-main"
    );
}
#[test]
fn repository_identity_changes_expire_cached_metadata_and_do_not_leak_urls() {
    let s = fixture();
    let repo = verified_missing(&s, "stale-context", &[]);
    let record = repo.join(".git/desktop-repository.json");
    let good = fs::read(&record).unwrap();
    s.git(
        &repo,
        [
            "remote",
            "set-url",
            "origin",
            "https://github.example/another/repo.git",
        ],
        false,
    );
    let context = s.rpc(&repo, "repository_context", json!({}));
    assert_eq!(context["status"], "stale");
    assert!(context["repository"].is_null());
    s.rpc_raw(&repo, "refresh_repository_context", json!({}), true);
    assert_eq!(fs::read(&record).unwrap(), good);
    s.git(
        &repo,
        [
            "remote",
            "set-url",
            "origin",
            "ssh://git@github.example:2222/fork/repo.git",
        ],
        false,
    );
    assert_eq!(
        s.rpc(&repo, "repository_context", json!({}))["status"],
        "stale"
    );
    assert_eq!(
        s.rpc(&repo, "refresh_repository_context", json!({}))["status"],
        "verified"
    );
    s.git(
        &repo,
        [
            "config",
            "url.https://github.example/.insteadOf",
            "gh-short:",
        ],
        false,
    );
    s.git(
        &repo,
        ["remote", "set-url", "origin", "gh-short:fork/repo.git"],
        false,
    );
    assert_eq!(
        s.rpc(&repo, "repository_context", json!({}))["status"],
        "stale"
    );
    assert_eq!(
        s.rpc(&repo, "refresh_repository_context", json!({}))["status"],
        "verified"
    );
    s.git(
        &repo,
        [
            "remote",
            "set-url",
            "origin",
            "https://private:password@github.example/fork/repo.git?token=secret#private-fragment",
        ],
        false,
    );
    let context = s
        .rpc(&repo, "refresh_repository_context", json!({}))
        .to_string();
    for secret in ["password", "secret", "private-fragment"] {
        assert!(!context.contains(secret));
        assert!(
            !fs::read_to_string(s.root.join("gh-log"))
                .unwrap()
                .contains(secret)
        );
    }
    let good = fs::read(&record).unwrap();
    let fork = json!({"nameWithOwner":"fork/repo","url":"https://github.example/fork/repo","isFork":true,"parent":{"nameWithOwner":"parent/repo","url":"https://github.example/parent/repo"}});
    let mut invalid = Vec::new();
    for (key, value) in [
        ("url", json!("https://github.example/wrong/repo")),
        ("nameWithOwner", json!("wrong/repo")),
        ("parent", Value::Null),
        ("isFork", json!(false)),
        (
            "parent",
            json!({"nameWithOwner":"parent/repo","url":"https://other.example/parent/repo"}),
        ),
        (
            "parent",
            json!({"nameWithOwner":"fork/repo","url":"https://github.example/fork/repo"}),
        ),
        (
            "parent",
            json!({"nameWithOwner":"../repo","url":"https://github.example/../repo"}),
        ),
    ] {
        let mut response = fork.clone();
        response[key] = value;
        invalid.push(response.to_string());
    }
    invalid.push(json!({"isFork":true}).to_string());
    invalid.push("{broken private-secret".to_owned());
    for response in invalid {
        fs::write(s.root.join("response.json"), response).unwrap();
        let result = s.rpc_raw(&repo, "refresh_repository_context", json!({}), true);
        assert_eq!(fs::read(&record).unwrap(), good);
        let error = String::from_utf8_lossy(&result.stderr);
        for secret in ["password", "private-secret", "token=secret"] {
            assert!(!error.contains(secret));
        }
    }
    let gh_error = s.root.join("gh-error");
    fs::write(
        &gh_error,
        "https://private:password@example.invalid/repo?token=secret",
    )
    .unwrap();
    let result = s.rpc_raw(&repo, "refresh_repository_context", json!({}), true);
    let error = String::from_utf8_lossy(&result.stderr);
    assert!(!error.contains("password") && !error.contains("token=secret"));
    assert_eq!(fs::read(&record).unwrap(), good);
    fs::remove_file(gh_error).unwrap();
    fs::write(s.root.join("response.json"), fork.to_string()).unwrap();
    let local = s.root.join("local-only.git");
    s.git(
        &repo,
        [
            OsStr::new("remote"),
            OsStr::new("set-url"),
            OsStr::new("origin"),
            local.as_os_str(),
        ],
        false,
    );
    let calls = fs::read(s.root.join("gh-log")).unwrap();
    let context = s.rpc(&repo, "repository_context", json!({}));
    assert_eq!(context["status"], "stale");
    assert!(context["repository"].is_null());
    s.rpc_raw(&repo, "refresh_repository_context", json!({}), true);
    assert_eq!(fs::read(s.root.join("gh-log")).unwrap(), calls);
    assert_eq!(fs::read(record).unwrap(), good);
    let unknown = s.init("unrecognized", &[]);
    let local = s.root.join("uncontacted.git");
    s.git(
        &unknown,
        [
            OsStr::new("remote"),
            OsStr::new("add"),
            OsStr::new("origin"),
            local.as_os_str(),
        ],
        false,
    );
    assert_eq!(
        s.rpc(&unknown, "repository_context", json!({}))["status"],
        "unrecognized_remote"
    );
    s.rpc_raw(&unknown, "refresh_repository_context", json!({}), true);
    assert!(!unknown.join(".git/desktop-repository.json").exists());
}
#[test]
fn context_preferences_invalidate_reviews_and_are_shared_by_worktrees() {
    let s = fixture();
    let repo = fork(&s, "review-context", &[]);
    s.git(&repo, ["branch", "feature"], false);
    assert_eq!(
        s.rpc(&repo, "refresh_repository_context", json!({}))["status"],
        "verified"
    );
    let review = s.rpc(&repo, "delete_branch_preview", json!({"name":"feature"}));
    let ctx = s.rpc(&repo, "repository_context", json!({}));
    s.rpc(
        &repo,
        "set_fork_contribution_target",
        json!({"target":"self","basis":ctx["basis"]}),
    );
    s.rpc_raw(
        &repo,
        "delete_branch",
        json!({"name":"feature","force":true,"basis":review["basis"]}),
        true,
    );
    assert!(!repo.join(".git/desktop-branch-deletions").exists());
    let review = s.rpc(
        &repo,
        "rename_branch_preview",
        json!({"name":"feature","new_name":"renamed-feature"}),
    );
    let ctx = s.rpc(&repo, "repository_context", json!({}));
    s.rpc(
        &repo,
        "set_fork_contribution_target",
        json!({"target":"parent","basis":ctx["basis"]}),
    );
    s.rpc_raw(
        &repo,
        "rename_branch",
        json!({"name":"feature","new_name":"renamed-feature","basis":review["basis"]}),
        true,
    );
    assert!(!repo.join(".git/desktop-branch-renames").exists());
    let linked = s.root.join("linked-context");
    s.git(
        &repo,
        ["worktree", "add", "-qb", "linked", linked.to_str().unwrap()],
        false,
    );
    let context = s.rpc(&repo, "repository_context", json!({}));
    assert_eq!(s.rpc(&linked, "repository_context", json!({})), context);
    let changed = s.rpc(
        &linked,
        "set_fork_contribution_target",
        json!({"target":"self","basis":context["basis"]}),
    );
    assert_eq!(s.rpc(&repo, "repository_context", json!({})), changed);
    let index = repo.join(".git/index");
    fs::write(&index, b"corrupt index preserved").unwrap();
    let config = s.root.join("broken-registry.json");
    let prefs = s.root.join("broken-registry.preferences.json");
    fs::write(&prefs, b"{broken").unwrap();
    let command = |args: &[&str]| {
        let mut all = vec![
            OsString::from("-C"),
            repo.as_os_str().into(),
            "--config".into(),
            config.as_os_str().into(),
            "repository-context".into(),
        ];
        all.extend(args.iter().map(OsString::from));
        let out = s.run(env!("CARGO_BIN_EXE_desktop-rs"), all, None, false);
        serde_json::from_slice::<Value>(&out.stdout).unwrap()
    };
    let context = command(&[]);
    assert_eq!(context["fork_contribution_target"], "self");
    assert!(!config.exists());
    command(&[
        "--target",
        "parent",
        "--basis",
        context["basis"].as_str().unwrap(),
    ]);
    assert_eq!(fs::read(index).unwrap(), b"corrupt index preserved");
    assert_eq!(fs::read(prefs).unwrap(), b"{broken");
}
#[test]
fn context_relocation_and_legacy_owner_upgrade_preserve_preferences() {
    use sha2::{Digest, Sha256};
    use std::os::unix::ffi::OsStrExt;
    let s = fixture();
    let repo = fork(&s, "relocation", &[]);
    s.rpc(&repo, "refresh_repository_context", json!({}));
    let ctx = s.rpc(&repo, "repository_context", json!({}));
    let changed = s.rpc(
        &repo,
        "set_fork_contribution_target",
        json!({"target":"self","basis":ctx["basis"]}),
    );
    let marker = fs::read(repo.join(".git/desktop-repository.id")).unwrap();
    let calls = fs::read_to_string(s.root.join("gh-log")).unwrap();
    let moved = s.root.join("relocated-repository");
    fs::rename(&repo, &moved).unwrap();
    assert_eq!(s.rpc(&moved, "repository_context", json!({})), changed);
    assert_eq!(
        fs::read(moved.join(".git/desktop-repository.id")).unwrap(),
        marker
    );
    let changed = s.rpc(&moved, "repository_context", json!({}));
    s.rpc(
        &moved,
        "set_fork_contribution_target",
        json!({"target":"parent","basis":changed["basis"]}),
    );
    assert_eq!(fs::read_to_string(s.root.join("gh-log")).unwrap(), calls);
    for kind in ["legacy-owner", "legacy-marker-window"] {
        let repo = fork(&s, kind, &[]);
        s.rpc(&repo, "refresh_repository_context", json!({}));
        let marker = repo.join(".git/desktop-repository.id");
        let record = repo.join(".git/desktop-repository.json");
        let marker_bytes = fs::read(&marker).unwrap();
        let mut data: Value = serde_json::from_slice(&fs::read(&record).unwrap()).unwrap();
        let canonical = repo.join(".git").canonicalize().unwrap();
        data["repository_id"] = json!(format!(
            "{:x}",
            Sha256::digest(canonical.as_os_str().as_bytes())
        ));
        let legacy = data.to_string();
        fs::write(&record, &legacy).unwrap();
        fs::set_permissions(&record, fs::Permissions::from_mode(0o600)).unwrap();
        if kind == "legacy-owner" {
            fs::remove_file(&marker).unwrap();
        }
        let ctx = s.rpc(&repo, "repository_context", json!({}));
        assert_eq!(ctx["status"], "verified");
        assert_eq!(fs::read_to_string(&record).unwrap(), legacy);
        if kind == "legacy-owner" {
            assert!(!marker.exists());
        } else {
            assert_eq!(fs::read(&marker).unwrap(), marker_bytes);
        }
        s.rpc(
            &repo,
            "set_fork_contribution_target",
            json!({"target":"self","basis":ctx["basis"]}),
        );
        let id = fs::read_to_string(&marker).unwrap();
        let parsed = uuid::Uuid::parse_str(id.trim()).unwrap();
        assert_eq!(parsed.to_string(), id.trim());
        let updated: Value = serde_json::from_slice(&fs::read(record).unwrap()).unwrap();
        assert_eq!(updated["repository_id"], id.trim());
    }
}
