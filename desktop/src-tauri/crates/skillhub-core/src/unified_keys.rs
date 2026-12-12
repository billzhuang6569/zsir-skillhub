//! Shared native encrypted key cache for APP and CLI (#600).
//! Immutable value files are committed by one atomic metadata replacement.
pub mod compat;
pub(crate) mod human;
pub mod key_resolver;
pub mod space_copy;
pub mod ui;
pub use space_copy::{copy_space_keys_at, recover_space_journal_at};
pub mod migration;
pub use compat::{
    access_at, auto_allow_at, choose_unselected_at, create_at, display_at, import_at, names_at,
    owner_auto_allow_at, prepare_import, resolve_at, revoke_at, rows_at, select_at, serving_at,
    variants_at,
};
#[cfg(test)]
pub use compat::{aliases_at, delete_at, label_at};
pub mod recovery;
pub use compat::ImportOutcome;
#[cfg(test)]
use recovery::reset_at;
pub mod remote;
use remote::{CreatePlan, HttpService, SessionService, SyncService};
#[cfg(test)]
pub mod test_server;
#[cfg(test)]
pub mod tests;
use crate::{
    runtime_env::{self, RuntimeApi, RuntimeSession},
    vault_crypto::{self, Ciphertext},
};
pub use migration::migrate;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    sync::OnceLock,
};
use zeroize::Zeroizing;

pub const CAPABILITY: &str = "keys.unified.v1";
pub(crate) const UPGRADE: &str = "SERVER_UPGRADE_REQUIRED: 请升级当前服务器后管理账号钥匙";

