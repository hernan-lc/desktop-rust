use super::*;
use serde_json::json;

fn snapshot_bytes(backend: &Backend, repository: &Path, snapshot: &Value) -> Vec<u8> {
    assert_eq!(snapshot["kind"], "snapshot");
    let id = snapshot["id"].as_str().unwrap();
    let size = snapshot["size"].as_u64().unwrap();
    let mut bytes = Vec::new();
    while (bytes.len() as u64) < size {
        let offset = bytes.len() as u64;
        let length = (size - offset).min(512 * 1024) as u32;
        let request = backend
            .admit_git_info(vec![json!({"operation":{"type":"reviewed_discard","repository_path":repository,"operation":{"method":"renderer_compare_diff_chunk","snapshot_id":id,"offset":offset,"length":length}}})])
            .unwrap();
        let chunk = backend.read(request).unwrap();
        assert_eq!(chunk["offset"], offset);
        assert_eq!(chunk["size"], size);
        bytes.extend(
            base64::Engine::decode(
                &base64::engine::general_purpose::STANDARD,
                chunk["data"].as_str().unwrap(),
            )
            .unwrap(),
        );
    }
    let release = backend
        .admit_git_info(vec![
            json!({"operation":{"type":"release_comparison_snapshot","snapshot_id":id}}),
        ])
        .unwrap();
    assert_eq!(backend.read(release).unwrap()["released"], true);
    bytes
}

#[test]
fn wry_release_changelog_operation_is_typed() {
    let operation: GitInfoOperation = serde_json::from_value(json!({
        "type": "release_changelog",
        "channel": "beta",
        "limit": 2
    }))
    .unwrap();
    assert!(matches!(
        operation,
        GitInfoOperation::ReleaseChangelog {
            channel: Some(desktop_backend::ReleaseNotesChannel::Beta),
            limit: Some(2)
        }
    ));
    assert!(
        serde_json::from_value::<GitInfoOperation>(json!({
            "type": "release_changelog",
            "channel": "stable",
            "limit": 2
        }))
        .is_err()
    );
}

