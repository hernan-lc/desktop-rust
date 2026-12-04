use super::*;

#[test]
fn wry_editor_rejects_unknown_names_and_repository_escape() {
    std::thread::Builder::new().stack_size(8 * 1024 * 1024).spawn(|| {
    let root = std::env::temp_dir().join(format!("desktop-wry-editor-{}", uuid::Uuid::new_v4()));
    assert!(std::process::Command::new("git").args(["init", "-q"]).arg(&root).status().unwrap().success());
    std::fs::write(root.join("file"), "test").unwrap();
    let backend = Backend::new(8).unwrap();
    let invoke = |path: &str, name: &str| {
        let job = backend.admit_git_info(vec![json!({"operation":{"type":"open_named_editor","repository_path":root,"path":path,"name":name}})]).unwrap();
        backend.read(job)
    };
    assert!(invoke("file", "/bin/sh").is_err());
    assert!(invoke("../outside", "Visual Studio Code").is_err());
    std::fs::remove_dir_all(root).unwrap();
    }).unwrap().join().unwrap();
}

#[test]
fn wry_editor_launches_detected_editor_in_real_repository() {
    use std::os::unix::fs::PermissionsExt;
    const ROOT_ENV: &str = "DESKTOP_WRY_EDITOR_TEST_ROOT";
    if let Some(root) = std::env::var_os(ROOT_ENV) {
        std::thread::Builder::new().stack_size(8 * 1024 * 1024).spawn(move || {
            let root = std::path::PathBuf::from(root);
            let repo = root.join("repo");
            let backend = Backend::new(8).unwrap();
            let invalid = backend.admit_git_info(vec![json!({"operation":{"type":"open_global_git_config_editor","name":"/bin/sh"}})]).unwrap();
            assert!(backend.read(invalid).is_err());
            let invalid_custom = backend.admit_git_info(vec![json!({"operation":{"type":"open_custom_global_git_config_editor","editor":{"program":root.join("missing"),"args":["%TARGET_PATH%"],"macos_app":false}}})]).unwrap();
            assert!(backend.read(invalid_custom).is_err());
            assert!(!root.join("git config").exists());
            assert!(backend.admit_git_info(vec![json!({"operation":{"type":"open_global_git_config_editor","name":"Visual Studio Code","path":"/etc/passwd"}})]).is_err());
            let global = backend.admit_git_info(vec![json!({"operation":{"type":"open_global_git_config_editor","name":"Visual Studio Code"}})]).unwrap();
            assert_eq!(backend.read(global).unwrap()["code"], 0);
            assert_eq!(std::fs::read_to_string(root.join("capture")).unwrap(), format!("--\n{}\n", root.join("git config").display()));
            let job = backend.admit_git_info(vec![json!({"operation":{"type":"open_named_editor","repository_path":repo,"path":"file with spaces","name":"Visual Studio Code"}})]).unwrap();
            assert_eq!(backend.read(job).unwrap()["code"], 0);
            assert_eq!(std::fs::read_to_string(root.join("capture")).unwrap(), format!("--\n{}\n", repo.join("file with spaces").display()));
            let editor = json!({"program":root.join("bin/code"),"args":["literal {path}","--file=%TARGET_PATH%","$(touch injected)"],"macos_app":false});
            let valid = backend.admit_git_info(vec![json!({"operation":{"type":"validate_custom_integration","path":root.join("bin/code")}})]).unwrap();
            assert_eq!(backend.read(valid).unwrap()["is_valid"], true);
            let global = backend.admit_git_info(vec![json!({"operation":{"type":"open_custom_global_git_config_editor","editor":editor}})]).unwrap();
            assert_eq!(backend.read(global).unwrap()["code"], 0);
            assert_eq!(std::fs::read_to_string(root.join("capture")).unwrap(), format!("literal {{path}}\n--file={}\n$(touch injected)\n", root.join("git config").display()));
            let job = backend.admit_git_info(vec![json!({"operation":{"type":"open_custom_editor","repository_path":repo,"path":"file with spaces","editor":editor}})]).unwrap();
            assert_eq!(backend.read(job).unwrap()["code"], 0);
            assert_eq!(std::fs::read_to_string(root.join("capture")).unwrap(), format!("literal {{path}}\n--file={}\n$(touch injected)\n", repo.join("file with spaces").display()));
            let escape = backend.admit_git_info(vec![json!({"operation":{"type":"open_custom_editor","repository_path":repo,"path":"../capture","editor":editor}})]).unwrap();
            assert!(backend.read(escape).is_err());
            assert!(!repo.join("injected").exists());
        }).unwrap().join().unwrap();
        return;
    }
    let root = std::env::temp_dir().join(format!(
        "desktop-wry-editor-launch-{}",
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(root.join("bin")).unwrap();
    assert!(
        std::process::Command::new("git")
            .args(["init", "-q"])
            .arg(root.join("repo"))
            .status()
            .unwrap()
            .success()
    );
    std::fs::write(root.join("repo/file with spaces"), "test").unwrap();
    let editor = root.join("bin/code");
    std::fs::write(
        &editor,
        "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$DESKTOP_WRY_EDITOR_TEST_ROOT/capture\"\n",
    )
    .unwrap();
    std::fs::set_permissions(&editor, std::fs::Permissions::from_mode(0o755)).unwrap();
    let paths = std::iter::once(root.join("bin"))
        .chain(std::env::split_paths(
            &std::env::var_os("PATH").unwrap_or_default(),
        ))
        .collect::<Vec<_>>();
    let status = std::process::Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "backend::tests::repository_operations::wry_editor_launches_detected_editor_in_real_repository",
            "--nocapture",
        ])
        .env(ROOT_ENV, &root)
        .env("GIT_CONFIG_GLOBAL", root.join("git config"))
        .env("PATH", std::env::join_paths(paths).unwrap())
        .status()
        .unwrap();
    let launched = root.join("capture").is_file();
    std::fs::remove_dir_all(root).unwrap();
    assert!(status.success() && launched);
}

