use super::*;

#[test]
fn enumerates_disambiguated_branches_and_respects_prefixes() {
    let root = std::env::temp_dir().join(format!("desktop-wry-branches-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let git = |args: &[&str]| {
        let output = Command::new("git")
            .arg("-C")
            .arg(&root)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", root.join("global"))
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap().trim().to_owned()
    };
    git(&["init", "-q", "-b", "main"]);
    git(&[
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-qm",
        "base",
    ]);
    let oid = git(&["rev-parse", "HEAD"]);
    git(&["branch", "topic"]);
    git(&["tag", "topic"]);
    git(&["remote", "add", "origin", "https://example.invalid/repo"]);
    git(&["update-ref", "refs/remotes/origin/topic", &oid]);
    git(&[
        "symbolic-ref",
        "refs/remotes/origin/HEAD",
        "refs/remotes/origin/topic",
    ]);
    git(&["config", "branch.topic.remote", "origin"]);
    git(&["config", "branch.topic.merge", "refs/heads/topic"]);
    let backend = Backend::new(16).unwrap();
    let outside = root.with_extension("outside");
    fs::create_dir(&outside).unwrap();
    assert_eq!(
        backend
            .read_args(vec![
                json!({"repository_path":outside,"method":"safe_fetch_remotes"})
            ])
            .unwrap(),
        json!([])
    );
    let bare = root.join("bare.git");
    assert!(
        Command::new("git")
            .args(["init", "--bare", "-q"])
            .arg(&bare)
            .status()
            .unwrap()
            .success()
    );
    assert!(
        Command::new("git")
            .arg("-C")
            .arg(&bare)
            .args([
                "config",
                "remote.desktop-bare-test.url",
                "https://example.invalid/bare"
            ])
            .status()
            .unwrap()
            .success()
    );
    let bare_result = backend
        .read_args(vec![
            json!({"repository_path":bare,"method":"safe_fetch_remotes"}),
        ])
        .unwrap();
    if let Some(remotes) = bare_result.as_array() {
        assert!(
            remotes
                .iter()
                .any(|remote| remote["name"] == "desktop-bare-test"
                    && remote["url"] == "https://example.invalid/bare")
        );
    } else {
        assert!(bare_result.is_null());
    }
    let enumerate = |prefixes: Value| {
        backend
            .read_args(vec![
                json!({"repository_path":root, "method":"branch_enumeration", "prefixes":prefixes}),
            ])
            .unwrap()
    };
    let all = enumerate(json!([]));
    assert_eq!(all.as_array().unwrap().len(), 3);
    assert_eq!(all[1]["ref"], "refs/heads/topic");
    assert_eq!(all[1]["name"], "heads/topic");
    assert_eq!(all[1]["upstream"], "origin/topic");
    assert_eq!(all[1]["upstream_ref"], "refs/remotes/origin/topic");
    assert_eq!(all[0]["current"], true);
    assert_eq!(all[1]["current"], false);
    assert_eq!(all[2]["current"], false);
    assert_eq!(all[1]["oid"], oid);
    let remote = enumerate(json!(["refs/remotes/origin/"]));
    assert_eq!(remote.as_array().unwrap().len(), 1);
    assert_eq!(remote[0]["ref"], "refs/remotes/origin/topic");
    assert_eq!(enumerate(json!(["refs/remotes/missing"])), json!([]));
    assert_eq!(enumerate(json!(["--format=malicious"])), json!([]));
    git(&["switch", "-qc", "unmerged"]);
    git(&[
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-qm",
        "unmerged",
    ]);
    git(&["switch", "-q", "main"]);
    let ahead_behind = |range: &str| {
        backend.read_args(vec![
            json!({"repository_path":root, "method":"ahead_behind", "range":range}),
        ])
    };
    assert_eq!(
        ahead_behind("main...unmerged").unwrap(),
        json!({"ahead":0, "behind":1})
    );
    assert_eq!(
        ahead_behind("unmerged...main").unwrap(),
        json!({"ahead":1, "behind":0})
    );
    assert_eq!(
        ahead_behind("main...main").unwrap(),
        json!({"ahead":0, "behind":0})
    );
    assert_eq!(ahead_behind("missing...main").unwrap(), Value::Null);
    assert_eq!(ahead_behind("--all").unwrap(), Value::Null);
    assert!(backend.read_args(vec![json!({"repository_path":root, "method":"ahead_behind", "range":"main...main", "branch":"main"})]).is_err());
    let merged = backend
        .read_args(vec![
            json!({"repository_path":root, "method":"branch_merged", "branch":"main"}),
        ])
        .unwrap();
    assert_eq!(
        merged,
        json!([{ "ref":"refs/heads/main", "oid":oid }, { "ref":"refs/heads/topic", "oid":oid }])
    );
    let pointing = backend
        .read_args(vec![
            json!({"repository_path":root, "method":"branch_points_at", "commitish":"HEAD"}),
        ])
        .unwrap();
    assert_eq!(pointing, json!(["main", "heads/topic"]));
    assert_eq!(backend.read_args(vec![json!({"repository_path":root, "method":"branch_points_at", "commitish":"missing-ref"})]).unwrap(), Value::Null);
    assert!(
        backend
            .read_args(vec![
                json!({"repository_path":root, "method":"branch_merged", "branch":"-D"})
            ])
            .is_err()
    );
    assert!(backend.read_args(vec![json!({"repository_path":root, "method":"branch_merged", "branch":"main", "commitish":"HEAD"})]).is_err());
    assert_eq!(git(&["rev-parse", "refs/heads/main"]), oid);
    git(&[
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-qm",
        "diverged",
    ]);
    assert_eq!(
        ahead_behind("main...unmerged").unwrap(),
        json!({"ahead":1, "behind":1})
    );
    let revision_read = |method: &str, range: &str| {
        backend.read_args(vec![
            json!({"repository_path":root,"method":method,"range":range}),
        ])
    };
    let expected = git(&[
        "rev-list",
        "--reverse",
        "--oneline",
        "--no-abbrev-commit",
        "--end-of-options",
        "main..unmerged",
        "--",
    ]);
    assert_eq!(
        revision_read("revision_list", "main..unmerged")
            .unwrap()
            .as_str()
            .unwrap()
            .trim(),
        expected
    );
    assert_eq!(revision_read("revision_list", "main..main").unwrap(), "");
    assert_eq!(
        revision_read("revision_list", "missing..main").unwrap(),
        Value::Null
    );
    assert_eq!(
        revision_read("revision_list", "--all").unwrap(),
        Value::Null
    );
    assert_eq!(revision_read("has_merge_commits", "main").unwrap(), false);
    git(&[
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "merge",
        "--no-ff",
        "-qm",
        "merge",
        "unmerged",
    ]);
    assert_eq!(revision_read("has_merge_commits", "HEAD").unwrap(), true);
    assert_eq!(
        revision_read("has_merge_commits", "HEAD..HEAD").unwrap(),
        false
    );
    assert!(backend.read_args(vec![json!({"repository_path":root, "method":"branch_enumeration", "include_untracked":true})]).is_err());
    fs::remove_dir_all(outside).unwrap();
    fs::remove_dir_all(root).unwrap();
}
