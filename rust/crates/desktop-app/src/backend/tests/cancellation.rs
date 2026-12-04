use super::*;

#[cfg(unix)]
#[test]
fn wry_clone_cancel_timeout_and_host_close_wait_for_git() {
    use std::os::unix::fs::PermissionsExt;
    if let Some(root) = std::env::var_os("DESKTOP_WRY_CLONE_TEST_ROOT") {
        let root = PathBuf::from(root);
        for action in ["cancel", "timeout", "close"] {
            let _ = std::fs::remove_file(root.join("started"));
            let _ = std::fs::remove_file(root.join("late"));
            let backend = Backend::new(16)
                .unwrap()
                .with_registry(desktop_backend::Registry::new(root.join("registry.json")));
            let request_id = uuid::Uuid::new_v4();
            let job = backend.admit_git_info(vec![json!({"request_id":request_id,"deadline_ms":if action == "timeout" { 1000 } else { 30000 },"operation":{"type":"clone_selected","url":"https://github.com/a/b","path":root.join("repo"),"account":{"host":"github.com","login":"alice","id":1}}})]).unwrap();
            std::thread::scope(|scope| {
                let worker = std::thread::Builder::new()
                    .stack_size(8 * 1024 * 1024)
                    .spawn_scoped(scope, || backend.read(job))
                    .unwrap();
                let limit = std::time::Instant::now() + Duration::from_secs(5);
                while !root.join("started").exists()
                    && !worker.is_finished()
                    && std::time::Instant::now() < limit
                {
                    std::thread::sleep(Duration::from_millis(10));
                }
                assert!(root.join("started").exists(), "clone Git did not start");
                match action {
                    "cancel" => backend.cancel(&[json!({"request_id":request_id})]).unwrap(),
                    "close" => backend.cancel_all(),
                    _ => std::thread::sleep(Duration::from_millis(1100)),
                }
                std::thread::sleep(Duration::from_millis(100));
                assert!(!worker.is_finished(), "clone returned while Git still ran");
                let result = worker.join().unwrap();
                assert!(
                    matches!(result, Err(AppError::Coded { code, .. }) if code == if action == "timeout" { "ETIMEDOUT" } else { "cancelled" })
                );
            });
            std::thread::sleep(Duration::from_secs(4));
            assert!(
                !root.join("late").exists(),
                "Git continued writing after the host returned"
            );
        }
        return;
    }
    let root =
        std::env::temp_dir().join(format!("desktop-wry-clone-stop-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&root).unwrap();
    let script = root.join("git");
    std::fs::write(&script, "#!/bin/sh\ntrap '' INT\nprintf started > \"$DESKTOP_WRY_CLONE_TEST_ROOT/started\"\nsleep 5\nprintf late > \"$DESKTOP_WRY_CLONE_TEST_ROOT/late\"\n").unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)).unwrap();
    let mut paths = vec![root.clone()];
    paths.extend(std::env::split_paths(
        &std::env::var_os("PATH").unwrap_or_default(),
    ));
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "backend::tests::cancellation::wry_clone_cancel_timeout_and_host_close_wait_for_git",
            "--nocapture",
        ])
        .env("DESKTOP_WRY_CLONE_TEST_ROOT", &root)
        .env("HOME", &root)
        .env("PATH", std::env::join_paths(paths).unwrap())
        .env_remove("GIT_SSL_NO_VERIFY")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[cfg(unix)]
