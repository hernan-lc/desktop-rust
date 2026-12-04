use super::*;

#[test]
fn reads_the_requested_repository_and_rejects_mutations() {
    // Exercise the same executor used by Wry repository requests, including
    // selected-line discard and undo, rather than a custom test thread.
    let executor = crate::bridge::repository_executor(1, 1, 1024).unwrap();
    let (sender, receiver) = std::sync::mpsc::channel();
    let task = crate::io::executor::Task::new(
        0,
        std::time::Instant::now() + std::time::Duration::from_secs(120),
        move |outcome| {
            assert_eq!(outcome, crate::io::executor::Outcome::Run);
            reads_the_requested_repository_and_rejects_mutations_inner();
            sender.send(()).unwrap();
        },
    );
    assert!(executor.submit(task).is_ok());
    receiver
        .recv_timeout(std::time::Duration::from_secs(120))
        .unwrap();
    executor.close();
}

fn reads_the_requested_repository_and_rejects_mutations_inner() {
    let root = std::env::temp_dir().join(format!("desktop-wry-backend-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let first = root.join("first");
    let second = root.join("second");
    for path in [&first, &second] {
        assert!(
            Command::new("git")
                .args(["init", "-q"])
                .arg(path)
                .status()
                .unwrap()
                .success()
        );
    }
    fs::write(first.join("first-only"), "test").unwrap();
    let backend = Backend::new(16).unwrap();
    assert!(
        Command::new("git")
            .arg("-C")
            .arg(&second)
            .args([
                "-c",
                "user.name=Author",
                "-c",
                "user.email=author@example.invalid",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "--allow-empty",
                "-qm",
                "author"
            ])
            .status()
            .unwrap()
            .success()
    );
    let output = Command::new("git")
        .arg("-C")
        .arg(&second)
        .args(["rev-parse", "HEAD"])
        .output()
        .unwrap();
    let oid = String::from_utf8(output.stdout).unwrap().trim().to_owned();
    let authors = backend
        .read_args(vec![
            json!({"repository_path":second,"method":"renderer_authors","revisions":[oid]}),
        ])
        .unwrap();
    assert_eq!(authors["authors"][0]["oid"], oid);
    assert!(
        authors["authors"][0]["identity"]
            .as_str()
            .unwrap()
            .starts_with("Author <author@example.invalid> ")
    );
    assert!(
        backend
            .read_args(vec![
                json!({"repository_path":second,"method":"index_changes","revisions":[oid]})
            ])
            .is_err()
    );
    assert!(
        Command::new("git")
            .arg("-C")
            .arg(&first)
            .args(["add", "--", "first-only"])
            .status()
            .unwrap()
            .success()
    );
    assert_eq!(
        backend
            .read_args(vec![
                json!({"repository_path":first,"method":"index_changes"})
            ])
            .unwrap(),
        json!([{"status":"A","path":{"bytes":b"first-only"}}])
    );
    assert!(
        Command::new("git")
            .arg("-C")
            .arg(&first)
            .args(["rm", "--cached", "-q", "--", "first-only"])
            .status()
            .unwrap()
            .success()
    );
    assert!(
        backend
            .admit(vec![
                json!({"repository_path":first,"method":"index_changes","include_untracked":true})
            ])
            .is_err()
    );
    let reviewed = |operation: Value| {
        backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"reviewed_discard","repository_path":first,"operation":operation}})]).unwrap())
    };
    let renderer =
        reviewed(json!({"method":"renderer_working_diff","path":"first-only","base":"empty"}))
            .unwrap();
    assert!(
        renderer["stdout"]
            .as_str()
            .is_some_and(|value| !value.is_empty())
    );
    assert!(
        reviewed(json!({"method":"renderer_working_diff","path":"../outside","base":"empty"}))
            .is_err()
    );
    let diff =
        reviewed(json!({"method":"diff_detail","path":"first-only","staged":false})).unwrap();
    let stage = reviewed(json!({"method":"select_diff","path":"first-only","staged":false,"basis":diff["basis"],"lines":[diff["hunks"][0]["lines"][0]["id"]]})).unwrap();
    assert_eq!(stage["code"], 0);
    assert_eq!(
        Command::new("git")
            .arg("-C")
            .arg(&first)
            .args(["show", ":first-only"])
            .output()
            .unwrap()
            .stdout,
        b"test"
    );
    assert!(
        Command::new("git")
            .arg("-C")
            .arg(&first)
            .args(["rm", "--cached", "-q", "--", "first-only"])
            .status()
            .unwrap()
            .success()
    );
    let diff =
        reviewed(json!({"method":"diff_detail","path":"first-only","staged":false})).unwrap();
    let selection = json!({"basis":diff["basis"],"lines":[diff["hunks"][0]["lines"][0]["id"]]});
    let preview = reviewed(json!({"method":"discard_preview","path":"first-only","scope":"working_tree","selection":selection})).unwrap();
    let result = reviewed(json!({"method":"discard","path":"first-only","scope":"working_tree","selection":selection,"basis":preview["basis"]})).unwrap();
    let records = reviewed(json!({"method":"list_discards"})).unwrap();
    assert!(
        records
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["id"] == result["undo_id"] && entry["state"] == "applied")
    );
    assert!(!first.join("first-only").exists());
    let manifest_path = first
        .join(".git/desktop-undo")
        .join(result["undo_id"].as_str().unwrap())
        .join("manifest.json");
    let mut manifest: Value = serde_json::from_slice(&fs::read(&manifest_path).unwrap()).unwrap();
    manifest["state"] = json!("prepared");
    fs::write(&manifest_path, serde_json::to_vec(&manifest).unwrap()).unwrap();
    assert!(reviewed(json!({"method":"forget_discard","undo_id":result["undo_id"]})).is_err());
    assert!(manifest_path.exists());
    manifest["state"] = json!("applied");
    fs::write(&manifest_path, serde_json::to_vec(&manifest).unwrap()).unwrap();
    reviewed(json!({"method":"undo_discard","undo_id":result["undo_id"]})).unwrap();
    assert_eq!(
        fs::read_to_string(first.join("first-only")).unwrap(),
        "test"
    );
    fs::write(first.join("batch-extra"), "extra").unwrap();
    let batch = json!(["first-only", "batch-extra"]);
    let batch_preview = reviewed(json!({"method":"discard_batch_preview","paths":batch})).unwrap();
    assert_eq!(batch_preview["files"].as_array().unwrap().len(), 2);
    let batch_result =
        reviewed(json!({"method":"discard_batch","paths":batch,"basis":batch_preview["basis"]}))
            .unwrap();
    assert!(!first.join("first-only").exists());
    assert!(!first.join("batch-extra").exists());
    reviewed(json!({"method":"undo_discard","undo_id":batch_result["undo_id"]})).unwrap();
    assert_eq!(
        fs::read_to_string(first.join("first-only")).unwrap(),
        "test"
    );
    assert_eq!(
        fs::read_to_string(first.join("batch-extra")).unwrap(),
        "extra"
    );
    fs::remove_file(first.join("batch-extra")).unwrap();
    reviewed(json!({"method":"forget_discard","undo_id":batch_result["undo_id"]})).unwrap();
    reviewed(json!({"method":"forget_discard","undo_id":result["undo_id"]})).unwrap();
    assert!(
        reviewed(json!({"method":"list_discards"}))
            .unwrap()
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        fs::read_to_string(first.join("first-only")).unwrap(),
        "test"
    );
    assert!(backend.admit_git_info(vec![json!({"operation":{"type":"reviewed_discard","repository_path":first,"operation":{"method":"stage","paths":["first-only"]}}})]).is_err());
    let destination = root.join("existing folder");
    fs::create_dir(&destination).unwrap();
    fs::write(destination.join("keep.txt"), "keep").unwrap();
    let init = |branch: &str| {
        backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"initialize_repository","repository_path":destination,"default_branch":branch}})]).unwrap())
    };
    assert_eq!(init("trunk").unwrap(), Value::Null);
    assert_eq!(
        fs::read_to_string(destination.join("keep.txt")).unwrap(),
        "keep"
    );
    assert_eq!(
        fs::read_to_string(destination.join(".git/HEAD")).unwrap(),
        "ref: refs/heads/trunk\n"
    );
    assert!(init("other").is_err());
    let symbolic = |reference: &str| {
        backend.read_args(vec![
            json!({"repository_path":destination,"method":"symbolic_ref","reference":reference}),
        ])
    };
    assert_eq!(symbolic("HEAD").unwrap(), "refs/heads/trunk");
    assert_eq!(symbolic("refs/remotes/origin/HEAD").unwrap(), Value::Null);
    assert!(
        Command::new("git")
            .arg("-C")
            .arg(&destination)
            .args([
                "symbolic-ref",
                "refs/remotes/origin/HEAD",
                "refs/remotes/origin/main"
            ])
            .status()
            .unwrap()
            .success()
    );
    assert_eq!(
        symbolic("refs/remotes/origin/HEAD").unwrap(),
        "refs/remotes/origin/main"
    );
    assert!(symbolic("--invalid").is_err());
    assert!(
        backend
            .admit(vec![
                json!({"repository_path":destination,"method":"symbolic_ref"})
            ])
            .is_err()
    );
    assert!(
        backend
            .admit(vec![
                json!({"repository_path":destination,"method":"status","reference":"HEAD"})
            ])
            .is_err()
    );
    let has_remotes = || {
        backend.read_args(vec![
            json!({"repository_path":destination,"method":"safe_fetch_remotes"}),
        ])
    };
    let before_remotes = has_remotes().unwrap();
    assert!(before_remotes.is_array() || before_remotes.is_null());
    assert!(
        Command::new("git")
            .arg("-C")
            .arg(&destination)
            .args([
                "config",
                "--add",
                "remote.desktop-rust-test.url",
                "https://example.invalid/repo.git"
            ])
            .status()
            .unwrap()
            .success()
    );
    let remote_url = |name: &str| {
        backend.read_args(vec![
            json!({"repository_path":destination,"method":"safe_remote_url","remote_name":name}),
        ])
    };
    assert_eq!(
        remote_url("desktop-rust-test").unwrap(),
        json!({"kind":"resolved","url":"https://example.invalid/repo.git"})
    );
    assert_eq!(
        remote_url("missing-remote").unwrap(),
        json!({"kind":"missing"})
    );
    assert!(
        backend
            .admit(vec![
                json!({"repository_path":destination,"method":"safe_remote_url"})
            ])
            .is_err()
    );
    assert!(
        backend
            .admit(vec![
                json!({"repository_path":destination,"method":"status","remote_name":"origin"})
            ])
            .is_err()
    );
    if before_remotes.is_array() {
        assert!(
            has_remotes()
                .unwrap()
                .as_array()
                .unwrap()
                .iter()
                .any(|remote| remote["name"] == "desktop-rust-test"
                    && remote["url"] == "https://example.invalid/repo.git")
        );
    }
    assert!(
        Command::new("git")
            .arg("-C")
            .arg(&destination)
            .args(["config", "--unset-all", "remote.desktop-rust-test.url"])
            .status()
            .unwrap()
            .success()
    );
    assert!(
        Command::new("git")
            .arg("-C")
            .arg(&destination)
            .args([
                "config",
                "--add",
                "remote.desktop-rust-test.url",
                "https://user:synthetic-secret@example.invalid/repo"
            ])
            .status()
            .unwrap()
            .success()
    );
    assert_eq!(
        has_remotes().unwrap(),
        json!([{"name":"desktop-rust-test","url":"https://user:synthetic-secret@example.invalid/repo"}])
    );
    assert_eq!(
        remote_url("desktop-rust-test").unwrap(),
        json!({"kind":"unsupported"})
    );
    assert!(
        Command::new("git")
            .arg("-C")
            .arg(&destination)
            .args(["config", "--unset-all", "remote.desktop-rust-test.url"])
            .status()
            .unwrap()
            .success()
    );
    assert_eq!(has_remotes().unwrap(), before_remotes);
    let manage = |action: Value| {
        backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"manage_remote","repository_path":destination,"action":action}})]).unwrap())
    };
    assert_eq!(
        manage(
            json!({"type":"add","name":"test-rust-mutation","url":"https://example.invalid/one"})
        )
        .unwrap(),
        json!({"kind":"updated"})
    );
    assert!(manage(json!({"type":"add","name":"test-rust-mutation","url":"https://example.invalid/duplicate"})).is_err());
    assert_eq!(manage(json!({"type":"set_url","name":"test-rust-mutation","url":"https://example.invalid/two"})).unwrap(), json!({"kind":"updated"}));
    assert_eq!(manage(json!({"type":"set_url","name":"test-rust-mutation","url":"https://user:synthetic-secret@example.invalid/repo"})).unwrap(), json!({"kind":"updated"}));
    let configured = Command::new("git")
        .arg("-C")
        .arg(&destination)
        .args([
            "config",
            "--local",
            "--get",
            "remote.test-rust-mutation.url",
        ])
        .output()
        .unwrap();
    assert_eq!(
        configured.stdout,
        b"https://user:synthetic-secret@example.invalid/repo\n"
    );
    assert_eq!(
        manage(json!({"type":"remove","name":"test-rust-mutation"})).unwrap(),
        json!({"kind":"updated"})
    );
    assert_eq!(
        manage(json!({"type":"remove","name":"test-rust-mutation"})).unwrap(),
        json!({"kind":"updated"})
    );
    let creation = |path: &Path, kind: &str, contents: &str| {
        backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"write_creation_file","repository_path":path,"kind":kind,"contents":contents}})]).unwrap())
    };
    let gitignore = |action: Value| {
        backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"git_ignore","repository_path":destination,"action":action}})]).unwrap())
    };
    for (key, value) in [("core.autocrlf", "true"), ("core.safecrlf", "false")] {
        assert!(
            Command::new("git")
                .arg("-C")
                .arg(&destination)
                .args(["config", "--local", key, value])
                .status()
                .unwrap()
                .success()
        );
    }
    assert_eq!(gitignore(json!({"type":"read"})).unwrap(), Value::Null);
    gitignore(json!({"type":"save","text":"first\n"})).unwrap();
    gitignore(json!({"type":"append","text":"second\n"})).unwrap();
    assert_eq!(
        gitignore(json!({"type":"read"})).unwrap(),
        json!("first\nsecond\n")
    );
    gitignore(json!({"type":"save","text":""})).unwrap();
    assert_eq!(gitignore(json!({"type":"read"})).unwrap(), Value::Null);
    assert_eq!(
        creation(&destination, "readme", "hello 🦀\n").unwrap(),
        Value::Null
    );
    assert_eq!(
        fs::read_to_string(destination.join("README.md")).unwrap(),
        "hello 🦀\n"
    );
    let created_status = backend.read_args(vec![json!({"repository_path":destination,"method":"status_detailed","include_untracked":true})]).unwrap();
    assert!(
        created_status
            .as_array()
            .unwrap()
            .iter()
            .any(|record| record["path"]["bytes"] == json!(b"README.md"))
    );
    assert_eq!(
        backend
            .read_args(vec![
                json!({"repository_path":destination,"method":"status_context"})
            ])
            .unwrap()["mergeHeadFound"],
        false
    );
    assert_eq!(
        creation(&destination, "git_attributes", "original").unwrap(),
        Value::Null
    );
    assert_eq!(
        creation(&destination, "git_attributes", "replacement").unwrap(),
        Value::Null
    );
    assert_eq!(
        fs::read_to_string(destination.join(".gitattributes")).unwrap(),
        "original"
    );
    fs::create_dir(destination.join("nested")).unwrap();
    assert!(creation(&destination.join("nested"), "readme", "bad").is_err());
    for (key, value) in [
        ("user.name", "Creation Test"),
        ("user.email", "creation@example.invalid"),
        ("author.name", "Creation Test"),
        ("author.email", "creation@example.invalid"),
        ("committer.name", "Creation Test"),
        ("committer.email", "creation@example.invalid"),
    ] {
        assert!(
            Command::new("git")
                .arg("-C")
                .arg(&destination)
                .args(["config", key, value])
                .status()
                .unwrap()
                .success()
        );
    }
    let author = backend
        .read_args(vec![
            json!({"repository_path":destination,"method":"git_author_identity"}),
        ])
        .unwrap();
    let committer = backend
        .read_args(vec![
            json!({"repository_path":destination,"method":"git_committer_identity"}),
        ])
        .unwrap();
    assert!(
        author
            .as_str()
            .unwrap()
            .starts_with("Creation Test <creation@example.invalid> ")
    );
    assert!(
        committer
            .as_str()
            .unwrap()
            .starts_with("Creation Test <creation@example.invalid> ")
    );
    assert!(backend.admit(vec![json!({"repository_path":destination,"method":"git_author_identity","key":"credential.helper"})]).is_err());
    let initial_commit = |path: &Path, paths: Value| {
        backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"initial_commit","repository_path":path,"paths":paths}})]).unwrap())
    };
    assert!(initial_commit(&destination.join("nested"), json!(["README.md"])).is_err());
    let result = initial_commit(&destination, json!(["README.md", ".gitattributes"])).unwrap();
    assert_eq!(result["code"], 0);
    let commit = backend
        .read_args(vec![
            json!({"repository_path":destination,"method":"renderer_commit","commitish":"HEAD"}),
        ])
        .unwrap();
    assert!(commit.as_str().is_some_and(|value| !value.is_empty()));
    assert_eq!(backend.read_args(vec![json!({"repository_path":destination,"method":"renderer_commit","commitish":"missing"})]).unwrap(), Value::Null);
    assert!(initial_commit(&destination, json!(["keep.txt"])).is_err());
    let tree = Command::new("git")
        .arg("-C")
        .arg(&destination)
        .args(["ls-tree", "--name-only", "HEAD"])
        .output()
        .unwrap();
    assert_eq!(tree.stdout, b".gitattributes\nREADME.md\n");
    assert!(backend.admit_git_info(vec![json!({"operation":{"type":"write_creation_file","repository_path":destination,"kind":"other","contents":"bad"}})]).is_err());
    assert!(backend.admit_git_info(vec![json!({"operation":{"type":"initialize_repository","repository_path":"relative","default_branch":"trunk"}})]).is_err());
    assert!(
        Command::new("git")
            .arg("-C")
            .arg(&first)
            .args([
                "config",
                "--local",
                "submodule.libs/nested.url",
                "https://user:synthetic-secret@github.com/Owner/Repo.git?token=synthetic-secret"
            ])
            .status()
            .unwrap()
            .success()
    );
    assert_eq!(backend.read_args(vec![json!({"repository_path":first,"method":"submodule_display_url","submodule_path":"libs/nested"})]).unwrap(), "https://github.com/owner/repo");
    assert!(backend.read_args(vec![json!({"repository_path":first,"method":"submodule_display_url","submodule_path":"../outside"})]).is_err());
    assert!(
        backend
            .admit(vec![
                json!({"repository_path":first,"method":"status","submodule_path":"libs/nested"})
            ])
            .is_err()
    );
    fs::write(first.join(".git/description"), "  description\n").unwrap();
    assert_eq!(
        backend
            .read_args(vec![
                json!({"repository_path":first,"method":"git_description"})
            ])
            .unwrap(),
        "  description\n"
    );
    let write = |description: &str| {
        backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"set_description","repository_path":first,"description":description}})]).unwrap())
    };
    assert_eq!(write("changed 🦀\n").unwrap(), Value::Null);
    assert_eq!(
        fs::read_to_string(first.join(".git/description")).unwrap(),
        "changed 🦀\n"
    );
    assert!(write(&"x".repeat(65537)).is_err());
    assert_eq!(
        fs::read_to_string(first.join(".git/description")).unwrap(),
        "changed 🦀\n"
    );
    write("  description\n").unwrap();
    assert!(backend.admit(vec![json!({"repository_path":first,"method":"git_description","key":"credential.helper"})]).is_err());
    assert!(
        Command::new("git")
            .arg("-C")
            .arg(&first)
            .args(["config", "--local", "commit.gpgsign", "yes"])
            .status()
            .unwrap()
            .success()
    );
    assert_eq!(backend.read_args(vec![json!({"repository_path":first,"method":"git_read_setting","key":"commit.gpgsign","canonical_bool":true})]).unwrap(), "true");
    assert!(backend.read_args(vec![json!({"repository_path":first,"method":"git_read_setting","key":"credential.helper"})]).is_err());
    assert!(backend.read_args(vec![json!({"repository_path":first,"method":"git_read_setting","key":"core.safecrlf","canonical_bool":true})]).is_err());
    fs::write(first.join(".gitattributes"), "*.bin filter=lfs\n").unwrap();
    let tracking = backend.read_args(vec![json!({"repository_path":first,"method":"lfs_file_tracking","paths":["a.bin", "-odd.txt", "a.bin"]})]).unwrap();
    assert_eq!(tracking, json!([true, false, true]));
    assert!(
        backend
            .read_args(vec![
                json!({"repository_path":first,"method":"lfs_file_tracking","paths":["../outside"]})
            ])
            .is_err()
    );
    assert!(
        backend
            .admit(vec![
                json!({"repository_path":first,"method":"status","paths":[]})
            ])
            .is_err()
    );
    assert!(
        backend
            .admit(vec![
                json!({"repository_path":first,"method":"lfs_file_tracking"})
            ])
            .is_err()
    );
    fs::remove_file(first.join(".gitattributes")).unwrap();
    assert_eq!(
        backend
            .read_args(vec![
                json!({"repository_path":first,"method":"renderer_cherry_pick_state"})
            ])
            .unwrap(),
        Value::Null
    );
    assert_eq!(
        backend
            .read_args(vec![
                json!({"repository_path":first,"method":"renderer_rebase_state"})
            ])
            .unwrap(),
        Value::Null
    );
    let rebase_head = "b".repeat(40);
    fs::write(first.join(".git/REBASE_HEAD"), format!("{rebase_head}\n")).unwrap();
    assert!(
        backend
            .read_args(vec![
                json!({"repository_path":first,"method":"renderer_rebase_state"})
            ])
            .unwrap()
            .is_null()
    );
    fs::create_dir(first.join(".git/rebase-apply")).unwrap();
    assert_eq!(
        backend
            .read_args(vec![
                json!({"repository_path":first,"method":"renderer_rebase_state"})
            ])
            .unwrap()["head"],
        rebase_head
    );
    assert!(
        backend
            .admit(vec![
                json!({"repository_path":first,"method":"renderer_rebase_state","kind":"working"})
            ])
            .is_err()
    );
    fs::remove_dir(first.join(".git/rebase-apply")).unwrap();
    fs::remove_file(first.join(".git/REBASE_HEAD")).unwrap();
    let pick_head = "a".repeat(40);
    fs::write(
        first.join(".git/CHERRY_PICK_HEAD"),
        format!("{pick_head}\n"),
    )
    .unwrap();
    assert_eq!(
        backend
            .read_args(vec![
                json!({"repository_path":first,"method":"renderer_cherry_pick_state"})
            ])
            .unwrap()["head"],
        pick_head
    );
    assert!(backend.admit(vec![json!({"repository_path":first,"method":"renderer_cherry_pick_state","kind":"working"})]).is_err());
    fs::remove_file(first.join(".git/CHERRY_PICK_HEAD")).unwrap();
    fs::write(first.join(".git/SQUASH_MSG"), "squash").unwrap();
    let context = backend
        .read_args(vec![
            json!({"repository_path":first,"method":"status_context"}),
        ])
        .unwrap();
    assert_eq!(context["squashMsgFound"], true);
    let context = backend
        .read_args(vec![
            json!({"repository_path":second,"method":"status_context"}),
        ])
        .unwrap();
    assert_eq!(context["squashMsgFound"], false);
    let conflicts = backend
        .read_args(vec![
            json!({"repository_path":first,"method":"status_conflict_details","kind":"working"}),
        ])
        .unwrap();
    assert_eq!(conflicts["check"], "");
    assert!(
        backend
            .read_args(vec![
                json!({"repository_path":first,"method":"status_conflict_details"})
            ])
            .is_err()
    );
    assert!(
        backend
            .read_args(vec![
                json!({"repository_path":first,"method":"status_context","kind":"working"})
            ])
            .is_err()
    );
    assert_eq!(
        backend
            .read_args(vec![
                json!({"repository_path":second,"method":"has_merge_commits","range":"HEAD"})
            ])
            .unwrap(),
        false
    );
    let read = |path: &Path| {
        backend
            .read_args(vec![json!({"repository_path":path,"method":"snapshot"})])
            .unwrap()
    };
    let one = read(&first).to_string();
    let two = read(&second).to_string();
    assert!(one.contains("first-only"));
    assert!(!two.contains("first-only"));
    let detailed = backend
        .read_args(vec![
            json!({"repository_path":first,"method":"status_detailed","include_untracked":true}),
        ])
        .unwrap();
    assert!(
        detailed
            .as_array()
            .unwrap()
            .iter()
            .any(|record| record["path"]["bytes"] == json!(b"first-only"))
    );
    assert!(
        backend
            .read_args(vec![json!({"repository_path":first,"method":"commit"})])
            .is_err()
    );
    assert!(
        backend
            .read_args(vec![
                json!({"repository_path":first,"method":"status","extra":true})
            ])
            .is_err()
    );
    assert!(
        backend
            .read_args(vec![
                json!({"repository_path":first,"method":"status","include_untracked":true})
            ])
            .is_err()
    );
    assert!(
        backend
            .read_args(vec![json!({"repository_path":"","method":"status"})])
            .is_err()
    );
    assert!(
        backend
            .read_args(vec![
                json!({"repository_path":"relative","method":"status"})
            ])
            .is_err()
    );
    assert!(
        Command::new("git")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", root.join("empty-gitconfig"))
            .arg("-C")
            .arg(&first)
            .args([
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@example.invalid",
                "-c",
                "commit.gpgsign=false",
                "commit",
                "--allow-empty",
                "-qm",
                "initial"
            ])
            .status()
            .unwrap()
            .success()
    );
    let linked = root.join("linked");
    assert!(
        Command::new("git")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", root.join("empty-gitconfig"))
            .arg("-C")
            .arg(&first)
            .args(["worktree", "add", "-q", "-b", "linked-branch"])
            .arg(&linked)
            .status()
            .unwrap()
            .success()
    );
    assert_eq!(
        backend
            .read_args(vec![
                json!({"repository_path":linked,"method":"git_description"})
            ])
            .unwrap(),
        "  description\n"
    );
    fs::remove_dir_all(root).unwrap();
}
