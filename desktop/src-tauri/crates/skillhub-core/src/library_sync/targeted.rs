//! Prepare a confirmed saved version for native sharing. The caller owns
//! snapshot persistence and can retry with the same entry and save request ID.

use super::api::{
    device_label, upload_saved_card, CreateEntry, EntrySource, HttpLibraryApi, LibraryApi,
    RemoteEntry, UpdateEntry, LIBRARY_SYNC_CAPABILITY, MAX_CARD_BYTES,
};
use super::content::ContentIdentity;
use super::engine::{
    api_fatal, is_skill_name, same_profile_but_unseen_source, synced_profile, AccountGuard, Held,
    SyncPaths,
};
use super::index::{load_index, Baseline, IndexEntry, IndexWriter, SyncIndex, INDEX_VERSION};
use super::profile::{SyncEnvDependency, SyncProfile, SOURCE_URL_CAPABILITY};
use super::{block_on, SyncError};
use crate::commands::{library_read_profile_readonly, write_version_profile_at};
use crate::operation_outbox::PersonalSharePreparation;
use crate::runtime_env::{acquire_current_session_lease_at, RuntimeSession};
use crate::skill_lock::{lock_skill_dir_at, try_lock_skill_dir_at};
use crate::version_policy::{self, RevisionReceipt, VersionIntent};
use crate::SkillHubProfile;
use sha2::{Digest, Sha256};
use std::io::Read as _;
use std::path::{Path, PathBuf};

pub struct TargetedPreparation {
    /// Managed folder, stable local sidecar UUID, and account entry are distinct identities.
    pub skill_id: String,
    pub local_id: String,
    pub target: TargetEntry,
    pub version: SavedVersion,
    pub content: ContentIdentity,
    /// The exact packaged snapshot retained by the caller, with its original digest.
    pub package: Vec<u8>,
    pub package_sha256: String,
    /// Frozen profile from the confirmation. Used for an explicitly approved join.
    pub join_profile: Option<SyncProfile>,
    pub(crate) share_preparation: Option<PersonalSharePreparation>,
    pub(crate) expected_label: Option<String>,
    pub(crate) confirmed_git_hash: Option<String>,
}

pub(crate) const PERSONAL_SHARE_CAPABILITY: &str = "library.prepare-personal-share.v1";

pub enum TargetEntry {
    Bound {
        id: String,
        revision: u64,
        author_skill_id: Option<String>,
    },
    /// The user explicitly approved adding this local Skill to their account.
    /// The sidecar UUID becomes the entry ID, with no migration/name lookup.
    Join,
}

pub enum SavedVersion {
    Receipt(String),
    PendingSave {
        request_id: String,
        allocation: String,
        label: String,
    },
}

pub struct PreparedAuthorAsset {
    pub entry_id: String,
    pub entry_revision: u64,
    pub author_skill_id: String,
    pub receipt: RevisionReceipt,
    pub formal: FormalReadiness,
    /// A local writeback failure leaves the verified remote receipt usable.
    /// The caller can retain that receipt and retry the same preparation.
    pub local_projection: Result<(), SyncError>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum FormalReadiness {
    Ready {
        version_id: String,
    },
    /// The existing author asset has only the saved account receipt.
    /// Publish the same frozen version with its retained request identity.
    NeedsFormalPublish,
}

/// Only a receipt with a verified formal UUID can be passed to pinned share.
/// A numbered receipt without a formal UUID still needs the explicit publish
/// step for the same snapshot. This entry point never selects the latest label.
pub async fn prepare_author_asset(
    session: RuntimeSession,
    request: TargetedPreparation,
) -> Result<PreparedAuthorAsset, SyncError> {
    prepare_author_asset_at(crate::skillhub_dir(), session, request).await
}

/// Same native operation with an explicit workspace root. The session must
/// still be current in that root, including on recovery in another process.
pub async fn prepare_author_asset_at(
    skillhub_root: PathBuf,
    session: RuntimeSession,
    request: TargetedPreparation,
) -> Result<PreparedAuthorAsset, SyncError> {
    tokio::task::spawn_blocking(move || {
        let api = HttpLibraryApi::for_targeted(&session, &skillhub_root)?;
        let managed_root =
            crate::workspace::WorkspacePaths::new(&skillhub_root, &session)?.skills();
        let paths = SyncPaths {
            managed_root,
            skillhub_root,
        };
        let data_root = session.storage_root(&paths.skillhub_root);
        let guard = TargetSession {
            session: &session,
            root: &paths.skillhub_root,
        };
        block_on(prepare(&api, &guard, &paths, &data_root, &request))?
    })
    .await
    .map_err(|error| SyncError::Fatal(format!("定向同步任务异常结束：{error}")))?
}

struct TargetSession<'a> {
    session: &'a RuntimeSession,
    root: &'a Path,
}