#[test]
fn wry_reveal_repository_requires_a_registered_repository() {
    std::thread::Builder::new()
        .stack_size(8 * 1024 * 1024)
        .spawn(|| {
            use std::{fs, process::Command};
            let root =
                std::env::temp_dir().join(format!("desktop-wry-reveal-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&root).unwrap();
            assert!(
                Command::new("git")
                    .arg("-C")
                    .arg(&root)
                    .args(["init", "-q"])
                    .status()
                    .unwrap()
                    .success()
            );
            let request = json!({"operation":{"type":"reveal_repository","repository_path":root}});
            assert!(
                Backend::new(4)
                    .unwrap()
                    .admit_git_info(vec![request.clone()])
                    .is_err()
            );
            let registry = desktop_backend::Registry::new(root.join("registry.json"));
            let backend = Backend::new(4).unwrap().with_registry(registry);
            let job = backend.admit_git_info(vec![request]).unwrap();
            let error = backend.read(job).unwrap_err().to_string();
            assert!(error.contains("not saved"), "{error}");
            fs::remove_dir_all(root).unwrap();
        })
        .unwrap()
        .join()
        .unwrap();
}

#[test]
fn wry_ref_lock_context_is_typed_and_repository_scoped() {
    std::thread::Builder::new().stack_size(8 * 1024 * 1024).spawn(|| {
        use std::{fs, process::Command};
        let root = std::env::temp_dir().join(format!("desktop-wry-ref-lock-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let git = |args: &[&str]| {
            let output = Command::new("git").arg("-C").arg(&root).args(args).output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
            String::from_utf8(output.stdout).unwrap().trim().to_owned()
        };
        git(&["init", "-q", "-b", "main"]);
        git(&["config", "user.name", "Test"]);
        git(&["config", "user.email", "test@example.invalid"]);
        git(&["config", "commit.gpgsign", "false"]);
        fs::write(root.join("file"), "content\n").unwrap();
        git(&["add", "file"]);
        git(&["commit", "-qm", "commit"]);
        let head = git(&["rev-parse", "HEAD"]);
        let backend = Backend::new(8).unwrap();
        let context = backend.read_args(vec![json!({"repository_path":root,"method":"ref_lock_context","reference":"refs/heads/main","expected_value":head})]).unwrap();
        assert_eq!(context["matches"], true);
        assert_eq!(context["paths"].as_array().unwrap().len(), 2);
        assert!(backend.read_args(vec![json!({"repository_path":root,"method":"ref_lock_context","reference":"refs/heads/main"})]).is_err());
        assert!(backend.admit(vec![json!({"repository_path":root,"method":"status","expected_value":head})]).is_err());
        fs::remove_dir_all(root).unwrap();
    }).unwrap().join().unwrap();
}

#[test]
fn wry_assisted_commit_file_operations_are_typed_and_repository_scoped() {
    std::thread::Builder::new().stack_size(8 * 1024 * 1024).spawn(|| {
        use std::{fs, process::Command};
        let root = std::env::temp_dir().join(format!("desktop-wry-assisted-file-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        assert!(Command::new("git").arg("-C").arg(&root).args(["init","-q","-b","main"]).status().unwrap().success());
        let backend = Backend::new(8).unwrap();
        let admit = |operation: Value| {
            backend.admit_git_info(vec![json!({"operation":{"type":"assisted_commit_file","repository_path":root,"operation":operation}})])
        };
        assert!(admit(json!({"method":"status"})).is_err());
        // Admission passes; the typed operation rejects relative paths at run time.
        let relative = admit(json!({"method":"assisted_commit_lock_acquire","path":"relative.lock"})).unwrap();
        assert!(backend.read(relative).is_err());
        let lock = root.join(".git").join("index.lock");
        let acquired = backend
            .read(admit(json!({"method":"assisted_commit_lock_acquire","path":lock,"mode":0o644,"create_parent":true})).unwrap())
            .unwrap();
        let lock_id = acquired["lock_id"].as_u64().unwrap();
        assert!(lock.exists());
        backend.read(admit(json!({"method":"assisted_commit_lock_write","lock_id":lock_id,"data_base64":"aGVsbG8=","sync":true})).unwrap()).unwrap();
        let target = root.join(".git").join("index.staged");
        backend.read(admit(json!({"method":"assisted_commit_install_file","lock_id":lock_id,"target_path":target,"expected_pre_state":"missing"})).unwrap()).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"hello");
        for mode in ["versions", "mutable_file", "mutable_tree", "object_tree"] {
            let acquired = backend.read(admit(json!({"method":"assisted_commit_fence_capture", "paths":[target], "mode":mode, "budget":4096})).unwrap()).unwrap();
            let fence_id = &acquired["fence_id"];
            for _ in 0..2 {
                assert!(backend.read(admit(json!({"method":"assisted_commit_fence_verify", "fence_id":fence_id})).unwrap()).unwrap()["mismatched_path"].is_null());
            }
            assert_eq!(backend.read(admit(json!({"method":"assisted_commit_fence_release", "fence_id":fence_id})).unwrap()).unwrap(), json!({}));
            assert!(backend.read(admit(json!({"method":"assisted_commit_fence_verify", "fence_id":fence_id})).unwrap()).is_err());
        }
        assert!(admit(json!({"method":"assisted_commit_fence_capture", "paths":[target], "mode":"unknown", "budget":4096})).is_err());
        assert!(admit(json!({"method":"assisted_commit_fence_verify", "fence_id":12})).is_err());
        fs::remove_dir_all(root).unwrap();
    }).unwrap().join().unwrap();
}

#[test]
fn wry_assisted_commit_head_is_typed_and_repository_scoped() {
    std::thread::Builder::new()
        .stack_size(8 * 1024 * 1024)
        .spawn(|| {
            use std::{fs, process::Command};
            let root = std::env::temp_dir().join(format!(
                "desktop-wry-assisted-head-{}",
                uuid::Uuid::new_v4()
            ));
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
            git(&["init", "-q", "-b", "main"]);
            git(&["config", "user.name", "Test"]);
            git(&["config", "user.email", "test@example.invalid"]);
            git(&["config", "commit.gpgsign", "false"]);
            fs::write(root.join("file"), "content\n").unwrap();
            git(&["add", "file"]);
            git(&["commit", "-qm", "commit"]);
            let head = git(&["rev-parse", "HEAD"]);
            let backend = Backend::new(8).unwrap();
            let value = backend
                .read_args(vec![
                    json!({"repository_path":root,"method":"assisted_commit_head"}),
                ])
                .unwrap();
            assert_eq!(value["kind"], "ok");
            assert_eq!(value["ref"], "refs/heads/main");
            assert_eq!(value["sha"], head);
            assert!(value["git_dir"].as_str().unwrap().ends_with(".git"));
            assert_eq!(value["worktree_root"], root.to_string_lossy().as_ref());
            assert_eq!(value["ref_format"], "files");
            let safety = backend
                .read_args(vec![
                    json!({"repository_path":root,"method":"assisted_commit_safety"}),
                ])
                .unwrap();
            assert_eq!(safety["kind"], "ok");
            let entries = backend
                .read_args(vec![
                    json!({"repository_path":root,"method":"assisted_commit_index_entries"}),
                ])
                .unwrap();
            let encoded = entries["entries_base64"].as_str().unwrap();
            assert!(!encoded.is_empty() && encoded.len() % 4 == 0);
            let refs = backend
                .read_args(vec![
                    json!({"repository_path":root,"method":"assisted_commit_refs"}),
                ])
                .unwrap();
            assert!(refs["refs"].as_array().unwrap().iter().any(|reference| {
                reference["object_id"] == head && reference["name"] == "refs/heads/main"
            }));
            let config = backend
                .read_args(vec![
                    json!({"repository_path":root,"method":"assisted_commit_config"}),
                ])
                .unwrap();
            assert!(config["entries"].as_array().unwrap().iter().any(|entry| {
                entry["section"] == "user" && entry["name"] == "email"
            }));
            let index = backend
                .read_args(vec![
                    json!({"repository_path":root,"method":"assisted_commit_git_path","git_path":"index"}),
                ])
                .unwrap();
            assert!(index["path"].as_str().unwrap().ends_with(".git/index"));
            let tree = git(&["rev-parse", "HEAD^{tree}"]);
            let blob = git(&["rev-parse", "HEAD:file"]);
            let entry = backend
                .read_args(vec![
                    json!({"repository_path":root,"method":"assisted_commit_tree_entry","tree":tree,"path":"file"}),
                ])
                .unwrap();
            assert_eq!(entry["kind"], "entry");
            assert_eq!(entry["mode"], "100644");
            assert_eq!(entry["sha"], blob);
            let missing = backend
                .read_args(vec![
                    json!({"repository_path":root,"method":"assisted_commit_tree_entry","tree":tree,"path":"missing"}),
                ])
                .unwrap();
            assert_eq!(missing["kind"], "missing");
            let bytes = backend
                .read_args(vec![
                    json!({"repository_path":root,"method":"assisted_commit_blob","sha":blob}),
                ])
                .unwrap();
            assert_eq!(snapshot_bytes(&backend, &root, &bytes), b"content\n");
            let hashed = backend
                .read_args(vec![
                    json!({"repository_path":root,"method":"assisted_commit_hash_blob","bytes_base64":"aGVsbG8="}),
                ])
                .unwrap();
            assert_eq!(
                hashed["sha"],
                "b6fc4c620b67d95f953a5c1c1230aaab5db5a1b0"
            );
            let large = vec![b'x'; 25 * 1024];
            let large_base64 = base64::Engine::encode(
                &base64::engine::general_purpose::STANDARD,
                &large,
            );
            let inline_large = backend
                .read_args(vec![
                    json!({"repository_path":root,"method":"assisted_commit_hash_blob","bytes_base64":large_base64}),
                ])
                .unwrap();
            let upload = backend
                .read(backend.admit_git_info(vec![json!({"operation":{"type":"reviewed_discard","repository_path":root,"operation":{"method":"renderer_resolution_begin"}}})]).unwrap())
                .unwrap();
            let upload_id = upload["id"].as_str().unwrap();
            let mut offset = 0usize;
            for chunk in large.chunks(24 * 1024) {
                let data = base64::Engine::encode(
                    &base64::engine::general_purpose::STANDARD,
                    chunk,
                );
                offset += chunk.len();
                let appended = backend
                    .read(backend.admit_git_info(vec![json!({"operation":{"type":"reviewed_discard","repository_path":root,"operation":{"method":"renderer_resolution_append","snapshot_id":upload_id,"offset":offset-chunk.len(),"data":data}}})]).unwrap())
                    .unwrap();
                assert_eq!(appended["size"], offset);
            }
            let uploaded_large = backend
                .read_args(vec![
                    json!({"repository_path":root,"method":"assisted_commit_hash_blob","bytes_base64":"","snapshot_id":upload_id,"size":large.len()}),
                ])
                .unwrap();
            assert_eq!(uploaded_large["sha"], inline_large["sha"]);
            let diff_driver = backend
                .read_args(vec![
                    json!({"repository_path":root,"method":"assisted_commit_diff_driver","path":"file"}),
                ])
                .unwrap();
            assert_eq!(diff_driver["kind"], "safe");
            let empty_config = root.join("empty-config");
            fs::write(&empty_config, "").unwrap();
            let capture_config = backend
                .read_args(vec![
                    json!({"repository_path":root,"method":"assisted_commit_capture_config","environment":{"GIT_CONFIG_GLOBAL":empty_config,"GIT_CONFIG_SYSTEM":empty_config,"GIT_CONFIG_NOSYSTEM":"1","GIT_CONFIG":null}}),
                ])
                .unwrap();
            assert_eq!(capture_config["filter_output"], "");
            let tree_revision = backend
                .read_args(vec![
                    json!({"repository_path":root,"method":"assisted_commit_tree_revision","revision":head}),
                ])
                .unwrap();
            assert_eq!(tree_revision["tree"], tree);
            let reconstructed = backend
                .read_args(vec![
                    json!({"repository_path":root,"method":"assisted_commit_index_tree","base":null,"index_entries_base64":encoded,"include_index":true}),
                ])
                .unwrap();
            assert_eq!(reconstructed["tree"], tree);
            assert!(reconstructed["index_base64"].as_str().unwrap().len() > 8);
            let copied = backend
                .read_args(vec![
                    json!({"repository_path":root,"method":"assisted_commit_index_tree","base":tree,"entries":[{"path":"copy","mode":"100644","sha":blob}]}),
                ])
                .unwrap();
            assert_ne!(copied["tree"], tree);
            assert!(copied["index_base64"].is_null());
            let verified = backend
                .read_args(vec![
                    json!({"repository_path":root,"method":"assisted_commit_verify_created_commit","sha":head,"parent":null,"tree":tree,"environment":{"GIT_DIR":root.join(".git"),"GIT_INDEX_FILE":root.join(".git/index")}}),
                ])
                .unwrap();
            assert_eq!(verified["replacement_or_graft"], false);
            assert_eq!(verified["hook_index_tree"], tree);
            assert!(verified["object_base64"].as_str().unwrap().len() > 8);
            let validation = backend
                .read_args(vec![
                    json!({"repository_path":root,"method":"assisted_commit_validate_messages","initial_sha":null,"trees":[tree],"messages":["Validation subject\n\nValidation body\n"],"sign_off":false,"environment":{"GIT_DIR":root.join(".git"),"GIT_WORK_TREE":root,"GIT_OBJECT_DIRECTORY":root.join(".git/objects"),"GIT_INDEX_FILE":root.join(".git/index")}}),
                ])
                .unwrap();
            let validation_object = base64::Engine::decode(
                &base64::engine::general_purpose::STANDARD,
                validation["objects_base64"][0].as_str().unwrap(),
            )
            .unwrap();
            assert!(String::from_utf8_lossy(&validation_object)
                .contains("Validation subject"));
            let private_tip = backend
                .read_args(vec![
                    json!({"repository_path":root,"method":"assisted_commit_private_tip","environment":{"GIT_DIR":root.join(".git"),"GIT_WORK_TREE":root,"GIT_OBJECT_DIRECTORY":root.join(".git/objects"),"GIT_INDEX_FILE":root.join(".git/index")}}),
                ])
                .unwrap();
            assert_eq!(private_tip["sha"], head);
            fs::write(root.join("file"), "changed\n").unwrap();
            let certified = backend
                .read_args(vec![
                    json!({"repository_path":root,"method":"assisted_commit_certify_diff","base":head,"path":"file"}),
                ])
                .unwrap();
            let certified_bytes = snapshot_bytes(&backend, &root, &certified);
            assert!(String::from_utf8_lossy(&certified_bytes).contains("+changed"));
            git(&["add", "file"]);
            git(&["commit", "-qm", "second"]);
            let changed_tree = git(&["rev-parse", "HEAD^{tree}"]);
            let frozen = backend
                .read_args(vec![
                    json!({"repository_path":root,"method":"assisted_commit_frozen_diff","base":tree,"tree":changed_tree,"paths":["file"]}),
                ])
                .unwrap();
            let frozen_bytes = snapshot_bytes(&backend, &root, &frozen);
            assert!(String::from_utf8_lossy(&frozen_bytes).contains("+changed"));
            let conversion = backend
                .read_args(vec![
                    json!({"repository_path":root,"method":"assisted_commit_native_full_conversion","base":tree,"revision":head,"path":"file","bytes_base64":base64::Engine::encode(&base64::engine::general_purpose::STANDARD,b"converted\n"),"mode":"100644","filter_output":""}),
                ])
                .unwrap();
            assert!(conversion["sha"].as_str().unwrap().len() == 40);
            assert!(
                backend
                    .admit(vec![
                        json!({"repository_path":root,"method":"status","branch":"main"})
                    ])
                    .is_err()
            );
            fs::remove_dir_all(root).unwrap();
        })
        .unwrap()
        .join()
        .unwrap();
}
