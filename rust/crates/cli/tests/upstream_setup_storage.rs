//! Verified upstream setup integration tests.
#![cfg(unix)]
mod upstream_setup_support;
use upstream_setup_support::*;

#[test]
fn malformed_and_unsafe_repository_storage_is_never_overwritten() {
    let s = fixture();
    let repo = verified_missing(&s, "storage", &[]);
    let record = repo.join(".git/desktop-repository.json");
    let lock = repo.join(".git/desktop-repository.lock");
    let original = fs::read(&record).unwrap();
    let good: Value = serde_json::from_slice(&original).unwrap();
    for content in [
        b"{broken".to_vec(),
        vec![b'x'; 64 * 1024 + 1],
        {
            let mut v = good.clone();
            v["version"] = json!(2);
            v.to_string().into_bytes()
        },
        {
            let mut v = good.clone();
            v["repository_id"] = json!("0".repeat(64));
            v.to_string().into_bytes()
        },
        {
            let mut v = good.clone();
            v["unknown"] = json!(true);
            v.to_string().into_bytes()
        },
    ] {
        private_file(&record, &content);
        bounded_rpc(&s, &repo, "repository_context", json!({}), true);
        bounded_rpc(
            &s,
            &repo,
            "set_fork_contribution_target",
            json!({"target":"self"}),
            true,
        );
        assert_eq!(fs::read(&record).unwrap(), content);
    }
    private_file(&record, &original);
    let other = fork(&s, "foreign-storage", &[]);
    let other_record = other.join(".git/desktop-repository.json");
    private_file(&other_record, &original);
    bounded_rpc(&s, &other, "repository_context", json!({}), true);
    assert_eq!(fs::read(other_record).unwrap(), original);
    for (name, path) in [("record", &record), ("lock", &lock)] {
        let baseline = fs::read(path).unwrap();
        let outside = s.root.join(format!("outside-{name}"));
        private_file(&outside, &baseline);
        for fault in ["symlink", "fifo", "directory", "mode", "hardlink"] {
            fs::remove_file(path).unwrap();
            match fault {
                "symlink" => symlink(&outside, path).unwrap(),
                "fifo" => {
                    s.run("mkfifo", [path.as_os_str()], None, false);
                }
                "directory" => fs::create_dir(path).unwrap(),
                "mode" => {
                    private_file(path, &baseline);
                    fs::set_permissions(path, fs::Permissions::from_mode(0o644)).unwrap();
                }
                _ => fs::hard_link(&outside, path).unwrap(),
            }
            if name == "record" {
                bounded_rpc(&s, &repo, "repository_context", json!({}), true);
            } else {
                let out = bounded_rpc(&s, &repo, "repository_context", json!({}), false);
                assert_eq!(
                    serde_json::from_slice::<Value>(&out.stdout).unwrap()["status"],
                    "verified"
                );
            }
            bounded_rpc(
                &s,
                &repo,
                "set_fork_contribution_target",
                json!({"target":"self"}),
                true,
            );
            assert_eq!(fs::read(&outside).unwrap(), baseline);
            if name == "lock" {
                assert_eq!(fs::read(&record).unwrap(), original);
            }
            if fault == "directory" {
                fs::remove_dir(path).unwrap();
            } else {
                fs::remove_file(path).unwrap();
            }
            private_file(path, &baseline);
        }
    }
    assert_eq!(fs::read(&record).unwrap(), original);
    assert!(!fs::read_dir(record.parent().unwrap()).unwrap().any(|v| {
        let name = v.unwrap().file_name().to_string_lossy().into_owned();
        name.starts_with(".desktop-repository-") && name.ends_with(".tmp")
    }));
}
#[test]
fn missing_invalid_and_unsafe_repository_identity_markers_are_refused() {
    let s = fixture();
    let repo = verified_missing(&s, "marker-storage", &[]);
    let record = repo.join(".git/desktop-repository.json");
    let marker = repo.join(".git/desktop-repository.id");
    let original_record = fs::read(&record).unwrap();
    let original_marker = fs::read(&marker).unwrap();
    fs::remove_file(&marker).unwrap();
    bounded_rpc(&s, &repo, "repository_context", json!({}), true);
    bounded_rpc(
        &s,
        &repo,
        "set_fork_contribution_target",
        json!({"target":"self"}),
        true,
    );
    assert!(!marker.exists());
    assert_eq!(fs::read(&record).unwrap(), original_record);
    private_file(&marker, &original_marker);
    for content in [
        vec![],
        b"not-a-uuid".to_vec(),
        vec![b'x'; 1024],
        format!("{}\n", uuid::Uuid::new_v4()).into_bytes(),
    ] {
        private_file(&marker, &content);
        bounded_rpc(&s, &repo, "repository_context", json!({}), true);
        bounded_rpc(
            &s,
            &repo,
            "set_fork_contribution_target",
            json!({"target":"self"}),
            true,
        );
        assert_eq!(fs::read(&marker).unwrap(), content);
        assert_eq!(fs::read(&record).unwrap(), original_record);
    }
    private_file(&marker, &original_marker);
    let outside = s.root.join("outside-marker");
    private_file(&outside, &original_marker);
    for fault in ["symlink", "fifo", "directory", "mode", "hardlink"] {
        fs::remove_file(&marker).unwrap();
        match fault {
            "symlink" => symlink(&outside, &marker).unwrap(),
            "fifo" => {
                s.run("mkfifo", [marker.as_os_str()], None, false);
            }
            "directory" => fs::create_dir(&marker).unwrap(),
            "mode" => {
                private_file(&marker, &original_marker);
                fs::set_permissions(&marker, fs::Permissions::from_mode(0o644)).unwrap();
            }
            _ => fs::hard_link(&outside, &marker).unwrap(),
        }
        bounded_rpc(&s, &repo, "repository_context", json!({}), true);
        bounded_rpc(
            &s,
            &repo,
            "set_fork_contribution_target",
            json!({"target":"self"}),
            true,
        );
        assert_eq!(fs::read(&outside).unwrap(), original_marker);
        assert_eq!(fs::read(&record).unwrap(), original_record);
        if fault == "directory" {
            fs::remove_dir(&marker).unwrap();
        } else {
            fs::remove_file(&marker).unwrap();
        }
        private_file(&marker, &original_marker);
    }
    assert_eq!(
        s.rpc(&repo, "repository_context", json!({}))["status"],
        "verified"
    );
}
