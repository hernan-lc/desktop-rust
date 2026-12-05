use super::*;
use std::ffi::OsString;

#[test]
fn ordinary_clone_rejects_sensitive_destinations_before_creation() {
    let fixture = RegistryFixture::new();
    let home = fixture.directory.join("home");
    let app_data = fixture.directory.join("app-data");
    fs::create_dir(&home).unwrap();
    fs::create_dir(&app_data).unwrap();
    for path in [
        home.clone(),
        home.join(".ssh/repository"),
        home.join(".SSH/repository"),
        home.join(".gnupg/repository"),
        home.join(".config/git/repository"),
        home.join(".cOnFiG/git/repository"),
        home.join(".gitconfig/repository"),
        app_data.join("repository"),
    ] {
        assert!(
            ensure_ordinary_clone_destination(&path, Some(&home), Some(&app_data)).is_err(),
            "{}",
            path.display()
        );
    }
    assert!(
        ensure_ordinary_clone_destination(
            &home.join("projects/repository"),
            Some(&home),
            Some(&app_data)
        )
        .is_ok()
    );
    assert!(
        ensure_ordinary_clone_destination(
            &home.join(".ssh-backup/repository"),
            Some(&home),
            Some(&app_data)
        )
        .is_ok()
    );
    assert!(!home.join(".ssh").exists());
    assert!(!home.join("projects").exists());
}

#[test]
fn ordinary_clone_resolves_missing_parent_components() {
    let fixture = RegistryFixture::new();
    let home = fixture.directory.join("home");
    fs::create_dir(&home).unwrap();
    let path = home.join("new/../repository");
    assert_eq!(
        canonical_clone_candidate(&path).unwrap(),
        crate::display_canonical(home.join("repository"))
    );
    assert!(ensure_ordinary_clone_destination(&path, Some(&home), None).is_ok());
    assert!(!home.join("new").exists());
    assert!(!home.join("repository").exists());

    // Git's destination preparation may create these parents before
    // traversing `..`, even though the final path is outside `.ssh`.
    let through_sensitive = home.join(".ssh/new/../../repository");
    assert!(ensure_ordinary_clone_destination(&through_sensitive, Some(&home), None).is_err());
    assert!(!home.join(".ssh").exists());
}

#[cfg(unix)]
#[test]
fn ordinary_clone_resolves_symlinks_before_parent_components() {
    use std::os::unix::fs::symlink;
    let fixture = RegistryFixture::new();
    let outside = fixture.directory.join("outside");
    let target = outside.join("target");
    fs::create_dir_all(&target).unwrap();
    let alias = fixture.directory.join("alias");
    symlink(&target, &alias).unwrap();
    let candidate = alias.join("../repository");
    assert_eq!(
        canonical_clone_candidate(&candidate).unwrap(),
        outside.join("repository")
    );
}