#[test]
fn wry_cancels_a_running_commit_hook_with_checkpoint_retained() {
    std::thread::Builder::new().stack_size(8 * 1024 * 1024).spawn(|| {
        use std::os::unix::fs::PermissionsExt;
        let root = std::env::temp_dir().join(format!("desktop-wry-commit-cancel-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&root).unwrap();
        let git = |args: &[&str]| {
            let output = std::process::Command::new("git").arg("-C").arg(&root).args(args).output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
            String::from_utf8(output.stdout).unwrap().trim().to_owned()
        };
        git(&["init", "-q"]);
        git(&["config", "user.name", "Test"]);
        git(&["config", "user.email", "test@example.invalid"]);
        git(&["config", "commit.gpgsign", "false"]);
        std::fs::write(root.join("file"), b"before\n").unwrap();
        git(&["add", "file"]);
        git(&["commit", "-qm", "initial"]);
        let head = git(&["rev-parse", "HEAD"]);
        let original_index = std::fs::read(root.join(".git/index")).unwrap();
        std::fs::write(root.join("file"), b"selected\n").unwrap();
        let hook = root.join(".git/hooks/pre-commit");
        std::fs::write(&hook, "#!/bin/sh\nprintf started > .git/commit-hook-started\nprintf live-output >&2\nsleep 60\nprintf finished > .git/commit-hook-finished\n").unwrap();
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o700)).unwrap();
        let backend = Backend::new(16).unwrap();
        let call = |kind: &str, operation: Value| {
            backend.read(backend.admit_git_info(vec![json!({"operation":{"type":kind,"repository_path":root,"operation":operation}})]).unwrap())
        };
        let review = call("selected_commit_preview", json!({"method":"selected_commit_preview","paths":["file"],"remove_paths":[],"partial_selections":[],"allow_empty":false,"amend_head":null,"expected_head":null})).unwrap();
        let prepared = call("commit_checkpoint", json!({"method":"prepare_selected_commit","paths":["file"],"remove_paths":[],"partial_selections":[],"allow_empty":false,"amend_head":null,"expected_head":null,"basis":review["basis"]})).unwrap();
        let checkpoint = prepared["id"].as_str().unwrap();
        let request_id = uuid::Uuid::new_v4();
        let job = backend.admit_git_info(vec![json!({"request_id":request_id,"operation":{"type":"commit_checkpoint","repository_path":root,"operation":{"method":"publish_selected_commit","checkpoint_id":checkpoint,"message":"message\n","no_verify":false,"sign_off":false,"allow_large_files":false}}})]).unwrap();
        let (progress_tx, progress_rx) = std::sync::mpsc::channel();
        let progress = Arc::new(move |event: desktop_backend::hook_progress::CommitEvent| { let _ = progress_tx.send(event); });
        std::thread::scope(|scope| {
            let worker = std::thread::Builder::new().stack_size(8 * 1024 * 1024).spawn_scoped(scope, || backend.read_with_progress(job, Some(progress))).unwrap();
            let marker = root.join(".git/commit-hook-started");
            let deadline = std::time::Instant::now() + Duration::from_secs(15);
            while !marker.exists() && !worker.is_finished() && std::time::Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(20));
            }
            if !marker.exists() {
                backend.cancel(&[json!({"request_id":request_id})]).unwrap();
                let result = worker.join().unwrap();
                if result.as_ref().err().is_some_and(|error| error.to_string().contains("does not support")) { return; }
                panic!("commit hook did not start: {result:?}");
            }
            let mut saw_hook = false;
            let mut saw_output = false;
            while !saw_hook || !saw_output {
                match progress_rx.recv_timeout(Duration::from_secs(5)).unwrap() {
                    desktop_backend::hook_progress::CommitEvent::Hook(progress) => {
                        assert_eq!(progress.checkpoint_id, checkpoint);
                        if progress.hook_name == "pre-commit" && progress.status == "started" { saw_hook = true; }
                    }
                    desktop_backend::hook_progress::CommitEvent::Output { checkpoint_id, stream, data } => {
                        if checkpoint_id == checkpoint && stream == "stderr" && data == "bGl2ZS1vdXRwdXQ=" { saw_output = true; }
                    }
                    desktop_backend::hook_progress::CommitEvent::FetchOutput { .. } => {}
                    desktop_backend::hook_progress::CommitEvent::HookDecision { .. } => {}
                    desktop_backend::hook_progress::CommitEvent::AskpassPrompt { .. } => {}
                }
            }
            backend.cancel(&[json!({"request_id":request_id})]).unwrap();
            let result = worker.join().unwrap();
            assert!(matches!(result, Err(AppError::Coded { code, message, .. }) if code == "cancelled" && message.contains("inspect commit checkpoints")));
            assert_eq!(git(&["rev-parse", "HEAD"]), head);
            assert_eq!(std::fs::read(root.join(".git/index")).unwrap(), original_index);
            assert!(!root.join(".git/commit-hook-finished").exists());
            assert_eq!(call("commit_checkpoint", json!({"method":"inspect_commit_checkpoint","checkpoint_id":checkpoint})).unwrap()["state"], "publishing");
            assert_eq!(call("commit_checkpoint", json!({"method":"close_unchanged_commit_checkpoint","checkpoint_id":checkpoint})).unwrap()["state"], "closed");
        });
        std::fs::remove_dir_all(root).unwrap();
    }).unwrap().join().unwrap();
}