#[test]
fn wry_reviews_and_recovers_remote_branch_deletion() {
    use std::{fs, process::Command};
    std::thread::Builder::new().stack_size(8 * 1024 * 1024).spawn(|| {
        let root = std::env::temp_dir().join(format!("desktop-wry-remote-delete-{}", uuid::Uuid::new_v4()));
        let repo = root.join("repo");
        let first = root.join("first.git");
        let second = root.join("second.git");
        fs::create_dir_all(&repo).unwrap();
        let git = |directory: &Path, arguments: &[&str]| {
            let output = Command::new("git").arg("-C").arg(directory).args(arguments).env("GIT_CONFIG_NOSYSTEM", "1").output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
            output.stdout
        };
        git(&root, &["init", "--bare", "-q", first.to_str().unwrap()]);
        git(&root, &["init", "--bare", "-q", second.to_str().unwrap()]);
        git(&repo, &["init", "-q", "-b", "main"]);
        git(&repo, &["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "first"]);
        git(&repo, &["push", "-q", first.to_str().unwrap(), "HEAD:refs/heads/topic"]);
        git(&repo, &["push", "-q", second.to_str().unwrap(), "HEAD:refs/heads/topic"]);
        git(&repo, &["remote", "add", "origin", first.to_str().unwrap()]);
        git(&repo, &["remote", "set-url", "--add", "--push", "origin", first.to_str().unwrap()]);
        git(&repo, &["remote", "set-url", "--add", "--push", "origin", second.to_str().unwrap()]);
        let backend = Backend::new(8).unwrap();
        let invoke = |operation: Value| backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"remote_branch_deletion","repository_path":repo,"operation":operation}})]).unwrap()).unwrap();
        let request = json!({"remote":"origin","branch":"topic","expected":null,"fetch_backup":false});
        let preview = invoke(json!({"method":"remote_branch_delete_preview","request":request}));
        assert_eq!(preview["endpoints"].as_array().unwrap().len(), 2);
        let deletion = invoke(json!({"method":"delete_remote_branch","request":request,"basis":preview["basis"]}));
        assert_eq!(deletion["code"], 0);
        for remote in [&first, &second] {
            assert!(!Command::new("git").arg("-C").arg(remote).args(["show-ref", "--verify", "--quiet", "refs/heads/topic"]).status().unwrap().success());
        }
        let history = invoke(json!({"method":"remote_deletion_history"}));
        assert_eq!(history[0]["id"], deletion["receipt_id"]);
        let restored = invoke(json!({"method":"restore_remote_tip","receipt_id":deletion["receipt_id"],"endpoint":0,"name":"recovered-topic"}));
        assert_eq!(restored["code"], 0);
        git(&repo, &["show-ref", "--verify", "--quiet", "refs/heads/recovered-topic"]);
        fs::remove_dir_all(root).unwrap();
    }).unwrap().join().unwrap();
}

