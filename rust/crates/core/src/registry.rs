//! Persistent repository selection, independent of the legacy shell and browser storage.
use crate::{Repository, accounts::StoredAccount, args, process};
use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
};

#[derive(Clone)]
pub struct Registry {
    path: PathBuf,
    // Exact descriptor paths remain valid in cloned registries used by
    // detached blocking operations after the caller is cancelled.
    owned_handles: Option<std::sync::Arc<Vec<std::sync::Arc<fs::File>>>>,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SavedRepositories {
    pub version: u32,
    #[serde(with = "crate::paths::optional")]
    pub selected: Option<PathBuf>,
    #[serde(with = "crate::paths::list")]
    pub repositories: Vec<PathBuf>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub records: Vec<SavedRepositoryRecord>,
    /// Authoritative publication intents survive removal of a saved record.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) publication_intents: Vec<PublicationIntent>,
    /// Private write-ahead records for selected-account clone publication.
    #[serde(skip)]
    pub(crate) clone_intents: Vec<CloneIntent>,
}

/// Open each private sidecar once, without following its final component, and
/// enforce the bound on that same descriptor even if the pathname is swapped.
fn open_private_sidecar(path: &Path) -> Result<Option<fs::File>> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_FLAG_OPEN_REPARSE_POINT: inspect the link itself, never its target.
        options.custom_flags(0x0020_0000);
    }
    match options.open(path) {
        Ok(file) => Ok(Some(file)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(_) => bail!("Cannot safely inspect private registry metadata"),
    }
}

fn read_private_descriptor(file: &fs::File, limit: u64) -> Result<Vec<u8>> {
    use std::io::Read;
    let before = file.metadata()?;
    anyhow::ensure!(
        before.is_file() && before.len() <= limit,
        "Invalid private registry metadata"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        anyhow::ensure!(before.nlink() == 1, "Invalid private registry metadata");
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        anyhow::ensure!(
            before.file_attributes() & 0x400 == 0,
            "Invalid private registry metadata"
        );
    }
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes)?;
    let after = file.metadata()?;
    anyhow::ensure!(
        bytes.len() as u64 == before.len()
            && after.len() == before.len()
            && after.modified().ok() == before.modified().ok(),
        "Private registry metadata changed while reading"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        anyhow::ensure!(
            before.dev() == after.dev()
                && before.ino() == after.ino()
                && after.nlink() == 1
                && before.ctime() == after.ctime()
                && before.ctime_nsec() == after.ctime_nsec(),
            "Private registry metadata changed while reading"
        );
    }
    Ok(bytes)
}

fn read_private_sidecar(path: &Path, limit: u64) -> Result<Option<Vec<u8>>> {
    open_private_sidecar(path)?
        .map(|file| read_private_descriptor(&file, limit))
        .transpose()
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CloneIntent {
    pub(crate) id: String,
    pub(crate) phase: String,
    pub(crate) url: String,
    pub(crate) certificate: Option<String>,
    #[serde(with = "record_path")]
    pub(crate) stage: PathBuf,
    #[serde(with = "record_path")]
    pub(crate) destination: PathBuf,
    pub(crate) device: u64,
    pub(crate) inode: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) parent_identity: Option<(u64, u64)>,
    pub(crate) account: StoredAccount,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PublicationIntent {
    pub id: String,
    pub repository_id: String,
    /// Canonical common Git directory links related worktrees.
    #[serde(default)]
    pub common_id: String,
    pub record_id: String,
    pub phase: String,
    /// Digest only: user input or credentials never appear in registry output.
    pub destination_hash: String,
    pub remote_id: Option<u64>,
    pub acknowledged: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity: Option<PublicationIdentity>,
}

/// Private, previously reviewed source and destination; never serialized in public views.
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PublicationIdentity {
    pub host: String,
    pub owner: String,
    pub name: String,
    pub actor_login: String,
    pub actor_id: u64,
    pub owner_id: u64,
    pub target: crate::AccountTarget,
    pub account_basis: String,
    pub source_fingerprint: String,
}
impl PublicationIdentity {
    pub(crate) fn validate(&self) -> Result<()> {
        crate::github::validate_repository(&format!("{}/{}/{}", self.host, self.owner, self.name))
            .map_err(|_| anyhow::anyhow!("Invalid publication identity"))?;
        anyhow::ensure!(
            self.host == self.host.to_ascii_lowercase()
                && self.host.len() <= 253
                && self.owner.len() <= 256
                && self.name.len() <= 100
                && !self.actor_login.is_empty()
                && self.actor_login.len() <= 256
                && !self.actor_login.starts_with('-')
                && !matches!(self.actor_login.as_str(), "." | "..")
                && self
                    .actor_login
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_.[]".contains(&b))
                && [&self.account_basis, &self.source_fingerprint]
                    .iter()
                    .all(|hash| hash.len() == 64
                        && hash
                            .bytes()
                            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)))
                && (1..=9_007_199_254_740_991).contains(&self.actor_id)
                && (1..=9_007_199_254_740_991).contains(&self.owner_id)
                && (!self.owner.eq_ignore_ascii_case(&self.actor_login)
                    || self.owner_id == self.actor_id),
            "Invalid publication identity"
        );
        match &self.target {
            crate::AccountTarget::Effective {} => {}
            crate::AccountTarget::Assigned { host, login } => anyhow::ensure!(
                host.eq_ignore_ascii_case(&self.host)
                    && login.eq_ignore_ascii_case(&self.actor_login),
                "Invalid publication account"
            ),
            crate::AccountTarget::None {} => anyhow::bail!("Invalid publication account"),
        }
        Ok(())
    }
    pub(crate) fn destination_hash(&self) -> Result<String> {
        use sha2::{Digest, Sha256};
        Ok(format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&(
                self.host.to_ascii_lowercase(),
                self.owner.to_ascii_lowercase(),
                self.name.to_ascii_lowercase()
            ))?)
        ))
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SavedRepositoryRecord {
    pub id: String,
    #[serde(with = "record_path")]
    pub path: PathBuf,
    pub account: StoredAccount,
}

mod record_path {
    use super::*;
    pub fn serialize<S: serde::Serializer>(path: &Path, serializer: S) -> Result<S::Ok, S::Error> {
        match path.to_str() {
            Some(path) => serializer.serialize_str(path),
            None => crate::GitPath::Bytes {
                bytes: path.as_os_str().as_encoded_bytes().to_vec(),
            }
            .serialize(serializer),
        }
    }
    pub fn deserialize<'de, D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> Result<PathBuf, D::Error> {
        crate::directory_path(crate::GitPath::deserialize(deserializer)?)
            .map_err(serde::de::Error::custom)
    }
}

