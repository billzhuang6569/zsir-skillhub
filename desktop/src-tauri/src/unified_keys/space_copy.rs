//! The active target session lease prevents the inactive source identity from changing.
use super::*;
use crate::key_vault::{MigrationKeyChoice, MigrationKeyConflict};

#[allow(clippy::too_many_arguments)]
pub(crate) fn copy_space_keys_at(
    source_root: &Path,
    source_user: &str,
    target_root: &Path,
    target_user: &str,
    choices: &[MigrationKeyChoice],
    mapping: &BTreeMap<String, String>,
    receipt: &str,
) -> Result<(), String> {
    let receipt_path = crate::key_vault::migration_key_receipt(target_root, target_user, receipt)?;
    if receipt_path.exists() && runtime_env::read_private_json::<bool>(&receipt_path)? {
        return Ok(());
    }
    let mut target = load(target_root, target_user)?;
    if !exists(source_root, source_user)? {
        return Err("KEY_MIGRATION_REQUIRED: 请先完成来源身份的加密迁移".into());
    }
    let source = load(source_root, source_user)?;
    let entries: Vec<_> = source
        .records
        .iter()
        .filter(|(_, r)| r.metadata.is_owner)
        .map(|(id, r)| {
            (
                id.clone(),
                r.metadata.env_name.clone(),
                r.metadata.note.clone(),
            )
        })
        .collect();
    let mut copied = BTreeMap::new();
    for choice in choices {
        let destination = match &choice.conflict {
            MigrationKeyConflict::Rename { name } => name,
            _ => &choice.name,
        };
        if matches!(choice.conflict, MigrationKeyConflict::Skip)
            && target
                .records
                .values()
                .any(|r| r.metadata.env_name == *destination)
        {
            continue;
        }
        if !entries.iter().any(|(_, env, _)| env == &choice.name) {
            return Err(
                "MIGRATION_KEY_NOT_COPYABLE: 没有本人拥有的原钥匙；共享接收值不能复制为自己的资产"
                    .into(),
            );
        }
        for (old, env, note) in entries.iter().filter(|(_, env, _)| env == &choice.name) {
            let identity = format!("space/{receipt}/{source_user}/{old}");
            let id = target
                .legacy
                .entry(identity)
                .or_insert_with(|| uuid::Uuid::new_v4().to_string())
                .clone();
            copied.insert(old.clone(), id.clone());
            if target.records.contains_key(&id) {
                continue;
            }
            // Persist stable IDs before writing any value, so retries never duplicate assets.
            commit(target_root, &mut target)?;
            let value = read_value(source_root, &source, old)?;
            let metadata = local_metadata(target_user, &id, destination, note);
            let state = if target.space_id == "local" {
                SyncState::LocalOnly
            } else {
                SyncState::PendingUpload
            };
            put_value(target_root, &mut target, metadata, state, &value)?;
            let allowed = source.allowed.get(old).cloned().unwrap_or_default();
            let blocked = source.blocked.get(old).cloned().unwrap_or_default();
            target.allowed.insert(
                id.clone(),
                allowed
                    .iter()
                    .filter_map(|s| mapping.get(s).cloned())
                    .collect(),
            );
            target.blocked.insert(
                id.clone(),
                blocked
                    .iter()
                    .filter_map(|s| mapping.get(s).cloned())
                    .collect(),
            );
            target.auto_allow_excluded.insert(
                id,
                source
                    .auto_allow_excluded
                    .get(old)
                    .into_iter()
                    .flatten()
                    .filter_map(|s| mapping.get(s).cloned())
                    .collect(),
            );
            let _ = env;
        }
    }
    {
        for (skill, selections) in &source.selections {
            if let Some(skill) = mapping.get(skill) {
                for (env, selection) in selections {
                    if let Some(id) = copied.get(&selection.key_id) {
                        if target
                            .records
                            .get(id)
                            .is_some_and(|r| r.metadata.env_name == *env)
                        {
                            target
                                .selections
                                .entry(skill.clone())
                                .or_default()
                                .entry(env.clone())
                                .or_insert(Selection {
                                    key_id: id.clone(),
                                    legacy_identity: id.clone(),
                                    source: "vault".into(),
                                });
                        }
                    }
                }
            }
        }
    }
    commit(target_root, &mut target)?;
    runtime_env::write_private_json(&receipt_path, &true)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn recover_space_journal_at(
    root: &Path,
    user: &str,
    receipt: &str,
    names: &[String],
    meta: &crate::key_vault::VaultMeta,
    values: &BTreeMap<String, String>,
    journal: &Path,
) -> Result<(), String> {
    let receipt_path = crate::key_vault::migration_key_receipt(root, user, receipt)?;
    if receipt_path.exists() && runtime_env::read_private_json::<bool>(&receipt_path)? {
        return Ok(());
    }
    let mut store = load(root, user)?;
    let text = Zeroizing::new(
        crate::commands::read_env_file_for_update(journal)?.ok_or("迁移恢复记录消失")?,
    );
    backup_text(
        root,
        &store,
        &root
            .join("env-import-backups")
            .join(format!("space-journal-{receipt}.json")),
        journal,
        &text,
    )?;
    for (identity, value) in values.iter().filter(|(id, _)| {
        names
            .iter()
            .any(|n| crate::key_vault::identity_main(id) == n)
    }) {
        let env = crate::key_vault::identity_main(identity);
        let note = meta
            .identity_variant(identity)
            .map(|(_, note)| note)
            .unwrap_or_default();
        let mut envs = vec![env.to_string()];
        if let Some(main) = meta.keys.get(env) {
            envs.extend(main.aliases.iter().cloned());
        }
        for env in envs {
            let old = format!("space-recovery/{receipt}/{identity}/{env}");
            let id = store
                .legacy
                .entry(old)
                .or_insert_with(|| uuid::Uuid::new_v4().to_string())
                .clone();
            if store.records.contains_key(&id) {
                continue;
            }
            commit(root, &mut store)?;
            let metadata = local_metadata(user, &id, &env, &note);
            let state = if store.space_id == "local" {
                SyncState::LocalOnly
            } else {
                SyncState::PendingUpload
            };
            put_value(root, &mut store, metadata, state, value)?;
            if let Some(entry) = meta.keys.get(identity) {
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
    runtime_env::write_private_json(&receipt_path, &true)
}
