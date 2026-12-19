//! Durable native queue for account mutations. Callers run network and projection
//! work outside the queue lock and use the captured session for every request.
use crate::commands::frozen_version::{self, FrozenPackage};
use crate::runtime_env::{self, RuntimeSession};
use crate::spaces::Deployment;
use crate::workspace::WorkspacePaths;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

mod avatar_drafts;
mod share_admission;
pub use share_admission::{ShareAdmission, SharePreparation};

const FORMAT: u8 = 1;
const MAX_AVATAR_BYTES: usize = 2 * 1024 * 1024;
// Includes the ZIP's base64, original SKILL.md and the frozen manifest.
const MAX_INPUT_BYTES: u64 = 160 * 1024 * 1024;
const DEFAULT_CACHE_BYTES: u64 = 256 * 1024 * 1024;
const MAX_RECORD_BYTES: u64 = 256 * 1024;
const RECORD_FILE: &str = "operation.record";
const FREE_SPACE_RESERVE: u64 = 1024 * 1024;
const LEASE_MS: u64 = 120_000;
const MAX_FAILURES: u8 = 5;
const BUSY: &str = "本机操作队列正忙，请稍后重试";
const CORRUPT: &str = "本机操作记录或快照已损坏，请核对后再试";
const LEASE_LOST: &str = "本机操作租约已失效";

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum AvatarTarget {
    Local {
        skill_id: String,
        avatar_local_id: Uuid,
    },
    LibraryEntry {
        entry_id: Uuid,
        author_skill_id: Option<Uuid>,
        #[serde(default)]
        entry_revision: u64,
    },
    Author {
        skill_id: Uuid,
    },
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum VersionTarget {
    LibraryEntry {
        entry_id: Uuid,
        expected_revision: u64,
        #[serde(default)]
        expected_author_skill_id: Option<Uuid>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        share_preparation: Option<PersonalSharePreparation>,
    },
    ExistingAuthor {
        skill_id: Uuid,
    },
    // Callers supply this only after user confirmation to add to the library.
    CreateLibraryEntry,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PersonalSharePreparation {
    pub team_id: Uuid,
    pub membership_id: Uuid,
    pub previous_skill_id: Option<Uuid>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PreviousShare {
    pub skill_id: Uuid,
    pub expected_share_revision: u64,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ShareSource {
    Formal {
        skill_id: Uuid,
        version_id: Uuid,
    },
    Prepared {
        operation_id: Uuid,
        #[serde(default)]
        expected_skill_id: Option<Uuid>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        previous_share: Option<PreviousShare>,
    },
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum Intent {
    SetAvatar {
        target: AvatarTarget,
        expected_revision: Option<u64>,
    },
    RestoreAvatar {
        target: AvatarTarget,
        expected_revision: Option<u64>,
    },
    SelectAvatarHistory {
        target: AvatarTarget,
        expected_revision: u64,
        history_id: Uuid,
    },
    PrepareVersion {
        local_skill_id: String,
        target: VersionTarget,
        version_label: String,
    },
    ShareVersion {
        source: ShareSource,
        team_id: Uuid,
        expected_share_revision: u64,
        membership_id: Uuid,
    },
}

impl Intent {
    fn dependency(&self) -> Option<Uuid> {
        match self {
            Self::ShareVersion {
                source: ShareSource::Prepared { operation_id, .. },
                ..
            } => Some(*operation_id),
            _ => None,
        }
    }

    fn avatar(&self) -> Option<(&AvatarTarget, Option<u64>)> {
        match self {
            Self::SetAvatar {
                target,
                expected_revision,
            }
            | Self::RestoreAvatar {
                target,
                expected_revision,
            } => Some((target, *expected_revision)),
            Self::SelectAvatarHistory {
                target,
                expected_revision,
                ..
            } => Some((target, Some(*expected_revision))),
            _ => None,
        }
    }
}

impl AvatarTarget {
    fn same_asset(&self, other: &Self) -> bool {
        self.write_key() == other.write_key()
            || matches!((self, other), (Self::LibraryEntry { entry_id: a, .. }, Self::LibraryEntry { entry_id: b, .. }) if a == b)
    }
    fn write_key(&self) -> (u8, Uuid) {
        match self {
            Self::Local {
                avatar_local_id, ..
            } => (2, *avatar_local_id),
            Self::Author { skill_id }
            | Self::LibraryEntry {
                author_skill_id: Some(skill_id),
                ..
            } => (1, *skill_id),
            Self::LibraryEntry { entry_id, .. } => (0, *entry_id),
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
pub(crate) enum AvatarDraftBinding {
    Entry { id: Uuid, index_revision: u64 },
    Author(Uuid),
}

impl AvatarDraftBinding {
    fn matches(&self, target: &AvatarTarget) -> bool {
        match (self, target) {
            (Self::Entry { id, .. }, AvatarTarget::LibraryEntry { entry_id, .. }) => id == entry_id,
            (Self::Author(id), AvatarTarget::Author { skill_id }) => id == skill_id,
            _ => false,
        }
    }
}

pub enum Input {
    Avatar(Vec<u8>),
    Frozen(FrozenPackage),
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PreparationInput {
    pub local_id: Uuid,
    pub author_skill_id: Option<Uuid>,
    pub selection: SavedSelection,
    pub join_profile: Option<crate::library_sync::profile::SyncProfile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirmed_git_hash: Option<String>,
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum SavedSelection {
    Receipt { id: Uuid },
    PendingSave { id: Uuid, allocation: String },
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
enum SavedRequest {
    Identity {
        receipt: Option<Uuid>,
        git_hash: Option<String>,
    },
    Snapshot {
        token: Uuid,
    },
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PreparationCheckpoint {
    pub entry_id: Uuid,
    pub entry_revision: u64,
    pub skill_id: Uuid,
    pub version_receipt_id: Uuid,
    pub label: String,
    pub card_sha256: String,
    #[serde(default)]
    pub readback_only: bool,
}

/// Keep the native receipt and its result references only. Credentials belong
/// to the RuntimeSession and must never be included in a result.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Receipt {
    pub client_operation_id: Uuid,
    pub result: serde_json::Value,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    Pending,
    Verify,
    Project,
    Complete,
    Cancelled,
    NeedsAttention,
}

impl Phase {
    fn keeps_input(self) -> bool {
        !matches!(self, Self::Complete | Self::Cancelled)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    Dispatch,
    Verify,
    Project,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Lease {
    token: Uuid,
    action: Action,
    expires_at_ms: u64,
    session_generation: u64,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Job {
    pub client_operation_id: Uuid,
    pub intent: Intent,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bound_avatar_target: Option<AvatarTarget>,
    pub receipt: Option<Receipt>,
    pub phase: Phase,
    pub attempts: u32,
    pub next_attempt_at_ms: u64,
    #[serde(default)]
    pub sequence: u64,
    #[serde(default)]
    pub created_at_ms: u64,
    #[serde(default)]
    pub first_dispatch_at_ms: Option<u64>,
    #[serde(default)]
    pub dispatch_revision: Option<u64>,
    #[serde(default)]
    pub retryable: bool,
    #[serde(default)]
    pub attention_reason: Option<AttentionReason>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum AttentionReason {
    AvatarBindingRequired,
    SelectionRevisionRequired,
    FormalVersionRequired,
    Conflict,
    InputUnavailable,
    DependencyUnavailable,
    RetryLimit,
}

pub struct JobScan {
    pub jobs: Vec<Job>,
    /// These operation directories were found but their records could not be
    /// safely read. The caller can surface diagnostics without exposing bytes.
    pub unreadable_operation_ids: Vec<Uuid>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Record {
    format: u8,
    scope: String,
    job: Job,
    input_sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    avatar_source_proof: Option<String>,
    consecutive_failures: u8,
    lease: Option<Lease>,
    #[serde(default)]
    preparation: Option<PreparationInput>,
    #[serde(default)]
    checkpoint: Option<PreparationCheckpoint>,
    #[serde(default)]
    retry_from: Option<Phase>,
    #[serde(default)]
    saved_request: Option<SavedRequest>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    personal_batch_scope: Option<PersonalSharePreparation>,
}

pub struct Claim {
    pub job: Job,
    pub action: Action,
    pub expires_at_ms: u64,
    pub input: Option<Input>,
    pub dependency_receipt: Option<Receipt>,
    pub(crate) preparation: Option<PreparationInput>,
    pub(crate) checkpoint: Option<PreparationCheckpoint>,
    pub(crate) personal_batch_scope: Option<PersonalSharePreparation>,
    token: Uuid,
}

pub enum Outcome {
    /// For Dispatch, use only when the transport proves no mutation was sent
    /// or the server explicitly rejected it before execution.
    Retry {
        retry_after: Duration,
    },
    Uncertain {
        retry_after: Duration,
    },
    /// The caller verified the original operation is safe to retry using the
    /// same ID and preconditions inside the server's replay window.
    VerifiedRetry {
        retry_after: Duration,
    },
    Committed(Receipt),
    Prepared(PreparationCheckpoint),
    CheckFormalVersion,
    AwaitFormalVersion,
    Projected,
    ProjectedResult {
        result: serde_json::Value,
        conflict: bool,
    },
    Wait {
        retry_after: Duration,
    },
    NeedsAttention,
}

/// Created by native code from a verified signed-in runtime session. A new
/// session for the same persistent scope can recover earlier jobs. An old
/// handle cannot claim or settle anything after a session transition.
pub struct Outbox {
    home: PathBuf,
    workspace: PathBuf,
    root: PathBuf,
    scope: String,
    session: RuntimeSession,
    cache_bytes: u64,
    wait_for_lock: bool,
}

impl Outbox {
    pub fn open(home: &Path, session: &RuntimeSession) -> Result<Self, String> {
        if session.auth_token().is_none() || matches!(session.deployment(), Deployment::Local) {
            return Err("本机操作队列需要登录账号".into());
        }
        let _session = current_session(home, session)?;
        let workspace = WorkspacePaths::new(home, session)?.root();
        if workspace
            != session
                .storage_root(home)
                .join("accounts")
                .join(session.user_id())
        {
            return Err(crate::spaces::STALE.into());
        }
        let instance = match session.deployment() {
            Deployment::Official => sha256(session.server_origin()?.as_str().as_bytes()),
            Deployment::Selfhost { instance, .. } => sha256(&encode(instance)?),
            Deployment::Local => return Err(crate::spaces::STALE.into()),
        };
        let root = workspace.join("operations").join(&instance);
        WorkspacePaths::validate_components(home, &root)?;
        let scope = sha256(&encode(&(
            session.space_id(),
            session.user_id(),
            &instance,
        ))?);
        Ok(Self {
            home: home.to_path_buf(),
            workspace,
            root,
            scope,
            session: session.clone(),
            cache_bytes: DEFAULT_CACHE_BYTES,
            wait_for_lock: false,
        })
    }

    /// For callers on a blocking thread, wait for transient queue contention
    /// within the normal bounded file-lock admission window.
    pub fn open_with_wait(home: &Path, session: &RuntimeSession) -> Result<Self, String> {
        let mut outbox = Self::open(home, session)?;
        outbox.wait_for_lock = true;
        Ok(outbox)
    }

    pub fn enqueue(&self, id: Uuid, intent: Intent) -> Result<Job, String> {
        if !matches!(
            intent,
            Intent::RestoreAvatar { .. }
                | Intent::SelectAvatarHistory { .. }
                | Intent::ShareVersion { .. }
        ) {
            return Err("本机操作缺少快照".into());
        }
        self.enqueue_input(id, intent, None)
    }

    pub fn enqueue_avatar(&self, id: Uuid, intent: Intent, image: &[u8]) -> Result<Job, String> {
        if !matches!(intent, Intent::SetAvatar { .. })
            || image.is_empty()
            || image.len() > MAX_AVATAR_BYTES
        {
            return Err("请提供 2 MB 以内的头像图片".into());
        }
        self.enqueue_input(id, intent, Some(image))
    }

    pub fn enqueue_frozen(
        &self,
        id: Uuid,
        intent: Intent,
        snapshot_id: &str,
    ) -> Result<Job, String> {
        let Intent::PrepareVersion {
            local_skill_id,
            version_label,
            ..
        } = &intent
        else {
            return Err("此操作不能使用版本快照".into());
        };
        crate::version_policy::ordinal(version_label).ok_or("版本号无效")?;
        let bytes = {
            let _session = current_session(&self.home, &self.session)?;
            let package = frozen_version::package_for_outbox(
                &self.home,
                &self.session,
                local_skill_id,
                snapshot_id,
                version_label,
            )?;
            encode(&package)?
        };
        self.enqueue_input(id, intent, Some(&bytes))
    }

    pub fn enqueue_saved(
        &self,
        id: Uuid,
        intent: Intent,
        receipt: Option<Uuid>,
        git_hash: Option<&str>,
    ) -> Result<Job, String> {
        self.enqueue_confirmed(
            id,
            intent,
            SavedRequest::Identity {
                receipt,
                git_hash: git_hash.map(str::to_owned),
            },
        )
    }

    pub fn enqueue_saved_snapshot(
        &self,
        id: Uuid,
        intent: Intent,
        snapshot: &str,
    ) -> Result<Job, String> {
        let token = Uuid::parse_str(snapshot).map_err(|_| "提交快照无效")?;
        self.enqueue_confirmed(id, intent, SavedRequest::Snapshot { token })
    }

    fn enqueue_confirmed(
        &self,
        id: Uuid,
        intent: Intent,
        saved: SavedRequest,
    ) -> Result<Job, String> {
        if let Some(existing) = self.locked(|| self.read_record(id))? {
            return self.confirm_existing(existing, &intent, &saved);
        }
        let (package, preparation) = self.freeze_saved(id, &intent, &saved)?;
        self.enqueue_record(
            id,
            intent,
            Some(&encode(&package)?),
            Some((preparation, saved)),
        )
    }

    fn freeze_saved(
        &self,
        id: Uuid,
        intent: &Intent,
        saved: &SavedRequest,
    ) -> Result<(FrozenPackage, PreparationInput), String> {
        let _session = current_session(&self.home, &self.session)?;
        let snapshot_hash;
        let (receipt, git_hash) = match saved {
            SavedRequest::Identity { receipt, git_hash } => (*receipt, git_hash.as_deref()),
            SavedRequest::Snapshot { token } => {
                snapshot_hash = frozen_version::outbox_snapshot_hash(
                    &self.session,
                    intent,
                    &token.to_string(),
                )?;
                (None, Some(snapshot_hash.as_str()))
            }
        };
        frozen_version::saved_for_outbox(&self.home, &self.session, intent, receipt, git_hash, id)
    }

    fn confirm_existing(
        &self,
        existing: Record,
        intent: &Intent,
        request: &SavedRequest,
    ) -> Result<Job, String> {
        if existing.job.intent != *intent || existing.saved_request.as_ref() != Some(request) {
            return Err("本机操作编号已用于不同请求".into());
        }
        Ok(existing.job)
    }

    fn enqueue_input(&self, id: Uuid, intent: Intent, input: Option<&[u8]>) -> Result<Job, String> {
        self.enqueue_record(id, intent, input, None)
    }

    fn enqueue_record(
        &self,
        id: Uuid,
        intent: Intent,
        input: Option<&[u8]>,
        preparation: Option<(PreparationInput, SavedRequest)>,
    ) -> Result<Job, String> {
        let digest = input.map(sha256);
        self.locked(|| {
            if let Some(record) = self.read_record(id)? {
                if let Some((_, request)) = preparation.as_ref() {
                    return self.confirm_existing(record, &intent, request);
                }
                if record.job.intent != intent
                    || record.input_sha256 != digest
                    || record.saved_request.is_some()
                {
                    return Err("本机操作编号已用于不同请求".into());
                }
                if record.job.phase.keeps_input() {
                    self.load_input(&record)?;
                }
                return Ok(record.job);
            }
            if let Some(dependency) = intent.dependency() {
                if !self.read_record(dependency)?.is_some_and(|record| {
                    matches!(record.job.intent, Intent::PrepareVersion { .. })
                }) {
                    return Err("缺少已保存的版本准备任务".into());
                }
            }
            let sequence = self
                .last_sequence()?
                .checked_add(1)
                .ok_or("本机操作队列序号已耗尽")?;
            let (preparation, saved_request) = preparation.unzip();
            let draft = intent
                .avatar()
                .is_some_and(|(_, revision)| revision.is_none());
            let avatar_source_proof = match intent.avatar() {
                Some((
                    AvatarTarget::Local {
                        skill_id,
                        avatar_local_id,
                    },
                    revision,
                )) => {
                    if revision.is_some() || !matches!(intent, Intent::SetAvatar { .. }) {
                        return Err("本机头像草稿请求无效".into());
                    }
                    Some(
                        crate::avatar_draft::proof(
                            &self.home,
                            &self.session,
                            skill_id,
                            *avatar_local_id,
                            true,
                        )?
                        .0,
                    )
                }
                _ => None,
            };
            let record = Record {
                format: FORMAT,
                scope: self.scope.clone(),
                job: Job {
                    client_operation_id: id,
                    intent,
                    bound_avatar_target: None,
                    receipt: None,
                    phase: if draft {
                        Phase::NeedsAttention
                    } else {
                        Phase::Pending
                    },
                    attempts: 0,
                    next_attempt_at_ms: 0,
                    sequence,
                    created_at_ms: now_ms()?,
                    first_dispatch_at_ms: None,
                    dispatch_revision: None,
                    retryable: false,
                    attention_reason: if avatar_source_proof.is_some() {
                        Some(AttentionReason::AvatarBindingRequired)
                    } else {
                        draft.then_some(AttentionReason::SelectionRevisionRequired)
                    },
                },
                input_sha256: digest,
                avatar_source_proof,
                consecutive_failures: 0,
                lease: None,
                preparation,
                checkpoint: None,
                retry_from: None,
                saved_request,
                personal_batch_scope: None,
            };
            self.persist_input(record.input_sha256.as_deref(), input, MAX_RECORD_BYTES)?;
            self.write_record(&record)?;
            Ok(record.job)
        })
    }

    fn last_sequence(&self) -> Result<u64, String> {
        Ok(self
            .readable_records()?
            .iter()
            .map(|record| record.job.sequence)
            .max()
            .unwrap_or_default())
    }

    fn persist_input(
        &self,
        digest: Option<&str>,
        input: Option<&[u8]>,
        record_bytes: u64,
    ) -> Result<(), String> {
        let mut added_bytes = 0;
        let mut new_input = None;
        if let (Some(digest), Some(bytes)) = (digest, input) {
            if bytes.len() as u64 > MAX_INPUT_BYTES {
                return Err("操作快照超过本机大小限制".into());
            }
            let path = self.blob_path(digest);
            if let Some(stored) = read_file(&path, MAX_INPUT_BYTES)? {
                if sha256(&stored) != digest {
                    return Err(CORRUPT.into());
                }
            } else {
                added_bytes = bytes.len() as u64;
                new_input = Some((path, bytes));
            }
        }
        let needed = added_bytes + record_bytes + FREE_SPACE_RESERVE;
        let fits = || -> Result<bool, String> {
            Ok((added_bytes == 0
                || self.cache_usage()?.saturating_add(added_bytes) <= self.cache_bytes)
                && crate::workspace_migration::available_bytes(&self.root)? >= needed)
        };
        if !fits()? {
            // Keep the input we're referencing if it is already on disk.
            self.collect_inputs(digest)?;
            if !fits()? {
                return Err("本机操作缓存或磁盘空间不足，未接受此任务".into());
            }
        }
        if let Some((path, bytes)) = new_input {
            write_file(&path, bytes)?;
        }
        // Also sync reused input after an interrupted publish, before making
        // a new durable reference visible.
        runtime_env::sync_directory(&self.blobs())
    }

    pub fn jobs(&self) -> Result<Vec<Job>, String> {
        Ok(self.scan_jobs()?.jobs)
    }

    /// Execution can continue for unrelated jobs while a damaged record is
    /// reported for repair. Garbage collection still requires a complete scan.
    pub fn scan_jobs(&self) -> Result<JobScan, String> {
        self.locked(|| {
            let mut jobs = Vec::new();
            let mut unreadable_operation_ids = Vec::new();
            for id in self.record_ids()? {
                match self.read_record(id) {
                    Ok(Some(record)) => jobs.push(record.job),
                    Ok(None) => {}
                    Err(_) => unreadable_operation_ids.push(id),
                }
            }
            Ok(JobScan {
                jobs,
                unreadable_operation_ids,
            })
        })
    }

    pub(crate) fn job_phase(&self, id: Uuid) -> Result<Option<Phase>, String> {
        self.locked(|| Ok(self.read_record(id)?.map(|record| record.job.phase)))
    }

    /// Read a recoverable selection or snapshot for the active account.
    pub fn retained_input(&self, id: Uuid) -> Result<Option<Input>, String> {
        self.locked(|| {
            let record = self.required_record(id)?;
            if record.job.phase.keeps_input() {
                self.load_input(&record)
            } else {
                Ok(None)
            }
        })
    }

    pub fn retained_avatar(&self, id: Uuid) -> Result<Option<Vec<u8>>, String> {
        self.locked(|| {
            let record = self.required_record(id)?;
            if !matches!(record.job.intent, Intent::SetAvatar { .. })
                || !record.job.phase.keeps_input()
                || (record.avatar_source_proof.is_some()
                    && self.avatar_draft_profile(&record).is_none())
            {
                return Ok(None);
            }
            match self.load_input(&record)? {
                Some(Input::Avatar(bytes)) => Ok(Some(bytes)),
                _ => Err(CORRUPT.into()),
            }
        })
    }

    pub fn claim(&self, id: Uuid) -> Result<Option<Claim>, String> {
        self.locked(|| {
            let now = now_ms()?;
            let mut record = self.required_record(id)?;
            if record.job.next_attempt_at_ms > now
                || record
                    .lease
                    .as_ref()
                    .is_some_and(|lease| lease.expires_at_ms > now)
            {
                return Ok(None);
            }
            let action = match record.job.phase {
                Phase::Pending => Action::Dispatch,
                Phase::Verify => Action::Verify,
                Phase::Project => Action::Project,
                _ => return Ok(None),
            };
            if action == Action::Dispatch && !self.order_avatar(&mut record)? {
                return Ok(None);
            }
            if action == Action::Dispatch && record.job.first_dispatch_at_ms.is_none() {
                if let Some(target) = &record.job.bound_avatar_target {
                    let Some(_source) = self.draft_source_lock(&record)? else {
                        return Ok(None);
                    };
                    let profile = self.avatar_draft_profile(&record);
                    let binding = profile
                        .as_ref()
                        .map(|profile| self.current_avatar_binding(&record, profile))
                        .transpose()?
                        .flatten();
                    if binding
                        .as_ref()
                        .is_none_or(|binding| !binding.matches(target))
                    {
                        record.job.bound_avatar_target = None;
                        record.job.dispatch_revision = None;
                        record.job.phase = Phase::NeedsAttention;
                        record.job.attention_reason = Some(if profile.is_some() {
                            AttentionReason::AvatarBindingRequired
                        } else {
                            AttentionReason::InputUnavailable
                        });
                        self.write_record(&record)?;
                        return Ok(None);
                    }
                }
            }
            let dependency_receipt = if let Some(dependency) = record.job.intent.dependency() {
                let dependency = match self.required_record(dependency) {
                    Ok(dependency) => dependency,
                    Err(_) if action == Action::Dispatch => {
                        record.job.phase = Phase::NeedsAttention;
                        record.job.attention_reason = Some(AttentionReason::DependencyUnavailable);
                        self.write_record(&record)?;
                        return Ok(None);
                    }
                    Err(error) => return Err(error),
                };
                match dependency.job.phase {
                    _ if dependency.job.receipt.is_some() => dependency.job.receipt,
                    Phase::Cancelled | Phase::NeedsAttention
                        if action == Action::Dispatch && !dependency.job.retryable =>
                    {
                        record.job.phase = Phase::NeedsAttention;
                        record.job.attention_reason = Some(AttentionReason::DependencyUnavailable);
                        self.write_record(&record)?;
                        return Ok(None);
                    }
                    _ if action == Action::Dispatch => return Ok(None),
                    _ => dependency.job.receipt,
                }
            } else {
                None
            };
            let input = if action == Action::Dispatch
                || matches!(record.job.intent, Intent::PrepareVersion { .. })
            {
                match self.load_input(&record) {
                    Ok(input) => input,
                    Err(_) => {
                        record.job.phase = Phase::NeedsAttention;
                        record.job.attention_reason = Some(AttentionReason::InputUnavailable);
                        self.write_record(&record)?;
                        return Ok(None);
                    }
                }
            } else {
                None
            };
            if action == Action::Dispatch {
                // Persist possible execution before returning anything the worker
                // can send. On crash, the next worker must query the receipt.
                record.job.phase = Phase::Verify;
                record.job.first_dispatch_at_ms.get_or_insert(now);
            }
            let token = Uuid::new_v4();
            let expires_at_ms = now.saturating_add(LEASE_MS);
            record.job.attempts = record.job.attempts.saturating_add(1);
            record.lease = Some(Lease {
                token,
                action,
                expires_at_ms,
                session_generation: self.session.generation(),
            });
            self.write_record(&record)?;
            Ok(Some(Claim {
                job: record.job,
                action,
                expires_at_ms,
                input,
                dependency_receipt,
                preparation: record.preparation,
                checkpoint: record.checkpoint,
                personal_batch_scope: record.personal_batch_scope,
                token,
            }))
        })
    }

    /// The worker may refresh its lease during a long operation. Network IO
    /// must use the original session even when the lease is renewed.
    pub fn renew(&self, claim: &Claim) -> Result<u64, String> {
        self.locked(|| {
            let now = now_ms()?;
            let mut record = self.required_record(claim.job.client_operation_id)?;
            let lease = matching_lease(&mut record, claim, now, self.session.generation())?;
            let expires_at_ms = now.saturating_add(LEASE_MS);
            lease.expires_at_ms = expires_at_ms;
            self.write_record(&record)?;
            Ok(expires_at_ms)
        })
    }

    pub fn settle(&self, claim: &Claim, outcome: Outcome) -> Result<(), String> {
        self.locked(|| {
            let now = now_ms()?;
            let mut record = self.required_record(claim.job.client_operation_id)?;
            let action = matching_lease(&mut record, claim, now, self.session.generation())?.action;
            record.lease = None;
            record.job.next_attempt_at_ms = 0;
            match outcome {
                Outcome::Committed(receipt)
                    if action != Action::Project
                        && receipt.client_operation_id == record.job.client_operation_id =>
                {
                    record.job.receipt = Some(receipt);
                    record.job.phase = Phase::Project;
                    record.consecutive_failures = 0;
                }
                Outcome::Prepared(checkpoint)
                    if matches!(record.job.intent, Intent::PrepareVersion { .. })
                        && action != Action::Project
                        && record.checkpoint.is_none() =>
                {
                    record.checkpoint = Some(checkpoint);
                    record.job.phase = Phase::Verify;
                    record.consecutive_failures = 0;
                }
                Outcome::AwaitFormalVersion
                    if action == Action::Verify && record.checkpoint.is_some() =>
                {
                    record.retry_from = Some(Phase::Verify);
                    record.job.retryable = true;
                    record.job.phase = Phase::NeedsAttention;
                    record.job.attention_reason = Some(AttentionReason::FormalVersionRequired);
                }
                Outcome::CheckFormalVersion
                    if action == Action::Verify && record.checkpoint.is_some() =>
                {
                    record.checkpoint.as_mut().ok_or(CORRUPT)?.readback_only = true;
                }
                Outcome::Projected if action == Action::Project => {
                    record.job.phase = Phase::Complete
                }
                Outcome::ProjectedResult { result, conflict } if action == Action::Project => {
                    let receipt = record.job.receipt.as_mut().ok_or(CORRUPT)?;
                    receipt.result = result;
                    record.job.phase = if conflict {
                        Phase::NeedsAttention
                    } else {
                        Phase::Complete
                    };
                    record.job.attention_reason = conflict.then_some(AttentionReason::Conflict);
                }
                Outcome::Wait { retry_after } => {
                    record.job.next_attempt_at_ms = now.saturating_add(as_ms(retry_after).max(250));
                }
                Outcome::NeedsAttention => record.job.phase = Phase::NeedsAttention,
                Outcome::Retry { retry_after } => {
                    if action == Action::Dispatch {
                        record.job.phase = Phase::Pending;
                    }
                    defer(&mut record, now, retry_after);
                }
                Outcome::Uncertain { retry_after } if action == Action::Dispatch => {
                    defer(&mut record, now, retry_after);
                }
                Outcome::VerifiedRetry { retry_after } if action == Action::Verify => {
                    record.job.phase = Phase::Pending;
                    defer(&mut record, now, retry_after);
                }
                _ => return Err("本机操作状态转换无效".into()),
            }
            self.write_record(&record)
        })
    }

    /// Cancel only while execution is known not to have reached the server.
    /// Once dispatched, resolve the original receipt before changing intent.
    pub fn cancel(&self, id: Uuid) -> Result<(), String> {
        self.locked(|| {
            let mut record = self.required_record(id)?;
            match record.job.phase {
                Phase::Pending if record.job.first_dispatch_at_ms.is_none() => {
                    record.job.phase = Phase::Cancelled
                }
                Phase::Cancelled => return Ok(()),
                Phase::NeedsAttention
                    if record.job.first_dispatch_at_ms.is_none() && !record.job.retryable =>
                {
                    record.job.phase = Phase::Cancelled;
                    record.job.attention_reason = None;
                }
                _ => return Err("此操作可能已提交，需先核对结果".into()),
            }
            self.write_record(&record)
        })
    }

    pub fn retry(&self, id: Uuid) -> Result<Job, String> {
        self.locked(|| {
            let mut record = self.required_record(id)?;
            if record.job.phase != Phase::NeedsAttention {
                return Err("该操作无需重试".into());
            }
            record.job.phase = record.retry_from.take().ok_or("该操作需重新确认")?;
            record.job.retryable = false;
            record.job.attention_reason = None;
            record.consecutive_failures = 0;
            // An explicit retry never skips a server Retry-After deadline.
            self.write_record(&record)?;
            Ok(record.job)
        })
    }

    pub fn collect(&self) -> Result<u64, String> {
        self.locked(|| self.collect_inputs(None))
    }

    /// Run under the same cross-process lock as claim. Only an unsent intent
    /// can be superseded. The effective revision is fixed with its first lease.
    fn order_avatar(&self, record: &mut Record) -> Result<bool, String> {
        let Some((intent_target, selected_revision)) = record.job.intent.avatar() else {
            return Ok(true);
        };
        let target = record
            .job
            .bound_avatar_target
            .as_ref()
            .unwrap_or(intent_target);
        let Some(selected_revision) = selected_revision.or(record.job.dispatch_revision) else {
            return Ok(true);
        };
        let peers: Vec<Job> = self
            .readable_records()?
            .into_iter()
            .map(|peer| peer.job)
            .filter(|peer| {
                peer.client_operation_id != record.job.client_operation_id
                    && peer.intent.avatar().is_some_and(|(candidate, _)| {
                        candidate.same_asset(intent_target)
                            || peer
                                .bound_avatar_target
                                .as_ref()
                                .unwrap_or(candidate)
                                .same_asset(target)
                    })
            })
            .collect();
        let unsent = record.job.first_dispatch_at_ms.is_none();
        let sequence = record.job.sequence;
        if unsent
            && peers
                .iter()
                .any(|peer| peer.sequence > sequence && peer.phase != Phase::Cancelled)
        {
            record.job.phase = Phase::Cancelled;
            self.write_record(record)?;
            return Ok(false);
        }
        if peers.iter().any(|peer| {
            (peer.sequence <= sequence || unsent)
                && (peer.phase == Phase::Verify
                    || (peer.phase == Phase::Pending && peer.first_dispatch_at_ms.is_some()))
        }) {
            return Ok(false);
        }
        if matches!(record.job.intent, Intent::SelectAvatarHistory { .. }) {
            // The history list was reviewed at this revision. A predecessor's
            // receipt cannot confirm that the user reviewed a newer list.
            record.job.dispatch_revision = Some(selected_revision);
            return Ok(true);
        }
        let previous = peers
            .iter()
            .filter(|peer| peer.sequence < sequence && peer.first_dispatch_at_ms.is_some())
            .max_by_key(|peer| peer.sequence)
            .filter(|peer| {
                peer.intent.avatar() == Some((target, Some(selected_revision)))
                    || (selected_revision == 0
                        && peer
                            .bound_avatar_target
                            .as_ref()
                            .is_some_and(|bound| bound.write_key() == target.write_key()))
            })
            .and_then(|peer| peer.receipt.as_ref())
            .and_then(|receipt| {
                let result = &receipt.result["resultRef"];
                match result["outcome"].as_str() {
                    Some("applied" | "unchanged") => result["revision"].as_u64(),
                    _ => None,
                }
            });
        if unsent {
            record.job.dispatch_revision = Some(previous.unwrap_or(selected_revision));
        }
        Ok(true)
    }

    fn locked<T>(&self, operation: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        self.with_lock(!self.wait_for_lock, operation)
    }

    fn with_lock<T>(
        &self,
        nonblocking: bool,
        operation: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        let _session = current_session(&self.home, &self.session)?;
        WorkspacePaths::validate_components(&self.home, &self.root)?;
        let operations = self.workspace.join("operations");
        ensure_directory(&operations)?;
        ensure_directory(&self.root)?;
        let lock = self.root.join("queue.lock");
        regular_metadata(&lock)?;
        let _queue = crate::skill_lock::acquire_file(&lock, nonblocking)?.ok_or(BUSY)?;
        ensure_directory(&self.blobs())?;
        self.recover_share_admission()?;
        operation()
    }

    fn blobs(&self) -> PathBuf {
        self.root.join("inputs")
    }

    fn blob_path(&self, digest: &str) -> PathBuf {
        self.blobs().join(format!("{digest}.blob"))
    }

    fn record_dir(&self, id: Uuid) -> PathBuf {
        self.root.join(id.to_string())
    }

    fn read_record(&self, id: Uuid) -> Result<Option<Record>, String> {
        let directory = self.record_dir(id);
        WorkspacePaths::validate_components(&self.root, &directory)?;
        let Some(bytes) = read_file(&directory.join(RECORD_FILE), MAX_RECORD_BYTES)? else {
            return Ok(None);
        };
        let record: Record = checked_decode(&bytes)?;
        let needs_input = matches!(
            record.job.intent,
            Intent::SetAvatar { .. } | Intent::PrepareVersion { .. }
        );
        let receipt_id = record
            .job
            .receipt
            .as_ref()
            .map(|receipt| receipt.client_operation_id);
        if record.format != FORMAT
            || record.scope != self.scope
            || record.job.client_operation_id != id
            || record.input_sha256.is_some() != needs_input
            || record
                .input_sha256
                .as_deref()
                .is_some_and(|digest| !valid_digest(digest))
            || receipt_id.is_some_and(|receipt_id| receipt_id != id)
            || (matches!(record.job.phase, Phase::Project | Phase::Complete)
                && receipt_id.is_none())
            || (matches!(
                record.job.phase,
                Phase::Pending | Phase::Verify | Phase::Cancelled
            ) && receipt_id.is_some())
        {
            return Err(CORRUPT.into());
        }
        Ok(Some(record))
    }

    fn required_record(&self, id: Uuid) -> Result<Record, String> {
        self.read_record(id)?.ok_or_else(|| "本机操作不存在".into())
    }

    fn write_record(&self, record: &Record) -> Result<(), String> {
        let dir = self.record_dir(record.job.client_operation_id);
        let bytes = checked_encode(record)?;
        if bytes.len() as u64 > MAX_RECORD_BYTES {
            return Err("本机操作记录超过大小限制".into());
        }
        ensure_directory(&dir)?;
        write_file(&dir.join(RECORD_FILE), &bytes)
    }

    fn record_ids(&self) -> Result<Vec<Uuid>, String> {
        let mut ids = Vec::new();
        for entry in fs::read_dir(&self.root).map_err(|_| CORRUPT)? {
            let name = entry.map_err(|_| CORRUPT)?.file_name();
            if let Some(id) = name.to_str().and_then(|name| {
                Uuid::parse_str(name)
                    .ok()
                    .filter(|id| id.to_string() == name)
            }) {
                ids.push(id);
            }
        }
        ids.sort_unstable();
        Ok(ids)
    }

    fn records(&self) -> Result<Vec<Record>, String> {
        let mut records = Vec::new();
        for id in self.record_ids()? {
            if let Some(record) = self.read_record(id)? {
                records.push(record);
            }
        }
        Ok(records)
    }

    fn readable_records(&self) -> Result<Vec<Record>, String> {
        Ok(self
            .record_ids()?
            .into_iter()
            .filter_map(|id| self.read_record(id).ok().flatten())
            .collect())
    }

    fn load_input(&self, record: &Record) -> Result<Option<Input>, String> {
        let Some(digest) = &record.input_sha256 else {
            return Ok(None);
        };
        let maximum = if matches!(record.job.intent, Intent::SetAvatar { .. }) {
            MAX_AVATAR_BYTES as u64
        } else {
            MAX_INPUT_BYTES
        };
        let bytes = read_file(&self.blob_path(digest), maximum)?.ok_or(CORRUPT)?;
        if sha256(&bytes) != *digest {
            return Err(CORRUPT.into());
        }
        match record.job.intent {
            Intent::SetAvatar { .. } if !bytes.is_empty() => Ok(Some(Input::Avatar(bytes))),
            Intent::PrepareVersion { .. } => serde_json::from_slice(&bytes)
                .map(|package| Some(Input::Frozen(package)))
                .map_err(|_| CORRUPT.into()),
            _ => Err(CORRUPT.into()),
        }
    }

    fn cache_usage(&self) -> Result<u64, String> {
        let mut bytes = 0_u64;
        for entry in fs::read_dir(self.blobs()).map_err(|_| CORRUPT)? {
            let path = entry.map_err(|_| CORRUPT)?.path();
            if let Some(metadata) = regular_metadata(&path)? {
                bytes = bytes.saturating_add(metadata.len());
            }
        }
        Ok(bytes)
    }

    fn collect_inputs(&self, keep: Option<&str>) -> Result<u64, String> {
        // Never reclaim if any record is unreadable: it might own the last
        // reference to an input. Run under the same lock as admission.
        let records = self.records()?;
        let live: HashSet<&str> = records
            .iter()
            .filter(|record| record.job.phase.keeps_input())
            .filter_map(|record| record.input_sha256.as_deref())
            .chain(keep)
            .collect();
        let mut reclaimed = 0_u64;
        // A terminal record might have been visible after a failed directory
        // sync. Make that state durable before dropping any referenced input.
        for id in self.record_ids()? {
            let dir = self.record_dir(id);
            WorkspacePaths::validate_components(&self.root, &dir)?;
            for entry in fs::read_dir(&dir).map_err(|_| CORRUPT)? {
                let path = entry.map_err(|_| CORRUPT)?.path();
                if path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| temporary_for(name, |file| file == RECORD_FILE))
                {
                    reclaimed = reclaimed.saturating_add(remove_file(&path)?);
                }
            }
            runtime_env::sync_directory(&dir)?;
        }
        for entry in fs::read_dir(self.blobs()).map_err(|_| CORRUPT)? {
            let path = entry.map_err(|_| CORRUPT)?.path();
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            let orphan = name
                .strip_suffix(".blob")
                .is_some_and(|digest| valid_digest(digest) && !live.contains(digest));
            if orphan
                || temporary_for(name, |file| {
                    file.strip_suffix(".blob").is_some_and(valid_digest)
                })
            {
                reclaimed = reclaimed.saturating_add(remove_file(&path)?);
            }
        }
        runtime_env::sync_directory(&self.blobs())?;
        Ok(reclaimed)
    }
}

fn current_session(
    home: &Path,
    session: &RuntimeSession,
) -> Result<runtime_env::CurrentSessionLease, String> {
    runtime_env::ensure_session_stable(session)?;
    runtime_env::acquire_current_session_lease_at(home, session)?
        .ok_or_else(|| crate::spaces::STALE.into())
}

fn ensure_directory(path: &Path) -> Result<(), String> {
    WorkspacePaths::validate_components(path.parent().ok_or(CORRUPT)?, path)?;
    let parent = path.parent().ok_or(CORRUPT)?;
    match fs::symlink_metadata(parent) {
        Err(error) if error.kind() == ErrorKind::NotFound => ensure_directory(parent)?,
        Err(_) => return Err(CORRUPT.into()),
        Ok(_) => {}
    }
    runtime_env::ensure_private_directory(path)?;
    runtime_env::sync_directory(parent)
}

fn encode<T: Serialize>(value: &T) -> Result<Vec<u8>, String> {
    serde_json::to_vec(value).map_err(|_| CORRUPT.into())
}

fn checked_encode<T: Serialize>(value: &T) -> Result<Vec<u8>, String> {
    let body = encode(value)?;
    let mut bytes = sha256(&body).into_bytes();
    bytes.push(b'\n');
    bytes.extend(body);
    Ok(bytes)
}

fn checked_decode<T: serde::de::DeserializeOwned>(bytes: &[u8]) -> Result<T, String> {
    // Verify the exact persisted bytes, independent of JSON map ordering.
    let (header, body) = bytes.split_at_checked(65).ok_or(CORRUPT)?;
    if header[64] != b'\n' || &header[..64] != sha256(body).as_bytes() {
        return Err(CORRUPT.into());
    }
    serde_json::from_slice(body).map_err(|_| CORRUPT.into())
}

fn write_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    regular_metadata(path)?;
    runtime_env::write_private_bytes_outcome(path, bytes)
        .map_err(runtime_env::PrivateWriteError::message)
}

fn regular_metadata(path: &Path) -> Result<Option<fs::Metadata>, String> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            #[cfg(unix)]
            let private = {
                use std::os::unix::fs::MetadataExt;
                metadata.mode() & 0o077 == 0
                    && metadata.uid() == crate::platform_fs::current_uid()
                    && metadata.nlink() == 1
            };
            #[cfg(windows)]
            let private = {
                use std::os::windows::fs::MetadataExt;
                metadata.file_attributes() & 0x400 == 0
            };
            if !metadata.is_file() || !private {
                return Err(CORRUPT.into());
            }
            Ok(Some(metadata))
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(_) => Err(CORRUPT.into()),
    }
}

fn read_file(path: &Path, maximum: u64) -> Result<Option<Vec<u8>>, String> {
    regular_metadata(path)?;
    crate::cli_lifecycle::read_bounded_regular(path, maximum).map_err(|_| CORRUPT.into())
}

fn remove_file(path: &Path) -> Result<u64, String> {
    let metadata = regular_metadata(path)?.ok_or(CORRUPT)?;
    fs::remove_file(path).map_err(|_| "无法清理本机操作缓存")?;
    Ok(metadata.len())
}

fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn valid_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn temporary_for(name: &str, expected: impl FnOnce(&str) -> bool) -> bool {
    name.strip_prefix('.')
        .and_then(|name| name.strip_suffix(".tmp"))
        .and_then(|name| name.rsplit_once('.'))
        .is_some_and(|(file, id)| expected(file) && Uuid::parse_str(id).is_ok())
}

fn now_ms() -> Result<u64, String> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(as_ms)
        .map_err(|_| "本机系统时间无效".into())
}

fn as_ms(duration: Duration) -> u64 {
    duration.as_millis().try_into().unwrap_or(u64::MAX)
}

fn matching_lease<'a>(
    record: &'a mut Record,
    claim: &Claim,
    now: u64,
    session_generation: u64,
) -> Result<&'a mut Lease, String> {
    record
        .lease
        .as_mut()
        .filter(|lease| {
            lease.token == claim.token
                && lease.expires_at_ms > now
                && lease.session_generation == session_generation
        })
        .ok_or_else(|| LEASE_LOST.into())
}

fn defer(record: &mut Record, now: u64, retry_after: Duration) {
    record.consecutive_failures += 1;
    let jitter = u64::from(Uuid::new_v4().as_bytes()[0]);
    let backoff = (1000 << (record.consecutive_failures - 1)) + jitter;
    record.job.next_attempt_at_ms = now.saturating_add(backoff.max(as_ms(retry_after)));
    if record.consecutive_failures >= MAX_FAILURES {
        record.retry_from = Some(record.job.phase);
        record.job.retryable = true;
        record.job.attention_reason = Some(AttentionReason::RetryLimit);
        record.job.phase = Phase::NeedsAttention;
    }
}

#[cfg(test)]
mod tests;
