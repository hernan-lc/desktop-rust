use super::*;
#[test]
fn checkpoint_use_lock_releases_after_process_exit() {
    const CHILD: &str = "DESKTOP_TEST_CHECKPOINT_LOCK_CHILD";
    const ID: &str = "12345678-1234-4234-8234-123456789abc";
    if let Some(base) = std::env::var_os(CHILD) {
        let _lock = CheckpointUse::acquire(Path::new(&base), ID).unwrap();
        #[cfg(unix)]
        std::process::Command::new("sh")
            .args(["-c", "sleep 3"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        // Bypass Rust destructors to simulate an interrupted owner.
        std::process::exit(0);
    }
    let base =
        std::env::temp_dir().join(format!("desktop-checkpoint-lock-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&base).unwrap();
    fs::create_dir(base.join(ID)).unwrap();
    let held = CheckpointUse::acquire(&base, ID).unwrap();
    assert!(CheckpointUse::acquire(&base, ID).is_err());
    drop(held);
    let child = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "commit_checkpoint::tests::checkpoint_use_lock_releases_after_process_exit",
        ])
        .env(CHILD, &base)
        .output()
        .unwrap();
    assert!(
        child.status.success(),
        "{}",
        String::from_utf8_lossy(&child.stderr)
    );
    drop(CheckpointUse::acquire(&base, ID).unwrap());
    let lock = base.join(ID).join(".use.lock");
    fs::write(&lock, b"legacy lock").unwrap();
    assert!(CheckpointUse::acquire(&base, ID).is_err());
    #[cfg(unix)]
    {
        fs::remove_file(&lock).unwrap();
        std::os::unix::fs::symlink(base.join("outside"), &lock).unwrap();
        assert!(CheckpointUse::acquire(&base, ID).is_err());
        assert!(!base.join("outside").exists());
    }
    fs::remove_dir_all(base).unwrap();
}

#[test]
fn commit_output_keeps_a_bounded_utf8_safe_tail() {
    let mut output = vec![b'a'; COMMIT_OUTPUT_TAIL + 4];
    output.extend_from_slice("✓".as_bytes());
    let tail = output_tail(&output);
    assert!(tail.ends_with('✓'));
    assert_eq!(tail.len(), COMMIT_OUTPUT_TAIL);
    assert!(!tail.contains('\u{fffd}'));
}
#[tokio::test]
async fn publication_requires_explicit_consent_for_oversized_blob() {
    let root =
        std::env::temp_dir().join(format!("desktop-commit-large-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root).unwrap();
    let git = |arguments: &[&str]| {
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(arguments)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap().trim().to_owned()
    };
    git(&["init", "-q"]);
    git(&["config", "user.name", "Test"]);
    git(&["config", "user.email", "test@example.invalid"]);
    git(&["config", "commit.gpgsign", "false"]);
    fs::write(root.join("base"), b"initial\n").unwrap();
    git(&["add", "base"]);
    git(&["commit", "-qm", "initial"]);
    let head = git(&["rev-parse", "HEAD"]);
    fs::File::create(root.join("large"))
        .unwrap()
        .set_len(100 * 1024 * 1024 + 1)
        .unwrap();
    let repo = Repository::open(&root).await.unwrap();
    let selection = || vec![GitPath::Text("large".into())];
    let review = repo
        .selected_commit_preview_with_empty(selection(), vec![], vec![], false, None, None)
        .await
        .unwrap();
    assert_eq!(review["review"]["large_files"][0]["tracked_by_lfs"], false);
    let checkpoint = repo
        .prepare_selected_commit(
            selection(),
            vec![],
            vec![],
            false,
            None,
            None,
            review["basis"].as_str().unwrap(),
        )
        .await
        .unwrap();
    let id = checkpoint["id"].as_str().unwrap();
    let error = repo
        .publish_selected_checkpoint(id, "message\n".into(), false, false, false)
        .await
        .unwrap_err();
    assert!(error.to_string().contains("explicit confirmation"));
    assert_eq!(git(&["rev-parse", "HEAD"]), head);
    assert_eq!(
        repo.inspect_commit_checkpoint(id).await.unwrap()["state"],
        "prepared"
    );
    let result = repo
        .publish_selected_checkpoint(id, "message\n".into(), false, false, true)
        .await;
    match result {
        Ok(result) => assert_eq!(result["state"], "complete"),
        Err(error) if error.to_string().contains("does not support") => {}
        Err(error) => panic!("{error:#}"),
    }
    fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn publication_does_not_install_index_when_head_is_locked_after_commit() {
    use std::os::unix::fs::PermissionsExt;
    let root =
        std::env::temp_dir().join(format!("desktop-commit-ref-lock-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root).unwrap();
    let git = |arguments: &[&str]| {
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(arguments)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap().trim().to_owned()
    };
    git(&["init", "-q"]);
    git(&["config", "user.name", "Test"]);
    git(&["config", "user.email", "test@example.invalid"]);
    git(&["config", "commit.gpgsign", "false"]);
    fs::write(root.join("file"), b"initial\n").unwrap();
    git(&["add", "file"]);
    git(&["commit", "-qm", "initial"]);
    let old_head = git(&["rev-parse", "HEAD"]);
    fs::write(root.join("file"), b"staged\n").unwrap();
    git(&["add", "file"]);
    let original_index = fs::read(root.join(".git/index")).unwrap();
    fs::write(root.join("file"), b"reviewed\n").unwrap();
    let repo = Repository::open(&root).await.unwrap();
    let selection = || vec![GitPath::Text("file".into())];
    let preview = repo
        .selected_commit_preview_with_empty(selection(), vec![], vec![], false, None, None)
        .await
        .unwrap();
    let prepared = repo
        .prepare_selected_commit(
            selection(),
            vec![],
            vec![],
            false,
            None,
            None,
            preview["basis"].as_str().unwrap(),
        )
        .await
        .unwrap();
    let id = prepared["id"].as_str().unwrap();
    let hook = root.join(".git/hooks/post-commit");
    fs::write(&hook, "#!/bin/sh\n: > .git/HEAD.lock\n").unwrap();
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o700)).unwrap();
    let failure = repo
        .publish_selected_checkpoint(id, "message\n".into(), false, false, false)
        .await
        .unwrap_err();
    if failure.to_string().contains("does not support") {
        fs::remove_dir_all(root).unwrap();
        return;
    }
    assert!(format!("{failure:#}").contains("locked by another operation"));
    assert_ne!(git(&["rev-parse", "HEAD"]), old_head);
    assert_eq!(fs::read(root.join(".git/index")).unwrap(), original_index);
    assert_eq!(
        fs::read_to_string(
            root.join(".git")
                .join(DIRECTORY)
                .join(id)
                .join("reference-guard/prepared")
        )
        .unwrap()
        .trim(),
        git(&["rev-parse", "HEAD"])
    );
    let inspection = repo.inspect_commit_checkpoint(id).await.unwrap();
    assert_eq!(inspection["state"], "publishing");
    assert_eq!(inspection["prepared_oid"], git(&["rev-parse", "HEAD"]));
    let receipt = root
        .join(".git")
        .join(DIRECTORY)
        .join(id)
        .join("reference-guard/prepared");
    let bytes = fs::read(&receipt).unwrap();
    fs::remove_file(&receipt).unwrap();
    std::os::unix::fs::symlink(root.join("file"), &receipt).unwrap();
    assert!(repo.inspect_commit_checkpoint(id).await.is_err());
    fs::remove_file(&receipt).unwrap();
    fs::write(&receipt, &bytes).unwrap();
    fs::remove_file(root.join(".git/HEAD.lock")).unwrap();
    fs::write(&receipt, format!("{old_head}\n")).unwrap();
    assert!(repo.recover_published_commit_checkpoint(id).await.is_err());
    assert_eq!(fs::read(root.join(".git/index")).unwrap(), original_index);
    fs::write(&receipt, &bytes).unwrap();
    let private_index = receipt
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join("index.commit");
    let private_bytes = fs::read(&private_index).unwrap();
    fs::write(&private_index, &original_index).unwrap();
    assert!(repo.recover_published_commit_checkpoint(id).await.is_err());
    assert_eq!(fs::read(root.join(".git/index")).unwrap(), original_index);
    fs::write(&private_index, &private_bytes).unwrap();
    let private_lock = private_index.with_extension("commit.lock");
    fs::write(&private_lock, b"other process").unwrap();
    assert!(repo.recover_published_commit_checkpoint(id).await.is_err());
    fs::remove_file(private_lock).unwrap();
    let recovered = repo.recover_published_commit_checkpoint(id).await.unwrap();
    assert_eq!(recovered["state"], "complete");
    assert_eq!(git(&["show", ":file"]), "reviewed");
    assert_eq!(git(&["show", "HEAD:file"]), "reviewed");
    fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn private_publication_journals_failures_and_installs_reviewed_index() {
    use std::os::unix::fs::PermissionsExt;
    let root =
        std::env::temp_dir().join(format!("desktop-commit-publish-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root).unwrap();
    let git = |arguments: &[&str]| {
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(arguments)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap().trim().to_owned()
    };
    git(&["init", "-q"]);
    git(&["config", "user.name", "Test"]);
    git(&["config", "user.email", "test@example.invalid"]);
    git(&["config", "commit.gpgsign", "false"]);
    fs::write(root.join("file"), b"initial\n").unwrap();
    git(&["add", "file"]);
    git(&["commit", "-qm", "initial"]);
    let head = git(&["rev-parse", "HEAD"]);
    fs::write(root.join("file"), b"original staged\n").unwrap();
    git(&["add", "file"]);
    let original_index = fs::read(root.join(".git/index")).unwrap();
    fs::write(root.join("file"), b"reviewed\n").unwrap();
    let repo = Repository::open(&root).await.unwrap();
    let selection = || vec![GitPath::Text("file".into())];
    let preview = repo
        .selected_commit_preview_with_empty(selection(), vec![], vec![], false, None, None)
        .await
        .unwrap();
    let first = repo
        .prepare_selected_commit(
            selection(),
            vec![],
            vec![],
            false,
            None,
            None,
            preview["basis"].as_str().unwrap(),
        )
        .await
        .unwrap();
    let first_id = first["id"].as_str().unwrap();
    let hook = root.join(".git/hooks/pre-commit");
    fs::write(
        &hook,
        "#!/bin/sh\nprintf 'unreviewed\\n' > file\ngit add -- file\n",
    )
    .unwrap();
    fs::set_permissions(&hook, fs::Permissions::from_mode(0o700)).unwrap();
    let failure = repo
        .publish_selected_checkpoint(first_id, "message\n".into(), false, false, false)
        .await
        .unwrap_err();
    if failure.to_string().contains("does not support") {
        fs::remove_dir_all(root).unwrap();
        return;
    }
    assert!(
        failure.to_string().contains("requires inspection"),
        "{failure:#}"
    );
    assert!(
        failure
            .to_string()
            .contains("Commit tree differs from review")
    );
    assert_eq!(git(&["rev-parse", "HEAD"]), head);
    assert_eq!(fs::read(root.join(".git/index")).unwrap(), original_index);
    assert_eq!(
        repo.inspect_commit_checkpoint(first_id).await.unwrap()["state"],
        "publishing"
    );
    assert!(
        repo.recover_published_commit_checkpoint(first_id)
            .await
            .is_err()
    );
    assert_eq!(fs::read(root.join(".git/index")).unwrap(), original_index);
    assert!(repo.forget_commit_checkpoint(first_id).await.is_err());
    assert!(repo.revalidate_commit_checkpoint(first_id).await.is_err());

    let branch = git(&["symbolic-ref", "HEAD"]);
    git(&["symbolic-ref", "HEAD", "refs/heads/other"]);
    assert!(
        repo.close_unchanged_commit_checkpoint(first_id)
            .await
            .is_err()
    );
    git(&["symbolic-ref", "HEAD", &branch]);
    git(&["add", "file"]);
    let changed_index = fs::read(root.join(".git/index")).unwrap();
    assert_ne!(changed_index, original_index);
    assert!(
        repo.close_unchanged_commit_checkpoint(first_id)
            .await
            .is_err()
    );
    assert_eq!(fs::read(root.join(".git/index")).unwrap(), changed_index);
    fs::write(root.join(".git/index"), &original_index).unwrap();
    let closed = repo
        .close_unchanged_commit_checkpoint(first_id)
        .await
        .unwrap();
    assert_eq!(closed["state"], "closed");
    assert_eq!(fs::read(root.join(".git/index")).unwrap(), original_index);
    assert_eq!(git(&["rev-parse", "HEAD"]), head);
    assert!(repo.forget_commit_checkpoint(first_id).await.is_err());
    assert!(
        root.join(".git")
            .join(DIRECTORY)
            .join(first_id)
            .join("index.before")
            .exists()
    );

    fs::remove_file(hook).unwrap();
    fs::write(root.join("file"), b"reviewed\n").unwrap();
    let preview = repo
        .selected_commit_preview_with_empty(selection(), vec![], vec![], false, None, None)
        .await
        .unwrap();
    let second = repo
        .prepare_selected_commit(
            selection(),
            vec![],
            vec![],
            false,
            None,
            None,
            preview["basis"].as_str().unwrap(),
        )
        .await
        .unwrap();
    let id = second["id"].as_str().unwrap();
    let result = repo
        .publish_selected_checkpoint(id, "message\n".into(), false, false, false)
        .await
        .unwrap();
    assert_eq!(result["state"], "complete");
    assert_eq!(git(&["rev-parse", "HEAD"]), result["oid"].as_str().unwrap());
    assert_eq!(git(&["show", "HEAD:file"]), "reviewed");
    assert_eq!(git(&["show", ":file"]), "reviewed");
    assert_eq!(
        fs::read(
            root.join(".git")
                .join(DIRECTORY)
                .join(id)
                .join("index.before")
        )
        .unwrap(),
        original_index
    );
    assert_eq!(
        repo.inspect_commit_checkpoint(id).await.unwrap()["state"],
        "complete"
    );
    assert!(repo.forget_commit_checkpoint(id).await.is_err());
    let base = root.join(".git").join(DIRECTORY);
    let mut record = read_checkpoint(&base, id, &repo.id()).unwrap();
    record.state = "published".into();
    write_checkpoint(&base, &record).unwrap();
    let branch = git(&["symbolic-ref", "HEAD"]);
    git(&["symbolic-ref", "HEAD", "refs/heads/other"]);
    let index_before_ref_change = fs::read(root.join(".git/index")).unwrap();
    assert!(repo.recover_published_commit_checkpoint(id).await.is_err());
    assert_eq!(
        fs::read(root.join(".git/index")).unwrap(),
        index_before_ref_change
    );
    git(&["symbolic-ref", "HEAD", &branch]);
    fs::write(root.join("file"), b"later staged change\n").unwrap();
    git(&["add", "file"]);
    let later = fs::read(root.join(".git/index")).unwrap();
    assert!(repo.recover_published_commit_checkpoint(id).await.is_err());
    assert_eq!(fs::read(root.join(".git/index")).unwrap(), later);
    fs::write(root.join(".git/index"), &original_index).unwrap();
    let private = base.join(id).join("index.commit");
    let final_index = fs::read(&private).unwrap();
    fs::write(&private, b"tampered").unwrap();
    assert!(repo.recover_published_commit_checkpoint(id).await.is_err());
    assert_eq!(fs::read(root.join(".git/index")).unwrap(), original_index);
    fs::write(&private, &final_index).unwrap();
    let recovered = repo.recover_published_commit_checkpoint(id).await.unwrap();
    assert_eq!(recovered["state"], "complete");
    assert_eq!(fs::read(root.join(".git/index")).unwrap(), final_index);
    record.state = "published".into();
    write_checkpoint(&base, &record).unwrap();
    assert_eq!(
        repo.recover_published_commit_checkpoint(id).await.unwrap()["state"],
        "complete"
    );
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn checkpoint_records_all_merge_parents_for_amend() {
    let root =
        std::env::temp_dir().join(format!("desktop-commit-merge-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root).unwrap();
    let git = |arguments: &[&str]| {
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(arguments)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap().trim().to_owned()
    };
    git(&["init", "-q"]);
    git(&["config", "user.name", "Test"]);
    git(&["config", "user.email", "test@example.invalid"]);
    fs::write(root.join("file"), b"initial\n").unwrap();
    git(&["add", "file"]);
    git(&["commit", "-qm", "initial"]);
    let first = git(&["rev-parse", "HEAD"]);
    let tree = git(&["write-tree"]);
    let second = git(&["commit-tree", &tree, "-p", &first, "-m", "second"]);
    let merge = git(&[
        "commit-tree",
        &tree,
        "-p",
        &first,
        "-p",
        &second,
        "-m",
        "merge",
    ]);
    git(&["update-ref", "HEAD", &merge, &first]);
    fs::write(root.join("file"), b"amended\n").unwrap();
    let repo = Repository::open(&root).await.unwrap();
    let selection = || vec![GitPath::Text("file".into())];
    let preview = repo
        .selected_commit_preview_with_empty(
            selection(),
            vec![],
            vec![],
            false,
            Some(&merge),
            None,
        )
        .await
        .unwrap();
    let prepared = repo
        .prepare_selected_commit(
            selection(),
            vec![],
            vec![],
            false,
            Some(&merge),
            None,
            preview["basis"].as_str().unwrap(),
        )
        .await
        .unwrap();
    let id = prepared["id"].as_str().unwrap();
    let record = read_checkpoint(&root.join(".git").join(DIRECTORY), id, &repo.id()).unwrap();
    assert_eq!(record.tree.as_deref(), preview["tree"].as_str());
    assert_eq!(record.parents, Some(vec![first, second]));
    assert_eq!(git(&["rev-parse", "HEAD"]), merge);
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn checkpoint_retains_staged_data_without_publishing_and_can_be_forgotten() {
    let root = std::env::temp_dir().join(format!(
        "desktop-commit-checkpoint-{}",
        uuid::Uuid::new_v4()
    ));
    fs::create_dir(&root).unwrap();
    let git = |arguments: &[&str]| {
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(arguments)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap().trim().to_owned()
    };
    git(&["init", "-q"]);
    git(&["config", "user.name", "Test"]);
    git(&["config", "user.email", "test@example.invalid"]);
    fs::write(root.join("file"), b"initial\n").unwrap();
    git(&["add", "file"]);
    git(&["commit", "-qm", "initial"]);
    fs::write(root.join("file"), b"staged only\n").unwrap();
    git(&["add", "file"]);
    let staged_oid = git(&["rev-parse", ":file"]);
    git(&["update-index", "--split-index"]);
    fs::write(root.join("file"), b"selected worktree\n").unwrap();
    let selected_oid = git(&["hash-object", "file"]);
    let original = fs::read(root.join(".git/index")).unwrap();
    let head = git(&["rev-parse", "HEAD"]);
    let repo = Repository::open(&root).await.unwrap();
    let selected = || vec![GitPath::Text("file".into())];
    let preview = repo
        .selected_commit_preview_with_empty(selected(), vec![], vec![], false, None, None)
        .await
        .unwrap();
    let basis = preview["basis"].as_str().unwrap();
    fs::write(root.join("file"), b"changed after review\n").unwrap();
    assert!(
        repo.prepare_selected_commit(selected(), vec![], vec![], false, None, None, basis)
            .await
            .is_err()
    );
    fs::write(root.join("file"), b"selected worktree\n").unwrap();
    let preview = repo
        .selected_commit_preview_with_empty(selected(), vec![], vec![], false, None, None)
        .await
        .unwrap();
    let basis = preview["basis"].as_str().unwrap();
    let result = repo
        .prepare_selected_commit(selected(), vec![], vec![], false, None, None, basis)
        .await
        .unwrap();
    let id = result["id"].as_str().unwrap();
    assert_eq!(result["state"], "prepared");
    assert_eq!(fs::read(root.join(".git/index")).unwrap(), original);
    assert_eq!(git(&["rev-parse", "HEAD"]), head);
    let base = root.join(".git").join(DIRECTORY);
    let record = read_checkpoint(&base, id, &repo.id()).unwrap();
    assert_eq!(record.tree.as_deref(), preview["tree"].as_str());
    assert_eq!(record.parents.as_deref(), Some(&[head.clone()][..]));
    assert!(!record.shared.is_empty());
    assert!(record.objects.iter().any(|object| object.oid == staged_oid));
    assert!(
        record
            .objects
            .iter()
            .any(|object| object.oid == selected_oid)
    );
    assert_eq!(
        fs::read(base.join(id).join("index.before")).unwrap(),
        original
    );
    assert_eq!(
        repo.list_commit_checkpoints().await.unwrap()["checkpoints"][0]["id"],
        id
    );
    let inspection = repo.inspect_commit_checkpoint(id).await.unwrap();
    assert_eq!(inspection["publication_metadata_present"], true);
    for field in [
        "recorded_files_verified",
        "head_matches",
        "branch_matches",
        "index_matches",
        "operation_matches",
    ] {
        assert_eq!(inspection[field], true, "{field}");
    }
    let checked = repo.revalidate_commit_checkpoint(id).await.unwrap();
    assert_eq!(checked["matches"], true);
    assert_eq!(checked["basis"], basis);
    fs::write(root.join("file"), b"changed after checkpoint\n").unwrap();
    assert_eq!(
        repo.revalidate_commit_checkpoint(id).await.unwrap()["matches"],
        false
    );
    fs::write(root.join("file"), b"selected worktree\n").unwrap();
    let manifest_path = base.join(id).join("manifest.json");
    let current_manifest = fs::read(&manifest_path).unwrap();
    let mut changed_parent: Value = serde_json::from_slice(&current_manifest).unwrap();
    changed_parent["parents"][0] = json!("0".repeat(head.len()));
    fs::write(&manifest_path, serde_json::to_vec(&changed_parent).unwrap()).unwrap();
    assert_eq!(
        repo.revalidate_commit_checkpoint(id).await.unwrap()["matches"],
        false
    );
    fs::write(&manifest_path, &current_manifest).unwrap();
    let mut old_manifest: Value = serde_json::from_slice(&current_manifest).unwrap();
    old_manifest.as_object_mut().unwrap().remove("request");
    fs::write(&manifest_path, serde_json::to_vec(&old_manifest).unwrap()).unwrap();
    assert!(repo.inspect_commit_checkpoint(id).await.is_ok());
    assert!(repo.revalidate_commit_checkpoint(id).await.is_err());
    drop(CheckpointUse::acquire(&base, id).unwrap());
    fs::write(&manifest_path, current_manifest).unwrap();
    let live_lock = root.join(".git/index.lock");
    fs::write(&live_lock, b"other git operation").unwrap();
    assert!(repo.revalidate_commit_checkpoint(id).await.is_err());
    drop(CheckpointUse::acquire(&base, id).unwrap());
    fs::remove_file(live_lock).unwrap();
    #[cfg(unix)]
    {
        git(&["config", "core.fsmonitor", "touch checkpoint-fsmonitor-ran"]);
        assert_eq!(
            repo.inspect_commit_checkpoint(id).await.unwrap()["index_coverage_verified"],
            true
        );
        assert!(!root.join("checkpoint-fsmonitor-ran").exists());
        git(&["config", "--unset", "core.fsmonitor"]);
    }
    let saved_blob = base.join(id).join(format!("object-{selected_oid}"));
    let bytes = fs::read(&saved_blob).unwrap();
    fs::write(&saved_blob, b"corrupted").unwrap();
    assert!(repo.inspect_commit_checkpoint(id).await.is_err());
    let manifest_path = base.join(id).join("manifest.json");
    let manifest_bytes = fs::read(&manifest_path).unwrap();
    let mut forged: Value = serde_json::from_slice(&manifest_bytes).unwrap();
    let object = forged["objects"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|entry| entry["oid"] == selected_oid)
        .unwrap();
    object["size"] = json!(b"corrupted".len());
    object["sha256"] = json!(hash(b"corrupted"));
    fs::write(&manifest_path, serde_json::to_vec(&forged).unwrap()).unwrap();
    assert!(repo.inspect_commit_checkpoint(id).await.is_err());
    fs::write(&manifest_path, manifest_bytes).unwrap();
    fs::write(&saved_blob, bytes).unwrap();
    let original_manifest = fs::read(&manifest_path).unwrap();
    let mut incomplete: Value = serde_json::from_slice(&original_manifest).unwrap();
    incomplete["objects"]
        .as_array_mut()
        .unwrap()
        .retain(|entry| entry["oid"] != selected_oid);
    fs::write(&manifest_path, serde_json::to_vec(&incomplete).unwrap()).unwrap();
    assert!(repo.inspect_commit_checkpoint(id).await.is_err());
    fs::write(&manifest_path, original_manifest).unwrap();
    let selected_path = base.join(id).join("index.selected");
    let saved_selected = fs::read(&selected_path).unwrap();
    let original_manifest = fs::read(&manifest_path).unwrap();
    let mut malformed: Value = serde_json::from_slice(&original_manifest).unwrap();
    fs::write(&selected_path, b"not a Git index").unwrap();
    malformed["selected_index"] = json!(hash(b"not a Git index"));
    fs::write(&manifest_path, serde_json::to_vec(&malformed).unwrap()).unwrap();
    assert!(repo.inspect_commit_checkpoint(id).await.is_err());
    fs::write(&selected_path, saved_selected).unwrap();
    fs::write(&manifest_path, original_manifest).unwrap();
    assert!(!fs::read_dir(root.join(".git")).unwrap().any(|entry| {
        entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with("desktop-checkpoint-inspect-")
    }));
    #[cfg(unix)]
    {
        let saved = base.join(id).join("index.selected");
        let bytes = fs::read(&saved).unwrap();
        fs::remove_file(&saved).unwrap();
        std::os::unix::fs::symlink(base.join(id).join("index.before"), &saved).unwrap();
        assert!(repo.inspect_commit_checkpoint(id).await.is_err());
        fs::remove_file(&saved).unwrap();
        fs::write(saved, bytes).unwrap();
    }
    let lock = base.join(id).join(".use.lock");
    fs::write(&lock, b"other operation").unwrap();
    assert!(repo.forget_commit_checkpoint(id).await.is_err());
    assert!(repo.revalidate_commit_checkpoint(id).await.is_err());
    fs::remove_file(lock).unwrap();
    let manifest = base.join(id).join("manifest.json");
    let original_manifest = fs::read(&manifest).unwrap();
    let mut interrupted: Value = serde_json::from_slice(&original_manifest).unwrap();
    interrupted["state"] = json!("invoking");
    fs::write(&manifest, serde_json::to_vec(&interrupted).unwrap()).unwrap();
    assert!(repo.forget_commit_checkpoint(id).await.is_err());
    assert_eq!(
        repo.list_commit_checkpoints().await.unwrap()["checkpoints"][0]["state"],
        "invalid"
    );
    fs::write(&manifest, original_manifest).unwrap();
    // Simulate losing the original index and its otherwise unreachable
    // objects after the checkpoint has become durable.
    git(&["reset", "--hard", "-q", "HEAD"]);
    git(&["prune", "--expire", "now"]);
    assert_eq!(
        repo.inspect_commit_checkpoint(id).await.unwrap()["index_matches"],
        false
    );
    for oid in [&staged_oid, &selected_oid] {
        assert!(
            !std::process::Command::new("git")
                .arg("-C")
                .arg(&root)
                .args(["cat-file", "-e", oid])
                .status()
                .unwrap()
                .success()
        );
    }
    for entry in fs::read_dir(root.join(".git")).unwrap() {
        let path = entry.unwrap().path();
        if path
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("sharedindex.")
        {
            fs::remove_file(path).unwrap();
        }
    }
    let after_prune = repo.inspect_commit_checkpoint(id).await.unwrap();
    assert_eq!(after_prune["index_coverage_verified"], true);
    repo.restore_shared_indexes(&base.join(id), &record.shared)
        .await
        .unwrap();
    repo.restore_index_objects(
        &base.join(id),
        &record.objects,
        &record.lfs,
        &[],
        staged_oid.len(),
        true,
    )
    .await
    .unwrap();
    let mut index_lock = IndexTransaction::begin(&root.join(".git/index")).unwrap();
    index_lock.commit(&original).unwrap();
    assert_eq!(git(&["show", ":file"]), "staged only");
    assert_eq!(
        git(&["cat-file", "blob", &selected_oid]),
        "selected worktree"
    );
    drop(repo);
    let reopened = Repository::open(&root).await.unwrap();
    assert_eq!(
        reopened.list_commit_checkpoints().await.unwrap()["checkpoints"][0]["state"],
        "prepared"
    );
    assert!(reopened.forget_commit_checkpoint("../bad").await.is_err());
    assert_eq!(
        reopened.forget_commit_checkpoint(id).await.unwrap()["forgotten"],
        true
    );
    assert_eq!(
        reopened.list_commit_checkpoints().await.unwrap()["checkpoints"],
        json!([])
    );
    assert_eq!(fs::read(root.join(".git/index")).unwrap(), original);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn index_parser_rejects_truncated_and_invalid_records() {
    assert!(index_entries(b"100644 deadbeef 0\tfile").is_err());
    assert!(index_entries(b"040000 deadbeef 0\tfile\0").is_err());
    assert!(index_entries(b"100644 deadbeef 9\tfile\0").is_err());
    assert_eq!(
        index_entries(b"100644 deadbeef 0\tfile\0").unwrap().len(),
        1
    );
}

#[tokio::test]
async fn checkpoint_handles_an_unborn_empty_index() {
    let root =
        std::env::temp_dir().join(format!("desktop-empty-checkpoint-{}", uuid::Uuid::new_v4()));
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
    let repo = Repository::open(&root).await.unwrap();
    let preview = repo
        .selected_commit_preview_with_empty(vec![], vec![], vec![], true, None, None)
        .await
        .unwrap();
    let basis = preview["basis"].as_str().unwrap();
    let prepared = repo
        .prepare_selected_commit(vec![], vec![], vec![], true, None, None, basis)
        .await
        .unwrap();
    let id = prepared["id"].as_str().unwrap();
    let base = root.join(".git").join(DIRECTORY);
    let record = read_checkpoint(&base, id, &repo.id()).unwrap();
    assert!(record.head.is_none() && record.original_index.is_none());
    assert_eq!(
        repo.inspect_commit_checkpoint(id).await.unwrap()["recorded_files_verified"],
        true
    );
    assert!(!root.join(".git/index").exists());
    assert!(!base.join(id).join("index.before").exists());
    assert!(base.join(id).join("index.selected").exists());
    repo.forget_commit_checkpoint(id).await.unwrap();
    fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn checkpoint_retains_staged_lfs_payloads() {
    let root =
        std::env::temp_dir().join(format!("desktop-checkpoint-lfs-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root).unwrap();
    let git = |arguments: &[&str]| {
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(arguments)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    };
    git(&["init", "-q"]);
    let payload = b"original staged LFS data\n";
    let oid = hash(payload);
    let storage = root.join("storage");
    let media = storage.join("objects");
    let target = media.join(&oid[..2]).join(&oid[2..4]).join(&oid);
    fs::create_dir_all(target.parent().unwrap()).unwrap();
    fs::write(&target, payload).unwrap();
    let alias = format!(
        "!f() {{ printf 'LocalMediaDir=%s\\nLfsStorageDir=%s\\n' '{}' '{}'; }}; f",
        media.display(),
        storage.display()
    );
    git(&["config", "alias.lfs", &alias]);
    let pointer = format!(
        "version https://git-lfs.github.com/spec/v1\noid sha256:{oid}\nsize {}\n",
        payload.len()
    );
    fs::write(root.join("file"), pointer).unwrap();
    git(&["add", "file"]);
    fs::write(root.join("file"), b"selected working file\n").unwrap();
    let original = fs::read(root.join(".git/index")).unwrap();
    let repo = Repository::open(&root).await.unwrap();
    let selected = || vec![GitPath::Text("file".into())];
    let preview = repo
        .selected_commit_preview_with_empty(selected(), vec![], vec![], false, None, None)
        .await
        .unwrap();
    let basis = preview["basis"].as_str().unwrap();
    let prepared = repo
        .prepare_selected_commit(selected(), vec![], vec![], false, None, None, basis)
        .await
        .unwrap();
    let id = prepared["id"].as_str().unwrap();
    let base = root.join(".git").join(DIRECTORY);
    let record = read_checkpoint(&base, id, &repo.id()).unwrap();
    assert_eq!(record.lfs.len(), 1);
    assert_eq!(
        repo.inspect_commit_checkpoint(id).await.unwrap()["lfs_verified"],
        1
    );
    assert_eq!(
        fs::read(base.join(id).join(format!("lfs-{oid}"))).unwrap(),
        payload
    );
    let saved_payload = base.join(id).join(format!("lfs-{oid}"));
    fs::write(&saved_payload, b"tampered payload").unwrap();
    assert!(repo.inspect_commit_checkpoint(id).await.is_err());
    assert_eq!(fs::read(root.join(".git/index")).unwrap(), original);
    repo.forget_commit_checkpoint(id).await.unwrap();
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn checkpoint_inspects_sha256_git_objects() {
    let root = std::env::temp_dir().join(format!(
        "desktop-checkpoint-sha256-{}",
        uuid::Uuid::new_v4()
    ));
    fs::create_dir(&root).unwrap();
    let init = std::process::Command::new("git")
        .arg("-C")
        .arg(&root)
        .args(["init", "-q", "--object-format=sha256"])
        .output()
        .unwrap();
    if !init.status.success() {
        fs::remove_dir_all(root).unwrap();
        return;
    }
    fs::write(root.join("file"), b"sha256 object\n").unwrap();
    let repo = Repository::open(&root).await.unwrap();
    let selected = || vec![GitPath::Text("file".into())];
    let preview = repo
        .selected_commit_preview_with_empty(selected(), vec![], vec![], false, None, None)
        .await
        .unwrap();
    let prepared = repo
        .prepare_selected_commit(
            selected(),
            vec![],
            vec![],
            false,
            None,
            None,
            preview["basis"].as_str().unwrap(),
        )
        .await
        .unwrap();
    let id = prepared["id"].as_str().unwrap();
    assert_eq!(
        repo.inspect_commit_checkpoint(id).await.unwrap()["objects_verified"],
        1
    );
    repo.forget_commit_checkpoint(id).await.unwrap();
    fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn checkpoint_refuses_unretained_sparse_index_trees() {
    let root = std::env::temp_dir().join(format!(
        "desktop-sparse-checkpoint-{}",
        uuid::Uuid::new_v4()
    ));
    fs::create_dir(&root).unwrap();
    let git = |arguments: &[&str]| {
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(arguments)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap()
    };
    git(&["init", "-q"]);
    git(&["config", "user.name", "Test"]);
    git(&["config", "user.email", "test@example.invalid"]);
    fs::create_dir(root.join("included")).unwrap();
    fs::create_dir(root.join("outside")).unwrap();
    fs::write(root.join("included/file"), b"base\n").unwrap();
    fs::write(root.join("outside/file"), b"outside\n").unwrap();
    git(&["add", "."]);
    git(&["commit", "-qm", "initial"]);
    git(&["sparse-checkout", "init", "--cone", "--sparse-index"]);
    git(&["sparse-checkout", "set", "included"]);
    assert!(git(&["ls-files", "--sparse", "--stage"]).contains("040000 "));
    fs::write(root.join("included/file"), b"selected\n").unwrap();
    let index = fs::read(root.join(".git/index")).unwrap();
    let repo = Repository::open(&root).await.unwrap();
    let selected = || vec![GitPath::Text("included/file".into())];
    let preview = repo
        .selected_commit_preview_with_empty(selected(), vec![], vec![], false, None, None)
        .await
        .unwrap();
    let result = repo
        .prepare_selected_commit(
            selected(),
            vec![],
            vec![],
            false,
            None,
            None,
            preview["basis"].as_str().unwrap(),
        )
        .await;
    assert!(
        result
            .unwrap_err()
            .to_string()
            .contains("sparse indexes require expansion")
    );
    assert_eq!(fs::read(root.join(".git/index")).unwrap(), index);
    fs::remove_dir_all(root).unwrap();
}
