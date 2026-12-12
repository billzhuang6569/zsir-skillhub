//! Explicit cloud-cache reset, non-destructive key generations, and password-encrypted DEK export.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use std::io::{IsTerminal, Read, Write};

pub(crate) fn session(
    space: &crate::server_request::SpaceHandle,
    user: &str,
) -> Result<(PathBuf, RuntimeSession), String> {
    let home = crate::skillhub_dir();
    let session = runtime_env::runtime_session_snapshot_at(&home)?;
    crate::spaces::require_handle(&session, space)?;
    if session.user_id() != user {
        return Err(crate::spaces::STALE.into());
    }
    Ok((home, session))
}

pub async fn reset_unified_key_cache(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    confirm: bool,
) -> Result<Vec<KeyRow>, String> {
    if !confirm {
        return Err("请确认清除云端缓存及实例绑定；仅本机、待上传值和数据密钥将保留".into());
    }
    let (home, session) = session(&space, &account_user_id)?;
    let task_home = home.clone();
    let task_session = session.clone();
    tokio::task::spawn_blocking(move || reset_at(&task_home, &task_session))
        .await
        .map_err(|_| "缓存重置任务中断")??;
    sync_at(&home, &session).await
}
pub fn reset_at(home: &Path, session: &RuntimeSession) -> Result<(), String> {
    let _session = runtime_env::acquire_current_session_lease_at(home, session)?
        .ok_or(crate::spaces::STALE)?;
    let root = session.storage_root(home);
    let user = session.user_id();
    let _keys = runtime_env::acquire_key_lock_at(&root, user)?;
    let mut store = load(&root, user)?;
    let cloud: Vec<_> = store
        .records
        .iter()
        .filter(|(_, r)| r.sync_state == SyncState::Synced)
        .map(|(id, _)| id.clone())
        .collect();
    for id in cloud {
        store.records.remove(&id);
        store.allowed.remove(&id);
        store.blocked.remove(&id);
        store.auto_allowed.remove(&id);
        store.auto_allow_excluded.remove(&id);
        store.once_allowed.remove(&id);
    }
    store.instance_id = None;
    store.snapshot_at = None;
    store.authorization_ready = false;
    store.incarnation = uuid::Uuid::new_v4().to_string();
    if !store.uploads.is_empty() || !store.team_operations.is_empty() {
        write_json(
            &directory(&root, user).join(format!(
                "cloud-reset-operations-{}.json",
                uuid::Uuid::new_v4()
            )),
            &serde_json::json!({"uploads":store.uploads,"teamOperations":store.team_operations}),
        )?;
    }
    store.uploads.clear();
    store.team_operations.clear();
    store.selection_uploads.clear();
    // Leave selections pointing at missing cloud IDs: never silently switch the effective account.
    commit(&root, &mut store)
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rotation {
    generation: String,
    old_generation: String,
    archive: PathBuf,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RotationResult {
    generation: String,
    sync_error: Option<String>,
}

pub async fn rotate_vault_data_key(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    confirm: bool,
) -> Result<RotationResult, String> {
    if !confirm {
        return Err("请确认保留旧密文与各代密钥材料，启用新的数据密钥；旧的未同步值在原密钥恢复前不可读。已有口令加密的数据密钥导出文件可用于恢复".into());
    }
    let (home, session) = session(&space, &account_user_id)?;
    let task_home = home.clone();
    let task_session = session.clone();
    let generation = tokio::task::spawn_blocking(move || rotate_at(&task_home, &task_session))
        .await
        .map_err(|_| "密钥换代任务中断")??;
    let sync_error = sync_at(&home, &session).await.err();
    Ok(RotationResult {
        generation,
        sync_error,
    })
}
pub fn rotate_at(home: &Path, session: &RuntimeSession) -> Result<String, String> {
    let _session = runtime_env::acquire_current_session_lease_at(home, session)?
        .ok_or(crate::spaces::STALE)?;
    let root = session.storage_root(home);
    let user = session.user_id();
    let _keys = runtime_env::acquire_key_lock_at(&root, user)?;
    let dir = directory(&root, user);
    let journal = dir.join("key-rotation.json");
    let old = load(&root, user)?;
    let rotation: Rotation = if journal.try_exists().map_err(|_| "无法检查密钥换代记录")?
    {
        runtime_env::read_private_json(&journal)?
    } else {
        let generation =
            vault_crypto::new_generation(&dir, &format!("{}/{}", session.space_id(), user))?;
        let rotation = Rotation {
            archive: root
                .join("env-import-backups")
                .join(format!("key-generation-{generation}")),
            generation,
            old_generation: old.key_generation.clone(),
        };
        write_json(&journal, &rotation)?;
        rotation
    };
    vault_crypto::generation_location(&dir, "scope", &rotation.generation)?;
    let expected = root
        .join("env-import-backups")
        .join(format!("key-generation-{}", rotation.generation));
    if rotation.archive != expected {
        return Err("密钥换代恢复路径无效".into());
    }
    if old.key_generation != rotation.generation {
        if old.key_generation != rotation.old_generation {
            return Err("密钥换代状态已变化".into());
        }
        write_json(&rotation.archive.join("index.json"), &old)?;
        for record in old.records.values() {
            if let Some(blob) = &record.blob {
                validate_blob(blob)?;
                let sealed: Ciphertext =
                    runtime_env::read_private_json(&dir.join("values").join(blob))?;
                write_json(&rotation.archive.join("values").join(blob), &sealed)?;
            }
        }
        let mut next = Store::new(session.space_id(), user);
        next.key_generation = rotation.generation.clone();
        next.migrated = true;
        material(&root, &next)?;
        commit(&root, &mut next)?;
    }
    fs::remove_file(journal).map_err(|_| "无法完成密钥换代记录")?;
    Ok(rotation.generation)
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KeyExport {
    version: u8,
    space_id: String,
    user_id: String,
    generation: String,
    iterations: u32,
    salt: String,
    sealed: Ciphertext,
}
pub(crate) const ITERATIONS: u32 = 600_000;
pub(crate) fn password_key(passphrase: &str, salt: &[u8]) -> Result<Zeroizing<[u8; 32]>, String> {
    if passphrase.chars().count() < 12 || passphrase.len() > 1024 {
        return Err("恢复口令至少 12 个字符，最多 1024 字节".into());
    }
    let mut key = Zeroizing::new([0; 32]);
    ring::pbkdf2::derive(
        ring::pbkdf2::PBKDF2_HMAC_SHA256,
        std::num::NonZeroU32::new(ITERATIONS).ok_or("恢复格式无效")?,
        salt,
        passphrase.as_bytes(),
        key.as_mut(),
    );
    Ok(key)
}
pub(crate) fn export_aad(space: &str, user: &str, generation: &str) -> Result<Vec<u8>, String> {
    serde_json::to_vec(&(
        "skillhub-data-key-export-v1",
        space,
        user,
        generation,
        ITERATIONS,
    ))
    .map_err(|_| "恢复上下文无效".into())
}
pub fn seal_export(
    space: &str,
    user: &str,
    generation: &str,
    key: &[u8; 32],
    passphrase: &str,
) -> Result<KeyExport, String> {
    let salt = vault_crypto::random::<16>()?;
    let password = password_key(passphrase, &salt)?;
    let encoded = Zeroizing::new(STANDARD.encode(key));
    Ok(KeyExport {
        version: 1,
        space_id: space.into(),
        user_id: user.into(),
        generation: generation.into(),
        iterations: ITERATIONS,
        salt: STANDARD.encode(salt),
        sealed: vault_crypto::seal(&password, &export_aad(space, user, generation)?, &encoded)?,
    })
}
pub(crate) fn open_export(
    path: &Path,
    space: &str,
    user: &str,
    generation: &str,
    passphrase: &str,
) -> Result<Zeroizing<[u8; 32]>, String> {
    let export: KeyExport = runtime_env::read_private_json(path)?;
    if export.version != 1
        || export.iterations != ITERATIONS
        || export.space_id != space
        || export.user_id != user
        || export.generation != generation
    {
        return Err("数据密钥导出文件身份或代号不符".into());
    }
    let salt = STANDARD
        .decode(&export.salt)
        .map_err(|_| "数据密钥导出格式无效")?;
    if salt.len() != 16 {
        return Err("数据密钥导出格式无效".into());
    }
    let key = password_key(passphrase, &salt)?;
    let encoded = vault_crypto::open(&key, &export_aad(space, user, generation)?, &export.sealed)
        .map_err(|_| "恢复口令错误或数据密钥导出文件损坏")?;
    let bytes = Zeroizing::new(
        STANDARD
            .decode(encoded.as_bytes())
            .map_err(|_| "数据密钥导出格式无效")?,
    );
    Ok(Zeroizing::new(
        bytes
            .as_slice()
            .try_into()
            .map_err(|_| "数据密钥导出格式无效")?,
    ))
}
pub(crate) fn create_export(path: &Path, export: &KeyExport) -> Result<(), String> {
    #[cfg(unix)]
    use std::os::unix::fs::OpenOptionsExt;
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    let mut file = options
        .open(path)
        .map_err(|_| "无法新建导出文件（不会覆盖已有文件）")?;
    let result = (|| -> Result<(), String> {
        crate::platform_fs::set_private_acl(path)?;
        let bytes = serde_json::to_vec(export).map_err(|_| "导出格式无效")?;
        file.write_all(&bytes)
            .map_err(|_| "无法写入数据密钥导出文件")?;
        file.sync_all()
            .map_err(|_| "无法保存数据密钥导出文件".into())
    })();
    if result.is_err() {
        let _ = fs::remove_file(path);
    }
    result
}

pub async fn export_vault_data_key(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    generation: Option<String>,
    passphrase: String,
    destination: String,
) -> Result<String, String> {
    let passphrase = Zeroizing::new(passphrase);
    let (home, session) = session(&space, &account_user_id)?;
    tokio::task::spawn_blocking(move || {
        let _session = runtime_env::acquire_current_session_lease_at(&home, &session)?
            .ok_or(crate::spaces::STALE)?;
        let root = session.storage_root(&home);
        let _keys = runtime_env::acquire_key_lock_at(&root, &account_user_id)?;
        let generation = if let Some(generation) = generation {
            generation
        } else {
            load(&root, &account_user_id)?.key_generation
        };
        let dir = directory(&root, &account_user_id);
        let key = vault_crypto::data_key_generation(
            &dir,
            &format!("{}/{}", session.space_id(), account_user_id),
            &generation,
        )?;
        let export = seal_export(
            session.space_id(),
            &account_user_id,
            &generation,
            &key,
            &passphrase,
        )?;
        let path = PathBuf::from(destination);
        if !path.is_absolute() {
            return Err("导出目标必须是绝对路径".into());
        }
        create_export(&path, &export)?;
        Ok(path.to_string_lossy().into_owned())
    })
    .await
    .map_err(|_| "数据密钥导出任务中断")?
}
pub async fn vault_key_generations(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
) -> Result<Vec<String>, String> {
    let (home, session) = session(&space, &account_user_id)?;
    let _session = runtime_env::acquire_current_session_lease_at(&home, &session)?
        .ok_or(crate::spaces::STALE)?;
    vault_crypto::generations(&directory(&session.storage_root(&home), &account_user_id))
}

pub async fn restore_key_backup(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    backup_path: String,
    confirm: bool,
    generation: Option<String>,
    key_file: Option<String>,
    passphrase: Option<String>,
) -> Result<String, String> {
    if !confirm {
        return Err("请确认将备份解密到新的私有恢复目录；结果会给出完整路径，用完请运行 keys recovery-delete 删除明文".into());
    }
    let passphrase = passphrase.map(Zeroizing::new);
    let (home, session) = session(&space, &account_user_id)?;
    tokio::task::spawn_blocking(move || {
        let _session = runtime_env::acquire_current_session_lease_at(&home, &session)?
            .ok_or(crate::spaces::STALE)?;
        let root = session.storage_root(&home);
        let _keys = runtime_env::acquire_key_lock_at(&root, &account_user_id)?;
        restore_at(
            &root,
            session.space_id(),
            &account_user_id,
            Path::new(&backup_path),
            generation.as_deref(),
            key_file.as_deref().map(Path::new),
            passphrase.as_deref().map(String::as_str),
        )
    })
    .await
    .map_err(|_| "恢复任务中断")?
}
pub fn restore_at(
    root: &Path,
    space: &str,
    user: &str,
    path: &Path,
    generation: Option<&str>,
    key_file: Option<&Path>,
    passphrase: Option<&str>,
) -> Result<String, String> {
    let backups = root
        .join("env-import-backups")
        .canonicalize()
        .map_err(|_| "备份目录不可用")?;
    let path = path.canonicalize().map_err(|_| "备份不可用")?;
    if !path.starts_with(backups) {
        return Err("只能恢复当前空间的钥匙备份".into());
    }
    let mut files = Vec::new();
    collect_backups(&path, &mut files)?;
    let archive = path.join("index.json");
    let archived = path.is_dir() && archive.try_exists().map_err(|_| "归档索引不可读")?;
    if files.is_empty() && !archived {
        return Err("没有可恢复的加密迁移备份".into());
    }
    let recovery_root = root.join("key-recovery");
    runtime_env::ensure_private_directory(&recovery_root)?;
    let destination = recovery_root.join(uuid::Uuid::new_v4().to_string());
    runtime_env::ensure_private_directory(&destination)?;
    let result = (|| {
        write_json(
            &destination.join("recovery-owner.json"),
            &serde_json::json!({"spaceId":space,"userId":user}),
        )?;
        let mut stores = BTreeMap::new();
        if archived {
            let archive: Store = runtime_env::read_private_json(&archive)?;
            if archive.version != 1 || archive.space_id != space || archive.user_id != user {
                return Err("归档身份不符".into());
            }
            if generation.is_some_and(|selected| selected != archive.key_generation) {
                return Err("归档与选择的数据密钥代号不符".into());
            }
            let mut key_store = Store::new(space, user);
            key_store.key_generation = archive.key_generation.clone();
            if let Some(key_file) = key_file {
                let key = open_export(
                    key_file,
                    space,
                    user,
                    &archive.key_generation,
                    passphrase.ok_or("请从密码框或 stdin 输入恢复口令")?,
                )?;
                let _ = key_store.material.set(key);
            }
            let key = material(root, &key_store)?;
            for (id, record) in &archive.records {
                record.metadata.validate(user)?;
                if id != &record.metadata.key_id {
                    return Err("归档钥匙身份不符".into());
                }
                if !record.metadata.is_owner {
                    continue;
                }
                if let Some(blob) = &record.blob {
                    validate_blob(blob)?;
                    if Path::new(blob).components().count() != 1
                        || !matches!(
                            Path::new(blob).components().next(),
                            Some(std::path::Component::Normal(_))
                        )
                    {
                        return Err("归档值路径无效".into());
                    }
                    let sealed: Ciphertext =
                        runtime_env::read_private_json(&path.join("values").join(blob))?;
                    let value = vault_crypto::open(&key, &archive.aad(&record.metadata)?, &sealed)?;
                    let stored = Zeroizing::new(format!(
                        "{}={}\n",
                        record.metadata.env_name,
                        serde_json::to_string(&*value).map_err(|_| "归档值格式无效")?
                    ));
                    let target = destination.join("keys").join(format!("{id}.env"));
                    runtime_env::ensure_private_directory(target.parent().ok_or("恢复路径无效")?)?;
                    crate::commands::write_private_file(&target, &stored)?;
                }
            }
            write_json(&destination.join("index.metadata.json"), &archive)?;
        }
        for file in files {
            let envelope: BackupEnvelope = runtime_env::read_private_json(&file)?;
            let selected = generation.unwrap_or(&envelope.key_generation);
            if selected != envelope.key_generation {
                return Err("备份与选择的数据密钥代号不符".into());
            }
            if !stores.contains_key(selected) {
                let mut store = Store::new(space, user);
                store.key_generation = selected.into();
                if let Some(key_file) = key_file {
                    let key = open_export(
                        key_file,
                        space,
                        user,
                        selected,
                        passphrase.ok_or("请从密码框或 stdin 输入恢复口令")?,
                    )?;
                    let _ = store.material.set(key);
                }
                stores.insert(selected.to_string(), store);
            }
            let value = open_backup(root, &stores[selected], &file)?;
            if envelope.source.is_absolute()
                || envelope
                    .source
                    .components()
                    .any(|c| !matches!(c, std::path::Component::Normal(_)))
            {
                return Err("备份路径无效".into());
            }
            let target = destination.join(envelope.source);
            runtime_env::ensure_private_directory(target.parent().ok_or("恢复路径无效")?)?;
            crate::commands::write_private_file(&target, &value)?;
        }
        Ok(destination.to_string_lossy().into_owned())
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&destination);
    }
    result
}
pub(crate) fn collect_backups(path: &Path, files: &mut Vec<PathBuf>) -> Result<(), String> {
    let metadata = fs::symlink_metadata(path).map_err(|_| "备份不可用")?;
    if metadata.file_type().is_symlink() {
        return Err("备份不能包含链接".into());
    }
    if metadata.is_dir() {
        for entry in fs::read_dir(path).map_err(|_| "备份不可读")? {
            collect_backups(&entry.map_err(|_| "备份不可读")?.path(), files)?;
        }
    } else if metadata.is_file() {
        let text =
            Zeroizing::new(crate::commands::read_env_file_for_update(path)?.ok_or("备份消失")?);
        if serde_json::from_str::<BackupEnvelope>(&text).is_ok() {
            files.push(path.into());
        }
    }
    Ok(())
}
pub async fn delete_key_recovery(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    recovery_path: String,
    confirm: bool,
) -> Result<(), String> {
    if !confirm {
        return Err("请确认删除该私有目录中的明文恢复文件".into());
    }
    let (home, session) = session(&space, &account_user_id)?;
    tokio::task::spawn_blocking(move || {
        let _session = runtime_env::acquire_current_session_lease_at(&home, &session)?
            .ok_or(crate::spaces::STALE)?;
        delete_recovery_at(
            &session.storage_root(&home),
            session.space_id(),
            &account_user_id,
            Path::new(&recovery_path),
        )
    })
    .await
    .map_err(|_| "恢复目录清理任务中断")?
}
pub fn delete_recovery_at(root: &Path, space: &str, user: &str, path: &Path) -> Result<(), String> {
    let recovery_root = root.join("key-recovery");
    let metadata = fs::symlink_metadata(&recovery_root).map_err(|_| "恢复目录不存在")?;
    if metadata.file_type().is_symlink() || !metadata.is_dir() {
        return Err("恢复目录不能是链接".into());
    }
    if fs::symlink_metadata(path)
        .map_err(|_| "恢复目录不存在")?
        .file_type()
        .is_symlink()
    {
        return Err("恢复目录不能是链接".into());
    }
    let scope = root.canonicalize().map_err(|_| "当前空间目录不可用")?;
    let parent = root
        .join("key-recovery")
        .canonicalize()
        .map_err(|_| "恢复目录不存在")?;
    if parent != scope.join("key-recovery") {
        return Err("恢复目录不属于当前空间".into());
    }
    let path = path.canonicalize().map_err(|_| "恢复目录不存在")?;
    if path.parent() != Some(parent.as_path())
        || path
            .file_name()
            .and_then(|n| n.to_str())
            .is_none_or(|n| uuid::Uuid::parse_str(n).is_err())
    {
        return Err("只能删除指定的 SkillHub 私有恢复目录".into());
    }
    let owner: serde_json::Value =
        runtime_env::read_private_json(&path.join("recovery-owner.json"))?;
    if owner["spaceId"] != space || owner["userId"] != user {
        return Err("恢复目录不属于当前身份".into());
    }
    fs::remove_dir_all(path).map_err(|_| "无法删除明文恢复目录".into())
}

pub const KEYS_USAGE: &str = concat!(
    "用法：\n",
    "  skillhub keys generations [--json]\n",
    "  skillhub keys rotate-data-key --confirm [--json]\n",
    "  skillhub keys reset-cloud --confirm [--json]\n",
    "  skillhub keys export-data-key --destination <绝对路径> [--generation <代号>] --passphrase-stdin [--json]\n",
    "  skillhub keys restore --backup <路径> --confirm [--generation <代号>] [--key-file <文件> --passphrase-stdin] [--json]\n",
    "  skillhub keys recovery-delete --path <恢复目录> --confirm [--json]\n",
    "仅供人类维护；restore 产生含明文钥匙的恢复目录。口令仅经受控 stdin 传入。"
);
pub(crate) const USAGE: &str = KEYS_USAGE;
pub(crate) fn stdin_password() -> Result<String, String> {
    if std::io::stdin().is_terminal() {
        return Err(
            "请用无回显输入把口令经 stdin 管道传入，或使用 APP 密码框；不接受命令行口令".into(),
        );
    }
    let mut text = Zeroizing::new(String::new());
    std::io::stdin()
        .take(2049)
        .read_to_string(&mut text)
        .map_err(|_| "无法读取 stdin 恢复口令")?;
    let password = text.trim_end_matches(['\r', '\n']);
    if password.len() > 1024 {
        return Err("恢复口令过长".into());
    }
    Ok(password.into())
}
pub async fn execute_keys_cli(args: &[String]) -> Option<crate::cli::CliCommandOutput> {
    if args.first().map(String::as_str) != Some("keys") {
        return None;
    }
    use crate::cli::{CliAccount, CliAccountState, CliCommandOutput, CliErrorCode, EXIT_INTERNAL};
    let result = async {
        let active = runtime_env::runtime_session_snapshot()?;
        let space = crate::server_request::SpaceRegistry::handle(Some(&active));
        let user = active.user_id().to_string();
        let words: Vec<_> = args.iter().map(String::as_str).filter(|a| *a != "--json").collect();
        let flag = |name: &str| words.contains(&name);
        let value = |name: &str| words.iter().position(|a| *a == name)
            .and_then(|p| words.get(p + 1)).map(|s| (*s).to_string());
        let mut recognized = BTreeSet::new();
        let mut index = 2;
        while index < words.len() {
            let arg = words[index];
            if !recognized.insert(arg) { return Err(USAGE.into()); }
            if ["--generation", "--destination", "--backup", "--key-file", "--path"].contains(&arg) {
                if words.get(index + 1).is_none_or(|v| v.starts_with("--")) {
                    return Err(USAGE.into());
                }
                index += 2;
            } else if ["--confirm", "--passphrase-stdin"].contains(&arg) {
                index += 1;
            } else {
                return Err(USAGE.into());
            }
        }
        match words.get(1).copied() {
            Some("reset-cloud") if recognized.iter().all(|s| *s == "--confirm") => {
                reset_unified_key_cache(space, user, flag("--confirm")).await
                    .map(|keys| serde_json::json!({"keys": keys}))
            }
            Some("rotate-data-key") if recognized.iter().all(|s| *s == "--confirm") => {
                rotate_vault_data_key(space, user, flag("--confirm")).await.map(|receipt| {
                    serde_json::json!({
                        "generation": receipt.generation, "syncError": receipt.sync_error,
                        "warning": "旧的密钥材料和密文保留；旧未同步值需恢复原密钥后读取"
                    })
                })
            }
            Some("generations") if recognized.is_empty() => {
                vault_key_generations(space, user).await
                    .map(|generations| serde_json::json!({"generations": generations}))
            }
            Some("export-data-key") if recognized.iter().all(|s| {
                ["--destination", "--generation", "--passphrase-stdin"].contains(s)
            }) && flag("--passphrase-stdin") => {
                export_vault_data_key(space, user, value("--generation"), stdin_password()?,
                    value("--destination").ok_or(USAGE)?).await
                    .map(|path| serde_json::json!({"encryptedKeyFile": path}))
            }
            Some("restore") if recognized.iter().all(|s| {
                ["--backup", "--generation", "--key-file", "--passphrase-stdin", "--confirm"].contains(s)
            }) && value("--key-file").is_some() == flag("--passphrase-stdin") => {
                let passphrase = if flag("--passphrase-stdin") { Some(stdin_password()?) } else { None };
                restore_key_backup(space, user, value("--backup").ok_or(USAGE)?, flag("--confirm"),
                    value("--generation"), value("--key-file"), passphrase).await.map(|path| {
                    serde_json::json!({"privateRecoveryDirectory": path,
                        "warning": "此目录包含明文钥匙；用完请执行 skillhub keys recovery-delete --path <此完整路径> --confirm"})
                })
            }
            Some("recovery-delete") if recognized.iter().all(|s| ["--path", "--confirm"].contains(s)) => {
                delete_key_recovery(space, user, value("--path").ok_or(USAGE)?, flag("--confirm"))
                    .await.map(|()| serde_json::json!({"deleted": true}))
            }
            _ => Err(USAGE.into()),
        }
    }.await;
    let account = CliAccount::state(CliAccountState::Unverified);
    Some(match result {
        Ok(data) => CliCommandOutput::success("keys", account, data, Vec::new(), Vec::new()),
        Err(error) => CliCommandOutput::failure(
            "keys",
            account,
            CliErrorCode::ValidationFailed,
            error,
            EXIT_INTERNAL,
            Vec::new(),
        ),
    })
}
