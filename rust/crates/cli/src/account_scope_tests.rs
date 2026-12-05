use super::*;

#[test]
fn explicit_repository_fallback_cannot_discard_saved_or_invalid_assignment_scope() {
    let directory = std::env::temp_dir().join(format!("desktop-cli-scope-{}", uuid_for_test()));
    std::fs::create_dir_all(directory.join("saved/subdir")).unwrap();
    let registry = desktop_core::Registry::new(directory.join("repositories.json"));
    registry.add(directory.join("saved"), false).unwrap();
    let scope = CliRepositoryScope {
        registry: Some(registry.clone()),
        record_id: None,
    };
    assert!(
        !scope
            .permits_unbound_github(&directory.join("saved/subdir"))
            .unwrap()
    );
    assert!(
        scope
            .permits_unbound_github(&directory.join("unrelated"))
            .unwrap()
    );
    let fixed = CliRepositoryScope {
        registry: Some(registry),
        record_id: Some("retained-record".into()),
    };
    assert!(
        !fixed
            .permits_unbound_github(&directory.join("unrelated"))
            .unwrap()
    );
    std::fs::write(directory.join("repositories.json"), b"invalid registry").unwrap();
    assert!(
        scope
            .permits_unbound_github(&directory.join("unrelated"))
            .is_err()
    );
    std::fs::remove_dir_all(directory).unwrap();
}
fn uuid_for_test() -> String {
    format!(
        "{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    )
}
