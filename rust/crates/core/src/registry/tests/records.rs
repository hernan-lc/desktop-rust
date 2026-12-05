use super::super::*;
use super::support::*;
use std::ffi::OsString;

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
