use super::super::*;
use super::support::*;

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
