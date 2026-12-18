//! One metadata-only resolver; persistence and network authorization are explicit operations.
use super::*;
use crate::{env_declaration::EnvDeclarationSnapshot, SkillHubProfile};
#[cfg(test)]
pub mod tests;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub key_id: String,
    pub env_name: String,
    pub revision: u64,
    pub source: String,
    pub owner: bool,
    pub value_ready: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub team_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub team_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_name: Option<String>,
}
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum State {
    Configured {
        #[serde(rename = "keyId")]
        key_id: String,
        source: String,
    },
    NeedsChoice {
        candidates: Vec<Candidate>,
    },
    Missing,
    NeedsConsent {
        #[serde(rename = "keyId")]
        key_id: String,
    },
    SelectionInvalid {
        reason: String,
        #[serde(rename = "previousKeyId")]
        previous_key_id: String,
    },
    NeedsOnline {
        reason: String,
    },
    Syncing,
    #[allow(dead_code)]
    OptionalSkipped,
}
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Resolution {
    pub env_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected_key_id: Option<String>,
    pub available_candidates: Vec<Candidate>,
    pub required: bool,
    #[serde(flatten)]
    pub state: State,
    pub reason_code: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_code: Option<String>,
    pub next_action: String,
    pub app_location: serde_json::Value,
}
impl Resolution {
    pub fn configured_id(&self) -> Option<&str> {
        match &self.state {
            State::Configured { key_id, .. } => Some(key_id),
            _ => None,
        }
    }
}
#[allow(clippy::too_many_arguments)]
pub fn compute(
    env: &str,
    required: bool,
    selected: Option<&str>,
    candidates: &[Candidate],
    complete: bool,
    allowed: &BTreeSet<String>,
    network_failures: &BTreeMap<String, String>,
    skill: &str,
) -> Resolution {
    let choices: BTreeMap<_, _> = candidates
        .iter()
        .filter(|c| c.env_name == env)
        .map(|c| (c.key_id.as_str(), c))
        .collect();
    let state = if let Some(id) = selected {
        if network_failures.contains_key(id) {
            State::NeedsOnline {
                reason: failure_info(&network_failures[id]).1.into(),
            }
        } else {
            match choices.get(id) {
                None => State::SelectionInvalid {
                    reason: "原钥匙已删除、失权或变量名已改变，请确认更换".into(),
                    previous_key_id: id.into(),
                },
                Some(c) if !c.value_ready => State::Syncing,
                Some(_) if !allowed.contains(id) => State::NeedsConsent { key_id: id.into() },
                Some(c) => State::Configured {
                    key_id: id.into(),
                    source: c.source.clone(),
                },
            }
        }
    } else if !complete {
        State::Syncing
    } else {
        match choices.values().copied().collect::<Vec<_>>().as_slice() {
            [] => State::Missing,
            [c] if network_failures.contains_key(&c.key_id) => State::NeedsOnline {
                reason: failure_info(&network_failures[&c.key_id]).1.into(),
            },
            [c] if !c.value_ready => State::Syncing,
            [c] if !allowed.contains(&c.key_id) => State::NeedsConsent {
                key_id: c.key_id.clone(),
            },
            [c] => State::Configured {
                key_id: c.key_id.clone(),
                source: c.source.clone(),
            },
            _ => State::NeedsChoice {
                candidates: choices.values().map(|c| (*c).clone()).collect(),
            },
        }
    };
    let (reason_code, next_action) = match &state {
        State::Configured { .. } => (
            "KEY_CONFIGURED",
            "可运行；人可通过 env select 或 APP 更换所选钥匙",
        ),
        State::NeedsChoice { .. } => (
            "KEY_NEEDS_CHOICE",
            "请人在终端 env sources 后 env select，或在 APP 选择具体钥匙",
        ),
        State::Missing => ("MISSING_KEY", "添加钥匙或请求共享"),
        State::NeedsConsent { .. } => (
            "NEEDS_CONSENT",
            "请人在自己可控 TTY 运行 env grant，或在 APP 确认使用这把钥匙",
        ),
        State::SelectionInvalid { .. } => (
            "KEY_SELECTION_INVALID",
            "请人在终端 env sources 后 env select，或在 APP 明确更换",
        ),
        State::NeedsOnline { .. } => ("KEY_NEEDS_ONLINE", "登录并联网确认共享权限后重试"),
        State::Syncing => ("KEY_SYNCING", "等待完整授权快照和所选值就绪"),
        State::OptionalSkipped => ("KEY_OPTIONAL_SKIPPED", "可选项已跳过"),
    };
    let cause_code = selected
        .or_else(|| {
            (choices.len() == 1)
                .then(|| choices.keys().next().copied())
                .flatten()
        })
        .and_then(|id| network_failures.get(id))
        .and_then(|error| failure_info(error).0);
    let next_action = if cause_code == Some("KEY_ACCESS_DENIED") {
        "请检查来源团队授权，或重新选择允许的钥匙来源"
    } else {
        next_action
    };
    Resolution {
        env_name: env.into(),
        selected_key_id: selected.map(str::to_string),
        available_candidates: choices.values().map(|c| (*c).clone()).collect(),
        required,
        state,
        reason_code: reason_code.into(),
        cause_code: cause_code.map(str::to_string),
        next_action: next_action.into(),
        app_location: serde_json::json!({"skillId":skill,"tab":"keys","envName":env}),
    }
}

pub(crate) fn failure_info(error: &str) -> (Option<&str>, &str) {
    match error.split_once(": ") {
        Some((code, message))
            if [
                "SERVER_UPGRADE_REQUIRED",
                "UNAUTHORIZED",
                "DECLARATION_MISMATCH",
                "KEY_RUN_CONFLICT",
                "KEY_NETWORK_ERROR",
                "KEY_ACCESS_DENIED",
                "KEY_SERVICE_UNAVAILABLE",
                "KEY_INSTANCE_CHANGED",
                "KEY_REVISION_CHANGED",
            ]
            .contains(&code) =>
        {
            (Some(code), message)
        }
        _ => (None, error),
    }
}