#[test]
fn wry_comparison_diff_returns_large_raw_response() {
    std::thread::Builder::new().stack_size(8 * 1024 * 1024).spawn(|| {
        use std::{fs, process::Command};
        let root = std::env::temp_dir().join(format!("desktop-wry-compare-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let git = |args: &[&str]| {
            let output = Command::new("git").arg("-C").arg(&root).args(args).output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
            output.stdout
        };
        git(&["init", "-q", "-b", "main"]);
        git(&["config", "user.name", "Test"]); git(&["config", "user.email", "test@example.invalid"]); git(&["config", "commit.gpgsign", "false"]);
        fs::write(root.join("[a].txt"), "first\n").unwrap(); git(&["add", "--", "."]); git(&["commit", "-qm", "first"]);
        let first = String::from_utf8(git(&["rev-parse", "HEAD"])).unwrap().trim().to_owned();
        fs::write(root.join("[a].txt"), format!("{}\n", "a".repeat(120)).repeat(20_000)).unwrap(); git(&["add", "--", "."]); git(&["commit", "-qm", "second"]);
        let head = String::from_utf8(git(&["rev-parse", "HEAD"])).unwrap().trim().to_owned();
        let backend = Backend::new(16).unwrap();
        let commit = backend.admit_git_info(vec![json!({"operation":{"type":"reviewed_discard","repository_path":root,"operation":{"method":"renderer_commit_diff","revision":head,"path":"[a].txt","old_path":null,"hide_whitespace":false,"snapshot":true}}})]).unwrap();
        let commit = backend.read(commit).unwrap();
        assert_eq!(commit["kind"], "snapshot");
        assert!(commit["size"].as_u64().unwrap() > 2 * 1024 * 1024);
        let release = backend.admit_git_info(vec![json!({"operation":{"type":"release_comparison_snapshot","snapshot_id":commit["id"]}})]).unwrap();
        assert_eq!(backend.read(release).unwrap()["released"], true);
        let request = backend.admit_git_info(vec![json!({"operation":{"type":"reviewed_discard","repository_path":root,"operation":{"method":"renderer_compare_diff","before":first,"after":head,"merge_base":true,"path":"[a].txt","old_path":null,"hide_whitespace":false,"snapshot":true}}})]).unwrap();
        let response = backend.read(request).unwrap();
        assert_eq!(response["kind"], "snapshot");
        let size = response["size"].as_u64().unwrap();
        assert!(size > 2 * 1024 * 1024);
        let id = response["id"].as_str().unwrap();
        let mut offset = 0;
        while offset < size {
            let request = backend.admit_git_info(vec![json!({"operation":{"type":"reviewed_discard","repository_path":root,"operation":{"method":"renderer_compare_diff_chunk","snapshot_id":id,"offset":offset,"length":524288}}})]).unwrap();
            let chunk = backend.read(request).unwrap();
            assert_eq!(chunk["offset"], offset);
            assert_eq!(chunk["size"], size);
            assert!(!chunk["data"].as_str().unwrap().is_empty());
            offset = (offset + 524288).min(size);
        }
        let release = backend.admit_git_info(vec![json!({"operation":{"type":"release_comparison_snapshot","snapshot_id":id}})]).unwrap();
        assert_eq!(backend.read(release).unwrap()["released"], true);
        let request = backend.admit_git_info(vec![json!({"operation":{"type":"reviewed_discard","repository_path":root,"operation":{"method":"renderer_compare_changes","before":first,"after":head,"merge_base":true}}})]).unwrap();
        let changes = backend.read(request).unwrap();
        assert_eq!(changes["kind"], "snapshot");
        let changes_id = changes["id"].as_str().unwrap();
        let chunk = backend.admit_git_info(vec![json!({"operation":{"type":"reviewed_discard","repository_path":root,"operation":{"method":"renderer_compare_diff_chunk","snapshot_id":changes_id,"offset":0,"length":524288}}})]).unwrap();
        let chunk = backend.read(chunk).unwrap();
        assert!(!chunk["data"].as_str().unwrap().is_empty());
        fs::remove_dir_all(&root).unwrap();
        let request = backend.admit_git_info(vec![json!({"operation":{"type":"release_comparison_snapshot","snapshot_id":changes_id}})]).unwrap();
        assert_eq!(backend.read(request).unwrap()["released"], true);
    }).unwrap().join().unwrap();
}

#[test]
fn wry_resolution_preview_upload_and_read() {
    std::thread::Builder::new().stack_size(8 * 1024 * 1024).spawn(|| {
        let root = std::env::temp_dir().join(format!("desktop-wry-resolution-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let result = Command::new("git").arg("-C").arg(&root).args(["init", "-q"]).output().unwrap(); assert!(result.status.success());
        fs::write(root.join("[a].txt"), "working\n").unwrap();
        let backend = Backend::new(16).unwrap();
        let route = |operation: Value| backend.admit_git_info(vec![json!({"operation":{"type":"reviewed_discard","repository_path":root,"operation":operation}})]).unwrap();
        let upload = backend.read(route(json!({"method":"renderer_resolution_begin"}))).unwrap();
        let id = upload["id"].as_str().unwrap();
        assert_eq!(backend.read(route(json!({"method":"renderer_resolution_append","snapshot_id":id,"offset":0,"data":"b3Vycwo="}))).unwrap()["size"], 5);
        let preview = backend.read(route(json!({"method":"renderer_resolution_diff","snapshot_id":id,"size":5,"path":"[a].txt","stage":null,"hide_whitespace":false}))).unwrap();
        assert_eq!(preview["kind"], "snapshot");
        let result_id = preview["id"].as_str().unwrap();
        let chunk = backend.read(route(json!({"method":"renderer_compare_diff_chunk","snapshot_id":result_id,"offset":0,"length":524288}))).unwrap();
        assert!(!chunk["data"].as_str().unwrap().is_empty());
        let release = backend.admit_git_info(vec![json!({"operation":{"type":"release_comparison_snapshot","snapshot_id":result_id}})]).unwrap();
        assert_eq!(backend.read(release).unwrap()["released"], true);
        let write_upload = backend.read(route(json!({"method":"renderer_resolution_begin"}))).unwrap();
        let write_id = write_upload["id"].as_str().unwrap();
        assert_eq!(backend.read(route(json!({"method":"renderer_resolution_append","snapshot_id":write_id,"offset":0,"data":"d3JpdHRlbgo="}))).unwrap()["size"], 8);
        let written = backend.read(route(json!({"method":"renderer_write_working_file","path":"[a].txt","snapshot_id":write_id,"size":8}))).unwrap();
        assert_eq!(written["written"], true);
        assert_eq!(fs::read(root.join("[a].txt")).unwrap(), b"written\n");
        fs::remove_dir_all(root).unwrap();
    }).unwrap().join().unwrap();
}

#[test]
fn wry_reads_working_image_bytes() {
    std::thread::Builder::new().stack_size(8 * 1024 * 1024).spawn(|| {
        let root = std::env::temp_dir().join(format!("desktop-wry-image-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let init = Command::new("git").arg("-C").arg(&root).args(["init", "-q"]).output().unwrap(); assert!(init.status.success());
        fs::write(root.join("[a].png"), [0, 255, 0, 128, 42, 10]).unwrap();
        let backend = Backend::new(16).unwrap();
        let route = |operation: Value| backend.admit_git_info(vec![json!({"operation":{"type":"reviewed_discard","repository_path":root,"operation":operation}})]).unwrap();
        let metadata = backend.read(route(json!({"method":"renderer_working_file_metadata","paths":["[a].png"]}))).unwrap();
        assert_eq!(metadata["versions"][0].as_str().unwrap().split(':').count(), 6);
        assert!(backend.read(route(json!({"method":"renderer_working_file_metadata","paths":["missing.png"]}))).unwrap()["versions"][0].is_null());
        assert!(backend.read(route(json!({"method":"renderer_working_file_metadata","paths":["../outside.png"]}))).is_err());
        let preview = backend.read(route(json!({"method":"renderer_working_file","path":"[a].png"}))).unwrap();
        let id = preview["id"].as_str().unwrap();
        let chunk = backend.read(route(json!({"method":"renderer_compare_diff_chunk","snapshot_id":id,"offset":0,"length":64}))).unwrap();
        assert_eq!(chunk["data"], "AP8AgCoK");
        let release = backend.admit_git_info(vec![json!({"operation":{"type":"release_comparison_snapshot","snapshot_id":id}})]).unwrap();
        assert_eq!(backend.read(release).unwrap()["released"], true);
        let preview = backend.read(route(json!({"method":"renderer_working_file","path":"[a].png","max_bytes":6}))).unwrap();
        let id = preview["id"].as_str().unwrap();
        let release = backend.admit_git_info(vec![json!({"operation":{"type":"release_comparison_snapshot","snapshot_id":id}})]).unwrap();
        assert_eq!(backend.read(release).unwrap()["released"], true);
        assert_eq!(backend.read(route(json!({"method":"renderer_working_file","path":"[a].png","max_bytes":5}))).unwrap()["kind"], "too_large");
        let preview = backend.read(route(json!({"method":"renderer_working_file","path":"[a].png","max_bytes":3,"prefix":true}))).unwrap();
        let id = preview["id"].as_str().unwrap();
        let chunk = backend.read(route(json!({"method":"renderer_compare_diff_chunk","snapshot_id":id,"offset":0,"length":64}))).unwrap();
        assert_eq!(chunk["data"], "AP8A");
        let release = backend.admit_git_info(vec![json!({"operation":{"type":"release_comparison_snapshot","snapshot_id":id}})]).unwrap();
        assert_eq!(backend.read(release).unwrap()["released"], true);
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("[a].png", root.join("link.png")).unwrap();
            std::os::unix::fs::symlink("/etc/passwd", root.join("outside.png")).unwrap();
            let preview = backend.read(route(json!({"method":"renderer_working_file","path":"link.png","max_bytes":3,"prefix":true}))).unwrap();
            let id = preview["id"].as_str().unwrap();
            let chunk = backend.read(route(json!({"method":"renderer_compare_diff_chunk","snapshot_id":id,"offset":0,"length":64}))).unwrap();
            assert_eq!(chunk["data"], "AP8A");
            let release = backend.admit_git_info(vec![json!({"operation":{"type":"release_comparison_snapshot","snapshot_id":id}})]).unwrap();
            assert_eq!(backend.read(release).unwrap()["released"], true);
            assert!(backend.read(route(json!({"method":"renderer_working_file","path":"outside.png","max_bytes":3,"prefix":true}))).is_err());
        }
        fs::remove_dir_all(root).unwrap();
    }).unwrap().join().unwrap();
}

#[test]
fn wry_reviews_and_mutates_worktrees() {
    std::thread::Builder::new().stack_size(8 * 1024 * 1024).spawn(|| {
        let root = std::env::temp_dir().join(format!("desktop-wry-worktree-{}", uuid::Uuid::new_v4()));
        let main = root.join("main"); let linked = root.join("linked");
        fs::create_dir_all(&main).unwrap();
        let git = |args: &[&str]| { let out = Command::new("git").arg("-C").arg(&main).args(args).output().unwrap(); assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr)); };
        git(&["init", "-q", "-b", "main"]); git(&["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "initial"]);
        let backend = Backend::new(16).unwrap();
        let route = |operation: Value| backend.admit_git_info(vec![json!({"operation":{"type":"worktree_mutation","repository_path":main,"operation":operation}})]).unwrap();
        let action = json!({"kind":"add","path":linked,"create_branch":"feature","commitish":null});
        let preview = backend.read(route(json!({"method":"renderer_worktree_preview","action":action}))).unwrap();
        assert_eq!(backend.read(route(json!({"method":"renderer_worktree_apply","action":action,"basis":preview["basis"]}))).unwrap()["code"], 0);
        fs::write(linked.join("dirty"), "one").unwrap();
        let remove = json!({"kind":"remove","path":linked,"force":false});
        let preview = backend.read(route(json!({"method":"renderer_worktree_preview","action":remove}))).unwrap();
        assert_eq!(backend.read(route(json!({"method":"renderer_worktree_apply","action":remove,"basis":preview["basis"]}))).unwrap()["kind"], "refused");
        let force = json!({"kind":"remove","path":linked,"force":true});
        let preview = backend.read(route(json!({"method":"renderer_worktree_preview","action":force}))).unwrap();
        fs::write(linked.join("dirty"), "two").unwrap();
        assert!(backend.read(route(json!({"method":"renderer_worktree_apply","action":force,"basis":preview["basis"]}))).is_err());
        let preview = backend.read(route(json!({"method":"renderer_worktree_preview","action":force}))).unwrap();
        assert_eq!(backend.read(route(json!({"method":"renderer_worktree_apply","action":force,"basis":preview["basis"]}))).unwrap()["code"], 0);
        assert!(!linked.exists()); fs::remove_dir_all(root).unwrap();
    }).unwrap().join().unwrap();
}

#[test]
fn wry_reverts_a_reviewed_commit() {
    std::thread::Builder::new()
        .stack_size(8 * 1024 * 1024)
        .spawn(|| {
            use std::{fs, process::Command};
            let root =
                std::env::temp_dir().join(format!("desktop-wry-revert-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&root).unwrap();
            let git = |args: &[&str]| {
                let output = Command::new("git")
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
                String::from_utf8(output.stdout).unwrap().trim().to_owned()
            };
            git(&["init", "-q"]);
            git(&["config", "user.name", "Test"]);
            git(&["config", "user.email", "test@example.invalid"]);
            fs::write(root.join("file"), "base\n").unwrap();
            git(&["add", "file"]);
            git(&["commit", "-qm", "base"]);
            fs::write(root.join("file"), "change\n").unwrap();
            git(&["commit", "-qam", "change"]);
            let commit = git(&["rev-parse", "HEAD"]);
            let backend = Backend::new(16).unwrap();
            let route = |operation: Value| {
                backend.admit_git_info(vec![json!({"operation":{
                    "type":"revert_commit", "repository_path":root, "operation":operation
                }})])
            };
            assert!(route(json!({"method":"stage", "paths":["file"]})).is_err());
            let preview = backend
                .read(
                    route(json!({
                        "method":"renderer_revert_preview", "commit":commit
                    }))
                    .unwrap(),
                )
                .unwrap();
            assert_eq!(preview["commit"], commit);
            let basis = preview["basis"].as_str().unwrap();
            assert!(
                backend
                    .read(
                        route(json!({
                            "method":"renderer_revert", "commit":commit, "basis":"invalid"
                        }))
                        .unwrap()
                    )
                    .is_err()
            );
            assert_eq!(git(&["rev-parse", "HEAD"]), commit);
            let result = backend
                .read(
                    route(json!({
                        "method":"renderer_revert", "commit":commit, "basis":basis
                    }))
                    .unwrap(),
                )
                .unwrap();
            assert_eq!(result["outcome"], "complete");
            assert_eq!(result["head_before"], commit);
            assert_ne!(git(&["rev-parse", "HEAD"]), commit);
            assert_eq!(fs::read(root.join("file")).unwrap(), b"base\n");
            fs::remove_dir_all(root).unwrap();
        })
        .unwrap()
        .join()
        .unwrap();
}

#[test]
fn wry_assisted_commit_deadline_is_bounded_and_specific() {
    let backend = Backend::new(16).unwrap();
    let request = |deadline| json!({"repository_path":"/repo", "method":"assisted_commit_create", "message_base64":"bXNn", "deadline_ms":deadline});
    assert!(backend.admit(vec![request(3_600_000)]).is_ok());
    assert!(backend.admit(vec![request(3_600_001)]).is_err());
    assert!(
        backend
            .admit(vec![
                json!({"repository_path":"/repo", "method":"status", "deadline_ms":60_000})
            ])
            .is_ok()
    );
    assert!(
        backend
            .admit(vec![
                json!({"repository_path":"/repo", "method":"status", "deadline_ms":60_001})
            ])
            .is_err()
    );
}

#[test]
fn wry_fetch_deadlines_are_bounded_and_mutation_specific() {
    let backend = Backend::new(16).unwrap();
    let request = json!({"remote":"origin", "expected_url":"/source", "recurse_submodules":false});
    let route = |method: &str, deadline: u64| {
        let operation = if method == "renderer_fetch" {
            json!({"method":method, "request":request, "basis":"test"})
        } else {
            json!({"method":method, "request":request})
        };
        backend.admit_git_info(vec![json!({
            "deadline_ms": deadline,
            "operation":{"type":"fetch_remote", "repository_path":"/repo", "operation":operation}
        })])
    };
    assert!(route("renderer_fetch_preview", 60_000).is_ok());
    assert!(route("renderer_fetch", 3_600_000).is_ok());
    assert!(route("renderer_fetch", 3_600_001).is_err());
    assert!(route("renderer_fetch_preview", 60_001).is_err());
    assert!(
        backend
            .admit_git_info(vec![
                json!({"deadline_ms":60_001, "operation":{"type":"version"}})
            ])
            .is_err()
    );
    let clone = |deadline| {
        backend.admit_git_info(vec![json!({
            "deadline_ms": deadline,
            "operation":{"type":"clone", "url":"file:///src", "path":"/dst", "recursive":true, "report_progress":false}
        })])
    };
    assert!(clone(3_600_000).is_ok());
    assert!(clone(3_600_001).is_err());
}

#[test]
#[cfg(unix)]
fn wry_refreshes_reviewed_remote_head() {
    std::thread::Builder::new().stack_size(8 * 1024 * 1024).spawn(|| {
        let root = std::env::temp_dir().join(format!("desktop-wry-remote-head-{}", uuid::Uuid::new_v4()));
        let source = root.join("source"); let target = root.join("target");
        fs::create_dir_all(&source).unwrap(); fs::create_dir(&target).unwrap();
        let git = |dir: &Path, args: &[&str]| { let out = Command::new("git").arg("-C").arg(dir).args(args).output().unwrap(); assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr)); String::from_utf8(out.stdout).unwrap().trim().to_owned() };
        git(&source, &["init", "-q", "-b", "main"]);
        git(&source, &["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "base"]);
        git(&target, &["init", "-q"]); let url = source.to_str().unwrap();
        git(&target, &["remote", "add", "--", "--test", url]);
        git(&target, &["fetch", "--", "--test"]);
        let request = json!({"remote":"--test", "expected_url":url, "recurse_submodules":false, "is_background_task":true});
        let backend = Backend::new(16).unwrap();
        let route = |operation: Value| backend.admit_git_info(vec![json!({"operation":{"type":"fetch_remote", "repository_path":target, "operation":operation}})]);
        let preview = backend.read(route(json!({"method":"renderer_remote_head_preview", "request":request})).unwrap()).unwrap();
        assert!(backend.read(route(json!({"method":"renderer_remote_head", "request":request, "basis":"bad"})).unwrap()).is_err());
        let result = backend.read(route(json!({"method":"renderer_remote_head", "request":request, "basis":preview["basis"]})).unwrap()).unwrap();
        assert_eq!(result["code"], 0);
        assert_eq!(git(&target, &["symbolic-ref", "refs/remotes/--test/HEAD"]), "refs/remotes/--test/main");
        let unsupported = json!({"remote":"--test", "expected_url":"https://user:password@example.invalid/repo", "recurse_submodules":false});
        assert_eq!(backend.read(route(json!({"method":"renderer_remote_head_preview", "request":unsupported})).unwrap()).unwrap()["kind"], "unsupported");
        assert!(route(json!({"method":"stage", "paths":["file"]})).is_err());
        fs::write(target.join(".git/config"), "[broken\n").unwrap();
        assert!(backend.read(route(json!({"method":"renderer_remote_head_preview", "request":request})).unwrap()).is_err());
        fs::remove_dir_all(root).unwrap();
    }).unwrap().join().unwrap();
}

#[test]
#[cfg(unix)]
fn wry_fetches_reviewed_remote() {
    std::thread::Builder::new().stack_size(8 * 1024 * 1024).spawn(|| {
        let root = std::env::temp_dir().join(format!("desktop-wry-fetch-{}", uuid::Uuid::new_v4()));
        let source = root.join("source"); let target = root.join("target");
        fs::create_dir_all(&source).unwrap(); fs::create_dir(&target).unwrap();
        let git = |dir: &Path, args: &[&str]| { let out = Command::new("git").arg("-C").arg(dir).args(args).output().unwrap(); assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr)); String::from_utf8(out.stdout).unwrap().trim().to_owned() };
        git(&source, &["init", "-q", "-b", "main"]); git(&source, &["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "base"]);
        git(&target, &["init", "-q"]); let url = source.to_str().unwrap(); git(&target, &["remote", "add", "--", "--test", url]);
        let request = json!({"remote":"--test", "expected_url":url, "recurse_submodules":false, "report_progress":true});
        let backend = Backend::new(16).unwrap();
        let route = |operation: Value| backend.admit_git_info(vec![json!({"operation":{"type":"fetch_remote", "repository_path":target, "operation":operation}})]);
        assert!(route(json!({"method":"stage", "paths":["file"]})).is_err());
        let preview = backend.read(route(json!({"method":"renderer_fetch_preview", "request":request})).unwrap()).unwrap();
        assert!(backend.read(route(json!({"method":"renderer_fetch", "request":request, "basis":"bad"})).unwrap()).is_err());
        let (sender, receiver) = std::sync::mpsc::channel();
        let progress = Arc::new(move |event| { let _ = sender.send(event); });
        let result = backend.read_with_progress(route(json!({"method":"renderer_fetch", "request":request, "basis":preview["basis"]})).unwrap(), Some(progress)).unwrap();
        assert_eq!(result["code"], 0);
        assert!(receiver.try_iter().any(|event| matches!(event, desktop_backend::hook_progress::CommitEvent::FetchOutput { stream: "stderr", .. })));
        assert_eq!(git(&target, &["rev-parse", "refs/remotes/--test/main"]), git(&source, &["rev-parse", "HEAD"]));
        fs::remove_dir_all(root).unwrap();
    }).unwrap().join().unwrap();
}

#[test]
#[cfg(unix)]
fn wry_pushes_reviewed_branch_and_tag() {
    std::thread::Builder::new().stack_size(8 * 1024 * 1024).spawn(|| {
        let root = std::env::temp_dir().join(format!("desktop-wry-push-{}", uuid::Uuid::new_v4()));
        let source = root.join("source"); let target = root.join("remote.git");
        fs::create_dir_all(&source).unwrap(); fs::create_dir(&target).unwrap();
        let git = |dir: &Path, args: &[&str]| { let out = Command::new("git").arg("-C").arg(dir).args(args).output().unwrap(); assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr)); String::from_utf8(out.stdout).unwrap().trim().to_owned() };
        git(&source, &["init", "-q", "-b", "main"]); git(&source, &["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "base"]); git(&source, &["tag", "v1"]);
        git(&target, &["init", "--bare", "-q"]); let url = target.to_str().unwrap(); git(&source, &["remote", "add", "origin", url]);
        let request = json!({"remote":"origin", "expected_url":url, "local_branch":"main", "remote_branch":null, "tags":["v1"], "force_with_lease":false, "no_verify":false, "report_progress":true, "require_hook_callbacks":true});
        let backend = Backend::new(16).unwrap();
        let route = |operation: Value| backend.admit_git_info(vec![json!({"operation":{"type":"fetch_remote", "repository_path":source, "operation":operation}})]);
        let preview = backend.read(route(json!({"method":"renderer_push_preview", "request":request})).unwrap()).unwrap();
        assert!(backend.read(route(json!({"method":"renderer_push", "request":request, "basis":"bad"})).unwrap()).is_err());
        let (sender, receiver) = std::sync::mpsc::channel();
        let progress = Arc::new(move |event| { let _ = sender.send(event); });
        let result = backend.read_with_progress(route(json!({"method":"renderer_push", "request":request, "basis":preview["basis"]})).unwrap(), Some(progress)).unwrap();
        assert_eq!(result["code"], 0);
        assert!(receiver.try_iter().any(|event| matches!(event, desktop_backend::hook_progress::CommitEvent::FetchOutput { stream: "stderr", .. })));
        assert_eq!(git(&target, &["rev-parse", "refs/heads/main"]), git(&source, &["rev-parse", "HEAD"]));
        assert_eq!(git(&target, &["rev-parse", "refs/tags/v1"]), git(&source, &["rev-parse", "HEAD"]));
        let previous = git(&target, &["rev-parse", "refs/heads/main"]);
        git(&source, &["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "next"]);
        let hook = source.join(".git/hooks/pre-push");
        fs::write(&hook, "#!/bin/sh\nexit 1\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        let preview = backend.read(route(json!({"method":"renderer_push_preview", "request":request})).unwrap()).unwrap();
        let (sender, receiver) = std::sync::mpsc::channel();
        let progress = Arc::new(move |event| { let _ = sender.send(event); });
        let blocked = backend.read_with_progress(route(json!({"method":"renderer_push", "request":request, "basis":preview["basis"]})).unwrap(), Some(progress)).unwrap();
        assert_ne!(blocked["code"], 0);
        let statuses: Vec<_> = receiver.try_iter().filter_map(|event| match event { desktop_backend::hook_progress::CommitEvent::Hook(event) if event.hook_name == "pre-push" => Some(event.status), _ => None }).collect();
        assert_eq!(statuses, ["started", "failed"]);
        assert_eq!(git(&target, &["rev-parse", "refs/heads/main"]), previous);
        fs::remove_dir_all(root).unwrap();
    }).unwrap().join().unwrap();
}

#[test]
fn wry_fast_forwards_reviewed_tracking_branches() {
    std::thread::Builder::new().stack_size(8 * 1024 * 1024).spawn(|| {
        let root = std::env::temp_dir().join(format!("desktop-wry-ff-{}", uuid::Uuid::new_v4())); fs::create_dir(&root).unwrap();
        let git = |args: &[&str]| { let out = Command::new("git").arg("-C").arg(&root).args(args).output().unwrap(); assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr)); String::from_utf8(out.stdout).unwrap().trim().to_owned() };
        git(&["init", "-q", "-b", "main"]); git(&["config", "user.name", "Test"]); git(&["config", "user.email", "test@example.invalid"]); git(&["config", "commit.gpgsign", "false"]);
        fs::write(root.join("file"), "base\n").unwrap(); git(&["add", "file"]); git(&["commit", "-qm", "base"]); let old = git(&["rev-parse", "HEAD"]); git(&["branch", "tracking", &old]);
        fs::write(root.join("file"), "next\n").unwrap(); git(&["commit", "-qam", "next"]); let new = git(&["rev-parse", "HEAD"]);
        git(&["config", "remote.origin.url", "https://example.invalid/repo"]); git(&["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]); git(&["config", "branch.tracking.remote", "origin"]); git(&["config", "branch.tracking.merge", "refs/heads/topic"]); git(&["update-ref", "refs/remotes/origin/topic", &new]);
        fs::write(root.join(".git/FETCH_HEAD"), "keep\n").unwrap();
        let request = json!({"branches":[{"ref":"refs/heads/tracking","sha":old,"upstream_ref":"refs/remotes/origin/topic","upstream_sha":new}],"recurse_submodules":false});
        let backend = Backend::new(16).unwrap();
        let route = |operation: Value| backend.admit_git_info(vec![json!({"operation":{"type":"fast_forward_branches","repository_path":root,"operation":operation}})]);
        assert!(route(json!({"method":"stage","paths":["file"]})).is_err());
        let preview = backend.read(route(json!({"method":"renderer_fast_forward_preview","request":request})).unwrap()).unwrap();
        assert!(backend.read(route(json!({"method":"renderer_fast_forward","request":request,"basis":"bad"})).unwrap()).is_err());
        let result = backend.read(route(json!({"method":"renderer_fast_forward","request":request,"basis":preview["basis"]})).unwrap()).unwrap();
        assert_eq!(result["code"], 0);
        assert_eq!(git(&["rev-parse", "tracking"]), new);
        assert_eq!(fs::read(root.join(".git/FETCH_HEAD")).unwrap(), b"keep\n");
        fs::remove_dir_all(root).unwrap();
    }).unwrap().join().unwrap();
}

#[test]
fn wry_reads_last_fetch_for_selected_repository() {
    std::thread::Builder::new()
        .stack_size(8 * 1024 * 1024)
        .spawn(|| {
            let root = std::env::temp_dir()
                .join(format!("desktop-wry-last-fetch-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&root).unwrap();
            assert!(
                Command::new("git")
                    .args(["init", "-q"])
                    .arg(&root)
                    .status()
                    .unwrap()
                    .success()
            );
            let backend = Backend::new(4).unwrap();
            let read = || {
                backend
                    .read_args(vec![
                        json!({"repository_path":root,"method":"renderer_last_fetch"}),
                    ])
                    .unwrap()
            };
            assert_eq!(read()["kind"], "unavailable");
            fs::write(root.join(".git/FETCH_HEAD"), "").unwrap();
            assert_eq!(read()["kind"], "empty");
            fs::write(root.join(".git/FETCH_HEAD"), "fetch\n").unwrap();
            assert_eq!(read()["kind"], "fetched");
            fs::remove_dir_all(root).unwrap();
        })
        .unwrap()
        .join()
        .unwrap();
}

#[test]
fn wry_reads_apply_rebase_progress() {
    std::thread::Builder::new()
        .stack_size(8 * 1024 * 1024)
        .spawn(|| {
            let root = std::env::temp_dir()
                .join(format!("desktop-wry-apply-rebase-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&root).unwrap();
            assert!(
                Command::new("git")
                    .args(["init", "-q"])
                    .arg(&root)
                    .status()
                    .unwrap()
                    .success()
            );
            let apply = root.join(".git/rebase-apply");
            fs::create_dir(&apply).unwrap();
            fs::write(
                root.join(".git/REBASE_HEAD"),
                format!("{}\n", "a".repeat(40)),
            )
            .unwrap();
            for (name, content) in [
                ("rebasing", ""),
                ("orig-head", "original\n"),
                ("head-name", "refs/heads/topic\n"),
                ("onto", "base\n"),
                ("next", "2\n"),
                ("last", "3\n"),
            ] {
                fs::write(apply.join(name), content).unwrap();
            }
            let backend = Backend::new(4).unwrap();
            let state = backend
                .read_args(vec![
                    json!({"repository_path":root,"method":"renderer_rebase_state"}),
                ])
                .unwrap();
            assert_eq!(state["backend"], "apply");
            assert_eq!(state["progress"]["branch"], "refs/heads/topic\n");
            assert_eq!(state["progress"]["current"], "2\n");
            assert_eq!(state["progress"]["total"], "3\n");
            fs::remove_dir_all(root).unwrap();
        })
        .unwrap()
        .join()
        .unwrap();
}

#[test]
fn wry_resets_a_reviewed_commit() {
    std::thread::Builder::new().stack_size(8 * 1024 * 1024).spawn(|| {
        let root = std::env::temp_dir().join(format!("desktop-wry-reset-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let git = |args: &[&str]| { let out = Command::new("git").arg("-C").arg(&root).args(args).output().unwrap(); assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr)); String::from_utf8(out.stdout).unwrap().trim().to_owned() };
        git(&["init", "-q", "-b", "main"]); git(&["config", "user.name", "Test"]); git(&["config", "user.email", "test@example.invalid"]); git(&["config", "commit.gpgsign", "false"]);
        fs::write(root.join("file"), "base\n").unwrap(); git(&["add", "file"]); git(&["commit", "-qm", "base"]);
        let target = git(&["rev-parse", "HEAD"]);
        fs::write(root.join("file"), "new\n").unwrap(); git(&["commit", "-qam", "new"]); let head = git(&["rev-parse", "HEAD"]);
        fs::write(root.join("file"), "local\n").unwrap();
        let backend = Backend::new(16).unwrap();
        let request = json!({"target":target,"head":head,"branch":"refs/heads/main","undo":true});
        let route = |operation: Value| backend.admit_git_info(vec![json!({"operation":{"type":"mixed_reset","repository_path":root,"operation":operation}})]);
        assert!(route(json!({"method":"stage","paths":["file"]})).is_err());
        let preview = backend.read(route(json!({"method":"renderer_mixed_reset_preview","request":request})).unwrap()).unwrap();
        assert!(backend.read(route(json!({"method":"renderer_mixed_reset","request":request,"basis":"bad"})).unwrap()).is_err());
        let result = backend.read(route(json!({"method":"renderer_mixed_reset","request":request,"basis":preview["basis"]})).unwrap()).unwrap();
        assert_eq!(result["code"], 0);
        assert_eq!(git(&["rev-parse", "HEAD"]), target);
        assert_eq!(git(&["show", ":file"]), "base");
        assert_eq!(fs::read(root.join("file")).unwrap(), b"local\n");
        let hard = |operation: Value| backend.admit_git_info(vec![json!({"operation":{"type":"reset","repository_path":root,"operation":operation}})]);
        assert!(hard(json!({"method":"stage","paths":["file"]})).is_err());
        let preview = backend.read(hard(json!({"method":"renderer_reset_preview","target":"HEAD","mode":"hard"})).unwrap()).unwrap();
        assert!(backend.read(hard(json!({"method":"renderer_reset","target":"HEAD","mode":"hard","basis":"bad"})).unwrap()).is_err());
        let result = backend.read(hard(json!({"method":"renderer_reset","target":"HEAD","mode":"hard","basis":preview["basis"]})).unwrap()).unwrap();
        assert_eq!(result["code"], 0);
        assert_eq!(fs::read(root.join("file")).unwrap(), b"base\n");
        fs::remove_dir_all(root).unwrap();
    }).unwrap().join().unwrap();
}

#[test]
fn wry_continues_reviewed_rebase() {
    std::thread::Builder::new().stack_size(8 * 1024 * 1024).spawn(|| {
        let root = std::env::temp_dir().join(format!("desktop-wry-rebase-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let run = |args: &[&str]| Command::new("git").arg("-C").arg(&root).args(args).output().unwrap();
        let git = |args: &[&str]| { let out = run(args); assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr)); String::from_utf8(out.stdout).unwrap().trim().to_owned() };
        git(&["init", "-q", "-b", "main"]);
        git(&["config", "user.name", "Test"]); git(&["config", "user.email", "test@example.invalid"]);
        fs::write(root.join("file"), "base\n").unwrap(); git(&["add", "file"]); git(&["commit", "-qm", "base"]);
        git(&["switch", "-qc", "source"]);
        fs::write(root.join("file"), "source\n").unwrap(); git(&["commit", "-qam", "source"]);
        let target = git(&["rev-parse", "HEAD"]);
        git(&["switch", "-q", "main"]);
        fs::write(root.join("file"), "main\n").unwrap(); git(&["commit", "-qam", "main"]);
        let base = git(&["rev-parse", "HEAD"]);
        git(&["switch", "-q", "source"]);
        let backend = Backend::new(16).unwrap();
        let start = |operation: Value| backend.admit_git_info(vec![json!({"operation":{"type":"start_rebase","repository_path":root,"operation":operation}})]);
        let request = json!({"base_ref":"refs/heads/main","base_head":base,"target_ref":"refs/heads/source","target_head":target,"current_head":target,"current_branch":"refs/heads/source"});
        assert!(start(json!({"method":"stage","paths":["file"]})).is_err());
        let preview = backend.read(start(json!({"method":"renderer_rebase_start_preview","request":request})).unwrap()).unwrap();
        assert!(backend.read(start(json!({"method":"renderer_rebase_start","request":request,"basis":"bad"})).unwrap()).is_err());
        let started = backend.read(start(json!({"method":"renderer_rebase_start","request":request,"basis":preview["basis"]})).unwrap()).unwrap();
        assert_eq!(started["outcome"], "conflict");
        fs::write(root.join("file"), "resolved\n").unwrap(); git(&["add", "file"]);
        let route = |operation: Value| backend.admit_git_info(vec![json!({"operation":{"type":"continue_rebase","repository_path":root,"operation":operation}})]);
        assert!(route(json!({"method":"stage","paths":["file"]})).is_err());
        let preview = backend.read(route(json!({"method":"renderer_rebase_continue_preview","expected":target})).unwrap()).unwrap();
        assert!(backend.read(route(json!({"method":"renderer_rebase_continue","expected":target,"basis":"bad","empty":false,"no_verify":false})).unwrap()).is_err());
        let result = backend.read(route(json!({"method":"renderer_rebase_continue","expected":target,"basis":preview["basis"],"empty":false,"no_verify":false})).unwrap()).unwrap();
        assert_eq!(result["outcome"], "complete");
        assert_eq!(git(&["show", "HEAD:file"]), "resolved");
        fs::remove_dir_all(root).unwrap();
    }).unwrap().join().unwrap();
}

#[test]
fn wry_continues_reviewed_cherry_pick() {
    std::thread::Builder::new().stack_size(8 * 1024 * 1024).spawn(|| {
        use std::{fs, process::Command};
        let root = std::env::temp_dir().join(format!("desktop-wry-pick-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let run = |args: &[&str]| Command::new("git").arg("-C").arg(&root).args(args).output().unwrap();
        let git = |args: &[&str]| { let out = run(args); assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr)); String::from_utf8(out.stdout).unwrap().trim().to_owned() };
        git(&["init", "-q", "-b", "main"]);
        git(&["config", "user.name", "Test"]);
        git(&["config", "user.email", "test@example.invalid"]);
        fs::write(root.join("file"), "base\n").unwrap();
        git(&["add", "file"]); git(&["commit", "-qm", "base"]);
        git(&["switch", "-qc", "source"]);
        fs::write(root.join("file"), "source\n").unwrap(); git(&["commit", "-qam", "source"]);
        let target = git(&["rev-parse", "HEAD"]);
        git(&["switch", "-q", "main"]);
        fs::write(root.join("file"), "destination\n").unwrap(); git(&["commit", "-qam", "destination"]);
        let head = git(&["rev-parse", "HEAD"]);
        let backend = Backend::new(16).unwrap();
        let start = |operation: Value| backend.admit_git_info(vec![json!({"operation":{"type":"start_cherry_pick","repository_path":root,"operation":operation}})]);
        assert!(start(json!({"method":"stage","paths":["file"]})).is_err());
        let preview = backend.read(start(json!({"method":"renderer_cherry_pick_start_preview","commits":[target],"expected_head":head,"expected_branch":"refs/heads/main"})).unwrap()).unwrap();
        assert!(backend.read(start(json!({"method":"renderer_cherry_pick_start","commits":[target],"expected_head":head,"expected_branch":"refs/heads/main","basis":"bad"})).unwrap()).is_err());
        let pick = backend.read(start(json!({"method":"renderer_cherry_pick_start","commits":[target],"expected_head":head,"expected_branch":"refs/heads/main","basis":preview["basis"]})).unwrap()).unwrap();
        assert_eq!(pick["outcome"], "conflict");
        fs::write(root.join("file"), "resolution\n").unwrap(); git(&["add", "file"]);
        let route = |operation: Value| backend.admit_git_info(vec![json!({"operation":{"type":"continue_cherry_pick","repository_path":root,"operation":operation}})]);
        assert!(route(json!({"method":"stage","paths":["file"]})).is_err());
        let preview = backend.read(route(json!({"method":"renderer_cherry_pick_continue_preview","expected":target})).unwrap()).unwrap();
        let basis = preview["basis"].as_str().unwrap();
        assert!(backend.read(route(json!({"method":"renderer_cherry_pick_continue","expected":target,"basis":"bad","empty":false})).unwrap()).is_err());
        let result = backend.read(route(json!({"method":"renderer_cherry_pick_continue","expected":target,"basis":basis,"empty":false})).unwrap()).unwrap();
        assert_eq!(result["outcome"], "complete");
        assert_eq!(git(&["show", "HEAD:file"]), "resolution");
        fs::remove_dir_all(root).unwrap();
    }).unwrap().join().unwrap();
}

#[cfg(unix)]
#[test]
fn wry_resolves_a_reviewed_conflict_and_retains_undo() {
    std::thread::Builder::new().stack_size(8 * 1024 * 1024).spawn(|| {
        use std::{fs, process::Command};
        let root = std::env::temp_dir().join(format!("desktop-wry-conflict-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let git = |args: &[&str]| {
            let result = Command::new("git").arg("-C").arg(&root).args(args).output().unwrap();
            assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
            result.stdout
        };
        git(&["init", "-q"]);
        git(&["config", "user.name", "Test"]);
        git(&["config", "user.email", "test@example.invalid"]);
        fs::write(root.join("file"), "base\n").unwrap();
        git(&["add", "file"]); git(&["commit", "-qm", "base"]);
        git(&["checkout", "-qb", "side"]);
        fs::write(root.join("file"), "side\n").unwrap();
        git(&["commit", "-qam", "side"]);
        let source_head = String::from_utf8(git(&["rev-parse", "HEAD"])).unwrap().trim().to_owned();
        git(&["checkout", "-q", "-"]);
        fs::write(root.join("file"), "main\n").unwrap();
        git(&["commit", "-qam", "main"]);
        let backend = Backend::new(16).unwrap();
        let current_head = String::from_utf8(git(&["rev-parse", "HEAD"])).unwrap().trim().to_owned();
        let current_ref = String::from_utf8(git(&["symbolic-ref", "HEAD"])).unwrap().trim().to_owned();
        let request = json!({"source_ref":"refs/heads/side","source_head":source_head,"current_ref":current_ref,"current_head":current_head,"squash":false,"no_verify":false});
        let start = |operation: Value| backend.admit_git_info(vec![json!({"operation":{"type":"start_merge","repository_path":root,"operation":operation}})]);
        assert!(start(json!({"method":"stage","paths":["file"]})).is_err());
        let preview = backend.read(start(json!({"method":"renderer_merge_start_preview","request":request})).unwrap()).unwrap();
        assert!(backend.read(start(json!({"method":"renderer_merge_start","request":request,"basis":"bad"})).unwrap()).is_err());
        let result = backend.read(start(json!({"method":"renderer_merge_start","request":request,"basis":preview["basis"]})).unwrap()).unwrap();
        assert_eq!(result["outcome"], "conflict");
        let call = |operation: Value| backend.read(backend.admit_git_info(vec![json!({"operation":{"type":"reviewed_discard","repository_path":root,"operation":operation}})]).unwrap());
        let detail = call(json!({"method":"conflict_detail","path":"file"})).unwrap();
        let basis = detail["basis"].as_str().unwrap();
        let result = call(json!({"method":"resolve_conflict","path":"file","basis":basis,"choice":"ours"})).unwrap();
        assert_eq!(result["code"], 0);
        assert!(result["undo_id"].is_string());
        assert_eq!(fs::read(root.join("file")).unwrap(), b"main\n");
        assert!(git(&["ls-files", "--unmerged", "--", "file"]).is_empty());
        let abort = |kind: &str, action: &str| backend.admit_git_info(vec![json!({"operation":{"type":"abort_git_operation","repository_path":root,"operation":{"method":"recover","kind":kind,"action":action}}})]);
        assert!(abort("merge", "continue").is_err());
        assert!(abort("revert", "abort").is_err());
        assert!(backend.read(abort("rebase", "abort").unwrap()).is_err());
        assert_eq!(backend.read(abort("merge", "abort").unwrap()).unwrap()["code"], 0);
        assert!(!root.join(".git/MERGE_HEAD").exists());
        assert_eq!(fs::read(root.join("file")).unwrap(), b"main\n");
        assert!(!Command::new("git").arg("-C").arg(&root).args(["merge", "side"]).output().unwrap().status.success());
        fs::write(root.join("file"), "resolved\n").unwrap();
        git(&["add", "file"]);
        let finish = |operation: Value| backend.admit_git_info(vec![json!({"operation":{"type":"finish_merge_commit","repository_path":root,"operation":operation}})]);
        assert!(finish(json!({"method":"recover","kind":"merge","action":"abort"})).is_err());
        use std::os::unix::fs::PermissionsExt;
        let hook = root.join(".git/hooks/pre-commit");
        fs::write(&hook, "#!/bin/sh\nexit 1\n").unwrap();
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o700)).unwrap();
        let rejected = backend.read(finish(json!({"method":"renderer_finish_merge_commit"})).unwrap()).unwrap();
        assert_ne!(rejected["code"], 0);
        assert!(root.join(".git/MERGE_HEAD").exists());
        fs::remove_file(hook).unwrap();
        let result = backend.read(finish(json!({"method":"renderer_finish_merge_commit"})).unwrap()).unwrap();
        assert_eq!(result["code"], 0, "{result}");
        let parents = String::from_utf8(git(&["rev-list", "--parents", "-n", "1", "HEAD"])).unwrap();
        assert_eq!(parents.split_whitespace().count(), 3);
        let head = String::from_utf8(git(&["rev-parse", "HEAD"])).unwrap().trim().to_owned();
        let branch = String::from_utf8(git(&["symbolic-ref", "HEAD"])).unwrap().trim().to_owned();
        fs::write(root.join(".git/SQUASH_MSG"), "squash\n").unwrap();
        fs::write(root.join("file"), "changed\n").unwrap();
        let squash = |expected_head: &str| backend.admit_git_info(vec![json!({"operation":{"type":"abort_git_operation","repository_path":root,"operation":{"method":"renderer_abort_squash","expected_head":expected_head,"expected_branch":branch}}})]).unwrap();
        assert!(backend.read(squash(&"0".repeat(head.len()))).is_err());
        assert_eq!(fs::read(root.join("file")).unwrap(), b"changed\n");
        assert_eq!(backend.read(squash(&head)).unwrap()["code"], 0);
        assert_eq!(fs::read(root.join("file")).unwrap(), b"resolved\n");
        assert!(!root.join(".git/SQUASH_MSG").exists());
        fs::remove_dir_all(root).unwrap();
    }).unwrap().join().unwrap();
}