fn legacy_id(path: &Path) -> String {
    use sha2::{Digest, Sha256};
    format!(
        "legacy-{:x}",
        Sha256::digest(path.as_os_str().as_encoded_bytes())
    )
}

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

    fn validate(&self) -> Result<()> {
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
    fn record_for_path(&self, path: &Path) -> Option<SavedRepositoryRecord> {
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

impl Registry {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path: std::path::absolute(&path).unwrap_or(path),
            owned_handles: None,
        }
    }

    #[cfg(any(target_os = "linux", target_os = "android"))]
    fn with_owned_handles(mut self, handles: Vec<std::sync::Arc<fs::File>>) -> Self {
        self.owned_handles = Some(std::sync::Arc::new(handles));
        self
    }

    /// Credential-free identity for this registry's configuration namespace.
    pub fn namespace_id(&self) -> String {
        use sha2::{Digest, Sha256};
        format!(
            "{:x}",
            Sha256::digest(self.path.as_os_str().as_encoded_bytes())
        )
    }

    pub fn default_path() -> Result<PathBuf> {
        let base = config_directory(|key| std::env::var_os(key))?;
        Ok(base.join("desktop-rs/repositories.json"))
    }

    pub fn read(&self) -> Result<SavedRepositories> {
        let mut data = match fs::read(&self.path) {
            Ok(bytes) => {
                let data: SavedRepositories = serde_json::from_slice(&bytes)
                    .context("read repository registry; existing data was not overwritten")?;
                if data.version != 1 {
                    bail!("unsupported repository registry version {}", data.version);
                }
                data.validate()?;
                data
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => SavedRepositories {
                version: 1,
                ..Default::default()
            },
            Err(error) => return Err(error.into()),
        };
        data.clone_intents = self.read_clone_intents()?;
        data.validate()?;
        Ok(data)
    }

    fn clone_intents_path(&self) -> PathBuf {
        let mut path = self.path.as_os_str().to_os_string();
        path.push(".clone-intents.json");
        path.into()
    }

    fn read_clone_intents(&self) -> Result<Vec<CloneIntent>> {
        let mut records = Vec::new();
        for (path, v2) in [
            (self.clone_intents_path(), false),
            (self.clone_intents_v2_path(), true),
        ] {
            if let Some(value) = read_private_sidecar(&path, 16 * 1024 * 1024)? {
                let entries = serde_json::from_slice::<Vec<CloneIntent>>(&value)
                    .context("Invalid clone recovery ledger")?;
                anyhow::ensure!(entries.len() <= 1000, "Invalid clone recovery ledger");
                anyhow::ensure!(
                    entries
                        .iter()
                        .all(|item| item.parent_identity.is_some() == v2),
                    "Invalid clone recovery ledger version"
                );
                records.extend(entries);
            }
        }
        Ok(records)
    }

    fn clone_intents_v2_path(&self) -> PathBuf {
        let mut path = self.path.as_os_str().to_os_string();
        path.push(".clone-intents-v2.json");
        path.into()
    }

    fn write_clone_intents(&self, previous: &[CloneIntent], next: &[CloneIntent]) -> Result<()> {
        let legacy = |items: &[CloneIntent]| {
            items
                .iter()
                .filter(|item| item.parent_identity.is_none())
                .cloned()
                .collect::<Vec<_>>()
        };
        anyhow::ensure!(
            serde_json::to_vec(&legacy(previous))? == serde_json::to_vec(&legacy(next))?,
            "Older clone recovery records require manual inspection"
        );
        let expected = serde_json::to_vec(
            &previous
                .iter()
                .filter(|item| item.parent_identity.is_some())
                .collect::<Vec<_>>(),
        )?;
        let next_v2 = next
            .iter()
            .filter(|item| item.parent_identity.is_some())
            .cloned()
            .collect::<Vec<_>>();
        anyhow::ensure!(
            serde_json::to_vec_pretty(&next_v2)?.len().saturating_add(1) <= 16 * 1024 * 1024,
            "Clone recovery ledger is full; inspect existing records"
        );
        let path = self.clone_intents_v2_path();
        crate::storage::update(
            &path,
            || match read_private_sidecar(&path, 16 * 1024 * 1024)? {
                Some(bytes) => Ok(serde_json::from_slice::<Vec<CloneIntent>>(&bytes)?),
                None => Ok(Vec::new()),
            },
            |current| {
                anyhow::ensure!(
                    serde_json::to_vec(current)? == expected,
                    "Clone recovery ledger changed"
                );
                *current = next_v2;
                Ok(())
            },
        )?;
        Ok(())
    }

    /// Call with a root returned by Repository::open. Select and deduplicate atomically.
    pub fn add(&self, root: PathBuf, select: bool) -> Result<SavedRepositories> {
        self.update(move |data| {
            let record = data
                .record_for_path(&root)
                .unwrap_or_else(|| SavedRepositoryRecord {
                    id: uuid::Uuid::new_v4().to_string(),
                    path: root.clone(),
                    account: StoredAccount::default(),
                });
            if !data.repositories.contains(&root) {
                data.repositories.push(root.clone());
            }
            data.persist_record(record);
            if select {
                data.selected = Some(root);
            }
            Ok(())
        })
    }

    /// Save a newly cloned root and its verified account together, without
    /// selecting it while checkout is still incomplete.
    fn add_assigned_clone(
        &self,
        root: PathBuf,
        account: StoredAccount,
    ) -> Result<SavedRepositoryRecord> {
        account.validate()?;
        let mut saved = None;
        self.update(|data| {
            anyhow::ensure!(
                data.record_for_path(&root).is_none(),
                "Clone destination is already saved; inspect it before retrying"
            );
            let record = SavedRepositoryRecord {
                id: uuid::Uuid::new_v4().to_string(),
                path: root.clone(),
                account: account.clone(),
            };
            data.repositories.push(root.clone());
            data.persist_record(record.clone());
            saved = Some(record);
            Ok(())
        })?;
        saved.context("Clone account could not be saved")
    }

    /// Persist recovery information before an irreversible directory publish.
    fn begin_clone_intent(&self, intent: CloneIntent) -> Result<()> {
        self.update(|data| {
            anyhow::ensure!(
                data.record_for_path(&intent.destination).is_none(),
                "Clone destination is already saved"
            );
            anyhow::ensure!(
                data.clone_intents
                    .iter()
                    .filter(|saved| saved.parent_identity.is_some())
                    .count()
                    < 1000,
                "Clone recovery ledger is full; inspect existing records"
            );
            anyhow::ensure!(
                !data
                    .clone_intents
                    .iter()
                    .any(|saved| saved.destination == intent.destination),
                "Another clone already needs recovery for this destination"
            );
            data.clone_intents.push(intent.clone());
            Ok(())
        })?;
        Ok(())
    }

    /// Complete a verified publication without changing an unrelated selection.
    fn finish_clone_intent(
        &self,
        intent: &CloneIntent,
        select: bool,
    ) -> Result<SavedRepositoryRecord> {
        // Hash outside the global registry lock; the short locked section
        // checks both the ledger and the destination's directory identity.
        #[cfg(any(target_os = "linux", target_os = "android"))]
        let (parent, certificate_path) = pinned_clone_destination(intent)?;
        #[cfg(any(target_os = "linux", target_os = "android"))]
        verify_clone_certificate(&certificate_path, intent)?;
        #[cfg(not(any(target_os = "linux", target_os = "android")))]
        verify_clone_identity(&intent.destination, intent.device, intent.inode)?;
        let mut completed = None;
        self.update(|data| {
            anyhow::ensure!(
                data.clone_intents
                    .iter()
                    .filter(|saved| saved.destination == intent.destination)
                    .count()
                    == 1,
                "Conflicting clone recovery records require manual inspection"
            );
            let saved = data
                .clone_intents
                .iter()
                .find(|saved| saved.id == intent.id)
                .context("Clone recovery record changed")?;
            anyhow::ensure!(
                saved.phase == "ready"
                    && saved.certificate == intent.certificate
                    && saved.url == intent.url
                    && saved.stage == intent.stage
                    && saved.destination == intent.destination
                    && saved.device == intent.device
                    && saved.inode == intent.inode
                    && saved.parent_identity == intent.parent_identity
                    && serde_json::to_vec(&saved.account)? == serde_json::to_vec(&intent.account)?,
                "Clone recovery record changed"
            );
            #[cfg(any(target_os = "linux", target_os = "android"))]
            {
                let _ = pinned_clone_destination(intent)?;
            }
            #[cfg(not(any(target_os = "linux", target_os = "android")))]
            verify_clone_identity(&intent.destination, intent.device, intent.inode)?;
            let record = if let Some(existing) = data.record_for_path(&intent.destination) {
                anyhow::ensure!(
                    existing.id == intent.id
                        && serde_json::to_vec(&existing.account)?
                            == serde_json::to_vec(&saved.account)?,
                    "Clone destination was saved separately; inspect it before retrying"
                );
                existing
            } else {
                anyhow::ensure!(
                    data.record_by_id(&intent.id).is_none(),
                    "Clone identity was saved elsewhere; inspect it before retrying"
                );
                let record = SavedRepositoryRecord {
                    id: intent.id.clone(),
                    path: intent.destination.clone(),
                    account: saved.account.clone(),
                };
                data.repositories.push(record.path.clone());
                data.persist_record(record.clone());
                record
            };
            if select {
                data.selected = Some(record.path.clone());
            }
            completed = Some(record);
            Ok(())
        })?;
        #[cfg(any(target_os = "linux", target_os = "android"))]
        drop(parent);
        let completed = completed.context("Clone publication could not be saved")?;
        // The main registry must be durable before removing the separate
        // journal. If interrupted here, the stable record ID makes replay
        // idempotent and never adopts another repository's account.
        self.update(|data| {
            anyhow::ensure!(
                data.clone_intents
                    .iter()
                    .filter(|saved| saved.destination == intent.destination)
                    .count()
                    == 1,
                "Conflicting clone recovery records require manual inspection"
            );
            let saved = data
                .clone_intents
                .iter()
                .find(|saved| saved.id == intent.id)
                .context("Clone recovery record changed")?;
            let record = data
                .record_by_id(&intent.id)
                .context("Clone publication record changed")?;
            anyhow::ensure!(
                saved.phase == "ready"
                    && saved.certificate == intent.certificate
                    && saved.url == intent.url
                    && saved.stage == intent.stage
                    && saved.destination == intent.destination
                    && saved.device == intent.device
                    && saved.inode == intent.inode
                    && saved.parent_identity == intent.parent_identity
                    && serde_json::to_vec(&saved.account)? == serde_json::to_vec(&intent.account)?
                    && record.path == intent.destination
                    && serde_json::to_vec(&record.account)? == serde_json::to_vec(&intent.account)?,
                "Clone publication record changed"
            );
            data.clone_intents.retain(|saved| saved.id != intent.id);
            Ok(())
        })?;
        Ok(completed)
    }

    fn advance_clone_intent(
        &self,
        intent: &CloneIntent,
        from: &str,
        to: &str,
        certificate: Option<String>,
    ) -> Result<()> {
        anyhow::ensure!(
            matches!(
                (from, to),
                ("downloading", "checkout") | ("checkout", "ready")
            ),
            "Invalid clone recovery transition"
        );
        anyhow::ensure!(
            (to == "ready") == certificate.is_some(),
            "Invalid clone recovery certificate"
        );
        self.update(|data| {
            anyhow::ensure!(
                data.clone_intents
                    .iter()
                    .filter(|saved| saved.destination == intent.destination)
                    .count()
                    == 1,
                "Conflicting clone recovery records require manual inspection"
            );
            let saved = data
                .clone_intents
                .iter_mut()
                .find(|saved| saved.id == intent.id)
                .context("Clone recovery record changed")?;
            anyhow::ensure!(
                saved.phase == from
                    && saved.url == intent.url
                    && saved.stage == intent.stage
                    && saved.destination == intent.destination
                    && saved.device == intent.device
                    && saved.inode == intent.inode
                    && saved.parent_identity == intent.parent_identity
                    && serde_json::to_vec(&saved.account)? == serde_json::to_vec(&intent.account)?,
                "Clone recovery record changed"
            );
            saved.phase = to.into();
            saved.certificate = certificate.clone();
            Ok(())
        })?;
        Ok(())
    }

    fn ensure_uncontested_clone(&self, intent: &CloneIntent) -> Result<()> {
        let state = self.read()?;
        anyhow::ensure!(
            state
                .clone_intents
                .iter()
                .filter(|saved| saved.destination == intent.destination)
                .count()
                == 1,
            "Conflicting clone recovery records require manual inspection"
        );
        Ok(())
    }

    /// Recovery records contain no credential material. They are returned only
    /// on an explicit recovery request, never in the regular repository list.
    pub fn clone_recovery_records(&self) -> Result<serde_json::Value> {
        let state = self.read()?;
        let mut counts = std::collections::HashMap::new();
        for intent in &state.clone_intents {
            *counts.entry(&intent.destination).or_insert(0_usize) += 1;
        }
        let records = state
            .clone_intents
            .iter()
            .map(|intent| {
                let conflicted = counts.get(&intent.destination) != Some(&1);
                let recoverable =
                    !conflicted && intent.parent_identity.is_some() && intent.phase == "ready";
                let mut value = serde_json::to_value(intent)?;
                let object = value
                    .as_object_mut()
                    .context("Invalid clone recovery record")?;
                // Recovery UIs need only the paths and phase. URL, account, file
                // identities and certificates remain private to the journal.
                object.retain(|key, _| {
                    matches!(key.as_str(), "id" | "phase" | "stage" | "destination")
                });
                object.insert("recoverable".into(), serde_json::Value::Bool(recoverable));
                object.insert("conflicted".into(), serde_json::Value::Bool(conflicted));
                Ok(value)
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(serde_json::Value::Array(records))
    }

    pub fn select(&self, root: PathBuf) -> Result<SavedRepositories> {
        self.update(move |data| {
            if !data.repositories.contains(&root) {
                bail!("repository is not saved; add it first");
            }
            let record = data
                .record_for_path(&root)
                .context("Repository is not saved")?;
            data.persist_record(record);
            data.selected = Some(root);
            Ok(())
        })
    }

    /// Clear only the current selection; saved repositories and accounts remain.
    pub fn clear_selection(&self) -> Result<SavedRepositories> {
        self.update(|data| {
            data.selected = None;
            Ok(())
        })
    }

    /// Select a previously bound record without recreating a forgotten path.
    pub fn select_record(&self, id: &str, expected_path: &Path) -> Result<SavedRepositoryRecord> {
        let mut selected = None;
        self.update(|data| {
            let record = data
                .record_by_id(id)
                .context("Saved repository changed; select it again")?;
            anyhow::ensure!(
                record.path == expected_path,
                "Saved repository working tree changed; select it again"
            );
            data.persist_record(record.clone());
            data.selected = Some(record.path.clone());
            selected = Some(record);
            Ok(())
        })?;
        selected.context("Saved repository was not selected")
    }

    /// Forget metadata only. Repository contents are never removed.
    pub fn forget(&self, root: &Path) -> Result<SavedRepositories> {
        self.update(|data| {
            data.repositories.retain(|path| path != root);
            data.records.retain(|record| record.path != root);
            if data.selected.as_deref() == Some(root) {
                data.selected = None;
            }
            Ok(())
        })
    }

    /// Exact saved-root lookup; legacy entries are synthesized without writing.
    pub fn record_for_path(&self, path: &Path) -> Result<Option<SavedRepositoryRecord>> {
        Ok(self.read()?.record_for_path(path))
    }

    pub fn record_by_id(&self, id: &str) -> Result<Option<SavedRepositoryRecord>> {
        Ok(self.read()?.record_by_id(id))
    }

    /// Publish an account change only if the saved record and revision still exist.
    pub fn compare_and_replace_account(
        &self,
        id: &str,
        expected_revision: u64,
        account: StoredAccount,
    ) -> Result<SavedRepositoryRecord> {
        anyhow::ensure!(
            account.revision
                == expected_revision
                    .checked_add(1)
                    .context("Account revision overflow")?,
            "Invalid replacement account revision"
        );
        let mut updated = None;
        self.update(|data| {
            let mut record = data
                .record_by_id(id)
                .context("Saved repository changed; select it again")?;
            anyhow::ensure!(
                record.account.revision == expected_revision,
                "Repository account changed; load it again"
            );
            record.account = account;
            data.persist_record(record.clone());
            updated = Some(record);
            Ok(())
        })?;
        updated.context("Saved repository account was not updated")
    }

    /// Move a reviewed saved worktree record without stealing an unrelated
    /// selection or replacing a destination's separately saved identity.
    pub(crate) fn relocate_worktree_record(
        &self,
        source: &SavedRepositoryRecord,
        target: PathBuf,
        follow_current: bool,
    ) -> Result<Option<SavedRepositoryRecord>> {
        let mut moved = None;
        self.update(|data| {
            let Some(mut record) = data.record_by_id(&source.id) else {
                return Ok(());
            };
            anyhow::ensure!(
                record.path == source.path && record.account.revision == source.account.revision,
                "Saved worktree account changed; reload before moving it"
            );
            if target == source.path {
                moved = Some(record);
                return Ok(());
            }
            anyhow::ensure!(
                data.record_for_path(&target).is_none(),
                "The destination already has a saved repository identity"
            );
            for path in &mut data.repositories {
                if *path == source.path {
                    *path = target.clone();
                }
            }
            if follow_current && data.selected.as_deref() == Some(source.path.as_path()) {
                data.selected = Some(target.clone());
            } else if data.selected.as_deref() == Some(source.path.as_path()) {
                data.selected = None;
            }
            record.path = target.clone();
            data.persist_record(record.clone());
            moved = Some(record);
            Ok(())
        })?;
        Ok(moved)
    }

    /// Keep a saved record stable while performing bounded local recovery I/O.
    pub(crate) fn with_record_lock<T>(
        &self,
        id: &str,
        path: &Path,
        work: impl FnOnce() -> Result<T>,
    ) -> Result<T> {
        let _lock = crate::storage::lock(&self.path)?;
        let record = self
            .read()?
            .record_by_id(id)
            .context("Saved repository changed; select it again")?;
        anyhow::ensure!(
            record.path == path,
            "Saved repository working tree changed; select it again"
        );
        work()
    }

    /// Adopt an existing target record, otherwise relocate the source record intact.
    /// The caller must first verify native Git worktree membership.
    pub fn switch_worktree(
        &self,
        source_id: Option<&str>,
        target: PathBuf,
    ) -> Result<SavedRepositoryRecord> {
        let source = source_id
            .map(|id| {
                self.record_by_id(id)?
                    .context("Saved repository changed; select it again")
            })
            .transpose()?;
        self.switch_worktree_record(source.as_ref(), target)
    }

    pub(crate) fn switch_worktree_record(
        &self,
        source: Option<&SavedRepositoryRecord>,
        target: PathBuf,
    ) -> Result<SavedRepositoryRecord> {
        let mut selected = None;
        self.update(|data| {
            let source = source
                .map(|expected| {
                    let record = data
                        .record_by_id(&expected.id)
                        .context("Saved repository changed; select it again")?;
                    anyhow::ensure!(
                        record.path == expected.path,
                        "Saved repository working tree changed; select it again"
                    );
                    Ok::<_, anyhow::Error>(record)
                })
                .transpose()?;
            let record = if let Some(record) = data.record_for_path(&target) {
                record
            } else if let Some(mut source) = source {
                let previous = source.path.clone();
                source.path = target.clone();
                for path in &mut data.repositories {
                    if *path == previous {
                        *path = target.clone();
                    }
                }
                source
            } else {
                data.repositories.push(target.clone());
                SavedRepositoryRecord {
                    id: uuid::Uuid::new_v4().to_string(),
                    path: target.clone(),
                    account: StoredAccount::default(),
                }
            };
            data.persist_record(record.clone());
            data.selected = Some(target);
            selected = Some(record);
            Ok(())
        })?;
        selected.context("Working tree was not selected")
    }

    fn update(
        &self,
        action: impl FnOnce(&mut SavedRepositories) -> Result<()>,
    ) -> Result<SavedRepositories> {
        crate::storage::update(
            &self.path,
            || self.read(),
            |data| {
                let prior_intents = data.clone_intents.clone();
                action(data)?;
                data.validate()?;
                if serde_json::to_vec(&data.clone_intents)? != serde_json::to_vec(&prior_intents)? {
                    self.write_clone_intents(&prior_intents, &data.clone_intents)?;
                }
                Ok(())
            },
        )
    }
    /// Publication intents live in the private registry, not in an untrusted Git directory.
    /// Use the same lock filename as ordinary updates, but open every file without
    /// following symlinks and replace the registry relative to the checked directory.
    pub(crate) fn publication_store<T>(
        &self,
        repository: &Path,
        git_directory: &Path,
        common_directory: &Path,
        write: bool,
        work: impl FnOnce(&mut SavedRepositories) -> Result<T>,
    ) -> Result<T> {
        use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
        use cap_std::{
            ambient_authority,
            fs::{Dir, OpenOptions},
        };
        use std::io::{Read, Write};
        let parent = self.path.parent().context("Invalid publication registry")?;
        let canonical = parent
            .canonicalize()
            .context("Invalid publication registry")?;
        let worktree = repository.canonicalize().context("Invalid repository")?;
        let git = git_directory
            .canonicalize()
            .context("Invalid Git directory")?;
        let common = common_directory
            .canonicalize()
            .context("Invalid Git common directory")?;
        anyhow::ensure!(
            canonical == parent
                && !canonical.starts_with(&worktree)
                && !canonical.starts_with(&git)
                && !canonical.starts_with(&common),
            "Publication registry must be outside the repository"
        );
        // Resolve every component through an already-open directory, preventing
        // a symlink replacement between validation and opening the registry.
        #[cfg(unix)]
        let dir = {
            use std::path::Component;
            let mut directory = Dir::open_ambient_dir("/", ambient_authority())?;
            for component in parent.components() {
                match component {
                    Component::RootDir => {}
                    Component::Normal(name) => {
                        directory = directory
                            .open_dir_nofollow(name)
                            .map_err(|_| anyhow::anyhow!("Invalid publication registry"))?
                    }
                    _ => anyhow::bail!("Invalid publication registry"),
                }
            }
            use std::os::unix::fs::MetadataExt;
            let metadata = directory.open(".")?.into_std().metadata()?;
            anyhow::ensure!(
                metadata.uid() == unsafe { libc::geteuid() } && metadata.mode() & 0o022 == 0,
                "Publication registry directory must be private"
            );
            directory
        };
        #[cfg(not(unix))]
        let dir: Dir = { anyhow::bail!("Publication registry is unavailable on this platform") };
        let file_name = self
            .path
            .file_name()
            .context("Invalid publication registry")?;
        let lock_path = self.path.with_extension("lock");
        let lock_name = lock_path
            .file_name()
            .context("Invalid publication registry")?;
        let mut lock_options = OpenOptions::new();
        lock_options
            .read(true)
            .write(true)
            .follow(FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            lock_options.custom_flags(libc::O_NONBLOCK);
        }
        let lock = dir.open_with(lock_name, &lock_options)?.into_std();
        anyhow::ensure!(
            lock.metadata()?.is_file(),
            "Invalid publication registry lock"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            anyhow::ensure!(
                lock.metadata()?.nlink() == 1
                    && lock.metadata()?.uid() == unsafe { libc::geteuid() }
                    && lock.metadata()?.mode() & 0o077 == 0,
                "Invalid publication registry lock"
            );
        }
        loop {
            crate::cancellation::Cancellation::current().check()?;
            match lock.try_lock() {
                Ok(()) => break,
                Err(std::fs::TryLockError::WouldBlock) => {
                    std::thread::sleep(std::time::Duration::from_millis(10))
                }
                Err(std::fs::TryLockError::Error(_)) => {
                    anyhow::bail!("Cannot lock publication registry")
                }
            }
        }
        let mut options = OpenOptions::new();
        options.read(true).follow(FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NONBLOCK);
        }
        let mut file = dir.open_with(file_name, &options)?.into_std();
        let metadata = file.metadata()?;
        anyhow::ensure!(metadata.is_file(), "Invalid publication registry");
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            anyhow::ensure!(
                metadata.nlink() == 1
                    && metadata.uid() == unsafe { libc::geteuid() }
                    && metadata.mode() & 0o077 == 0,
                "Publication registry must be private"
            );
        }
        let mut bytes = Vec::new();
        Read::by_ref(&mut file)
            .take(16 * 1024 * 1024 + 1)
            .read_to_end(&mut bytes)?;
        anyhow::ensure!(
            bytes.len() <= 16 * 1024 * 1024,
            "Publication registry is too large"
        );
        let mut data: SavedRepositories = serde_json::from_slice(&bytes)
            .map_err(|_| anyhow::anyhow!("Invalid publication registry"))?;
        anyhow::ensure!(data.version == 1, "Invalid publication registry");
        data.validate()?;
        let result = work(&mut data)?;
        if write {
            data.validate()?;
            let encoded = serde_json::to_vec_pretty(&data)?;
            anyhow::ensure!(
                encoded.len() <= 16 * 1024 * 1024,
                "Publication registry is too large"
            );
            let tmp = format!(".publication-{}.tmp", uuid::Uuid::new_v4());
            let mut options = OpenOptions::new();
            options
                .write(true)
                .create_new(true)
                .follow(FollowSymlinks::No);
            #[cfg(unix)]
            {
                use cap_std::fs::OpenOptionsExt;
                options.mode(0o600).custom_flags(libc::O_NONBLOCK);
            }
            let saved = (|| -> Result<()> {
                let mut output = dir.open_with(&tmp, &options)?;
                output.write_all(&encoded)?;
                output.write_all(b"\n")?;
                output.sync_all()?;
                dir.rename(&tmp, &dir, file_name)?;
                dir.open(".")?.into_std().sync_all()?;
                Ok(())
            })();
            if saved.is_err() {
                let _ = dir.remove_file(&tmp);
            }
            saved.map_err(|_| anyhow::anyhow!("Cannot persist publication registry"))?;
        }
        Ok(result)
    }

    pub(crate) fn publication_record_matches(
        data: &SavedRepositories,
        id: &str,
        path: &Path,
    ) -> bool {
        data.record_by_id(id)
            .is_some_and(|record| record.path == path)
    }

    pub fn preferences(&self) -> crate::PreferencesStore {
        crate::PreferencesStore::new(self.path.with_extension("preferences.json"))
    }
}

#[cfg(unix)]
fn verify_clone_identity(path: &Path, device: u64, inode: u64) -> Result<()> {
    use std::os::unix::fs::MetadataExt;
    let metadata = fs::symlink_metadata(path).context("Clone destination cannot be inspected")?;
    anyhow::ensure!(
        metadata.file_type().is_dir() && metadata.dev() == device && metadata.ino() == inode,
        "Clone destination changed; inspect it before recovery"
    );
    Ok(())
}

fn clone_certificate(path: &Path) -> Result<String> {
    Ok(crate::renderer_worktree::removal_tree_certificate(path)?
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

fn verify_clone_certificate(path: &Path, intent: &CloneIntent) -> Result<()> {
    let expected = intent
        .certificate
        .as_deref()
        .context("Clone recovery certificate is missing")?;
    anyhow::ensure!(
        clone_certificate(path)? == expected,
        "Clone contents changed; inspect the staging directory before recovery"
    );
    Ok(())
}

#[cfg(any(target_os = "linux", target_os = "android"))]
pub(crate) fn pinned_clone_directory(handle: &fs::File, proc_root: &Path) -> Result<PathBuf> {
    use std::os::{fd::AsRawFd, unix::fs::MetadataExt};
    let expected = handle.metadata()?;
    anyhow::ensure!(expected.is_dir(), "Clone staging path is not a directory");
    let path = proc_root
        .join(std::process::id().to_string())
        .join("fd")
        .join(handle.as_raw_fd().to_string());
    let actual = fs::metadata(&path)
        .context("Selected-account clone requires an accessible process descriptor filesystem")?;
    anyhow::ensure!(
        actual.is_dir() && actual.dev() == expected.dev() && actual.ino() == expected.ino(),
        "Cannot safely pin clone staging directory"
    );
    Ok(path)
}
/// Walk an already-canonical parent without ever following a substituted link.
#[cfg(any(target_os = "linux", target_os = "android"))]
pub(crate) fn open_clone_parent(path: &Path) -> Result<fs::File> {
    use std::os::{
        fd::{AsRawFd, FromRawFd},
        unix::{ffi::OsStrExt, fs::OpenOptionsExt},
    };
    use std::path::Component;
    anyhow::ensure!(path.is_absolute(), "Clone parent must be absolute");
    let mut directory = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open("/")?;
    let mut expected = PathBuf::from("/");
    for component in path.components() {
        let Component::Normal(name) = component else {
            anyhow::ensure!(
                matches!(component, Component::RootDir),
                "Invalid clone parent component"
            );
            continue;
        };
        let name =
            std::ffi::CString::new(name.as_bytes()).context("Invalid clone parent component")?;
        let fd = unsafe {
            libc::openat(
                directory.as_raw_fd(),
                name.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if fd < 0 {
            return Err(std::io::Error::last_os_error()).context("Cannot safely open clone parent");
        }
        directory = unsafe { fs::File::from_raw_fd(fd) };
        expected.push(std::ffi::OsStr::from_bytes(name.as_bytes()));
        let pinned = pinned_clone_directory(&directory, Path::new("/proc"))?;
        anyhow::ensure!(
            fs::canonicalize(&pinned)? == expected,
            "Clone parent changed while opening directories"
        );
    }
    Ok(directory)
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn canonical_clone_destination(path: &Path) -> Result<PathBuf> {
    let absolute = if path.is_absolute() {
        path.to_owned()
    } else {
        std::env::current_dir()?.join(path)
    };
    let name = absolute
        .file_name()
        .context("destination needs a directory name")?;
    let parent = absolute
        .parent()
        .context("destination needs a parent directory")?
        .canonicalize()
        .context("Selected-account clone requires an existing destination parent")?;
    Ok(parent.join(name))
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn ensure_clone_destination_outside_sensitive_home(destination: &Path, home: &Path) -> Result<()> {
    anyhow::ensure!(
        destination != home
            && ![".ssh", ".gnupg", ".config", ".gitconfig"]
                .iter()
                .any(|name| {
                    let path = home.join(name);
                    destination.starts_with(&path)
                        || fs::canonicalize(&path)
                            .is_ok_and(|resolved| destination.starts_with(resolved))
                }),
        "Clone destination targets a sensitive system location"
    );
    Ok(())
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn revalidate_clone_parent(handle: &fs::File, expected: &Path, home: &Path) -> Result<()> {
    let pinned = pinned_clone_directory(handle, Path::new("/proc"))?;
    let actual = fs::canonicalize(pinned).context("Clone parent is unavailable")?;
    anyhow::ensure!(
        actual == expected,
        "Clone parent changed during account verification"
    );
    ensure_clone_destination_outside_sensitive_home(&actual.join(".desktop-clone-check"), home)
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn pinned_clone_destination(intent: &CloneIntent) -> Result<(fs::File, PathBuf)> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let parent_path = intent
        .destination
        .parent()
        .context("Invalid clone destination")?;
    let parent = open_clone_parent(parent_path)?;
    let metadata = parent.metadata()?;
    anyhow::ensure!(
        Some((metadata.dev(), metadata.ino())) == intent.parent_identity,
        "Clone destination parent changed; inspect it before recovery"
    );
    let path = pinned_clone_directory(&parent, Path::new("/proc"))?.join(
        intent
            .destination
            .file_name()
            .context("Invalid clone destination")?,
    );
    let child = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(&path)?;
    let metadata = child.metadata()?;
    anyhow::ensure!(
        (metadata.dev(), metadata.ino()) == (intent.device, intent.inode),
        "Published clone directory changed"
    );
    Ok((parent, path))
}

/// Publish or resume publication of an owned staging directory without ever
/// replacing an existing destination. The source and target parents remain
/// pinned by directory handles across the rename and identity check.
#[cfg(any(target_os = "linux", target_os = "android"))]
fn publish_clone_intent(registry: &Registry, intent: &CloneIntent) -> Result<()> {
    publish_clone_intent_before_rename(registry, intent, || Ok(()), || Ok(()))
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn publish_clone_intent_before_rename(
    registry: &Registry,
    intent: &CloneIntent,
    before_lock: impl FnOnce() -> Result<()>,
    after_recheck: impl FnOnce() -> Result<()>,
) -> Result<()> {
    use cap_std::fs::Dir;
    use std::os::unix::fs::MetadataExt;
    use std::{
        ffi::{CString, OsStr},
        os::{fd::AsRawFd, unix::ffi::OsStrExt},
    };
    #[allow(clippy::unnecessary_cast)] // libc field widths differ on 32-bit targets.
    fn identity(directory: &Dir, name: &OsStr) -> Result<Option<(u64, u64)>> {
        let name = CString::new(name.as_bytes()).context("Invalid clone path")?;
        let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
        // The dirfd and C string remain valid throughout this non-following stat.
        let result = unsafe {
            libc::fstatat(
                directory.as_raw_fd(),
                name.as_ptr(),
                stat.as_mut_ptr(),
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };
        if result != 0 {
            let error = std::io::Error::last_os_error();
            if error.kind() == std::io::ErrorKind::NotFound {
                return Ok(None);
            }
            return Err(error).context("Cannot inspect clone publication");
        }
        // fstatat initialized the structure on success.
        let stat = unsafe { stat.assume_init() };
        anyhow::ensure!(
            stat.st_mode & libc::S_IFMT == libc::S_IFDIR,
            "Clone publication path is not a directory"
        );
        Ok(Some((stat.st_dev as u64, stat.st_ino as u64)))
    }
    anyhow::ensure!(
        intent.phase == "ready",
        "Clone is not ready for publication; inspect the staging directory"
    );
    let source_parent = intent
        .stage
        .parent()
        .context("Invalid clone staging path")?;
    let target_parent = intent
        .destination
        .parent()
        .context("Invalid clone destination")?;
    let source_name = intent
        .stage
        .file_name()
        .context("Invalid clone staging name")?;
    let target_name = intent
        .destination
        .file_name()
        .context("Invalid clone destination name")?;
    let expected_parent = intent
        .parent_identity
        .context("Older clone recovery requires manual inspection")?;
    let target_handle =
        open_clone_parent(target_parent).context("Clone destination directory is unavailable")?;
    let metadata = target_handle.metadata()?;
    anyhow::ensure!(
        (metadata.dev(), metadata.ino()) == expected_parent,
        "Clone destination parent changed; inspect it before recovery"
    );
    let source_handle =
        open_clone_parent(source_parent).context("Clone staging directory is unavailable")?;
    let source_dir = Dir::from_std_file(source_handle);
    let target_dir = Dir::from_std_file(target_handle);
    let expected = (intent.device, intent.inode);
    if let Some(actual) = identity(&source_dir, source_name)? {
        anyhow::ensure!(
            actual == expected,
            "Clone staging directory changed; inspect it before recovery"
        );
        let pinned_source = PathBuf::from(format!(
            "/proc/{}/fd/{}",
            std::process::id(),
            source_dir.as_raw_fd()
        ))
        .join(source_name);
        verify_clone_certificate(&pinned_source, intent)?;
        anyhow::ensure!(
            identity(&source_dir, source_name)? == Some(expected),
            "Clone staging directory changed during review"
        );
        before_lock()?;
        // Legacy writers use this same lock. Keep it through the short
        // identity check and rename, never through the tree scan above.
        let lock = crate::storage::lock(&registry.path)?;
        let state = registry.read()?;
        anyhow::ensure!(
            state
                .clone_intents
                .iter()
                .filter(|saved| saved.destination == intent.destination)
                .count()
                == 1,
            "Conflicting clone recovery records require manual inspection"
        );
        let saved = state
            .clone_intents
            .iter()
            .find(|saved| saved.id == intent.id)
            .context("Clone recovery record changed")?;
        anyhow::ensure!(
            saved.phase == "ready"
                && saved.certificate == intent.certificate
                && saved.url == intent.url
                && saved.stage == intent.stage
                && saved.destination == intent.destination
                && saved.device == intent.device
                && saved.inode == intent.inode
                && saved.parent_identity == intent.parent_identity
                && serde_json::to_vec(&saved.account)? == serde_json::to_vec(&intent.account)?,
            "Clone recovery record changed"
        );
        anyhow::ensure!(
            identity(&source_dir, source_name)? == Some(expected),
            "Clone staging directory changed during review"
        );
        after_recheck()?;
        crate::cancellation::Cancellation::current().check()?;
        let source = CString::new(source_name.as_bytes()).context("Invalid clone staging name")?;
        let target =
            CString::new(target_name.as_bytes()).context("Invalid clone destination name")?;
        // Both names are single path components and both parent FDs remain live.
        let result = unsafe {
            libc::renameat2(
                source_dir.as_raw_fd(),
                source.as_ptr(),
                target_dir.as_raw_fd(),
                target.as_ptr(),
                libc::RENAME_NOREPLACE as _,
            )
        };
        if result != 0 {
            return Err(std::io::Error::last_os_error())
                .context("Clone destination cannot be published without replacing existing data");
        }
        drop(lock);
        source_dir.open(".")?.into_std().sync_all()?;
        target_dir.open(".")?.into_std().sync_all()?;
    }
    anyhow::ensure!(
        identity(&target_dir, target_name)? == Some(expected),
        "Published clone differs from the reviewed staging directory"
    );
    verify_clone_identity(&intent.destination, intent.device, intent.inode)?;
    let pinned_target = PathBuf::from(format!(
        "/proc/{}/fd/{}",
        std::process::id(),
        target_dir.as_raw_fd()
    ))
    .join(target_name);
    verify_clone_certificate(&pinned_target, intent)
}

#[cfg(not(unix))]
fn verify_clone_identity(_path: &Path, _device: u64, _inode: u64) -> Result<()> {
    bail!("Clone recovery is unavailable on this platform")
}

/// Initialize a new working tree without reinitializing an existing repository.
pub async fn initialize(path: &Path) -> Result<Repository> {
    let destination = prepare_destination(path)?;
    let parent = destination
        .parent()
        .context("repository needs a parent directory")?;
    let policy = process::run(parent, &args(&["config", "--get", "init.defaultbranch"])).await?;
    if !matches!(policy.code, 0 | 1) {
        bail!("{}", policy.text().stderr);
    }
    let mut command = args(&["init"]);
    if policy.code == 1 {
        command.push("--initial-branch=main".into());
    }
    command.push("--".into());
    command.push(destination.as_os_str().to_owned());
    let output = process::run(parent, &command).await?;
    if output.code != 0 {
        bail!("{}", output.text().stderr);
    }
    Repository::open(&destination).await
}

/// Initialize the directory chosen in Desktop without selecting or registering it.
pub async fn initialize_desktop_repository(path: &Path, branch: &str) -> Result<()> {
    anyhow::ensure!(path.is_absolute(), "repository path must be absolute");
    anyhow::ensure!(
        path.file_name().is_some(),
        "repository path must name a directory"
    );
    anyhow::ensure!(
        !branch.is_empty() && branch.len() <= 4096 && !branch.contains("@{"),
        "invalid default branch"
    );
    let check = process::initialization_command(
        &std::env::current_dir()?,
        &args(&["check-ref-format", &format!("refs/heads/{branch}")]),
    )
    .await?;
    anyhow::ensure!(check.code == 0, "invalid default branch");
    let requested = path.to_owned();
    let directory = crate::cancellation::blocking(move || {
        fs::create_dir_all(&requested)?;
        Ok(requested.canonicalize()?)
    })
    .await?;
    anyhow::ensure!(
        directory.parent().is_some(),
        "filesystem root cannot be initialized here"
    );
    let bare =
        process::initialization_command(&directory, &args(&["rev-parse", "--is-bare-repository"]))
            .await?;
    anyhow::ensure!(
        matches!(bare.code, 0 | 128),
        "Unable to inspect repository destination"
    );
    anyhow::ensure!(
        bare.code != 0
            || !String::from_utf8_lossy(&bare.stdout)
                .trim()
                .eq_ignore_ascii_case("true"),
        "Destination is already a bare repository"
    );
    let git_directory = directory.join(".git");
    crate::cancellation::blocking(move || {
        fs::create_dir(&git_directory)
            .context("Destination already has a Git directory or cannot be initialized")?;
        Ok(())
    })
    .await?;
    let setting = format!("init.defaultBranch={branch}");
    let output =
        process::initialization_command(&directory, &args(&["-c", &setting, "init"])).await?;
    anyhow::ensure!(
        output.code == 0,
        "Repository initialization failed; inspect the destination before retrying"
    );
    Ok(())
}

/// Clone using system Git and its credential configuration. No secrets enter the registry.
pub async fn clone_repository(url: &str, path: &Path) -> Result<Repository> {
    clone_repository_with_options(url, path, CloneOptions::default()).await
}

/// Clone options accepted by the native clone endpoint. Defaults preserve the
/// original endpoint's behavior for existing callers.
#[derive(Default)]
pub struct CloneOptions {
    pub branch: Option<String>,
    pub default_branch: Option<String>,
    pub recursive: bool,
    pub report_progress: bool,
    pub proxy: Option<crate::RendererProxy>,
    pub allow_protocol: Option<String>,
    /// Renderer-supplied `GIT_CONFIG_PARAMETERS` applied after the environment
    /// scrub in every credential arrangement.
    pub config_parameters: Option<String>,
    /// An explicitly chosen stored account for a repository that cannot yet
    /// resolve its saved assignment. Only the identity crosses this boundary;
    /// the credential broker opens the stored session natively.
    pub account: Option<CloneAccount>,
}

/// An explicitly selected stored account; its numeric actor is verified before
/// any clone transport receives credentials.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct CloneAccount {
    pub host: String,
    pub login: String,
    pub id: u64,
}

/// Clone privately with a selected account. A write-ahead recovery record
/// precedes transport and publication never replaces data.
#[cfg(any(target_os = "linux", target_os = "android"))]
async fn clone_repository_selected_unavailable_implementation(
    registry: Registry,
    url: &str,
    path: &Path,
    options: CloneOptions,
    account: CloneAccount,
) -> Result<Repository> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
    anyhow::ensure!(
        !options.recursive,
        "Selected-account recursive clones are not supported yet"
    );
    for value in [&options.branch, &options.default_branch]
        .into_iter()
        .flatten()
    {
        anyhow::ensure!(
            !value.is_empty()
                && value.len() <= 4096
                && !value.starts_with('-')
                && !value.chars().any(char::is_control),
            "Invalid clone branch"
        );
    }
    let destination = canonical_clone_destination(path)?;
    let home = std::env::var_os("HOME")
        .filter(|value| !value.is_empty())
        .context("Cannot inspect the user's home directory")?;
    let home = fs::canonicalize(home).context("Cannot inspect the user's home directory")?;
    ensure_clone_destination_outside_sensitive_home(&destination, &home)?;
    match fs::symlink_metadata(&destination) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Ok(_) => bail!("Selected-account clone requires a destination that does not yet exist"),
        Err(error) => return Err(error).context("Cannot inspect clone destination"),
    }
    let parent = destination
        .parent()
        .context("repository needs a parent directory")?;
    let parent_handle = std::sync::Arc::new(
        open_clone_parent(parent)
            .context("Selected-account clone requires an existing destination parent")?,
    );
    let parent_metadata = parent_handle.metadata()?;
    let pinned_parent = pinned_clone_directory(&parent_handle, Path::new("/proc"))?;
    let host = account.host.to_ascii_lowercase();
    let chosen = crate::github_api::ChosenAccount {
        host: &host,
        login: &account.login,
        id: Some(account.id),
    };
    crate::git_credentials::clone::verify_clone_account(&pinned_parent, url, chosen).await?;
    let rewritten = process::run(
        &pinned_parent,
        &args(&["ls-remote", "--get-url", "--", url]),
    )
    .await?;
    anyhow::ensure!(
        rewritten.code == 0 && rewritten.stdout.strip_suffix(b"\n") == Some(url.as_bytes()),
        "Selected-account clone does not support URL rewrites"
    );
    revalidate_clone_parent(&parent_handle, parent, &home)?;
    let clone_id = uuid::Uuid::new_v4().to_string();
    let container = parent.join(format!(".desktop-clone-{clone_id}"));
    let anchored_container = pinned_parent.join(
        container
            .file_name()
            .context("Invalid clone staging name")?,
    );
    fs::DirBuilder::new()
        .mode(0o700)
        .create(&anchored_container)
        .context("Cannot create private clone staging directory")?;
    macro_rules! staging_try {
        ($operation:expr) => {
            $operation.with_context(|| {
                format!(
                    "Clone staging is retained for inspection at {}",
                    container.display()
                )
            })?
        };
    }
    let container_handle = match fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(&anchored_container)
    {
        Ok(handle) => std::sync::Arc::new(handle),
        Err(error) => {
            return Err(error).with_context(|| {
                format!(
                    "Cannot pin clone staging container; inspect {}",
                    container.display()
                )
            });
        }
    };
    let container_metadata = staging_try!(container_handle.metadata());
    staging_try!(verify_clone_identity(
        &container,
        container_metadata.dev(),
        container_metadata.ino()
    ));
    let pinned_container = staging_try!(pinned_clone_directory(
        &container_handle,
        Path::new("/proc")
    ));
    let stage = container.join("repository");
    let anchored_stage = pinned_container.join("repository");
    staging_try!(
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&anchored_stage)
            .context("Cannot create private clone staging repository")
    );
    let stage_handle = std::sync::Arc::new(staging_try!(
        fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
            .open(&anchored_stage)
            .context("Cannot pin clone staging directory")
    ));
    let metadata = staging_try!(stage_handle.metadata());
    anyhow::ensure!(metadata.is_dir(), "Clone staging path is not a directory");
    staging_try!(verify_clone_identity(
        &stage,
        metadata.dev(),
        metadata.ino()
    ));
    let pinned_stage = staging_try!(pinned_clone_directory(&stage_handle, Path::new("/proc")));
    staging_try!(container_handle.sync_all());
    staging_try!(parent_handle.sync_all());
    let stored = StoredAccount {
        revision: 1,
        assignment: crate::AccountAssignment::Assigned {
            host: host.clone(),
            login: account.login.clone(),
            id: account.id,
        },
        association: None,
        source_remote: Some("origin".into()),
    };
    let mut intent = CloneIntent {
        id: clone_id,
        phase: "downloading".into(),
        url: url.to_owned(),
        certificate: None,
        stage: stage.clone(),
        destination: destination.clone(),
        device: metadata.dev(),
        inode: metadata.ino(),
        parent_identity: Some((parent_metadata.dev(), parent_metadata.ino())),
        account: stored.clone(),
    };
    let initial_registry = registry.clone();
    let initial_intent = intent.clone();
    crate::cancellation::blocking(move || initial_registry.begin_clone_intent(initial_intent))
        .await
        .with_context(|| {
            format!(
                "Clone staging could not be recorded; inspect {}",
                stage.display()
            )
        })?;
    let work = async {
        crate::git_credentials::clone::clone_no_checkout(
            &pinned_parent,
            url,
            &pinned_stage,
            &stage_handle,
            &container_handle,
            &container,
            options.branch.as_deref(),
            options.default_branch.as_deref(),
            chosen,
            options.report_progress,
        )
        .await?;
        verify_clone_identity(&stage, intent.device, intent.inode)?;
        let phase_registry = registry.clone();
        let phase_intent = intent.clone();
        crate::cancellation::blocking(move || {
            phase_registry.advance_clone_intent(&phase_intent, "downloading", "checkout", None)
        })
        .await?;
        intent.phase = "checkout".into();
        // Templates are installed after the provisional broker has stopped.
        let init =
            process::initialization_command(&pinned_stage, &args(&["init", "--quiet"])).await?;
        anyhow::ensure!(init.code == 0, "Cannot install clone templates");
        let mut repository = Repository::open_pinned(&pinned_stage).await?;
        anyhow::ensure!(repository.path() == stage, "Clone staging path changed");
        verify_clone_identity(&stage, intent.device, intent.inode)?;
        // All repository subprocesses and the temporary saved-record binding
        // use the held descriptor, even if the staging pathname is renamed.
        repository.path = pinned_stage.clone();
        let origin =
            process::run(&pinned_stage, &args(&["remote", "get-url", "--", "origin"])).await?;
        anyhow::ensure!(
            origin.code == 0 && origin.stdout.strip_suffix(b"\n") == Some(url.as_bytes()),
            "Clone source changed during checkout"
        );
        let temporary_registry = Registry::new(pinned_container.join("registry.json"))
            .with_owned_handles(vec![container_handle.clone(), stage_handle.clone()]);
        let save_registry = temporary_registry.clone();
        let save_stage = pinned_stage.clone();
        let save_account = stored.clone();
        let record = crate::cancellation::blocking(move || {
            save_registry.add_assigned_clone(save_stage, save_account)
        })
        .await?;
        let repository = repository.with_saved_record(temporary_registry, record.id);
        let _lock = repository.stash_lock().await?;
        let state = repository.account_state().await?;
        anyhow::ensure!(
            state.view.assignment == stored.assignment,
            "Clone account changed before checkout"
        );
        let basis = state.view.basis;
        let head = process::run(&pinned_stage, &args(&["rev-parse", "--verify", "HEAD"])).await?;
        if head.code != 0 {
            let symbolic =
                process::run(&pinned_stage, &args(&["symbolic-ref", "-q", "HEAD"])).await?;
            anyhow::ensure!(symbolic.code == 0, "Clone HEAD cannot be inspected");
            let reference = std::str::from_utf8(&symbolic.stdout)?
                .strip_suffix('\n')
                .context("Invalid clone HEAD")?;
            let exists = process::run(
                &pinned_stage,
                &args(&["show-ref", "--exists", "--", reference]),
            )
            .await?;
            anyhow::ensure!(exists.code == 2, "Clone HEAD target is invalid");
        } else {
            for entry in fs::read_dir(&pinned_stage)? {
                anyhow::ensure!(
                    entry?.file_name() == ".git",
                    "Clone staging directory changed before checkout"
                );
            }
            let operation = crate::Operation::RendererCheckoutDirect {
                branch: String::new(),
                basis: String::new(),
                allow_file_protocol: false,
            };
            let output = crate::git_credentials::clone::pinned_checkout(
                crate::git_credentials::scope(&repository, &operation, async {
                    repository.ensure_account_basis(&basis).await?;
                    process::run_checkout(&pinned_stage, &args(&["checkout", "HEAD"])).await
                }),
            )
            .await?;
            anyhow::ensure!(output.code == 0, "Clone checkout failed");
        }
        repository.ensure_account_basis(&basis).await?;
        drop(_lock);
        crate::git_credentials::clone::verify_clone_account(&pinned_stage, url, chosen).await?;
        let origin =
            process::run(&pinned_stage, &args(&["remote", "get-url", "--", "origin"])).await?;
        anyhow::ensure!(
            origin.code == 0 && origin.stdout.strip_suffix(b"\n") == Some(url.as_bytes()),
            "Clone source changed during checkout"
        );
        verify_clone_identity(&stage, intent.device, intent.inode)?;
        let certificate_handle = container_handle.clone();
        let certificate = crate::cancellation::blocking(move || {
            let path =
                pinned_clone_directory(&certificate_handle, Path::new("/proc"))?.join("repository");
            clone_certificate(&path)
        })
        .await?;
        let phase_registry = registry.clone();
        let phase_intent = intent.clone();
        let phase_certificate = certificate.clone();
        crate::cancellation::blocking(move || {
            phase_registry.advance_clone_intent(
                &phase_intent,
                "checkout",
                "ready",
                Some(phase_certificate),
            )
        })
        .await?;
        intent.phase = "ready".into();
        intent.certificate = Some(certificate);
        let conflict_registry = registry.clone();
        let conflict_intent = intent.clone();
        crate::cancellation::blocking(move || {
            conflict_registry.ensure_uncontested_clone(&conflict_intent)
        })
        .await?;
        let publish_intent = intent.clone();
        let publish_registry = registry.clone();
        crate::cancellation::blocking(move || {
            publish_clone_intent(&publish_registry, &publish_intent)
        })
        .await?;
        let save_registry = registry.clone();
        let save_intent = intent.clone();
        let record = crate::cancellation::blocking(move || {
            save_registry.finish_clone_intent(&save_intent, false)
        })
        .await?;
        let mut repository = Repository::open_pinned(&pinned_stage).await?;
        anyhow::ensure!(
            repository.path() == destination,
            "Published clone destination changed; inspect it before retrying"
        );
        repository.path = destination.clone();
        repository.retained_clone_staging = Some(container.clone());
        let repository = repository.with_saved_record(registry.clone(), record.id);
        // A same-user hook can replace entries in this exposed container. Do
        // not unlink them based on a raceable ownership check; retain it for
        // explicit inspection even after publication succeeds.
        drop(stage_handle);
        drop(container_handle);
        Ok::<_, anyhow::Error>(repository)
    }
    .await;
    let broker_home = container.join("broker-home");
    work.map_err(|_| anyhow::anyhow!("Clone may have completed; inspect recovery record {}, staging directory {}, and broker HOME {} if present before retrying", intent.id, stage.display(), broker_home.display()))
}

/// Resume only a finished staged clone, rechecking its actor, origin and
/// directory identity. Earlier phases are intentionally not replayed.
#[cfg(any(target_os = "linux", target_os = "android"))]
async fn recover_selected_clone_unavailable_implementation(
    registry: Registry,
    id: &str,
) -> Result<(SavedRepositoryRecord, PathBuf)> {
    use std::os::unix::fs::MetadataExt;
    let state = registry.read()?;
    let intent = state
        .clone_intents
        .iter()
        .find(|intent| intent.id == id)
        .cloned()
        .context("Clone recovery record not found")?;
    anyhow::ensure!(
        state
            .clone_intents
            .iter()
            .filter(|saved| saved.destination == intent.destination)
            .count()
            == 1,
        "Conflicting clone recovery records require manual inspection"
    );
    anyhow::ensure!(
        intent.phase == "ready",
        "Clone download or checkout was interrupted; inspect its staging directory before retrying"
    );
    let expected_parent = intent
        .parent_identity
        .context("Older clone recovery requires manual inspection")?;
    let parent = open_clone_parent(
        intent
            .destination
            .parent()
            .context("Invalid clone destination")?,
    )?;
    let metadata = parent.metadata()?;
    anyhow::ensure!(
        (metadata.dev(), metadata.ino()) == expected_parent,
        "Clone destination parent changed; inspect it before recovery"
    );
    let candidate = match fs::symlink_metadata(&intent.stage) {
        Ok(_) => &intent.stage,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => &intent.destination,
        Err(error) => return Err(error).context("Cannot inspect clone staging directory"),
    };
    let candidate_handle = open_clone_parent(candidate)?;
    let metadata = candidate_handle.metadata()?;
    anyhow::ensure!(
        (metadata.dev(), metadata.ino()) == (intent.device, intent.inode),
        "Clone recovery directory changed"
    );
    let pinned_candidate = pinned_clone_directory(&candidate_handle, Path::new("/proc"))?;
    let candidate_parent = open_clone_parent(
        candidate
            .parent()
            .context("Invalid clone recovery parent")?,
    )?;
    let certificate_name = candidate
        .file_name()
        .context("Invalid clone recovery name")?
        .to_owned();
    let certificate_intent = intent.clone();
    crate::cancellation::blocking(move || {
        let path =
            pinned_clone_directory(&candidate_parent, Path::new("/proc"))?.join(certificate_name);
        verify_clone_certificate(&path, &certificate_intent)
    })
    .await?;
    let repository = Repository::open_pinned(&pinned_candidate).await?;
    anyhow::ensure!(
        repository.path() == candidate,
        "Clone recovery path changed"
    );
    let origin = process::run(
        &pinned_candidate,
        &args(&["remote", "get-url", "--", "origin"]),
    )
    .await?;
    anyhow::ensure!(
        origin.code == 0 && origin.stdout.strip_suffix(b"\n") == Some(intent.url.as_bytes()),
        "Clone recovery source changed"
    );
    let crate::AccountAssignment::Assigned { host, login, id } = &intent.account.assignment else {
        bail!("Clone recovery account is invalid")
    };
    let account = crate::github_api::ChosenAccount {
        host,
        login,
        id: Some(*id),
    };
    crate::git_credentials::clone::verify_clone_account(&pinned_candidate, &intent.url, account)
        .await?;
    let home = std::env::var_os("HOME")
        .filter(|value| !value.is_empty())
        .context("Cannot inspect the user's home directory")?;
    let home = fs::canonicalize(home).context("Cannot inspect the user's home directory")?;
    ensure_clone_destination_outside_sensitive_home(&intent.destination, &home)?;
    let publish_intent = intent.clone();
    let publish_registry = registry.clone();
    crate::cancellation::blocking(move || publish_clone_intent(&publish_registry, &publish_intent)).await.map_err(|_| anyhow::anyhow!("Clone may have been published; inspect its destination and recovery record before retrying"))?;
    let save_registry = registry.clone();
    let save_intent = intent.clone();
    let record = crate::cancellation::blocking(move || save_registry.finish_clone_intent(&save_intent, false)).await.map_err(|_| anyhow::anyhow!("Clone may have been published; inspect its destination and recovery record before retrying"))?;
    // A recovered process no longer holds the original staging-container
    // descriptor. Leave its metadata for explicit inspection rather than
    // deleting files through a potentially replaced pathname.
    let retained = intent
        .stage
        .parent()
        .context("Invalid clone staging path")?
        .to_owned();
    Ok((record, retained))
}

#[cfg(any(target_os = "linux", target_os = "android"))]
pub async fn recover_selected_clone(registry: Registry, id: &str) -> Result<SavedRepositoryRecord> {
    recover_selected_clone_with_staging(registry, id)
        .await
        .map(|(record, _)| record)
}

#[cfg(any(target_os = "linux", target_os = "android"))]
pub async fn recover_selected_clone_with_staging(
    registry: Registry,
    id: &str,
) -> Result<(SavedRepositoryRecord, PathBuf)> {
    recover_selected_clone_unavailable_implementation(registry, id).await
}

#[cfg(not(any(target_os = "linux", target_os = "android")))]
pub async fn recover_selected_clone(
    _registry: Registry,
    _id: &str,
) -> Result<SavedRepositoryRecord> {
    bail!("Selected-account clone recovery is unavailable on this platform")
}

#[cfg(not(any(target_os = "linux", target_os = "android")))]
pub async fn recover_selected_clone_with_staging(
    _registry: Registry,
    _id: &str,
) -> Result<(SavedRepositoryRecord, PathBuf)> {
    bail!("Selected-account clone recovery is unavailable on this platform")
}

#[cfg(any(target_os = "linux", target_os = "android"))]
pub async fn clone_repository_selected(
    registry: Registry,
    url: &str,
    path: &Path,
    options: CloneOptions,
    account: CloneAccount,
) -> Result<Repository> {
    clone_repository_selected_unavailable_implementation(registry, url, path, options, account)
        .await
}

#[cfg(not(any(target_os = "linux", target_os = "android")))]
pub async fn clone_repository_selected(
    _registry: Registry,
    _url: &str,
    _path: &Path,
    _options: CloneOptions,
    _account: CloneAccount,
) -> Result<Repository> {
    bail!("Selected-account clone is unavailable on this platform")
}

pub async fn clone_repository_with_options(
    url: &str,
    path: &Path,
    options: CloneOptions,
) -> Result<Repository> {
    if let Some(proxy) = &options.proxy {
        proxy.validate()?;
    }
    if let Some(allow_protocol) = &options.allow_protocol {
        anyhow::ensure!(
            allow_protocol.len() <= 4096
                && !allow_protocol
                    .chars()
                    .any(|character| character == '\0' || character.is_control()),
            "invalid Git protocol allowlist"
        );
    }
    if let Some(config_parameters) = &options.config_parameters {
        anyhow::ensure!(
            config_parameters.len() <= 256 * 1024
                && !config_parameters.contains(' '),
            "invalid clone config parameters"
        );
    }
    if let Some(account) = &options.account {
        crate::StoredAccount {
            revision: 0,
            assignment: crate::AccountAssignment::Assigned {
                host: account.host.clone(),
                login: account.login.clone(),
                id: account.id,
            },
            association: None,
            source_remote: None,
        }
        .validate()?;
    }
    if url.is_empty()
        || url.starts_with('-')
        || url.contains(['\0', '\n', '\r'])
        || url.starts_with("ext::")
        || url.starts_with("ext.exe::")
    {
        bail!("invalid clone URL");
    }
    for value in [&options.branch, &options.default_branch]
        .into_iter()
        .flatten()
    {
        anyhow::ensure!(
            !value.is_empty()
                && value.len() <= 4096
                && !value.starts_with('-')
                && !value.chars().any(char::is_control),
            "invalid clone branch"
        );
    }
    let home = clone_home_directory().context("Cannot determine the user's home directory")?;
    #[cfg(windows)]
    let app_data = std::env::var_os("APPDATA")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from);
    #[cfg(not(windows))]
    let app_data: Option<PathBuf> = None;
    ensure_ordinary_clone_destination(path, Some(&home), app_data.as_deref())?;
    let destination = prepare_destination(path)?;
    // Check the resolved destination again after creating missing parents. Git
    // still owns the final operation and independent writers can race it.
    ensure_ordinary_clone_destination(&destination, Some(&home), app_data.as_deref())?;
    let parent = destination
        .parent()
        .context("repository needs a parent directory")?;
    let mut command = args(&[
        "-c",
        "protocol.ext.allow=never",
        "-c",
        "protocol.ext.exe.allow=never",
    ]);
    if let Some(default_branch) = &options.default_branch {
        command.extend(args(&[
            "-c",
            &format!("init.defaultBranch={default_branch}"),
        ]));
    }
    command.push("clone".into());
    if options.report_progress {
        command.push("--progress".into());
    }
    if options.recursive {
        command.push("--recursive".into());
    }
    if let Some(branch) = &options.branch {
        command.push(format!("--branch={branch}").into());
    }
    command.extend(args(&["--", url]));
    command.push(destination.as_os_str().to_owned());
    let output = match &options.account {
        Some(account) => {
            #[cfg(unix)]
            {
                crate::git_credentials::clone::clone_with_account(
                    parent,
                    url,
                    &command,
                    account,
                    options.default_branch.as_deref(),
                    options.report_progress,
                    options.proxy.as_ref(),
                )
                .await?
            }
            #[cfg(not(unix))]
            {
                let _ = account;
                bail!("Selected-account clone is unavailable on this platform")
            }
        }
        None => {
            process::run_clone_with_transport(
                parent,
                &command,
                options.report_progress,
                options.proxy.as_ref(),
                options.allow_protocol.as_deref(),
                options.config_parameters.as_deref(),
            )
            .await?
        }
    };
    if output.code != 0 {
        bail!("{}", clone_failure_message(&output));
    }
    Repository::open(&destination).await.map_err(|_| {
        anyhow::anyhow!("Clone completed, but its repository could not be opened; inspect the destination before retrying")
    })
}

fn clone_home_directory() -> Option<PathBuf> {
    #[cfg(windows)]
    let configured = std::env::var_os("USERPROFILE");
    #[cfg(not(windows))]
    let configured = std::env::var_os("HOME");
    configured
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            #[allow(deprecated)]
            std::env::home_dir()
        })
}

/// Resolve existing links while preserving the names of missing descendants.
fn canonical_clone_candidate(path: &Path) -> Result<PathBuf> {
    Ok(resolve_clone_candidate(path)?.0)
}

/// Also retain missing paths traversed before `..`: `create_dir_all` can
/// create these even when they are not part of the final destination.
fn resolve_clone_candidate(path: &Path) -> Result<(PathBuf, Vec<PathBuf>)> {
    let absolute = if path.is_absolute() {
        path.to_owned()
    } else {
        std::env::current_dir()?.join(path)
    };
    let mut resolved = PathBuf::new();
    let mut traversed_missing = Vec::new();
    for component in absolute.components() {
        match component {
            std::path::Component::Prefix(_) | std::path::Component::RootDir => {
                resolved.push(component.as_os_str());
            }
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                if !resolved.exists() {
                    traversed_missing.push(resolved.clone());
                }
                if !resolved.pop() {
                    anyhow::ensure!(resolved.has_root(), "Cannot resolve clone path parent");
                }
            }
            std::path::Component::Normal(name) => {
                let candidate = resolved.join(name);
                match fs::canonicalize(&candidate) {
                    Ok(path) => resolved = crate::repository_discovery::display_canonical(path),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        resolved.push(name);
                    }
                    Err(error) => return Err(error).context("Cannot inspect clone destination"),
                }
            }
        }
    }
    Ok((resolved, traversed_missing))
}

/// Preserve aliases at every resolvable ancestor as well as the final target.
/// This catches a differently-cased sensitive name that is itself a symlink.
fn clone_candidate_aliases(path: &Path) -> Result<Vec<PathBuf>> {
    let absolute = if path.is_absolute() {
        path.to_owned()
    } else {
        std::env::current_dir()?.join(path)
    };
    let (destination, traversed_missing) = resolve_clone_candidate(&absolute)?;
    let mut candidates = vec![destination];
    candidates.extend(traversed_missing);
    for ancestor in absolute.ancestors() {
        if let Ok(resolved) = fs::canonicalize(ancestor) {
            let suffix = absolute.strip_prefix(ancestor)?;
            let candidate = crate::repository_discovery::normalize(
                &crate::repository_discovery::display_canonical(resolved).join(suffix),
            );
            if !candidates.contains(&candidate) {
                candidates.push(candidate);
            }
        }
    }
    Ok(candidates)
}

fn clone_path_starts_with(path: &Path, base: &Path) -> bool {
    // The existing renderer compares lowercased paths on every platform.
    // Preserve byte-exact comparison when an OS path is not valid Unicode.
    let mut components = path.components();
    base.components().all(|base| {
        components.next().is_some_and(|part| {
            match (part.as_os_str().to_str(), base.as_os_str().to_str()) {
                (Some(part), Some(base)) => part.to_lowercase() == base.to_lowercase(),
                _ => part.as_os_str() == base.as_os_str(),
            }
        })
    })
}

/// Reject the same sensitive destinations as the original renderer, including
/// existing aliases of those directories. No directories are created here.
fn ensure_ordinary_clone_destination(
    path: &Path,
    home: Option<&Path>,
    app_data: Option<&Path>,
) -> Result<()> {
    let destinations = clone_candidate_aliases(path)?;
    if let Some(home) = home {
        let home = canonical_clone_candidate(home)?;
        for destination in &destinations {
            anyhow::ensure!(
                !(clone_path_starts_with(destination, &home)
                    && clone_path_starts_with(&home, destination)),
                "Clone destination targets a sensitive system location"
            );
        }
        for name in [".ssh", ".gnupg", ".config", ".gitconfig"] {
            let protected = home.join(name);
            // An inaccessible protected target should not prevent cloning to
            // an unrelated directory; still reject its lexical path.
            let resolved = canonical_clone_candidate(&protected).ok();
            for destination in &destinations {
                anyhow::ensure!(
                    !clone_path_starts_with(destination, &protected)
                        && !resolved
                            .as_ref()
                            .is_some_and(|resolved| clone_path_starts_with(destination, resolved)),
                    "Clone destination targets a sensitive system location"
                );
            }
        }
    }
    if let Some(app_data) = app_data {
        let app_data = canonical_clone_candidate(app_data)?;
        for destination in &destinations {
            anyhow::ensure!(
                !clone_path_starts_with(destination, &app_data),
                "Clone destination targets a sensitive system location"
            );
        }
    }
    Ok(())
}

/// Clone output may contain raw URLs (including credentials added by a Git
/// rewrite) or remote-controlled text. Only fixed descriptions cross the API.
pub(crate) fn clone_failure_message(output: &process::RawOutput) -> &'static str {
    match crate::fetch_error::classify(&output.stderr, &output.stdout, None) {
        Some(
            "https_authentication_failed"
            | "ssh_authentication_failed"
            | "ssh_permission_denied"
            | "ssh_key_unverified",
        ) => "Clone authentication failed. Check your credentials and access to the repository.",
        Some("host_resolution_failed" | "host_down") => {
            "The remote host could not be reached. Check your connection and remote URL."
        }
        Some("remote_disconnection") => {
            "The remote disconnected during clone. Check your connection and try again."
        }
        Some(
            "https_repository_not_found"
            | "ssh_repository_not_found"
            | "remote_repository_unavailable",
        ) => {
            "The remote repository could not be accessed. Check that it exists and that you have access."
        }
        Some("bad_config_value") => "Clone failed because a Git configuration value is invalid.",
        _ if String::from_utf8_lossy(&output.stderr).lines().any(|line| {
            line.starts_with("fatal: repository '") && line.ends_with("' does not exist")
        }) =>
        {
            "The remote repository could not be accessed. Check that it exists and that you have access."
        }
        _ => "Clone failed. Check the remote and destination before retrying.",
    }
}