#[cfg(unix)]
#[test]
fn ordinary_clone_rejects_symlink_aliases_of_sensitive_directories() {
    use std::os::unix::fs::{PermissionsExt, symlink};
    let fixture = RegistryFixture::new();
    let home = fixture.directory.join("home");
    let protected = fixture.directory.join("protected");
    fs::create_dir(&home).unwrap();
    fs::create_dir(&protected).unwrap();
    fs::create_dir(fixture.directory.join("elsewhere")).unwrap();
    symlink(&protected, home.join(".ssh")).unwrap();
    symlink(&protected, fixture.directory.join("alias")).unwrap();
    symlink(&home, fixture.directory.join("home-alias")).unwrap();
    #[cfg(not(target_os = "macos"))]
    symlink(fixture.directory.join("elsewhere"), home.join(".SSH")).unwrap();
    symlink(
        fixture.directory.join("elsewhere"),
        fixture.directory.join("appdata-alias"),
    )
    .unwrap();
    assert!(
        ensure_ordinary_clone_destination(
            &fixture.directory.join("alias/new/repo"),
            Some(&home),
            None
        )
        .is_err()
    );
    assert!(!protected.join("new").exists());
    assert!(
        ensure_ordinary_clone_destination(
            &fixture.directory.join("home-alias/.SSH/repo"),
            Some(&home),
            None
        )
        .is_err()
    );
    assert!(
        ensure_ordinary_clone_destination(
            &fixture.directory.join("elsewhere/repo"),
            None,
            Some(&fixture.directory.join("appdata-alias")),
        )
        .is_err()
    );
    // An inaccessible destination must not be treated as a missing path.
    // Root can traverse mode-000 directories, so exercise this when the
    // current user is subject to normal Unix permission checks.
    if unsafe { libc::geteuid() } != 0 {
        let inaccessible = fixture.directory.join("inaccessible");
        fs::create_dir(&inaccessible).unwrap();
        symlink(&inaccessible, fixture.directory.join("inaccessible-alias")).unwrap();
        fs::set_permissions(&inaccessible, fs::Permissions::from_mode(0o000)).unwrap();
        let result = ensure_ordinary_clone_destination(
            &fixture.directory.join("inaccessible-alias/repo"),
            Some(&home),
            None,
        );
        fs::set_permissions(&inaccessible, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(result.is_err());
    }
}

#[cfg(unix)]
#[tokio::test]
async fn ordinary_clone_checks_sensitive_home_before_running_git() {
    use std::process::Command;
    const CHILD: &str = "DESKTOP_TEST_ORDINARY_CLONE_HOME";
    if let Some(root) = std::env::var_os(CHILD) {
        let root = PathBuf::from(root);
        let source = root.join("source.git");
        assert!(
            Command::new("git")
                .args(["init", "--bare", "-q"])
                .arg(&source)
                .status()
                .unwrap()
                .success()
        );
        let protected = root.join(".ssh/new/repository");
        let error = clone_repository(source.to_str().unwrap(), &protected)
            .await
            .err()
            .expect("sensitive path must fail");
        assert!(error.to_string().contains("sensitive system location"));
        assert!(!root.join(".ssh").exists());
        let destination = root.join("projects/repository");
        clone_repository(source.to_str().unwrap(), &destination)
            .await
            .unwrap();
        assert!(destination.join(".git").is_dir());
        let through_missing_parent = root.join("new/../second");
        clone_repository(source.to_str().unwrap(), &through_missing_parent)
            .await
            .unwrap();
        assert!(root.join("second/.git").is_dir());
        return;
    }
    let fixture = RegistryFixture::new();
    let result = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "registry::tests::ordinary_clone_checks_sensitive_home_before_running_git",
            "--nocapture",
        ])
        .env_clear()
        .envs(std::env::vars_os().filter(|(key, _)| !key.to_string_lossy().starts_with("GIT_")))
        .env(CHILD, &fixture.directory)
        .env("HOME", &fixture.directory)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_ALLOW_PROTOCOL", "file")
        .env(
            "GIT_CONFIG_GLOBAL",
            fixture.directory.join("missing-config"),
        )
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&result.stdout),
        String::from_utf8_lossy(&result.stderr)
    );
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[tokio::test]
#[ignore = "requires the offline selected-account HTTPS fixture"]
async fn child_fd_selected_clone_fixture() {
    let destination = PathBuf::from(
        std::env::var_os("DESKTOP_TEST_CLONE_DESTINATION").expect("fixture destination"),
    );
    let registry_path =
        PathBuf::from(std::env::var_os("DESKTOP_TEST_CLONE_REGISTRY").expect("fixture registry"));
    let url = std::env::var("DESKTOP_TEST_CLONE_URL").expect("fixture URL");
    let host = std::env::var("DESKTOP_TEST_CLONE_HOST").expect("fixture host");
    let registry = Registry::new(registry_path);
    let repository = clone_repository_selected_unavailable_implementation(
        registry.clone(),
        &url,
        &destination,
        CloneOptions {
            branch: None,
            default_branch: Some("main".into()),
            recursive: false,
            report_progress: false,
            proxy: None,
            allow_protocol: None,
            config_parameters: None,
            account: None,
        },
        CloneAccount {
            host: host.clone(),
            login: "AliceCase".into(),
            id: 101,
        },
    )
    .await
    .unwrap();
    assert_eq!(repository.path(), destination);
    assert_eq!(fs::read(destination.join("file")).unwrap(), b"base\n");
    let state = registry.read().unwrap();
    assert!(state.selected.is_none());
    let record = state.record_for_path(&destination).unwrap();
    assert_eq!(
        record.account.assignment,
        crate::AccountAssignment::Assigned {
            host,
            login: "AliceCase".into(),
            id: 101
        }
    );
    let retained = destination
        .parent()
        .unwrap()
        .join(format!(".desktop-clone-{}", record.id));
    assert_eq!(
        repository.retained_clone_staging(),
        Some(retained.as_path())
    );
    assert!(retained.join("broker-home").is_dir());
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[tokio::test]
#[ignore = "requires the offline selected-account HTTPS fixture"]
async fn child_fd_selected_clone_recovery_fixture() {
    let destination = PathBuf::from(
        std::env::var_os("DESKTOP_TEST_CLONE_DESTINATION").expect("fixture destination"),
    );
    let registry_path =
        PathBuf::from(std::env::var_os("DESKTOP_TEST_CLONE_REGISTRY").expect("fixture registry"));
    let started =
        PathBuf::from(std::env::var_os("DESKTOP_TEST_CLONE_STARTED").expect("fixture start gate"));
    let release = PathBuf::from(
        std::env::var_os("DESKTOP_TEST_CLONE_RELEASE").expect("fixture release gate"),
    );
    let url = std::env::var("DESKTOP_TEST_CLONE_URL").expect("fixture URL");
    let host = std::env::var("DESKTOP_TEST_CLONE_HOST").expect("fixture host");
    let obstruction = destination.clone();
    let blocker = tokio::spawn(async move {
        tokio::time::timeout(std::time::Duration::from_secs(30), async {
            while !started.exists() {
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
        })
        .await
        .unwrap();
        fs::create_dir(&obstruction).unwrap();
        fs::write(obstruction.join("user-data"), "preserve").unwrap();
        fs::write(release, "release").unwrap();
    });
    let registry = Registry::new(registry_path);
    let result = clone_repository_selected_unavailable_implementation(
        registry.clone(),
        &url,
        &destination,
        CloneOptions {
            branch: None,
            default_branch: Some("main".into()),
            recursive: false,
            report_progress: false,
            proxy: None,
            allow_protocol: None,
            config_parameters: None,
            account: None,
        },
        CloneAccount {
            host: host.clone(),
            login: "AliceCase".into(),
            id: 101,
        },
    )
    .await;
    blocker.await.unwrap();
    assert!(result.is_err());
    assert_eq!(
        fs::read_to_string(destination.join("user-data")).unwrap(),
        "preserve"
    );
    let pending = registry.read().unwrap().clone_intents;
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].phase, "ready");
    fs::remove_file(destination.join("user-data")).unwrap();
    fs::remove_dir(&destination).unwrap();
    if std::env::var_os("DESKTOP_TEST_CLONE_PREPARE_RECOVERY_ONLY").is_some() {
        return;
    }
    let (record, retained) =
        recover_selected_clone_unavailable_implementation(registry.clone(), &pending[0].id)
            .await
            .unwrap();
    assert_eq!(record.path, destination);
    assert_eq!(retained, pending[0].stage.parent().unwrap());
    assert_eq!(fs::read(destination.join("file")).unwrap(), b"base\n");
    let state = registry.read().unwrap();
    assert!(state.selected.is_none());
    assert!(state.clone_intents.is_empty());
    assert_eq!(
        record.account.assignment,
        crate::AccountAssignment::Assigned {
            host,
            login: "AliceCase".into(),
            id: 101
        }
    );
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[tokio::test]
#[ignore = "requires a clone recovery journal from the offline HTTPS fixture"]
async fn child_fd_changed_home_recovery_fixture() {
    let registry = Registry::new(PathBuf::from(
        std::env::var_os("DESKTOP_TEST_CLONE_REGISTRY").expect("fixture registry"),
    ));
    let pending = registry.read().unwrap().clone_intents;
    assert_eq!(pending.len(), 1);
    let intent = &pending[0];
    let error = recover_selected_clone_unavailable_implementation(registry.clone(), &intent.id)
        .await
        .err()
        .expect("changed HOME must prevent recovery");
    assert!(error.to_string().contains("sensitive system location"));
    assert!(!intent.destination.exists());
    assert!(intent.stage.is_dir());
    assert!(
        registry
            .read()
            .unwrap()
            .record_for_path(&intent.destination)
            .is_none()
    );
    assert_eq!(registry.read().unwrap().clone_intents.len(), 1);
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[tokio::test]
#[ignore = "requires the offline selected-account HTTPS fixture"]
async fn child_fd_clone_admission_failure_fixture() {
    let destination = PathBuf::from(
        std::env::var_os("DESKTOP_TEST_CLONE_DESTINATION").expect("fixture destination"),
    );
    let registry_path =
        PathBuf::from(std::env::var_os("DESKTOP_TEST_CLONE_REGISTRY").expect("fixture registry"));
    let url = std::env::var("DESKTOP_TEST_CLONE_URL").expect("fixture URL");
    let host = std::env::var("DESKTOP_TEST_CLONE_HOST").expect("fixture host");
    let error = clone_repository_selected_unavailable_implementation(
        Registry::new(registry_path),
        &url,
        &destination,
        CloneOptions {
            branch: None,
            default_branch: Some("main".into()),
            recursive: false,
            report_progress: false,
            proxy: None,
            allow_protocol: None,
            config_parameters: None,
            account: None,
        },
        CloneAccount {
            host,
            login: "AliceCase".into(),
            id: 101,
        },
    )
    .await
    .err()
    .expect("fixture registry is a directory");
    let parent = destination.parent().unwrap();
    let retained = fs::read_dir(parent)
        .unwrap()
        .filter_map(Result::ok)
        .find(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with(".desktop-clone-")
        })
        .expect("retained staging container");
    assert!(
        format!("{error:#}").contains(&retained.path().join("repository").display().to_string())
    );
    assert!(retained.path().join("repository").is_dir());
    assert!(!destination.exists());
}

#[cfg(unix)]
#[tokio::test]
async fn clone_options_preserve_branch_recursive_and_default_behavior() {
    use std::process::Command;
    const CHILD: &str = "DESKTOP_TEST_CLONE_OPTIONS_CHILD";
    if std::env::var_os(CHILD).is_none() {
        let fixture = RegistryFixture::new();
        let result = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "registry::tests::clone_options_preserve_branch_recursive_and_default_behavior",
                "--nocapture",
            ])
            .env(CHILD, &fixture.directory)
            .env("HOME", &fixture.directory)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                fixture.directory.join("missing-config"),
            )
            .env("GIT_ALLOW_PROTOCOL", "file")
            .env_remove("GIT_CONFIG_COUNT")
            .env_remove("GIT_CONFIG_PARAMETERS")
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        return;
    }
    let root = PathBuf::from(std::env::var_os(CHILD).unwrap());
    let git = |dir: &Path, arguments: &[&str]| {
        let output = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(arguments)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout).unwrap().trim().to_owned()
    };
    let source = root.join("source");
    let sub = root.join("sub");
    fs::create_dir(&source).unwrap();
    fs::create_dir(&sub).unwrap();
    for dir in [&source, &sub] {
        git(dir, &["init", "-q", "-b", "main"]);
        git(dir, &["config", "user.name", "Test"]);
        git(dir, &["config", "user.email", "test@example.invalid"]);
        git(dir, &["config", "commit.gpgsign", "false"]);
        fs::write(dir.join("file"), "initial\n").unwrap();
        git(dir, &["add", "file"]);
        git(dir, &["commit", "-qm", "initial"]);
    }
    git(
        &source,
        &["submodule", "add", "-q", sub.to_str().unwrap(), "nested"],
    );
    git(&source, &["commit", "-qm", "submodule"]);
    git(&source, &["checkout", "-qb", "feature"]);
    fs::write(source.join("feature"), "selected\n").unwrap();
    git(&source, &["add", "feature"]);
    git(&source, &["commit", "-qm", "feature"]);
    git(&source, &["checkout", "-q", "main"]);

    let recursive = root.join("recursive");
    clone_repository_with_options(
        source.to_str().unwrap(),
        &recursive,
        CloneOptions {
            branch: Some("feature".into()),
            default_branch: Some("fallback".into()),
            recursive: true,
            report_progress: false,
            proxy: None,
            allow_protocol: Some("file".into()),
            config_parameters: None,
            account: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(
        git(&recursive, &["symbolic-ref", "--short", "HEAD"]),
        "feature"
    );
    assert_eq!(
        fs::read_to_string(recursive.join("nested/file")).unwrap(),
        "initial\n"
    );
    let ordinary = root.join("ordinary");
    clone_repository(source.to_str().unwrap(), &ordinary)
        .await
        .unwrap();
    assert!(
        !ordinary.join("nested/file").exists(),
        "legacy endpoint remains non-recursive"
    );

    let file_url = format!("file://{}", source.display());
    let denied = root.join("denied");
    assert!(
        clone_repository_with_options(
            &file_url,
            &denied,
            CloneOptions {
                allow_protocol: Some("https".into()),
                ..CloneOptions::default()
            }
        )
        .await
        .is_err()
    );
    assert!(!denied.exists());
    let allowed = root.join("allowed");
    clone_repository_with_options(
        &file_url,
        &allowed,
        CloneOptions {
            allow_protocol: Some("ext:file:ext.exe".into()),
            ..CloneOptions::default()
        },
    )
    .await
    .unwrap();
    assert!(allowed.join(".git").is_dir());

    let empty = root.join("empty.git");
    git(&root, &["init", "--bare", "-q", empty.to_str().unwrap()]);
    let legacy_empty = root.join("empty-legacy");
    git(
        &root,
        &[
            "-c",
            "init.defaultBranch=fallback",
            "clone",
            "--",
            empty.to_str().unwrap(),
            legacy_empty.to_str().unwrap(),
        ],
    );
    let empty_clone = root.join("empty-clone");
    clone_repository_with_options(
        empty.to_str().unwrap(),
        &empty_clone,
        CloneOptions {
            default_branch: Some("fallback".into()),
            ..CloneOptions::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(
        git(&empty_clone, &["symbolic-ref", "--short", "HEAD"]),
        git(&legacy_empty, &["symbolic-ref", "--short", "HEAD"])
    );
    let invalid = root.join("missing-parent").join("invalid");
    assert!(
        clone_repository_with_options(
            source.to_str().unwrap(),
            &invalid,
            CloneOptions {
                branch: Some("--upload-pack=bad".into()),
                ..CloneOptions::default()
            }
        )
        .await
        .is_err()
    );
    assert!(!invalid.parent().unwrap().exists());
}

#[cfg(unix)]
#[tokio::test]
async fn recursive_clone_blocks_rewritten_external_submodule_helper() {
    use std::{os::unix::fs::PermissionsExt, process::Command};
    const CHILD: &str = "DESKTOP_TEST_CLONE_SUBMODULE_PROTOCOL_CHILD";
    if std::env::var_os(CHILD).is_none() {
        let fixture = RegistryFixture::new();
        let root = fixture.directory.clone();
        let helper = root.join("external-helper");
        fs::write(
            &helper,
            "#!/bin/sh\n: > \"$DESKTOP_CLONE_TEST_MARKER\"\nexit 1\n",
        )
        .unwrap();
        fs::set_permissions(&helper, fs::Permissions::from_mode(0o700)).unwrap();
        let config = root.join("gitconfig");
        assert!(
            Command::new("git")
                .args(["config", "--file"])
                .arg(&config)
                .arg(format!("url.ext::{}.insteadOf", helper.display()))
                .arg("https://unsafe.invalid/repo")
                .status()
                .unwrap()
                .success()
        );
        let result = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "registry::tests::recursive_clone_blocks_rewritten_external_submodule_helper",
                "--nocapture",
            ])
            .env(CHILD, &root)
            .env("HOME", &root)
            .env("GIT_CONFIG_GLOBAL", &config)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_ALLOW_PROTOCOL", "file:ext")
            .env("DESKTOP_CLONE_TEST_MARKER", root.join("executed"))
            .env_remove("GIT_CONFIG_COUNT")
            .env_remove("GIT_CONFIG_PARAMETERS")
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        assert!(!root.join("executed").exists());
        return;
    }
    let root = PathBuf::from(std::env::var_os(CHILD).unwrap());
    let git = |dir: &Path, arguments: &[&str]| {
        let output = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(arguments)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "git failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    };
    let source = root.join("source");
    let sub = root.join("sub");
    fs::create_dir(&source).unwrap();
    fs::create_dir(&sub).unwrap();
    for dir in [&source, &sub] {
        git(dir, &["init", "-q", "-b", "main"]);
        git(dir, &["config", "user.name", "Test"]);
        git(dir, &["config", "user.email", "test@example.invalid"]);
        git(dir, &["config", "commit.gpgsign", "false"]);
        git(dir, &["commit", "--allow-empty", "-qm", "initial"]);
    }
    git(
        &source,
        &["submodule", "add", "-q", sub.to_str().unwrap(), "nested"],
    );
    git(
        &source,
        &[
            "config",
            "-f",
            ".gitmodules",
            "submodule.nested.url",
            "https://unsafe.invalid/repo",
        ],
    );
    git(&source, &["add", ".gitmodules", "nested"]);
    git(&source, &["commit", "-qm", "submodule"]);
    let control = Command::new("git")
        .args(["clone", "--recursive", "--"])
        .arg(&source)
        .arg(root.join("control"))
        .output()
        .unwrap();
    assert!(!control.status.success());
    assert!(
        root.join("executed").exists(),
        "control must run the fixture helper"
    );
    fs::remove_file(root.join("executed")).unwrap();
    assert!(
        clone_repository_with_options(
            source.to_str().unwrap(),
            &root.join("guarded"),
            CloneOptions {
                recursive: true,
                ..CloneOptions::default()
            }
        )
        .await
        .is_err()
    );
    assert!(
        !root.join("executed").exists(),
        "guarded recursive clone must not run external helper"
    );
}

#[cfg(unix)]
#[tokio::test]
async fn clone_and_initialize_report_open_failures_in_their_own_context() {
    use std::{os::unix::fs::PermissionsExt, process::Command};
    const CHILD: &str = "DESKTOP_TEST_REPOSITORY_OPEN_ERROR_CHILD";
    if std::env::var_os(CHILD).is_none() {
        let fixture = RegistryFixture::new();
        let root = fixture.directory.clone();
        let bin = root.join("bin");
        fs::create_dir(&bin).unwrap();
        let git = bin.join("git");
        fs::write(&git, "#!/bin/sh\ncase \" $* \" in\n  *\" config --get init.defaultbranch \"*) exit 1;;\n  *\" rev-parse --show-toplevel \"*) echo synthetic-open-secret >&2; exit 128;;\n  *) exit 0;;\nesac\n").unwrap();
        fs::set_permissions(&git, fs::Permissions::from_mode(0o700)).unwrap();
        let mut path = std::ffi::OsString::from(bin);
        path.push(":");
        path.push(std::env::var_os("PATH").unwrap_or_default());
        let result = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "registry::tests::clone_and_initialize_report_open_failures_in_their_own_context",
                "--nocapture",
            ])
            .env(CHILD, &root)
            .env("PATH", path)
            .env("HOME", &root)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env_remove("GIT_CONFIG_COUNT")
            .env_remove("GIT_CONFIG_PARAMETERS")
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        return;
    }
    let root = PathBuf::from(std::env::var_os(CHILD).unwrap());
    let initial = root.join("initial");
    let cloned = root.join("cloned");
    fs::create_dir(&initial).unwrap();
    fs::create_dir(&cloned).unwrap();
    let error = initialize(&initial)
        .await
        .err()
        .expect("initialize open must fail");
    assert!(error.to_string().contains("not a working tree"));
    assert!(!error.to_string().contains("Clone completed"));
    let error = clone_repository("https://example.invalid/repo", &cloned)
        .await
        .err()
        .expect("clone open must fail");
    assert!(error.to_string().contains("Clone completed"));
    assert!(!format!("{error:?}").contains("synthetic-open-secret"));
}