impl AccountGuard for TargetSession<'_> {
    fn space_id(&self) -> &str {
        self.session.space_id()
    }

    fn user_id(&self) -> &str {
        self.session.user_id()
    }

    fn hold(&self) -> Result<Held, SyncError> {
        let lease = acquire_current_session_lease_at(self.root, self.session)?
            .ok_or(SyncError::AccountChanged)?;
        Ok(Held::new(Some(lease)))
    }
}

impl TargetedPreparation {
    fn entry_id(&self) -> &str {
        match &self.target {
            TargetEntry::Bound { id, .. } => id,
            TargetEntry::Join => &self.local_id,
        }
    }

    fn receipt_id(&self) -> &str {
        match &self.version {
            SavedVersion::Receipt(id) | SavedVersion::PendingSave { request_id: id, .. } => id,
        }
    }

    fn expected_author(&self) -> Option<&str> {
        match &self.target {
            TargetEntry::Bound {
                author_skill_id, ..
            } => author_skill_id.as_deref(),
            TargetEntry::Join => None,
        }
    }

    fn save_intent(&self, card_sha256: &str) -> Option<VersionIntent> {
        match &self.version {
            SavedVersion::Receipt(_) => None,
            SavedVersion::PendingSave {
                request_id,
                allocation,
                label,
            } => Some(VersionIntent::Save {
                request_id: request_id.clone(),
                card_sha256: card_sha256.to_owned(),
                allocation: allocation.clone(),
                label: label.clone(),
            }),
        }
    }

    fn validate(&self) -> Result<(), SyncError> {
        crate::commands::validate_skill_id_for_lock(&self.skill_id)?;
        let canonical_uuid =
            |id: &str| uuid::Uuid::parse_str(id).is_ok_and(|uuid| uuid.to_string() == id);
        if crate::commands::library_skill_is_system(&self.skill_id)
            || !canonical_uuid(&self.local_id)
            || !canonical_uuid(self.entry_id())
            || !canonical_uuid(self.receipt_id())
            || !super::api::is_sha256(&self.content.content_hash)
            || matches!(&self.version, SavedVersion::PendingSave { allocation, label, .. }
                if !matches!(allocation.as_str(), "auto" | "manual") || version_policy::ordinal(label).is_none())
            || match &self.target {
                TargetEntry::Bound {
                    revision,
                    author_skill_id,
                    ..
                } => {
                    *revision == 0
                        || author_skill_id
                            .as_deref()
                            .is_some_and(|id| !canonical_uuid(id))
                }
                TargetEntry::Join => self.join_profile.is_none() || self.save_intent("").is_none(),
            }
            || self.package.is_empty()
            || self.package.len() > MAX_CARD_BYTES
            || format!("{:x}", Sha256::digest(&self.package)) != self.package_sha256
        {
            return Err("已确认的条目或版本快照无效".to_owned().into());
        }
        Ok(())
    }

    fn frozen_dependencies(&self) -> Result<Vec<SyncEnvDependency>, SyncError> {
        let mut archive =
            zip::ZipArchive::new(std::io::Cursor::new(&self.package)).map_err(|_| changed())?;
        let mut skill_md = String::new();
        let limit = 1024 * 1024;
        archive
            .by_name("SKILL.md")
            .map_err(|_| changed())?
            .take(limit + 1)
            .read_to_string(&mut skill_md)
            .map_err(|_| changed())?;
        if skill_md.len() as u64 > limit {
            return Err(changed());
        }
        let declarations = crate::env_declaration::parse(&skill_md);
        let profile =
            SyncProfile::from_sidecar(&SkillHubProfile::default(), &self.skill_id, &declarations)?;
        Ok(profile.env_dependencies)
    }
}

