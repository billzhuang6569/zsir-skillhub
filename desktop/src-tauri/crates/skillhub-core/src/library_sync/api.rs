//! Account library endpoints (`/api/library`, `/api/cards`) behind a trait so
//! the sync engine can be tested against an in-memory server.

use super::content::ContentIdentity;
use super::profile::SyncProfile;
use crate::version_policy::{RemoteVersion, RevisionReceipt, VersionIntent};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use reqwest::{Client, Method, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::future::Future as _;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const LIBRARY_SYNC_CAPABILITY: &str = "skills.library-sync.v1";
pub(crate) const MAX_JSON_BYTES: usize = 8 * 1024 * 1024;
pub(crate) const MAX_CARD_BYTES: usize = 20 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteCard {
    pub sha256: String,
    pub size: u64,
    pub content_hash: String,
    #[serde(default)]
    pub executable_paths: Vec<String>,
}

impl RemoteCard {
    pub fn identity(&self) -> ContentIdentity {
        let mut executable_paths = self.executable_paths.clone();
        executable_paths.sort_by(|left, right| left.as_bytes().cmp(right.as_bytes()));
        ContentIdentity {
            content_hash: self.content_hash.clone(),
            executable_paths,
        }
    }
}

/// One library entry as `GET /api/library` returns it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoteEntry {
    pub source_origin: Option<String>,
    pub source_version_id: Option<String>,
    pub version_state: RemoteVersion,
    pub accepted_version_receipt: Option<RevisionReceipt>,
    pub id: String,
    pub name: String,
    pub revision: u64,
    pub deleted: bool,
    /// Deleted entries only carry a display name.
    pub profile: SyncProfile,
    pub source_kind: String,
    pub source_skill_id: Option<String>,
    pub author_skill_id: Option<String>,
    pub migration_key: Option<String>,
    pub card: Option<RemoteCard>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawEntry {
    #[serde(default)]
    source_origin: Option<String>,
    #[serde(default)]
    source_version_id: Option<String>,
    #[serde(flatten)]
    version_state: RemoteVersion,
    #[serde(default)]
    accepted_version_receipt: Option<RevisionReceipt>,
    id: String,
    name: String,
    revision: u64,
    #[serde(default)]
    deleted_at: Option<Value>,
    #[serde(default)]
    display_name: Option<String>,
    #[serde(default)]
    profile: Option<SyncProfile>,
    #[serde(default)]
    source_kind: Option<String>,
    #[serde(default)]
    source_skill_id: Option<String>,
    #[serde(default)]
    author_skill_id: Option<String>,
    #[serde(default)]
    migration_key: Option<String>,
    #[serde(default)]
    card: Option<RemoteCard>,
}

impl From<RawEntry> for RemoteEntry {
    fn from(raw: RawEntry) -> Self {
        let deleted = raw
            .deleted_at
            .as_ref()
            .is_some_and(|value| !value.is_null());
        let profile = raw.profile.unwrap_or_else(|| SyncProfile {
            display_name: raw.display_name.clone().unwrap_or_else(|| raw.name.clone()),
            ..SyncProfile::default()
        });
        Self {
            source_origin: raw.source_origin,
            source_version_id: raw.source_version_id,
            version_state: raw.version_state,
            accepted_version_receipt: raw.accepted_version_receipt,
            id: raw.id,
            name: raw.name,
            revision: raw.revision,
            deleted,
            profile: profile.normalized(),
            source_kind: raw.source_kind.unwrap_or_else(|| "local".into()),
            source_skill_id: raw.source_skill_id,
            author_skill_id: raw.author_skill_id,
            migration_key: raw.migration_key,
            card: raw.card,
        }
    }
}

/// Decode rows independently, but never treat an incomplete read as deletion.
pub struct LibrarySnapshot {
    pub entries: Vec<RemoteEntry>,
    pub problems: Vec<(Option<String>, String)>,
    pub complete: bool,
}

pub(crate) fn decode_snapshot(value: Value) -> Result<LibrarySnapshot, ApiError> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct List {
        entries: Vec<Value>,
        #[serde(default)]
        next_cursor: Option<String>,
        #[serde(default)]
        has_more: bool,
    }
    let list: List = serde_json::from_value(value)
        .map_err(|_| ApiError::Transient("SkillHub Server 响应格式无效".into()))?;
    let mut snapshot = LibrarySnapshot {
        entries: Vec::new(),
        problems: Vec::new(),
        complete: !list.has_more && list.next_cursor.is_none(),
    };
    if !snapshot.complete {
        // The current API is unpaged. Do not guess a future server's cursor or
        // accept a partial account snapshot as the full set of live entries.
        snapshot.problems.push((
            None,
            "账号列表尚未完整加载，已保留未读取条目的本机状态".into(),
        ));
    }
    let mut ids = std::collections::BTreeSet::new();
    for row in list.entries {
        let id = row.get("id").and_then(Value::as_str).map(str::to_owned);
        let unique = id.as_ref().is_some_and(|id| ids.insert(id.clone()));
        match serde_json::from_value::<RawEntry>(row) {
            Ok(raw) if unique => snapshot.entries.push(raw.into()),
            _ => {
                snapshot.complete = false;
                snapshot
                    .problems
                    .push((id.clone(), "账号条目响应格式无效，已保留本机状态".into()));
                // Duplicate IDs must not make either conflicting row usable.
                if let Some(id) = id {
                    snapshot.entries.retain(|entry| entry.id != id);
                }
            }
        }
    }
    Ok(snapshot)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Provenance {
    pub source_kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_skill_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum EntrySource {
    Catalog {
        skill_id: String,
        version: String,
        package_sha256: String,
    },
    Card {
        card_sha256: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        provenance: Option<Provenance>,
    },
    Marketplace {
        skill_id: String,
    },
    Team {
        skill_id: String,
        team_id: String,
    },
    Authored {
        skill_id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateEntry {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version_intent: Option<VersionIntent>,
    pub id: String,
    pub name: String,
    pub profile: SyncProfile,
    pub source: EntrySource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub migration_key: Option<String>,
    pub device: String,
    /// Whether the server advertises `skills.source-url.v1`; see [`wire_body`].
    #[serde(skip)]
    pub source_url_synced: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateEntry {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version_intent: Option<VersionIntent>,
    pub base_revision: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile: Option<SyncProfile>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<EntrySource>,
    pub device: String,
    /// Whether the server advertises `skills.source-url.v1`; see [`wire_body`].
    #[serde(skip)]
    pub source_url_synced: bool,
    /// The account entry has a source this update deliberately removes: send
    /// an explicit `null`. Otherwise a `None` source is omitted ("keep").
    #[serde(skip)]
    pub clear_source_url: bool,
}

/// Request body for a create / update. A `None` source is omitted, which the
/// server reads as "keep" on update and "inherit the source version's" on
/// create; `clear_source_url` turns it into an explicit `null` (a deliberate
/// clear). An older server has a strict profile schema, so the field is
/// never sent there.
pub fn wire_body<T: Serialize>(
    request: &T,
    source_url_synced: bool,
    clear_source_url: bool,
) -> Result<Value, ApiError> {
    let mut body = to_value(request)?;
    if let Some(profile) = body.get_mut("profile").and_then(Value::as_object_mut) {
        if !source_url_synced {
            profile.remove("sourceUrl");
        } else if clear_source_url {
            profile.entry("sourceUrl").or_insert(Value::Null);
        }
    }
    Ok(body)
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnSkill {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub display_name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub source_url: Option<String>,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub labels: Vec<String>,
    #[serde(default)]
    pub trigger_scenarios: Vec<String>,
    #[serde(default)]
    pub compatible_agents: Vec<String>,
    #[serde(default)]
    pub env_dependencies: Vec<super::profile::SyncEnvDependency>,
}

impl OwnSkill {
    pub fn profile(&self) -> SyncProfile {
        SyncProfile {
            display_name: self
                .display_name
                .clone()
                .unwrap_or_else(|| self.name.clone()),
            description: self.description.clone(),
            source_url: self.source_url.clone(),
            category: self.category.clone(),
            labels: self.labels.clone(),
            trigger_scenarios: self.trigger_scenarios.clone(),
            compatible_agents: self.compatible_agents.clone(),
            env_dependencies: self.env_dependencies.clone(),
        }
        .normalized()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorAssetSkill {
    pub id: String,
    pub name: String,
    pub current_version: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthorAsset {
    pub skill: AuthorAssetSkill,
    pub entry: RemoteEntry,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FormalVersion {
    pub id: String,
    pub version: String,
    pub package_sha256: Option<String>,
    #[serde(default)]
    pub aliases: Vec<String>,
    pub version_mapping_digest: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptHistory {
    pub entry_id: String,
    pub entry_revision: u64,
    pub version_policy: u8,
    pub version_high_water: i32,
    pub version_mapping_digest: Option<String>,
    pub receipts: Vec<RevisionReceipt>,
    #[serde(default)]
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApiError {
    AccountChanged,
    /// The session token is no longer valid; stop and let the APP re-login.
    Unauthorized,
    /// 409; carries the current server entry when the server returned one.
    Conflict {
        code: Option<String>,
        message: String,
        entry: Option<Box<RemoteEntry>>,
    },
    /// Other 4xx: retrying the same request cannot succeed.
    Rejected {
        status: u16,
        message: String,
        code: Option<String>,
    },
    /// Network, timeout or 5xx: retry on a later pass.
    Transient(String),
}

impl ApiError {
    pub fn message(&self) -> String {
        match self {
            Self::AccountChanged => super::SyncError::AccountChanged.message(),
            Self::Unauthorized => "登录已失效，请重新登录".into(),
            Self::Conflict { message, code, .. } => code
                .as_ref()
                .map(|code| format!("{code}: {message}"))
                .unwrap_or_else(|| message.clone()),
            Self::Rejected {
                status,
                message,
                code,
            } => code
                .as_ref()
                .map(|code| format!("{code}: {}", describe_rejection(*status, message)))
                .unwrap_or_else(|| describe_rejection(*status, message)),
            Self::Transient(message) => message.clone(),
        }
    }
}

pub(crate) fn describe_rejection(status: u16, message: &str) -> String {
    match status {
        413 => "账号的 Skill 存储空间不足".into(),
        403 => format!("没有权限：{message}"),
        429 => "请求过于频繁，稍后会自动重试".into(),
        _ => message.to_string(),
    }
}

#[allow(async_fn_in_trait)]
pub trait LibraryApi {
    async fn verify_author(&self, skill_id: &str, user_id: &str) -> Result<(), ApiError>;
    async fn catalog_install(&self) -> Result<bool, ApiError> {
        Ok(false)
    }
    async fn formal_card(
        &self,
        _skill_id: &str,
        _version_id: &str,
    ) -> Result<Option<RemoteCard>, ApiError> {
        Ok(None)
    }
    async fn receipts(&self, _id: &str) -> Result<Option<ReceiptHistory>, ApiError> {
        Ok(None)
    }
    async fn capabilities(&self) -> Result<Vec<String>, ApiError>;
    async fn list(&self) -> Result<Vec<RemoteEntry>, ApiError>;
    async fn lookup_entry(&self, id: &str) -> Result<Option<RemoteEntry>, ApiError> {
        // Library v1 offers the account list but no single-entry GET.
        let mut matches = self
            .list()
            .await?
            .into_iter()
            .filter(|entry| entry.id == id);
        let entry = matches.next();
        if matches.next().is_some() {
            return Err(ApiError::Transient("账号条目标识有歧义".into()));
        }
        Ok(entry)
    }
    async fn prepare_personal_share_asset(
        &self,
        _id: &str,
        _body: &Value,
    ) -> Result<AuthorAsset, ApiError> {
        Err(ApiError::Rejected {
            status: 409,
            code: None,
            message: "Server 不支持准备个人库共享".into(),
        })
    }
    async fn list_snapshot(&self) -> Result<LibrarySnapshot, ApiError> {
        Ok(LibrarySnapshot {
            entries: self.list().await?,
            problems: Vec::new(),
            complete: true,
        })
    }
    async fn upload_card(&self, package: &[u8]) -> Result<RemoteCard, ApiError>;
    async fn download_card(&self, sha256: &str) -> Result<Vec<u8>, ApiError>;
    async fn download_card_progress(
        &self,
        sha256: &str,
        progress: &dyn Fn(u64, Option<u64>),
    ) -> Result<Vec<u8>, ApiError> {
        let bytes = self.download_card(sha256).await?;
        progress(bytes.len() as u64, Some(bytes.len() as u64));
        Ok(bytes)
    }
    /// `None` when the account holds no grant for this card.
    async fn card_meta(&self, sha256: &str) -> Result<Option<RemoteCard>, ApiError>;
    async fn create_entry(&self, request: &CreateEntry) -> Result<RemoteEntry, ApiError>;
    async fn update_entry(&self, id: &str, request: &UpdateEntry) -> Result<RemoteEntry, ApiError>;
    async fn delete_entry(
        &self,
        id: &str,
        base_revision: u64,
        device: &str,
    ) -> Result<RemoteEntry, ApiError>;
    async fn restore_entry(
        &self,
        id: &str,
        base_revision: u64,
        device: &str,
    ) -> Result<RemoteEntry, ApiError>;
    async fn author_asset(
        &self,
        id: &str,
        inherit_from: Option<&str>,
    ) -> Result<AuthorAsset, ApiError>;
    async fn author_asset_at_revision(
        &self,
        id: &str,
        revision: u64,
        inherit_from: Option<&str>,
    ) -> Result<AuthorAsset, ApiError>;
    async fn own_skills(&self) -> Result<Vec<OwnSkill>, ApiError>;
}

/// Share one upload of the same immutable ZIP across the sync engine and
/// foreground operations, including CLI processes. The server grant doubles
/// as readback after an upload reply was lost.
pub(super) async fn upload_saved_card(
    api: &impl LibraryApi,
    guard: &impl super::engine::AccountGuard,
    data_root: &std::path::Path,
    package: &[u8],
) -> Result<RemoteCard, ApiError> {
    let sha = format!("{:x}", Sha256::digest(package));
    let key = format!("{:x}", Sha256::digest(format!("{}:{sha}", guard.user_id())));
    let _upload = crate::skill_lock::lock_skill_dir_at(data_root, &format!("upload-{key}"))
        .map_err(ApiError::Transient)?;
    let card = match api.card_meta(&sha).await? {
        Some(card) => card,
        None => {
            drop(guard.hold().map_err(|error| match error {
                super::SyncError::AccountChanged => ApiError::AccountChanged,
                other => ApiError::Transient(other.message()),
            })?);
            api.upload_card(package).await?
        }
    };
    if card.sha256 != sha || card.size != package.len() as u64 {
        return Err(ApiError::Transient("已保存的内容包校验失败".into()));
    }
    Ok(card)
}

pub fn device_label() -> String {
    if cfg!(windows) {
        "Windows".into()
    } else if cfg!(target_os = "macos") {
        "macOS".into()
    } else {
        "Desktop".into()
    }
}

pub(crate) fn is_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

pub(crate) fn is_resource_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

/// HTTPS client for the configured SkillHub Server, authenticated with the
/// APP session token captured when the sync run started.
pub struct HttpLibraryApi {
    client: Client,
    origin: Url,
    token: String,
    session: Option<crate::runtime_env::RuntimeSession>,
    dispatch_root: Option<PathBuf>,
}

impl Drop for HttpLibraryApi {
    fn drop(&mut self) {
        use zeroize::Zeroize as _;
        self.token.zeroize();
    }
}

pub struct Response {
    status: StatusCode,
    headers: reqwest::header::HeaderMap,
    body: Vec<u8>,
}

impl HttpLibraryApi {
    pub async fn verify_account(&self, user: &str) -> Result<(), String> {
        let response: Value = self
            .json(Method::GET, "api/auth/me", None)
            .await
            .map_err(|_| "Sign in to verify the cloud copy")?;
        if response
            .get("id")
            .or_else(|| response.get("user").and_then(|user| user.get("id")))
            .and_then(Value::as_str)
            != Some(user)
        {
            return Err("Saved account identity could not be verified".into());
        }
        Ok(())
    }
    pub async fn formal_version_by_label(
        &self,
        skill_id: &str,
        label: &str,
    ) -> Result<FormalVersion, ApiError> {
        let versions: Vec<FormalVersion> = self
            .json(
                Method::GET,
                &format!("api/skills/{skill_id}/versions"),
                None,
            )
            .await?;
        let mut matching = versions.into_iter().filter(|v| v.version == label);
        let first = matching
            .next()
            .ok_or_else(|| ApiError::Transient("作者资产当前版本不存在".into()))?;
        if matching.next().is_some() {
            return Err(ApiError::Transient("作者版本身份有歧义".into()));
        }
        Ok(first)
    }
    pub async fn formal_version(
        &self,
        skill_id: &str,
        version_id: &str,
    ) -> Result<FormalVersion, ApiError> {
        let versions: Vec<FormalVersion> = self
            .json(
                Method::GET,
                &format!("api/skills/{skill_id}/versions"),
                None,
            )
            .await?;
        versions
            .into_iter()
            .find(|version| version.id == version_id)
            .ok_or_else(|| ApiError::Transient("正式版本不存在或没有权限".into()))
    }
    pub fn new(session: &crate::runtime_env::RuntimeSession) -> Result<Self, String> {
        let origin = session.server_origin()?;
        let token = session.auth_token().ok_or("请先登录 SkillHub 后再同步")?;
        let client = crate::net::client_builder(&origin)?
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(90))
            .user_agent(concat!(
                "Yitan-SkillHub/",
                env!("CARGO_PKG_VERSION"),
                " library-sync"
            ))
            .build()
            .map_err(|_| "无法初始化 SkillHub Server 连接".to_string())?;
        Ok(Self {
            client,
            origin,
            token: token.to_string(),
            session: Some(session.clone()),
            dispatch_root: None,
        })
    }

    pub(crate) fn for_targeted(
        session: &crate::runtime_env::RuntimeSession,
        root: &Path,
    ) -> Result<Self, String> {
        let mut api = Self::new(session)?;
        api.dispatch_root = Some(root.to_owned());
        Ok(api)
    }

    fn dispatch_lease(&self) -> Result<Option<crate::runtime_env::CurrentSessionLease>, ApiError> {
        let Some((root, session)) = self.dispatch_root.as_ref().zip(self.session.as_ref()) else {
            return Ok(None);
        };
        crate::runtime_env::acquire_current_session_lease_at(root, session)
            .map_err(ApiError::Transient)?
            .map(Some)
            .ok_or(ApiError::AccountChanged)
    }

    fn url(&self, path: &str) -> Url {
        let (path, query) = path
            .split_once('?')
            .map_or((path, None), |(path, query)| (path, Some(query)));
        let mut url = self.origin.clone();
        let base = url.path().trim_end_matches('/').to_string();
        url.set_path(&format!("{base}/{path}"));
        url.set_query(query);
        url
    }

    async fn receipt_snapshot(&self, id: &str) -> Result<ReceiptHistory, ApiError> {
        let path = format!("{}/receipts", entry_path(id)?);
        let mut cursor: Option<String> = None;
        let mut cursors = std::collections::BTreeSet::new();
        let mut receipt_ids = std::collections::BTreeSet::new();
        let mut history: Option<ReceiptHistory> = None;
        let mut pages = 0;
        loop {
            let mut url = self.url(&path);
            url.query_pairs_mut().append_pair("limit", "500");
            if let Some(cursor) = &cursor {
                url.query_pairs_mut().append_pair("cursor", cursor);
            }
            let paged_path = format!("{path}?{}", url.query().unwrap_or_default());
            let page: ReceiptHistory = match self.json(Method::GET, &paged_path, None).await {
                // Strict older selfhost servers may reject the new query.
                Err(ApiError::Rejected {
                    status: 400 | 422, ..
                }) if history.is_none() => self.json(Method::GET, &path, None).await?,
                result => result?,
            };
            pages += 1;
            // Each HTTP response is already bounded by MAX_JSON_BYTES. Bound
            // the aggregate by the server's maximum quota, not one page's bytes.
            if pages > 1000
                || receipt_ids.len().saturating_add(page.receipts.len()) > 100_000
                || page.entry_id != id
                || page
                    .receipts
                    .iter()
                    .any(|receipt| !receipt_ids.insert(receipt.receipt_id.clone()))
            {
                return Err(ApiError::Transient("版本历史完整性异常，稍后刷新".into()));
            }
            if let Some(previous) = &history {
                if previous.entry_revision != page.entry_revision
                    || previous.version_policy != page.version_policy
                    || previous.version_high_water != page.version_high_water
                    || previous.version_mapping_digest != page.version_mapping_digest
                {
                    return Err(ApiError::Conflict {
                        code: Some("RECEIPT_SNAPSHOT_CHANGED".into()),
                        message: "版本历史在读取期间变化，稍后刷新".into(),
                        entry: None,
                    });
                }
            }
            cursor = page.next_cursor.clone();
            if cursor
                .as_ref()
                .is_some_and(|cursor| cursor.is_empty() || !cursors.insert(cursor.clone()))
                || (cursor.is_some() && page.receipts.is_empty())
            {
                return Err(ApiError::Transient("版本历史分页游标无效".into()));
            }
            if let Some(history) = &mut history {
                history.receipts.extend(page.receipts);
                history.next_cursor = cursor.clone();
            } else {
                history = Some(page);
            }
            if cursor.is_none() {
                return history.ok_or_else(|| ApiError::Transient("版本历史缺失".into()));
            }
        }
    }

    pub async fn author_version_identity(
        &self,
        skill_id: &str,
        version: &str,
    ) -> Result<ContentIdentity, ApiError> {
        uuid::Uuid::parse_str(skill_id).map_err(|_| ApiError::Rejected {
            code: None,
            status: 400,
            message: "作者资产标识无效".into(),
        })?;
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct VersionPackage {
            version: String,
            package_sha256: Option<String>,
        }
        let versions: Vec<VersionPackage> = self
            .json(
                Method::GET,
                &format!("api/skills/{skill_id}/versions"),
                None,
            )
            .await?;
        let sha = versions
            .iter()
            .find(|item| item.version == version)
            .and_then(|item| item.package_sha256.as_deref())
            .ok_or_else(|| ApiError::Rejected {
                code: None,
                status: 409,
                message: "当前作者版本缺少可核验的内容包，请先在详情发布版本".into(),
            })?;
        self.card_meta(sha)
            .await?
            .map(|card| card.identity())
            .ok_or_else(|| ApiError::Rejected {
                code: None,
                status: 409,
                message: "当前作者版本内容暂不能核验，请稍后重试".into(),
            })
    }

    pub async fn author_share_state(
        &self,
        skill_id: &str,
        user_id: &str,
    ) -> Result<(String, Vec<String>), ApiError> {
        uuid::Uuid::parse_str(skill_id).map_err(|_| ApiError::Rejected {
            code: None,
            status: 400,
            message: "作者资产标识无效".into(),
        })?;
        #[derive(Deserialize)]
        struct Version {
            version: String,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Detail {
            author_id: String,
            current_version: String,
            versions: Vec<Version>,
        }
        let detail: Detail = self
            .json(Method::GET, &format!("api/skills/{skill_id}"), None)
            .await?;
        if detail.author_id != user_id {
            return Err(ApiError::Rejected {
                code: None,
                status: 403,
                message: "当前账号不拥有作者权限".into(),
            });
        }
        Ok((
            detail.current_version,
            detail
                .versions
                .into_iter()
                .map(|version| version.version)
                .collect(),
        ))
    }

    async fn prepare_author_asset(
        &self,
        id: &str,
        revision: Option<u64>,
        inherit_from: Option<&str>,
    ) -> Result<AuthorAsset, ApiError> {
        #[derive(Deserialize)]
        struct Raw {
            skill: AuthorAssetSkill,
            entry: RawEntry,
        }
        let mut body = serde_json::json!({ "device": device_label() });
        if let Some(revision) = revision {
            body["baseRevision"] = revision.into();
        }
        if let Some(source) = inherit_from {
            if self
                .capabilities()
                .await?
                .iter()
                .any(|c| c == "library.author-asset-inherit.v1")
            {
                body["inheritFrom"] = serde_json::json!({ "serverSkillId": source });
            }
        }
        let raw: Raw = self
            .json(
                Method::POST,
                &format!("{}/author-asset", entry_path(id)?),
                Some(&body),
            )
            .await?;
        Ok(AuthorAsset {
            skill: raw.skill,
            entry: raw.entry.into(),
        })
    }

    async fn send(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        limit: usize,
    ) -> Result<Response, ApiError> {
        self.send_progress(method, path, body, limit, None).await
    }

    async fn send_progress(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
        limit: usize,
        progress: Option<&dyn Fn(u64, Option<u64>)>,
    ) -> Result<Response, ApiError> {
        if path != "health" {
            if let Some(session) = &self.session {
                crate::spaces::verify_remote_identity(session)
                    .await
                    .map_err(ApiError::Transient)?;
            }
        }
        let url = self.url(path);
        let mut request = self
            .client
            .request(method, url.clone())
            .header(reqwest::header::CACHE_CONTROL, "no-store");
        if path != "health" {
            request = request.bearer_auth(&self.token);
        }
        if let Some(body) = body {
            request = request.json(body);
        }
        // Selfhost health can wait on I/O. Recheck the captured identity
        // after that wait, before starting any authenticated request.
        let authenticated = path != "health";
        let mut dispatch = if authenticated {
            self.dispatch_lease()?
        } else {
            None
        };
        let mut pending = std::pin::pin!(request.send());
        let result = std::future::poll_fn(|cx| {
            let result = pending.as_mut().poll(cx);
            // Dispatch is serialized with session changes. The already
            // dispatched request never holds the lease while waiting for I/O.
            drop(dispatch.take());
            result
        })
        .await;
        if authenticated {
            drop(self.dispatch_lease()?);
        }
        let mut response = result
            .map_err(|error| ApiError::Transient(format!("无法连接 SkillHub Server: {error}")))?;
        if response.url() != &url {
            return Err(ApiError::Transient("SkillHub Server 响应地址异常".into()));
        }
        let status = response.status();
        let headers = response.headers().clone();
        let total = response.content_length();
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|error| {
            ApiError::Transient(format!("读取 SkillHub Server 响应失败: {error}"))
        })? {
            if body.len() + chunk.len() > limit {
                return Err(ApiError::Transient("SkillHub Server 响应过大".into()));
            }
            body.extend_from_slice(&chunk);
            if status.is_success() {
                if let Some(progress) = progress {
                    progress(body.len() as u64, total);
                }
            }
        }
        if authenticated {
            drop(self.dispatch_lease()?);
        }
        Ok(Response {
            status,
            headers,
            body,
        })
    }

    fn error_for(response: &Response) -> ApiError {
        let parsed: Option<Value> = serde_json::from_slice(&response.body).ok();
        let code = parsed
            .as_ref()
            .and_then(|v| v.get("code"))
            .and_then(Value::as_str)
            .map(str::to_string);
        let message = parsed
            .as_ref()
            .and_then(|value| value.get("error").or_else(|| value.get("message")))
            .and_then(Value::as_str)
            .unwrap_or("SkillHub Server 拒绝了请求")
            .chars()
            .take(300)
            .collect::<String>();
        match response.status.as_u16() {
            401 => ApiError::Unauthorized,
            409 => ApiError::Conflict {
                code,
                message,
                entry: parsed
                    .as_ref()
                    .and_then(|value| value.get("entry"))
                    .and_then(|entry| serde_json::from_value::<RawEntry>(entry.clone()).ok())
                    .map(RemoteEntry::from)
                    .map(Box::new),
            },
            429 => ApiError::Transient(describe_rejection(429, &message)),
            status @ 400..=499 => ApiError::Rejected {
                code,
                status,
                message,
            },
            status => ApiError::Transient(format!("SkillHub Server 暂时不可用（{status}）")),
        }
    }

    pub(crate) async fn json<T: for<'de> Deserialize<'de>>(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<T, ApiError> {
        let response = self.send(method, path, body, MAX_JSON_BYTES).await?;
        if !response.status.is_success() {
            return Err(Self::error_for(&response));
        }
        serde_json::from_slice(&response.body)
            .map_err(|_| ApiError::Transient("SkillHub Server 响应格式无效".into()))
    }

    async fn entry(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<RemoteEntry, ApiError> {
        self.json::<RawEntry>(method, path, body)
            .await
            .map(RemoteEntry::from)
    }
}

pub(crate) fn entry_path(id: &str) -> Result<String, ApiError> {
    if !is_resource_id(id) {
        return Err(ApiError::Rejected {
            code: None,
            status: 400,
            message: "条目标识无效".into(),
        });
    }
    Ok(format!("api/library/{id}"))
}

pub(crate) fn card_path(sha256: &str) -> Result<String, ApiError> {
    if !is_sha256(sha256) {
        return Err(ApiError::Rejected {
            code: None,
            status: 400,
            message: "名片标识无效".into(),
        });
    }
    Ok(format!("api/cards/{sha256}"))
}

pub(crate) fn to_value<T: Serialize>(value: &T) -> Result<Value, ApiError> {
    serde_json::to_value(value).map_err(|error| ApiError::Rejected {
        code: None,
        status: 400,
        message: error.to_string(),
    })
}

impl LibraryApi for HttpLibraryApi {
    async fn verify_author(&self, skill_id: &str, user_id: &str) -> Result<(), ApiError> {
        self.author_share_state(skill_id, user_id).await.map(|_| ())
    }
    async fn prepare_personal_share_asset(
        &self,
        id: &str,
        body: &Value,
    ) -> Result<AuthorAsset, ApiError> {
        #[derive(Deserialize)]
        struct Raw {
            skill: AuthorAssetSkill,
            entry: RawEntry,
        }
        let raw: Raw = self
            .json(
                Method::POST,
                &format!("{}/author-asset", entry_path(id)?),
                Some(body),
            )
            .await?;
        Ok(AuthorAsset {
            skill: raw.skill,
            entry: raw.entry.into(),
        })
    }

    async fn catalog_install(&self) -> Result<bool, ApiError> {
        if self
            .session
            .as_ref()
            .is_none_or(|s| s.deployment().profile() != "selfhost")
        {
            return Ok(false);
        }
        let info: Value = self.json(Method::GET, "health", None).await?;
        Ok(info["features"]["catalogInstall"].as_bool() == Some(true))
    }
    async fn formal_card(
        &self,
        skill_id: &str,
        version_id: &str,
    ) -> Result<Option<RemoteCard>, ApiError> {
        let version = match self.formal_version(skill_id, version_id).await {
            Ok(version) => version,
            Err(ApiError::Rejected { .. }) => return Ok(None),
            Err(error) => return Err(error),
        };
        let Some(package) = version.package_sha256 else {
            return Ok(None);
        };
        self.card_meta(&package).await
    }
    async fn receipts(&self, id: &str) -> Result<Option<ReceiptHistory>, ApiError> {
        match self.receipt_snapshot(id).await {
            Err(ApiError::Conflict {
                code: Some(code), ..
            }) if code == "RECEIPT_SNAPSHOT_CHANGED" => self.receipt_snapshot(id).await.map(Some),
            result => result.map(Some),
        }
    }
    async fn capabilities(&self) -> Result<Vec<String>, ApiError> {
        #[derive(Deserialize)]
        struct Health {
            #[serde(default)]
            capabilities: Vec<String>,
        }
        let response = self
            .send(Method::GET, "health", None, MAX_JSON_BYTES)
            .await?;
        if !response.status.is_success() {
            return Err(ApiError::Transient(format!(
                "SkillHub Server 暂时不可用（{}）",
                response.status.as_u16()
            )));
        }
        serde_json::from_slice::<Health>(&response.body)
            .map(|health| health.capabilities)
            .map_err(|_| ApiError::Transient("SkillHub Server 状态格式无效".into()))
    }

    async fn list(&self) -> Result<Vec<RemoteEntry>, ApiError> {
        let snapshot = self.list_snapshot().await?;
        if !snapshot.complete {
            return Err(ApiError::Transient("账号列表不完整，请稍后重试".into()));
        }
        Ok(snapshot.entries)
    }

    async fn list_snapshot(&self) -> Result<LibrarySnapshot, ApiError> {
        decode_snapshot(self.json(Method::GET, "api/library", None).await?)
    }

    async fn upload_card(&self, package: &[u8]) -> Result<RemoteCard, ApiError> {
        let body = serde_json::json!({
            "packageBase64": BASE64.encode(package),
            "packageSha256": format!("{:x}", Sha256::digest(package)),
        });
        let response = self
            .send(Method::POST, "api/cards", Some(&body), MAX_JSON_BYTES)
            .await?;
        if !response.status.is_success() {
            return Err(Self::error_for(&response));
        }
        serde_json::from_slice(&response.body)
            .map_err(|_| ApiError::Transient("SkillHub Server 响应格式无效".into()))
    }

    async fn download_card(&self, sha256: &str) -> Result<Vec<u8>, ApiError> {
        self.download_card_progress(sha256, &|_, _| {}).await
    }

    async fn download_card_progress(
        &self,
        sha256: &str,
        progress: &dyn Fn(u64, Option<u64>),
    ) -> Result<Vec<u8>, ApiError> {
        let response = self
            .send_progress(
                Method::GET,
                &card_path(sha256)?,
                None,
                MAX_CARD_BYTES,
                Some(progress),
            )
            .await?;
        if !response.status.is_success() {
            return Err(Self::error_for(&response));
        }
        let header = response
            .headers
            .get("x-checksum-sha256")
            .and_then(|value| value.to_str().ok());
        let actual = format!("{:x}", Sha256::digest(&response.body));
        if header != Some(sha256) || actual != sha256 {
            return Err(ApiError::Transient(
                "下载的 Skill 内容校验失败，稍后重试".into(),
            ));
        }
        Ok(response.body)
    }

    async fn card_meta(&self, sha256: &str) -> Result<Option<RemoteCard>, ApiError> {
        match self
            .json(Method::GET, &format!("{}/meta", card_path(sha256)?), None)
            .await
        {
            Ok(card) => Ok(Some(card)),
            Err(ApiError::Rejected { status: 404, .. }) => Ok(None),
            Err(error) => Err(error),
        }
    }

    async fn create_entry(&self, request: &CreateEntry) -> Result<RemoteEntry, ApiError> {
        let body = wire_body(request, request.source_url_synced, false)?;
        self.entry(Method::POST, "api/library", Some(&body)).await
    }

    async fn update_entry(&self, id: &str, request: &UpdateEntry) -> Result<RemoteEntry, ApiError> {
        let body = wire_body(request, request.source_url_synced, request.clear_source_url)?;
        self.entry(Method::PUT, &entry_path(id)?, Some(&body)).await
    }

    async fn delete_entry(
        &self,
        id: &str,
        base_revision: u64,
        device: &str,
    ) -> Result<RemoteEntry, ApiError> {
        // The query is built from digits and ASCII letters only.
        let device = device
            .chars()
            .filter(char::is_ascii_alphanumeric)
            .collect::<String>();
        if let Some(session) = &self.session {
            crate::spaces::verify_remote_identity(session)
                .await
                .map_err(ApiError::Transient)?;
        }
        let mut url = self.url(&entry_path(id)?);
        url.set_query(Some(&format!(
            "baseRevision={base_revision}&device={device}"
        )));
        let response = self
            .client
            .request(Method::DELETE, url.clone())
            .bearer_auth(&self.token)
            .send()
            .await
            .map_err(|error| ApiError::Transient(format!("无法连接 SkillHub Server: {error}")))?;
        let status = response.status();
        let headers = response.headers().clone();
        let body = response
            .bytes()
            .await
            .map_err(|error| ApiError::Transient(error.to_string()))?
            .to_vec();
        let response = Response {
            status,
            headers,
            body,
        };
        if !response.status.is_success() {
            return Err(Self::error_for(&response));
        }
        serde_json::from_slice::<RawEntry>(&response.body)
            .map(RemoteEntry::from)
            .map_err(|_| ApiError::Transient("SkillHub Server 响应格式无效".into()))
    }

    async fn restore_entry(
        &self,
        id: &str,
        base_revision: u64,
        device: &str,
    ) -> Result<RemoteEntry, ApiError> {
        let body = serde_json::json!({ "baseRevision": base_revision, "device": device });
        self.entry(
            Method::POST,
            &format!("{}/restore", entry_path(id)?),
            Some(&body),
        )
        .await
    }

    async fn author_asset(
        &self,
        id: &str,
        inherit_from: Option<&str>,
    ) -> Result<AuthorAsset, ApiError> {
        self.prepare_author_asset(id, None, inherit_from).await
    }

    async fn author_asset_at_revision(
        &self,
        id: &str,
        revision: u64,
        inherit_from: Option<&str>,
    ) -> Result<AuthorAsset, ApiError> {
        self.prepare_author_asset(id, Some(revision), inherit_from)
            .await
    }

    async fn own_skills(&self) -> Result<Vec<OwnSkill>, ApiError> {
        self.json(Method::GET, "api/skills", None).await
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[test]
    fn targeted_selfhost_checks_generation_after_health_and_after_dispatch() {
        use crate::runtime_env::test_sessions;
        use crate::spaces::rebind_tests::{deployment, Home, TEST_ID, TEST_KEY};
        use crate::spaces::SwitchTransaction;
        use std::io::{BufRead, BufReader, Write};
        use std::net::{TcpListener, TcpStream};
        use std::time::Instant;

        fn receive(listener: &TcpListener, method: &str, path: &str) -> TcpStream {
            let started = Instant::now();
            loop {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        stream.set_nonblocking(false).unwrap();
                        stream
                            .set_read_timeout(Some(Duration::from_secs(5)))
                            .unwrap();
                        let mut line = String::new();
                        BufReader::new(&mut stream).read_line(&mut line).unwrap();
                        assert!(line.starts_with(&format!("{method} {path} HTTP/1.1")));
                        return stream;
                    }
                    Err(error)
                        if error.kind() == std::io::ErrorKind::WouldBlock
                            && started.elapsed() < Duration::from_secs(5) =>
                    {
                        std::thread::sleep(Duration::from_millis(10));
                    }
                    Err(error) => panic!("request did not reach loopback: {error}"),
                }
            }
        }

        fn reply(mut stream: TcpStream, body: &str) {
            write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        }

        for after_dispatch in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            listener.set_nonblocking(true).unwrap();
            let home = Home::new();
            let deployment = deployment(&format!("http://{}", listener.local_addr().unwrap()));
            let session = home.signed_in(deployment.clone());
            let mut api = HttpLibraryApi::for_targeted(&session, &home.0).unwrap();
            api.client = Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(5))
                .build()
                .unwrap();
            let task = std::thread::spawn(move || {
                super::super::block_on(api.send(
                    Method::POST,
                    "api/cards",
                    Some(&serde_json::json!({})),
                    MAX_JSON_BYTES,
                ))
                .unwrap()
            });
            let health = receive(&listener, "GET", "/health");
            let instance = serde_json::json!({
                "profile": "selfhost",
                "instance": { "id": TEST_ID, "publicKey": TEST_KEY },
            })
            .to_string();
            let held_response = if after_dispatch {
                reply(health, &instance);
                receive(&listener, "POST", "/api/cards")
            } else {
                health
            };
            assert!(test_sessions::switch_possible(&home.0));
            SwitchTransaction::begin(&home.0, false)
                .unwrap()
                .commit(
                    deployment,
                    Some(("fixture-next-token", &uuid::Uuid::new_v4().to_string())),
                )
                .unwrap();
            reply(held_response, if after_dispatch { "{}" } else { &instance });
            assert!(matches!(
                task.join().unwrap(),
                Err(ApiError::AccountChanged)
            ));
            assert!(
                matches!(listener.accept(), Err(e) if e.kind() == std::io::ErrorKind::WouldBlock)
            );
        }
    }

    /// Mirrors library.ts entryDto (including fields the client ignores).
    pub(crate) fn server_entry(entry: &RemoteEntry) -> Value {
        serde_json::json!({
            "id": entry.id, "name": entry.name, "revision": entry.revision,
            "profile": entry.profile, "sourceKind": entry.source_kind,
            "sourceOrigin": entry.source_origin, "sourceSkillId": entry.source_skill_id,
            "sourceVersionId": entry.source_version_id, "authorSkillId": entry.author_skill_id,
            "migrationKey": entry.migration_key, "deletedAt": null,
            "updatedByDevice": "macOS", "createdAt": "2026-12-14T00:00:00.000Z",
            "updatedAt": "2026-12-14T00:00:00.000Z",
            "versionPolicy": entry.version_state.version_policy,
            "versionHighWater": entry.version_state.version_high_water,
            "versionMappingDigest": entry.version_state.version_mapping_digest,
            "version": entry.version_state.version,
            "card": entry.card.as_ref().map(|card| serde_json::json!({
                "sha256": card.sha256, "size": card.size, "contentHash": card.content_hash,
                "executablePaths": card.executable_paths,
            })),
        })
    }

    #[test]
    fn old_server_and_slim_current_receipt_lists_keep_the_same_contract() {
        let revision = serde_json::json!({
            "receiptId": "00000000-0000-4000-8000-000000000001", "label": null,
            "cardSha256": "a".repeat(64), "formalVersionId": null, "formalLabel": null,
            "source": "agent_session", "publishable": false,
            "publishError": "INVALID_SKILL_MD", "deviceLabel": "Mac",
        });
        let snapshot = decode_snapshot(serde_json::json!({"entries": [
            {"id":"legacy", "name":"old", "revision":1},
            {"id":"deleted", "name":"gone", "displayName":"Gone", "revision":2, "deletedAt":"2026-12-14T00:00:00.000Z"},
            {"id":"current", "name":"new", "revision":3, "versionPolicy":1,
             "versionHighWater":10, "versionMappingDigest":null,
             "version":revision, "acceptedVersionReceipt":revision},
        ]})).unwrap();
        assert!(snapshot.complete);
        assert!(snapshot.entries[0].version_state.version.is_none());
        assert!(snapshot.entries[1].deleted);
        let entry = &snapshot.entries[2];
        let receipt = entry.version_state.version.as_ref().unwrap();
        assert!(receipt.label.is_none());
        assert!(receipt.numbered().is_none());
        assert_eq!(serde_json::to_value(receipt).unwrap(), revision);
        assert_eq!(entry.accepted_version_receipt.as_ref(), Some(receipt));
    }

    #[test]
    fn incomplete_lists_and_bad_rows_never_become_deletion_evidence() {
        for extra in [
            serde_json::json!({"hasMore":true}),
            serde_json::json!({"nextCursor":"next"}),
            serde_json::json!({}),
        ] {
            let mut list = extra;
            list["entries"] = serde_json::json!([
                {"id":"healthy", "name":"demo", "revision":1},
                {"id":"bad", "name":"demo", "revision":1, "version":{"label":42}},
                null,
            ]);
            let snapshot = decode_snapshot(list).unwrap();
            assert!(!snapshot.complete);
            assert_eq!(snapshot.entries.len(), 1);
            assert_eq!(snapshot.entries[0].id, "healthy");
            assert!(snapshot
                .problems
                .iter()
                .any(|(id, _)| id.as_deref() == Some("bad")));
        }
        let duplicate = serde_json::json!({"id":"same", "name":"demo", "revision":1});
        let snapshot =
            decode_snapshot(serde_json::json!({"entries":[duplicate, duplicate]})).unwrap();
        assert!(!snapshot.complete);
        assert!(snapshot.entries.is_empty());
    }

    fn history_page(ids: &[u128], next: Option<&str>) -> Value {
        serde_json::json!({
            "entryId":"00000000-0000-4000-8000-000000000001", "entryRevision":4,
            "versionPolicy":1, "versionHighWater":10, "versionMappingDigest":null,
            "nextCursor":next,
            "receipts":ids.iter().map(|id| serde_json::json!({
                "receiptId":uuid::Uuid::from_u128(*id).to_string(), "label":null,
                "cardSha256":"a".repeat(64), "formalVersionId":null, "formalLabel":null,
                "source":"local_edit", "publishable":true, "publishError":null, "deviceLabel":null,
            })).collect::<Vec<_>>(),
        })
    }

    fn receipt_server(
        responses: Vec<(String, u16, Value)>,
    ) -> (HttpLibraryApi, std::thread::JoinHandle<()>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for (path, status, response) in responses {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut request = [0; 8192];
                let count = stream.read(&mut request).unwrap();
                let request = std::str::from_utf8(&request[..count]).unwrap();
                assert!(
                    request.starts_with(&format!("GET {path} HTTP/1.1")),
                    "{request}"
                );
                let body = response.to_string();
                // Oversize-response tests intentionally close before reading
                // the whole body; a broken pipe is expected in that case.
                let _ = write!(stream, "HTTP/1.1 {status} Test\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            }
        });
        (
            HttpLibraryApi {
                session: None,
                dispatch_root: None,
                client: Client::builder()
                    .no_proxy()
                    .timeout(Duration::from_secs(5))
                    .build()
                    .unwrap(),
                origin: Url::parse(&format!("http://{address}")).unwrap(),
                token: "test-only".into(),
            },
            server,
        )
    }

    fn read_history(
        responses: Vec<(String, u16, Value)>,
    ) -> Result<Option<ReceiptHistory>, ApiError> {
        read_history_for("00000000-0000-4000-8000-000000000001", responses)
    }

    pub(crate) fn read_history_for(
        id: &str,
        responses: Vec<(String, u16, Value)>,
    ) -> Result<Option<ReceiptHistory>, ApiError> {
        let (api, server) = receipt_server(responses);
        let result = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(api.receipts(id));
        server.join().unwrap();
        result
    }

    const FIRST_PAGE: &str = "/api/library/00000000-0000-4000-8000-000000000001/receipts?limit=500";

    #[test]
    fn receipt_pages_support_100000_revisions_beyond_one_response_budget() {
        let mut responses = Vec::new();
        let mut total = 0;
        for page in 0..200_u128 {
            let ids = (page * 500 + 1..=page * 500 + 500).collect::<Vec<_>>();
            let cursor = (page < 199).then(|| format!("page-{}", page + 1));
            let mut body = history_page(&ids, cursor.as_deref());
            for receipt in body["receipts"].as_array_mut().unwrap() {
                receipt["deviceLabel"] = serde_json::json!("测".repeat(32));
            }
            let size = body.to_string().len();
            assert!(size < MAX_JSON_BYTES);
            total += size;
            responses.push((
                if page == 0 {
                    FIRST_PAGE.into()
                } else {
                    format!("{FIRST_PAGE}&cursor=page-{page}")
                },
                200,
                body,
            ));
        }
        assert!(total > MAX_JSON_BYTES);
        let history = read_history(responses).unwrap().unwrap();
        assert_eq!(history.receipts.len(), 100_000);
        assert!(history.next_cursor.is_none());
    }

    #[test]
    fn receipt_single_response_still_rejects_more_than_8_mib() {
        let mut body = history_page(&[1], None);
        body["padding"] = serde_json::json!("x".repeat(MAX_JSON_BYTES));
        assert!(read_history(vec![(FIRST_PAGE.into(), 200, body)]).is_err());
    }

    #[test]
    fn receipt_pagination_preserves_opaque_cursors_and_all_revisions() {
        let history = read_history(vec![
            (
                FIRST_PAGE.into(),
                200,
                history_page(&[1], Some("opaque+/=")),
            ),
            (
                format!("{FIRST_PAGE}&cursor=opaque%2B%2F%3D"),
                200,
                history_page(&[2], None),
            ),
        ])
        .unwrap()
        .unwrap();
        assert_eq!(history.receipts.len(), 2);
        assert!(history.next_cursor.is_none());
        assert!(history
            .receipts
            .iter()
            .all(|receipt| receipt.label.is_none()));
    }

    #[test]
    fn receipt_snapshot_change_discards_old_pages_before_retrying() {
        let history = read_history(vec![
            (FIRST_PAGE.into(), 200, history_page(&[1], Some("next"))),
            (
                format!("{FIRST_PAGE}&cursor=next"),
                409,
                serde_json::json!({"code":"RECEIPT_SNAPSHOT_CHANGED", "error":"changed"}),
            ),
            (FIRST_PAGE.into(), 200, history_page(&[2], Some("new"))),
            (
                format!("{FIRST_PAGE}&cursor=new"),
                200,
                history_page(&[3], None),
            ),
        ])
        .unwrap()
        .unwrap();
        assert_eq!(
            history
                .receipts
                .iter()
                .map(|receipt| receipt.receipt_id.clone())
                .collect::<Vec<_>>(),
            vec![
                uuid::Uuid::from_u128(2).to_string(),
                uuid::Uuid::from_u128(3).to_string()
            ]
        );
    }

    #[test]
    fn receipt_pages_require_matching_metadata_and_retry_only_once() {
        for field in [
            "entryRevision",
            "versionHighWater",
            "versionPolicy",
            "versionMappingDigest",
        ] {
            let mut changed = history_page(&[2], None);
            changed[field] = if field == "versionMappingDigest" {
                serde_json::json!("b".repeat(64))
            } else {
                serde_json::json!(99)
            };
            assert!(
                read_history(vec![
                    (FIRST_PAGE.into(), 200, history_page(&[1], Some("next"))),
                    (format!("{FIRST_PAGE}&cursor=next"), 200, changed.clone()),
                    (FIRST_PAGE.into(), 200, history_page(&[1], Some("next"))),
                    (format!("{FIRST_PAGE}&cursor=next"), 200, changed),
                ])
                .is_err(),
                "{field}"
            );
        }
    }

    #[test]
    fn receipt_pages_reject_malformed_rows_duplicate_ids_and_repeated_cursors() {
        for second in [
            history_page(&[1], None),
            history_page(&[2], Some("next")),
            {
                let mut page = history_page(&[2], None);
                page["receipts"][0]["label"] = serde_json::json!(42);
                page
            },
        ] {
            assert!(read_history(vec![
                (FIRST_PAGE.into(), 200, history_page(&[1], Some("next"))),
                (format!("{FIRST_PAGE}&cursor=next"), 200, second),
            ])
            .is_err());
        }
    }

    #[test]
    fn old_receipt_responses_allow_more_than_1000_rows_and_strict_query_fallback() {
        let mut legacy = history_page(&(1..=1500).collect::<Vec<_>>(), None);
        legacy.as_object_mut().unwrap().remove("nextCursor");
        let history = read_history(vec![(FIRST_PAGE.into(), 200, legacy.clone())])
            .unwrap()
            .unwrap();
        assert_eq!(history.receipts.len(), 1500);
        let history = read_history(vec![
            (
                FIRST_PAGE.into(),
                400,
                serde_json::json!({"error":"unknown query"}),
            ),
            (FIRST_PAGE.split('?').next().unwrap().into(), 200, legacy),
        ])
        .unwrap()
        .unwrap();
        assert_eq!(history.receipts.len(), 1500);
    }

    #[test]
    fn source_url_is_explicit_only_for_a_deliberate_clear_on_a_supporting_server() {
        let request = UpdateEntry {
            version_intent: None,
            base_revision: 3,
            profile: Some(SyncProfile {
                display_name: "Demo".into(),
                ..SyncProfile::default()
            }),
            source: None,
            device: "macOS".into(),
            source_url_synced: true,
            clear_source_url: true,
        };
        let has_source = |body: &Value| {
            body["profile"]
                .as_object()
                .unwrap()
                .contains_key("sourceUrl")
        };
        // Update that clears: explicit null (omission would keep it).
        let body = wire_body(&request, true, true).unwrap();
        assert!(has_source(&body));
        assert_eq!(body["profile"]["sourceUrl"], Value::Null);
        // Update without a clear: omitted, the server keeps its value.
        assert!(!has_source(&wire_body(&request, true, false).unwrap()));
        // Create: omitted, the server inherits the source version's value.
        let create = CreateEntry {
            version_intent: None,
            id: "e".into(),
            name: "demo".into(),
            profile: request.profile.clone().unwrap(),
            source: EntrySource::Authored {
                skill_id: "s".into(),
            },
            migration_key: None,
            device: "macOS".into(),
            source_url_synced: true,
        };
        assert!(!has_source(&wire_body(&create, true, false).unwrap()));
        // A set value is sent; an old strict server never receives the field.
        let mut with_source = request.clone();
        with_source.profile.as_mut().unwrap().source_url = Some("https://x.com/acme".into());
        assert_eq!(
            wire_body(&with_source, true, false).unwrap()["profile"]["sourceUrl"],
            "https://x.com/acme"
        );
        assert!(!has_source(&wire_body(&with_source, false, true).unwrap()));
        // A request without a profile is unchanged.
        let mut no_profile = request;
        no_profile.profile = None;
        assert!(wire_body(&no_profile, true, true)
            .unwrap()
            .get("profile")
            .is_none());
    }

    #[test]
    fn formal_history_allows_unavailable_packages_without_losing_valid_version_ids() {
        let versions: Vec<FormalVersion> = serde_json::from_value(serde_json::json!([
            {"id":"old", "version":"0.0.1", "packageSha256":null},
            {"id":"usable", "version":"0.1.0", "packageSha256":"a".repeat(64)}
        ]))
        .unwrap();
        assert!(versions[0].package_sha256.is_none());
        assert_eq!(versions[1].id, "usable");
        assert_eq!(
            versions[1].package_sha256.as_deref(),
            Some("a".repeat(64).as_str())
        );
    }

    #[test]
    fn author_share_preview_reads_owned_current_version_and_content_identity() {
        use std::io::{Read, Write};
        let skill_id = "00000000-0000-4000-8000-000000000001";
        let sha = "f".repeat(64);
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            let responses = [
                (
                    format!("/api/skills/{skill_id}"),
                    serde_json::json!({ "authorId": "owner", "currentVersion": "0.1.1", "versions": [{ "version": "0.1.1" }] }),
                ),
                (
                    format!("/api/skills/{skill_id}/versions"),
                    serde_json::json!([{ "version": "0.1.1", "packageSha256": sha }]),
                ),
                (
                    format!("/api/cards/{sha}/meta"),
                    serde_json::json!({ "sha256": sha, "size": 42, "contentHash": "content", "executablePaths": ["scripts/run.sh"] }),
                ),
                (
                    format!("/api/skills/{skill_id}"),
                    serde_json::json!({ "authorId": "foreign", "currentVersion": "0.1.1", "versions": [] }),
                ),
            ];
            for (path, response) in responses {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = [0; 4096];
                let count = stream.read(&mut request).unwrap();
                let request = std::str::from_utf8(&request[..count]).unwrap();
                assert!(request.starts_with(&format!("GET {path} HTTP/1.1")));
                let body = response.to_string();
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let api = HttpLibraryApi {
            session: None,
            dispatch_root: None,
            client: crate::net::client_builder(&Url::parse(&format!("http://{address}")).unwrap())
                .unwrap()
                .build()
                .unwrap(),
            origin: Url::parse(&format!("http://{address}")).unwrap(),
            token: "test-only".into(),
        };
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let (current, versions) = api.author_share_state(skill_id, "owner").await.unwrap();
                assert_eq!(versions, vec![current.clone()]);
                let identity = api
                    .author_version_identity(skill_id, &current)
                    .await
                    .unwrap();
                assert_eq!(identity.content_hash, "content");
                assert_eq!(identity.executable_paths, vec!["scripts/run.sh"]);
                assert!(matches!(
                    api.author_share_state(skill_id, "owner").await,
                    Err(ApiError::Rejected { status: 403, .. })
                ));
            });
        server.join().unwrap();
    }

    #[test]
    fn reports_real_partial_http_bytes_before_verified_download_returns() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let sha = format!("{:x}", Sha256::digest(b"abcdef"));
        let header_sha = sha.clone();
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut request = [0; 2048];
            assert!(socket.read(&mut request).unwrap() > 0);
            write!(socket, "HTTP/1.1 200 OK\r\nContent-Length: 6\r\nX-Checksum-Sha256: {header_sha}\r\nConnection: close\r\n\r\nabc").unwrap();
            socket.flush().unwrap();
            std::thread::sleep(Duration::from_millis(80));
            socket.write_all(b"def").unwrap();
        });
        let api = HttpLibraryApi {
            session: None,
            dispatch_root: None,
            client: crate::net::client_builder(&Url::parse(&format!("http://{address}")).unwrap())
                .unwrap()
                .build()
                .unwrap(),
            origin: Url::parse(&format!("http://{address}")).unwrap(),
            token: "test-only".into(),
        };
        let observed = std::cell::RefCell::new(Vec::new());
        let result = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(api.download_card_progress(&sha, &|bytes, total| {
                observed.borrow_mut().push((bytes, total))
            }))
            .unwrap();
        server.join().unwrap();
        assert_eq!(result, b"abcdef");
        let observed = observed.borrow();
        assert!(observed
            .iter()
            .any(|(bytes, total)| *bytes > 0 && *bytes < 6 && *total == Some(6)));
        assert_eq!(observed.last(), Some(&(6, Some(6))));
    }

    #[test]
    fn serializes_sources_like_the_server_schema() {
        let source = EntrySource::Card {
            card_sha256: "a".repeat(64),
            provenance: Some(Provenance {
                source_kind: "team".into(),
                source_skill_id: Some("s1".into()),
            }),
        };
        assert_eq!(
            serde_json::to_value(&source).unwrap(),
            serde_json::json!({
                "kind": "card",
                "cardSha256": "a".repeat(64),
                "provenance": { "sourceKind": "team", "sourceSkillId": "s1" }
            })
        );
        let team = EntrySource::Team {
            skill_id: "s".into(),
            team_id: "t".into(),
        };
        assert_eq!(
            serde_json::to_value(&team).unwrap(),
            serde_json::json!({ "kind": "team", "skillId": "s", "teamId": "t" })
        );
    }

    #[test]
    fn parses_active_and_deleted_entries() {
        let active: RawEntry = serde_json::from_value(serde_json::json!({
            "id": "e1", "name": "demo", "revision": 3, "deletedAt": null,
            "profile": { "displayName": " Demo ", "labels": [] },
            "sourceKind": "marketplace", "sourceSkillId": "s1",
            "card": { "sha256": "b".repeat(64), "size": 10, "contentHash": "c", "executablePaths": ["z", "a"] }
        }))
        .unwrap();
        let active = RemoteEntry::from(active);
        assert!(!active.deleted);
        assert_eq!(active.profile.display_name, "Demo");
        assert_eq!(
            active.card.unwrap().identity().executable_paths,
            vec!["a", "z"]
        );
        let deleted: RawEntry = serde_json::from_value(serde_json::json!({
            "id": "e2", "name": "gone", "displayName": "Gone", "revision": 4,
            "deletedAt": "2026-10-04T00:00:00.000Z"
        }))
        .unwrap();
        let deleted = RemoteEntry::from(deleted);
        assert!(deleted.deleted);
        assert_eq!(deleted.profile.display_name, "Gone");
        assert!(deleted.card.is_none());
    }
}
