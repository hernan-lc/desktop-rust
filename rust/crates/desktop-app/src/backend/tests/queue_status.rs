use super::*;

#[test]
fn queued_reads_are_cancellable_and_registration_is_released() {
    let backend = Backend::new(1).unwrap();
    let id = uuid::Uuid::new_v4();
    let args = vec![json!({"repository_path":"/missing", "method":"status", "request_id":id})];
    let job = backend.admit(args.clone()).unwrap();
    assert!(backend.admit(args.clone()).is_err());
    backend.cancel(&[json!({"request_id":id})]).unwrap();
    assert!(matches!(backend.read(job), Err(AppError::Coded { code, .. }) if code == "cancelled"));
    let job = backend.admit(args.clone()).unwrap();
    backend.cancel_all();
    assert!(matches!(backend.read(job), Err(AppError::Coded { code, .. }) if code == "cancelled"));
    drop(backend.admit(args).unwrap());
    assert!(backend.jobs.lock().unwrap().is_empty());
}

#[test]
fn reads_large_status_through_wry() {
    let root =
        std::env::temp_dir().join(format!("desktop-wry-large-status-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&root).unwrap();
    assert!(
        Command::new("git")
            .args(["init", "-q"])
            .arg(&root)
            .status()
            .unwrap()
            .success()
    );
    let padding = "x".repeat(228);
    for index in 0..9_200 {
        fs::write(root.join(format!("{index:05}-{padding}")), b"").unwrap();
    }
    let backend = Backend::new(16).unwrap();
    let records = backend
        .read_args(vec![
            json!({"repository_path":root,"method":"status_detailed","include_untracked":true}),
        ])
        .unwrap();
    assert_eq!(
        records
            .as_array()
            .unwrap()
            .iter()
            .filter(|entry| entry["entry_kind"] == "?")
            .count(),
        9_200
    );
    fs::remove_dir_all(root).unwrap();
}