#[cfg(test)]
pub fn add_test_key(root: &Path, user: &str, env: &str, value: &str) {
    let mut store = load(root, user).unwrap();
    let meta = KeyMetadata {
        key_id: uuid::Uuid::new_v4().to_string(),
        env_name: env.into(),
        note: String::new(),
        revision: 1,
        owner: Person {
            id: user.into(),
            display_name: String::new(),
        },
        is_owner: true,
        sources: vec![Source::Owner],
        grants: Vec::new(),
        status: None,
    };
    put_value(root, &mut store, meta, SyncState::PendingUpload, value).unwrap();
    commit(root, &mut store).unwrap();
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SyncState {
    Synced,
    LocalOnly,
    PendingUpload,
    ServerUpgradeRequired,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Person {
    pub id: String,
    pub display_name: String,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Source {
    Owner,
    User {
        #[serde(rename = "sharedBy")]
        shared_by: Person,
    },
    Team {
        #[serde(rename = "teamId")]
        team_id: String,
        #[serde(rename = "teamName")]
        team_name: String,
        #[serde(rename = "sharedBy")]
        shared_by: Person,
    },
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Grant {
    pub id: String,
    pub user: Option<Person>,
    pub team: Option<Team>,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Team {
    pub id: String,
    pub name: String,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyMetadata {
    pub key_id: String,
    pub env_name: String,
    pub note: String,
    pub revision: u64,
    pub owner: Person,
    pub is_owner: bool,
    pub sources: Vec<Source>,
    #[serde(default)]
    pub grants: Vec<Grant>,
    #[serde(default)]
    pub status: Option<String>,
}
impl KeyMetadata {
    fn validate(&self, user: &str) -> Result<(), String> {
        runtime_env::validate_user_id(&self.key_id)?;
        runtime_env::validate_user_id(&self.owner.id)?;
        if !runtime_env::valid_env_key(&self.env_name)
            || self.revision == 0
            || self.note.chars().count() > 500
            || self.note.chars().any(char::is_control)
            || self.is_owner != (self.owner.id == user)
            || self.sources.is_empty()
            || self.status.as_deref().is_some_and(|s| s != "active")
        {
            return Err("钥匙元数据无效".into());
        }
        Ok(())
    }
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    metadata: KeyMetadata,
    sync_state: SyncState,
    blob: Option<String>,
    #[serde(default)]
    pending: Option<KeyMetadata>,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyRow {
    pub tags: Vec<String>,
    #[serde(flatten)]
    pub metadata: KeyMetadata,
    pub sync_state: SyncState,
    pub value_ready: bool,
    pub upload_error: Option<String>,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Selection {
    key_id: String,
    legacy_identity: String,
    source: String,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Store {
    #[serde(default)]
    human_permissions: BTreeMap<String, BTreeMap<String, human::Permission>>,
    #[serde(default)]
    env_set_operations: BTreeMap<String, EnvSetOperation>,
    #[serde(default)]
    tags: BTreeMap<String, Vec<String>>,
    version: u8,
    space_id: String,
    user_id: String,
    instance_id: Option<String>,
    migrated: bool,
    snapshot_at: Option<String>,
    #[serde(default)]
    authorization_ready: bool,
    records: BTreeMap<String, Record>,
    // Nested maps avoid ambiguous delimiter encodings of local Skill IDs.
    selections: BTreeMap<String, BTreeMap<String, Selection>>,
    legacy: BTreeMap<String, String>,
    allowed: BTreeMap<String, BTreeSet<String>>,
    blocked: BTreeMap<String, BTreeSet<String>>,
    notices: BTreeMap<String, Notice>,
    #[serde(default)]
    notice_acks: BTreeSet<String>,
    #[serde(default)]
    epoch: u64,
    #[serde(default = "legacy_generation")]
    key_generation: String,
    #[serde(default)]
    auto_allowed: BTreeSet<String>,
    #[serde(default)]
    owner_auto_allow: bool,
    #[serde(default)]
    auto_allow_excluded: BTreeMap<String, BTreeSet<String>>,
    #[serde(default)]
    incarnation: String,
    #[serde(default)]
    uploads: BTreeMap<String, Upload>,
    #[serde(default)]
    team_operations: BTreeMap<String, String>,
    #[serde(default)]
    resolver_bindings: BTreeMap<String, String>,
    #[serde(default)]
    resolver_retired: BTreeSet<String>,
    #[serde(default)]
    invalidated: BTreeMap<String, String>,
    #[serde(default)]
    once_allowed: BTreeMap<String, BTreeMap<String, u64>>,
    #[serde(default)]
    selection_uploads: BTreeMap<String, key_resolver::SelectionWrite>,
    #[serde(skip)]
    material: OnceLock<Zeroizing<[u8; 32]>>,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Upload {
    operation_id: String,
    instance_id: String,
    revision: u64,
    #[serde(default)]
    parked_reason: Option<String>,
    #[serde(default)]
    confirmed: Option<KeyMetadata>,
}
pub(crate) fn legacy_generation() -> String {
    "legacy".into()
}
impl Store {
    fn new(space: &str, user: &str) -> Self {
        Self {
            human_permissions: BTreeMap::new(),
            env_set_operations: BTreeMap::new(),
            version: 1,
            space_id: space.into(),
            user_id: user.into(),
            instance_id: None,
            migrated: false,
            snapshot_at: None,
            authorization_ready: false,
            records: BTreeMap::new(),
            selections: BTreeMap::new(),
            legacy: BTreeMap::new(),
            allowed: BTreeMap::new(),
            blocked: BTreeMap::new(),
            notices: BTreeMap::new(),
            notice_acks: BTreeSet::new(),
            epoch: 0,
            key_generation: legacy_generation(),
            auto_allowed: BTreeSet::new(),
            owner_auto_allow: false,
            tags: BTreeMap::new(),
            auto_allow_excluded: BTreeMap::new(),
            incarnation: uuid::Uuid::new_v4().to_string(),
            uploads: BTreeMap::new(),
            team_operations: BTreeMap::new(),
            resolver_bindings: BTreeMap::new(),
            resolver_retired: BTreeSet::new(),
            invalidated: BTreeMap::new(),
            once_allowed: BTreeMap::new(),
            selection_uploads: BTreeMap::new(),
            material: OnceLock::new(),
        }
    }
    fn aad(&self, meta: &KeyMetadata) -> Result<Vec<u8>, String> {
        serde_json::to_vec(&(
            "skillhub-local-key-v1",
            &self.space_id,
            &self.user_id,
            &meta.key_id,
            &meta.env_name,
            meta.revision,
        ))
        .map_err(|_| "钥匙上下文无效".into())
    }
    fn rows(&self) -> Vec<KeyRow> {
        self.records
            .values()
            .map(|r| KeyRow {
                tags: self
                    .tags
                    .get(&r.metadata.key_id)
                    .cloned()
                    .unwrap_or_default(),
                metadata: r.pending.as_ref().unwrap_or(&r.metadata).clone(),
                sync_state: r.sync_state.clone(),
                value_ready: r.blob.is_some() && r.pending.is_none(),
                upload_error: self
                    .uploads
                    .get(&r.metadata.key_id)
                    .and_then(|u| u.parked_reason.clone()),
            })
            .collect()
    }
}

pub(crate) fn directory(root: &Path, user: &str) -> PathBuf {
    crate::key_vault::vault_dir_at(root, user).join("unified")
}
pub(crate) fn store_path(root: &Path, user: &str) -> PathBuf {
    directory(root, user).join("index.json")
}
pub(crate) fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    let parent = path.parent().ok_or("钥匙目录无效")?;
    runtime_env::ensure_private_directory(parent)?;
    crate::platform_fs::set_private_acl(parent)?;
    runtime_env::write_private_json(path, value)?;
    crate::platform_fs::set_private_acl(path)
}
pub fn exists(root: &Path, user: &str) -> Result<bool, String> {
    match fs::symlink_metadata(store_path(root, user)) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err("VAULT_UNREADABLE: 钥匙索引不可读，已停止操作；不会回退写入明文".into()),
        Ok(_) => load(root, user)
            .map(|store| store.migrated)
            .map_err(|error| format!("VAULT_UNREADABLE: {error}")),
    }
}
pub fn record_migration_error(root: &Path, user: &str, error: &str) -> Result<(), String> {
    write_json(
        &root
            .join("runtime/key-migration-errors")
            .join(format!("{user}.json")),
        &serde_json::json!({"reason":error}),
    )
}
pub fn guest_migration_error_path(root: &Path, user: &str) -> PathBuf {
    root.join("runtime/guest-migration-errors")
        .join(format!("{user}.json"))
}
#[cfg(test)]
pub fn record_guest_migration_error(
    root: &Path,
    user: &str,
    guest: &str,
    error: &str,
) -> Result<(), String> {
    write_json(
        &guest_migration_error_path(root, user),
        &serde_json::json!({"guestUserId":guest,"reason":error}),
    )
}
pub fn migration_complete(root: &Path, user: &str) -> Result<bool, String> {
    let path = directory(root, user).join("migration.json");
    if !path.exists() {
        return Ok(false);
    }
    let journal: serde_json::Value = runtime_env::read_private_json(&path)?;
    if journal["stage"] != "complete" {
        return Ok(false);
    }
    if !exists(root, user)? {
        return Err("KEY_MIGRATION_REQUIRED: 钥匙索引缺失，请检查恢复资料".into());
    }
    Ok(load(root, user)?.migrated)
}
pub fn update_unmigrated_value(
    home: &Path,
    space: &crate::server_request::SpaceHandle,
    account: Option<&str>,
    skill: Option<&str>,
    identity: &str,
    value: &str,
) -> Result<bool, String> {
    if !runtime_env::valid_personal_value(value) || !runtime_env::valid_env_key(identity) {
        return Err("钥匙名称或值无效".into());
    }
    let captured = runtime_env::runtime_session_snapshot_at(home)?;
    crate::spaces::require_handle(&captured, space)?;
    if account.is_some_and(|id| id != captured.user_id()) {
        return Err(crate::spaces::STALE.into());
    }
    let data_root = captured.storage_root(home);
    if exists(&data_root, captured.user_id())? {
        return Ok(false);
    }
    let _lease = runtime_env::acquire_exclusive_session_lease_at(home)?;
    let current = runtime_env::read_session_at(home)?;
    if captured != current {
        return Err(crate::spaces::STALE.into());
    }
    let root = captured.storage_root(home);
    let _keys = runtime_env::acquire_key_lock_at(&root, captured.user_id())?;
    if exists(&root, captured.user_id())? {
        return Ok(false);
    }
    let file = if let Some(skill) = skill {
        runtime_env::validate_skill_id(skill)?;
        root.join("envs")
            .join(captured.user_id())
            .join(format!("{skill}.env"))
    } else {
        crate::key_vault::vault_env_path_at(&root, captured.user_id())
    };
    let Some(contents) = crate::commands::read_env_file_for_update(&file)? else {
        return Ok(false);
    };
    let contents = Zeroizing::new(contents);
    let mut entries = crate::commands::parse_env_entries(&contents)?;
    let existing = entries.contains_key(identity);
    crate::key_vault::zeroize_map(&mut entries);
    if !existing {
        return Ok(false);
    }
    let backup = root
        .join("env-import-backups")
        .join(format!("legacy-value-update-{}", uuid::Uuid::new_v4()));
    runtime_env::ensure_private_directory(&backup)?;
    let store = if store_path(&root, captured.user_id()).exists() {
        load(&root, captured.user_id())?
    } else {
        Store::new(captured.space_id(), captured.user_id())
    };
    backup_text(&root, &store, &backup.join("value.env"), &file, &contents)?;
    write_json(
        &backup.join("source.json"),
        &serde_json::json!({"spaceId": captured.space_id(), "userId": captured.user_id(), "source": file.strip_prefix(&root).map_err(|_| "旧文件不属于当前空间")?, "identity": identity}),
    )?;
    // Drop the old input hash before the atomic write: either crash outcome is a valid migration input.
    migration::prepare_legacy_update(&root, captured.user_id(), &file)?;
    let updated = Zeroizing::new(crate::commands::update_env_file_contents(
        &contents,
        identity,
        Some(value),
    )?);
    crate::commands::write_private_file(&file, &updated)?;
    Ok(true)
}
pub(crate) fn load(root: &Path, user: &str) -> Result<Store, String> {
    runtime_env::validate_user_id(user)?;
    let store: Store = runtime_env::read_private_json(&store_path(root, user))?;
    if store.version != 1 || store.user_id != user {
        return Err("钥匙库身份无效".into());
    }
    for (id, record) in &store.records {
        if let Some(blob) = &record.blob {
            validate_blob(blob)?;
        }
        record.metadata.validate(user)?;
        if id != &record.metadata.key_id {
            return Err("钥匙库编号无效".into());
        }
        if let Some(pending) = &record.pending {
            pending.validate(user)?;
            if &pending.key_id != id
                || pending.owner.id != record.metadata.owner.id
                || pending.revision < record.metadata.revision
            {
                return Err("钥匙待同步修订无效".into());
            }
        }
    }
    Ok(store)
}
pub(crate) fn commit(root: &Path, store: &mut Store) -> Result<(), String> {
    store.tags.retain(|id, _| store.records.contains_key(id));
    if store.migrated && store_path(root, &store.user_id).exists() {
        let old = load(root, &store.user_id)?;
        let mut before = serde_json::to_value(&old).map_err(|_| "钥匙缓存无效")?;
        let mut after = serde_json::to_value(&*store).map_err(|_| "钥匙缓存无效")?;
        for value in [&mut before, &mut after] {
            value.as_object_mut().ok_or("钥匙缓存无效")?.remove("epoch");
            value
                .as_object_mut()
                .ok_or("钥匙缓存无效")?
                .remove("snapshotAt");
        }
        if before == after {
            store.epoch = old.epoch;
            store.snapshot_at = old.snapshot_at;
            return Ok(());
        }
    }
    store.epoch = store.epoch.checked_add(1).ok_or("钥匙缓存代次已耗尽")?;
    let path = if store.migrated {
        store_path(root, &store.user_id)
    } else {
        directory(root, &store.user_id).join("staging.json")
    };
    write_json(&path, store)?;
    // No plaintext garbage; remove unreachable ciphertext after committing revocation.
    let values = directory(root, &store.user_id).join("values");
    if values.exists() {
        let live: BTreeSet<_> = store
            .records
            .values()
            .filter_map(|r| r.blob.as_deref())
            .collect();
        for file in fs::read_dir(values).map_err(|_| "无法清理钥匙缓存")? {
            let file = file.map_err(|_| "无法清理钥匙缓存")?;
            let name = file.file_name().to_string_lossy().into_owned();
            if !live.contains(name.as_str()) {
                fs::remove_file(file.path()).map_err(|_| "无法清理钥匙缓存")?;
            }
        }
    }
    Ok(())
}
pub(crate) fn material(root: &Path, store: &Store) -> Result<Zeroizing<[u8; 32]>, String> {
    // Only explicit passphrase recovery supplies an in-memory override.
    if let Some(key) = store.material.get() {
        return Ok(key.clone());
    }
    let dir = directory(root, &store.user_id);
    vault_crypto::data_key_generation(
        &dir,
        &format!("{}/{}", store.space_id, store.user_id),
        &store.key_generation,
    )
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupEnvelope {
    version: u8,
    space_id: String,
    user_id: String,
    source: PathBuf,
    #[serde(default = "legacy_generation")]
    key_generation: String,
    sealed: Ciphertext,
}
pub(crate) fn backup_text(
    root: &Path,
    store: &Store,
    path: &Path,
    source: &Path,
    text: &str,
) -> Result<(), String> {
    let source = source
        .strip_prefix(root)
        .map_err(|_| "备份源不属于当前空间")?
        .to_path_buf();
    let aad = serde_json::to_vec(&(
        "skillhub-key-backup-v1",
        &store.space_id,
        &store.user_id,
        &source,
    ))
    .map_err(|_| "备份上下文无效")?;
    let sealed = vault_crypto::seal(&*material(root, store)?, &aad, text)?;
    write_json(
        path,
        &BackupEnvelope {
            version: 1,
            space_id: store.space_id.clone(),
            user_id: store.user_id.clone(),
            source,
            key_generation: store.key_generation.clone(),
            sealed,
        },
    )
}
pub(crate) fn open_backup(
    root: &Path,
    store: &Store,
    path: &Path,
) -> Result<Zeroizing<String>, String> {
    let backup: BackupEnvelope = runtime_env::read_private_json(path)?;
    if backup.version != 1 || backup.space_id != store.space_id || backup.user_id != store.user_id {
        return Err("备份身份不符".into());
    }
    let mut selected = Store::new(&store.space_id, &store.user_id);
    selected.key_generation = backup.key_generation.clone();
    let store = if store.key_generation == backup.key_generation {
        store
    } else {
        &selected
    };
    let aad = serde_json::to_vec(&(
        "skillhub-key-backup-v1",
        &backup.space_id,
        &backup.user_id,
        &backup.source,
    ))
    .map_err(|_| "备份上下文无效")?;
    vault_crypto::open(&*material(root, store)?, &aad, &backup.sealed)
}
pub(crate) fn put_value(
    root: &Path,
    store: &mut Store,
    metadata: KeyMetadata,
    state: SyncState,
    value: &str,
) -> Result<(), String> {
    metadata.validate(&store.user_id)?;
    if !runtime_env::valid_personal_value(value) {
        return Err("钥匙值无效".into());
    }
    let ciphertext = vault_crypto::seal(&*material(root, store)?, &store.aad(&metadata)?, value)?;
    let blob = format!("{}.json", uuid::Uuid::new_v4());
    let path = directory(root, &store.user_id).join("values").join(&blob);
    write_json(&path, &ciphertext)?;
    crate::platform_fs::set_private_acl(&path)?;
    store.records.insert(
        metadata.key_id.clone(),
        Record {
            metadata,
            sync_state: state,
            blob: Some(blob),
            pending: None,
        },
    );
    Ok(())
}
pub(crate) fn read_value(
    root: &Path,
    store: &Store,
    id: &str,
) -> Result<Zeroizing<String>, String> {
    let record = store
        .records
        .get(id)
        .ok_or("NEEDS_CHOICE: 原钥匙不可用，请重新选择")?;
    let blob = record.blob.as_deref().ok_or("钥匙尚未同步，请联网重试")?;
    validate_blob(blob)?;
    let ciphertext: Ciphertext =
        runtime_env::read_private_json(&directory(root, &store.user_id).join("values").join(blob))?;
    vault_crypto::open(
        &*material(root, store)?,
        &store.aad(&record.metadata)?,
        &ciphertext,
    )
}

pub(crate) fn validate_blob(blob: &str) -> Result<(), String> {
    let name = blob.strip_suffix(".json").ok_or("钥匙缓存路径无效")?;
    if Path::new(blob).components().count() != 1 || uuid::Uuid::parse_str(name).is_err() {
        return Err("钥匙缓存路径无效".into());
    }
    Ok(())
}

// Compatibility readers expose only old identities to the retiring UI. Values remain native.
pub fn legacy_values(
    root: &Path,
    user: &str,
    allowed: Option<&BTreeSet<String>>,
) -> Result<BTreeMap<String, String>, String> {
    let store = load(root, user)?;
    let mut result = BTreeMap::new();
    for (old, id) in &store.legacy {
        if let Some(name) = old.strip_prefix("vault/") {
            if allowed.is_none_or(|a| a.contains(name)) && store.records.contains_key(id) {
                result.insert(name.to_string(), read_value(root, &store, id)?);
            }
        }
    }
    Ok(result
        .into_iter()
        .map(|(k, v)| (k, v.to_string()))
        .collect())
}

pub fn legacy_edit(
    root: &Path,
    user: &str,
    edits: &[(&str, Option<&str>)],
) -> Result<bool, String> {
    let mut store = load(root, user)?;
    for (name, value) in edits {
        let id = if uuid::Uuid::parse_str(name).is_ok() {
            Some(canonical_id(&store, name))
        } else {
            store.legacy.get(&format!("vault/{name}")).cloned()
        };
        let Some(id) = id else {
            if let Some(value) = value {
                compat::add(root, &mut store, name, "", value, None)?;
                continue;
            } else {
                return Err("原钥匙不可用".into());
            }
        };
        let record = owned(&store, &id)?;
        if store.uploads.contains_key(&id) {
            return Err("钥匙上传正在恢复，请同步后再编辑".into());
        }
        if record.sync_state == SyncState::Synced {
            return Err("云端钥匙需要在线更新，不能直接修改缓存".into());
        }
        if let Some(value) = value {
            let mut meta = record.metadata;
            meta.revision += 1;
            put_value(root, &mut store, meta, record.sync_state, value)?;
        } else {
            store.records.remove(&id);
        }
    }
    commit(root, &mut store)?;
    Ok(!store.records.is_empty())
}

#[cfg(test)]
pub fn update_legacy_personal(
    root: &Path,
    user: &str,
    skill: &str,
    env: &str,
    value: &str,
) -> Result<(), String> {
    let mut store = load(root, user)?;
    let id = store
        .selections
        .get(skill)
        .and_then(|s| s.get(env))
        .map(|s| s.key_id.clone())
        .or_else(|| {
            store
                .legacy
                .get(&format!("override/{skill}/{env}"))
                .cloned()
        });
    let Some(id) = id else {
        compat::add(root, &mut store, env, "", value, Some(skill))?;
        return commit(root, &mut store);
    };
    let record = owned(&store, &id)?;
    if record.sync_state == SyncState::Synced {
        return Err("云端钥匙需要在线更新".into());
    }
    let mut meta = record.metadata;
    meta.revision += 1;
    put_value(root, &mut store, meta, record.sync_state, value)?;
    commit(root, &mut store)
}

// Historical migration helper. New imports use the explicit, non-overwriting path below.
#[cfg(test)]
pub fn merge_guest_at(root: &Path, guest: &str, user: &str) -> Result<(), String> {
    let mut target = load(root, user)?;
    if !exists(root, guest)? {
        let envs = root.join("envs").join(guest);
        let has_envs = envs.exists()
            && fs::read_dir(envs)
                .map_err(|_| "无法检查游客恢复资料")?
                .next()
                .is_some();
        if !crate::key_vault::vault_env_path_at(root, guest).exists() && !has_envs {
            return Ok(());
        }
        // Unconfirmed legacy guest attribution stays recoverable in its original identity.
        return write_json(
            &directory(root, user).join("guest-recovery.json"),
            &serde_json::json!({"sourceUserId": guest, "status": "needs_confirmation"}),
        );
    }
    let source = load(root, guest)?;
    if !source.migrated || !target.migrated {
        return write_json(
            &directory(root, user).join("guest-recovery.json"),
            &serde_json::json!({"sourceUserId": guest, "status": "needs_confirmation"}),
        );
    }
    let mut ids = BTreeMap::new();
    for (id, record) in &source.records {
        if !record.metadata.is_owner || record.sync_state == SyncState::Synced {
            continue;
        }
        let old = format!("guest/{guest}/{id}");
        let next = target
            .legacy
            .entry(old)
            .or_insert_with(|| uuid::Uuid::new_v4().to_string())
            .clone();
        ids.insert(id.clone(), next);
    }
    commit(root, &mut target)?;
    for (id, next) in &ids {
        if target.records.contains_key(next) {
            continue;
        }
        let value = read_value(root, &source, id)?;
        let mut meta = source.records[id].metadata.clone();
        meta.key_id = next.clone();
        meta.owner.id = user.into();
        meta.revision = 1;
        meta.sources = vec![Source::Owner];
        meta.grants.clear();
        let state = if target.space_id == "local" {
            SyncState::LocalOnly
        } else {
            SyncState::PendingUpload
        };
        put_value(root, &mut target, meta, state, &value)?;
        let blocked = source.blocked.get(id).cloned().unwrap_or_default();
        target.blocked.insert(next.clone(), blocked);
        if let Some(excluded) = source.auto_allow_excluded.get(id) {
            target
                .auto_allow_excluded
                .insert(next.clone(), excluded.clone());
        }
    }
    for (skill, selections) in &source.selections {
        for (env, selection) in selections {
            if let Some(id) = ids.get(&selection.key_id) {
                target
                    .selections
                    .entry(skill.clone())
                    .or_default()
                    .entry(env.clone())
                    .or_insert_with(|| Selection {
                        key_id: id.clone(),
                        legacy_identity: id.clone(),
                        source: selection.source.clone(),
                    });
            }
        }
    }
    commit(root, &mut target)
}

pub fn guest_key_count(root: &Path, guest: &str) -> Result<usize, String> {
    if !exists(root, guest)? {
        return Ok(crate::key_vault::vault_entry_names_at(root, guest)?.len());
    }
    Ok(load(root, guest)?
        .records
        .values()
        .filter(|r| r.metadata.is_owner && r.sync_state != SyncState::Synced)
        .count())
}

/// Explicit consent only: copies independent values, without selections, grants or autoAllow.
/// The index is published once after every value has been encrypted and read back.
pub fn import_guest_keys(
    root: &Path,
    guest: &str,
    user: &str,
    backup: &Path,
) -> Result<(), String> {
    if !exists(root, guest)? {
        return Ok(());
    }
    let source = load(root, guest)?;
    let mut target = load(root, user)?;
    write_json(&backup.join("guest-keys.before.json"), &target)?;
    if source.space_id != target.space_id || !source.migrated || !target.migrated {
        return Err("Guest keys need migration before import".into());
    }
    let mut names = target
        .records
        .values()
        .map(|r| r.metadata.env_name.clone())
        .collect::<BTreeSet<_>>();
    for (id, record) in &source.records {
        if !record.metadata.is_owner
            || record.sync_state == SyncState::Synced
            || names.contains(&record.metadata.env_name)
        {
            continue;
        }
        let marker = format!("explicit-guest/{guest}/{id}");
        if target.legacy.contains_key(&marker) {
            continue;
        }
        let value = read_value(root, &source, id)?;
        let next = uuid::Uuid::new_v4().to_string();
        let mut meta = record.metadata.clone();
        meta.key_id = next.clone();
        meta.owner.id = user.into();
        meta.revision = 1;
        meta.sources = vec![Source::Owner];
        meta.grants.clear();
        names.insert(meta.env_name.clone());
        let state = if target.space_id == "local" {
            SyncState::LocalOnly
        } else {
            SyncState::PendingUpload
        };
        put_value(root, &mut target, meta, state, &value)?;
        if read_value(root, &target, &next)?.as_str() != value.as_str() {
            return Err("Guest key verification failed".into());
        }
        target.legacy.insert(marker, next);
    }
    write_json(&backup.join("guest-keys.after.json"), &target)?;
    commit(root, &mut target)
}

pub fn rollback_guest_keys(root: &Path, user: &str, backup: &Path) -> Result<(), String> {
    let path = backup.join("guest-keys.before.json");
    if !path.exists() {
        return Ok(());
    }
    let before: Store = runtime_env::read_private_json(&path)?;
    if before.user_id != user {
        return Err("Guest key recovery identity mismatch".into());
    }
    let current = load(root, user)?;
    let normalize = |store: &Store| -> Result<serde_json::Value, String> {
        let mut value = serde_json::to_value(store).map_err(|_| "Invalid guest key snapshot")?;
        let object = value.as_object_mut().ok_or("Invalid guest key snapshot")?;
        object.remove("epoch");
        object.remove("snapshotAt");
        Ok(value)
    };
    if normalize(&current)? == normalize(&before)? {
        return Ok(());
    }
    let after: Store = runtime_env::read_private_json(&backup.join("guest-keys.after.json"))?;
    if after.user_id != user || normalize(&current)? != normalize(&after)? {
        return Err("Guest key recovery stopped because account keys changed; all recovery copies were preserved".into());
    }
    write_json(&store_path(root, user), &before)
}

pub fn legacy_consent_allowed(
    root: &Path,
    user: &str,
    skill: &str,
    identity: &str,
) -> Result<bool, String> {
    let store = load(root, user)?;
    let id = store
        .legacy
        .get(&format!("vault/{identity}"))
        .map_or(identity, String::as_str);
    // The migrated exact-ID grants are authoritative; legacy metadata stays recovery-only.
    Ok(store.records.get(id).is_some_and(|r| r.metadata.is_owner)
        && (store.owner_auto_allow || store.auto_allowed.contains(id))
        && !store
            .auto_allow_excluded
            .get(id)
            .is_some_and(|s| s.contains(skill))
        || store.allowed.get(id).is_some_and(|s| s.contains(skill)))
}

pub fn personal_values(
    root: &Path,
    user: &str,
    skill: &str,
    declared: &BTreeSet<String>,
) -> Result<crate::key_vault::PersonalValues, String> {
    personal_values_for_runtime(root, user, skill, declared, declared)
}
pub fn personal_values_for_runtime(
    root: &Path,
    user: &str,
    skill: &str,
    declared: &BTreeSet<String>,
    required: &BTreeSet<String>,
) -> Result<crate::key_vault::PersonalValues, String> {
    let store = load(root, user)?;
    if !store.migrated {
        return Err("KEY_MIGRATION_REQUIRED: 钥匙迁移尚未完成，请在 APP 检查恢复资料".into());
    }
    let mut personal = crate::key_vault::PersonalValues::default();
    for env in declared {
        let selection = store.selections.get(skill).and_then(|s| s.get(env));
        let id = if let Some(selection) = selection {
            Some(selection.key_id.as_str())
        } else {
            let candidates: Vec<_> = store
                .records
                .values()
                .filter(|r| r.metadata.env_name == *env)
                .collect();
            match candidates.as_slice() {
                [] => None,
                [record] => Some(record.metadata.key_id.as_str()),
                _ if !required.contains(env) => continue,
                _ => return Err(format!("NEEDS_CHOICE: {env} 有多把钥匙，请在 APP 选择")),
            }
        };
        let Some(id) = id else { continue };
        let record = match store.records.get(id) {
            Some(record) => record,
            None if !required.contains(env) => continue,
            None => return Err(format!("NEEDS_CHOICE: {env} 原钥匙已失效，请确认更换")),
        };
        if record.pending.as_ref().unwrap_or(&record.metadata).env_name != *env {
            if !required.contains(env) {
                continue;
            }
            return Err("NEEDS_CHOICE: 原钥匙变量名已变化".into());
        }
        let blocked = store.blocked.get(id).is_some_and(|s| s.contains(skill));
        if blocked {
            continue;
        }
        // #601 adds online shared authorization and the complete selection resolver.
        if !record.metadata.is_owner {
            if !required.contains(env) {
                continue;
            }
            return Err("KEY_REVALIDATION_REQUIRED: 共享钥匙需联网确认".into());
        }
        let source = if selection.is_some_and(|s| s.source == "override") {
            crate::key_vault::PersonalSource::Override
        } else {
            crate::key_vault::PersonalSource::Vault
        };
        if record.blob.is_none() && !required.contains(env) {
            continue;
        }
        personal.insert_unified(
            env,
            read_value(root, &store, id)?.to_string(),
            source,
            id,
            id,
            &record.metadata.note,
        );
    }
    Ok(personal)
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Notice {
    id: String,
    key_id: String,
    env_name: String,
    note: String,
    reason: String,
    created_at: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    complete: bool,
    snapshot_at: String,
    instance_id: String,
    user_id: String,
    keys: Vec<KeyMetadata>,
    notices: Vec<Notice>,
}
#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum ValueResult {
    Ok {
        #[serde(rename = "keyId")]
        key_id: String,
        revision: u64,
        value: String,
    },
    Revoked {
        #[serde(rename = "keyId")]
        key_id: String,
    },
    Deleted {
        #[serde(rename = "keyId")]
        key_id: String,
    },
    RevisionChanged {
        #[serde(rename = "keyId")]
        key_id: String,
        revision: u64,
    },
}
impl Drop for ValueResult {
    fn drop(&mut self) {
        if let Self::Ok { value, .. } = self {
            zeroize::Zeroize::zeroize(value);
        }
    }
}
#[derive(Deserialize)]
pub struct Values {
    values: Vec<ValueResult>,
}
#[derive(Deserialize)]
pub struct Health {
    #[serde(default)]
    capabilities: Vec<String>,
    instance: Option<crate::spaces::InstanceIdentity>,
}

pub(crate) async fn response<T: serde::de::DeserializeOwned>(
    request: reqwest::RequestBuilder,
) -> Result<T, String> {
    let mut reply = request
        .send()
        .await
        .map_err(|_| "KEY_NETWORK_ERROR: 无法连接钥匙服务")?;
    let status = reply.status();
    if reply.status() == reqwest::StatusCode::NO_CONTENT {
        return serde_json::from_value(serde_json::Value::Null)
            .map_err(|_| "钥匙响应格式无效".into());
    }
    let mut bytes = Zeroizing::new(Vec::new());
    while let Some(chunk) = reply.chunk().await.map_err(|_| "钥匙响应读取失败")? {
        if bytes.len() + chunk.len() > 8 * 1024 * 1024 {
            return Err("钥匙响应过大".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    if !status.is_success() {
        return Err(service_error(status.as_u16(), &bytes));
    }
    serde_json::from_slice(&bytes).map_err(|_| "钥匙响应格式无效".into())
}
pub(crate) fn service_error(status: u16, body: &[u8]) -> String {
    let parsed: serde_json::Value = serde_json::from_slice(body).unwrap_or_default();
    let reason = parsed["reasonCode"].as_str().unwrap_or("");
    // Preserve known server conflicts without forwarding arbitrary response text or values.
    let code = match reason {
        "KEY_REVISION_CONFLICT"
        | "KEY_OPERATION_CONFLICT"
        | "KEY_OWNER_REQUIRED"
        | "KEY_REVOKED"
        | "KEY_DELETED"
        | "KEY_REVISION_CHANGED"
        | "KEY_RUN_CONFLICT"
        | "DECLARATION_MISMATCH"
        | "KEY_TEAM_MEMBERSHIP_REQUIRED"
        | "KEY_RECIPIENT_UNAVAILABLE" => reason,
        _ => match status {
            401 => "UNAUTHORIZED",
            403 => "KEY_ACCESS_DENIED",
            404 => "KEY_SERVICE_UNAVAILABLE",
            409 => "KEY_REVISION_CONFLICT",
            _ => "KEY_SERVICE_UNAVAILABLE",
        },
    };
    format!("{status} {code}")
}
pub(crate) async fn capable(
    api: &RuntimeApi,
    session: &RuntimeSession,
    store: &mut Store,
) -> Result<bool, String> {
    let health: Health = response(api.client.get(api.url("/health")?)).await?;
    accept_health(health, session, store)
}
pub(crate) fn accept_health(
    health: Health,
    session: &RuntimeSession,
    store: &mut Store,
) -> Result<bool, String> {
    if !health.capabilities.iter().any(|c| c == CAPABILITY) {
        return Ok(false);
    }
    let instance = health.instance.ok_or("钥匙服务缺少实例身份")?;
    if let crate::spaces::Deployment::Selfhost {
        instance: expected, ..
    } = session.deployment()
    {
        if expected != &instance {
            return Err("钥匙服务实例身份不符".into());
        }
    }
    if store
        .instance_id
        .as_ref()
        .is_some_and(|id| id != &instance.id)
    {
        return Err("KEY_INSTANCE_CHANGED: 实例身份已轮换或恢复，请确认重置本地 cloud 缓存".into());
    }
    store.instance_id = Some(instance.id);
    Ok(true)
}

pub(crate) fn apply_snapshot(
    root: &Path,
    store: &mut Store,
    snapshot: Snapshot,
) -> Result<Vec<KeyMetadata>, String> {
    check_snapshot_watermark(root, store, &snapshot.snapshot_at)?;
    let accepted_at = snapshot.snapshot_at.clone();
    let needed = preview_snapshot(store, snapshot)?;
    // Commit removals before any download: B failing cannot retain revoked A.
    commit(root, store)?;
    write_snapshot_watermark(root, store, store.instance_id.as_deref(), &accepted_at)?;
    Ok(needed)
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotWatermark {
    space_id: String,
    user_id: String,
    incarnation: String,
    instance_id: String,
    snapshot_at: String,
}
pub(crate) fn check_snapshot_watermark(root: &Path, store: &Store, at: &str) -> Result<(), String> {
    let path = directory(root, &store.user_id).join("snapshot-watermark.json");
    if !path
        .try_exists()
        .map_err(|_| "KEY_SNAPSHOT_REJECTED: 无法读取同步游标")?
    {
        return Ok(());
    }
    let mark: SnapshotWatermark = runtime_env::read_private_json(&path)?;
    if mark.space_id != store.space_id || mark.user_id != store.user_id {
        return Err("KEY_SNAPSHOT_REJECTED: 同步游标身份不符".into());
    }
    if mark.incarnation != store.incarnation {
        return Ok(());
    }
    if store
        .instance_id
        .as_ref()
        .is_some_and(|id| id != &mark.instance_id)
    {
        return Err("KEY_INSTANCE_CHANGED: 同步游标实例不符，请确认重置云端缓存".into());
    }
    if mark.snapshot_at.as_str() > at {
        return Err("KEY_SNAPSHOT_REJECTED: 已丢弃过期快照".into());
    }
    Ok(())
}
pub(crate) fn write_snapshot_watermark(
    root: &Path,
    store: &Store,
    instance: Option<&str>,
    at: &str,
) -> Result<(), String> {
    let Some(instance) = instance else {
        return Ok(());
    };
    let path = directory(root, &store.user_id).join("snapshot-watermark.json");
    if path
        .try_exists()
        .map_err(|_| "KEY_SNAPSHOT_REJECTED: 无法检查同步游标")?
    {
        let old: SnapshotWatermark = runtime_env::read_private_json(&path)?;
        if old.incarnation == store.incarnation
            && old.instance_id == instance
            && old.snapshot_at == at
        {
            return Ok(());
        }
    }
    write_json(
        &path,
        &SnapshotWatermark {
            space_id: store.space_id.clone(),
            user_id: store.user_id.clone(),
            incarnation: store.incarnation.clone(),
            instance_id: instance.into(),
            snapshot_at: at.into(),
        },
    )
}
pub(crate) fn preview_snapshot(
    store: &mut Store,
    snapshot: Snapshot,
) -> Result<Vec<KeyMetadata>, String> {
    let mut preview = store.clone();
    let needed = merge_snapshot(&mut preview, snapshot)?;
    *store = preview;
    Ok(needed)
}
pub(crate) fn merge_snapshot(
    store: &mut Store,
    snapshot: Snapshot,
) -> Result<Vec<KeyMetadata>, String> {
    if !snapshot.complete
        || snapshot.user_id != store.user_id
        || Some(&snapshot.instance_id) != store.instance_id.as_ref()
        || snapshot.snapshot_at.len() != 24
        || !snapshot.snapshot_at.ends_with('Z')
        || store
            .snapshot_at
            .as_ref()
            .is_some_and(|at| at > &snapshot.snapshot_at)
    {
        return Err("KEY_SNAPSHOT_REJECTED: 钥匙快照不完整或身份已变化".into());
    }
    let mut ids = BTreeSet::new();
    for meta in &snapshot.keys {
        meta.validate(&store.user_id)?;
        if !ids.insert(meta.key_id.clone()) {
            return Err("钥匙快照编号重复".into());
        }
    }
    for (id, record) in &store.records {
        if record.sync_state == SyncState::Synced && !ids.contains(id) {
            store
                .invalidated
                .insert(id.clone(), "KEY_ACCESS_LOST".into());
        }
    }
    store
        .records
        .retain(|id, record| record.sync_state != SyncState::Synced || ids.contains(id));
    let mut needed = Vec::new();
    for meta in snapshot.keys {
        let previous = store.records.get(&meta.key_id);
        if previous.is_some_and(|r| {
            r.sync_state != SyncState::Synced
                || r.pending.as_ref().unwrap_or(&r.metadata).revision > meta.revision
        }) {
            return Err("KEY_REVISION_ROLLBACK: 实例修订已回退，请确认重置本地 cloud 缓存".into());
        }
        store.invalidated.remove(&meta.key_id);
        let ready = previous.is_some_and(|r| {
            r.metadata.revision == meta.revision
                && r.metadata.env_name == meta.env_name
                && r.blob.is_some()
        });
        if !ready {
            needed.push(meta.clone());
        }
        if let Some(previous) = previous.filter(|r| r.blob.is_some() && !ready) {
            let mut record = previous.clone();
            record.metadata.sources = meta.sources.clone();
            record.pending = Some(meta.clone());
            store.records.insert(meta.key_id.clone(), record);
            continue;
        }
        let blob = previous.and_then(|r| r.blob.clone());
        store.records.insert(
            meta.key_id.clone(),
            Record {
                metadata: meta,
                sync_state: SyncState::Synced,
                blob,
                pending: None,
            },
        );
    }
    for notice in snapshot.notices {
        store.notices.insert(notice.id.clone(), notice);
    }
    store.snapshot_at = Some(snapshot.snapshot_at);
    store.authorization_ready = true;
    Ok(needed)
}

pub(crate) fn apply_download(
    root: &Path,
    store: &mut Store,
    chunk: &[KeyMetadata],
    results: &Values,
) -> Result<(), String> {
    let expected: BTreeMap<_, _> = chunk.iter().map(|m| (m.key_id.as_str(), m)).collect();
    // Process explicit loss before validating other values in this response.
    for item in &results.values {
        if let ValueResult::Revoked { key_id } | ValueResult::Deleted { key_id } = item {
            if expected.contains_key(key_id.as_str()) {
                store.records.remove(key_id);
                store.invalidated.insert(
                    key_id.clone(),
                    if matches!(item, ValueResult::Deleted { .. }) {
                        "KEY_DELETED"
                    } else {
                        "KEY_REVOKED"
                    }
                    .into(),
                );
                commit(root, store)?;
            }
        }
    }
    let mut seen = BTreeSet::new();
    let mut changed = false;
    for item in &results.values {
        let id = match item {
            ValueResult::Ok { key_id, .. }
            | ValueResult::Revoked { key_id }
            | ValueResult::Deleted { key_id }
            | ValueResult::RevisionChanged { key_id, .. } => key_id,
        };
        let meta = expected
            .get(id.as_str())
            .ok_or("钥匙取值响应包含未知对象")?;
        if !seen.insert(id) {
            return Err("钥匙取值响应重复".into());
        }
        match item {
            ValueResult::Ok {
                revision, value, ..
            } => {
                if revision != &meta.revision {
                    return Err("钥匙取值修订不符".into());
                }
                if !store.records.contains_key(id) {
                    return Err("钥匙取值已过期".into());
                }
                put_value(root, store, (*meta).clone(), SyncState::Synced, value)?;
            }
            ValueResult::RevisionChanged { revision, .. } => {
                let _ = revision;
                changed = true;
            }
            _ => {}
        }
    }
    if seen.len() != expected.len() {
        return Err("钥匙取值响应不完整".into());
    }
    commit(root, store)?;
    if changed {
        return Err("KEY_REVISION_CHANGED: 钥匙已更新，请重新同步".into());
    }
    Ok(())
}

pub fn prepare_inactive_migration_at(
    home: &Path,
    current: &RuntimeSession,
    deployment: crate::spaces::Deployment,
    user: &str,
) -> Result<(), String> {
    let _session = runtime_env::acquire_current_session_lease_at(home, current)?
        .ok_or(crate::spaces::STALE)?;
    let source = RuntimeSession::migration_identity(deployment, user);
    let root = source.storage_root(home);
    // The source key lease is released before taking the target key lease.
    let _keys = runtime_env::acquire_key_lock_at(&root, user)?;
    migrate(
        &root,
        &root.join("envs"),
        &crate::workspace::WorkspacePaths::new(home, &source)?.skills(),
        &source,
    )
}
pub async fn sync_at(home: &Path, expected: &RuntimeSession) -> Result<Vec<KeyRow>, String> {
    let first = sync_once_at(home, expected).await;
    if first
        .as_ref()
        .err()
        .is_some_and(|e| e.starts_with("KEY_CACHE_CHANGED"))
    {
        sync_once_at(home, expected).await
    } else {
        first
    }
}
pub(crate) async fn sync_once_at(
    home: &Path,
    expected: &RuntimeSession,
) -> Result<Vec<KeyRow>, String> {
    let mut ctx = Context::capture_async(home, expected).await?;
    if ctx.local() || expected.auth_token().is_none() {
        return Ok(ctx.store.rows());
    }
    let service = SessionService::for_session(home, expected).await?;
    let rows = sync_with(&mut ctx, &service).await?;
    // Selection sync is metadata-only and cannot prevent revocation/value refresh above.
    let _ = key_resolver::sync_selections(home, expected).await;
    Ok(rows)
}
pub(crate) async fn sync_with(
    ctx: &mut Context,
    service: &impl SyncService,
) -> Result<Vec<KeyRow>, String> {
    // Fetch without a key lease; every apply below rechecks session, instance and local epoch.
    if !accept_health(service.health().await?, &ctx.session, &mut ctx.store)? {
        let cloud = ctx
            .store
            .records
            .values()
            .any(|r| r.sync_state == SyncState::Synced);
        ctx.locked(|root, store| {
            for r in store.records.values_mut() {
                if r.sync_state == SyncState::PendingUpload {
                    r.sync_state = SyncState::ServerUpgradeRequired;
                }
            }
            commit(root, store)
        })?;
        return if cloud {
            Err(UPGRADE.into())
        } else {
            Ok(ctx.store.rows())
        };
    }
    // Recover accepted operations before their server IDs can arrive in the snapshot.
    resume_uploads(ctx, service).await?;
    let snapshot = service.snapshot().await?;
    let needed = ctx.locked(|root, store| {
        for r in store.records.values_mut() {
            if r.sync_state == SyncState::ServerUpgradeRequired {
                r.sync_state = SyncState::PendingUpload;
            }
        }
        apply_snapshot(root, store, snapshot)
    })?;
    // Journal pending account keys before any POST; retries keep the same operation ID.
    let pending: Vec<_> = ctx
        .store
        .records
        .iter()
        .filter(|(id, r)| {
            r.metadata.is_owner
                && ctx.store.uploads.get(*id).is_none_or(|upload| {
                    upload.parked_reason.as_ref().is_some_and(|reason| {
                        !reason.contains("KEY_OPERATION_CONFLICT")
                            && !reason.contains("KEY_DELETED")
                            && Some(&upload.instance_id) == ctx.store.instance_id.as_ref()
                            && upload.revision == r.metadata.revision
                    })
                })
                && matches!(
                    r.sync_state,
                    SyncState::PendingUpload | SyncState::ServerUpgradeRequired
                )
        })
        .map(|(id, _)| id.clone())
        .collect();
    let instance = ctx.store.instance_id.clone().ok_or("服务器实例未确认")?;
    queue_uploads(ctx, &instance, &pending)?;
    resume_uploads(ctx, service).await?;
    for chunk in needed.chunks(100) {
        let values = service.values(chunk).await?;
        ctx.locked(|root, store| apply_download(root, store, chunk, &values))?;
    }
    let confirmed: Vec<_> = ctx
        .store
        .uploads
        .iter()
        .filter(|(_, u)| Some(&u.instance_id) == ctx.store.instance_id.as_ref())
        .filter_map(|(id, u)| u.confirmed.as_ref().map(|m| (id.clone(), m.clone())))
        .collect();
    for (local, confirmed) in confirmed {
        if let Some(record) = ctx.store.records.get(&confirmed.key_id).filter(|r| {
            r.metadata.is_owner
                && r.metadata.env_name == confirmed.env_name
                && r.sync_state == SyncState::Synced
                && r.pending.is_none()
        }) {
            let metadata = record.metadata.clone();
            ctx.locked(|root, store| {
                let value = read_value(root, store, &metadata.key_id)?;
                merge_uploaded(root, store, &local, metadata, &value)
            })?;
        }
    }
    let notices: Vec<_> = ctx
        .store
        .notices
        .keys()
        .filter(|id| !ctx.store.notice_acks.contains(*id))
        .cloned()
        .collect();
    for chunk in notices.chunks(100) {
        service.ack(chunk).await?;
        ctx.locked(|root, store| {
            // Delivery acknowledgement is not a user read receipt; retain the local inbox.
            store.notice_acks.extend(chunk.iter().cloned());
            commit(root, store)
        })?;
    }
    Ok(ctx.store.rows())
}
pub(crate) fn queue_uploads(
    ctx: &mut Context,
    instance: &str,
    ids: &[String],
) -> Result<(), String> {
    ctx.locked(|root, store| {
        for id in ids {
            let id = canonical_id(store, id);
            let record = owned(store, &id)?;
            if record.sync_state == SyncState::Synced {
                continue;
            }
            if record.sync_state == SyncState::LocalOnly {
                return Err("仅本机钥匙不能在此实例上传".into());
            }
            let upload = store.uploads.entry(id).or_insert_with(|| Upload {
                operation_id: uuid::Uuid::new_v4().to_string(),
                instance_id: instance.into(),
                revision: record.metadata.revision,
                parked_reason: None,
                confirmed: None,
            });
            upload.parked_reason = None;
            if upload.instance_id != instance || upload.revision != record.metadata.revision {
                return Err("上传确认已变化，请检查本机钥匙".into());
            }
        }
        commit(root, store)
    })
}
#[cfg(test)]
thread_local! { static FAIL_UPLOAD_POST: std::cell::Cell<bool> = const { std::cell::Cell::new(false) }; }
pub(crate) async fn resume_uploads(
    ctx: &mut Context,
    service: &impl SyncService,
) -> Result<(), String> {
    let ids: Vec<_> = ctx.store.uploads.keys().cloned().collect();
    for id in ids {
        if ctx
            .store
            .uploads
            .get(&id)
            .is_some_and(|u| u.parked_reason.is_some())
        {
            continue;
        }
        if let Err(error) = resume_one_upload(ctx, service, &id).await {
            #[cfg(test)]
            if error.starts_with("injected upload crash") {
                return Err(error);
            }
            ctx.locked(|root, store| {
                if let Some(upload) = store.uploads.get_mut(&id) {
                    upload.parked_reason = Some(error.clone());
                }
                commit(root, store)
            })?;
        }
    }
    Ok(())
}
pub(crate) async fn resume_one_upload(
    ctx: &mut Context,
    service: &impl SyncService,
    id: &str,
) -> Result<(), String> {
    if ctx
        .store
        .uploads
        .get(id)
        .is_some_and(|u| u.confirmed.is_some())
    {
        return Ok(());
    }
    let plan = ctx.locked(|root, store| {
        let upload = store.uploads.get(id).ok_or("上传记录缺失")?;
        if Some(&upload.instance_id) != store.instance_id.as_ref() {
            return Err("上传目标实例已变化，请确认重置缓存".into());
        }
        let record = owned(store, id)?;
        if record.metadata.revision != upload.revision {
            return Err("已确认上传的值已变化".into());
        }
        Ok(CreatePlan {
            operation_id: upload.operation_id.clone(),
            metadata: record.metadata,
            value: read_value(root, store, id)?,
        })
    })?;
    let metadata = service.create(&plan).await?;
    metadata.validate(ctx.session.user_id())?;
    if !metadata.is_owner || metadata.env_name != plan.metadata.env_name {
        return Err("上传确认不符".into());
    }

    ctx.locked(|root, store| {
        store.uploads.get_mut(id).ok_or("上传记录缺失")?.confirmed = Some(metadata.clone());
        commit(root, store)
    })?;
    #[cfg(test)]
    if FAIL_UPLOAD_POST.with(|fail| fail.replace(false)) {
        return Err("injected upload crash after POST".into());
    }
    ctx.locked(|root, store| merge_uploaded(root, store, id, metadata, &plan.value))?;
    Ok(())
}
pub(crate) fn merge_uploaded(
    root: &Path,
    store: &mut Store,
    old: &str,
    metadata: KeyMetadata,
    value: &str,
) -> Result<(), String> {
    let id = metadata.key_id.clone();
    put_value(root, store, metadata, SyncState::Synced, value)?;
    for mapped in store.legacy.values_mut() {
        if mapped == old {
            *mapped = id.clone();
        }
    }
    store.legacy.insert(format!("local/{old}"), id.clone());
    if old != id {
        if let Some(tags) = store.tags.remove(old) {
            store.tags.insert(id.clone(), tags);
        }
    }
    for selections in store.selections.values_mut() {
        for selection in selections.values_mut() {
            if selection.key_id == old {
                selection.key_id = id.clone();
            }
        }
    }
    for selection in store.selection_uploads.values_mut() {
        if selection.key_id == old {
            selection.key_id = id.clone();
        }
    }
    if let Some(allow) = store.allowed.remove(old) {
        store.allowed.entry(id.clone()).or_default().extend(allow);
    }
    if let Some(block) = store.blocked.remove(old) {
        store.blocked.entry(id.clone()).or_default().extend(block);
    }
    if store.auto_allowed.remove(old) {
        store.auto_allowed.insert(id.clone());
    }
    if let Some(excluded) = store.auto_allow_excluded.remove(old) {
        store
            .auto_allow_excluded
            .entry(id.clone())
            .or_default()
            .extend(excluded);
    }
    if let Some(once) = store.once_allowed.remove(old) {
        store
            .once_allowed
            .entry(id.clone())
            .or_default()
            .extend(once);
    }
    if old != id {
        for permissions in store.human_permissions.values_mut() {
            if let Some(mut permission) = permissions.remove(old) {
                permission.invalidate_key();
                permissions.entry(id.clone()).or_insert(permission);
            }
        }
        store.records.remove(old);
    }
    store.uploads.remove(old);
    commit(root, store)
}
pub(crate) fn canonical_id(store: &Store, id: &str) -> String {
    store
        .legacy
        .get(&format!("local/{id}"))
        .cloned()
        .unwrap_or_else(|| id.into())
}

pub struct Context {
    home: PathBuf,
    session: RuntimeSession,
    root: PathBuf,
    store: Store,
}
impl Context {
    async fn open(
        space: &crate::server_request::SpaceHandle,
        account: &str,
    ) -> Result<Self, String> {
        Self::open_at(&crate::skillhub_dir(), space, account).await
    }
    async fn open_at(
        home: &Path,
        space: &crate::server_request::SpaceHandle,
        account: &str,
    ) -> Result<Self, String> {
        let home = home.to_path_buf();
        let space = space.clone();
        let account = account.to_owned();
        tokio::task::spawn_blocking(move || Self::open_blocking_at(&home, &space, &account))
            .await
            .map_err(|_| "钥匙库任务中断")?
    }
    fn open_blocking_at(
        home: &Path,
        space: &crate::server_request::SpaceHandle,
        account: &str,
    ) -> Result<Self, String> {
        let session = runtime_env::runtime_session_snapshot_at(home)?;
        crate::spaces::require_handle(&session, space)?;
        if session.user_id() != account {
            return Err(crate::spaces::STALE.into());
        }
        Self::capture(home, session)
    }
    fn capture(home: &Path, session: RuntimeSession) -> Result<Self, String> {
        crate::key_vault::ensure_vault_migrated_for_at(
            home,
            &home.join("envs"),
            session.user_id(),
            Some(&session),
        )?;
        let _lease = runtime_env::acquire_current_session_lease_at(home, &session)?
            .ok_or(crate::spaces::STALE)?;
        let root = session.storage_root(home);
        let _writer = runtime_env::acquire_key_lock_at(&root, session.user_id())?;
        let store = load(&root, session.user_id())?;
        if !store.migrated || store.space_id != session.space_id() {
            return Err("KEY_MIGRATION_REQUIRED".into());
        }
        Ok(Self {
            home: home.to_path_buf(),
            session,
            root,
            store,
        })
    }
    async fn capture_async(home: &Path, session: &RuntimeSession) -> Result<Self, String> {
        let home = home.to_path_buf();
        let session = session.clone();
        tokio::task::spawn_blocking(move || Self::capture(&home, session))
            .await
            .map_err(|_| "钥匙任务中断")?
    }
    fn locked<T>(
        &mut self,
        action: impl FnOnce(&Path, &mut Store) -> Result<T, String>,
    ) -> Result<T, String> {
        // Lock order is always session → account keys; no network I/O inside this scope.
        let home = self.home.clone();
        self.locked_at(&home, action)
    }
    fn locked_at<T>(
        &mut self,
        home: &Path,
        action: impl FnOnce(&Path, &mut Store) -> Result<T, String>,
    ) -> Result<T, String> {
        let _session = runtime_env::acquire_current_session_lease_at(home, &self.session)?
            .ok_or(crate::spaces::STALE)?;
        let _keys = runtime_env::acquire_key_lock_at(&self.root, self.session.user_id())?;
        let mut current = load(&self.root, self.session.user_id())?;
        if current.epoch != self.store.epoch
            || current.incarnation != self.store.incarnation
            || current.space_id != self.store.space_id
        {
            return Err(
                "KEY_CACHE_CHANGED: 本机钥匙已变化，请重试；实例恢复后请确认重置缓存".into(),
            );
        }
        if current.instance_id.is_some() && current.instance_id != self.store.instance_id {
            return Err("KEY_INSTANCE_CHANGED: 实例身份已变化，请确认重置本地缓存".into());
        }
        current.instance_id = self.store.instance_id.clone();
        current.material = self.store.material.clone();
        let result = action(&self.root, &mut current);
        if result.is_ok() {
            self.store = current;
        } else {
            self.store = load(&self.root, self.session.user_id())?;
        }
        result
    }
    fn local(&self) -> bool {
        matches!(self.session.deployment(), crate::spaces::Deployment::Local)
    }
    fn token(&self) -> Result<&str, String> {
        self.session.auth_token().ok_or_else(|| "请先登录".into())
    }
    async fn api(&mut self) -> Result<RuntimeApi, String> {
        let api = RuntimeApi::for_session(&self.session).await?;
        if !capable(&api, &self.session, &mut self.store).await? {
            return Err(UPGRADE.into());
        }
        self.token()?;
        Ok(api)
    }
}

pub(crate) fn validate_id(id: &str) -> Result<(), String> {
    runtime_env::validate_user_id(id)
}
pub(crate) fn owned(store: &Store, id: &str) -> Result<Record, String> {
    validate_id(id)?;
    let record = store.records.get(id).ok_or("原钥匙不可用")?;
    if !record.metadata.is_owner {
        return Err("KEY_OWNER_REQUIRED".into());
    }
    Ok(record.clone())
}

pub async fn sync_unified_keys(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
) -> Result<Vec<KeyRow>, String> {
    let home = crate::skillhub_dir();
    let session = runtime_env::runtime_session_snapshot_at(&home)?;
    crate::spaces::require_handle(&session, &space)?;
    if session.user_id() != account_user_id {
        return Err(crate::spaces::STALE.into());
    }
    sync_at(&home, &session).await
}

pub async fn list_unified_keys(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
) -> Result<Vec<ui::UiKeyRow>, String> {
    Context::open(&space, &account_user_id)
        .await?
        .locked(|root, store| Ok(ui::rows(root, store)))
}

pub(crate) async fn retry_cache<T, F, Fut>(mut attempt: F) -> Result<T, String>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T, String>>,
{
    let result = attempt().await;
    if result
        .as_ref()
        .err()
        .is_some_and(|e| e.starts_with("KEY_CACHE_CHANGED"))
    {
        attempt().await
    } else {
        result
    }
}
pub(crate) fn row(store: &Store, id: &str) -> Result<KeyRow, String> {
    let record = store.records.get(id).ok_or("原钥匙不可用")?;
    Ok(KeyRow {
        tags: store.tags.get(id).cloned().unwrap_or_default(),
        metadata: record.pending.as_ref().unwrap_or(&record.metadata).clone(),
        sync_state: record.sync_state.clone(),
        value_ready: record.blob.is_some() && record.pending.is_none(),
        upload_error: store.uploads.get(id).and_then(|u| u.parked_reason.clone()),
    })
}
pub async fn write_personal(
    space: crate::server_request::SpaceHandle,
    account: Option<String>,
    skill: Option<String>,
    env: String,
    note: String,
    value: String,
    edit: Option<String>,
) -> Result<KeyRow, String> {
    let value = Zeroizing::new(value);
    retry_cache(|| {
        write_personal_once(
            space.clone(),
            account.clone(),
            skill.clone(),
            env.clone(),
            note.clone(),
            value.to_string(),
            edit.clone(),
        )
    })
    .await
}
pub(crate) async fn write_personal_once(
    space: crate::server_request::SpaceHandle,
    account: Option<String>,
    skill: Option<String>,
    env: String,
    note: String,
    value: String,
    edit: Option<String>,
) -> Result<KeyRow, String> {
    let value = Zeroizing::new(value);
    let session = runtime_env::runtime_session_snapshot()?;
    crate::spaces::require_handle(&session, &space)?;
    if account.as_deref().is_some_and(|id| id != session.user_id()) {
        return Err(crate::spaces::STALE.into());
    }
    let mut ctx = Context::open(&space, session.user_id()).await?;
    let selected = if let Some(edit) = edit.as_deref() {
        Some(compat::resolve(&ctx.store, &env, Some(edit))?)
    } else {
        if let Some(skill) = skill.as_deref() {
            compat::fill_target(&ctx.root, &ctx.store, skill, &env)?
        } else {
            None
        }
    };
    if let Some(id) = selected {
        if let Some(record) = ctx.store.records.get(&id).filter(|r| r.metadata.is_owner) {
            let revision = record.metadata.revision;
            let result =
                update_in_context(&mut ctx, &id, revision, None, None, Some(value)).await?;
            if let Some(skill) = skill.as_deref() {
                ctx.locked(|root, store| {
                    compat::select(root, store, skill, &env, &id)?;
                    runtime_env::set_personal_source_at(root, &store.user_id, skill, &env)?;
                    store.blocked.entry(id.clone()).or_default().remove(skill);
                    store
                        .allowed
                        .entry(id.clone())
                        .or_default()
                        .insert(skill.into());
                    commit(root, store)
                })?;
            }
            return Ok(result);
        }
        if edit.is_some() {
            return Err("KEY_OWNER_REQUIRED".into());
        }
    }
    let id = ctx.locked(|root, store| {
        let id = compat::add(root, store, &env, &note, &value, skill.as_deref())?;
        commit(root, store)?;
        Ok(id)
    })?;
    upload_new_keys(&mut ctx, std::slice::from_ref(&id)).await?;
    row(&ctx.store, &canonical_id(&ctx.store, &id))
}

pub(crate) async fn upload_new_keys(ctx: &mut Context, ids: &[String]) -> Result<(), String> {
    if !ctx.local() && ctx.session.auth_token().is_some() {
        if let Ok(api) = RuntimeApi::for_session(&ctx.session).await {
            let service = HttpService {
                api,
                token: ctx.token()?.into(),
            };
            if let Ok(health) = service.health().await {
                if accept_health(health, &ctx.session, &mut ctx.store).unwrap_or(false) {
                    let instance = ctx.store.instance_id.clone().ok_or("实例身份缺失")?;
                    queue_uploads(ctx, &instance, ids)?;
                    // A failed online create remains explicitly pending; it is never reported as synced.
                    let _ = resume_uploads(ctx, &service).await;
                }
            }
        }
    }
    Ok(())
}
pub async fn rename_personal(
    space: crate::server_request::SpaceHandle,
    account: Option<String>,
    env: String,
    variant: String,
    note: String,
) -> Result<(), String> {
    let session = runtime_env::runtime_session_snapshot()?;
    let mut ctx = Context::open(&space, account.as_deref().unwrap_or(session.user_id())).await?;
    let id = compat::resolve(&ctx.store, &env, Some(&variant))?;
    let revision = owned(&ctx.store, &id)?.metadata.revision;
    update_in_context(&mut ctx, &id, revision, None, Some(note), None)
        .await
        .map(|_| ())
}
pub async fn copy_personal_aliases(
    space: crate::server_request::SpaceHandle,
    account: Option<String>,
    env: String,
    variant: Option<String>,
    aliases: Vec<String>,
) -> Result<(), String> {
    let session = runtime_env::runtime_session_snapshot()?;
    let mut ctx = Context::open(&space, account.as_deref().unwrap_or(session.user_id())).await?;
    let id = compat::resolve(&ctx.store, &env, variant.as_deref())?;
    owned(&ctx.store, &id)?;
    let value = ctx.locked(|root, store| read_value(root, store, &id))?;
    let ids = ctx.locked(|root, store| {
        let mut ids = Vec::new();
        for alias in aliases {
            if alias == env {
                return Err("请选择不同的变量名".into());
            }
            ids.push(compat::add(
                root,
                store,
                &alias,
                "独立更新（原别名）",
                &value,
                None,
            )?);
        }
        commit(root, store)?;
        Ok(ids)
    })?;
    upload_new_keys(&mut ctx, &ids).await?;
    Ok(())
}
pub async fn delete_personal(
    space: crate::server_request::SpaceHandle,
    account: Option<String>,
    env: String,
    variant: Option<String>,
) -> Result<(), String> {
    let session = runtime_env::runtime_session_snapshot()?;
    let ctx = Context::open(&space, account.as_deref().unwrap_or(session.user_id())).await?;
    let id = compat::resolve(&ctx.store, &env, variant.as_deref())?;
    delete_unified_key(space, ctx.session.user_id().into(), id).await
}
pub fn runtime_watch_at(
    root: &Path,
    user: &str,
    skill: &str,
    envs: &BTreeSet<String>,
    ids: &[String],
) -> Result<serde_json::Value, String> {
    if exists(root, user)? {
        let store = load(root, user)?;
        let records:BTreeMap<_,_>=ids.iter().map(|id|(id,serde_json::json!({"record":store.records.get(id),"allowed":store.allowed.get(id),"blocked":store.blocked.get(id),"auto":store.auto_allowed.contains(id),"ownerAutoAllow":store.owner_auto_allow,"autoExcluded":store.auto_allow_excluded.get(id)}))).collect();
        let selections: BTreeMap<_, _> = store
            .selections
            .get(skill)
            .into_iter()
            .flat_map(|s| s.iter())
            .filter(|(env, _)| envs.contains(*env))
            .collect();
        Ok(
            serde_json::json!({"generation":store.key_generation,"records":records,"selections":selections}),
        )
    } else {
        use sha2::{Digest, Sha256};
        let choices = runtime_env::personal_variant_choices_at(root, user, skill);
        let personal = crate::key_vault::read_personal_values_at(
            root,
            &root.join("envs"),
            user,
            skill,
            envs,
            &choices,
        )?;
        let bytes =
            Zeroizing::new(serde_json::to_vec(personal.values()).map_err(|_| "旧钥匙状态无效")?);
        Ok(serde_json::json!({"legacyHash":format!("{:x}",Sha256::digest(&bytes))}))
    }
}
pub fn native_value_at(
    root: &Path,
    user: &str,
    env: &str,
    variant: Option<&str>,
) -> Result<String, String> {
    let _keys = runtime_env::acquire_key_lock_at(root, user)?;
    let store = load(root, user)?;
    let id = compat::resolve(&store, env, variant)?;
    owned(&store, &id)?;
    Ok(read_value(root, &store, &id)?.to_string())
}
pub fn team_alias_value_at(
    root: &Path,
    user: &str,
    team: &str,
    env: &str,
) -> Result<String, String> {
    let _keys = runtime_env::acquire_key_lock_at(root, user)?;
    let store = load(root, user)?;
    let candidates: Vec<_> = store
        .records
        .values()
        .filter(|r| {
            r.metadata.is_owner
                && r.metadata.env_name == env
                && r.metadata
                    .grants
                    .iter()
                    .any(|g| g.team.as_ref().is_some_and(|t| t.id == team))
        })
        .collect();
    let [record] = candidates.as_slice() else {
        return Err(
            "NEEDS_CHOICE: 请先选择本人已共享给此团队的独立钥匙；同名多把不会自动替换".into(),
        );
    };
    Ok(read_value(root, &store, &record.metadata.key_id)?.to_string())
}
pub async fn team_capability(
    session: &runtime_env::AuthorizedRuntimeSession,
) -> Result<(), String> {
    let api = RuntimeApi::for_session(&session.session).await?;
    let mut store = Store::new(session.session.space_id(), &session.user_id);
    if !capable(&api, &session.session, &mut store).await? {
        return Err(UPGRADE.into());
    }
    Ok(())
}
pub async fn share_team_value(
    session: &runtime_env::AuthorizedRuntimeSession,
    team: &str,
    env: &str,
    value: &str,
) -> Result<crate::team_keys::TeamKeyWrite, String> {
    // The caller only needs the lease while reading the native value, never during HTTP.
    session.release_for_network()?;
    let mut attempts = 0;
    loop {
        let mut ctx = Context::capture_async(&session.home, &session.session).await?;
        let api = ctx.api().await?;
        let service = HttpService {
            api,
            token: ctx.token()?.into(),
        };
        match write_team(&mut ctx, &service, team, env, value).await {
            Err(error) if attempts == 0 && error.starts_with("KEY_CACHE_CHANGED") => {
                attempts += 1;
            }
            result => return result,
        }
    }
}
pub(crate) fn team_operation_id(store: &Store, team: &str, env: &str) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let bytes = serde_json::to_vec(&(
        &store.space_id,
        &store.instance_id,
        &store.user_id,
        team,
        env,
    ))
    .map_err(|_| "共享身份无效")?;
    let digest = Sha256::digest(bytes);
    let mut id = [0u8; 16];
    id.copy_from_slice(&digest[..16]);
    id[6] = (id[6] & 0x0f) | 0x50;
    id[8] = (id[8] & 0x3f) | 0x80;
    Ok(uuid::Uuid::from_bytes(id).to_string())
}
pub(crate) async fn write_team(
    ctx: &mut Context,
    service: &impl SyncService,
    team: &str,
    env: &str,
    value: &str,
) -> Result<crate::team_keys::TeamKeyWrite, String> {
    validate_id(team)?;
    if !runtime_env::valid_env_key(env) || !runtime_env::valid_personal_value(value) {
        return Err("钥匙名称或值无效".into());
    }
    let remote = service.list().await?;
    for meta in &remote {
        meta.validate(ctx.session.user_id())?;
    }
    let shared: Vec<_> = remote
        .iter()
        .filter(|m| {
            m.is_owner
                && m.env_name == env
                && m.grants
                    .iter()
                    .any(|g| g.team.as_ref().is_some_and(|t| t.id == team))
        })
        .collect();
    if shared.len() > 1 {
        return Err("NEEDS_CHOICE: 同名有多把本人团队钥匙，请按 keyId 选择".into());
    }
    let slot = serde_json::to_string(&(team, env)).map_err(|_| "共享身份无效")?;
    let known = shared.first().copied().or_else(|| {
        ctx.store.team_operations.get(&slot).and_then(|id| {
            let canonical = canonical_id(&ctx.store, id);
            let known = ctx
                .store
                .uploads
                .get(id)
                .and_then(|u| u.confirmed.as_ref())
                .map_or(canonical, |m| m.key_id.clone());
            remote
                .iter()
                .find(|m| m.key_id == known && m.is_owner && m.env_name == env)
        })
    });
    let id = if let Some(metadata) = known {
        let updated = service.update(metadata, value).await?;
        updated.validate(ctx.session.user_id())?;
        if !updated.is_owner
            || updated.key_id != metadata.key_id
            || updated.env_name != env
            || updated.revision <= metadata.revision
        {
            return Err("钥匙更新确认不符".into());
        }
        let id = updated.key_id.clone();
        ctx.locked(|root, store| {
            let original = store.team_operations.get(&slot).cloned().filter(|local| {
                store
                    .uploads
                    .get(local)
                    .and_then(|u| u.confirmed.as_ref())
                    .is_some_and(|m| m.key_id == id)
            });
            if let Some(original) = original {
                merge_uploaded(root, store, &original, updated, value)
            } else {
                put_value(root, store, updated, SyncState::Synced, value)?;
                commit(root, store)
            }
        })?;
        id
    } else {
        let local = ctx.locked(|root, store| {
            if let Some(id) = store.team_operations.get(&slot) {
                let id = canonical_id(store, id);
                let record = owned(store, &id)?;
                if record.sync_state == SyncState::Synced {
                    return Err("KEY_DELETED: 原团队钥匙已不在授权清单，不自动重建".into());
                }
                return Ok(id);
            }
            let operation_id = team_operation_id(store, team, env)?;
            let instance_id = store.instance_id.clone().ok_or("实例身份缺失")?;
            let id = compat::add(root, store, env, "由你创建并共享给团队", value, None)?;
            store.team_operations.insert(slot.clone(), id.clone());
            store.uploads.insert(
                id.clone(),
                Upload {
                    operation_id,
                    instance_id,
                    revision: 1,
                    parked_reason: None,
                    confirmed: None,
                },
            );
            commit(root, store)?;
            Ok(id)
        })?;
        if let Err(error) = resume_one_upload(ctx, service, &local).await {
            ctx.locked(|root, store| {
                if let Some(u) = store.uploads.get_mut(&local) {
                    u.parked_reason = Some(error.clone());
                }
                commit(root, store)
            })?;
            return Err(error);
        }
        let id = canonical_id(&ctx.store, &local);
        let old = ctx.locked(|root, store| read_value(root, store, &id))?;
        if old.as_str() != value {
            let metadata = owned(&ctx.store, &id)?.metadata;
            let updated = service.update(&metadata, value).await?;
            updated.validate(ctx.session.user_id())?;
            if updated.key_id != id
                || updated.env_name != env
                || updated.revision <= metadata.revision
                || !updated.is_owner
            {
                return Err("钥匙更新确认不符".into());
            }
            ctx.locked(|root, store| {
                put_value(root, store, updated, SyncState::Synced, value)?;
                commit(root, store)
            })?;
        }
        id
    };
    let metadata = service.grant(&id, team).await?;
    metadata.validate(ctx.session.user_id())?;
    if metadata.key_id != id || !metadata.is_owner || metadata.env_name != env {
        return Err("钥匙共享确认不符".into());
    }
    let revision = metadata.revision;
    ctx.locked(|root, store| {
        let record = store.records.get_mut(&id).ok_or("原钥匙不可用")?;
        if record.metadata.revision == revision {
            record.metadata = metadata;
        } else if revision > record.metadata.revision {
            record.pending = Some(metadata);
        } else {
            return Err("KEY_REVISION_ROLLBACK: 请确认服务器状态后重置云端缓存".into());
        }
        store.team_operations.insert(slot, id.clone());
        commit(root, store)
    })?;
    Ok(crate::team_keys::TeamKeyWrite {
        key: env.into(),
        team_id: team.into(),
        revision: u32::try_from(revision).map_err(|_| "钥匙修订无效")?,
        holder_id: ctx.session.user_id().into(),
        updated_at: String::new(),
    })
}

pub(crate) fn local_metadata(user: &str, id: &str, env: &str, note: &str) -> KeyMetadata {
    KeyMetadata {
        key_id: id.into(),
        env_name: env.into(),
        note: note.into(),
        revision: 1,
        owner: Person {
            id: user.into(),
            display_name: String::new(),
        },
        is_owner: true,
        sources: vec![Source::Owner],
        grants: Vec::new(),
        status: None,
    }
}
pub async fn create_unified_key(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    operation_id: String,
    env_name: String,
    note: String,
    value: String,
) -> Result<KeyRow, String> {
    create_secret_key(
        space,
        account_user_id,
        operation_id,
        env_name,
        note,
        Zeroizing::new(value),
    )
    .await
}

pub(crate) fn read_owned_source_value(
    root: &Path,
    store: &Store,
    source_key_id: &str,
) -> Result<Zeroizing<String>, String> {
    let record = owned(store, source_key_id)?;
    if record.blob.is_none() {
        return Err("KEY_VALUE_NOT_READY: 源钥匙尚未同步完成，无法复制".into());
    }
    read_value(root, store, source_key_id)
}

pub async fn create_unified_key_from_existing(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    operation_id: String,
    source_key_id: String,
    env_name: String,
    note: String,
) -> Result<KeyRow, String> {
    create_key_from_existing_at(
        &crate::skillhub_dir(),
        space,
        account_user_id,
        operation_id,
        source_key_id,
        env_name,
        note,
    )
    .await
}

pub(crate) async fn create_key_from_existing_at(
    home: &Path,
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    operation_id: String,
    source_key_id: String,
    env_name: String,
    note: String,
) -> Result<KeyRow, String> {
    validate_id(&operation_id)?;
    validate_id(&source_key_id)?;
    let mut ctx = Context::open_at(home, &space, &account_user_id).await?;
    let value = ctx.locked(|root, store| read_owned_source_value(root, store, &source_key_id))?;
    create_secret_key_at(
        home,
        space,
        account_user_id,
        operation_id,
        env_name,
        note,
        value,
    )
    .await
}

pub async fn create_secret_key(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    operation_id: String,
    env_name: String,
    note: String,
    value: Zeroizing<String>,
) -> Result<KeyRow, String> {
    create_secret_key_at(
        &crate::skillhub_dir(),
        space,
        account_user_id,
        operation_id,
        env_name,
        note,
        value,
    )
    .await
}

pub(crate) async fn create_secret_key_at(
    home: &Path,
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    operation_id: String,
    env_name: String,
    note: String,
    value: Zeroizing<String>,
) -> Result<KeyRow, String> {
    retry_cache(|| {
        create_unified_key_once_at(
            home.to_path_buf(),
            space.clone(),
            account_user_id.clone(),
            operation_id.clone(),
            env_name.clone(),
            note.clone(),
            value.clone(),
        )
    })
    .await
}

pub(crate) async fn create_unified_key_once_at(
    home: PathBuf,
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    operation_id: String,
    env_name: String,
    note: String,
    value: Zeroizing<String>,
) -> Result<KeyRow, String> {
    validate_id(&operation_id)?;
    let mut ctx = Context::open_at(&home, &space, &account_user_id).await?;
    let metadata = local_metadata(&account_user_id, &operation_id, &env_name, &note);
    metadata.validate(&account_user_id)?;
    if !runtime_env::valid_personal_value(&value) {
        return Err("钥匙值无效".into());
    }
    let (metadata, state) = if ctx.local() {
        (metadata, SyncState::LocalOnly)
    } else {
        let api = match ctx.api().await {
            Ok(api) => Some(api),
            Err(error) if error.contains("SERVER_UPGRADE_REQUIRED") => None,
            Err(error) => return Err(error),
        };
        if let Some(api) = api {
            let service = HttpService {
                api,
                token: ctx.token()?.into(),
            };
            let metadata = service
                .create(&CreatePlan {
                    operation_id,
                    metadata,
                    value: value.clone(),
                })
                .await?;
            metadata.validate(&account_user_id)?;
            if metadata.env_name != env_name {
                return Err("钥匙创建确认不符".into());
            }
            (metadata, SyncState::Synced)
        } else {
            (metadata, SyncState::ServerUpgradeRequired)
        }
    };
    let id = metadata.key_id.clone();
    ctx.locked(|root, store| {
        if let Some(existing) = store.records.get(&id) {
            if existing.metadata.env_name != metadata.env_name
                || read_value(root, store, &id)?.as_str() != value.as_str()
            {
                return Err("409 KEY_OPERATION_CONFLICT".into());
            }
            return Ok(());
        }
        put_value(root, store, metadata, state, &value)?;
        commit(root, store)
    })?;
    row(&ctx.store, &id)
}
pub async fn update_unified_key(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    key_id: String,
    expected_revision: u64,
    env_name: Option<String>,
    note: Option<String>,
    value: Option<String>,
) -> Result<KeyRow, String> {
    let value = value.map(Zeroizing::new);
    retry_cache(|| {
        update_unified_key_once(
            space.clone(),
            account_user_id.clone(),
            key_id.clone(),
            expected_revision,
            env_name.clone(),
            note.clone(),
            value.as_ref().map(|v| v.to_string()),
        )
    })
    .await
}
pub(crate) async fn update_unified_key_once(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    key_id: String,
    expected_revision: u64,
    env_name: Option<String>,
    note: Option<String>,
    value: Option<String>,
) -> Result<KeyRow, String> {
    let value = value.map(Zeroizing::new);
    let mut ctx = Context::open(&space, &account_user_id).await?;
    update_in_context(&mut ctx, &key_id, expected_revision, env_name, note, value).await
}
pub(crate) async fn update_in_context(
    ctx: &mut Context,
    key_id: &str,
    expected_revision: u64,
    env_name: Option<String>,
    note: Option<String>,
    value: Option<Zeroizing<String>>,
) -> Result<KeyRow, String> {
    let id = canonical_id(&ctx.store, key_id);
    let record = owned(&ctx.store, &id)?;
    if record.metadata.revision != expected_revision {
        return Err("409 KEY_REVISION_CONFLICT".into());
    }
    if ctx.store.uploads.contains_key(&id) {
        return Err("钥匙上传正在恢复，请同步后再编辑".into());
    }
    let ready = if let Some(value) = value {
        value
    } else {
        ctx.locked(|root, store| read_value(root, store, &id))?
    };
    if !runtime_env::valid_personal_value(&ready) {
        return Err("钥匙值无效".into());
    }
    let metadata = if record.sync_state == SyncState::Synced {
        let api = ctx.api().await?;
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Update<'a> {
            expected_revision: u64,
            #[serde(skip_serializing_if = "Option::is_none")]
            env_name: Option<&'a str>,
            #[serde(skip_serializing_if = "Option::is_none")]
            note: Option<&'a str>,
            value: &'a str,
        }
        let body = Zeroizing::new(
            serde_json::to_string(&Update {
                expected_revision,
                env_name: env_name.as_deref(),
                note: note.as_deref(),
                value: &ready,
            })
            .map_err(|_| "钥匙请求无效")?,
        );
        let metadata: KeyMetadata = response(
            api.client
                .patch(api.url(&format!("/api/keys/{id}"))?)
                .bearer_auth(ctx.token()?)
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(body.to_string()),
        )
        .await?;
        if metadata.key_id != id || metadata.revision <= expected_revision {
            return Err("钥匙更新确认不符".into());
        }
        metadata
    } else {
        let mut metadata = record.metadata;
        if let Some(env) = env_name {
            metadata.env_name = env;
        }
        if let Some(note) = note {
            metadata.note = note;
        }
        metadata.revision += 1;
        metadata
    };
    ctx.locked(|root, store| {
        put_value(root, store, metadata, record.sync_state, &ready)?;
        commit(root, store)
    })?;
    row(&ctx.store, &id)
}
pub async fn delete_unified_key(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    key_id: String,
) -> Result<(), String> {
    retry_cache(|| delete_unified_key_once(space.clone(), account_user_id.clone(), key_id.clone()))
        .await
}
pub(crate) async fn delete_unified_key_once(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    key_id: String,
) -> Result<(), String> {
    let mut ctx = Context::open(&space, &account_user_id).await?;
    let id = canonical_id(&ctx.store, &key_id);
    let record = owned(&ctx.store, &id)?;
    if ctx.store.uploads.contains_key(&id) {
        return Err("钥匙上传正在恢复，请同步后再删除".into());
    }
    if record.sync_state == SyncState::Synced {
        let api = ctx.api().await?;
        let _: serde_json::Value = response(
            api.client
                .delete(api.url(&format!("/api/keys/{id}"))?)
                .bearer_auth(ctx.token()?),
        )
        .await?;
    }
    ctx.locked(|root, store| {
        abandon_env_set_key(store, &id);
        store.records.remove(&id);
        commit(root, store)
    })
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShareTarget {
    user_id: Option<String>,
    team_id: Option<String>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GrantReceipt {
    id: String,
    key_id: String,
    user_id: Option<String>,
    team_id: Option<String>,
}
#[derive(Deserialize)]
pub struct GrantResponse {
    grant: GrantReceipt,
}
#[derive(Deserialize)]
pub struct RemoteList {
    keys: Vec<KeyMetadata>,
}
pub async fn share_unified_key(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    key_id: String,
    target: ShareTarget,
) -> Result<GrantReceipt, String> {
    retry_cache(|| {
        share_unified_key_once(
            space.clone(),
            account_user_id.clone(),
            key_id.clone(),
            target.clone(),
        )
    })
    .await
}
pub(crate) async fn share_unified_key_once(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    key_id: String,
    target: ShareTarget,
) -> Result<GrantReceipt, String> {
    let mut ctx = Context::open(&space, &account_user_id).await?;
    share_in_context(&mut ctx, &key_id, target).await
}
pub(crate) async fn share_in_context(
    ctx: &mut Context,
    key_id: &str,
    target: ShareTarget,
) -> Result<GrantReceipt, String> {
    let id = canonical_id(&ctx.store, key_id);
    let record = owned(&ctx.store, &id)?;
    if record.sync_state != SyncState::Synced {
        return Err("仅云端钥匙可以共享".into());
    }
    let body = match (&target.user_id, &target.team_id) {
        (Some(user), None) => {
            validate_id(user)?;
            serde_json::json!({"userId":user})
        }
        (None, Some(team)) => {
            validate_id(team)?;
            serde_json::json!({"teamId":team})
        }
        _ => return Err("请选择一个共享对象".into()),
    };
    let api = ctx.api().await?;
    let result: GrantResponse = response(
        api.client
            .post(api.url(&format!("/api/keys/{id}/grants"))?)
            .bearer_auth(ctx.token()?)
            .json(&body),
    )
    .await?;
    if result.grant.key_id != id {
        return Err("钥匙共享确认不符".into());
    }
    let listing: RemoteList = response(
        api.client
            .get(api.url("/api/keys")?)
            .bearer_auth(ctx.token()?),
    )
    .await?;
    let metadata = listing
        .keys
        .into_iter()
        .find(|m| m.key_id == id)
        .ok_or("钥匙共享已确认，请重新同步")?;
    metadata.validate(ctx.session.user_id())?;
    ctx.locked(|root, store| {
        let record = store.records.get_mut(&id).ok_or("原钥匙不可用")?;
        if metadata.revision == record.metadata.revision {
            record.metadata = metadata;
        } else if metadata.revision > record.metadata.revision {
            record.pending = Some(metadata);
        }
        commit(root, store)
    })?;
    Ok(result.grant)
}
pub async fn unshare_unified_key(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    key_id: String,
    grant_id: String,
) -> Result<(), String> {
    retry_cache(|| {
        unshare_unified_key_once(
            space.clone(),
            account_user_id.clone(),
            key_id.clone(),
            grant_id.clone(),
        )
    })
    .await
}
pub(crate) async fn unshare_unified_key_once(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    key_id: String,
    grant_id: String,
) -> Result<(), String> {
    validate_id(&grant_id)?;
    let mut ctx = Context::open(&space, &account_user_id).await?;
    let id = canonical_id(&ctx.store, &key_id);
    owned(&ctx.store, &id)?;
    let api = ctx.api().await?;
    let _: serde_json::Value = response(
        api.client
            .delete(api.url(&format!("/api/keys/{id}/grants/{grant_id}"))?)
            .bearer_auth(ctx.token()?),
    )
    .await?;
    ctx.locked(|root, store| {
        if let Some(r) = store.records.get_mut(&id) {
            r.metadata.grants.retain(|g| g.id != grant_id);
        }
        commit(root, store)
    })
}
pub async fn confirm_legacy_key_upload(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    target_instance: String,
    key_ids: Vec<String>,
) -> Result<Vec<KeyRow>, String> {
    retry_cache(|| {
        confirm_legacy_key_upload_once(
            space.clone(),
            account_user_id.clone(),
            target_instance.clone(),
            key_ids.clone(),
        )
    })
    .await
}
pub(crate) async fn confirm_legacy_key_upload_once(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    target_instance: String,
    key_ids: Vec<String>,
) -> Result<Vec<KeyRow>, String> {
    if key_ids.len() > 1000 || key_ids.iter().collect::<BTreeSet<_>>().len() != key_ids.len() {
        return Err("上传范围无效".into());
    }
    let mut ctx = Context::open(&space, &account_user_id).await?;
    if ctx.local() {
        return Err("仅本机空间不能上传钥匙".into());
    }
    let api = ctx.api().await?;
    if ctx.store.instance_id.as_deref() != Some(&target_instance) {
        return Err("上传目标实例已变化，请重新确认".into());
    }
    let service = HttpService {
        api,
        token: ctx.token()?.into(),
    };
    queue_uploads(&mut ctx, &target_instance, &key_ids)?;
    resume_uploads(&mut ctx, &service).await?;
    Ok(ctx.store.rows())
}

pub(crate) fn validate_tags(tags: &[String]) -> Result<(), String> {
    if tags.len() > 3
        || tags.iter().any(|tag| {
            tag.is_empty()
                || tag.trim() != tag
                || tag.chars().count() > 6
                || tag.chars().any(char::is_control)
        })
        || tags.iter().collect::<BTreeSet<_>>().len() != tags.len()
    {
        return Err("最多添加三个标签，每个一至六个字，不能重复或含控制字符".into());
    }
    Ok(())
}
pub async fn set_unified_key_tags(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    key_id: String,
    tags: Vec<String>,
) -> Result<(), String> {
    validate_tags(&tags)?;
    let mut ctx = Context::open(&space, &account_user_id).await?;
    ctx.locked(|root, store| {
        let id = canonical_id(store, &key_id);
        if !store.records.contains_key(&id) {
            return Err("KEY_REVOKED".into());
        }
        store.tags.insert(id, tags.clone());
        commit(root, store)
    })
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvSetOperation {
    operation_id: String,
    key_id: Option<String>,
    #[serde(default)]
    request_digest: Option<String>,
}
pub(crate) fn abandon_env_set_key(store: &mut Store, id: &str) {
    let operations = std::mem::take(&mut store.env_set_operations);
    store.env_set_operations = operations
        .into_iter()
        .filter(|(_, operation)| {
            operation
                .key_id
                .as_ref()
                .is_none_or(|key| canonical_id(store, key) != id)
        })
        .collect();
}
pub(crate) fn prepare_env_set(
    root: &Path,
    store: &mut Store,
    slot: &str,
    env: &str,
    note: &str,
    value: &str,
) -> Result<EnvSetOperation, String> {
    let key = material(root, store)?;
    let mut mac =
        ring::hmac::Context::with_key(&ring::hmac::Key::new(ring::hmac::HMAC_SHA256, &*key));
    mac.update(b"skillhub-env-set-v1");
    for field in [env, note, value] {
        mac.update(&(field.len() as u64).to_be_bytes());
        mac.update(field.as_bytes());
    }
    let digest = mac
        .sign()
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    if let Some(mut pending) = store
        .env_set_operations
        .get(slot)
        .filter(|pending| pending.request_digest.as_deref() == Some(&digest))
        .cloned()
    {
        if let Some(id) = &pending.key_id {
            let id = canonical_id(store, id);
            let record = store.records.get(&id).ok_or("KEY_DELETED")?;
            if !record.metadata.is_owner || record.metadata.env_name != env {
                return Err("KEY_SELECTION_INVALID".into());
            }
            if read_value(root, store, &id)?.as_str() == value {
                pending.key_id = Some(id);
                return Ok(pending);
            }
        } else {
            return Ok(pending);
        }
    }
    let pending = EnvSetOperation {
        operation_id: uuid::Uuid::new_v4().to_string(),
        key_id: None,
        request_digest: Some(digest),
    };
    store
        .env_set_operations
        .insert(slot.into(), pending.clone());
    commit(root, store)?;
    Ok(pending)
}
// Persist the request identity before creation; identical retries reuse it.
pub async fn set_personal_for_skill(
    space: crate::server_request::SpaceHandle,
    user: String,
    skill: String,
    env: String,
    note: String,
    value: Zeroizing<String>,
) -> Result<String, String> {
    let mut ctx = Context::open(&space, &user).await?;
    let profile = runtime_env::read_profile_at(&crate::skills_dir(), &skill)?;
    crate::spaces::require_profile(&profile, &ctx.session)?;
    let identity = key_resolver::SkillContext::new(&profile, &skill, &user)?.identity;
    let slot =
        serde_json::to_string(&(identity, &env)).map_err(|_| "KEY_SKILL_IDENTITY_INVALID")?;
    let mut operation =
        ctx.locked(|root, store| prepare_env_set(root, store, &slot, &env, &note, &value))?;
    let id = if let Some(id) = &operation.key_id {
        id.clone()
    } else {
        let mut retried = false;
        let created = loop {
            match create_secret_key(
                space.clone(),
                user.clone(),
                operation.operation_id.clone(),
                env.clone(),
                note.clone(),
                value.clone(),
            )
            .await
            {
                Ok(created) => break created,
                Err(error)
                    if !retried
                        && (error == "KEY_OPERATION_CONFLICT"
                            || error == "409 KEY_OPERATION_CONFLICT") =>
                {
                    let mut ctx = Context::open(&space, &user).await?;
                    operation = ctx.locked(|root, store| {
                        let pending = store
                            .env_set_operations
                            .get_mut(&slot)
                            .ok_or("KEY_OPERATION_CONFLICT")?;
                        if pending.operation_id != operation.operation_id
                            || pending.key_id.is_some()
                        {
                            return Err("KEY_OPERATION_CONFLICT".into());
                        }
                        pending.operation_id = uuid::Uuid::new_v4().to_string();
                        let next = pending.clone();
                        commit(root, store)?;
                        Ok(next)
                    })?;
                    retried = true;
                }
                Err(error) => return Err(error),
            }
        };
        let mut ctx = Context::open(&space, &user).await?;
        ctx.locked(|root, store| {
            let pending = store
                .env_set_operations
                .get_mut(&slot)
                .ok_or("KEY_OPERATION_CONFLICT")?;
            if pending.operation_id != operation.operation_id {
                return Err("KEY_OPERATION_CONFLICT".into());
            }
            pending.key_id = Some(created.metadata.key_id.clone());
            commit(root, store)
        })?;
        created.metadata.key_id
    };
    key_resolver::select_skill_key(space.clone(), user.clone(), skill, env, id.clone()).await?;
    let mut ctx = Context::open(&space, &user).await?;
    ctx.locked(|root, store| {
        if store
            .env_set_operations
            .get(&slot)
            .is_some_and(|pending| pending.operation_id == operation.operation_id)
        {
            store.env_set_operations.remove(&slot);
            commit(root, store)?;
        }
        Ok(())
    })?;
    Ok(id)
}