struct LocalTarget {
    profile: SkillHubProfile,
    indexed: Option<IndexEntry>,
}

struct Preparation<'a, A, G> {
    api: &'a A,
    guard: &'a G,
    paths: &'a SyncPaths,
    data_root: &'a Path,
    request: &'a TargetedPreparation,
    dependencies: Vec<SyncEnvDependency>,
}

pub(super) async fn prepare(
    api: &impl LibraryApi,
    guard: &impl AccountGuard,
    paths: &SyncPaths,
    data_root: &Path,
    request: &TargetedPreparation,
) -> Result<PreparedAuthorAsset, SyncError> {
    request.validate()?;
    super::index::account_dir(data_root, guard.user_id())?;
    let operation = Preparation {
        api,
        guard,
        paths,
        data_root,
        request,
        dependencies: request.frozen_dependencies()?,
    };
    let entry_id = request.entry_id();
    // Serializes recovery of this specific target without blocking the account.
    let _target =
        try_lock_skill_dir_at(data_root, &format!("target-{}-{entry_id}", guard.user_id()))?
            .ok_or(SyncError::Busy)?;
    let local = operation.read_local()?;
    let capabilities = api.capabilities().await.map_err(api_fatal)?;
    if !capabilities
        .iter()
        .any(|cap| cap == LIBRARY_SYNC_CAPABILITY)
        || !capabilities
            .iter()
            .any(|cap| cap == version_policy::CAPABILITY)
    {
        return Err(SyncError::Unsupported);
    }
    if let Some(share) = &request.share_preparation {
        if !capabilities
            .iter()
            .any(|cap| cap == PERSONAL_SHARE_CAPABILITY)
        {
            return Err(SyncError::Unsupported);
        }
        if let Some(previous) = share.previous_skill_id {
            api.verify_author(&previous.to_string(), guard.user_id())
                .await
                .map_err(api_fatal)?;
        }
    }
    let source_url_synced = capabilities.iter().any(|cap| cap == SOURCE_URL_CAPABILITY);
    let mut remote = operation
        .remote_saved_entry(&local, source_url_synced)
        .await?;
    let mut receipt = operation
        .exact_receipt(&remote)
        .await?
        .ok_or_else(|| SyncError::Fatal("找不到已确认的版本收据".into()))?;
    if request
        .expected_label
        .as_ref()
        .is_some_and(|label| receipt.label.as_ref() != Some(label))
    {
        return Err(changed());
    }
    if remote.author_skill_id.is_none() {
        // The legacy author endpoint only converts the current entry. A
        // historical receipt can be reused only when it already has a formal UUID.
        if current_receipt(&remote, request.receipt_id()) != Some(&receipt)
            || receipt.numbered().is_none()
            || remote.profile.env_dependencies != operation.dependencies
            || !remote
                .card
                .as_ref()
                .is_some_and(|card| card.identity() == request.content)
        {
            return Err(changed());
        }
        operation.check_local(&local)?;
        let inherit_from = local
            .profile
            .copy_origin
            .as_ref()
            .and_then(|origin| origin.server_skill_id.as_deref());
        let asset = if let Some(share) = &request.share_preparation {
            let mut body = serde_json::json!({
                "baseRevision": remote.revision,
                "device": device_label(),
                "sharePreparation": {
                    "teamId": share.team_id,
                    "membershipId": share.membership_id,
                    "receiptId": receipt.receipt_id,
                    "label": receipt.label,
                    "cardSha256": receipt.card_sha256,
                    "contentHash": request.content.content_hash,
                    "executablePaths": request.content.executable_paths,
                },
            });
            if let Some(previous) = share.previous_skill_id {
                body["sharePreparation"]["previousSkillId"] = serde_json::json!(previous);
            }
            api.prepare_personal_share_asset(entry_id, &body).await
        } else {
            api.author_asset_at_revision(entry_id, remote.revision, inherit_from)
                .await
        }
        .map_err(api_fatal)?;
        operation.check_remote(&asset.entry)?;
        if asset.entry.author_skill_id.as_deref() != Some(&asset.skill.id)
            || request
                .share_preparation
                .as_ref()
                .and_then(|share| share.previous_skill_id)
                .is_some_and(|previous| asset.skill.id == previous.to_string())
            || asset.entry.revision != remote.revision.saturating_add(1)
        {
            return Err(changed());
        }
        remote = asset.entry;
        receipt = current_receipt(&remote, request.receipt_id())
            .cloned()
            .ok_or_else(changed)?;
        if receipt.formal_version_id.is_none() {
            return Err(changed());
        }
    }
    let author_skill_id = remote.author_skill_id.clone().ok_or_else(changed)?;
    api.verify_author(&author_skill_id, guard.user_id())
        .await
        .map_err(api_fatal)?;
    operation
        .verify_content(&remote, &receipt, &author_skill_id)
        .await?;
    let latest = api
        .lookup_entry(entry_id)
        .await
        .map_err(api_fatal)?
        .ok_or(SyncError::EntryUnavailable)?;
    operation.check_remote(&latest)?;
    if latest.revision != remote.revision || latest.author_skill_id != remote.author_skill_id {
        return Err(changed());
    }
    operation.check_local(&local)?;
    let local_projection = operation.commit(&local, &remote, source_url_synced);
    // A caller may use the receipt after an index failure, but never after
    // the operation's account/Space generation became stale.
    let _held = guard.hold()?;
    let formal = receipt
        .formal_version_id
        .clone()
        .map_or(FormalReadiness::NeedsFormalPublish, |version_id| {
            FormalReadiness::Ready { version_id }
        });
    Ok(PreparedAuthorAsset {
        entry_id: entry_id.to_owned(),
        entry_revision: remote.revision,
        author_skill_id,
        receipt,
        formal,
        local_projection,
    })
}