fn valid_clone_account() -> CloneAccount {
    CloneAccount {
        host: "github.com".into(),
        login: "alice".into(),
        id: 42,
    }
}

#[tokio::test]
async fn ordinary_clone_account_rejects_bad_ids() {
    let fixture = RegistryFixture::new();
    let destination = fixture.directory.join("cloned");
    for id in [0, 9_007_199_254_740_992] {
        let error = clone_repository_with_options(
            "https://github.com/owner/repo",
            &destination,
            CloneOptions {
                account: Some(CloneAccount {
                    host: "github.com".into(),
                    login: "alice".into(),
                    id,
                }),
                ..CloneOptions::default()
            },
        )
        .await
        .err()
        .expect("clone must reject invalid account IDs");
        assert_eq!(error.to_string(), "Invalid repository account actor ID");
    }
}

#[cfg(unix)]
#[tokio::test]
async fn ordinary_clone_account_rejects_mismatched_and_non_https_destinations() {
    let fixture = RegistryFixture::new();
    for (url, message) in [
        (
            "https://enterprise.example/owner/repo",
            "Clone account belongs to a different host",
        ),
        (
            "ssh://git@github.com/owner/repo",
            "Assigned credentials require HTTPS",
        ),
        (
            "file:///var/lib/repo.git",
            "Assigned credentials require HTTPS",
        ),
    ] {
        let destination = fixture
            .directory
            .join(format!("cloned-{}", uuid::Uuid::new_v4()));
        let error = clone_repository_with_options(
            url,
            &destination,
            CloneOptions {
                account: Some(valid_clone_account()),
                ..CloneOptions::default()
            },
        )
        .await
        .err()
        .expect("clone must reject this destination");
        assert_eq!(error.to_string(), message, "{url}");
        assert!(!destination.join(".git").exists());
    }
}

#[test]
fn clone_error_messages_are_fixed_and_useful() {
    let classify = |stderr: &str| {
        clone_failure_message(&process::RawOutput {
            code: 128,
            stdout: Vec::new(),
            stderr: stderr.as_bytes().to_vec(),
        })
    };
    for (diagnostic, expected) in [
        (
            "fatal: Authentication failed for 'https://user:secret@example.invalid/repo'",
            "Clone authentication failed",
        ),
        (
            "fatal: unable to access 'https://secret.example/repo': Could not resolve host: secret.example",
            "remote host could not be reached",
        ),
        (
            "fatal: repository '/private/secret' does not exist",
            "remote repository could not be accessed",
        ),
        ("fatal: unexpected secret diagnostics", "Clone failed"),
    ] {
        let message = classify(diagnostic);
        assert!(message.contains(expected), "{message}");
        assert!(!message.contains("secret"));
    }
}

#[cfg(unix)]
#[tokio::test]
async fn clone_errors_do_not_expose_direct_or_rewritten_secrets() {
    use std::{net::TcpListener, process::Command, time::Duration};
    const CHILD: &str = "DESKTOP_TEST_CLONE_ERROR_CHILD";
    const SECRET: &str = "synthetic-clone-secret";
    if std::env::var_os(CHILD).is_none() {
        let fixture = RegistryFixture::new();
        let root = fixture.directory.clone();
        let config = root.join("gitconfig");
        // Git's real diagnostic includes the rewritten path. The sentinel
        // stands in for sensitive material introduced by user config.
        let rewritten = format!("file://{}", root.join(SECRET).display());
        let setting = format!("url.{rewritten}.insteadOf");
        assert!(
            Command::new("git")
                .args(["config", "--file"])
                .arg(&config)
                .arg(setting)
                .arg("https://fixture.invalid/repo")
                .status()
                .unwrap()
                .success()
        );
        let result = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "registry::tests::clone_errors_do_not_expose_direct_or_rewritten_secrets",
                "--nocapture",
            ])
            .env(CHILD, &root)
            .env("HOME", &root)
            .env("GIT_CONFIG_GLOBAL", &config)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("NO_PROXY", "*")
            .env_remove("GIT_CONFIG_COUNT")
            .env_remove("GIT_CONFIG_PARAMETERS")
            .env_remove("GIT_ALLOW_PROTOCOL")
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        return;
    }
    let root = PathBuf::from(std::env::var_os(CHILD).unwrap());
    let raw = Command::new("git")
        .args(["clone", "--", "https://fixture.invalid/repo"])
        .arg(root.join("raw-control"))
        .output()
        .unwrap();
    assert!(!raw.status.success());
    assert!(
        String::from_utf8_lossy(&raw.stderr).contains(SECRET),
        "control did not produce a sensitive diagnostic"
    );
    let error = clone_repository("https://fixture.invalid/repo", &root.join("rewritten"))
        .await
        .err()
        .expect("rewritten clone must fail");
    assert!(
        error
            .to_string()
            .contains("remote repository could not be accessed")
    );
    assert!(!format!("{error:?}").contains(SECRET));

    // Direct URL userinfo is independently covered using a closed local
    // port; no external network or real credential is involved.
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let port = listener.local_addr().unwrap().port();
    drop(listener);
    let url = format!("http://user:{SECRET}@127.0.0.1:{port}/repo");
    let error = tokio::time::timeout(
        Duration::from_secs(8),
        clone_repository(&url, &root.join("direct")),
    )
    .await
    .unwrap()
    .err()
    .expect("unreachable clone must fail");
    assert!(!format!("{error:?}").contains(SECRET));
    assert!(!error.to_string().contains("user:"));
}

