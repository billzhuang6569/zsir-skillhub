//! Existing APP entrypoints use independent IDs while the new layout is being introduced.
use super::*;
use crate::key_vault::{KeyVariantOption, VaultKeyRow, VaultKeySkill, VaultServing};

pub(crate) fn state(store: &Store) -> SyncState {
    if store.space_id == "local" {
        SyncState::LocalOnly
    } else {
        SyncState::PendingUpload
    }
}
pub fn resolve_at(
    root: &Path,
    user: &str,
    name: &str,
    variant: Option<&str>,
) -> Result<String, String> {
    resolve(&load(root, user)?, name, variant)
}
pub fn resolve(store: &Store, name: &str, variant: Option<&str>) -> Result<String, String> {
    if let Some(id) = variant
        .filter(|id| uuid::Uuid::parse_str(id).is_ok())
        .or_else(|| uuid::Uuid::parse_str(name).is_ok().then_some(name))
    {
        let id = canonical_id(store, id);
        if store.records.contains_key(&id) {
            return Ok(id);
        }
        return Err("NEEDS_CHOICE: 原钥匙不可用".into());
    }
    let identity = variant.map_or_else(
        || name.to_string(),
        |v| crate::key_vault::variant_entry_name(name, v),
    );
    if let Some(id) = store
        .legacy
        .get(&format!("vault/{identity}"))
        .filter(|id| store.records.contains_key(*id))
    {
        return Ok(id.clone());
    }
    let candidates: Vec<_> = store
        .records
        .values()
        .filter(|r| r.metadata.env_name == name)
        .collect();
    if candidates.len() == 1 {
        return Ok(candidates[0].metadata.key_id.clone());
    }
    Err("NEEDS_CHOICE: 请明确选择要修改的钥匙".into())
}
pub fn access_at(
    root: &Path,
    user: &str,
    skill: &str,
    id: &str,
    enabled: bool,
) -> Result<(), String> {
    let mut store = load(root, user)?;
    let id = resolve(&store, id, None)?;
    let bound = bound_identity(root, &store, skill)?;
    for scope in std::iter::once(skill.to_string()).chain(bound) {
        if enabled {
            if let Some(permissions) = store.human_permissions.get_mut(&scope) {
                permissions.remove(&id);
            }
            store.blocked.entry(id.clone()).or_default().remove(&scope);
            store.allowed.entry(id.clone()).or_default().insert(scope);
        } else {
            if let Some(permission) = store
                .human_permissions
                .get_mut(&scope)
                .and_then(|p| p.get_mut(&id))
            {
                permission.revoke();
            }
            store.allowed.entry(id.clone()).or_default().remove(&scope);
            store
                .blocked
                .entry(id.clone())
                .or_default()
                .insert(scope.clone());
            if let Some(once) = store.once_allowed.get_mut(&id) {
                once.remove(&scope);
            }
        }
    }
    commit(root, &mut store)
}
pub fn revoke_at(root: &Path, user: &str, skill: &str, id: &str) -> Result<(), String> {
    let mut store = load(root, user)?;
    let id = resolve(&store, id, None)?;
    let bound = bound_identity(root, &store, skill)?;
    for scope in std::iter::once(skill.to_string()).chain(bound) {
        if let Some(permission) = store
            .human_permissions
            .get_mut(&scope)
            .and_then(|p| p.get_mut(&id))
        {
            permission.revoke();
        }
        store.allowed.entry(id.clone()).or_default().remove(&scope);
        if store.auto_allowed.contains(&id)
            || store.owner_auto_allow && store.records.get(&id).is_some_and(|r| r.metadata.is_owner)
        {
            store
                .blocked
                .entry(id.clone())
                .or_default()
                .insert(scope.clone());
        }
        if let Some(once) = store.once_allowed.get_mut(&id) {
            once.remove(&scope);
        }
    }
    crate::key_vault::consume_mapped_once_at(root, user, skill, &id);
    commit(root, &mut store)
}
pub fn display_at(root: &Path, user: &str, id: &str) -> Result<String, String> {
    let store = load(root, user)?;
    let id = resolve(&store, id, None)?;
    let m = &store.records[&id].metadata;
    Ok(if m.note.is_empty() {
        m.env_name.clone()
    } else {
        format!("{} · {}", m.env_name, m.note)
    })
}
#[cfg(test)]
pub fn delete_at(root: &Path, user: &str, name: &str, variant: Option<&str>) -> Result<(), String> {
    let mut store = load(root, user)?;
    let id = resolve(&store, name, variant)?;
    let record = owned(&store, &id)?;
    if record.sync_state == SyncState::Synced {
        return Err("云端钥匙需在线删除".into());
    }
    store.records.remove(&id);
    commit(root, &mut store)
}
#[cfg(test)]
pub fn label_at(
    root: &Path,
    user: &str,
    name: &str,
    variant: Option<&str>,
    label: &str,
) -> Result<(), String> {
    let mut store = load(root, user)?;
    let id = resolve(&store, name, variant)?;
    let record = owned(&store, &id)?;
    if record.sync_state == SyncState::Synced {
        return Err("云端钥匙需在线更新备注".into());
    }
    let value = read_value(root, &store, &id)?;
    let mut meta = record.metadata;
    meta.note = label.into();
    meta.revision += 1;
    put_value(root, &mut store, meta, record.sync_state, &value)?;
    commit(root, &mut store)
}
#[cfg(test)]
pub fn aliases_at(root: &Path, user: &str, name: &str, aliases: &[String]) -> Result<(), String> {
    let mut store = load(root, user)?;
    let id = resolve(&store, name, None)?;
    let record = owned(&store, &id)?;
    let value = read_value(root, &store, &id)?;
    for alias in aliases {
        if alias == &record.metadata.env_name {
            return Err("请选择不同的变量名".into());
        }
        add(root, &mut store, alias, &record.metadata.note, &value, None)?;
    }
    commit(root, &mut store)
}
pub fn choose_unselected_at(
    root: &Path,
    user: &str,
    env: &str,
    variant: Option<&str>,
) -> Result<(), String> {
    let mut store = load(root, user)?;
    let id = resolve(&store, env, variant)?;
    let managed = crate::workspace::WorkspacePaths::identity_root(root, user).join("skills");
    if managed.exists() {
        for entry in fs::read_dir(&managed).map_err(|_| "无法读取 Skill 清单")? {
            let entry = entry.map_err(|_| "无法读取 Skill 清单")?;
            let skill = entry.file_name().to_string_lossy().into_owned();
            if store
                .selections
                .get(&skill)
                .is_some_and(|s| s.contains_key(env))
            {
                continue;
            }
            let Ok(profile) = runtime_env::read_profile_at(&managed, &skill) else {
                continue;
            };
            if !profile.is_system
                && !crate::spaces::profile_matches_identity(&profile, &store.space_id, user)
            {
                continue;
            }
            let Ok(declaration) = crate::env_declaration::read(&entry.path()) else {
                continue;
            };
            if declaration.entries.iter().any(|d| d.key == env) {
                select(root, &mut store, &skill, env, &id)?;
            }
        }
    }
    commit(root, &mut store)
}
pub(crate) fn bound_identity(
    root: &Path,
    store: &Store,
    skill: &str,
) -> Result<Option<String>, String> {
    let Some(bound) = store.resolver_bindings.get(skill) else {
        return Ok(None);
    };
    let managed =
        crate::workspace::WorkspacePaths::identity_root(root, &store.user_id).join("skills");
    let profile = runtime_env::read_profile_at(&managed, skill)?;
    let current = super::key_resolver::SkillContext::new(&profile, skill, &store.user_id)?;
    if &current.identity != bound {
        return Err(
            "KEY_SELECTION_INVALID: Skill 身份已变化，请明确选择，不能更新旧 Skill 的钥匙".into(),
        );
    }
    Ok(Some(bound.clone()))
}
pub fn fill_target(
    root: &Path,
    store: &Store,
    skill: &str,
    env: &str,
) -> Result<Option<String>, String> {
    let bound = bound_identity(root, store, skill)?;
    if let Some(selection) = bound
        .as_ref()
        .and_then(|stable| store.selections.get(stable))
        .or_else(|| store.selections.get(skill))
        .and_then(|s| s.get(env))
    {
        let record = store
            .records
            .get(&selection.key_id)
            .ok_or("NEEDS_CHOICE: 原钥匙已失效")?;
        if record.metadata.is_owner {
            return Ok(Some(record.metadata.key_id.clone()));
        }
        return Ok(None);
    }
    let candidates: Vec<_> = store
        .records
        .values()
        .filter(|r| r.metadata.is_owner && r.metadata.env_name == env)
        .collect();
    match candidates.as_slice() {
        [] => Ok(None),
        [r] => Ok(Some(r.metadata.key_id.clone())),
        _ => Err("NEEDS_CHOICE: 有多把本人钥匙，请先选择".into()),
    }
}
pub fn add(
    root: &Path,
    store: &mut Store,
    env: &str,
    note: &str,
    value: &str,
    skill: Option<&str>,
) -> Result<String, String> {
    let id = uuid::Uuid::new_v4().to_string();
    let metadata = local_metadata(&store.user_id, &id, env, note);
    put_value(root, store, metadata, state(store), value)?;
    store
        .legacy
        .entry(format!("vault/{env}"))
        .or_insert_with(|| id.clone());
    if let Some(skill) = skill {
        select(root, store, skill, env, &id)?;
        runtime_env::set_personal_source_at(root, &store.user_id, skill, env)?;
        store
            .allowed
            .entry(id.clone())
            .or_default()
            .insert(skill.into());
    }
    Ok(id)
}
pub fn select(
    root: &Path,
    store: &mut Store,
    skill: &str,
    env: &str,
    id: &str,
) -> Result<(), String> {
    runtime_env::validate_skill_id(skill)?;
    let bound = bound_identity(root, store, skill)?;
    let id = canonical_id(store, id);
    let record = store.records.get(&id).ok_or("NEEDS_CHOICE: 原钥匙不可用")?;
    if record.metadata.env_name != env {
        return Err("钥匙变量名与声明不符".into());
    }
    store.selections.entry(skill.into()).or_default().insert(
        env.into(),
        Selection {
            key_id: id.clone(),
            legacy_identity: id,
            source: "vault".into(),
        },
    );
    if let Some(stable) = bound {
        let selected = store.selections[skill][env].clone();
        store
            .selections
            .entry(stable)
            .or_default()
            .insert(env.into(), selected);
    }
    Ok(())
}
pub fn create_at(
    root: &Path,
    user: &str,
    env: &str,
    note: &str,
    value: &str,
    skill: Option<&str>,
) -> Result<String, String> {
    let mut store = load(root, user)?;
    let id = add(root, &mut store, env, note, value, skill)?;
    commit(root, &mut store)?;
    Ok(id)
}
pub fn select_at(root: &Path, user: &str, skill: &str, env: &str, id: &str) -> Result<(), String> {
    let mut store = load(root, user)?;
    select(root, &mut store, skill, env, id)?;
    commit(root, &mut store)
}
pub fn names_at(root: &Path, user: &str) -> Result<BTreeSet<String>, String> {
    Ok(load(root, user)?
        .records
        .values()
        .map(|r| r.metadata.env_name.clone())
        .collect())
}
pub fn variants_at(root: &Path, user: &str, env: &str) -> Result<Vec<KeyVariantOption>, String> {
    Ok(load(root, user)?
        .records
        .values()
        .filter(|r| r.metadata.env_name == env)
        .map(|r| KeyVariantOption {
            id: Some(r.metadata.key_id.clone()),
            label: Some(if r.metadata.note.is_empty() {
                "独立钥匙".into()
            } else {
                r.metadata.note.clone()
            }),
            is_default: false,
        })
        .collect())
}
pub fn serving_at(
    root: &Path,
    user: &str,
    skill: &str,
    declared: &BTreeSet<String>,
) -> Result<BTreeMap<String, VaultServing>, String> {
    let store = load(root, user)?;
    let mut result = BTreeMap::new();
    for env in declared {
        let selected = store
            .selections
            .get(skill)
            .and_then(|s| s.get(env))
            .map(|s| s.key_id.as_str());
        let candidates: Vec<_> = store
            .records
            .values()
            .filter(|r| r.metadata.env_name == *env)
            .collect();
        let record = if let Some(id) = selected {
            store.records.get(id)
        } else if candidates.len() == 1 {
            Some(candidates[0])
        } else {
            None
        };
        if let Some(record) = record {
            result.insert(
                env.clone(),
                VaultServing {
                    main: env.clone(),
                    identity: record.metadata.key_id.clone(),
                    variant: Some(record.metadata.key_id.clone()),
                    label: Some(record.metadata.note.clone()),
                },
            );
        }
    }
    Ok(result)
}
pub fn rows_at(root: &Path, managed: &Path, user: &str) -> Result<Vec<VaultKeyRow>, String> {
    let store = load(root, user)?;
    let mut rows = Vec::new();
    for record in store.records.values() {
        let meta = &record.metadata;
        let mut used = Vec::new();
        if managed.exists() {
            for entry in fs::read_dir(managed).map_err(|_| "无法读取 Skill 清单")? {
                let entry = entry.map_err(|_| "无法读取 Skill 清单")?;
                let skill = entry.file_name().to_string_lossy().into_owned();
                let Ok(profile) = runtime_env::read_profile_at(managed, &skill) else {
                    continue;
                };
                if !profile.is_system
                    && !crate::spaces::profile_matches_identity(&profile, &store.space_id, user)
                {
                    continue;
                }
                let Ok(declared) = crate::env_declaration::read(&entry.path()) else {
                    continue;
                };
                if let Some(dep) = declared.entries.iter().find(|d| d.key == meta.env_name) {
                    let selected = store
                        .selections
                        .get(&skill)
                        .and_then(|s| s.get(&meta.env_name));
                    let unique = store
                        .records
                        .values()
                        .filter(|r| r.metadata.env_name == meta.env_name)
                        .count()
                        == 1;
                    let blocked = store
                        .blocked
                        .get(&meta.key_id)
                        .is_some_and(|b| b.contains(&skill));
                    let allowed = store
                        .allowed
                        .get(&meta.key_id)
                        .is_some_and(|a| a.contains(&skill));
                    let requires = crate::key_vault::skill_requires_consent(&profile);
                    used.push(VaultKeySkill {
                        id: skill.clone(),
                        name: crate::key_vault::profile_display_name(&profile, &skill),
                        declared_key: dep.key.clone(),
                        declared_description: dep.description.clone(),
                        requires_consent: requires,
                        enabled: !blocked && (!requires || allowed),
                        in_use: selected.map_or(unique, |s| s.key_id == meta.key_id),
                    });
                }
            }
        }
        rows.push(VaultKeyRow {
            key_id: Some(meta.key_id.clone()),
            sync_state: Some(record.sync_state.clone()),
            key: meta.env_name.clone(),
            variant: Some(meta.key_id.clone()),
            label: (!meta.note.is_empty()).then(|| meta.note.clone()),
            is_default: false,
            variants: variants_at(root, user, &meta.env_name)?,
            aliases: Vec::new(),
            created_at: None,
            updated_at: None,
            used_by_skills: used,
            allowed_skills: store
                .allowed
                .get(&meta.key_id)
                .map(|s| s.iter().cloned().collect())
                .unwrap_or_default(),
            blocked_skills: store
                .blocked
                .get(&meta.key_id)
                .map(|s| s.iter().cloned().collect())
                .unwrap_or_default(),
            auto_allow: store.auto_allowed.contains(&meta.key_id),
            override_skills: Vec::new(),
            last_used_at: crate::key_vault::read_usage_at(root, user)
                .get(&meta.key_id)
                .copied(),
        });
    }
    Ok(rows)
}