impl<A: LibraryApi, G: AccountGuard> Preparation<'_, A, G> {
    fn skill_root(&self) -> PathBuf {
        self.paths.managed_root.join(&self.request.skill_id)
    }

    fn read_local(&self) -> Result<LocalTarget, SyncError> {
        let _skill = try_lock_skill_dir_at(&self.paths.skillhub_root, &self.request.skill_id)?
            .ok_or(SyncError::Busy)?;
        let _held = self.guard.hold()?;
        let index = load_index(self.data_root, self.guard.user_id())?;
        self.local_target(&index)
    }

    fn local_target(&self, index: &SyncIndex) -> Result<LocalTarget, SyncError> {
        let entry_id = self.request.entry_id();
        let skill_id = &self.request.skill_id;
        let skill_root = self.skill_root();
        if index.version != INDEX_VERSION {
            return Err(SyncError::Busy);
        }
        crate::workspace::WorkspacePaths::validate_components(
            &self.paths.skillhub_root,
            &skill_root,
        )?;
        if index.has_conflict(entry_id, skill_id)
            || !std::fs::symlink_metadata(&skill_root).is_ok_and(|meta| meta.is_dir())
            || index
                .entries
                .iter()
                .any(|(id, entry)| id != entry_id && entry.skill_id.as_deref() == Some(skill_id))
        {
            return Err(changed());
        }
        let profile = library_read_profile_readonly(&skill_root)?;
        let authorable_local = match crate::commands::library_acquisition_source(&profile) {
            crate::AcquisitionSource::Local => true,
            crate::AcquisitionSource::Team | crate::AcquisitionSource::Marketplace => {
                self.request.expected_author().is_some()
            }
        };
        if !crate::spaces::profile_matches_identity(
            &profile,
            self.guard.space_id(),
            self.guard.user_id(),
        ) || profile.id.as_deref() != Some(&self.request.local_id)
            || profile.is_system
            || profile.catalog_origin.is_some()
            || !authorable_local
        {
            return Err(changed());
        }
        let bound = profile.library_account_id.as_deref() == Some(self.guard.user_id())
            && profile.library_entry_id.as_deref() == Some(entry_id);
        let indexed = index.entries.get(entry_id);
        let valid = match indexed {
            Some(entry) => {
                bound
                    && entry.skill_id.as_deref().is_none_or(|id| id == skill_id)
                    && entry.blocked.is_none()
            }
            None => {
                bound
                    || (matches!(self.request.target, TargetEntry::Join)
                        && (profile.library_entry_id.is_none()
                            && profile.library_account_id.is_none()
                            && profile.server_id.is_none()))
            }
        };
        if !valid {
            return Err(changed());
        }
        Ok(LocalTarget {
            profile,
            indexed: indexed.cloned(),
        })
    }

    fn check_local(&self, initial: &LocalTarget) -> Result<(), SyncError> {
        let current = self.read_local()?;
        if !same_binding(&initial.profile, &current.profile) {
            return Err(changed());
        }
        Ok(())
    }

    fn check_remote(&self, entry: &RemoteEntry) -> Result<(), SyncError> {
        if entry.id != self.request.entry_id() || entry.deleted || entry.card.is_none() {
            return Err(SyncError::EntryUnavailable);
        }
        let authorable = match entry.source_kind.as_str() {
            "local" => true,
            "team" | "marketplace" => self
                .request
                .expected_author()
                .is_some_and(|expected| entry.author_skill_id.as_deref() == Some(expected)),
            _ => false,
        };
        if !authorable || entry.version_state.version_policy != Some(1) {
            return Err(changed());
        }
        if self.request.share_preparation.is_some()
            && (entry.source_kind != "local"
                || entry.source_skill_id.is_some()
                || entry.source_version_id.is_some()
                || entry.source_origin.is_some())
        {
            return Err(changed());
        }
        Ok(())
    }

    async fn remote_saved_entry(
        &self,
        local: &LocalTarget,
        source_url_synced: bool,
    ) -> Result<RemoteEntry, SyncError> {
        let request = self.request;
        let remote = self
            .api
            .lookup_entry(request.entry_id())
            .await
            .map_err(api_fatal)?;
        match (&request.target, remote) {
            (
                TargetEntry::Bound {
                    revision,
                    author_skill_id,
                    ..
                },
                Some(entry),
            ) => {
                self.check_remote(&entry)?;
                let recovered = current_receipt(&entry, request.receipt_id()).is_some()
                    && entry
                        .card
                        .as_ref()
                        .is_some_and(|card| card.identity() == request.content);
                // A competing edit must not advance the confirmation's CAS.
                // The one allowed binding transition is the exact receipt
                // gaining a formal UUID when preparing a previously unbound entry.
                let promoted = author_skill_id.is_none()
                    && recovered
                    && current_receipt(&entry, request.receipt_id())
                        .is_some_and(|receipt| receipt.formal_version_id.is_some());
                let save_advanced = matches!(request.version, SavedVersion::PendingSave { .. })
                    && entry.revision == revision.saturating_add(1);
                let promoted_advance = promoted
                    && (entry.revision == revision.saturating_add(1)
                        || (matches!(request.version, SavedVersion::PendingSave { .. })
                            && entry.revision == revision.saturating_add(2)));
                if (entry.author_skill_id != *author_skill_id && !promoted_advance)
                    || (entry.revision != *revision
                        && !(recovered && (save_advanced || promoted_advance)))
                {
                    return Err(changed());
                }
                if let Some(share) = &request.share_preparation {
                    let previous = share.previous_skill_id.map(|id| id.to_string());
                    if (local.profile.server_id != previous
                        && !(promoted_advance && local.profile.server_id == entry.author_skill_id))
                        || (local.profile.server_id.is_some()
                            && local.profile.server_owner_id.as_deref()
                                != Some(self.guard.user_id()))
                        || (previous.is_some() && previous == entry.author_skill_id)
                    {
                        return Err(changed());
                    }
                }
                if self.exact_receipt(&entry).await?.is_some() {
                    return Ok(entry);
                }
                if entry.revision != *revision || request.save_intent("").is_none() {
                    return Err(changed());
                }
                // Do not overwrite independently changed contents just because
                // the caller refreshed the revision before confirmation.
                let remote_content = entry.card.as_ref().map(|card| card.identity());
                if remote_content.as_ref() != Some(&request.content)
                    && !local.indexed.as_ref().is_some_and(|indexed| {
                        indexed.skill_id.is_some()
                            && remote_content.as_ref() == Some(&indexed.baseline.content)
                    })
                {
                    return Err(changed());
                }
                self.save_existing(local, entry, source_url_synced).await
            }
            (TargetEntry::Join, Some(entry)) => {
                self.check_remote(&entry)?;
                let receipt = current_receipt(&entry, request.receipt_id());
                let same_join = match (&entry.author_skill_id, entry.revision) {
                    (None, 1) => receipt.is_some_and(|r| r.formal_version_id.is_none()),
                    (Some(_), 2) => receipt.is_some_and(|r| r.formal_version_id.is_some()),
                    _ => false,
                };
                if same_join
                    && entry
                        .card
                        .as_ref()
                        .is_some_and(|card| card.identity() == request.content)
                {
                    Ok(entry)
                } else {
                    Err(changed())
                }
            }
            (TargetEntry::Join, None) if local.profile.library_entry_id.is_none() => {
                let (source, version_intent) = self.upload_source(local).await?;
                let name = if is_skill_name(&request.skill_id) {
                    request.skill_id.clone()
                } else {
                    "skill".into()
                };
                let entry = self
                    .api
                    .create_entry(&CreateEntry {
                        version_intent: Some(version_intent),
                        id: request.entry_id().into(),
                        name,
                        profile: self
                            .snapshot_profile(request.join_profile.as_ref().ok_or_else(changed)?),
                        source,
                        migration_key: None,
                        device: device_label(),
                        source_url_synced,
                    })
                    .await
                    .map_err(api_fatal)?;
                self.verify_saved_response(entry, None, 1)
            }
            _ => Err(SyncError::EntryUnavailable),
        }
    }

    async fn save_existing(
        &self,
        local: &LocalTarget,
        entry: RemoteEntry,
        source_url_synced: bool,
    ) -> Result<RemoteEntry, SyncError> {
        if let Some(author) = &entry.author_skill_id {
            self.api
                .verify_author(author, self.guard.user_id())
                .await
                .map_err(api_fatal)?;
        }
        let card = entry.card.as_ref().ok_or_else(changed)?;
        let (source, intent) = if card.identity() == self.request.content {
            if entry.version_state.version.is_some() {
                // The server coalesces identical saves to the existing receipt.
                // Require the caller to confirm that receipt explicitly.
                return Err(changed());
            }
            self.check_local(local)?;
            (
                None,
                self.request.save_intent(&card.sha256).ok_or_else(changed)?,
            )
        } else {
            let (source, intent) = self.upload_source(local).await?;
            (Some(source), intent)
        };
        let updated = self
            .api
            .update_entry(
                &entry.id,
                &UpdateEntry {
                    version_intent: Some(intent),
                    base_revision: entry.revision,
                    profile: (entry.profile.env_dependencies != self.dependencies)
                        .then(|| self.snapshot_profile(&entry.profile)),
                    source,
                    device: device_label(),
                    source_url_synced,
                    clear_source_url: false,
                },
            )
            .await
            .map_err(api_fatal)?;
        self.verify_saved_response(
            updated,
            entry.author_skill_id.as_deref(),
            entry.revision.saturating_add(1),
        )
    }

    async fn upload_source(
        &self,
        local: &LocalTarget,
    ) -> Result<(EntrySource, VersionIntent), SyncError> {
        self.check_local(local)?;
        let card = upload_saved_card(self.api, self.guard, self.data_root, &self.request.package)
            .await
            .map_err(api_fatal)?;
        if card.identity() != self.request.content {
            return Err(changed());
        }
        self.check_local(local)?;
        let intent = self.request.save_intent(&card.sha256).ok_or_else(changed)?;
        Ok((
            EntrySource::Card {
                card_sha256: card.sha256,
                provenance: None,
            },
            intent,
        ))
    }

    fn snapshot_profile(&self, previous: &SyncProfile) -> SyncProfile {
        SyncProfile {
            env_dependencies: self.dependencies.clone(),
            ..previous.clone()
        }
    }

    fn verify_saved_response(
        &self,
        entry: RemoteEntry,
        author: Option<&str>,
        revision: u64,
    ) -> Result<RemoteEntry, SyncError> {
        self.check_remote(&entry)?;
        if entry.author_skill_id.as_deref() != author
            || entry.revision != revision
            || current_receipt(&entry, self.request.receipt_id()).is_none()
            || !entry
                .card
                .as_ref()
                .is_some_and(|card| card.identity() == self.request.content)
        {
            return Err(changed());
        }
        Ok(entry)
    }

    async fn exact_receipt(
        &self,
        entry: &RemoteEntry,
    ) -> Result<Option<RevisionReceipt>, SyncError> {
        if let Some(receipt) = current_receipt(entry, self.request.receipt_id()) {
            return Ok(Some(receipt.clone()));
        }
        let history = self
            .api
            .receipts(&entry.id)
            .await
            .map_err(api_fatal)?
            .ok_or(SyncError::Unsupported)?;
        if history.entry_id != entry.id
            || history.entry_revision != entry.revision
            || history.version_policy != 1
            || history.next_cursor.is_some()
        {
            return Err(changed());
        }
        let mut receipts = history
            .receipts
            .into_iter()
            .filter(|r| r.receipt_id == self.request.receipt_id());
        let receipt = receipts.next();
        if receipts.next().is_some() || receipt.as_ref().is_some_and(|r| !r.valid()) {
            return Err(changed());
        }
        Ok(receipt)
    }

    async fn verify_content(
        &self,
        entry: &RemoteEntry,
        receipt: &RevisionReceipt,
        author: &str,
    ) -> Result<(), SyncError> {
        let card = match &receipt.formal_version_id {
            Some(version) => {
                if !super::api::is_resource_id(author) || uuid::Uuid::parse_str(version).is_err() {
                    return Err(changed());
                }
                self.api
                    .formal_card(author, version)
                    .await
                    .map_err(api_fatal)?
            }
            None if current_receipt(entry, &receipt.receipt_id) == Some(receipt) => {
                entry.card.clone()
            }
            None => None,
        };
        if receipt.numbered().is_none()
            || !card.is_some_and(|card| {
                card.sha256 == receipt.card_sha256 && card.identity() == self.request.content
            })
        {
            return Err(changed());
        }
        Ok(())
    }

    fn commit(
        &self,
        initial: &LocalTarget,
        remote: &RemoteEntry,
        source_url_synced: bool,
    ) -> Result<(), SyncError> {
        let entry_id = self.request.entry_id();
        let Some(card) = &remote.card else {
            return Err(changed());
        };
        let Some(receipt) = current_receipt(remote, self.request.receipt_id()) else {
            // A historical formal receipt does not rewrite today's baseline.
            return Ok(());
        };
        let _foreground = IndexWriter::foreground(self.data_root, self.guard.user_id())?;
        let writer =
            IndexWriter::wait(self.data_root, self.guard.user_id())?.ok_or(SyncError::Busy)?;
        let _skill = lock_skill_dir_at(&self.paths.skillhub_root, &self.request.skill_id)?;
        let _held = self.guard.hold()?;
        let mut index = writer.load()?;
        let mut current = self.local_target(&index)?;
        if !same_binding(&initial.profile, &current.profile)
            || current.indexed != initial.indexed
            || current
                .indexed
                .as_ref()
                .is_some_and(|entry| entry.revision > remote.revision)
        {
            return Err(changed());
        }
        let root = self.skill_root();
        if matches!(self.request.target, TargetEntry::Bound { .. })
            && current
                .indexed
                .as_ref()
                .is_none_or(|entry| entry.skill_id.is_none())
        {
            let profile = synced_profile(
                &root,
                &current.profile,
                &self.request.skill_id,
                source_url_synced,
            )?;
            if !same_profile_but_unseen_source(&profile, &remote.profile) {
                // There is no common metadata baseline. Let regular sync
                // reconstruct it without treating one side as an edit.
                return Err(changed());
            }
        }
        current.profile.library_entry_id = Some(entry_id.to_owned());
        current.profile.library_account_id = Some(self.guard.user_id().to_owned());
        current.profile.server_id = remote.author_skill_id.clone();
        current.profile.server_owner_id = Some(self.guard.user_id().to_owned());
        current.profile.is_own = Some(true);
        let metadata = &mut current.profile.version_metadata;
        let same_confirmed_head = self
            .request
            .confirmed_git_hash
            .as_ref()
            .is_some_and(|hash| version_policy::head(&root).as_ref() == Some(hash));
        let current_is_target = version_policy::saved_current(&root, metadata).is_some_and(|saved| {
            saved.content == self.request.content
                && (saved.receipt.as_ref().is_some_and(|known| known.receipt_id == receipt.receipt_id)
                    || matches!(&saved.pending, Some(VersionIntent::Save { request_id, .. }) if request_id == &receipt.receipt_id)
                    || (same_confirmed_head && saved.receipt.is_none() && saved.pending.is_none()
                        && receipt.label.as_deref() == Some(&saved.label)))
        });
        let other_current = (!current_is_target
            && metadata.account_id.as_deref() == Some(self.guard.user_id())
            && metadata.entry_id.as_deref() == Some(entry_id))
        .then(|| {
            (
                metadata.current_revision.clone(),
                metadata.current_receipt.clone(),
            )
        });
        // Preserve a later local save even when its file bytes equal this one.
        // accept still records the exact request/receipt mappings on older commits.
        version_policy::accept(
            &root,
            metadata,
            self.guard.user_id(),
            entry_id,
            &remote.version_state,
            None,
            current_is_target.then_some(&self.request.content),
        )?;
        if let Some((revision, receipt)) = other_current {
            metadata.current_revision = revision;
            metadata.current_receipt = receipt;
        }
        if current_is_target {
            if let Some(saved) = version_policy::saved_current(&root, metadata) {
                current.profile.version = saved.label;
            }
        }
        write_version_profile_at(&root, &current.profile)?;
        // Other remote profile edits still need the normal three-way merge.
        let mut profile = initial.indexed.as_ref().map_or_else(
            || remote.profile.clone(),
            |entry| entry.baseline.profile.clone(),
        );
        if remote.profile.env_dependencies == self.dependencies {
            profile.env_dependencies.clone_from(&self.dependencies);
        }
        index.entries.insert(
            entry_id.to_owned(),
            IndexEntry {
                skill_id: Some(self.request.skill_id.clone()),
                revision: remote.revision,
                card_sha256: card.sha256.clone(),
                baseline: Baseline {
                    content: card.identity(),
                    profile,
                    version_state: remote.version_state.clone(),
                },
                blocked: None,
                blocked_version_request_id: None,
            },
        );
        if matches!(self.request.target, TargetEntry::Join) {
            index
                .migration
                .confirmed_local_ids
                .remove(&self.request.local_id);
            index.migration.kept_local.remove(&self.request.local_id);
        }
        writer.save(&index)?;
        Ok(())
    }
}

fn same_binding(before: &SkillHubProfile, after: &SkillHubProfile) -> bool {
    fn source(profile: &SkillHubProfile) -> Option<&str> {
        profile
            .copy_origin
            .as_ref()
            .and_then(|origin| origin.server_skill_id.as_deref())
    }
    before.library_entry_id == after.library_entry_id
        && before.library_account_id == after.library_account_id
        && before.server_id == after.server_id
        && before.server_owner_id == after.server_owner_id
        && source(before) == source(after)
}

fn current_receipt<'a>(entry: &'a RemoteEntry, id: &str) -> Option<&'a RevisionReceipt> {
    entry.version_state.version.as_ref().filter(|receipt| {
        receipt.receipt_id == id
            && receipt.valid()
            && entry
                .card
                .as_ref()
                .is_some_and(|card| card.sha256 == receipt.card_sha256)
    })
}

fn changed() -> SyncError {
    SyncError::Fatal("账号条目、作者绑定或已保存版本已变化，请重新核对".into())
}