#[cfg(unix)]
#[tokio::test]
async fn clone_rejects_rewritten_external_helpers_even_with_allowlist() {
    use std::{os::unix::fs::PermissionsExt, process::Command};
    const CHILD: &str = "DESKTOP_TEST_CLONE_PROTOCOL_CHILD";
    if std::env::var_os(CHILD).is_none() {
        let fixture = RegistryFixture::new();
        let root = fixture.directory.clone();
        let script = root.join("external-helper");
        fs::write(
            &script,
            "#!/bin/sh\n: > \"$DESKTOP_CLONE_TEST_MARKER\"\nexit 1\n",
        )
        .unwrap();
        fs::set_permissions(&script, fs::Permissions::from_mode(0o700)).unwrap();
        let config = root.join("gitconfig");
        let setting = format!("url.ext::{}.insteadOf", script.display());
        assert!(
            Command::new("git")
                .args(["config", "--file"])
                .arg(&config)
                .arg(setting)
                .arg("https://unsafe.invalid/repo")
                .status()
                .unwrap()
                .success()
        );
        let result = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "registry::tests::clone_rejects_rewritten_external_helpers_even_with_allowlist",
                "--nocapture",
            ])
            .env(CHILD, &root)
            .env("HOME", &root)
            .env("GIT_CONFIG_GLOBAL", &config)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_ALLOW_PROTOCOL", "file:ext:ext.exe")
            .env("DESKTOP_CLONE_TEST_MARKER", root.join("executed"))
            .env_remove("GIT_CONFIG_COUNT")
            .env_remove("GIT_CONFIG_PARAMETERS")
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        assert!(!root.join("executed").exists());
        return;
    }
    let root = PathBuf::from(std::env::var_os(CHILD).unwrap());
    let source = root.join("source.git");
    assert!(
        Command::new("git")
            .args(["init", "--bare", "-q"])
            .arg(&source)
            .status()
            .unwrap()
            .success()
    );
    // Prove that this isolated rewrite really invokes only our fixture
    // helper without the guard; otherwise an unused config would make the
    // negative assertion below vacuous.
    let control = Command::new("git")
        .args(["clone", "--", "https://unsafe.invalid/repo"])
        .arg(root.join("control"))
        .output()
        .unwrap();
    assert!(!control.status.success());
    assert!(root.join("executed").exists());
    fs::remove_file(root.join("executed")).unwrap();
    assert!(
        clone_repository("https://unsafe.invalid/repo", &root.join("blocked"))
            .await
            .is_err()
    );
    assert!(!root.join("executed").exists());
    assert!(
        clone_repository("ext.exe::invalid", &root.join("blocked-exe"))
            .await
            .is_err()
    );
    let local = format!("file://{}", source.display());
    assert!(
        clone_repository(&local, &root.join("allowed"))
            .await
            .is_ok()
    );
}

struct RegistryFixture {
    directory: PathBuf,
    registry: Registry,
}
impl RegistryFixture {
    fn new() -> Self {
        let directory = std::env::temp_dir().join(format!("desktop-reg-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let directory = crate::display_canonical(directory.canonicalize().unwrap());
        Self {
            registry: Registry::new(directory.join("registry.json")),
            directory,
        }
    }
}
impl Drop for RegistryFixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.directory);
    }
}
fn disable_account(registry: &Registry, record: &SavedRepositoryRecord) -> SavedRepositoryRecord {
    registry
        .compare_and_replace_account(
            &record.id,
            record.account.revision,
            StoredAccount {
                revision: record.account.revision + 1,
                assignment: crate::accounts::AccountAssignment::None {},
                association: None,
                source_remote: record.account.source_remote.clone(),
            },
        )
        .unwrap()
}

#[test]
fn moving_worktree_records_preserves_identity_and_other_selection() {
    let fixture = RegistryFixture::new();
    let source = fixture.directory.join("source");
    let target = fixture.directory.join("target");
    let other = fixture.directory.join("other");
    fixture.registry.add(source.clone(), true).unwrap();
    let record = fixture.registry.record_for_path(&source).unwrap().unwrap();
    let record = disable_account(&fixture.registry, &record);
    fixture.registry.add(other.clone(), true).unwrap();
    let moved = fixture
        .registry
        .relocate_worktree_record(&record, target.clone(), true)
        .unwrap()
        .unwrap();
    assert_eq!(moved.id, record.id);
    assert_eq!(moved.account.revision, record.account.revision);
    assert_eq!(moved.account.assignment, crate::AccountAssignment::None {});
    let state = fixture.registry.read().unwrap();
    assert_eq!(state.selected, Some(other));
    assert!(!state.repositories.contains(&source));
    assert!(state.repositories.contains(&target));
}

