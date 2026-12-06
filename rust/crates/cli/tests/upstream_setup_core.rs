//! Verified upstream setup integration tests.
#![cfg(unix)]
mod upstream_setup_support;
use upstream_setup_support::*;

#[test]
fn automatic_and_reviewed_setup_preserve_dirty_worktree() {
    let s = fixture();
    let repo = fork(&s, "automatic", &[]);
    fs::write(repo.join("file"), b"index data\n").unwrap();
    s.git(&repo, ["add", "--", "file"], false);
    fs::write(repo.join("file"), b"working data\n").unwrap();
    fs::write(repo.join("untracked"), b"keep\0").unwrap();
    let before = state(&s, &repo);
    let result = s.rpc(&repo, "refresh_repository_context", json!({}));
    assert_eq!(result["status"], "verified");
    assert!(result["upstream_setup_error"].is_null());
    assert_eq!(
        s.text(&repo, &["config", "--get-all", "remote.upstream.url"]),
        CANONICAL
    );
    assert_eq!(
        s.text(&repo, &["config", "--get-all", "remote.upstream.fetch"]),
        "+refs/heads/*:refs/remotes/upstream/*"
    );
    assert_eq!(state(&s, &repo), before);
    assert_eq!(fs::read(repo.join("untracked")).unwrap(), b"keep\0");
    assert!(
        s.git(
            &repo,
            [
                "for-each-ref",
                "--format=%(refname)",
                "refs/remotes/upstream"
            ],
            false
        )
        .stdout
        .is_empty()
    );
    s.git(&repo, ["remote", "remove", "upstream"], false);
    let before = state(&s, &repo);
    let config = fs::read(repo.join(".git/config")).unwrap();
    let plan = review(&s, &repo);
    assert_eq!(plan["status"], "add");
    assert_eq!(plan["remote"], "upstream");
    assert_eq!(plan["url"], CANONICAL);
    assert_eq!(
        plan["parent"],
        json!({"host":"github.example","owner":"parent","name":"repo"})
    );
    s.rpc_raw(
        &repo,
        "setup_upstream",
        json!({"basis":plan["basis"],"url":"https://elsewhere.invalid/untrusted/repo.git"}),
        true,
    );
    assert_eq!(fs::read(repo.join(".git/config")).unwrap(), config);
    let output = setup(&s, &repo, &plan["basis"], false);
    let result: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(result["status"], "added");
    assert_eq!(result["context"]["status"], "verified");
    assert_eq!(state(&s, &repo), before);
    let after = fs::read(repo.join(".git/config")).unwrap();
    assert_eq!(
        s.rpc(&repo, "setup_upstream", json!({}))["status"],
        "already_configured"
    );
    assert_eq!(fs::read(repo.join(".git/config")).unwrap(), after);
    setup(&s, &repo, &plan["basis"], true);
    assert_eq!(fs::read(repo.join(".git/config")).unwrap(), after);
    assert!(!s.root.join("git-transfer").exists());
}
#[test]
fn occupied_upstream_configuration_and_url_rewrites_are_blocked_privately() {
    for kind in [
        "local-push",
        "local-reset",
        "local-proxy",
        "wrong-url",
        "global",
        "worktree",
        "conditional",
        "command",
        "rewrite",
    ] {
        let mut s = fixture();
        let repo = verified_missing(&s, kind, &[]);
        let value = format!("https://private:{SECRET}@other.invalid/owner/repo.git?token={SECRET}");
        match kind {
            "local-push" => {
                s.git(&repo, ["config", "remote.upstream.pushurl", &value], false);
            }
            "local-reset" => {
                s.git(&repo, ["config", "remote.upstream.url", ""], false);
            }
            "local-proxy" => {
                s.git(&repo, ["config", "remote.upstream.proxy", &value], false);
            }
            "wrong-url" => {
                s.git(&repo, ["remote", "add", "upstream", &value], false);
            }
            "global" => {
                s.git(
                    &repo,
                    ["config", "--global", "remote.upstream.pushurl", &value],
                    false,
                );
            }
            "conditional" => {
                let include = s.root.join("conditional.cfg");
                fs::write(
                    &include,
                    format!("[remote \"upstream\"]\n pushurl = {value}\n"),
                )
                .unwrap();
                fs::set_permissions(&include, fs::Permissions::from_mode(0o600)).unwrap();
                s.git(
                    &repo,
                    [
                        "config",
                        "--global",
                        &format!("includeIf.gitdir:{}/.git.path", repo.display()),
                        include.to_str().unwrap(),
                    ],
                    false,
                );
                assert_eq!(s.text(&repo, &["config", "remote.upstream.pushurl"]), value);
            }
            "command" => {
                s.env.insert("GIT_CONFIG_COUNT".into(), "1".into());
                s.env
                    .insert("GIT_CONFIG_KEY_0".into(), "remote.upstream.pushurl".into());
                s.env
                    .insert("GIT_CONFIG_VALUE_0".into(), value.clone().into());
            }
            "worktree" => {
                s.git(
                    &repo,
                    ["config", "extensions.worktreeConfig", "true"],
                    false,
                );
                s.git(
                    &repo,
                    ["config", "--worktree", "remote.upstream.pushurl", &value],
                    false,
                );
            }
            _ => {
                s.git(
                    &repo,
                    [
                        "config",
                        "url.https://elsewhere.invalid/.insteadOf",
                        "https://github.example/parent/",
                    ],
                    false,
                );
            }
        }
        let before = state(&s, &repo);
        let config = fs::read(repo.join(".git/config")).unwrap();
        let plan = review(&s, &repo);
        assert_eq!(plan["status"], "blocked", "{kind}");
        clean(&plan.to_string());
        let failure = setup(&s, &repo, &plan["basis"], true);
        clean(&String::from_utf8_lossy(&failure.stderr));
        let refreshed = s.rpc(&repo, "refresh_repository_context", json!({}));
        assert_eq!(refreshed["status"], "verified");
        assert!(refreshed["upstream_setup_error"].is_string());
        clean(&refreshed.to_string());
        assert_eq!(state(&s, &repo), before);
        assert_eq!(fs::read(repo.join(".git/config")).unwrap(), config);
        assert!(!s.root.join("git-transfer").exists());
    }
}
#[test]
fn matching_upstream_retains_private_configuration_and_unrelated_namespaces() {
    let s = fixture();
    let repo = verified_missing(&s, "matching", &[]);
    s.git(
        &repo,
        [
            "remote",
            "add",
            "upstream",
            "git@GitHub.Example:Parent/Repo.git",
        ],
        false,
    );
    s.git(
        &repo,
        [
            "config",
            "--replace-all",
            "remote.upstream.fetch",
            "+refs/heads/trunk:refs/remotes/upstream/custom",
        ],
        false,
    );
    s.git(
        &repo,
        [
            "config",
            "--add",
            "remote.upstream.fetch",
            "^refs/heads/excluded",
        ],
        false,
    );
    let private = format!("https://private:{SECRET}@other.invalid/other/repo.git?token={SECRET}");
    s.git(
        &repo,
        ["config", "--add", "remote.upstream.url", &private],
        false,
    );
    s.git(
        &repo,
        ["config", "--add", "remote.upstream.pushurl", &private],
        false,
    );
    let before = state(&s, &repo);
    let config = fs::read(repo.join(".git/config")).unwrap();
    let plan = review(&s, &repo);
    assert_eq!(plan["status"], "already_configured");
    clean(&plan.to_string());
    let result: Value =
        serde_json::from_slice(&setup(&s, &repo, &plan["basis"], false).stdout).unwrap();
    assert_eq!(result["status"], "already_configured");
    assert_eq!(state(&s, &repo), before);
    assert_eq!(fs::read(repo.join(".git/config")).unwrap(), config);
    let repo = verified_missing(&s, "neighbors", &[]);
    s.git(
        &repo,
        [
            "remote",
            "add",
            "upstream.extra",
            "https://neighbor.invalid/owner/repo.git",
        ],
        false,
    );
    s.git(
        &repo,
        ["config", "remote.upstream.extra.pushurl", &private],
        false,
    );
    let before = state(&s, &repo);
    let plan = review(&s, &repo);
    assert_eq!(plan["status"], "add");
    s.git(
        &repo,
        [
            "remote",
            "set-url",
            "upstream.extra",
            "https://changed.invalid/owner/repo.git",
        ],
        false,
    );
    s.git(
        &repo,
        [
            "config",
            "remote.upstream.extra.fetch",
            "+refs/heads/only:refs/remotes/upstream.extra/only",
        ],
        false,
    );
    assert_eq!(review(&s, &repo)["basis"], plan["basis"]);
    let result: Value =
        serde_json::from_slice(&setup(&s, &repo, &plan["basis"], false).stdout).unwrap();
    assert_eq!(result["status"], "added");
    assert_eq!(state(&s, &repo), before);
    assert_eq!(
        s.text(&repo, &["config", "remote.upstream.extra.url"]),
        "https://changed.invalid/owner/repo.git"
    );
}
#[test]
fn stale_review_and_foreign_config_lock_do_not_mutate() {
    for kind in ["namespace", "origin", "preference", "cache", "lock"] {
        let s = fixture();
        let repo = verified_missing(&s, kind, &[]);
        let plan = review(&s, &repo);
        assert_eq!(plan["status"], "add");
        match kind {
            "namespace" => {
                s.git(
                    &repo,
                    [
                        "config",
                        "remote.upstream.pushurl",
                        "https://elsewhere.invalid/other/repo.git",
                    ],
                    false,
                );
            }
            "origin" => {
                s.git(
                    &repo,
                    [
                        "remote",
                        "set-url",
                        "origin",
                        "https://github.example/new/repo.git",
                    ],
                    false,
                );
            }
            "preference" => {
                let ctx = s.rpc(&repo, "repository_context", json!({}));
                s.rpc(
                    &repo,
                    "set_fork_contribution_target",
                    json!({"target":"self","basis":ctx["basis"]}),
                );
            }
            "cache" => {
                let path = repo.join(".git/desktop-repository.json");
                let mut value: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
                value["revision"] = json!(value["revision"].as_u64().unwrap() + 1);
                fs::write(&path, value.to_string()).unwrap();
                fs::set_permissions(path, fs::Permissions::from_mode(0o600)).unwrap();
            }
            _ => {
                fs::write(repo.join(".git/config.lock"), b"outside-owned config lock").unwrap();
            }
        }
        let before = state(&s, &repo);
        let config = fs::read(repo.join(".git/config")).unwrap();
        setup(&s, &repo, &plan["basis"], true);
        assert_eq!(state(&s, &repo), before);
        assert_eq!(fs::read(repo.join(".git/config")).unwrap(), config);
        if kind == "lock" {
            assert_eq!(
                fs::read(repo.join(".git/config.lock")).unwrap(),
                b"outside-owned config lock"
            );
            fs::remove_file(repo.join(".git/config.lock")).unwrap();
            let result: Value =
                serde_json::from_slice(&setup(&s, &repo, &plan["basis"], false).stdout).unwrap();
            assert_eq!(result["status"], "added");
        }
    }
}
#[test]
fn native_ref_formats_and_linked_worktrees_preserve_state() {
    let s = fixture();
    for (kind, options) in [
        ("sha256", vec!["--object-format=sha256"]),
        ("reftable", vec!["--ref-format=reftable"]),
        ("packed", vec![]),
        ("broken-index", vec![]),
    ] {
        let repo = verified_missing(&s, kind, &options);
        if kind == "packed" {
            s.git(&repo, ["pack-refs", "--all", "--prune"], false);
        }
        if kind == "broken-index" {
            fs::write(repo.join(".git/index"), b"corrupt index preserved").unwrap();
        }
        let before = state(&s, &repo);
        let plan = review(&s, &repo);
        let result: Value =
            serde_json::from_slice(&setup(&s, &repo, &plan["basis"], false).stdout).unwrap();
        assert_eq!(result["status"], "added");
        assert_eq!(state(&s, &repo), before);
        if kind != "broken-index" {
            let tip = s.text(&repo, &["rev-parse", "HEAD"]);
            for (remote, branch) in [("origin", "fork-main"), ("upstream", "parent-main")] {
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
            }
            for (remote, branch) in [("origin", "fork-main"), ("upstream", "parent-main")] {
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
            let ctx = s.rpc(&repo, "refresh_repository_context", json!({}));
            assert_eq!(
                s.rpc(&repo, "branch_policy", json!({}))["default_branch"]["name"],
                "parent-main"
            );
            s.rpc(
                &repo,
                "set_fork_contribution_target",
                json!({"target":"self","basis":ctx["basis"]}),
            );
            assert_eq!(
                s.rpc(&repo, "branch_policy", json!({}))["default_branch"]["name"],
                "fork-main"
            );
        }
    }
    let repo = verified_missing(&s, "linked-parent", &[]);
    let linked = s.root.join("linked-worktree");
    s.git(
        &repo,
        ["worktree", "add", "-qb", "linked", linked.to_str().unwrap()],
        false,
    );
    let before = state(&s, &linked);
    let plan = review(&s, &linked);
    let result: Value =
        serde_json::from_slice(&setup(&s, &linked, &plan["basis"], false).stdout).unwrap();
    assert_eq!(result["status"], "added");
    assert_eq!(state(&s, &linked), before);
    assert_eq!(review(&s, &repo)["status"], "already_configured");
    assert_eq!(
        s.rpc(&repo, "repository_context", json!({}))["status"],
        "verified"
    );
}
#[test]
fn unverified_and_nonfork_repositories_do_not_add_upstream() {
    let s = fixture();
    let repo = fork(&s, "not-fork", &[]);
    let config = fs::read(repo.join(".git/config")).unwrap();
    assert_eq!(review(&s, &repo)["status"], "blocked");
    s.rpc_raw(&repo, "setup_upstream", json!({}), true);
    assert_eq!(fs::read(repo.join(".git/config")).unwrap(), config);
    assert!(!s.root.join("gh-log").exists());
    fs::write(s.root.join("response.json"),json!({"nameWithOwner":"fork/repo","url":"https://github.example/fork/repo","isFork":false,"parent":null}).to_string()).unwrap();
    assert_eq!(
        s.rpc(&repo, "refresh_repository_context", json!({}))["status"],
        "verified"
    );
    assert_eq!(review(&s, &repo)["status"], "not_fork");
    assert_eq!(
        s.rpc(&repo, "setup_upstream", json!({}))["status"],
        "not_fork"
    );
    assert_eq!(fs::read(repo.join(".git/config")).unwrap(), config);
}
#[test]
fn failed_git_remote_add_preserves_partial_state_without_retry() {
    for mode in ["fail_before", "fail_after", "partial_url"] {
        let mut s = fixture();
        let repo = verified_missing(&s, mode, &[]);
        let before = state(&s, &repo);
        let original = fs::read(repo.join(".git/config")).unwrap();
        let plan = review(&s, &repo);
        let count = fs::read_to_string(s.root.join("git-adds"))
            .unwrap()
            .lines()
            .count();
        s.env.insert("GIT_MODE".into(), mode.into());
        let failure = setup(&s, &repo, &plan["basis"], true);
        clean(&String::from_utf8_lossy(&failure.stderr));
        s.env.remove(OsStr::new("GIT_MODE"));
        assert_eq!(state(&s, &repo), before);
        assert_eq!(
            fs::read_to_string(s.root.join("git-adds"))
                .unwrap()
                .lines()
                .count(),
            count + 1
        );
        if mode == "fail_before" {
            assert_eq!(fs::read(repo.join(".git/config")).unwrap(), original);
            assert_eq!(review(&s, &repo)["status"], "add");
        } else {
            assert_eq!(s.text(&repo, &["config", "remote.upstream.url"]), CANONICAL);
            if mode == "partial_url" {
                s.git(&repo, ["config", "--get", "remote.upstream.fetch"], true);
            }
            assert_eq!(review(&s, &repo)["status"], "already_configured");
            let original = fs::read(repo.join(".git/config")).unwrap();
            assert_eq!(
                s.rpc(&repo, "setup_upstream", json!({}))["status"],
                "already_configured"
            );
            assert_eq!(fs::read(repo.join(".git/config")).unwrap(), original);
            assert_eq!(
                fs::read_to_string(s.root.join("git-adds"))
                    .unwrap()
                    .lines()
                    .count(),
                count + 1
            );
        }
    }
}
#[test]
fn canonical_parent_respects_preference_ports_and_redacts_credentials() {
    let s = fixture();
    let repo = fork(&s, "self-target", &[]);
    let ctx = s.rpc(&repo, "repository_context", json!({}));
    s.rpc(
        &repo,
        "set_fork_contribution_target",
        json!({"target":"self","basis":ctx["basis"]}),
    );
    let before = state(&s, &repo);
    let ctx = s.rpc(&repo, "refresh_repository_context", json!({}));
    assert_eq!(ctx["status"], "verified");
    assert_eq!(ctx["fork_contribution_target"], "self");
    assert_eq!(ctx["contribution_remote"], "origin");
    assert_eq!(state(&s, &repo), before);
    assert_eq!(s.text(&repo, &["config", "remote.upstream.url"]), CANONICAL);
    let repo = fork(&s, "custom-port", &[]);
    s.git(
        &repo,
        [
            "remote",
            "set-url",
            "origin",
            "https://localhost:34567/fork/repo.git",
        ],
        false,
    );
    fs::write(s.root.join("response.json"),json!({"nameWithOwner":"fork/repo","url":"https://localhost:34567/fork/repo","isFork":true,"parent":{"nameWithOwner":"parent/repo","url":"https://localhost:34567/parent/repo"}}).to_string()).unwrap();
    assert_eq!(
        s.rpc(&repo, "refresh_repository_context", json!({}))["status"],
        "verified"
    );
    assert_eq!(
        s.text(&repo, &["config", "remote.upstream.url"]),
        "https://localhost:34567/parent/repo.git"
    );
    let repo = fork(&s, "private-metadata", &[]);
    let url = format!("https://private:{SECRET}@github.example/fork/repo.git?token={SECRET}");
    s.git(&repo, ["remote", "set-url", "origin", &url], false);
    fs::write(s.root.join("response.json"),json!({"nameWithOwner":"fork/repo","url":"https://github.example/fork/repo","isFork":true,"parent":{"nameWithOwner":"Parent/Repo","url":format!("https://private:{SECRET}@GitHub.Example/Parent/Repo.git?token={SECRET}#private")}}).to_string()).unwrap();
    let ctx = s.rpc(&repo, "refresh_repository_context", json!({}));
    clean(&ctx.to_string());
    assert_eq!(s.text(&repo, &["config", "remote.upstream.url"]), CANONICAL);
    clean(&review(&s, &repo).to_string());
}
#[test]
fn cli_upstream_setup_uses_the_reviewed_basis() {
    let s = fixture();
    let repo = verified_missing(&s, "cli", &[]);
    let before = state(&s, &repo);
    let config = fs::read(repo.join(".git/config")).unwrap();
    let command = |args: &[&str], fail| {
        let mut all = vec![
            OsString::from("-C"),
            repo.as_os_str().into(),
            "upstream-setup".into(),
        ];
        all.extend(args.iter().map(OsString::from));
        s.run(env!("CARGO_BIN_EXE_desktop-rs"), all, None, fail)
    };
    let plan: Value = serde_json::from_slice(&command(&["--preview"], false).stdout).unwrap();
    assert_eq!(plan["status"], "add");
    assert_eq!(fs::read(repo.join(".git/config")).unwrap(), config);
    let result: Value = serde_json::from_slice(
        &command(&["--basis", plan["basis"].as_str().unwrap()], false).stdout,
    )
    .unwrap();
    assert_eq!(result["status"], "added");
    assert_eq!(result["code"], 0);
    assert_eq!(state(&s, &repo), before);
}