#[derive(Clone, Serialize, Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SelectionWrite {
    pub skill: serde_json::Value,
    pub env_name: String,
    pub key_id: String,
}
#[derive(Clone)]
pub struct SkillContext {
    pub(crate) session_binding: Option<String>,
    pub source_team_id: Option<String>,
    pub version_id: Option<String>,
    pub identity: String,
    pub local_id: String,
    pub server: serde_json::Value,
    pub selection_server: Option<serde_json::Value>,
    pub requires_consent: bool,
}
impl SkillContext {
    pub fn new(profile: &SkillHubProfile, local: &str, user: &str) -> Result<Self, String> {
        if !crate::sidecar_identity_matches_directory(profile.id.as_deref(), local) {
            return Err("KEY_SKILL_IDENTITY_INVALID: Skill 稳定身份无效".into());
        }
        let entry = profile
            .library_entry_id
            .as_deref()
            .filter(|_| profile.library_account_id.as_deref() == Some(user));
        let source_team_id = profile
            .team_shared_from
            .clone()
            .filter(|_| profile.acquisition_source != Some(crate::AcquisitionSource::Marketplace));
        // Even an author-owned team acquisition must authorize its team version,
        // rather than use the editable personal/localSkill authorization path.
        let version = source_team_id
            .as_ref()
            .and(profile.source_version_id.as_deref())
            .or_else(|| crate::env_declaration::runtime_source_version(profile));
        if (source_team_id.is_some() || !crate::env_declaration::editable(profile))
            && version.is_none()
        {
            return Err(
                "KEY_SKILL_SYNC_REQUIRED: 缺少实际运行版本，请联网同步 Skill 后重试".into(),
            );
        }
        let identity = serde_json::to_string(&(
            if entry.is_some() { "library" } else { "local" },
            entry.or(profile.id.as_deref()),
            &profile.team_shared_from,
        ))
        .map_err(|_| "Skill 身份无效")?;
        let cloud_context = if let Some(entry) = entry {
            serde_json::json!({"librarySkillId": entry, "versionId":version,"sourceTeamId":source_team_id})
        } else if let (Some(id), Some(version)) = (
            runtime_env::profile_server_id_for_runtime(profile, user),
            version,
        ) {
            serde_json::json!({"serverSkillId":id,"versionId":version,"sourceTeamId":source_team_id})
        } else {
            serde_json::json!({"localSkill":true})
        };
        if source_team_id.is_some() && cloud_context.get("localSkill").is_some() {
            return Err(
                "KEY_SKILL_SYNC_REQUIRED: 团队 Skill 缺少云端来源，请联网同步后重试".into(),
            );
        }
        let mut cloud_context = cloud_context;
        if let Some(object) = cloud_context.as_object_mut() {
            object.retain(|_, v| !v.is_null());
        }
        let selection_server = cloud_context
            .get("localSkill")
            .is_none()
            .then(|| cloud_context.clone());
        let server = if source_team_id.is_none() && crate::env_declaration::editable(profile) {
            serde_json::json!({"localSkill":true})
        } else {
            cloud_context
        };
        Ok(Self {
            session_binding: None,
            source_team_id,
            version_id: version.map(str::to_string),
            identity,
            local_id: local.into(),
            server,
            selection_server,
            requires_consent: crate::key_vault::skill_requires_consent(profile),
        })
    }
}
pub(crate) fn legacy_scope<'a>(store: &'a Store, skill: &'a SkillContext) -> Option<&'a str> {
    if store.resolver_retired.contains(&skill.local_id) {
        return None;
    }
    match store.resolver_bindings.get(&skill.local_id) {
        Some(bound) if bound != &skill.identity => None,
        _ => Some(&skill.local_id),
    }
}
pub(crate) fn selection_record<'a>(
    store: &'a Store,
    skill: &SkillContext,
    env: &str,
) -> Option<&'a Selection> {
    store
        .selections
        .get(&skill.identity)
        .and_then(|s| s.get(env))
        .or_else(|| {
            legacy_scope(store, skill)
                .and_then(|old| store.selections.get(old))
                .and_then(|s| s.get(env))
        })
}
pub(crate) fn selection<'a>(store: &'a Store, skill: &SkillContext, env: &str) -> Option<&'a str> {
    selection_record(store, skill, env).map(|s| s.key_id.as_str())
}
fn from_source_team(store: &Store, skill: &SkillContext, id: &str) -> bool {
    skill.source_team_id.as_ref().is_some_and(|team| {
        store.records.get(id).is_some_and(|record| {
            let metadata = record.pending.as_ref().unwrap_or(&record.metadata);
            metadata
                .sources
                .iter()
                .any(|source| matches!(source, Source::Team { team_id, .. } if team_id == team))
        })
    })
}
pub(crate) fn permitted(store: &Store, skill: &SkillContext, id: &str) -> bool {
    // Human review installs a legacy blocked sentinel for older clients; its
    // explicit session-bound decision must be evaluated before that sentinel.
    if let Some(permission) = store
        .human_permissions
        .get(&skill.identity)
        .and_then(|p| p.get(id))
    {
        return permission.permits(skill.session_binding.as_deref());
    }
    let old = legacy_scope(store, skill);
    let blocked = store
        .blocked
        .get(id)
        .is_some_and(|s| s.contains(&skill.identity) || old.is_some_and(|s0| s.contains(s0)));
    if blocked {
        return false;
    }
    // A team-source Skill may use that team's existing grant. Runtime still
    // authorizes every shared use online; this never creates a personal grant.
    if from_source_team(store, skill, id) {
        return true;
    }
    if !skill.requires_consent {
        return true;
    }
    let automatic = store.records.get(id).is_some_and(|r| r.metadata.is_owner)
        && (store.owner_auto_allow || store.auto_allowed.contains(id))
        && !store
            .auto_allow_excluded
            .get(id)
            .is_some_and(|s| s.contains(&skill.identity) || old.is_some_and(|o| s.contains(o)));
    automatic
        || store
            .allowed
            .get(id)
            .is_some_and(|s| s.contains(&skill.identity) || old.is_some_and(|s0| s.contains(s0)))
        || store
            .once_allowed
            .get(id)
            .and_then(|s| s.get(&skill.identity))
            .is_some_and(|at| *at > crate::key_vault::now_ms())
}
pub(crate) fn persist_permission(
    store: &mut Store,
    skill: &SkillContext,
    id: &str,
    permission: &str,
) {
    if let Some(permissions) = store.human_permissions.get_mut(&skill.identity) {
        permissions.remove(id);
    }
    let old = legacy_scope(store, skill).map(str::to_string);
    store
        .blocked
        .entry(id.into())
        .or_default()
        .remove(&skill.identity);
    if let Some(old) = &old {
        store.blocked.entry(id.into()).or_default().remove(old);
    }
    if permission == "always" {
        store
            .auto_allow_excluded
            .entry(id.into())
            .or_default()
            .remove(&skill.identity);
        store
            .allowed
            .entry(id.into())
            .or_default()
            .insert(skill.identity.clone());
    } else {
        store
            .auto_allow_excluded
            .entry(id.into())
            .or_default()
            .insert(skill.identity.clone());
        // An explicit narrower grant replaces prior persistent consent, including its migrated scope.
        if let Some(allowed) = store.allowed.get_mut(id) {
            allowed.remove(&skill.identity);
            if let Some(old) = old {
                allowed.remove(&old);
            }
        }
        store.once_allowed.entry(id.into()).or_default().insert(
            skill.identity.clone(),
            crate::key_vault::now_ms() + 10 * 60 * 1000,
        );
    }
}
pub(crate) fn cached_owner(record: &Record) -> bool {
    record.metadata.is_owner
        && record.blob.is_some()
        && record
            .pending
            .as_ref()
            .is_none_or(|m| m.env_name == record.metadata.env_name)
}
pub(crate) fn complete_local(root: &Path, store: &Store) -> bool {
    store.space_id == "local"
        || runtime_env::guest_identity_matches_at(root, &store.user_id)
            && store
                .records
                .values()
                .all(|r| r.metadata.is_owner && r.sync_state != SyncState::Synced)
}
pub(crate) fn candidates(store: &Store) -> Vec<Candidate> {
    store
        .records
        .values()
        .map(|r| {
            let m = if cached_owner(r) {
                &r.metadata
            } else {
                r.pending.as_ref().unwrap_or(&r.metadata)
            };
            Candidate {
                key_id: m.key_id.clone(),
                env_name: m.env_name.clone(),
                revision: m.revision,
                source: if m.is_owner { "owner" } else { "shared" }.into(),
                owner: m.is_owner,
                value_ready: r.blob.is_some() && (r.pending.is_none() || cached_owner(r)),
                team_id: None,
                team_name: None,
                provider_name: None,
            }
        })
        .collect()
}
pub(crate) fn owned_required(
    store: &Store,
    skill: &SkillContext,
    declaration: &EnvDeclarationSnapshot,
) -> bool {
    declaration.entries.iter().all(|d| {
        selection(store, skill, &d.key)
            .and_then(|id| store.records.get(id))
            .is_some_and(|r| cached_owner(r) && r.metadata.env_name == d.key)
    })
}
pub(crate) fn old_team_choices(
    root: &Path,
    store: &mut Store,
    skill: &SkillContext,
    legacy: &[Candidate],
) -> Result<(), String> {
    let Some(old) = legacy_scope(store, skill).map(str::to_string) else {
        return Ok(());
    };
    for id in store.records.keys().cloned().collect::<Vec<_>>() {
        if let Some(expires) =
            crate::key_vault::mapped_once_grant_at(root, &store.user_id, &old, &id)
        {
            store
                .once_allowed
                .entry(id)
                .or_default()
                .insert(skill.identity.clone(), expires);
        }
    }
    let path = runtime_env::policy_path_at(root, &store.user_id);
    if !path.try_exists().map_err(|_| "KEY_POLICY_UNREADABLE")? {
        return Ok(());
    }
    #[derive(Deserialize)]
    struct Policy {
        #[serde(default)]
        skills: BTreeMap<String, BTreeMap<String, runtime_env::SkillEnvSource>>,
    }
    let policy: Policy = runtime_env::read_private_json(&path)?;
    for (env, source) in policy.skills.get(&old).into_iter().flatten() {
        if let runtime_env::SkillEnvSource::Team { team_id } = source {
            if selection_record(store, skill, env).is_some() {
                // Inherit once when mapping; later explicit once/deny must not be widened.
                continue;
            }
            let id = legacy
                .iter()
                .find(|c| c.env_name == *env && c.team_id.as_ref() == Some(team_id))
                .map(|c| c.key_id.clone())
                .unwrap_or_else(|| format!("legacy-team:unavailable:{team_id}:{env}"));
            store.selections.entry(old.clone()).or_default().insert(
                env.clone(),
                Selection {
                    key_id: id.clone(),
                    legacy_identity: String::new(),
                    source: "legacy_team".into(),
                },
            );
            if !id.starts_with("legacy-team:unavailable:") {
                store
                    .allowed
                    .entry(id)
                    .or_default()
                    .insert(skill.identity.clone());
            }
        }
    }
    Ok(())
}