#[test]
fn clone_journal_does_not_change_the_legacy_registry_schema() {
    #[allow(dead_code)]
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct LegacyRegistry {
        version: u32,
        selected: Option<serde_json::Value>,
        repositories: Vec<serde_json::Value>,
        #[serde(default)]
        records: Vec<serde_json::Value>,
        #[serde(default)]
        publication_intents: Vec<serde_json::Value>,
    }
    let fixture = RegistryFixture::new();
    let root = fixture.directory.join("repo");
    fixture.registry.add(root, true).unwrap();
    let intent = CloneIntent {
        id: uuid::Uuid::new_v4().to_string(),
        phase: "downloading".into(),
        url: "https://github.com/alice/repository.git".into(),
        certificate: None,
        stage: fixture
            .directory
            .join(format!(".desktop-clone-{}", uuid::Uuid::new_v4()))
            .join("repository"),
        destination: fixture.directory.join("clone"),
        device: 1,
        inode: 1,
        parent_identity: Some((1, 1)),
        account: StoredAccount {
            revision: 1,
            assignment: crate::AccountAssignment::Assigned {
                host: "github.com".into(),
                login: "alice".into(),
                id: 1,
            },
            association: None,
            source_remote: Some("origin".into()),
        },
    };
    fixture.registry.begin_clone_intent(intent).unwrap();
    assert!(
        !fixture.registry.clone_intents_path().exists(),
        "new intents must be invisible to older binaries"
    );
    assert!(fixture.registry.clone_intents_v2_path().exists());
    let bytes = fs::read(&fixture.registry.path).unwrap();
    let legacy: LegacyRegistry = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(legacy.version, 1);
    assert_eq!(fixture.registry.read().unwrap().clone_intents.len(), 1);
    let public = fixture.registry.read().unwrap().public_view().unwrap();
    assert!(public.get("clone_intents").is_none());
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[tokio::test]
async fn legacy_clone_journal_remains_readable_and_inspection_only() {
    let fixture = RegistryFixture::new();
    let intent = CloneIntent {
        id: uuid::Uuid::new_v4().to_string(),
        phase: "ready".into(),
        url: "https://github.com/alice/repository.git".into(),
        certificate: Some("0".repeat(64)),
        stage: fixture
            .directory
            .join(format!(".desktop-clone-{}", uuid::Uuid::new_v4()))
            .join("repository"),
        destination: fixture.directory.join("old"),
        device: 1,
        inode: 1,
        parent_identity: None,
        account: StoredAccount {
            revision: 1,
            assignment: crate::AccountAssignment::Assigned {
                host: "github.com".into(),
                login: "alice".into(),
                id: 1,
            },
            association: None,
            source_remote: Some("origin".into()),
        },
    };
    let legacy = serde_json::to_vec(&vec![intent.clone()]).unwrap();
    fs::write(fixture.registry.clone_intents_path(), &legacy).unwrap();
    let mut next = intent.clone();
    next.id = uuid::Uuid::new_v4().to_string();
    next.stage = fixture
        .directory
        .join(format!(".desktop-clone-{}", uuid::Uuid::new_v4()))
        .join("repository");
    next.destination = fixture.directory.join("new");
    next.phase = "downloading".into();
    next.certificate = None;
    next.parent_identity = Some((1, 1));
    fixture.registry.begin_clone_intent(next).unwrap();
    assert_eq!(fixture.registry.read().unwrap().clone_intents.len(), 2);
    let records = fixture.registry.clone_recovery_records().unwrap();
    assert!(
        records
            .as_array()
            .unwrap()
            .iter()
            .all(|record| record["recoverable"] == false)
    );
    for record in records.as_array().unwrap() {
        let keys = record
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect::<std::collections::BTreeSet<_>>();
        assert_eq!(
            keys,
            [
                "id",
                "phase",
                "stage",
                "destination",
                "recoverable",
                "conflicted"
            ]
            .into_iter()
            .collect()
        );
    }
    assert_eq!(
        fs::read(fixture.registry.clone_intents_path()).unwrap(),
        legacy
    );
    let error =
        recover_selected_clone_unavailable_implementation(fixture.registry.clone(), &intent.id)
            .await
            .err()
            .expect("legacy intent must not be recovered");
    assert!(error.to_string().contains("manual inspection"));
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[tokio::test]
async fn conflicting_legacy_and_v2_clones_leave_registry_readable() {
    let fixture = RegistryFixture::new();
    let unrelated = fixture.directory.join("saved");
    fixture.registry.add(unrelated.clone(), true).unwrap();
    let mut intent = CloneIntent {
        id: uuid::Uuid::new_v4().to_string(),
        phase: "ready".into(),
        url: "https://github.com/alice/repository.git".into(),
        certificate: Some("0".repeat(64)),
        stage: fixture
            .directory
            .join(format!(".desktop-clone-{}", uuid::Uuid::new_v4()))
            .join("repository"),
        destination: fixture.directory.join("target"),
        device: 1,
        inode: 1,
        parent_identity: Some((1, 1)),
        account: StoredAccount {
            revision: 1,
            assignment: crate::AccountAssignment::Assigned {
                host: "github.com".into(),
                login: "alice".into(),
                id: 1,
            },
            association: None,
            source_remote: Some("origin".into()),
        },
    };
    fixture.registry.begin_clone_intent(intent.clone()).unwrap();
    intent.id = uuid::Uuid::new_v4().to_string();
    intent.stage = fixture
        .directory
        .join(format!(".desktop-clone-{}", uuid::Uuid::new_v4()))
        .join("repository");
    intent.parent_identity = None;
    fs::write(
        fixture.registry.clone_intents_path(),
        serde_json::to_vec(&vec![intent.clone()]).unwrap(),
    )
    .unwrap();
    let state = fixture.registry.read().unwrap();
    assert_eq!(state.selected, Some(unrelated));
    assert_eq!(state.clone_intents.len(), 2);
    let records = fixture.registry.clone_recovery_records().unwrap();
    assert!(
        records
            .as_array()
            .unwrap()
            .iter()
            .all(|record| record["conflicted"] == true && record["recoverable"] == false)
    );
    assert!(fixture.registry.ensure_uncontested_clone(&intent).is_err());
    assert!(
        recover_selected_clone_unavailable_implementation(fixture.registry.clone(), &intent.id)
            .await
            .is_err()
    );
    assert!(!intent.destination.exists());
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[test]
fn independently_full_legacy_and_v2_journals_keep_registry_readable() {
    let fixture = RegistryFixture::new();
    let unrelated = fixture.directory.join("saved");
    fixture.registry.add(unrelated.clone(), true).unwrap();
    let mut legacy = Vec::new();
    let mut current = Vec::new();
    for index in 0..2000_u128 {
        let id = uuid::Uuid::from_u128(index + 1).to_string();
        let intent = CloneIntent {
            id: id.clone(),
            phase: "downloading".into(),
            url: "https://github.com/alice/repository.git".into(),
            certificate: None,
            stage: fixture
                .directory
                .join(format!(".desktop-clone-{id}"))
                .join("repository"),
            destination: fixture.directory.join(format!("target-{index}")),
            device: 1,
            inode: 1,
            parent_identity: (index >= 1000).then_some((1, 1)),
            account: StoredAccount {
                revision: 1,
                assignment: crate::AccountAssignment::Assigned {
                    host: "github.com".into(),
                    login: "alice".into(),
                    id: 1,
                },
                association: None,
                source_remote: Some("origin".into()),
            },
        };
        if index < 1000 {
            legacy.push(intent);
        } else {
            current.push(intent);
        }
    }
    fs::write(
        fixture.registry.clone_intents_path(),
        serde_json::to_vec(&legacy).unwrap(),
    )
    .unwrap();
    fs::write(
        fixture.registry.clone_intents_v2_path(),
        serde_json::to_vec(&current).unwrap(),
    )
    .unwrap();
    let state = fixture.registry.read().unwrap();
    assert_eq!(state.selected, Some(unrelated));
    assert_eq!(state.clone_intents.len(), 2000);
    fs::remove_file(fixture.registry.clone_intents_path()).unwrap();
    let mut extra = current[0].clone();
    extra.id = uuid::Uuid::new_v4().to_string();
    extra.stage = fixture
        .directory
        .join(format!(".desktop-clone-{}", uuid::Uuid::new_v4()))
        .join("repository");
    extra.destination = fixture.directory.join("unique-over-limit");
    assert!(fixture.registry.begin_clone_intent(extra).is_err());
    assert_eq!(fixture.registry.read().unwrap().clone_intents.len(), 1000);
    let mut oversized = current[0].clone();
    oversized.url = format!("https://github.com/alice/{}", "a".repeat(16 * 1024 * 1024));
    assert!(
        fixture
            .registry
            .write_clone_intents(&current, &[oversized])
            .is_err()
    );
    assert_eq!(fixture.registry.read().unwrap().clone_intents.len(), 1000);
}

#[cfg(unix)]
#[test]
fn private_sidecar_reads_are_bounded_and_do_not_follow_replaced_paths() {
    use std::os::unix::fs::symlink;
    let fixture = RegistryFixture::new();
    let path = fixture.directory.join("sidecar");
    let victim = fixture.directory.join("victim");
    fs::write(&path, b"1\n").unwrap();
    fs::write(&victim, vec![b'x'; 1024]).unwrap();
    let pinned = open_private_sidecar(&path).unwrap().unwrap();
    fs::rename(&path, fixture.directory.join("original")).unwrap();
    symlink(&victim, &path).unwrap();
    assert_eq!(read_private_descriptor(&pinned, 32).unwrap(), b"1\n");
    assert!(read_private_sidecar(&path, 32).is_err());
    fs::remove_file(&path).unwrap();
    fs::write(&path, vec![b'1'; 33]).unwrap();
    assert!(read_private_sidecar(&path, 32).is_err());
    assert_eq!(fs::metadata(victim).unwrap().len(), 1024);
}

#[test]
fn moving_worktree_records_checks_selection_revision_and_collision() {
    let fixture = RegistryFixture::new();
    let source = fixture.directory.join("source");
    let target = fixture.directory.join("target");
    fixture.registry.add(source.clone(), true).unwrap();
    let stale = fixture.registry.record_for_path(&source).unwrap().unwrap();
    let current = disable_account(&fixture.registry, &stale);
    assert!(
        fixture
            .registry
            .relocate_worktree_record(&stale, target.clone(), true)
            .is_err()
    );
    fixture.registry.add(target.clone(), false).unwrap();
    assert!(
        fixture
            .registry
            .relocate_worktree_record(&current, target.clone(), true)
            .is_err()
    );
    fixture.registry.forget(&target).unwrap();
    fixture
        .registry
        .relocate_worktree_record(&current, target.clone(), true)
        .unwrap()
        .unwrap();
    assert_eq!(
        fixture.registry.read().unwrap().selected,
        Some(target.clone())
    );
    let moved = fixture.registry.record_for_path(&target).unwrap().unwrap();
    fixture
        .registry
        .relocate_worktree_record(&moved, source.clone(), false)
        .unwrap()
        .unwrap();
    assert_eq!(fixture.registry.read().unwrap().selected, None);
    fixture.registry.forget(&source).unwrap();
    assert!(
        fixture
            .registry
            .relocate_worktree_record(&moved, target, true)
            .unwrap()
            .is_none()
    );
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[test]
fn failed_clone_admission_preserves_empty_replacement_and_original_stage() {
    let fixture = RegistryFixture::new();
    let container = fixture
        .directory
        .join(format!(".desktop-clone-{}", uuid::Uuid::new_v4()));
    let stage = container.join("repository");
    let original = container.join("original");
    fs::create_dir_all(&stage).unwrap();
    fs::rename(&stage, &original).unwrap();
    fs::create_dir(&stage).unwrap();
    let invalid_registry = Registry::new(fixture.directory.clone());
    let intent = CloneIntent {
        id: uuid::Uuid::new_v4().to_string(),
        phase: "downloading".into(),
        url: "https://github.com/alice/repository.git".into(),
        certificate: None,
        stage: stage.clone(),
        destination: fixture.directory.join("target"),
        device: 1,
        inode: 1,
        parent_identity: Some((1, 1)),
        account: StoredAccount {
            revision: 1,
            assignment: crate::AccountAssignment::Assigned {
                host: "github.com".into(),
                login: "alice".into(),
                id: 1,
            },
            association: None,
            source_remote: Some("origin".into()),
        },
    };
    assert!(invalid_registry.begin_clone_intent(intent).is_err());
    assert!(stage.is_dir());
    assert!(original.is_dir());
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[test]
fn clone_descriptor_path_fails_closed_when_procfs_is_unavailable() {
    let fixture = RegistryFixture::new();
    let directory = fs::File::open(&fixture.directory).unwrap();
    assert!(pinned_clone_directory(&directory, &fixture.directory.join("missing-proc")).is_err());
    if Path::new("/proc").exists() {
        let pinned = pinned_clone_directory(&directory, Path::new("/proc")).unwrap();
        assert!(fs::metadata(pinned).unwrap().is_dir());
    }
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[test]
fn clone_parent_walk_rejects_swapped_symlink_without_creating_children() {
    use std::os::unix::fs::symlink;
    let fixture = RegistryFixture::new();
    let approved = fixture.directory.join("approved");
    let protected = fixture.directory.join("protected");
    let missing = fixture.directory.join("missing").join("nested");
    assert!(open_clone_parent(&missing).is_err());
    assert!(canonical_clone_destination(&missing.join("repo")).is_err());
    assert!(!fixture.directory.join("missing").exists());
    fs::create_dir(&approved).unwrap();
    fs::create_dir(&protected).unwrap();
    let destination = canonical_clone_destination(&approved.join("repo")).unwrap();
    fs::rename(&approved, fixture.directory.join("displaced")).unwrap();
    symlink(&protected, &approved).unwrap();
    assert!(open_clone_parent(destination.parent().unwrap()).is_err());
    assert!(!protected.join("repo").exists());
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[test]
fn clone_destination_resolves_symlink_parent_before_dot_dot() {
    use std::os::unix::fs::symlink;
    let fixture = RegistryFixture::new();
    let real = fixture.directory.join("real");
    fs::create_dir_all(real.join("nested")).unwrap();
    let alias = fixture.directory.join("alias");
    symlink(real.join("nested"), &alias).unwrap();
    assert_eq!(
        canonical_clone_destination(&alias.join("..").join("repo")).unwrap(),
        real.join("repo")
    );
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[tokio::test]
async fn clone_discovery_stays_on_pinned_directory_after_path_swap() {
    use std::os::unix::fs::symlink;
    let fixture = RegistryFixture::new();
    let stage = fixture.directory.join("stage");
    let displaced = fixture.directory.join("displaced");
    let victim = fixture.directory.join("victim");
    fs::create_dir(&stage).unwrap();
    fs::create_dir(&victim).unwrap();
    assert!(
        std::process::Command::new("git")
            .args(["init", "--quiet"])
            .arg(&stage)
            .status()
            .unwrap()
            .success()
    );
    let handle = fs::File::open(&stage).unwrap();
    let pinned = pinned_clone_directory(&handle, Path::new("/proc")).unwrap();
    fs::rename(&stage, &displaced).unwrap();
    symlink(&victim, &stage).unwrap();
    let repository = Repository::open_pinned(&pinned).await.unwrap();
    assert_eq!(repository.path(), displaced);
    assert_eq!(fs::read_dir(victim).unwrap().count(), 0);
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[test]
fn clone_sensitive_home_rejects_symlinked_credential_directory() {
    use std::os::unix::fs::symlink;
    let fixture = RegistryFixture::new();
    let home = fixture.directory.join("home");
    let credentials = fixture.directory.join("credentials");
    fs::create_dir(&home).unwrap();
    fs::create_dir(&credentials).unwrap();
    symlink(&credentials, home.join(".ssh")).unwrap();
    assert!(
        ensure_clone_destination_outside_sensitive_home(&credentials.join("new"), &home).is_err()
    );
    assert!(
        ensure_clone_destination_outside_sensitive_home(&home.join("projects/repo"), &home).is_ok()
    );
    assert_eq!(fs::read_dir(credentials).unwrap().count(), 0);
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[test]
fn clone_recovery_sensitive_policy_uses_current_home() {
    let fixture = RegistryFixture::new();
    let old_home = fixture.directory.join("old-home");
    let current_home = fixture.directory.join("current-home");
    fs::create_dir_all(current_home.join(".ssh")).unwrap();
    fs::create_dir(&old_home).unwrap();
    let destination = current_home.join(".ssh").join("repo");
    assert!(ensure_clone_destination_outside_sensitive_home(&destination, &old_home).is_ok());
    assert!(ensure_clone_destination_outside_sensitive_home(&destination, &current_home).is_err());
    assert!(!destination.exists());
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[test]
fn clone_parent_moved_into_sensitive_home_fails_before_staging() {
    let fixture = RegistryFixture::new();
    let home = fixture.directory.join("home");
    let protected = home.join(".ssh");
    let approved = home.join("projects");
    fs::create_dir_all(&protected).unwrap();
    fs::create_dir(&approved).unwrap();
    let handle = open_clone_parent(&approved).unwrap();
    let moved = protected.join("moved");
    fs::rename(&approved, &moved).unwrap();
    assert!(revalidate_clone_parent(&handle, &approved, &home).is_err());
    assert_eq!(fs::read_dir(&moved).unwrap().count(), 0);
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn detached_clone_registry_write_owns_its_directory_descriptors() {
    let fixture = RegistryFixture::new();
    let owned = fixture.directory.join("owned");
    let stage = owned.join("repository");
    let unrelated = fixture.directory.join("unrelated");
    fs::create_dir_all(&stage).unwrap();
    fs::create_dir(&unrelated).unwrap();
    let container_handle = std::sync::Arc::new(fs::File::open(&owned).unwrap());
    let stage_handle = std::sync::Arc::new(fs::File::open(&stage).unwrap());
    let registry = Registry::new(
        pinned_clone_directory(&container_handle, Path::new("/proc"))
            .unwrap()
            .join("registry.json"),
    )
    .with_owned_handles(vec![container_handle.clone(), stage_handle.clone()]);
    let stage_path = pinned_clone_directory(&stage_handle, Path::new("/proc")).unwrap();
    let (started_tx, started_rx) = std::sync::mpsc::channel();
    let (resume_tx, resume_rx) = std::sync::mpsc::channel();
    let (done_tx, done_rx) = std::sync::mpsc::channel();
    let work = tokio::spawn(async move {
        crate::cancellation::blocking(move || {
            started_tx.send(()).unwrap();
            resume_rx.recv().unwrap();
            let account = StoredAccount {
                revision: 1,
                assignment: crate::AccountAssignment::Assigned {
                    host: "github.com".into(),
                    login: "alice".into(),
                    id: 1,
                },
                association: None,
                source_remote: Some("origin".into()),
            };
            let result = registry.add_assigned_clone(stage_path, account);
            done_tx.send(result.is_ok()).unwrap();
            result.map(|_| ())
        })
        .await
    });
    started_rx
        .recv_timeout(std::time::Duration::from_secs(5))
        .unwrap();
    work.abort();
    drop(container_handle);
    drop(stage_handle);
    let _replacement = fs::File::open(&unrelated).unwrap();
    resume_tx.send(()).unwrap();
    assert!(
        done_rx
            .recv_timeout(std::time::Duration::from_secs(5))
            .unwrap()
    );
    assert!(owned.join("registry.json").exists());
    assert_eq!(fs::read_dir(unrelated).unwrap().count(), 0);
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[test]
fn clone_publication_is_no_replace_and_recoverable_after_rename() {
    use std::os::unix::fs::MetadataExt;
    let fixture = RegistryFixture::new();
    let container = fixture
        .directory
        .join(format!(".desktop-clone-{}", uuid::Uuid::new_v4()));
    let stage = container.join("repository");
    fs::create_dir_all(&stage).unwrap();
    fs::write(stage.join("data"), "owned").unwrap();
    let destination = fixture.directory.join("target");
    let stat = fs::symlink_metadata(&stage).unwrap();
    let mut intent = CloneIntent {
        id: uuid::Uuid::new_v4().to_string(),
        phase: "downloading".into(),
        url: "https://github.com/alice/repository.git".into(),
        certificate: None,
        stage: stage.clone(),
        destination: destination.clone(),
        device: stat.dev(),
        inode: stat.ino(),
        parent_identity: Some((
            fs::metadata(&fixture.directory).unwrap().dev(),
            fs::metadata(&fixture.directory).unwrap().ino(),
        )),
        account: StoredAccount {
            revision: 1,
            assignment: crate::AccountAssignment::Assigned {
                host: "github.com".into(),
                login: "alice".into(),
                id: 1,
            },
            association: None,
            source_remote: Some("origin".into()),
        },
    };
    fixture.registry.begin_clone_intent(intent.clone()).unwrap();
    assert!(
        fixture
            .registry
            .advance_clone_intent(&intent, "checkout", "ready", None)
            .is_err()
    );
    fixture
        .registry
        .advance_clone_intent(&intent, "downloading", "checkout", None)
        .unwrap();
    let certificate = clone_certificate(&stage).unwrap();
    fixture
        .registry
        .advance_clone_intent(&intent, "checkout", "ready", Some(certificate.clone()))
        .unwrap();
    intent.phase = "ready".into();
    intent.certificate = Some(certificate);
    assert_eq!(
        fixture.registry.clone_recovery_records().unwrap()[0]["recoverable"],
        true
    );
    assert!(
        fixture
            .registry
            .read()
            .unwrap()
            .public_view()
            .unwrap()
            .get("clone_intents")
            .is_none()
    );
    fs::create_dir(&destination).unwrap();
    fs::write(destination.join("data"), "unrelated").unwrap();
    assert!(publish_clone_intent(&fixture.registry, &intent).is_err());
    assert_eq!(
        fs::read_to_string(destination.join("data")).unwrap(),
        "unrelated"
    );
    assert_eq!(fs::read_to_string(stage.join("data")).unwrap(), "owned");
    fs::remove_dir_all(&destination).unwrap();
    publish_clone_intent(&fixture.registry, &intent).unwrap();
    assert!(!stage.exists());
    // A crash after rename but before registry update is safe to resume.
    publish_clone_intent(&fixture.registry, &intent).unwrap();
    let moved = fixture.directory.join("moved");
    fs::rename(&destination, &moved).unwrap();
    fs::create_dir(&destination).unwrap();
    assert!(fixture.registry.finish_clone_intent(&intent, true).is_err());
    fs::remove_dir(&destination).unwrap();
    fs::rename(&moved, &destination).unwrap();
    // Simulate a crash after the main registry was written but before the
    // separate recovery journal was cleared.
    fixture
        .registry
        .update(|data| {
            data.repositories.push(destination.clone());
            data.persist_record(SavedRepositoryRecord {
                id: intent.id.clone(),
                path: destination.clone(),
                account: intent.account.clone(),
            });
            Ok(())
        })
        .unwrap();
    assert_eq!(fixture.registry.read().unwrap().clone_intents.len(), 1);
    let record = fixture.registry.finish_clone_intent(&intent, true).unwrap();
    assert_eq!(record.account.assignment, intent.account.assignment);
    let state = fixture.registry.read().unwrap();
    assert_eq!(state.selected, Some(destination));
    assert!(state.clone_intents.is_empty());
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[test]
fn clone_publication_rejects_same_inode_content_changes() {
    use std::os::unix::fs::MetadataExt;
    let fixture = RegistryFixture::new();
    let stage = fixture
        .directory
        .join(format!(".desktop-clone-{}", uuid::Uuid::new_v4()))
        .join("repository");
    fs::create_dir_all(&stage).unwrap();
    fs::write(stage.join("data"), "owned").unwrap();
    let stat = fs::symlink_metadata(&stage).unwrap();
    let intent = CloneIntent {
        id: uuid::Uuid::new_v4().to_string(),
        phase: "ready".into(),
        url: "https://github.com/alice/repository.git".into(),
        certificate: Some(clone_certificate(&stage).unwrap()),
        stage: stage.clone(),
        destination: fixture.directory.join("target"),
        device: stat.dev(),
        inode: stat.ino(),
        parent_identity: Some((
            fs::metadata(&fixture.directory).unwrap().dev(),
            fs::metadata(&fixture.directory).unwrap().ino(),
        )),
        account: StoredAccount {
            revision: 1,
            assignment: crate::AccountAssignment::Assigned {
                host: "github.com".into(),
                login: "alice".into(),
                id: 1,
            },
            association: None,
            source_remote: Some("origin".into()),
        },
    };
    fixture.registry.begin_clone_intent(intent.clone()).unwrap();
    fs::write(stage.join("data"), "changed").unwrap();
    assert_eq!(fs::symlink_metadata(&stage).unwrap().ino(), intent.inode);
    assert!(publish_clone_intent(&fixture.registry, &intent).is_err());
    assert!(!intent.destination.exists());
    assert_eq!(fs::read_to_string(stage.join("data")).unwrap(), "changed");
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[test]
fn clone_publication_rejects_parent_replacement() {
    use std::os::unix::fs::{MetadataExt, symlink};
    let fixture = RegistryFixture::new();
    let approved = fixture.directory.join("approved");
    let protected = fixture.directory.join("protected");
    fs::create_dir(&approved).unwrap();
    fs::create_dir(&protected).unwrap();
    let stage = approved
        .join(format!(".desktop-clone-{}", uuid::Uuid::new_v4()))
        .join("repository");
    fs::create_dir_all(&stage).unwrap();
    fs::write(stage.join("data"), "owned").unwrap();
    let metadata = fs::metadata(&stage).unwrap();
    let parent = fs::metadata(&approved).unwrap();
    let intent = CloneIntent {
        id: uuid::Uuid::new_v4().to_string(),
        phase: "ready".into(),
        url: "https://github.com/alice/repository.git".into(),
        certificate: Some(clone_certificate(&stage).unwrap()),
        stage,
        destination: approved.join("target"),
        device: metadata.dev(),
        inode: metadata.ino(),
        parent_identity: Some((parent.dev(), parent.ino())),
        account: StoredAccount {
            revision: 1,
            assignment: crate::AccountAssignment::Assigned {
                host: "github.com".into(),
                login: "alice".into(),
                id: 1,
            },
            association: None,
            source_remote: Some("origin".into()),
        },
    };
    fs::rename(&approved, fixture.directory.join("displaced")).unwrap();
    symlink(&protected, &approved).unwrap();
    assert!(publish_clone_intent(&fixture.registry, &intent).is_err());
    assert_eq!(fs::read_dir(&protected).unwrap().count(), 0);
    fs::remove_file(&approved).unwrap();
    fs::create_dir(&approved).unwrap();
    assert!(publish_clone_intent(&fixture.registry, &intent).is_err());
    assert_eq!(fs::read_dir(&approved).unwrap().count(), 0);
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[tokio::test]
async fn clone_source_swap_does_not_register_or_overwrite_user_data() {
    use std::os::unix::fs::MetadataExt;
    let fixture = RegistryFixture::new();
    let stage = fixture
        .directory
        .join(format!(".desktop-clone-{}", uuid::Uuid::new_v4()))
        .join("repository");
    fs::create_dir_all(&stage).unwrap();
    fs::write(stage.join("reviewed"), "preserve").unwrap();
    let destination = fixture.directory.join("target");
    let moved = stage.with_file_name("original");
    let metadata = fs::metadata(&stage).unwrap();
    let parent = fs::metadata(&fixture.directory).unwrap();
    let intent = CloneIntent {
        id: uuid::Uuid::new_v4().to_string(),
        phase: "ready".into(),
        url: "https://github.com/alice/repository.git".into(),
        certificate: Some(clone_certificate(&stage).unwrap()),
        stage: stage.clone(),
        destination: destination.clone(),
        device: metadata.dev(),
        inode: metadata.ino(),
        parent_identity: Some((parent.dev(), parent.ino())),
        account: StoredAccount {
            revision: 1,
            assignment: crate::AccountAssignment::Assigned {
                host: "github.com".into(),
                login: "alice".into(),
                id: 1,
            },
            association: None,
            source_remote: Some("origin".into()),
        },
    };
    fixture.registry.begin_clone_intent(intent.clone()).unwrap();
    assert!(
        publish_clone_intent_before_rename(
            &fixture.registry,
            &intent,
            || Ok(()),
            || {
                fs::rename(&stage, &moved)?;
                fs::create_dir(&stage)?;
                fs::write(stage.join("replacement"), "preserve")?;
                Ok(())
            }
        )
        .is_err()
    );
    assert_eq!(
        fs::read_to_string(moved.join("reviewed")).unwrap(),
        "preserve"
    );
    assert_eq!(
        fs::read_to_string(destination.join("replacement")).unwrap(),
        "preserve"
    );
    assert!(
        fixture
            .registry
            .read()
            .unwrap()
            .record_for_path(&destination)
            .is_none()
    );
    assert!(
        recover_selected_clone_unavailable_implementation(fixture.registry.clone(), &intent.id)
            .await
            .is_err()
    );
    assert_eq!(
        fs::read_to_string(moved.join("reviewed")).unwrap(),
        "preserve"
    );
    assert_eq!(
        fs::read_to_string(destination.join("replacement")).unwrap(),
        "preserve"
    );
    assert!(
        fixture
            .registry
            .read()
            .unwrap()
            .record_for_path(&destination)
            .is_none()
    );
    assert_eq!(fixture.registry.read().unwrap().clone_intents.len(), 1);
}

#[cfg(any(target_os = "linux", target_os = "android"))]
#[test]
fn legacy_intent_arriving_before_publish_blocks_rename() {
    use std::os::unix::fs::MetadataExt;
    let fixture = RegistryFixture::new();
    let stage = fixture
        .directory
        .join(format!(".desktop-clone-{}", uuid::Uuid::new_v4()))
        .join("repository");
    fs::create_dir_all(&stage).unwrap();
    fs::write(stage.join("data"), "preserve").unwrap();
    let metadata = fs::metadata(&stage).unwrap();
    let parent = fs::metadata(&fixture.directory).unwrap();
    let intent = CloneIntent {
        id: uuid::Uuid::new_v4().to_string(),
        phase: "ready".into(),
        url: "https://github.com/alice/repository.git".into(),
        certificate: Some(clone_certificate(&stage).unwrap()),
        stage: stage.clone(),
        destination: fixture.directory.join("target"),
        device: metadata.dev(),
        inode: metadata.ino(),
        parent_identity: Some((parent.dev(), parent.ino())),
        account: StoredAccount {
            revision: 1,
            assignment: crate::AccountAssignment::Assigned {
                host: "github.com".into(),
                login: "alice".into(),
                id: 1,
            },
            association: None,
            source_remote: Some("origin".into()),
        },
    };
    fixture.registry.begin_clone_intent(intent.clone()).unwrap();
    let mut legacy = intent.clone();
    legacy.id = uuid::Uuid::new_v4().to_string();
    legacy.stage = fixture
        .directory
        .join(format!(".desktop-clone-{}", uuid::Uuid::new_v4()))
        .join("repository");
    legacy.parent_identity = None;
    assert!(
        publish_clone_intent_before_rename(
            &fixture.registry,
            &intent,
            || {
                fs::write(
                    fixture.registry.clone_intents_path(),
                    serde_json::to_vec(&vec![legacy])?,
                )?;
                Ok(())
            },
            || Ok(())
        )
        .is_err()
    );
    assert!(!intent.destination.exists());
    assert_eq!(fs::read_to_string(stage.join("data")).unwrap(), "preserve");
    assert_eq!(fixture.registry.read().unwrap().clone_intents.len(), 2);
}

#[test]
fn publication_identity_requires_matching_actor_and_reviewed_source() {
    let mut identity = PublicationIdentity {
        host: "github.com".into(),
        owner: "Alice".into(),
        name: "project".into(),
        actor_login: "Alice".into(),
        actor_id: 42,
        owner_id: 42,
        target: crate::AccountTarget::Assigned {
            host: "github.com".into(),
            login: "Alice".into(),
        },
        account_basis: "a".repeat(64),
        source_fingerprint: "b".repeat(64),
    };
    assert!(identity.validate().is_ok());
    let hash = identity.destination_hash().unwrap();
    identity.owner = "ALICE".into();
    assert_eq!(identity.destination_hash().unwrap(), hash);
    identity.owner_id = 43;
    assert!(identity.validate().is_err());
    identity.owner_id = 42;
    identity.target = crate::AccountTarget::None {};
    assert!(identity.validate().is_err());
    identity.target = crate::AccountTarget::Effective {};
    identity.source_fingerprint = "invalid".into();
    assert!(identity.validate().is_err());
}

#[test]
fn publication_ledger_is_persistent_but_omitted_from_public_views() {
    let fixture = RegistryFixture::new();
    let path = fixture.directory.join("repo");
    fixture.registry.add(path.clone(), true).unwrap();
    let record = fixture.registry.record_for_path(&path).unwrap().unwrap();
    let mut data = fixture.registry.read().unwrap();
    data.publication_intents.push(PublicationIntent {
        id: uuid::Uuid::new_v4().to_string(),
        repository_id: "a".repeat(64),
        common_id: "b".repeat(64),
        record_id: record.id,
        phase: "created".into(),
        destination_hash: "c".repeat(64),
        remote_id: Some(8_765_432_109_876_543),
        acknowledged: false,
        identity: None,
    });
    fs::write(&fixture.registry.path, serde_json::to_vec(&data).unwrap()).unwrap();
    let loaded = fixture.registry.read().unwrap();
    assert_eq!(loaded.publication_intents.len(), 1);
    let persisted = serde_json::to_value(&loaded).unwrap();
    let view = loaded.public_view().unwrap();
    assert!(persisted.get("publication_intents").is_some());
    assert!(view.get("publication_intents").is_none());
    for key in ["version", "selected", "repositories", "records"] {
        assert_eq!(view.get(key), persisted.get(key));
    }
    assert!(!view.to_string().contains("8765432109876543"));
    fixture.registry.forget(&path).unwrap();
    let retained = fixture.registry.read().unwrap();
    assert_eq!(retained.publication_intents.len(), 1);
    assert!(
        retained
            .public_view()
            .unwrap()
            .get("publication_intents")
            .is_none()
    );
}

#[test]
fn legacy_record_lookup_is_read_only_and_account_upgrade_keeps_identity() {
    let fixture = RegistryFixture::new();
    let path = fixture.directory.join("repo");
    let original =
        serde_json::to_vec(&serde_json::json!({"version":1,"selected":path,"repositories":[path]}))
            .unwrap();
    fs::write(&fixture.registry.path, &original).unwrap();
    let record = fixture.registry.record_for_path(&path).unwrap().unwrap();
    assert_eq!(record.id, legacy_id(&path));
    assert_eq!(
        fixture
            .registry
            .record_by_id(&record.id)
            .unwrap()
            .unwrap()
            .path,
        path
    );
    assert_eq!(fs::read(&fixture.registry.path).unwrap(), original);
    let updated = disable_account(&fixture.registry, &record);
    assert_eq!(updated.id, record.id);
    assert_eq!(fixture.registry.read().unwrap().records.len(), 1);
    let after = fs::read(&fixture.registry.path).unwrap();
    assert!(
        fixture
            .registry
            .compare_and_replace_account(
                &record.id,
                0,
                StoredAccount {
                    revision: 1,
                    ..Default::default()
                }
            )
            .is_err()
    );
    assert_eq!(fs::read(&fixture.registry.path).unwrap(), after);
}

#[test]
fn worktree_switch_relocates_source_and_adopts_an_existing_target() {
    let fixture = RegistryFixture::new();
    let source = fixture.directory.join("source");
    let target = fixture.directory.join("target");
    let other = fixture.directory.join("other");
    fixture.registry.add(source.clone(), true).unwrap();
    let reviewed_source = fixture.registry.record_for_path(&source).unwrap().unwrap();
    let source_record = disable_account(&fixture.registry, &reviewed_source);
    let relocated = fixture
        .registry
        .switch_worktree_record(Some(&reviewed_source), target.clone())
        .unwrap();
    assert_eq!(relocated.id, source_record.id);
    assert_eq!(relocated.account.revision, 1);
    assert!(
        fixture
            .registry
            .switch_worktree_record(Some(&source_record), other.clone())
            .is_err()
    );
    assert!(matches!(
        relocated.account.assignment,
        crate::accounts::AccountAssignment::None {}
    ));
    assert!(fixture.registry.record_for_path(&source).unwrap().is_none());
    assert_eq!(
        fixture.registry.read().unwrap().repositories,
        vec![target.clone()]
    );
    assert!(
        fixture
            .registry
            .select_record(&source_record.id, &source)
            .is_err()
    );
    fixture.registry.add(other.clone(), false).unwrap();
    let other_record = fixture.registry.record_for_path(&other).unwrap().unwrap();
    let adopted = fixture
        .registry
        .switch_worktree(Some(&relocated.id), other.clone())
        .unwrap();
    assert_eq!(adopted.id, other_record.id);
    assert_eq!(adopted.account.revision, 0);
    assert_eq!(
        fixture
            .registry
            .record_by_id(&relocated.id)
            .unwrap()
            .unwrap()
            .path,
        target
    );
    assert_eq!(fixture.registry.read().unwrap().selected, Some(other));
}

#[test]
fn forget_and_readd_never_revives_an_old_bound_record() {
    let fixture = RegistryFixture::new();
    let path = fixture.directory.join("repo");
    fixture.registry.add(path.clone(), true).unwrap();
    let old = fixture.registry.record_for_path(&path).unwrap().unwrap();
    fixture.registry.forget(&path).unwrap();
    assert!(fixture.registry.select_record(&old.id, &path).is_err());
    assert!(fixture.registry.record_by_id(&old.id).unwrap().is_none());
    fixture.registry.add(path.clone(), true).unwrap();
    let new = fixture.registry.record_for_path(&path).unwrap().unwrap();
    assert_ne!(new.id, old.id);
    assert!(
        fixture
            .registry
            .compare_and_replace_account(
                &old.id,
                0,
                StoredAccount {
                    revision: 1,
                    ..Default::default()
                }
            )
            .is_err()
    );
}

#[test]
fn registry_rejects_duplicate_and_unrelated_records() {
    let fixture = RegistryFixture::new();
    let path = fixture.directory.join("repo");
    fixture.registry.add(path.clone(), true).unwrap();
    let mut data = fixture.registry.read().unwrap();
    data.records.push(data.records[0].clone());
    assert!(data.validate().is_err());
    data.records.pop();
    data.records[0].path = fixture.directory.join("unsaved");
    assert!(data.validate().is_err());
    data.records.clear();
    data.selected = Some(fixture.directory.join("unsaved"));
    assert!(data.validate().is_err());
}

#[test]
fn malformed_present_account_records_never_default_to_effective() {
    let fixture = RegistryFixture::new();
    let path = fixture.directory.join("repo");
    fixture.registry.add(path, true).unwrap();
    let original = serde_json::to_value(fixture.registry.read().unwrap()).unwrap();
    let mut older = original.clone();
    older["records"][0]["account"]
        .as_object_mut()
        .unwrap()
        .remove("source_remote");
    let older_bytes = serde_json::to_vec(&older).unwrap();
    fs::write(&fixture.registry.path, &older_bytes).unwrap();
    let older = fixture.registry.read().unwrap();
    assert!(older.records[0].account.source_remote.is_none());
    assert_eq!(fs::read(&fixture.registry.path).unwrap(), older_bytes);
    for malformed in 0..5 {
        let mut data = original.clone();
        let record = data["records"][0].as_object_mut().unwrap();
        match malformed {
            0 => {
                record.remove("account");
            }
            1 => {
                record["account"]
                    .as_object_mut()
                    .unwrap()
                    .remove("assignment");
            }
            2 => {
                record["account"]["assignment"] = serde_json::json!({"mode":"unknown"});
            }
            3 => {
                record["account"]["assignment"] =
                    serde_json::json!({"mode":"assigned","host":"github.com","login":"account"});
            }
            4 => {
                record["account"]["assignment"] = serde_json::json!({"mode":"assigned","host":"github.com","login":"account","id":0});
            }
            _ => unreachable!(),
        }
        let bytes = serde_json::to_vec(&data).unwrap();
        fs::write(&fixture.registry.path, &bytes).unwrap();
        assert!(
            fixture.registry.read().is_err(),
            "malformed account case {malformed}"
        );
        assert_eq!(fs::read(&fixture.registry.path).unwrap(), bytes);
    }
}

#[cfg(unix)]
#[test]
fn record_paths_preserve_distinct_native_bytes() {
    use std::{ffi::OsString, os::unix::ffi::OsStringExt};
    let fixture = RegistryFixture::new();
    let raw = |bytes| OsString::from_vec(crate::test_platform::raw_bytes(bytes));
    let first = fixture.directory.join(raw(b"repo-\xff"));
    let second = fixture.directory.join(raw(b"repo-\xfe"));
    fixture.registry.add(first.clone(), true).unwrap();
    fixture.registry.add(second.clone(), false).unwrap();
    let left = fixture.registry.record_for_path(&first).unwrap().unwrap();
    let right = fixture.registry.record_for_path(&second).unwrap().unwrap();
    assert_ne!(left.id, right.id);
    assert_eq!(
        fixture
            .registry
            .record_by_id(&left.id)
            .unwrap()
            .unwrap()
            .path,
        first
    );
    assert_eq!(
        fixture
            .registry
            .record_by_id(&right.id)
            .unwrap()
            .unwrap()
            .path,
        second
    );
    assert_ne!(
        fixture.registry.namespace_id(),
        Registry::new(fixture.directory.join("other.json")).namespace_id()
    );
}

#[test]
fn config_paths_honor_explicit_override_and_native_location() {
    let home = std::env::temp_dir().join("desktop-home");
    let local = std::env::temp_dir().join("desktop-local-app-data");
    let explicit = std::env::temp_dir().join("desktop-explicit");
    assert_eq!(
        config_directory(|key| match key {
            "XDG_CONFIG_HOME" => Some(explicit.clone().into_os_string()),
            _ => None,
        })
        .unwrap(),
        explicit
    );
    assert!(config_directory(|_| None).is_err());
    assert!(
        config_directory(|key| (key == "XDG_CONFIG_HOME").then(|| OsString::from("relative")))
            .is_err()
    );
    let native = config_directory(|key| match key {
        "XDG_CONFIG_HOME" => Some(OsString::new()),
        "HOME" => Some(home.clone().into_os_string()),
        "LOCALAPPDATA" => Some(local.clone().into_os_string()),
        _ => None,
    })
    .unwrap();
    #[cfg(target_os = "windows")]
    assert_eq!(native, local);
    #[cfg(target_os = "macos")]
    assert_eq!(native, home.join("Library/Application Support"));
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    assert_eq!(native, home.join(".config"));
}
