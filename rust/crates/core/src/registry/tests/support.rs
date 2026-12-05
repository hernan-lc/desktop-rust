use super::super::*;

pub(super) fn valid_clone_account() -> CloneAccount {
    CloneAccount {
        host: "github.com".into(),
        login: "alice".into(),
        id: 42,
    }
}

pub(super) struct RegistryFixture {
    pub(super) directory: PathBuf,
    pub(super) registry: Registry,
}
impl RegistryFixture {
    pub(super) fn new() -> Self {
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
pub(super) fn disable_account(
    registry: &Registry,
    record: &SavedRepositoryRecord,
) -> SavedRepositoryRecord {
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