pub struct PreparedImport {
    home: PathBuf,
    session: RuntimeSession,
    root: PathBuf,
    store: Store,
    _keys: runtime_env::SessionLease,
}
pub fn prepare_import(
    home: &Path,
    root: &Path,
    user: &str,
    values: &BTreeMap<String, String>,
) -> Result<PreparedImport, String> {
    let session = runtime_env::read_session_at(home)?;
    if session.user_id() != user || session.storage_root(home) != root {
        return Err(crate::spaces::STALE.into());
    }
    for (env, value) in values {
        if !runtime_env::valid_env_key(env) || !runtime_env::valid_personal_value(value) {
            return Err("钥匙名称或值无效".into());
        }
    }
    let keys = runtime_env::acquire_key_lock_at(root, user)?;
    migrate(
        root,
        &root.join("envs"),
        &crate::workspace::WorkspacePaths::current_skills(home),
        &session,
    )?;
    let store = load(root, user)?;
    if !values.is_empty() {
        material(root, &store)?;
    }
    Ok(PreparedImport {
        home: home.into(),
        session,
        root: root.into(),
        store,
        _keys: keys,
    })
}
#[derive(Default)]
pub struct ImportOutcome {
    pub warnings: Vec<String>,
    updates: Vec<ImportUpdate>,
}
pub struct ImportUpdate {
    home: PathBuf,
    session: RuntimeSession,
    skill: String,
    id: String,
    env: String,
    revision: u64,
    value: Zeroizing<String>,
}
impl ImportOutcome {
    pub async fn finish(mut self) -> Vec<String> {
        for update in self.updates {
            let result = async {
                let declaration = crate::env_declaration::read(
                    &crate::workspace::WorkspacePaths::current_skills(&update.home)
                        .join(&update.skill),
                )?;
                declaration.require_valid()?;
                if !declaration.entries.iter().any(|d| d.key == update.env) {
                    return Err("声明已变化，请重新确认导入值".into());
                }
                let mut ctx = Context::capture_async(&update.home, &update.session).await?;
                update_in_context(
                    &mut ctx,
                    &update.id,
                    update.revision,
                    None,
                    None,
                    Some(update.value),
                )
                .await?;
                ctx.locked(|root, store| {
                    select(root, store, &update.skill, &update.env, &update.id)?;
                    runtime_env::set_personal_source_at(
                        root,
                        &store.user_id,
                        &update.skill,
                        &update.env,
                    )?;
                    store
                        .allowed
                        .entry(update.id)
                        .or_default()
                        .insert(update.skill);
                    commit(root, store)
                })
            }
            .await;
            if let Err(error) = result {
                self.warnings
                    .push(format!("导入值未保存，请在钥匙页处理：{error}"));
            }
        }
        self.warnings
    }
}
pub(crate) fn fill_local(
    root: &Path,
    store: &mut Store,
    skill: &str,
    env: &str,
    value: &str,
) -> Result<Option<(String, u64)>, String> {
    if let Some(id) = fill_target(root, store, skill, env)? {
        let record = owned(store, &id)?;
        if record.sync_state == SyncState::Synced {
            return Ok(Some((id, record.metadata.revision)));
        }
        if store
            .uploads
            .get(&id)
            .is_some_and(|u| u.parked_reason.is_none())
        {
            return Err("钥匙正在上传，请同步后再填写".into());
        }
        if read_value(root, store, &id)?.as_str() != value {
            let mut metadata = record.metadata;
            metadata.revision += 1;
            put_value(root, store, metadata, record.sync_state, value)?;
        }
        select(root, store, skill, env, &id)?;
        runtime_env::set_personal_source_at(root, &store.user_id, skill, env)?;
        store.blocked.entry(id.clone()).or_default().remove(skill);
        store.allowed.entry(id).or_default().insert(skill.into());
    } else {
        add(root, store, env, "导入的钥匙", value, Some(skill))?;
    }
    Ok(None)
}
impl PreparedImport {
    pub fn save(
        mut self,
        skill: &str,
        declared: &BTreeSet<String>,
        values: &BTreeMap<String, String>,
    ) -> Result<ImportOutcome, String> {
        let mut outcome = ImportOutcome::default();
        for (env, value) in values {
            if !declared.contains(env) {
                outcome.warnings.push(format!(
                    "{env} 未在 SKILL.md 声明，未创建钥匙；请先确认需求"
                ));
                continue;
            }
            if let Some((id, revision)) =
                fill_local(&self.root, &mut self.store, skill, env, value)?
            {
                outcome.updates.push(ImportUpdate {
                    home: self.home.clone(),
                    session: self.session.clone(),
                    skill: skill.into(),
                    id,
                    env: env.clone(),
                    revision,
                    value: Zeroizing::new(value.clone()),
                });
            }
        }
        commit(&self.root, &mut self.store)?;
        Ok(outcome)
    }
}
pub fn import_at(
    root: &Path,
    user: &str,
    skill: &str,
    values: &BTreeMap<String, String>,
) -> Result<(), String> {
    let managed = crate::workspace::WorkspacePaths::identity_root(root, user).join("skills");
    let declaration = crate::env_declaration::read(&managed.join(skill))?;
    let declared = declaration
        .entries
        .iter()
        .map(|d| d.key.as_str())
        .collect::<BTreeSet<_>>();
    let mut store = load(root, user)?;
    for (env, value) in values {
        if !declared.contains(env.as_str()) {
            continue;
        }
        if fill_local(root, &mut store, skill, env, value)?.is_some() {
            return Err("本人已有已同步钥匙，请在线按 keyId 更新值".into());
        }
    }
    commit(root, &mut store)
}

pub fn auto_allow_at(
    root: &Path,
    user: &str,
    name: Option<&str>,
    variant: Option<&str>,
    enabled: bool,
) -> Result<(), String> {
    let mut store = load(root, user)?;
    if let Some(name) = name {
        let id = resolve(&store, name, variant)?;
        owned(&store, &id)?;
        if enabled {
            store.auto_allowed.insert(id);
        } else {
            store.auto_allowed.remove(&id);
        }
    } else {
        store.owner_auto_allow = enabled;
    }
    commit(root, &mut store)
}

pub fn owner_auto_allow_at(root: &Path, user: &str) -> Result<bool, String> {
    Ok(load(root, user)?.owner_auto_allow)
}