fn prepare_destination(path: &Path) -> Result<PathBuf> {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()?.join(path)
    };
    if absolute.exists() && (!absolute.is_dir() || fs::read_dir(&absolute)?.next().is_some()) {
        bail!("destination must be absent or an empty directory");
    }
    let parent = absolute
        .parent()
        .context("destination needs a parent directory")?;
    fs::create_dir_all(parent)?;
    let name = absolute
        .file_name()
        .context("destination needs a directory name")?;
    Ok(parent.canonicalize()?.join(name))
}

/// Keep native configuration independent of the legacy shell and available without HOME on Windows.
fn config_directory(mut env: impl FnMut(&str) -> Option<std::ffi::OsString>) -> Result<PathBuf> {
    let mut nonempty = |key: &str| env(key).filter(|value| !value.is_empty());
    let base = match nonempty("XDG_CONFIG_HOME") {
        Some(path) => PathBuf::from(path),
        None => {
            #[cfg(target_os = "windows")]
            {
                PathBuf::from(
                    nonempty("LOCALAPPDATA")
                        .context("LOCALAPPDATA is not set; provide --config")?,
                )
            }
            #[cfg(not(target_os = "windows"))]
            {
                let home =
                    PathBuf::from(nonempty("HOME").context("HOME is not set; provide --config")?);
                #[cfg(target_os = "macos")]
                {
                    home.join("Library/Application Support")
                }
                #[cfg(not(target_os = "macos"))]
                {
                    home.join(".config")
                }
            }
        }
    };
    if !base.is_absolute() {
        bail!("configuration directory must be absolute; provide --config");
    }
    Ok(base)
}

#[cfg(test)]
mod tests;