#[derive(Clone, Copy)]
pub struct Readiness {
    unified_complete: bool,
    legacy_complete: bool,
    upgrade_required: bool,
}
pub(crate) fn calculate(
    store: &Store,
    skill: &SkillContext,
    declaration: &EnvDeclarationSnapshot,
    legacy: &[Candidate],
    readiness: Readiness,
    failures: &BTreeMap<String, String>,
) -> Vec<Resolution> {
    let mut failures = failures.clone();
    {
        for d in &declaration.entries {
            if let Some(id) = selection(store, skill, &d.key)
                .filter(|id| id.starts_with("legacy-team:") && !readiness.legacy_complete)
            {
                failures
                    .entry(id.into())
                    .or_insert_with(|| "旧团队权限需登录并联网确认，未清除原选择".into());
            }
        }
    }
    let mut all = candidates(store);
    all.extend_from_slice(legacy);
    let allowed = all
        .iter()
        .filter(|c| permitted(store, skill, &c.key_id))
        .map(|c| c.key_id.clone())
        .collect();
    let complete = readiness.unified_complete && readiness.legacy_complete;
    declaration
        .entries
        .iter()
        .map(|d| {
            let preferred: Vec<_> = all
                .iter()
                .filter(|candidate| {
                    candidate.env_name == d.key && from_source_team(store, skill, &candidate.key_id)
                })
                .cloned()
                .collect();
            let choices = if selection(store, skill, &d.key).is_none() && !preferred.is_empty() {
                &preferred
            } else {
                &all
            };
            let mut result = compute(
                &d.key,
                d.required,
                selection(store, skill, &d.key),
                choices,
                complete,
                &allowed,
                &failures,
                &skill.local_id,
            );
            result.available_candidates = all
                .iter()
                .filter(|candidate| candidate.env_name == d.key)
                .cloned()
                .collect();
            result.app_location["teamId"] = serde_json::json!(skill.source_team_id);
            result.app_location["versionId"] = serde_json::json!(skill.version_id);
            if readiness.upgrade_required && matches!(result.state, State::Syncing) {
                result.reason_code = "SERVER_UPGRADE_REQUIRED".into();
                result.cause_code = Some("SERVER_UPGRADE_REQUIRED".into());
                result.next_action =
                    "请升级服务器，或由人在终端 env select / APP 明确选择已有本机或旧团队来源"
                        .into();
            }
            if let Some(id) = selection(store, skill, &d.key) {
                if let State::SelectionInvalid { reason, .. } = &mut result.state {
                    if id.starts_with("legacy-team:") && readiness.legacy_complete {
                        *reason = "原团队已不再提供这把钥匙，请明确重新选择".into();
                        result.cause_code = Some("KEY_LEGACY_UNAVAILABLE".into());
                    } else if let Some(code) = store.invalidated.get(id) {
                        result.cause_code = Some(code.clone());
                        *reason = if code == "KEY_DELETED" {
                            "原钥匙已删除，请明确选择另一把"
                        } else {
                            "原钥匙的授权已失效，请明确选择另一把"
                        }
                        .into();
                    } else if store.records.contains_key(id) {
                        result.cause_code = Some("KEY_NAME_CHANGED".into());
                    }
                }
            }
            if let Some(id) = selection(store, skill, &d.key).filter(|id| {
                !permitted(store, skill, id)
                    && store.blocked.get(*id).is_some_and(|s| {
                        s.contains(&skill.identity)
                            || legacy_scope(store, skill).is_some_and(|old| s.contains(old))
                    })
            }) {
                result.state = State::SelectionInvalid {
                    reason: "此钥匙已为该 Skill 停用，请明确选择并允许".into(),
                    previous_key_id: id.into(),
                };
                result.reason_code = "KEY_SELECTION_INVALID".into();
                result.next_action = "在 APP 确认使用或选择另一把钥匙".into();
            }
            result
        })
        .collect()
}
pub(crate) fn adopt(store: &mut Store, skill: &SkillContext) {
    if store
        .resolver_bindings
        .get(&skill.local_id)
        .is_some_and(|old| old != &skill.identity)
    {
        store.resolver_retired.insert(skill.local_id.clone());
    }
    if legacy_scope(store, skill).is_some() {
        if let Some(old) = store.selections.get(&skill.local_id).cloned() {
            let chosen = store.selections.entry(skill.identity.clone()).or_default();
            for (env, value) in old {
                chosen.entry(env).or_insert(value);
            }
        }
        for ids in [
            &mut store.allowed,
            &mut store.blocked,
            &mut store.auto_allow_excluded,
        ] {
            for skills in ids.values_mut() {
                if skills.contains(&skill.local_id) {
                    skills.insert(skill.identity.clone());
                }
            }
        }
    }
    store
        .resolver_bindings
        .insert(skill.local_id.clone(), skill.identity.clone());
}
pub(crate) fn persist_selection(store: &mut Store, skill: &SkillContext, env: &str, id: &str) {
    let changed = store
        .selections
        .get(&skill.identity)
        .and_then(|s| s.get(env))
        .map(|s| s.key_id.as_str())
        != Some(id);
    adopt(store, skill);
    store
        .selections
        .entry(skill.identity.clone())
        .or_default()
        .insert(
            env.into(),
            Selection {
                key_id: id.into(),
                legacy_identity: String::new(),
                source: "resolver".into(),
            },
        );
    if changed
        && !id.starts_with("legacy-team:")
        && skill.selection_server.is_some()
        && store.snapshot_at.is_some()
    {
        let write = SelectionWrite {
            skill: skill.selection_server.clone().expect("cloud context"),
            env_name: env.into(),
            key_id: id.into(),
        };
        let slot = serde_json::to_string(&(&skill.identity, env)).expect("string tuple");
        store.selection_uploads.insert(slot, write);
    }
}
pub fn local_status_at(
    root: &Path,
    user: &str,
    local: &str,
    profile: &SkillHubProfile,
    declaration: &EnvDeclarationSnapshot,
) -> Result<Vec<Resolution>, String> {
    local_status_inner(root, user, local, profile, declaration, None)
}
pub fn local_status_for_session_at(
    root: &Path,
    session: &RuntimeSession,
    local: &str,
    profile: &SkillHubProfile,
    declaration: &EnvDeclarationSnapshot,
) -> Result<Vec<Resolution>, String> {
    crate::spaces::require_profile(profile, session)?;
    local_status_inner(
        root,
        session.user_id(),
        local,
        profile,
        declaration,
        Some(super::human::session_binding(session)),
    )
}
fn local_status_inner(
    root: &Path,
    user: &str,
    local: &str,
    profile: &SkillHubProfile,
    declaration: &EnvDeclarationSnapshot,
    binding: Option<String>,
) -> Result<Vec<Resolution>, String> {
    let mut skill = SkillContext::new(profile, local, user)?;
    skill.session_binding = binding;
    let mut store = load(root, user)?;
    old_team_choices(root, &mut store, &skill, &[])?;
    // A known owned selection is independent of discovery of other sources.
    let no_legacy = complete_local(root, &store);
    let mut rows = calculate(
        &store,
        &skill,
        declaration,
        &[],
        Readiness {
            unified_complete: no_legacy,
            legacy_complete: no_legacy,
            upgrade_required: false,
        },
        &BTreeMap::new(),
    );
    for row in &mut rows {
        if matches!(row.state, State::Configured { ref source, .. } if source == "shared") {
            row.next_action = "已缓存并选择；运行前仍需联网复验共享权限".into();
        }
    }
    Ok(rows)
}
pub async fn status_at(
    home: &Path,
    managed: &Path,
    session: &RuntimeSession,
    local: &str,
) -> Result<Vec<Resolution>, String> {
    let result = status_once_at(home, managed, session, local).await;
    if result
        .as_ref()
        .is_err_and(|e| e.starts_with("KEY_CACHE_CHANGED"))
    {
        status_once_at(home, managed, session, local).await
    } else {
        result
    }
}
pub(crate) async fn status_once_at(
    home: &Path,
    managed: &Path,
    session: &RuntimeSession,
    local: &str,
) -> Result<Vec<Resolution>, String> {
    runtime_env::validate_skill_id(local)?;
    let profile = runtime_env::read_profile_at(managed, local)?;
    crate::spaces::require_profile(&profile, session)?;
    let declaration = crate::env_declaration::read(&managed.join(local))?;
    declaration.require_valid()?;
    crate::env_declaration::require_source(&managed.join(local), &profile)?;
    let mut skill = SkillContext::new(&profile, local, session.user_id())?;
    skill.session_binding = Some(super::human::session_binding(session));
    let root = session.storage_root(home);
    let mut store = {
        let _lease = runtime_env::acquire_current_session_lease_at(home, session)?
            .ok_or(crate::spaces::STALE)?;
        let _keys = runtime_env::acquire_key_lock_at(&root, session.user_id())?;
        load(&root, session.user_id())?
    };
    let skip = owned_required(&store, &skill, &declaration);
    let mut fresh = complete_local(&root, &store);
    let mut upgrade_required = false;
    let mut accepted_snapshot = false;
    if !fresh && !skip && session.auth_token().is_some() {
        if let Ok(service) = SessionService::for_session(home, session).await {
            if let Ok(health) = service.health().await {
                if !health.capabilities.iter().any(|c| c == CAPABILITY) {
                    upgrade_required = true;
                    fresh = false;
                } else if accept_health(health, session, &mut store).is_ok() {
                    if let Ok(snapshot) = service.snapshot().await {
                        fresh = check_snapshot_watermark(&root, &store, &snapshot.snapshot_at)
                            .is_ok()
                            && preview_snapshot(&mut store, snapshot).is_ok();
                        accepted_snapshot = fresh;
                    }
                }
            }
        }
    }
    // Commit confirmed loss before waiting for legacy metadata from another endpoint.
    if accepted_snapshot {
        let _lease = runtime_env::acquire_current_session_lease_at(home, session)?
            .ok_or(crate::spaces::STALE)?;
        let _keys = runtime_env::acquire_key_lock_at(&root, session.user_id())?;
        let mut current = load(&root, session.user_id())?;
        if current.epoch != store.epoch
            || current.incarnation != store.incarnation
            || current.instance_id.is_some() && current.instance_id != store.instance_id
            || current
                .snapshot_at
                .as_ref()
                .zip(store.snapshot_at.as_ref())
                .is_some_and(|(current, preview)| current > preview)
        {
            return Err("KEY_CACHE_CHANGED".into());
        }
        clear_confirmed_losses(&root, &mut current, &store)?;
        store.epoch = current.epoch;
    }
    let (legacy, complete) = if skip {
        (vec![], false)
    } else {
        runtime_env::resolver_legacy_candidates(home, session, &profile)
            .await
            .unwrap_or_default()
    };
    let _lease = runtime_env::acquire_current_session_lease_at(home, session)?
        .ok_or(crate::spaces::STALE)?;
    let _keys = runtime_env::acquire_key_lock_at(&root, session.user_id())?;
    let current = load(&root, session.user_id())?;
    if current.epoch != store.epoch || current.incarnation != store.incarnation {
        return Err("KEY_CACHE_CHANGED".into());
    }
    if SkillContext::new(
        &runtime_env::read_profile_at(managed, local)?,
        local,
        session.user_id(),
    )?
    .identity
        != skill.identity
        || crate::env_declaration::read(&managed.join(local))?.content_sha256
            != declaration.content_sha256
    {
        return Err("ENV_CONTENT_CHANGED".into());
    }
    old_team_choices(&root, &mut store, &skill, &legacy)?;
    let failures = if fresh {
        BTreeMap::new()
    } else {
        candidates(&store)
            .into_iter()
            .filter(|c| !c.owner)
            .map(|c| {
                (
                    c.key_id,
                    if upgrade_required {
                        "SERVER_UPGRADE_REQUIRED: 当前服务器需升级才能确认共享钥匙"
                    } else if session.auth_token().is_none() {
                        "UNAUTHORIZED: 请登录并联网确认共享权限"
                    } else {
                        "KEY_NETWORK_ERROR: 暂时无法联网确认共享权限"
                    }
                    .into(),
                )
            })
            .collect()
    };
    Ok(calculate(
        &store,
        &skill,
        &declaration,
        &legacy,
        Readiness {
            unified_complete: fresh,
            legacy_complete: complete,
            upgrade_required,
        },
        &failures,
    ))
}
pub(crate) fn clear_confirmed_losses(
    root: &Path,
    current: &mut Store,
    preview: &Store,
) -> Result<(), String> {
    if let Some(at) = preview.snapshot_at.as_deref() {
        check_snapshot_watermark(root, preview, at)?;
    }
    let lost = current
        .records
        .iter()
        .filter(|(id, r)| r.sync_state == SyncState::Synced && !preview.records.contains_key(*id))
        .map(|(id, _)| id.clone())
        .collect::<Vec<_>>();
    let changed = !lost.is_empty();
    for id in lost {
        current.records.remove(&id);
        current.invalidated.insert(id, "KEY_ACCESS_LOST".into());
    }
    if changed {
        current.snapshot_at = preview.snapshot_at.clone();
        current.instance_id = preview.instance_id.clone();
        current.authorization_ready = true;
        commit(root, current)?;
    }
    if let Some(at) = preview.snapshot_at.as_deref() {
        write_snapshot_watermark(root, current, preview.instance_id.as_deref(), at)?;
    }
    Ok(())
}
pub(crate) async fn refresh_candidates(
    ctx: &mut Context,
    service: &impl SyncService,
    only: Option<&str>,
) -> Result<bool, String> {
    let health = service.health().await?;
    if !accept_health(health, &ctx.session, &mut ctx.store)? {
        return Err(UPGRADE.into());
    }
    let snapshot = service.snapshot().await?;
    let needed = ctx.locked(|root, store| apply_snapshot(root, store, snapshot))?;
    let needed = needed
        .into_iter()
        .filter(|m| only.is_none_or(|id| m.key_id == id))
        .collect::<Vec<_>>();
    for chunk in needed.chunks(100) {
        let Ok(values) = service.values(chunk).await else {
            break;
        };
        if ctx
            .locked(|root, store| apply_download(root, store, chunk, &values))
            .is_err()
        {
            break;
        }
    }
    Ok(true)
}
pub async fn resolve_skill_keys(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    skill_id: String,
) -> Result<Vec<Resolution>, String> {
    let home = crate::skillhub_dir();
    let session = runtime_env::runtime_session_snapshot_at(&home)?;
    crate::spaces::require_handle(&session, &space)?;
    if session.user_id() != account_user_id {
        return Err(crate::spaces::STALE.into());
    }
    status_at(&home, &crate::skills_dir(), &session, &skill_id).await
}

