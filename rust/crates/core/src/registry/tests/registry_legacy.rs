use super::super::*;
use super::support::*;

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
