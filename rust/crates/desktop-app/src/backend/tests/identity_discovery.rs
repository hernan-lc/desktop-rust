use super::*;

#[test]
fn trust_repository_uses_the_native_job() {
    const CHILD: &str = "DESKTOP_TEST_TRUST_CHILD";
    if let Some(root) = std::env::var_os(CHILD) {
        let root = std::path::PathBuf::from(root);
        let backend = Backend::new(4).unwrap();
        let query = || {
            backend.read_args(vec![
                json!({"repository_path":root,"method":"trust_repository"}),
            ])
        };
        assert_eq!(query().unwrap(), json!({"trusted":true}));
        let config = fs::read(root.join("global")).unwrap();
        assert_eq!(query().unwrap(), json!({"trusted":true}));
        assert_eq!(fs::read(root.join("global")).unwrap(), config);
        return;
    }
    let root = std::env::temp_dir().join(format!("desktop-trust-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    assert!(
        Command::new("git")
            .args(["init", "-q"])
            .current_dir(&root)
            .status()
            .unwrap()
            .success()
    );
    let output = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "backend::tests::identity_discovery::trust_repository_uses_the_native_job",
            "--nocapture",
        ])
        .env(CHILD, &root)
        .env("GIT_CONFIG_GLOBAL", root.join("global"))
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_TEST_ASSUME_DIFFERENT_OWNER", "1")
        .env_remove("GIT_CONFIG_COUNT")
        .env_remove("GIT_CONFIG_PARAMETERS")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{} {}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn global_identity_uses_isolated_git_config_and_validates_requests() {
    const CHILD: &str = "DESKTOP_WRY_IDENTITY_TEST_CHILD";
    if std::env::var_os(CHILD).is_some() {
        let backend = Backend::new(2).unwrap();
        let repository = PathBuf::from(std::env::var_os("HOME").unwrap()).join("repo");
        assert!(
            Command::new("git")
                .args(["init", "-q"])
                .arg(&repository)
                .status()
                .unwrap()
                .success()
        );
        let read_identity = |only_local: bool| {
            backend.read_args(vec![json!({"repository_path":repository,"method":"git_identity_value","key":"user.name","only_local":only_local})]).unwrap()
        };
        assert_eq!(read_identity(true), Value::Null);
        assert_eq!(read_identity(false), "Before");
        let local_id = uuid::Uuid::new_v4();
        let cancelled_local = backend.admit_git_info(vec![json!({"operation":{"type":"set_repository","repository_path":repository,"key":"user.name","value":"Must not write"},"request_id":local_id})]).unwrap();
        backend.cancel(&[json!({"request_id":local_id})]).unwrap();
        assert!(backend.read(cancelled_local).is_err());
        assert_eq!(read_identity(true), Value::Null);
        assert!(
            Command::new("git")
                .arg("-C")
                .arg(&repository)
                .args(["config", "--local", "user.name", "Local"])
                .status()
                .unwrap()
                .success()
        );
        assert_eq!(read_identity(true), "Local");
        assert!(backend.read_args(vec![json!({"repository_path":repository,"method":"git_identity_value","key":"credential.helper"})]).is_err());
        assert!(
            backend
                .read_args(vec![
                    json!({"repository_path":repository,"method":"status","key":"user.name"})
                ])
                .is_err()
        );
        let run = |operation: Value| {
            backend.read(
                backend
                    .admit_git_info(vec![json!({"operation":operation})])
                    .unwrap(),
            )
        };
        let first = run(json!({"type":"read"})).unwrap();
        let config_path = PathBuf::from(std::env::var_os("GIT_CONFIG_GLOBAL").unwrap());
        let saved_config = fs::read(&config_path).unwrap();
        fs::remove_file(&config_path).unwrap();
        assert_eq!(
            run(json!({"type":"global_config_path"}))
                .unwrap()
                .as_str()
                .unwrap(),
            config_path.to_str().unwrap()
        );
        assert!(config_path.is_file());
        fs::write(&config_path, saved_config).unwrap();
        let expected_version = Command::new("git").arg("--version").output().unwrap();
        assert!(expected_version.status.success());
        assert_eq!(
            run(json!({"type":"version"})).unwrap().as_str().unwrap(),
            String::from_utf8(expected_version.stdout)
                .unwrap()
                .trim()
                .strip_prefix("git version ")
                .unwrap()
        );
        assert_eq!(first["values"]["user.name"], "Before");
        assert_eq!(first["values"]["init.defaultbranch"], Value::Null);
        assert_eq!(
            run(json!({"type":"set","key":"init.defaultbranch","value":"trunk"})).unwrap()["values"]
                ["init.defaultbranch"],
            "trunk"
        );
        assert!(
            run(json!({"type":"set","key":"init.defaultbranch","value":"bad..branch"})).is_err()
        );
        assert_eq!(
            run(json!({"type":"read"})).unwrap()["values"]["init.defaultbranch"],
            "trunk"
        );
        assert!(first["values"].get("credential.helper").is_none());
        run(json!({"type":"set_repository","repository_path":repository,"key":"user.name","value":"Updated"})).unwrap();
        assert_eq!(read_identity(true), "Updated");
        run(json!({"type":"unset_repository","repository_path":repository,"key":"user.name"}))
            .unwrap();
        run(json!({"type":"unset_repository","repository_path":repository,"key":"user.name"}))
            .unwrap();
        assert_eq!(read_identity(true), Value::Null);
        assert_eq!(read_identity(false), "Before");
        assert!(backend.admit_git_info(vec![json!({"operation":{"type":"set_repository","repository_path":"relative","key":"user.name","value":"bad"}})]).is_err());
        assert!(backend.admit_git_info(vec![json!({"operation":{"type":"lfs_install_repository","repository_path":"relative","force":true}})]).is_err());
        #[cfg(unix)]
        if run(json!({"type":"lfs_status"})).unwrap()["available"] == true {
            use std::os::unix::fs::PermissionsExt;
            let hook = repository.join(".git/hooks/pre-push");
            fs::create_dir_all(hook.parent().unwrap()).unwrap();
            fs::write(&hook, "#!/bin/sh\necho custom-test-hook\n").unwrap();
            fs::set_permissions(&hook, fs::Permissions::from_mode(0o700)).unwrap();
            let conflict = run(
                json!({"type":"lfs_install_repository","repository_path":repository,"force":false}),
            )
            .unwrap();
            assert_eq!(conflict["error_kind"], "configuration");
            assert!(
                fs::read_to_string(&hook)
                    .unwrap()
                    .contains("custom-test-hook")
            );
            assert_eq!(run(json!({"type":"lfs_install_repository","repository_path":repository,"force":true})).unwrap()["code"], 0);
            assert!(
                fs::read_to_string(&hook)
                    .unwrap()
                    .contains("git lfs pre-push")
            );
        }
        assert!(backend.admit_git_info(vec![json!({"operation":{"type":"unset_repository","repository_path":repository,"key":"credential.helper"}})]).is_err());
        assert!(backend.admit_git_info(vec![json!({"operation":{"type":"set_repository","repository_path":repository,"key":"user.name"}})]).is_err());
        let updated = run(json!({"type":"set","key":"user.name","value":""})).unwrap();
        assert_eq!(updated["values"]["user.name"], "");
        assert_eq!(updated["values"]["user.email"], "before@example.invalid");
        assert!(
            backend
                .admit_git_info(vec![
                    json!({"operation":{"type":"set","key":"credential.helper","value":"unsafe"}})
                ])
                .is_err()
        );
        assert!(
            backend
                .admit_git_info(vec![json!({"operation":{"type":"read","extra":true}})])
                .is_err()
        );
        let id = uuid::Uuid::new_v4();
        let job = backend.admit_git_info(vec![json!({"operation":{"type":"set","key":"user.name","value":"Should not write"},"request_id":id})]).unwrap();
        assert!(
            backend
                .admit_git_info(vec![json!({"operation":{"type":"read"},"request_id":id})])
                .is_err()
        );
        backend.cancel(&[json!({"request_id":id})]).unwrap();
        assert!(backend.read(job).is_err());
        let released = backend
            .admit_git_info(vec![json!({"operation":{"type":"read"},"request_id":id})])
            .unwrap();
        assert!(backend.read(released).is_ok());
        assert_eq!(
            run(json!({"type":"read"})).unwrap()["values"]["user.name"],
            ""
        );
        return;
    }
    let root = std::env::temp_dir().join(format!("desktop-wry-identity-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("gitconfig"), "[user]\n name = Before\n email = before@example.invalid\n[credential]\n helper = secret-fixture\n").unwrap();
    let child = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "backend::tests::identity_discovery::global_identity_uses_isolated_git_config_and_validates_requests",
            "--nocapture",
        ])
        .env(CHILD, "1")
        .env("HOME", &root)
        .env("GIT_CONFIG_GLOBAL", root.join("gitconfig"))
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_EDITOR", "false")
        .env_remove("GIT_CONFIG_PARAMETERS")
        .env_remove("GIT_CONFIG_COUNT")
        .output()
        .unwrap();
    assert!(
        child.status.success(),
        "{}",
        String::from_utf8_lossy(&child.stderr)
    );
    let config = fs::read_to_string(root.join("gitconfig")).unwrap();
    assert!(config.contains("helper = secret-fixture"));
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn repository_type_can_inspect_unselected_paths() {
    let root = std::env::temp_dir().join(format!("desktop-discovery-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(root.join("nested")).unwrap();
    let status = Command::new("git")
        .args(["init", "-q"])
        .current_dir(&root)
        .status()
        .unwrap();
    assert!(status.success());
    let backend = Backend::new(4).unwrap();
    let query = |path: &Path| {
        backend.read_args(vec![
            json!({"repository_path":path,"method":"repository_type"}),
        ])
    };
    let directory = |path: &Path| {
        backend.read_args(vec![
            json!({"repository_path":path,"method":"directory_exists"}),
        ])
    };
    assert_eq!(directory(&root).unwrap(), true);
    assert_eq!(directory(&root.join("missing")).unwrap(), false);
    assert_eq!(directory(&root.join(".git/HEAD")).unwrap(), false);
    let exists = |path: &Path| {
        backend.read_args(vec![json!({"repository_path":path,"method":"path_exists"})])
    };
    assert_eq!(exists(&root).unwrap(), true);
    assert_eq!(exists(&root.join("missing")).unwrap(), false);
    assert_eq!(exists(&root.join(".git/HEAD")).unwrap(), true);
    let canonical = |path: &Path| {
        backend.read_args(vec![
            json!({"repository_path":path,"method":"canonical_mutation_path"}),
        ])
    };
    let canonical_value = canonical(&root.join("nested/new/deep")).unwrap();
    let canonical_path = Path::new(canonical_value.as_str().unwrap());
    assert_eq!(canonical_path.file_name().unwrap(), "deep");
    assert_eq!(canonical_path.parent().unwrap().file_name().unwrap(), "new");
    assert_eq!(
        fs::canonicalize(canonical_path.parent().unwrap().parent().unwrap()).unwrap(),
        fs::canonicalize(root.join("nested")).unwrap()
    );
    assert!(canonical(&root.join(".git/HEAD/child")).is_err());
    assert_eq!(
        query(&root.join("nested")).unwrap(),
        json!({"kind":"regular","topLevelWorkingDirectory":root,"gitDir":root.join(".git")})
    );
    assert_eq!(
        query(&root.join("missing")).unwrap(),
        json!({"kind":"missing"})
    );
    assert!(
        backend
            .read_args(vec![
                json!({"repository_path":root.join("missing"),"method":"trust_repository"})
            ])
            .is_err()
    );
    assert!(
        backend
            .read_args(vec![
                json!({"repository_path":root,"method":"repository_type","range":"HEAD"})
            ])
            .is_err()
    );
    fs::remove_dir_all(root).unwrap();
}
