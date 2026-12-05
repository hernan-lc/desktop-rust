use super::super::*;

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
