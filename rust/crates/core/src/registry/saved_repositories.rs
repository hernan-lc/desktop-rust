use super::{SavedRepositories, SavedRepositoryRecord, legacy_id};
use crate::accounts::StoredAccount;
use anyhow::{Context, Result};
use std::path::Path;

impl SavedRepositories {
    /// Public repository listings exclude private, authoritative recovery state.
    pub fn public_view(&self) -> Result<serde_json::Value> {
        let mut view = serde_json::to_value(self)?;
        view.as_object_mut()
            .context("Invalid saved repository view")?
            .remove("publication_intents");
        view.as_object_mut()
            .context("Invalid saved repository view")?
            .remove("clone_intents");
        Ok(view)
    }

    pub(super) fn validate(&self) -> Result<()> {
        use std::collections::HashSet;
        let mut paths = HashSet::new();
        let mut clone_ids = HashSet::new();
        anyhow::ensure!(
            self.clone_intents.len() <= 2000,
            "Invalid clone recovery ledger"
        );
        for intent in &self.clone_intents {
            let parent = intent
                .stage
                .parent()
                .context("Invalid clone recovery stage")?;
            let name = parent
                .file_name()
                .and_then(|name| name.to_str())
                .and_then(|name| name.strip_prefix(".desktop-clone-"));
            anyhow::ensure!(
                uuid::Uuid::parse_str(&intent.id).is_ok_and(|id| id.to_string() == intent.id)
                    && matches!(intent.phase.as_str(), "downloading" | "checkout" | "ready")
                    && match (&*intent.phase, &intent.certificate) {
                        ("ready", Some(hash)) =>
                            hash.len() == 64
                                && hash
                                    .bytes()
                                    .all(|byte| byte.is_ascii_digit()
                                        || (b'a'..=b'f').contains(&byte)),
                        ("downloading" | "checkout", None) => true,
                        _ => false,
                    }
                    && intent
                        .url
                        .get(..8)
                        .is_some_and(|scheme| scheme.eq_ignore_ascii_case("https://"))
                    && !intent.url.contains(['@', '?', '#', '\n', '\r', '\0'])
                    && crate::RepositoryIdentity::from_url(&intent.url).is_ok()
                    && clone_ids.insert(&intent.id)
                    && intent.stage.is_absolute()
                    && intent.destination.is_absolute()
                    && intent
                        .stage
                        .file_name()
                        .is_some_and(|name| name == "repository")
                    && parent.parent() == intent.destination.parent()
                    && name
                        .is_some_and(|name| uuid::Uuid::parse_str(name)
                            .is_ok_and(|id| id.to_string() == name))
                    && matches!(
                        intent.account.assignment,
                        crate::AccountAssignment::Assigned { .. }
                    )
                    && intent.account.revision == 1
                    && intent.account.association.is_none()
                    && intent.account.source_remote.as_deref() == Some("origin"),
                "Invalid clone recovery ledger"
            );
            intent.account.validate()?;
            let identity = crate::RepositoryIdentity::from_url(&intent.url)?;
            let crate::AccountAssignment::Assigned { host, .. } = &intent.account.assignment else {
                unreachable!()
            };
            anyhow::ensure!(
                identity.host.eq_ignore_ascii_case(host),
                "Invalid clone recovery account host"
            );
        }
        for path in &self.repositories {
            anyhow::ensure!(
                path.is_absolute() && paths.insert(path),
                "Invalid saved repository paths"
            );
        }
        anyhow::ensure!(
            self.selected
                .as_ref()
                .is_none_or(|path| paths.contains(path)),
            "Selected repository is not saved"
        );
        let mut ids = HashSet::new();
        let mut records = HashSet::new();
        for record in &self.records {
            let valid_id = record.id.strip_prefix("legacy-").is_some_and(|hash| {
                hash.len() == 64
                    && hash
                        .bytes()
                        .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            }) || uuid::Uuid::parse_str(&record.id)
                .is_ok_and(|id| id.to_string() == record.id);
            anyhow::ensure!(
                valid_id
                    && ids.insert(record.id.clone())
                    && records.insert(&record.path)
                    && paths.contains(&record.path),
                "Invalid saved repository records"
            );
            record.account.validate()?;
        }
        for path in &self.repositories {
            if !records.contains(path) {
                anyhow::ensure!(
                    ids.insert(legacy_id(path)),
                    "Invalid saved repository record identity"
                );
            }
        }
        anyhow::ensure!(
            self.publication_intents.len() <= 1000,
            "Invalid publication ledger"
        );
        let mut intent_ids = HashSet::new();
        let mut intent_repositories = HashSet::new();
        for intent in &self.publication_intents {
            let valid_hash = intent.repository_id.len() == 64
                && intent
                    .repository_id
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
            let valid_receipt =
                uuid::Uuid::parse_str(&intent.id).is_ok_and(|id| id.to_string() == intent.id);
            anyhow::ensure!(
                valid_hash
                    && valid_receipt
                    && (intent.common_id.is_empty()
                        || (intent.common_id.len() == 64
                            && intent
                                .common_id
                                .bytes()
                                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))))
                    && intent_ids.insert(&intent.id)
                    && intent_repositories.insert(&intent.repository_id)
                    && matches!(
                        intent.phase.as_str(),
                        "creation_unknown"
                            | "created"
                            | "origin_unknown"
                            | "origin_added"
                            | "assignment_unknown"
                            | "account_assigned"
                    )
                    && ((intent.phase != "creation_unknown") == intent.remote_id.is_some())
                    && (matches!(intent.phase.as_str(), "creation_unknown" | "created")
                        || intent.identity.is_some())
                    && intent
                        .remote_id
                        .is_none_or(|id| id > 0 && id <= 9_007_199_254_740_991)
                    && intent.destination_hash.len() == 64
                    && intent
                        .destination_hash
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                    && (uuid::Uuid::parse_str(&intent.record_id)
                        .is_ok_and(|id| id.to_string() == intent.record_id)
                        || intent
                            .record_id
                            .strip_prefix("legacy-")
                            .is_some_and(|value| value.len() == 64
                                && value
                                    .bytes()
                                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))),
                "Invalid publication ledger"
            );
            if let Some(identity) = &intent.identity {
                identity.validate()?;
                anyhow::ensure!(
                    identity.destination_hash()? == intent.destination_hash,
                    "Invalid publication ledger"
                );
            }
        }
        Ok(())
    }
    pub(super) fn record_for_path(&self, path: &Path) -> Option<SavedRepositoryRecord> {
        if !self.repositories.iter().any(|saved| saved == path) {
            return None;
        }
        Some(
            self.records
                .iter()
                .find(|record| record.path == path)
                .cloned()
                .unwrap_or_else(|| SavedRepositoryRecord {
                    id: legacy_id(path),
                    path: path.to_owned(),
                    account: StoredAccount::default(),
                }),
        )
    }
    pub(crate) fn record_by_id(&self, id: &str) -> Option<SavedRepositoryRecord> {
        self.records
            .iter()
            .find(|record| record.id == id)
            .cloned()
            .or_else(|| {
                self.repositories
                    .iter()
                    .filter(|path| !self.records.iter().any(|record| &record.path == *path))
                    .find(|path| legacy_id(path) == id)
                    .and_then(|path| self.record_for_path(path))
            })
    }
    pub(crate) fn persist_record(&mut self, record: SavedRepositoryRecord) {
        if let Some(saved) = self.records.iter_mut().find(|saved| saved.id == record.id) {
            *saved = record;
        } else {
            self.records.push(record);
        }
    }
}
