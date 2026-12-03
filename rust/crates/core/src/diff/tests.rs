use super::*;

#[tokio::test]
async fn empty_base_working_diff_supports_hide_whitespace() {
    // `-w` with `--patch-with-raw` makes Git read its input twice, which
    // fails for non-seekable stdin. The empty-base diff spools the file
    // snapshot to a temporary file so hide-whitespace diffs of untracked
    // files succeed.
    let root =
        std::env::temp_dir().join(format!("desktop-empty-diff-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root).unwrap();
    assert!(
        std::process::Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["init", "-q"])
            .status()
            .unwrap()
            .success()
    );
    fs::write(
        root.join("file"),
        "first  line
second
",
    )
    .unwrap();
    let repo = Repository::open(&root).await.unwrap();
    for hide_whitespace in [false, true] {
        let result = repo
            .renderer_working_diff(
                crate::GitPath::Text("file".into()),
                crate::RendererDiffBase::Empty,
                hide_whitespace,
                false,
            )
            .await
            .unwrap();
        let stdout = STANDARD.decode(result["stdout"].as_str().unwrap()).unwrap();
        let text = String::from_utf8_lossy(&stdout);
        assert!(text.contains("new file mode 100644"), "{text}");
        assert!(text.contains("+first  line"), "{text}");
        // The spooled temporary path must not leak into the output; the
        // stdin `-` token the frontend expects must be present instead.
        assert!(!text.contains("desktop-diff-spool-"), "{text}");
        assert!(text.contains("diff --git a- b-"), "{text}");
    }
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn staged_patch_snapshot_matches_git_and_preserves_index() {
    let root =
        std::env::temp_dir().join(format!("desktop-staged-diff-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root).unwrap();
    let git = |arguments: &[&str]| {
        std::process::Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(arguments)
            .output()
            .unwrap()
    };
    assert!(git(&["init", "-q"]).status.success());
    fs::write(root.join("file"), "first\n").unwrap();
    assert!(git(&["add", "file"]).status.success());
    assert!(
        git(&[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-qm",
            "first"
        ])
        .status
        .success()
    );
    let first = String::from_utf8(git(&["rev-parse", "HEAD"]).stdout)
        .unwrap()
        .trim()
        .to_owned();
    fs::write(root.join("file"), "second\n").unwrap();
    assert!(git(&["add", "file"]).status.success());
    assert!(
        git(&[
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "-qm",
            "second"
        ])
        .status
        .success()
    );
    let head = String::from_utf8(git(&["rev-parse", "HEAD"]).stdout)
        .unwrap()
        .trim()
        .to_owned();
    fs::write(root.join("file"), "third\n").unwrap();
    assert!(git(&["add", "file"]).status.success());
    let index = fs::read(root.join(".git/index")).unwrap();
    let repo = Repository::open(&root).await.unwrap();
    let owner = crate::comparison_snapshots::Owner::new();
    crate::comparison_snapshots::scope(owner.clone(), async {
        for amend in [None, Some(head.as_str())] {
            let result = repo.renderer_staged_diff(amend).await.unwrap();
            let id = uuid::Uuid::parse_str(result["id"].as_str().unwrap()).unwrap();
            let size = result["size"].as_u64().unwrap();
            let chunk =
                crate::comparison_snapshots::chunk(&repo.id(), id, 0, size as u32).unwrap();
            let actual = STANDARD.decode(chunk["data"].as_str().unwrap()).unwrap();
            let mut args = vec![
                "diff",
                "--no-ext-diff",
                "--patch-with-raw",
                "--no-color",
                "--staged",
            ];
            let base = format!("{head}^");
            if amend.is_some() {
                args.push(&base);
            }
            assert_eq!(actual, git(&args).stdout);
            crate::comparison_snapshots::release(&repo.id(), id).unwrap();
        }
        assert!(repo.renderer_staged_diff(Some(&first)).await.is_err());
        assert!(repo.renderer_staged_diff(Some("--all")).await.is_err());
        assert_eq!(fs::read(root.join(".git/index")).unwrap(), index);
        fs::write(root.join("large"), "x\n".repeat(5 * 1024 * 1024 + 1)).unwrap();
        assert!(git(&["add", "large"]).status.success());
        assert!(
            repo.renderer_staged_diff(None)
                .await
                .unwrap_err()
                .to_string()
                .contains("too large")
        );
    })
    .await;
    owner.close();
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn selected_line_staging_preserves_other_entries_and_rejects_stale_content() {
    let root =
        std::env::temp_dir().join(format!("desktop-stage-lines-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root).unwrap();
    let git = |args: &[&str]| {
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        output.stdout
    };
    git(&["init", "-q"]);
    fs::write(root.join("selected"), b"first\nsecond\n").unwrap();
    fs::write(root.join("other"), b"staged\n").unwrap();
    git(&["add", "other"]);
    let original_index = fs::read(root.join(".git/index")).unwrap();
    let repo = Repository::open(&root).await.unwrap();
    let path = || GitPath::Text("selected".into());
    let preview = repo.diff_detail(path(), false).await.unwrap();
    let first = preview["hunks"][0]["lines"][0]["id"].as_u64().unwrap() as usize;
    fs::write(root.join("selected"), b"changed\n").unwrap();
    assert!(
        repo.select_diff(
            path(),
            false,
            preview["basis"].as_str().unwrap(),
            vec![first]
        )
        .await
        .is_err()
    );
    assert_eq!(fs::read(root.join(".git/index")).unwrap(), original_index);
    fs::write(root.join("selected"), b"first\nsecond\n").unwrap();
    let fresh = repo.diff_detail(path(), false).await.unwrap();
    let first = fresh["hunks"][0]["lines"][0]["id"].as_u64().unwrap() as usize;
    assert_eq!(
        repo.select_diff(path(), false, fresh["basis"].as_str().unwrap(), vec![first])
            .await
            .unwrap()["code"],
        0
    );
    assert_eq!(git(&["show", ":selected"]), b"first\n");
    assert_eq!(git(&["show", ":other"]), b"staged\n");
    assert_eq!(fs::read(root.join("selected")).unwrap(), b"first\nsecond\n");
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn selected_empty_commit_review_requires_explicit_permission() {
    let root =
        std::env::temp_dir().join(format!("desktop-empty-commit-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root).unwrap();
    let run = |args: &[&str]| {
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    };
    run(&["init", "-q"]);
    fs::write(root.join("staged"), b"preserve staged data\n").unwrap();
    run(&["add", "staged"]);
    let index = fs::read(root.join(".git/index")).unwrap();
    let repo = Repository::open(&root).await.unwrap();
    assert!(
        repo.selected_commit_preview_with_empty(vec![], vec![], vec![], false, None, None)
            .await
            .is_err()
    );
    let empty = repo
        .selected_commit_preview_with_empty(vec![], vec![], vec![], true, None, None)
        .await
        .unwrap();
    assert_eq!(empty["review"]["staged_count"], 0);
    assert_eq!(empty["review"]["files"], json!([]));
    assert_eq!(fs::read(root.join(".git/index")).unwrap(), index);
    run(&[
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-qm",
        "initial",
    ]);
    fs::write(root.join("staged"), b"new staged data\n").unwrap();
    run(&["add", "staged"]);
    let index = fs::read(root.join(".git/index")).unwrap();
    let selected = || vec![GitPath::Text("staged".into())];
    let with_empty = repo
        .selected_commit_preview_with_empty(selected(), vec![], vec![], true, None, None)
        .await
        .unwrap();
    let normal = repo
        .selected_commit_preview_with_empty(selected(), vec![], vec![], false, None, None)
        .await
        .unwrap();
    assert_ne!(normal["basis"], with_empty["basis"]);
    let empty = repo
        .selected_commit_preview_with_empty(vec![], vec![], vec![], true, None, None)
        .await
        .unwrap();
    assert_eq!(empty["review"]["staged_count"], 0);
    assert_eq!(fs::read(root.join(".git/index")).unwrap(), index);
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn selected_worktree_patch_handles_unborn_head_without_changing_index() {
    let root =
        std::env::temp_dir().join(format!("desktop-selected-diff-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root).unwrap();
    assert!(
        std::process::Command::new("git")
            .args(["init", "-q"])
            .arg(&root)
            .status()
            .unwrap()
            .success()
    );
    fs::write(
        root.join("selected"),
        b"selected content\nexcluded content\n",
    )
    .unwrap();
    fs::write(root.join("other"), b"unrelated staged content\n").unwrap();
    assert!(
        std::process::Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["add", "--", "other"])
            .status()
            .unwrap()
            .success()
    );
    let index = fs::read(root.join(".git/index")).unwrap();
    let repo = Repository::open(&root).await.unwrap();
    let review = || {
        repo.selected_commit_preview(
            vec![GitPath::Text("selected".into())],
            vec![],
            vec![],
            None,
            None,
        )
    };
    let first_review = review().await.unwrap();
    let same_review = review().await.unwrap();
    assert_eq!(first_review["basis"], same_review["basis"]);
    assert_eq!(first_review["head"], Value::Null);
    assert_eq!(first_review["review"]["staged_count"], 1);
    assert_eq!(
        first_review["review"]["files"],
        json!([{ "bytes": b"selected".to_vec() }])
    );
    assert_eq!(first_review["review"]["large_files"], json!([]));
    assert_eq!(fs::read(root.join(".git/index")).unwrap(), index);
    let patch = repo
        .selected_worktree_patch(
            vec![GitPath::Text("selected".into())],
            vec![],
            vec![],
            None,
            None,
        )
        .await
        .unwrap();
    let patch = String::from_utf8(patch).unwrap();
    assert!(patch.contains("+selected content"));
    assert!(!patch.contains("unrelated staged content"));
    let preview = repo
        .copilot_commit_diff_detail(GitPath::Text("selected".into()), None)
        .await
        .unwrap();
    let first_line = preview["hunks"][0]["lines"][0]["id"].as_u64().unwrap() as usize;
    let partial_selection = crate::CopilotLineSelection {
        path: GitPath::Text("selected".into()),
        original_path: None,
        basis: preview["basis"].as_str().unwrap().to_owned(),
        lines: vec![first_line],
    };
    let partial_review = repo
        .selected_commit_preview(vec![], vec![], vec![partial_selection.clone()], None, None)
        .await
        .unwrap();
    assert_ne!(first_review["basis"], partial_review["basis"]);
    assert_eq!(
        partial_review,
        repo.selected_commit_preview(
            vec![],
            vec![],
            vec![partial_selection.clone()],
            None,
            None
        )
        .await
        .unwrap()
    );
    assert!(
        repo.selected_commit_preview(
            vec![],
            vec![],
            vec![partial_selection.clone()],
            None,
            Some(&crate::CopilotExpectedHead {
                reference: None,
                sha: Some("a".repeat(40))
            })
        )
        .await
        .is_err()
    );
    let partial = repo
        .selected_worktree_patch(
            vec![],
            vec![],
            vec![crate::CopilotLineSelection {
                path: GitPath::Text("selected".into()),
                original_path: None,
                basis: preview["basis"].as_str().unwrap().to_owned(),
                lines: vec![first_line],
            }],
            None,
            None,
        )
        .await
        .unwrap();
    let partial = String::from_utf8(partial).unwrap();
    assert!(partial.contains("+selected content"));
    assert!(!partial.contains("excluded content"));
    assert_eq!(fs::read(root.join(".git/index")).unwrap(), index);
    fs::write(root.join("selected"), b"changed after review\n").unwrap();
    assert!(
        repo.selected_commit_preview(vec![], vec![], vec![partial_selection], None, None)
            .await
            .is_err()
    );
    assert_ne!(first_review["basis"], review().await.unwrap()["basis"]);
    fs::write(
        root.join("selected"),
        b"selected content\nexcluded content\n",
    )
    .unwrap();
    fs::write(root.join("other"), b"new staged state\n").unwrap();
    assert!(
        std::process::Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["add", "--", "other"])
            .status()
            .unwrap()
            .success()
    );
    assert_ne!(first_review["basis"], review().await.unwrap()["basis"]);
    let after_index_change = review().await.unwrap();
    fs::write(root.join(".git/MERGE_MSG"), b"merge state changed\n").unwrap();
    assert_ne!(
        after_index_change["basis"],
        review().await.unwrap()["basis"]
    );
    assert!(
        repo.selected_commit_preview(vec![], vec![], vec![], None, None)
            .await
            .is_err()
    );
    assert!(
        repo.selected_commit_preview(
            vec![GitPath::Text("../outside".into())],
            vec![],
            vec![],
            None,
            None
        )
        .await
        .is_err()
    );
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn selected_rename_removes_old_path_even_if_it_was_recreated() {
    let root =
        std::env::temp_dir().join(format!("desktop-selected-rename-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root).unwrap();
    let git = |args: &[&str]| {
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    };
    git(&["init", "-q"]);
    git(&["config", "user.name", "Test"]);
    git(&["config", "user.email", "test@example.com"]);
    fs::write(root.join("old"), b"original\n").unwrap();
    git(&["add", "--", "old"]);
    git(&["commit", "-qm", "initial"]);
    git(&["mv", "--", "old", "new"]);
    fs::write(root.join("old"), b"replacement\n").unwrap();
    let index = fs::read(root.join(".git/index")).unwrap();
    let repo = Repository::open(&root).await.unwrap();
    let output = |arguments: &[&str]| {
        let result = std::process::Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(arguments)
            .output()
            .unwrap();
        assert!(result.status.success());
        String::from_utf8(result.stdout).unwrap().trim().to_owned()
    };
    let expected = crate::protocol::CopilotExpectedHead {
        reference: Some(output(&["symbolic-ref", "HEAD"])),
        sha: Some(output(&["rev-parse", "HEAD"])),
    };
    let other_branch = crate::protocol::CopilotExpectedHead {
        reference: Some("refs/heads/other".into()),
        sha: expected.sha.clone(),
    };
    assert!(
        repo.selected_worktree_patch(
            vec![GitPath::Text("new".into())],
            vec![GitPath::Text("old".into())],
            vec![],
            None,
            Some(&other_branch)
        )
        .await
        .is_err()
    );
    let patch = repo
        .selected_worktree_patch(
            vec![GitPath::Text("new".into())],
            vec![GitPath::Text("old".into())],
            vec![],
            None,
            Some(&expected),
        )
        .await
        .unwrap();
    let patch = String::from_utf8(patch).unwrap();
    assert!(patch.contains("rename from old"), "{patch}");
    assert!(patch.contains("rename to new"), "{patch}");
    assert!(!patch.contains("replacement"), "{patch}");
    let review = repo
        .selected_commit_preview(
            vec![GitPath::Text("new".into())],
            vec![GitPath::Text("old".into())],
            vec![],
            None,
            Some(&expected),
        )
        .await
        .unwrap();
    assert_eq!(review["review"]["staged_count"], 2);
    assert_eq!(
        review["review"]["files"],
        json!([{ "bytes": b"new".to_vec() }, { "bytes": b"old".to_vec() }])
    );
    let both = repo
        .selected_worktree_patch(
            vec![GitPath::Text("new".into()), GitPath::Text("old".into())],
            vec![GitPath::Text("old".into())],
            vec![],
            None,
            None,
        )
        .await
        .unwrap();
    assert!(String::from_utf8(both).unwrap().contains("+replacement"));
    assert_eq!(fs::read(root.join(".git/index")).unwrap(), index);
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn selected_amend_review_includes_original_commit_files() {
    let root =
        std::env::temp_dir().join(format!("desktop-selected-amend-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root).unwrap();
    let git = |arguments: &[&str]| {
        let result = std::process::Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(arguments)
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        String::from_utf8(result.stdout).unwrap().trim().to_owned()
    };
    git(&["init", "-q"]);
    git(&["config", "user.name", "Test"]);
    git(&["config", "user.email", "test@example.invalid"]);
    fs::write(root.join("existing"), b"base\n").unwrap();
    git(&["add", "--", "existing"]);
    git(&["commit", "-qm", "base"]);
    fs::write(root.join("existing"), b"original commit\n").unwrap();
    git(&["add", "--", "existing"]);
    git(&["commit", "-qm", "original"]);
    let head = git(&["rev-parse", "HEAD"]);
    fs::write(root.join("new"), b"selected\n").unwrap();
    let index = fs::read(root.join(".git/index")).unwrap();
    let repo = Repository::open(&root).await.unwrap();
    let selected = || vec![GitPath::Text("new".into())];
    let ordinary = repo
        .selected_commit_preview(selected(), vec![], vec![], None, None)
        .await
        .unwrap();
    let amended = repo
        .selected_commit_preview(selected(), vec![], vec![], Some(&head), None)
        .await
        .unwrap();
    assert_eq!(
        ordinary["review"]["files"],
        json!([{ "bytes": b"new".to_vec() }])
    );
    assert_eq!(
        amended["review"]["files"],
        json!([{ "bytes": b"existing".to_vec() }, { "bytes": b"new".to_vec() }])
    );
    assert_ne!(ordinary["basis"], amended["basis"]);
    // A shallow boundary is not a root commit even though Git cannot
    // resolve its parent through the revision walker.
    fs::write(root.join(".git/shallow"), format!("{head}\n")).unwrap();
    assert!(
        repo.selected_commit_preview(vec![], vec![], vec![], Some(&head), None)
            .await
            .is_err()
    );
    assert_eq!(fs::read(root.join(".git/index")).unwrap(), index);
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn selected_root_amend_reviews_original_and_selected_files() {
    for format in ["sha1", "sha256"] {
        let root =
            std::env::temp_dir().join(format!("desktop-root-amend-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let init = std::process::Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["init", "-q", &format!("--object-format={format}")])
            .output()
            .unwrap();
        if !init.status.success() && format == "sha256" {
            fs::remove_dir_all(root).unwrap();
            continue;
        }
        assert!(
            init.status.success(),
            "{}",
            String::from_utf8_lossy(&init.stderr)
        );
        let git = |arguments: &[&str]| {
            let result = std::process::Command::new("git")
                .arg("-C")
                .arg(&root)
                .args(arguments)
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "{}",
                String::from_utf8_lossy(&result.stderr)
            );
            String::from_utf8(result.stdout).unwrap().trim().to_owned()
        };
        git(&["config", "user.name", "Test"]);
        git(&["config", "user.email", "test@example.invalid"]);
        fs::write(root.join("original"), b"first commit\n").unwrap();
        git(&["add", "--", "original"]);
        git(&["commit", "-qm", "initial"]);
        let head = git(&["rev-parse", "HEAD"]);
        fs::write(root.join("new"), b"selected\n").unwrap();
        fs::write(root.join("unrelated"), b"already staged\n").unwrap();
        git(&["add", "--", "unrelated"]);
        let index = fs::read(root.join(".git/index")).unwrap();
        let repo = Repository::open(&root).await.unwrap();
        let empty = repo
            .selected_commit_preview(vec![], vec![], vec![], Some(&head), None)
            .await
            .unwrap();
        assert_eq!(
            empty["review"]["files"],
            json!([{ "bytes": b"original".to_vec() }])
        );
        let selected = vec![GitPath::Text("new".into())];
        let reviewed = repo
            .selected_commit_preview(selected.clone(), vec![], vec![], Some(&head), None)
            .await
            .unwrap();
        assert_eq!(
            reviewed["review"]["files"],
            json!([{ "bytes": b"new".to_vec() }, { "bytes": b"original".to_vec() }])
        );
        let patch = repo
            .selected_worktree_patch(selected, vec![], vec![], Some(&head), None)
            .await
            .unwrap();
        let patch = String::from_utf8(patch).unwrap();
        assert!(patch.contains("+first commit\n") && patch.contains("+selected\n"));
        assert!(!patch.contains("already staged"));
        assert_eq!(fs::read(root.join(".git/index")).unwrap(), index);
        assert_eq!(git(&["rev-parse", "HEAD"]), head);
        fs::remove_dir_all(root).unwrap();
    }
}

#[tokio::test]
async fn partial_rename_uses_head_source_and_excludes_unselected_recreated_file() {
    let root =
        std::env::temp_dir().join(format!("desktop-partial-rename-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root).unwrap();
    let git = |args: &[&str]| {
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    };
    git(&["init", "-q"]);
    git(&["config", "user.name", "Test"]);
    git(&["config", "user.email", "test@example.com"]);
    let base = format!("old-first\n{}old-last\n", "context\n".repeat(10));
    fs::write(root.join("old"), &base).unwrap();
    fs::write(root.join("other"), &base).unwrap();
    git(&["add", "--all"]);
    git(&["commit", "-qm", "initial"]);
    git(&["mv", "--", "old", "new"]);
    fs::write(
        root.join("new"),
        format!("new-first\n{}new-last\n", "context\n".repeat(10)),
    )
    .unwrap();
    fs::write(root.join("old"), b"private replacement\n").unwrap();
    let index = fs::read(root.join(".git/index")).unwrap();
    let repo = Repository::open(&root).await.unwrap();
    let destination = || GitPath::Text("new".into());
    let source = || GitPath::Text("old".into());
    let view = repo
        .copilot_commit_diff_detail(destination(), Some(source()))
        .await
        .unwrap();
    let ids: Vec<usize> = view["hunks"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|hunk| hunk["lines"].as_array().unwrap())
        .filter(|line| line["text"] == "old-first" || line["text"] == "new-first")
        .map(|line| line["id"].as_u64().unwrap() as usize)
        .collect();
    assert_eq!(ids.len(), 2);
    let alternate = repo
        .copilot_commit_diff_detail(destination(), Some(GitPath::Text("other".into())))
        .await
        .unwrap();
    assert_ne!(view["basis"], alternate["basis"]);
    let selection = || crate::CopilotLineSelection {
        path: destination(),
        original_path: Some(source()),
        basis: view["basis"].as_str().unwrap().into(),
        lines: ids.clone(),
    };
    let patch = repo
        .selected_worktree_patch(vec![], vec![], vec![selection()], None, None)
        .await
        .unwrap();
    let patch = String::from_utf8(patch).unwrap();
    assert!(patch.contains("+new-first"), "{patch}");
    assert!(!patch.contains("+new-last"), "{patch}");
    assert!(!patch.contains("private replacement"), "{patch}");
    let patch = repo
        .selected_worktree_patch(vec![source()], vec![], vec![selection()], None, None)
        .await
        .unwrap();
    assert!(
        String::from_utf8(patch)
            .unwrap()
            .contains("+private replacement")
    );
    fs::write(root.join("new"), b"changed since preview\n").unwrap();
    assert!(
        repo.selected_worktree_patch(vec![], vec![], vec![selection()], None, None)
            .await
            .is_err()
    );
    assert_eq!(fs::read(root.join(".git/index")).unwrap(), index);
    fs::write(
        root.join("new"),
        format!("new-first\n{}new-last\n", "context\n".repeat(10)),
    )
    .unwrap();
    git(&["reset", "--quiet", "HEAD", "--", "."]);
    let before = fs::read(root.join(".git/index")).unwrap();
    let fresh = repo
        .copilot_commit_diff_detail(destination(), Some(source()))
        .await
        .unwrap();
    let lines: Vec<usize> = fresh["hunks"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|hunk| hunk["lines"].as_array().unwrap())
        .filter(|line| line["text"] == "old-first" || line["text"] == "new-first")
        .map(|line| line["id"].as_u64().unwrap() as usize)
        .collect();
    fs::write(root.join("new"), b"changed after review\n").unwrap();
    assert!(
        repo.select_renamed_diff(
            destination(),
            source(),
            fresh["basis"].as_str().unwrap(),
            lines.clone(),
            false
        )
        .await
        .is_err()
    );
    assert_eq!(fs::read(root.join(".git/index")).unwrap(), before);
    fs::write(
        root.join("new"),
        format!("new-first\n{}new-last\n", "context\n".repeat(10)),
    )
    .unwrap();
    let fresh = repo
        .copilot_commit_diff_detail(destination(), Some(source()))
        .await
        .unwrap();
    assert_eq!(
        repo.select_renamed_diff(
            destination(),
            source(),
            fresh["basis"].as_str().unwrap(),
            lines.clone(),
            false
        )
        .await
        .unwrap()["code"],
        0
    );
    let show = |name: &str| {
        std::process::Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["show", name])
            .output()
            .unwrap()
            .stdout
    };
    let staged = String::from_utf8(show(":new")).unwrap();
    assert!(
        staged.contains("new-first")
            && staged.contains("old-last")
            && !staged.contains("new-last")
    );
    assert!(
        !std::process::Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["cat-file", "-e", ":old"])
            .output()
            .unwrap()
            .status
            .success()
    );
    assert_eq!(show(":other"), base.as_bytes());
    git(&["reset", "--quiet", "HEAD", "--", "."]);
    git(&["add", "--", "old"]);
    let fresh = repo
        .copilot_commit_diff_detail(destination(), Some(source()))
        .await
        .unwrap();
    assert_eq!(
        repo.select_renamed_diff(
            destination(),
            source(),
            fresh["basis"].as_str().unwrap(),
            lines,
            true
        )
        .await
        .unwrap()["code"],
        0
    );
    assert_eq!(show(":old"), b"private replacement\n");
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn preserves_final_newline_changes_in_both_directions() {
    let hunks = parse_hunks(
        b"--- a\n+++ b\n@@ -1,2 +1,2 @@\n a\n-old\n\\ No newline at end of file\n+new\n",
    )
    .unwrap();
    let selected = HashSet::from([1, 2]);
    assert!(hunks[0].lines[1].no_newline);
    assert_eq!(
        select_content(b"a\nold", &hunks, &selected, false).unwrap(),
        b"a\nnew\n"
    );
    assert_eq!(
        select_content(b"a\nold", &hunks, &selected, true).unwrap(),
        b"a\nold"
    );
}

#[test]
fn handles_empty_base_and_zero_length_old_ranges() {
    let hunks =
        parse_hunks(b"@@ -0,0 +1,2 @@\n+first\n+last\n\\ No newline at end of file\n").unwrap();
    assert_eq!(
        select_content(b"", &hunks, &HashSet::from([1]), false).unwrap(),
        b"last"
    );
}