pub async fn select_skill_key(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    skill_id: String,
    env_name: String,
    key_id: String,
) -> Result<Vec<Resolution>, String> {
    choose(space, account_user_id, skill_id, env_name, key_id, None).await
}
pub async fn use_skill_key(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    skill_id: String,
    env_name: String,
    key_id: String,
    permission: String,
) -> Result<Vec<Resolution>, String> {
    if !["once", "always"].contains(&permission.as_str()) {
        return Err("使用同意方式无效".into());
    }
    choose(
        space,
        account_user_id,
        skill_id,
        env_name,
        key_id,
        Some(permission),
    )
    .await
}
pub(crate) async fn choose(
    space: crate::server_request::SpaceHandle,
    user: String,
    local: String,
    env: String,
    id: String,
    permission: Option<String>,
) -> Result<Vec<Resolution>, String> {
    let home = crate::skillhub_dir();
    let session = runtime_env::runtime_session_snapshot_at(&home)?;
    crate::spaces::require_handle(&session, &space)?;
    if session.user_id() != user {
        return Err(crate::spaces::STALE.into());
    }
    let managed = crate::skills_dir();
    let profile = runtime_env::read_profile_at(&managed, &local)?;
    crate::spaces::require_profile(&profile, &session)?;
    let declaration = crate::env_declaration::read(&managed.join(&local))?;
    declaration.require_valid()?;
    crate::env_declaration::require_source(&managed.join(&local), &profile)?;
    if !declaration.entries.iter().any(|d| d.key == env) {
        return Err("ENV_UNDECLARED".into());
    }
    let skill = SkillContext::new(&profile, &local, &user)?;
    let (legacy, _complete) = runtime_env::resolver_legacy_candidates(&home, &session, &profile)
        .await
        .unwrap_or_default();
    {
        let _lease = runtime_env::acquire_current_session_lease_at(&home, &session)?
            .ok_or(crate::spaces::STALE)?;
        let root = session.storage_root(&home);
        let _keys = runtime_env::acquire_key_lock_at(&root, &user)?;
        if crate::env_declaration::read(&managed.join(&local))?.content_sha256
            != declaration.content_sha256
        {
            return Err("ENV_CONTENT_CHANGED".into());
        }
        let mut store = load(&root, &user)?;
        let mut all = candidates(&store);
        all.extend(legacy.clone());
        if !all.iter().any(|c| c.key_id == id && c.env_name == env) {
            return Err("KEY_SELECTION_INVALID".into());
        }
        persist_selection(&mut store, &skill, &env, &id);
        if let Some(permission) = permission {
            persist_permission(&mut store, &skill, &id, &permission);
        }
        commit(&root, &mut store)?;
    }
    let _ = sync_selections(&home, &session).await;
    status_at(&home, &managed, &session, &local).await
}
pub(crate) fn server_local_identity(
    home: &Path,
    session: &RuntimeSession,
    server: &str,
    team: Option<&str>,
) -> Result<Option<String>, String> {
    let managed = crate::workspace::WorkspacePaths::new(home, session)?.skills();
    if !managed
        .try_exists()
        .map_err(|_| "KEY_SKILL_IDENTITY_INVALID")?
    {
        return Ok(None);
    }
    let mut identities = BTreeSet::new();
    for entry in fs::read_dir(&managed).map_err(|_| "KEY_SKILL_IDENTITY_INVALID")? {
        let entry = entry.map_err(|_| "KEY_SKILL_IDENTITY_INVALID")?;
        let local = entry.file_name().to_string_lossy().into_owned();
        if runtime_env::validate_skill_id(&local).is_err() {
            continue;
        }
        let Ok(profile) = runtime_env::read_profile_at(&managed, &local) else {
            continue;
        };
        if !crate::spaces::profile_matches(&profile, session) {
            continue;
        }
        let Ok(skill) = SkillContext::new(&profile, &local, session.user_id()) else {
            continue;
        };
        let Some(context) = skill.selection_server.as_ref() else {
            continue;
        };
        if context["serverSkillId"].as_str() == Some(server)
            && context["sourceTeamId"].as_str() == team
        {
            identities.insert(skill.identity);
        }
    }
    Ok(if identities.len() == 1 {
        identities.into_iter().next()
    } else {
        None
    })
}
pub async fn sync_selections(home: &Path, session: &RuntimeSession) -> Result<(), String> {
    if session.auth_token().is_none()
        || matches!(session.deployment(), crate::spaces::Deployment::Local)
    {
        return Ok(());
    }
    let mut ctx = Context::capture_async(home, session).await?;
    if ctx.store.snapshot_at.is_none() {
        return Ok(());
    }
    let api = ctx.api().await?;
    let pending = ctx.store.selection_uploads.clone();
    for (slot, write) in pending {
        if !ctx
            .store
            .records
            .get(&write.key_id)
            .is_some_and(|r| r.sync_state == SyncState::Synced)
        {
            continue;
        }
        if let Some(server) = write.skill["serverSkillId"].as_str() {
            let identity =
                server_local_identity(home, session, server, write.skill["sourceTeamId"].as_str())?;
            let (expected, _env): (String, String) =
                serde_json::from_str(&slot).map_err(|_| "KEY_SELECTION_RESPONSE_INVALID")?;
            if identity.as_deref() != Some(expected.as_str()) {
                continue;
            }
        }
        #[derive(Deserialize)]
        struct Reply {
            selection: serde_json::Value,
        }
        let reply: Reply = response(
            api.client
                .put(api.url("/api/keys/selections")?)
                .bearer_auth(ctx.token()?)
                .json(&write),
        )
        .await?;
        if reply.selection["keyId"] != write.key_id
            || reply.selection["envName"] != write.env_name
            || reply.selection["userId"] != session.user_id()
        {
            return Err("KEY_SELECTION_RESPONSE_INVALID".into());
        }
        ctx.locked(|root, store| {
            if store
                .selection_uploads
                .get(&slot)
                .is_some_and(|w| w.key_id == write.key_id)
            {
                store.selection_uploads.remove(&slot);
            }
            commit(root, store)
        })?;
    }
    #[derive(Deserialize)]
    struct List {
        selections: Vec<RemoteSelection>,
    }
    let list: List = response(
        api.client
            .get(api.url("/api/keys/selections")?)
            .bearer_auth(ctx.token()?),
    )
    .await?;
    ctx.locked(|root, store| {
        for item in list.selections {
            if item.user_id != store.user_id || !runtime_env::valid_env_key(&item.env_name) {
                return Err("KEY_SELECTION_RESPONSE_INVALID".into());
            }
            validate_id(&item.key_id)?;
            validate_id(&item.skill_id)?;
            if !["library", "server"].contains(&item.skill_kind.as_str()) {
                continue;
            }
            if !item.source_team_id.is_empty() {
                validate_id(&item.source_team_id)?;
            }
            let identity = if item.skill_kind == "server" {
                let Some(identity) = server_local_identity(
                    home,
                    session,
                    &item.skill_id,
                    if item.source_team_id.is_empty() {
                        None
                    } else {
                        Some(&item.source_team_id)
                    },
                )?
                else {
                    continue;
                };
                identity
            } else {
                serde_json::to_string(&(
                    "library",
                    Some(item.skill_id),
                    if item.source_team_id.is_empty() {
                        None
                    } else {
                        Some(item.source_team_id)
                    },
                ))
                .map_err(|_| "选择身份无效")?
            };
            let slot =
                serde_json::to_string(&(&identity, &item.env_name)).map_err(|_| "选择身份无效")?;
            if store.selection_uploads.contains_key(&slot) {
                continue;
            }
            // Local explicit selections win until their own queued write has been acknowledged.
            store.selections.entry(identity).or_default().insert(
                item.env_name,
                Selection {
                    key_id: item.key_id,
                    legacy_identity: String::new(),
                    source: "server".into(),
                },
            );
        }
        commit(root, store)
    })
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSelection {
    user_id: String,
    skill_kind: String,
    skill_id: String,
    source_team_id: String,
    env_name: String,
    key_id: String,
}

pub(crate) async fn authorize(
    ctx: &mut Context,
    service: &impl SyncService,
    skill: &SkillContext,
    c: &Candidate,
    run_id: &str,
) -> Result<(), String> {
    if !accept_health(service.health().await?, &ctx.session, &mut ctx.store)? {
        return Err(UPGRADE.into());
    }
    let mut body = serde_json::json!({"runId":run_id,"envName":c.env_name,"expectedRevision":c.revision,"skill":skill.server});
    if from_source_team(&ctx.store, skill, &c.key_id) {
        body["requiredTeamId"] = serde_json::json!(skill.source_team_id);
    }
    let revision = service.authorize(&c.key_id, &body).await?;
    if revision != c.revision {
        return Err("KEY_REVISION_CHANGED".into());
    }
    Ok(())
}
pub(crate) async fn revalidate(
    ctx: &mut Context,
    service: &impl SyncService,
    skill: &SkillContext,
    used: &mut [Candidate],
    run_id: &str,
) -> Result<BTreeMap<String, String>, String> {
    let mut failures = BTreeMap::new();
    for c in used {
        if (c.owner && !from_source_team(&ctx.store, skill, &c.key_id)) || c.source == "legacy_team"
        {
            continue;
        }
        let mut result = authorize(ctx, service, skill, c, run_id).await;
        if result
            .as_ref()
            .is_err_and(|e| e.contains("KEY_REVISION_CHANGED"))
        {
            result = match refresh_candidates(ctx, service, Some(&c.key_id)).await {
                Ok(true) => {
                    if let Some(current) = candidates(&ctx.store)
                        .into_iter()
                        .find(|r| r.key_id == c.key_id)
                    {
                        let renamed = current.env_name != c.env_name;
                        *c = current;
                        if renamed {
                            Err("KEY_NAME_CHANGED".into())
                        } else if !c.value_ready {
                            Err(
                                "KEY_REVISION_CHANGED: 所选修订的值尚未就绪，本次运行未获授权"
                                    .into(),
                            )
                        } else {
                            authorize(ctx, service, skill, c, run_id).await
                        }
                    } else {
                        Err("KEY_REVOKED".into())
                    }
                }
                Ok(false) => Err(UPGRADE.into()),
                Err(error) => {
                    if !ctx.store.records.contains_key(&c.key_id)
                        && ctx.store.invalidated.contains_key(&c.key_id)
                    {
                        Err("KEY_REVOKED".into())
                    } else {
                        Err(error)
                    }
                }
            };
        }
        if let Err(error) = result {
            if error.contains("KEY_NAME_CHANGED") {
                continue;
            }
            if error.contains("KEY_REVOKED") || error.contains("KEY_DELETED") {
                ctx.locked(|root, store| {
                    store.records.remove(&c.key_id);
                    store.invalidated.insert(
                        c.key_id.clone(),
                        if error.contains("KEY_DELETED") {
                            "KEY_DELETED"
                        } else {
                            "KEY_REVOKED"
                        }
                        .into(),
                    );
                    commit(root, store)
                })?;
            } else {
                failures.insert(
                    c.key_id.clone(),
                    if error.contains("SERVER_UPGRADE_REQUIRED") {
                        "SERVER_UPGRADE_REQUIRED: 当前服务器需升级，无法确认已切换钥匙".into()
                    } else {
                        let code = [
                            "UNAUTHORIZED",
                            "DECLARATION_MISMATCH",
                            "KEY_RUN_CONFLICT",
                            "KEY_INSTANCE_CHANGED",
                            "KEY_REVISION_CHANGED",
                            "KEY_SERVICE_UNAVAILABLE",
                            "KEY_ACCESS_DENIED",
                        ]
                        .into_iter()
                        .find(|code| error.contains(code))
                        .unwrap_or("KEY_NETWORK_ERROR");
                        if code == "KEY_ACCESS_DENIED" {
                            format!("{code}: 来源团队已无权使用这把钥匙，请检查原团队授权或重新选择允许的来源")
                        } else {
                            format!("{code}: 共享权限尚未确认，请登录、联网或同步 Skill 后重试")
                        }
                    },
                );
            }
        }
    }
    Ok(failures)
}
pub struct RunValues {
    pub values: SecretValues,
    pub key_lease: runtime_env::SessionLease,
    pub session_lease: runtime_env::CurrentSessionLease,
    pub skill_context: SkillContext,
}
#[derive(Default)]
pub struct SecretValues(pub BTreeMap<String, String>);
impl Drop for SecretValues {
    fn drop(&mut self) {
        crate::key_vault::zeroize_map(&mut self.0);
    }
}
pub async fn run_at(
    home: &Path,
    managed: &Path,
    session: &RuntimeSession,
    local: &str,
    declaration: &EnvDeclarationSnapshot,
    run_id: &str,
) -> Result<RunValues, String> {
    let profile = runtime_env::read_profile_at(managed, local)?;
    crate::spaces::require_profile(&profile, session)?;
    let mut skill = SkillContext::new(&profile, local, session.user_id())?;
    skill.session_binding = Some(super::human::session_binding(session));
    let mut ctx = Context::capture_async(home, session).await?;
    let existing_owned = owned_required(&ctx.store, &skill, declaration);
    let mut fresh = complete_local(&ctx.root, &ctx.store)
        || !declaration
            .entries
            .iter()
            .any(|d| selection(&ctx.store, &skill, &d.key).is_none());
    let mut upgrade_required = false;
    let pending_selected = declaration
        .entries
        .iter()
        .filter_map(|d| selection(&ctx.store, &skill, &d.key))
        .filter_map(|id| ctx.store.records.get(id))
        .any(|r| !cached_owner(r) && (r.pending.is_some() || r.blob.is_none()));
    if !existing_owned
        && !ctx.local()
        && (!fresh || pending_selected)
        && session.auth_token().is_some()
    {
        if let Ok(service) = SessionService::for_session(home, session).await {
            fresh = match refresh_candidates(&mut ctx, &service, None).await {
                Ok(ready) => ready,
                Err(error) => {
                    upgrade_required = error.contains("SERVER_UPGRADE_REQUIRED");
                    false
                }
            };
        }
    }
    let (legacy, legacy_complete) = if existing_owned {
        (vec![], false)
    } else {
        runtime_env::resolver_legacy_candidates(home, session, &profile)
            .await
            .unwrap_or_default()
    };
    let readiness = Readiness {
        unified_complete: fresh,
        legacy_complete,
        upgrade_required,
    };
    old_team_choices(&ctx.root, &mut ctx.store, &skill, &legacy)?;
    let initial = calculate(
        &ctx.store,
        &skill,
        declaration,
        &legacy,
        readiness,
        &BTreeMap::new(),
    );
    // Freeze a first match before consent/authorization so a revoked in-flight choice
    // cannot become a new first match for another account.
    ctx.locked(|root, store| {
        old_team_choices(root, store, &skill, &legacy)?;
        let rows = calculate(
            store,
            &skill,
            declaration,
            &legacy,
            readiness,
            &BTreeMap::new(),
        );
        for row in rows {
            let id = match &row.state {
                State::Configured { key_id, .. } | State::NeedsConsent { key_id } => Some(key_id),
                _ => None,
            };
            if let Some(id) = id.filter(|_| selection(store, &skill, &row.env_name).is_none()) {
                persist_selection(store, &skill, &row.env_name, id);
            }
        }
        commit(root, store)
    })?;
    let mut used = Vec::new();
    for row in &initial {
        if let Some(id) = row.configured_id() {
            if let Some(c) = candidates(&ctx.store)
                .into_iter()
                .chain(legacy.clone())
                .find(|c| c.key_id == id)
            {
                used.push(c);
            }
        }
    }
    let mut failures = if session.auth_token().is_none() {
        used.iter()
            .filter(|c| !c.owner || from_source_team(&ctx.store, &skill, &c.key_id))
            .map(|c| {
                (
                    c.key_id.clone(),
                    "UNAUTHORIZED: 请先登录并联网确认共享权限".into(),
                )
            })
            .collect()
    } else if used.iter().any(|c| {
        (!c.owner || from_source_team(&ctx.store, &skill, &c.key_id)) && c.source != "legacy_team"
    }) {
        match SessionService::for_session(home, session).await {
            Ok(service) => revalidate(&mut ctx, &service, &skill, &mut used, run_id).await?,
            Err(_) => used
                .iter()
                .filter(|c| !c.owner || from_source_team(&ctx.store, &skill, &c.key_id))
                .map(|c| (c.key_id.clone(), "需登录并联网确认共享权限".into()))
                .collect(),
        }
    } else {
        BTreeMap::new()
    };
    let legacy_selected: Vec<_> = used
        .iter()
        .filter(|c| c.source == "legacy_team")
        .cloned()
        .collect();
    let mut legacy_values = SecretValues(if legacy_selected.is_empty() {
        BTreeMap::new()
    } else {
        match runtime_env::resolver_legacy_values(home, session, &profile, &legacy_selected).await {
            Ok(values) => values,
            Err(_) => {
                for c in &legacy_selected {
                    failures.insert(c.key_id.clone(), "旧团队权限尚未确认，请联网重试".into());
                }
                BTreeMap::new()
            }
        }
    });
    finish_at(
        &ctx,
        managed,
        &skill,
        declaration,
        &used,
        (&legacy, &mut legacy_values),
        (&failures, readiness),
    )
}
pub(crate) fn finish_at(
    ctx: &Context,
    managed: &Path,
    skill: &SkillContext,
    declaration: &EnvDeclarationSnapshot,
    used: &[Candidate],
    legacy: (&[Candidate], &mut SecretValues),
    authorization: (&BTreeMap<String, String>, Readiness),
) -> Result<RunValues, String> {
    let session = &ctx.session;
    let home = &ctx.home;
    let local = skill.local_id.as_str();
    let (legacy, legacy_values) = legacy;
    let (failures, readiness) = authorization;
    let session_lease = runtime_env::acquire_current_session_lease_at(home, session)?
        .ok_or(crate::spaces::STALE)?;
    let key_lease = runtime_env::acquire_key_lock_at(&ctx.root, session.user_id())?;
    let mut current = load(&ctx.root, session.user_id())?;
    old_team_choices(&ctx.root, &mut current, skill, legacy)?;
    if current.incarnation != ctx.store.incarnation || current.instance_id != ctx.store.instance_id
    {
        return Err("KEY_CACHE_CHANGED".into());
    }
    let current_candidates: BTreeMap<_, _> = candidates(&current)
        .into_iter()
        .map(|c| (c.key_id.clone(), c))
        .collect();
    for c in used {
        if c.source == "legacy_team" {
            continue;
        }
        if current_candidates
            .get(&c.key_id)
            .is_some_and(|m| m.revision != c.revision || m.env_name != c.env_name)
        {
            return Err("KEY_AUTHORIZATION_CHANGED: 钥匙修订已变化，请重新运行".into());
        }
        if !failures.contains_key(&c.key_id) {
            if let (Some(before), Some(after)) = (
                ctx.store.records.get(&c.key_id),
                current.records.get(&c.key_id),
            ) {
                if serde_json::to_value(&before.metadata).map_err(|_| "KEY_CACHE_CHANGED")?
                    != serde_json::to_value(&after.metadata).map_err(|_| "KEY_CACHE_CHANGED")?
                {
                    return Err("KEY_AUTHORIZATION_CHANGED: 钥匙授权来源已变化，请重新运行".into());
                }
            }
        }
    }
    let rows = calculate(&current, skill, declaration, legacy, readiness, failures);
    for entry in &declaration.entries {
        if let Some(id) = selection(&current, skill, &entry.key) {
            if current
                .human_permissions
                .get(&skill.identity)
                .and_then(|p| p.get(id))
                .is_some_and(|p| !p.permits(skill.session_binding.as_deref()))
            {
                return Err("NEEDS_CONSENT: 当前会话没有运行许可，请由人在终端重新授权".into());
            }
        }
    }
    for row in &rows {
        if let State::NeedsConsent { key_id } = &row.state {
            let _ = crate::key_vault::record_consent_request_at(
                &ctx.root,
                session.user_id(),
                local,
                std::slice::from_ref(key_id),
                crate::key_vault::now_ms(),
            );
        }
    }
    let current_profile = runtime_env::read_profile_at(managed, local)?;
    crate::spaces::require_profile(&current_profile, session)?;
    let current_skill = SkillContext::new(&current_profile, local, session.user_id())?;
    if current_skill.identity != skill.identity
        || current_skill.server != skill.server
        || current_skill.source_team_id != skill.source_team_id
        || current_skill.version_id != skill.version_id
        || current_skill.requires_consent != skill.requires_consent
    {
        return Err("KEY_SKILL_IDENTITY_CHANGED".into());
    }
    if crate::env_declaration::read(&managed.join(local))?.content_sha256
        != declaration.content_sha256
    {
        return Err("ENV_CONTENT_CHANGED".into());
    }
    let mut values = SecretValues::default();
    for row in rows {
        let Some(id) = row.configured_id() else {
            if matches!(row.state, State::NeedsConsent { .. }) {
                eprintln!(
                    "{} 待允许，未注入；请在 APP 确认使用，或由人在终端 env grant",
                    row.env_name
                );
            } else if matches!(row.state, State::NeedsChoice { .. }) {
                eprintln!(
                    "{} 未配置，未注入；请到 APP 的 Skill 钥匙页连线",
                    row.env_name
                );
            } else {
                eprintln!("{} 未配置，未注入（{}）", row.env_name, row.reason_code);
            }
            continue;
        };
        // Do not inject a newly selected/arrived shared record that was never authorized by this run.
        if !used.iter().any(|c| c.key_id == id) {
            return Err("KEY_CACHE_CHANGED".into());
        }
        let value = if id.starts_with("legacy-team:") {
            Zeroizing::new(
                legacy_values
                    .0
                    .remove(&row.env_name)
                    .ok_or("KEY_NEEDS_ONLINE")?,
            )
        } else {
            read_value(&ctx.root, &current, id)?
        };
        values.0.insert(row.env_name.clone(), value.to_string());
        persist_selection(&mut current, skill, &row.env_name, id);
        if let Some(once) = current.once_allowed.get_mut(id) {
            once.remove(&skill.identity);
        }
        if let Some(permission) = current
            .human_permissions
            .get_mut(&skill.identity)
            .and_then(|p| p.get_mut(id))
        {
            permission.consume();
        }
    }
    commit(&ctx.root, &mut current)?;
    let ids = used
        .iter()
        .filter(|c| values.0.contains_key(&c.env_name))
        .map(|c| c.key_id.clone())
        .collect::<Vec<_>>();
    for id in &ids {
        crate::key_vault::consume_mapped_once_at(&ctx.root, session.user_id(), local, id);
    }
    crate::key_vault::record_vault_usage_at(
        &ctx.root,
        session.user_id(),
        &ids,
        crate::key_vault::now_ms(),
    );
    Ok(RunValues {
        values,
        key_lease,
        session_lease,
        skill_context: skill.clone(),
    })
}
