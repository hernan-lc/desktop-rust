use super::*;

#[test]
fn reads_blob_prefix_through_wry() {
    std::thread::Builder::new()
        .stack_size(8 * 1024 * 1024)
        .spawn(reads_blob_prefix_through_wry_inner)
        .unwrap()
        .join()
        .unwrap();
}

fn reads_blob_prefix_through_wry_inner() {
    let root = std::env::temp_dir().join(format!("desktop-wry-blob-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    assert!(
        Command::new("git")
            .args(["init", "-q"])
            .arg(&root)
            .status()
            .unwrap()
            .success()
    );
    fs::write(root.join("file"), b"hello\0world").unwrap();
    assert!(
        Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["add", "--", "file"])
            .status()
            .unwrap()
            .success()
    );
    assert!(
        Command::new("git")
            .arg("-C")
            .arg(&root)
            .args([
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.invalid",
                "commit",
                "-qm",
                "initial"
            ])
            .status()
            .unwrap()
            .success()
    );
    let backend = Backend::new(16).unwrap();
    for (key, value) in [
        ("user.name", "Stash Test"),
        ("user.email", "stash@example.invalid"),
    ] {
        assert!(
            Command::new("git")
                .arg("-C")
                .arg(&root)
                .args(["config", key, value])
                .status()
                .unwrap()
                .success()
        );
    }
    let stash = |operation: Value| {
        backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"stash_workflow","repository_path":root,"operation":operation}})]).unwrap())
    };
    fs::write(root.join("file"), b"stashed changes").unwrap();
    assert_eq!(
        stash(json!({"method":"renderer_stash_save","branch":"target"})).unwrap()["created"],
        true
    );
    let saved = stash(json!({"method":"stash_list"})).unwrap();
    assert_eq!(saved["entries"][0]["branch"], "target");
    let changes =
        stash(json!({"method":"renderer_stash_changes","oid":saved["entries"][0]["oid"]})).unwrap();
    assert!(changes.as_str().unwrap().contains("file"));
    let popped = stash(json!({"method":"renderer_stash_pop","oid":saved["entries"][0]["oid"],"index":0,"basis":saved["basis"]})).unwrap();
    assert_eq!(popped["code"], 0);
    assert_eq!(popped["retained"], false);
    assert_eq!(fs::read(root.join("file")).unwrap(), b"stashed changes");
    fs::write(root.join("file"), b"ordinary stash").unwrap();
    assert!(
        Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["stash", "push", "-qm", "ordinary"])
            .status()
            .unwrap()
            .success()
    );
    let ordinary = stash(json!({"method":"stash_list"})).unwrap();
    assert!(stash(json!({"method":"renderer_stash_drop","oid":ordinary["entries"][0]["oid"],"index":0,"basis":ordinary["basis"]})).is_err());
    assert!(
        Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["stash", "drop", "-q"])
            .status()
            .unwrap()
            .success()
    );
    let branch = |operation: Value| {
        backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"branch_creation","repository_path":root,"operation":operation}})]).unwrap())
    };
    let plan = branch(json!({"method":"create_branch_preview","name":"native-created","start_point":"HEAD","checkout":false})).unwrap();
    let created = branch(json!({"method":"create_branch","name":"native-created","start_point":"HEAD","checkout":false,"basis":plan["basis"]})).unwrap();
    assert_eq!(created["created"], true);
    assert_eq!(created["checked_out"], false);
    let current = Command::new("git")
        .arg("-C")
        .arg(&root)
        .args(["symbolic-ref", "HEAD"])
        .output()
        .unwrap();
    let current = std::str::from_utf8(&current.stdout).unwrap().trim();
    let checkout = |operation: Value| {
        backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"branch_checkout","repository_path":root,"operation":operation}})]).unwrap())
    };
    let switch =
        checkout(json!({"method":"checkout_preview","branch":"refs/heads/native-created"}))
            .unwrap();
    assert!(backend.admit_git_info(vec![json!({"operation":{"type":"branch_checkout","repository_path":root,"operation":{"method":"checkout","branch":"refs/heads/native-created"}}})]).is_err());
    assert_eq!(checkout(json!({"method":"checkout","branch":"refs/heads/native-created","basis":switch["basis"]})).unwrap()["checked_out"], true);
    let back = checkout(json!({"method":"checkout_preview","branch":current})).unwrap();
    assert_eq!(
        checkout(json!({"method":"renderer_checkout_direct","branch":current,"basis":back["basis"],"allow_file_protocol":false})).unwrap()
            ["checked_out"],
        true
    );
    let head = Command::new("git")
        .arg("-C")
        .arg(&root)
        .args(["rev-parse", "HEAD"])
        .output()
        .unwrap();
    let head = std::str::from_utf8(&head.stdout).unwrap().trim();
    let detach = checkout(json!({"method":"renderer_detach_preview","commit":head})).unwrap();
    assert_eq!(detach["target"]["detached"], true);
    assert_eq!(
        checkout(json!({"method":"renderer_detach","commit":head,"basis":detach["basis"]}))
            .unwrap()["checked_out"],
        true
    );
    assert!(
        !Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["symbolic-ref", "--quiet", "HEAD"])
            .status()
            .unwrap()
            .success()
    );
    let back = checkout(json!({"method":"checkout_preview","branch":current})).unwrap();
    assert_eq!(
        checkout(
            json!({"method":"renderer_checkout_direct","branch":current,"basis":back["basis"]})
        )
        .unwrap()["checked_out"],
        true
    );
    assert!(
        Command::new("git")
            .arg("-C")
            .arg(&root)
            .args([
                "show-ref",
                "--verify",
                "--quiet",
                "refs/heads/native-created"
            ])
            .status()
            .unwrap()
            .success()
    );
    assert!(backend.admit_git_info(vec![json!({"operation":{"type":"branch_creation","repository_path":root,"operation":{"method":"create_branch","name":"unsafe","checkout":true,"basis":plan["basis"]}}})]).is_err());
    assert!(backend.admit_git_info(vec![json!({"operation":{"type":"branch_creation","repository_path":root,"operation":{"method":"create_branch","name":"unsafe","checkout":false}}})]).is_err());
    assert!(
        Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["branch", "rename-source"])
            .status()
            .unwrap()
            .success()
    );
    let rename = |operation: Value| {
        backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"branch_rename","repository_path":root,"operation":operation}})]).unwrap())
    };
    let rename_plan = rename(json!({"method":"rename_branch_preview","name":"refs/heads/rename-source","new_name":"renamed"})).unwrap();
    assert!(backend.admit_git_info(vec![json!({"operation":{"type":"branch_rename","repository_path":root,"operation":{"method":"rename_branch","name":"rename-source","new_name":"renamed"}}})]).is_err());
    let renamed = rename(json!({"method":"rename_branch","name":"refs/heads/rename-source","new_name":"renamed","basis":rename_plan["basis"]})).unwrap();
    assert_eq!(renamed["receipt"]["phase"], "complete");
    assert!(
        Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["show-ref", "--verify", "--quiet", "refs/heads/renamed"])
            .status()
            .unwrap()
            .success()
    );
    let delete = |operation: Value| {
        backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"branch_deletion","repository_path":root,"operation":operation}})]).unwrap())
    };
    let deletion = delete(json!({"method":"delete_branch_preview","name":"refs/heads/native-created","to_checkout":null,"upstream":null})).unwrap();
    assert_eq!(deletion["current"], false);
    assert!(backend.admit_git_info(vec![json!({"operation":{"type":"branch_deletion","repository_path":root,"operation":{"method":"delete_branch","name":"native-created","to_checkout":null,"upstream":null,"basis":deletion["basis"]}}})]).is_err());
    let deleted = delete(json!({"method":"delete_branch","name":"refs/heads/native-created","to_checkout":null,"upstream":null,"ref_only":true,"force":true,"basis":deletion["basis"]})).unwrap();
    assert_eq!(deleted["code"], 0);
    assert!(
        Command::new("git")
            .arg("-C")
            .arg(&root)
            .args([
                "show-ref",
                "--verify",
                "--quiet",
                deleted["backup_ref"].as_str().unwrap()
            ])
            .status()
            .unwrap()
            .success()
    );
    let stale =
        branch(json!({"method":"create_branch_preview","name":"stale","checkout":false})).unwrap();
    assert!(
        Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["branch", "other"])
            .status()
            .unwrap()
            .success()
    );
    assert!(
        branch(
            json!({"method":"create_branch","name":"stale","checkout":false,"basis":stale["basis"]})
        )
        .is_err()
    );
    assert!(
        !Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["show-ref", "--verify", "--quiet", "refs/heads/stale"])
            .status()
            .unwrap()
            .success()
    );
    fs::write(root.join("file"), b"changed").unwrap();
    assert!(
        Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["add", "--", "file"])
            .status()
            .unwrap()
            .success()
    );
    let reset = backend.admit_git_info(vec![json!({"operation":{"type":"reset_index","repository_path":root,"operation":{"method":"renderer_reset_index","paths":["file"]}}})]).unwrap();
    assert_eq!(backend.read(reset).unwrap()["code"], 0);
    assert_eq!(fs::read(root.join("file")).unwrap(), b"changed");
    let update_index = backend.admit_git_info(vec![json!({"operation":{"type":"update_index","repository_path":root,"operation":{"method":"renderer_update_index","paths":["file"],"force_remove":false}}})]).unwrap();
    assert_eq!(backend.read(update_index).unwrap()["code"], 0);
    assert_eq!(
        Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["show", ":file"])
            .output()
            .unwrap()
            .stdout,
        b"changed"
    );
    assert!(backend.admit_git_info(vec![json!({"operation":{"type":"update_index","repository_path":root,"operation":{"method":"stage","paths":["file"]}}})]).is_err());
    let unstage = backend.admit_git_info(vec![json!({"operation":{"type":"reset_index","repository_path":root,"operation":{"method":"renderer_unstage_all"}}})]).unwrap();
    assert_eq!(backend.read(unstage).unwrap()["code"], 0);
    let checkout = backend.admit_git_info(vec![json!({"operation":{"type":"checkout_index","repository_path":root,"operation":{"method":"renderer_checkout_index","paths":["file"]}}})]).unwrap();
    assert_eq!(backend.read(checkout).unwrap()["code"], 0);
    assert_eq!(fs::read(root.join("file")).unwrap(), b"hello\0world");
    fs::remove_file(root.join("file")).unwrap();
    let checkout_head = backend.admit_git_info(vec![json!({"operation":{"type":"checkout_index","repository_path":root,"operation":{"method":"renderer_checkout_head_paths","paths":["file"]}}})]).unwrap();
    assert_eq!(backend.read(checkout_head).unwrap()["code"], 0);
    assert_eq!(fs::read(root.join("file")).unwrap(), b"hello\0world");
    let remove = backend.admit_git_info(vec![json!({"operation":{"type":"reset_index","repository_path":root,"operation":{"method":"renderer_remove_index_all"}}})]).unwrap();
    assert_eq!(backend.read(remove).unwrap()["code"], 0);
    assert!(
        Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["ls-files"])
            .output()
            .unwrap()
            .stdout
            .is_empty()
    );
    assert_eq!(fs::read(root.join("file")).unwrap(), b"hello\0world");
    assert!(
        Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["add", "--", "file"])
            .status()
            .unwrap()
            .success()
    );
    assert!(backend.admit_git_info(vec![json!({"operation":{"type":"checkout_index","repository_path":root,"operation":{"method":"stage","paths":["file"]}}})]).is_err());
    let head = Command::new("git")
        .arg("-C")
        .arg(&root)
        .args(["rev-parse", "HEAD"])
        .output()
        .unwrap();
    let head = String::from_utf8(head.stdout).unwrap().trim().to_owned();
    assert_eq!(backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"submodule_status","repository_path":root,"operation":{"method":"renderer_submodule_status"}}})]).unwrap()).unwrap(), "");
    assert!(backend.admit_git_info(vec![json!({"operation":{"type":"submodule_status","repository_path":root,"operation":{"method":"stage","paths":["file"]}}})]).is_err());
    let reset = backend.admit_git_info(vec![json!({"operation":{"type":"reset_submodules","repository_path":root,"operation":{"method":"renderer_reset_submodules","paths":["../outside"]}}})]).unwrap();
    assert!(backend.read(reset).is_err());
    assert!(backend.admit_git_info(vec![json!({"operation":{"type":"reset_submodules","repository_path":root,"operation":{"method":"stage","paths":["file"]}}})]).is_err());
    let update = backend.admit_git_info(vec![json!({"operation":{"type":"update_submodules","repository_path":root,"operation":{"method":"renderer_update_submodules","allow_file_protocol":false}}})]).unwrap();
    assert_eq!(backend.read(update).unwrap()["code"], 0);
    assert!(backend.admit_git_info(vec![json!({"operation":{"type":"update_submodules","repository_path":root,"operation":{"method":"stage","paths":["file"]}}})]).is_err());
    for setting in [
        "user.name=Wry Test",
        "user.email=wry@example.invalid",
        "tag.gpgSign=false",
    ] {
        assert!(
            Command::new("git")
                .arg("-C")
                .arg(&root)
                .args([
                    "config",
                    setting.split_once('=').unwrap().0,
                    setting.split_once('=').unwrap().1
                ])
                .status()
                .unwrap()
                .success()
        );
    }
    let tag = |operation: Value| {
        backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"tag_mutation","repository_path":root,"operation":operation}})]).unwrap())
    };
    assert_eq!(
        tag(json!({"method":"tag_create_annotated","name":"typed-tag","target":"HEAD"})).unwrap()["code"],
        0
    );
    assert_eq!(
        Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["cat-file", "-t", "refs/tags/typed-tag"])
            .output()
            .unwrap()
            .stdout,
        b"tag\n"
    );
    assert_eq!(
        tag(json!({"method":"tag_delete","name":"typed-tag"})).unwrap()["code"],
        0
    );
    assert!(backend.admit_git_info(vec![json!({"operation":{"type":"tag_mutation","repository_path":root,"operation":{"method":"stage","paths":["file"]}}})]).is_err());
    let base = |first: &str, second: &str| {
        backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"merge_base","repository_path":root,"operation":{"method":"merge_base","first":first,"second":second}}})]).unwrap())
    };
    assert_eq!(base("HEAD", "HEAD").unwrap(), json!(head));
    assert_eq!(base("missing", "HEAD").unwrap(), Value::Null);
    assert!(backend.admit_git_info(vec![json!({"operation":{"type":"merge_base","repository_path":root,"operation":{"method":"stage","paths":["file"]}}})]).is_err());
    let preview = backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"merge_tree_preview","repository_path":root,"operation":{"method":"merge_tree_preview","ours":head,"theirs":head}}})]).unwrap()).unwrap();
    assert_eq!(preview, json!({"kind":"clean"}));
    assert!(backend.admit_git_info(vec![json!({"operation":{"type":"merge_tree_preview","repository_path":root,"operation":{"method":"stage","paths":["file"]}}})]).is_err());
    let blob = |revision: &str, path: &str| {
        backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"reviewed_discard","repository_path":root,"operation":{"method":"renderer_blob_prefix","revision":revision,"path":path,"length":5}}})]).unwrap())
    };
    assert_eq!(blob("HEAD", "file").unwrap(), json!("aGVsbG8="));
    assert_eq!(blob("HEAD", "missing").unwrap(), Value::Null);
    assert!(blob("missing", "file").is_err());
    let snapshot = backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"reviewed_discard","repository_path":root,"operation":{"method":"renderer_blob_snapshot","revision":"HEAD","path":"file"}}})]).unwrap()).unwrap();
    assert_eq!(snapshot["kind"], "snapshot");
    assert_eq!(snapshot["size"], 11);
    let chunk = backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"reviewed_discard","repository_path":root,"operation":{"method":"renderer_compare_diff_chunk","snapshot_id":snapshot["id"],"offset":0,"length":11}}})]).unwrap()).unwrap();
    assert_eq!(chunk["data"], "aGVsbG8Ad29ybGQ=");
    let release = backend.admit_git_info(vec![json!({"operation":{"type":"release_comparison_snapshot","snapshot_id":snapshot["id"]}})]).unwrap();
    assert_eq!(backend.read(release).unwrap()["released"], true);
    let chunk = |offset: u64, expected: Option<&str>| {
        backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"reviewed_discard","repository_path":root,"operation":{"method":"renderer_blob_chunk","revision":"HEAD","path":"file","offset":offset,"length":5,"expected_oid":expected}}})]).unwrap())
    };
    let first = chunk(0, None).unwrap();
    assert_eq!(first["data"], "aGVsbG8=");
    assert_eq!(first["size"], 11);
    let oid = first["oid"].as_str().unwrap();
    assert_eq!(chunk(5, Some(oid)).unwrap()["data"], "AHdvcmw=");
    assert!(chunk(5, Some(&"0".repeat(40))).is_err());
    let recent = backend
        .read_args(vec![
            json!({"repository_path":root,"method":"renderer_recent_branches"}),
        ])
        .unwrap();
    let trailer = |operation: serde_json::Value| {
        backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"interpret_trailers","repository_path":root,"operation":operation}})]).unwrap())
    };
    assert_eq!(trailer(json!({"method":"interpret_trailers","message":"Summary\n","parse":false,"unfold":false,"trailers":[{"token":"Reviewed-by","value":"Test"}]})).unwrap(), "Summary\n\nReviewed-by: Test\n");
    assert!(backend.admit_git_info(vec![json!({"operation":{"type":"interpret_trailers","repository_path":root,"operation":{"method":"status"}}})]).is_err());
    let resources = backend
        .read_args(vec![
            json!({"repository_path":root,"method":"protected_resources"}),
        ])
        .unwrap();
    assert!(resources["paths"].as_array().is_some_and(|paths| {
        paths
            .iter()
            .any(|path| path.as_str() == root.join(".git").to_str())
    }));
    assert!(
        backend
            .read_args(vec![
                json!({"repository_path":"relative","method":"protected_resources"})
            ])
            .is_err()
    );
    assert!(
        recent
            .as_str()
            .is_some_and(|value| value.contains("initial"))
    );
    assert!(
        std::process::Command::new("git")
            .current_dir(&root)
            .args(["checkout", "-qb", "recent-checkout"])
            .status()
            .unwrap()
            .success()
    );
    let checkouts = backend.read_args(vec![json!({"repository_path":root,"method":"renderer_branch_checkouts","after_date":"2000-01-01T00:00:00.000Z"})]).unwrap();
    assert!(
        checkouts
            .as_str()
            .is_some_and(|value| value.contains("to recent-checkout"))
    );
    assert!(backend.read_args(vec![json!({"repository_path":root,"method":"renderer_branch_checkouts","after_date":"--all"})]).is_err());
    assert!(backend.read_args(vec![json!({"repository_path":root,"method":"renderer_recent_branches","after_date":"2000-01-01T00:00:00.000Z"})]).is_err());
    let history = backend.read_args(vec![json!({"repository_path":root,"method":"renderer_history","commitish":"HEAD","limit":1,"skip":0,"first_parent":true,"exclude_remotes":false})]).unwrap();
    assert!(history.as_str().is_some_and(|value| !value.is_empty()));
    assert_eq!(
        backend
            .read_args(vec![
                json!({"repository_path":root,"method":"renderer_tag_refs"})
            ])
            .unwrap(),
        ""
    );
    let changes = backend
        .read_args(vec![
            json!({"repository_path":root,"method":"renderer_commit_changes","commitish":"HEAD"}),
        ])
        .unwrap();
    assert!(changes.as_str().is_some_and(|value| value.contains("file")));
    let diff = backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"reviewed_discard","repository_path":root,"operation":{"method":"renderer_commit_diff","revision":"HEAD","path":"file","old_path":null,"hide_whitespace":false}}})]).unwrap()).unwrap();
    assert!(diff.as_str().is_some_and(|value| !value.is_empty()));
    assert!(backend.read_args(vec![json!({"repository_path":root,"method":"renderer_commit_changes","commitish":"missing"})]).is_err());
    assert_eq!(
        backend
            .read_args(vec![
                json!({"repository_path":root,"method":"renderer_history","commitish":"missing"})
            ])
            .unwrap(),
        Value::Null
    );
    assert!(
        backend
            .read_args(vec![
                json!({"repository_path":root,"method":"renderer_recent_branches","limit":1})
            ])
            .is_err()
    );
    assert_eq!(
        backend
            .read_args(vec![
                json!({"repository_path":root,"method":"renderer_stash_log"})
            ])
            .unwrap(),
        Value::Null
    );
    fs::write(root.join("selected"), b"selected content\n").unwrap();
    let original_index = fs::read(root.join(".git/index")).unwrap();
    let operation = json!({"method":"selected_commit_preview","paths":["selected"],"remove_paths":[],"partial_selections":[],"amend_head":null,"expected_head":null});
    let preview = || {
        backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"selected_commit_preview","repository_path":root,"operation":operation}})]).unwrap())
    };
    let first = preview().unwrap();
    let empty_operation = json!({"method":"selected_commit_preview","paths":[],"remove_paths":[],"partial_selections":[],"allow_empty":true,"amend_head":null,"expected_head":null});
    let empty_review = backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"selected_commit_preview","repository_path":root,"operation":empty_operation}})]).unwrap()).unwrap();
    assert_eq!(empty_review["review"]["staged_count"], 0);
    let verify = backend.admit_git_info(vec![json!({"operation":{"type":"selected_commit_preview","repository_path":root,"operation":{"method":"verify_selected_index","tree":empty_review["tree"],"head":empty_review["head"],"branch":empty_review["branch"]}}})]).unwrap();
    assert_eq!(backend.read(verify).unwrap()["matches"], true);
    assert_eq!(first, preview().unwrap());
    assert_eq!(first["review"]["staged_count"], 1);
    assert_eq!(
        first["review"]["files"],
        json!([{ "bytes": b"selected".to_vec() }])
    );
    assert!(
        first["basis"]
            .as_str()
            .is_some_and(|basis| basis.len() == 64)
    );
    assert_eq!(fs::read(root.join(".git/index")).unwrap(), original_index);
    let prepare = json!({"method":"prepare_selected_commit","paths":["selected"],"remove_paths":[],"partial_selections":[],"allow_empty":false,"amend_head":null,"expected_head":null,"basis":first["basis"]});
    let checkpoint = |operation: Value| {
        backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"commit_checkpoint","repository_path":root,"operation":operation}})]).unwrap())
    };
    let prepared = checkpoint(prepare).unwrap();
    let id = prepared["id"].as_str().unwrap();
    assert_eq!(
        checkpoint(json!({"method":"list_commit_checkpoints"})).unwrap()["checkpoints"][0]["id"],
        id
    );
    let inspection =
        checkpoint(json!({"method":"inspect_commit_checkpoint","checkpoint_id":id})).unwrap();
    assert_eq!(inspection["recorded_files_verified"], true);
    assert_eq!(inspection["index_matches"], true);
    assert!(
        checkpoint(json!({"method":"recover_published_commit_checkpoint","checkpoint_id":id}))
            .is_err()
    );
    assert!(
        checkpoint(json!({"method":"close_unchanged_commit_checkpoint","checkpoint_id":id}))
            .is_err()
    );
    assert_eq!(
        checkpoint(json!({"method":"revalidate_commit_checkpoint","checkpoint_id":id})).unwrap()["matches"],
        true
    );
    fs::write(root.join("selected"), b"changed after checkpoint\n").unwrap();
    assert_eq!(
        checkpoint(json!({"method":"revalidate_commit_checkpoint","checkpoint_id":id})).unwrap()["matches"],
        false
    );
    assert_eq!(
        checkpoint(json!({"method":"forget_commit_checkpoint","checkpoint_id":id})).unwrap()["forgotten"],
        true
    );
    assert_eq!(fs::read(root.join(".git/index")).unwrap(), original_index);
    assert!(backend.admit_git_info(vec![json!({"operation":{"type":"commit_checkpoint","repository_path":root,"operation":{"method":"stage","paths":["selected"]}}})]).is_err());
    assert!(backend.admit_git_info(vec![json!({"operation":{"type":"selected_commit_preview","repository_path":root,"operation":{"method":"stage","paths":["selected"]}}})]).is_err());
    let delete = backend.admit_git_info(vec![json!({"operation":{"type":"delete_initial_head","repository_path":root,"operation":{"method":"renderer_delete_initial_head","expected_oid":head}}})]).unwrap();
    assert_eq!(backend.read(delete).unwrap()["code"], 0);
    assert_eq!(fs::read(root.join("file")).unwrap(), b"hello\0world");
    assert!(backend.admit_git_info(vec![json!({"operation":{"type":"delete_initial_head","repository_path":root,"operation":{"method":"stage","paths":["file"]}}})]).is_err());
    for (key, value) in [
        ("user.name", "Test"),
        ("user.email", "test@example.invalid"),
    ] {
        assert!(
            Command::new("git")
                .arg("-C")
                .arg(&root)
                .args(["config", key, value])
                .status()
                .unwrap()
                .success()
        );
    }
    let selected = checkpoint(json!({"method":"prepare_selected_commit","paths":["selected"],"remove_paths":[],"partial_selections":[],"allow_empty":false,"amend_head":null,"expected_head":null,"basis":preview().unwrap()["basis"]})).unwrap();
    let result = checkpoint(
        json!({"method":"publish_selected_commit","checkpoint_id":selected["id"],"message":"reviewed\n","no_verify":false,"sign_off":false,"allow_large_files":false}),
    );
    match result {
        Ok(result) => assert_eq!(result["state"], "complete"),
        Err(error) if error.to_string().contains("does not support") => {}
        Err(error) => panic!("{error:?}"),
    }
    fs::remove_dir_all(root).unwrap();
}
