//! Reentrant direct legacy → independent keyId migration. Caller holds session + key locks.
use super::*;
use crate::key_vault;

#[cfg(test)]
thread_local! { pub static FAIL_AT: std::cell::Cell<Option<&'static str>> = const { std::cell::Cell::new(None) }; }
pub(crate) fn checkpoint(stage: &str) -> Result<(), String> {
    #[cfg(test)]
    if FAIL_AT.with(|fail| fail.get() == Some(stage)) {
        return Err("injected migration interruption".into());
    }
    let _ = stage;
    Ok(())
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Journal {
    version: u8,
    space_id: String,
    user_id: String,
    backup: PathBuf,
    ids: BTreeMap<String, String>,
    files: Vec<PathBuf>,
    hashes: BTreeMap<PathBuf, String>,
    stage: String,
}
#[derive(Default, Deserialize)]
pub struct Policy {
    #[serde(default)]
    skills: BTreeMap<String, BTreeMap<String, runtime_env::SkillEnvSource>>,
}
pub fn prepare_legacy_update(root: &Path, user: &str, file: &Path) -> Result<(), String> {
    let path = directory(root, user).join("migration.json");
    if !path.exists() {
        return Ok(());
    }
    let mut journal: Journal = runtime_env::read_private_json(&path)?;
    if journal.stage == "complete" {
        return Err("迁移已完成，不能更新旧文件".into());
    }
    journal.hashes.remove(file);
    runtime_env::write_private_json(&path, &journal)
}
pub(crate) fn file_hash(path: &Path) -> Result<String, String> {
    use sha2::{Digest, Sha256};
    let text =
        Zeroizing::new(crate::commands::read_env_file_for_update(path)?.ok_or("旧钥匙文件消失")?);
    Ok(format!("{:x}", Sha256::digest(text.as_bytes())))
}
pub(crate) fn read_input(
    path: &Path,
    backup: &Path,
    journal: &mut Journal,
    root: &Path,
    store: &Store,
) -> Result<BTreeMap<String, Zeroizing<String>>, String> {
    use sha2::{Digest, Sha256};
    let Some(text) = crate::commands::read_env_file_for_update(path)? else {
        return Ok(BTreeMap::new());
    };
    let text = Zeroizing::new(text);
    let hash = format!("{:x}", Sha256::digest(text.as_bytes()));
    if journal.hashes.get(path).is_some_and(|old| old != &hash) {
        return Err("KEY_MIGRATION_REQUIRED: 旧文件已变化，已保留恢复资料".into());
    }
    let raw: BTreeMap<_, _> = crate::commands::parse_env_entries(&text)?
        .into_iter()
        .map(|(name, value)| (name, Zeroizing::new(value)))
        .collect();
    let mut values = BTreeMap::new();
    for (name, encoded) in raw {
        if !runtime_env::valid_env_key(&name) {
            return Err("KEY_MIGRATION_REQUIRED: 旧变量名无效".into());
        }
        values.insert(
            name,
            Zeroizing::new(crate::commands::decode_stored_env_value(&encoded)?),
        );
    }
    if values.is_empty() {
        journal.hashes.insert(path.to_path_buf(), hash);
        return Ok(values);
    }
    // Hash, parsed values and recovery copy all describe the same read.
    runtime_env::ensure_private_directory(backup.parent().ok_or("恢复目录无效")?)?;
    backup_text(root, store, backup, path, &text)?;
    crate::platform_fs::set_private_acl(backup)?;
    journal.hashes.insert(path.to_path_buf(), hash);
    Ok(values)
}
pub(crate) fn cleanup(journal: &Journal) -> Result<(), String> {
    for file in &journal.files {
        if file.exists() && journal.hashes.get(file) != Some(&file_hash(file)?) {
            return Err(
                "KEY_MIGRATION_REQUIRED: 旧文件在迁移期间已变化，已保留新旧恢复资料".into(),
            );
        }
    }
    for file in &journal.files {
        if file.exists() {
            fs::remove_file(file).map_err(|_| "无法清理已验证的旧钥匙文件")?;
        }
    }
    Ok(())
}

pub(crate) fn backup_file(
    source: &Path,
    target: &Path,
    root: &Path,
    store: &Store,
) -> Result<(), String> {
    if !source.try_exists().map_err(|_| "无法检查旧钥匙文件")? {
        return Ok(());
    }
    if fs::symlink_metadata(source)
        .map_err(|_| "无法检查旧钥匙文件")?
        .is_dir()
    {
        runtime_env::ensure_private_directory(target)?;
        for entry in fs::read_dir(source).map_err(|_| "无法读取旧钥匙目录")? {
            let entry = entry.map_err(|_| "无法读取旧钥匙目录")?;
            backup_file(&entry.path(), &target.join(entry.file_name()), root, store)?;
        }
    } else {
        // The existing private reader checks ownership, symlinks, hardlinks and mode.
        let text = Zeroizing::new(
            crate::commands::read_env_file_for_update(source)?.ok_or("旧钥匙文件消失")?,
        );
        backup_text(root, store, target, source, &text)?;
        crate::platform_fs::set_private_acl(target)?;
    }
    Ok(())
}

pub(crate) fn remember(journal: &mut Journal, old: &str) -> String {
    journal
        .ids
        .entry(old.into())
        .or_insert_with(|| uuid::Uuid::new_v4().to_string())
        .clone()
}

pub fn migrate(
    root: &Path,
    env_root: &Path,
    managed: &Path,
    session: &RuntimeSession,
) -> Result<(), String> {
    let user = session.user_id();
    let dir = directory(root, user);
    key_vault::ensure_vault_dir_at(root, user)?;
    runtime_env::ensure_private_directory(&dir)?;
    let path = dir.join("migration.json");
    let mut journal: Journal = if path.exists() {
        runtime_env::read_private_json(&path)?
    } else {
        let backup = root
            .join("env-import-backups")
            .join(format!("unified-keys-{}", uuid::Uuid::new_v4()));
        runtime_env::ensure_private_directory(&backup)?;
        crate::platform_fs::set_private_acl(&backup)?;
        Journal {
            version: 1,
            space_id: session.space_id().into(),
            user_id: user.into(),
            backup,
            ids: BTreeMap::new(),
            files: Vec::new(),
            hashes: BTreeMap::new(),
            stage: "backup".into(),
        }
    };
    if journal.version != 1 || journal.space_id != session.space_id() || journal.user_id != user {
        return Err("迁移记录身份不符".into());
    }
    if journal.stage == "complete" {
        if !load(root, user)?.migrated {
            return Err("KEY_MIGRATION_REQUIRED: 钥匙迁移状态无效".into());
        }
        return Ok(());
    }
    let mut store = if store_path(root, user).exists() {
        load(root, user)?
    } else if dir.join("staging.json").exists() {
        runtime_env::read_private_json(&dir.join("staging.json"))?
    } else {
        Store::new(session.space_id(), user)
    };
    if store.migrated {
        // A crash after the index commit can only leave already verified plaintext to remove.
        cleanup(&journal)?;
        journal.stage = "complete".into();
        runtime_env::write_private_json(&path, &journal)?;
        return Ok(());
    }
    let vault_path = key_vault::vault_env_path_at(root, user);
    let account_env = env_root.join(user);
    let vault_backup = journal.backup.join("vault.env");
    let vault = read_input(&vault_path, &vault_backup, &mut journal, root, &store)?;
    let meta = key_vault::read_meta_at(root, user)?;
    store.owner_auto_allow = meta.auto_allow;
    let policy: Policy = if runtime_env::policy_path_at(root, user).exists() {
        runtime_env::read_private_json(&runtime_env::policy_path_at(root, user))?
    } else {
        Policy::default()
    };
    let mut inputs = BTreeMap::<String, Zeroizing<String>>::new();
    let mut names = BTreeMap::<String, (String, String)>::new();
    for (identity, value) in vault.iter() {
        if key_vault::split_variant_entry(identity).is_some()
            && meta.identity_variant(identity).is_none()
        {
            return Err("KEY_MIGRATION_REQUIRED: 旧标签身份无法确认，已保留恢复资料".into());
        }
        if !runtime_env::valid_personal_value(value) {
            return Err("KEY_MIGRATION_REQUIRED: 旧钥匙值无效，已保留恢复资料".into());
        }
        let main = key_vault::identity_main(identity);
        let note = meta
            .identity_variant(identity)
            .map(|(_, label)| label)
            .unwrap_or_default();
        let old = format!("vault/{identity}");
        inputs.insert(old.clone(), value.clone());
        names.insert(old, (main.into(), note.clone()));
        if let Some(entry) = meta.keys.get(main) {
            for alias in &entry.aliases {
                let old = format!("alias/{identity}/{alias}");
                inputs.insert(old.clone(), value.clone());
                names.insert(old, (alias.clone(), note.clone()));
            }
        }
    }
    let mut overrides = BTreeMap::<String, BTreeMap<String, Zeroizing<String>>>::new();
    let mut skills = BTreeSet::new();
    if account_env.exists() {
        // Validate even an empty directory; never silently skip an unsafe legacy path.
        let metadata = fs::symlink_metadata(&account_env).map_err(|_| "旧钥匙目录无法读取")?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Err("KEY_MIGRATION_REQUIRED: 旧钥匙目录不安全".into());
        }
        for entry in fs::read_dir(&account_env).map_err(|_| "旧钥匙目录无法读取")? {
            let entry = entry.map_err(|_| "旧钥匙目录无法读取")?;
            let name = entry.file_name().to_string_lossy().into_owned();
            let Some(skill) = name.strip_suffix(".env") else {
                continue;
            };
            runtime_env::validate_skill_id(skill)?;
            let backup = journal.backup.join("overrides").join(&name);
            let values = read_input(&entry.path(), &backup, &mut journal, root, &store)?;
            for (env, value) in &values {
                if !runtime_env::valid_personal_value(value) {
                    return Err("KEY_MIGRATION_REQUIRED: 旧覆盖值无效".into());
                }
                let old = format!("override/{skill}/{env}");
                inputs.insert(old.clone(), value.clone());
                names.insert(old, (env.clone(), format!("原 Skill：{skill}")));
            }
            skills.insert(skill.to_string());
            overrides.insert(skill.to_string(), values);
            if !journal.files.contains(&entry.path()) {
                journal.files.push(entry.path());
            }
        }
    }
    if vault_path.exists() && !journal.files.contains(&vault_path) {
        journal.files.push(vault_path);
    }
    if !inputs.is_empty() && journal.stage == "backup" {
        backup_file(
            &key_vault::vault_dir_at(root, user).join("vault.meta.json"),
            &journal.backup.join("vault.meta.json"),
            root,
            &store,
        )?;
        for name in [
            "vault.env",
            "vault.usage.json",
            "vault-migration.json",
            "vaultMigrationReport.json",
            "grants",
            "consent-requests",
        ] {
            backup_file(
                &key_vault::vault_dir_at(root, user).join(name),
                &journal.backup.join(name),
                root,
                &store,
            )?;
        }
        backup_file(
            &account_env,
            &journal.backup.join("overrides"),
            root,
            &store,
        )?;
        backup_file(
            &runtime_env::policy_path_at(root, user),
            &journal.backup.join("policy.json"),
            root,
            &store,
        )?;
        journal.stage = "planned".into();
        runtime_env::write_private_json(&path, &journal)?;
    }
    if managed.exists() {
        for entry in fs::read_dir(managed).map_err(|_| "无法核对 Skill 选择")? {
            let entry = entry.map_err(|_| "无法核对 Skill 选择")?;
            if entry.path().join(".skillhub.json").exists() {
                skills.insert(entry.file_name().to_string_lossy().into_owned());
            }
        }
    }
    for old in inputs.keys() {
        remember(&mut journal, old);
    }
    // Stable IDs and operation IDs (the same UUID) precede the first ciphertext write.
    for file in &journal.files {
        let hash = file_hash(file)?;
        if journal
            .hashes
            .get(file)
            .is_some_and(|previous| previous != &hash)
        {
            return Err("KEY_MIGRATION_REQUIRED: 旧文件在迁移期间已变化，请检查恢复资料".into());
        }
        journal.hashes.insert(file.clone(), hash);
    }
    runtime_env::write_private_json(&path, &journal)?;
    checkpoint("plan")?;
    let state = if matches!(session.deployment(), crate::spaces::Deployment::Local) {
        SyncState::LocalOnly
    } else {
        SyncState::PendingUpload
    };
    for (old, value) in inputs.iter() {
        let (env, note) = &names[old];
        let id = journal.ids[old].clone();
        let metadata = KeyMetadata {
            key_id: id.clone(),
            env_name: env.clone(),
            note: note.clone(),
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
        put_value(root, &mut store, metadata, state.clone(), value)?;
        store.legacy.insert(old.clone(), id.clone());
        // Auto-allow remains owner-only; explicit per-Skill decisions keep their exact scope.
        let identity = old.strip_prefix("vault/").or_else(|| {
            old.strip_prefix("alias/")
                .and_then(|s| s.rsplit_once('/').map(|(id, _)| id))
        });
        if let Some(identity) = identity {
            if let Some(entry) = meta.keys.get(identity) {
                if entry.auto_allow {
                    store.auto_allowed.insert(id.clone());
                }
                store
                    .allowed
                    .insert(id.clone(), entry.allowed_skills.iter().cloned().collect());
                store
                    .blocked
                    .insert(id, entry.blocked_skills.iter().cloned().collect());
            }
        }
    }
    commit(root, &mut store)?;
    checkpoint("values")?;
    let mut skipped = Vec::new();
    for skill in skills {
        let skill_root = managed.join(&skill);
        let profile = match runtime_env::read_profile_at(managed, &skill) {
            Ok(p) => p,
            Err(_) => {
                if overrides.contains_key(&skill) {
                    skipped.push(skill);
                }
                continue;
            }
        };
        if !profile.is_system && !crate::spaces::profile_matches(&profile, session) {
            if overrides.contains_key(&skill) {
                skipped.push(skill);
            }
            continue;
        }
        let declaration = match crate::env_declaration::read(&skill_root) {
            Ok(d)
                if matches!(
                    d.state,
                    crate::env_declaration::DeclarationState::Declared
                        | crate::env_declaration::DeclarationState::DeclaredEmpty
                ) =>
            {
                d
            }
            _ => {
                if overrides.contains_key(&skill) {
                    skipped.push(skill);
                }
                continue;
            }
        };
        let declared: BTreeSet<_> = declaration.entries.iter().map(|d| d.key.clone()).collect();
        if overrides
            .get(&skill)
            .is_some_and(|o| o.keys().any(|k| !declared.contains(k)))
        {
            skipped.push(skill.clone());
        }
        let choices = runtime_env::personal_variant_choices_at(root, user, &skill);
        // Keep disabled choices too; migrated deny records still prevent their use.
        let serving = key_vault::vault_serving_for_skill_at(root, user, "", &declared, &choices)?;
        for env in declared {
            if matches!(
                policy.skills.get(&skill).and_then(|p| p.get(&env)),
                Some(runtime_env::SkillEnvSource::Team { .. })
            ) {
                continue;
            }
            let (old, identity, source) =
                if overrides.get(&skill).is_some_and(|v| v.contains_key(&env)) {
                    (format!("override/{skill}/{env}"), env.clone(), "override")
                } else if let Some(serving) = serving.get(&env) {
                    let old = if serving.main == env {
                        format!("vault/{}", serving.identity)
                    } else {
                        format!("alias/{}/{env}", serving.identity)
                    };
                    (old, serving.identity.clone(), "vault")
                } else {
                    continue;
                };
            let id = journal.ids.get(&old).ok_or("旧选择无法精确映射")?.clone();
            if source == "vault" && meta.allows(&skill, &identity) {
                store
                    .allowed
                    .entry(id.clone())
                    .or_default()
                    .insert(skill.clone());
            }
            store.selections.entry(skill.clone()).or_default().insert(
                env,
                Selection {
                    key_id: id,
                    legacy_identity: identity,
                    source: source.into(),
                },
            );
        }
    }
    commit(root, &mut store)?;
    checkpoint("selections")?;
    // Verify every decrypted value and every selected old identity before the switch.
    for (old, value) in inputs.iter() {
        if read_value(root, &store, &journal.ids[old])?.as_str() != value.as_str() {
            return Err("迁移值验证失败".into());
        }
    }
    for selections in store.selections.values() {
        for selection in selections.values() {
            if !store.records.contains_key(&selection.key_id) {
                return Err("迁移选择验证失败".into());
            }
        }
    }
    journal.stage = "verified".into();
    runtime_env::write_private_json(
        &dir.join("migration-report.json"),
        &serde_json::json!({
            "unselectedLegacySkills": skipped, "backupDir": journal.backup, "message": "别名已拆分，迁移后各把独立更新"
        }),
    )?;
    runtime_env::write_private_json(&path, &journal)?;
    store.migrated = true;
    commit(root, &mut store)?;
    let _ = fs::remove_file(dir.join("staging.json"));
    checkpoint("commit")?;
    cleanup(&journal)?;
    journal.stage = "complete".into();
    runtime_env::write_private_json(&path, &journal)
}
