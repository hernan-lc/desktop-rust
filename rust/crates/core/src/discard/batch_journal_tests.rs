use super::*;

fn record() -> Record {
    let absent = FileState::absent();
    Record {
        purpose: Purpose::Discard,
        unavailable_lfs: vec![],
        version: 2,
        id: uuid::Uuid::new_v4().to_string(),
        repository_id: "test".into(),
        created_ns: 0,
        state: "prepared".into(),
        head: None,
        branch: None,
        scope: DiscardScope::AllChanges,
        changes: vec![Change {
            skip_working: false,
            path: GitPath::Text("file".into()),
            before: absent.clone(),
            after: absent,
            before_index: vec![],
            after_index: vec![],
        }],
        hash_length: 40,
        exact_before: None,
        exact_after: None,
        objects: vec![],
        lfs: vec![],
        shared: vec![],
        operation: None,
    }
}

#[test]
fn refuses_oversized_or_duplicate_recovery_records() {
    let dir = std::env::temp_dir().join(format!("desktop-batch-record-{}", uuid::Uuid::new_v4()));
    fs::create_dir(&dir).unwrap();
    let mut oversized = record();
    oversized.operation = Some("x".repeat(MAX_MANIFEST_BYTES));
    assert!(write_record(&dir, &oversized).is_err());
    assert!(!dir.join("manifest.json").exists());
    let mut duplicate = record();
    duplicate.changes.push(duplicate.changes[0].clone());
    write_record(&dir, &duplicate).unwrap();
    assert!(read_record(&dir, &duplicate.id).is_err());
    fs::remove_dir_all(dir).unwrap();
}
