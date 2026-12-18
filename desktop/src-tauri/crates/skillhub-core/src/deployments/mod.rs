//! Device-local intent. Disk observations never overwrite an explicit disabled tombstone.
#[cfg(test)]
pub mod tests;
use crate::{commands, runtime_env, spaces::SidecarScope, AgentInfo, SkillHubProfile};
use runtime_env::RuntimeSession;
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Intent {
    #[default]
    Unset,
    Enabled,
    Disabled,
}

#[derive(Clone, Default, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AutoEnableMode {
    #[default]
    LibraryOnly,
    DefaultAgents,
}

#[derive(Clone, Default, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DevicePolicy {
    pub auto_enable_mode: AutoEnableMode,
    pub default_agents: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Asset {
    pub skill_id: String,
    pub slot: String,
    pub agents: BTreeMap<String, Intent>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ManagedLink {
    pub asset_key: String,
    pub skill_id: String,
    pub scope: SidecarScope,
    pub agent_key: String,
    pub slot: String,
    pub generation: String,
    #[serde(default)]
    pub legacy_root: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Deployments {
    pub version: u8,
    pub scope: SidecarScope,
    pub device_policy: DevicePolicy,
    pub assets: BTreeMap<String, Asset>,
    pub managed_links: Vec<ManagedLink>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Observation {
    Active,
    MissingLink,
    DisabledResidual,
    WaitingForAgent,
    UnmanagedOnly,
    UnmanagedConflict,
    Off,
    PendingDownload,
    ProjectionBroken,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub asset_key: String,
    pub skill_id: String,
    pub agent_key: String,
    pub slot: String,
    pub intent: Intent,
    pub state: Observation,
    pub error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub generation: u64,
    pub device_policy: DevicePolicy,
    pub rows: Vec<Row>,
}

pub fn asset_key(id: &str, profile: &SkillHubProfile) -> String {
    profile
        .library_entry_id
        .as_ref()
        .map_or_else(|| format!("local:{id}"), |entry| format!("entry:{entry}"))
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectionOrigin {
    pub workspace_scope: String,
    pub asset_id: String,
}

pub fn projection_origin(id: &str, profile: &SkillHubProfile) -> Option<ProjectionOrigin> {
    use sha2::{Digest, Sha256};
    let scope = profile.scope.as_ref()?;
    let bytes = serde_json::to_vec(&(crate::official_channel::CHANNEL, scope)).ok()?;
    Some(ProjectionOrigin {
        workspace_scope: format!("{:x}", Sha256::digest(bytes)),
        asset_id: format!("{:x}", Sha256::digest(asset_key(id, profile).as_bytes())),
    })
}

pub fn projection_origin_at(
    home: &Path,
    id: &str,
    profile: &SkillHubProfile,
) -> Option<ProjectionOrigin> {
    if profile.scope.is_some() {
        return projection_origin(id, profile);
    }
    let session = runtime_env::read_session_for_recovery_at(home).ok()?;
    if !crate::library_sync::legacy_owner_evidence(home, id, profile, &session) {
        return None;
    }
    let mut profile = profile.clone();
    profile.scope = Some(SidecarScope::for_session(&session));
    projection_origin(id, &profile)
}

pub fn retire_origins_at(
    home: &Path,
    session: &RuntimeSession,
    state: &Deployments,
) -> Result<(), String> {
    use sha2::{Digest, Sha256};
    let file = home.join("runtime/retired-projection-origins.json");
    let mut origins: BTreeMap<String, std::collections::BTreeSet<String>> = if file.exists() {
        runtime_env::read_private_json(&file)?
    } else {
        BTreeMap::new()
    };
    let scope = format!(
        "{:x}",
        Sha256::digest(
            serde_json::to_vec(&(
                crate::official_channel::CHANNEL,
                SidecarScope::for_session(session)
            ))
            .map_err(|e| e.to_string())?
        )
    );
    for asset in state.assets.values() {
        origins
            .entry(asset.skill_id.clone())
            .or_default()
            .insert(scope.clone());
    }
    runtime_env::write_private_json(&file, &origins)
}

pub(crate) fn reject_ambiguous_origin_at(home: &Path, id: &str) -> Result<(), String> {
    let session = runtime_env::read_session_for_recovery_at(home)?;
    let file = home.join("runtime/retired-projection-origins.json");
    if !file.exists() {
        return Ok(());
    }
    let origins: BTreeMap<String, std::collections::BTreeSet<String>> =
        runtime_env::read_private_json(&file)?;
    let profile = commands::library_read_profile_readonly(
        &crate::workspace::WorkspacePaths::new(home, &session)?
            .skills()
            .join(id),
    )?;
    let origin = projection_origin(id, &profile).ok_or(crate::ownership::UNKNOWN)?;
    if origins
        .get(id)
        .is_some_and(|scopes| scopes.iter().any(|scope| *scope != origin.workspace_scope))
    {
        return Err("WORKSPACE_IDENTITY_MISMATCH: Refresh the Agent. For an explicit terminal call, confirm --current-workspace.".into());
    }
    Ok(())
}

pub fn validate_origin_at(home: &Path, id: &str, origin: &ProjectionOrigin) -> Result<(), String> {
    commands::validate_skill_id_for_lock(id)?;
    let session = runtime_env::runtime_session_snapshot_at(home)?;
    let profile = commands::library_read_profile_readonly(
        &crate::workspace::WorkspacePaths::new(home, &session)?
            .skills()
            .join(id),
    )?;
    if crate::ownership::require_profile(&profile, &session).is_err()
        || projection_origin(id, &profile).as_ref() != Some(origin)
    {
        return Err(
            "WORKSPACE_IDENTITY_MISMATCH: Refresh or restart the Agent before requesting keys."
                .into(),
        );
    }
    Ok(())
}

/// Flags occur before the child's `--`. Preserve manual terminal calls, but reject
/// unbound legacy Agent instructions rather than resolving a same-name new account skill.
pub fn guarded_cli_args(
    args: &[String],
) -> Result<(Vec<String>, Option<runtime_env::CurrentSessionLease>), String> {
    guarded_cli_args_at(args, &crate::skillhub_dir())
}

pub(crate) fn guarded_cli_args_at(
    args: &[String],
    home: &Path,
) -> Result<(Vec<String>, Option<runtime_env::CurrentSessionLease>), String> {
    let mut clean = Vec::new();
    let mut scope = None;
    let mut asset = None;
    let mut current_workspace = false;
    let mut index = 0;
    while index < args.len() {
        if args[index] == "--" {
            clean.extend_from_slice(&args[index..]);
            break;
        }
        if args[index] == "--current-workspace" {
            if current_workspace {
                return Err("Duplicate current workspace confirmation".into());
            }
            current_workspace = true;
            index += 1;
            continue;
        }
        let field = match args[index].as_str() {
            "--workspace-scope" => Some(&mut scope),
            "--asset-id" => Some(&mut asset),
            _ => None,
        };
        if let Some(field) = field {
            if field.is_some() {
                return Err("Duplicate projection origin".into());
            }
            *field = Some(
                args.get(index + 1)
                    .ok_or("Incomplete projection origin")?
                    .clone(),
            );
            index += 2;
        } else {
            clean.push(args[index].clone());
            index += 1;
        }
    }
    let protected = clean
        .first()
        .is_some_and(|command| command == "run" || command == "consent")
        || (clean.first().is_some_and(|command| command == "env")
            && clean.get(1).is_some_and(|command| {
                matches!(
                    command.as_str(),
                    "request" | "select" | "grant" | "revoke" | "set"
                )
            }));
    if !protected {
        if scope.is_some() || asset.is_some() || current_workspace {
            return Err("Projection origin is only valid for runtime commands".into());
        }
        return Ok((clean, None));
    }
    if clean.first().is_some_and(|command| command == "run")
        && (clean.len() < 4
            || clean[2] != "--"
            || runtime_env::explicit_environment_enumerator(&clean[3], &clean[4..]))
    {
        return Ok((clean, None));
    }
    let id = if clean.first().is_some_and(|s| s == "run") {
        clean.get(1)
    } else if clean.first().is_some_and(|s| s == "env") && clean.get(1).is_some_and(|s| s == "set")
    {
        clean.get(2)
    } else {
        clean
            .iter()
            .position(|s| s == "--skill-id")
            .and_then(|i| clean.get(i + 1))
    };
    match (scope, asset) {
        (Some(workspace_scope), Some(asset_id)) => {
            let id = id.ok_or("Missing skill identity")?;
            let session = runtime_env::runtime_session_snapshot_at(home)?;
            let lease = runtime_env::acquire_current_session_lease_at(home, &session)?.ok_or(crate::spaces::STALE)?;
            validate_origin_at(home, id, &ProjectionOrigin { workspace_scope, asset_id })?;
            Ok((clean, Some(lease)))
        }
        (None, None) if current_workspace => Ok((clean, None)),
        (None, None) if crate::last_run::detect_agent().is_none() => {
            if let Some(id) = id { reject_ambiguous_origin_at(home, id)?; }
            Ok((clean, None))
        },
        _ => Err("WORKSPACE_IDENTITY_MISMATCH: Refresh or restart the Agent to load current skill instructions.".into()),
    }
}

pub fn path(home: &Path, session: &RuntimeSession) -> PathBuf {
    crate::workspace::WorkspacePaths::new(home, session)
        .expect("validated stable deployment session")
        .deployments()
}

pub fn agent_slot(user_home: &Path, agent: &str, slot: &str) -> Result<PathBuf, String> {
    commands::validate_skill_id_for_lock(slot)?;
    let (_, _, relative) = crate::known_agents()
        .into_iter()
        .find(|(key, _, _)| *key == agent)
        .ok_or("Unknown Agent")?;
    Ok(user_home.join(relative).join(slot))
}

pub(crate) fn recorded_slot(user_home: &Path, link: &ManagedLink) -> Result<PathBuf, String> {
    if !link.legacy_root {
        return agent_slot(user_home, &link.agent_key, &link.slot);
    }
    commands::validate_skill_id_for_lock(&link.slot)?;
    // Compatibility root is supplied by the existing platform registry, never JSON.
    if link.agent_key != "codex" {
        return Err("Invalid legacy Agent mapping".into());
    }
    let relative = crate::legacy_managed_projection_dirs()
        .into_iter()
        .next()
        .ok_or("Legacy Agent root is not supported")?;
    Ok(user_home.join(relative).join(&link.slot))
}

pub(crate) fn profile_for_session(
    home: &Path,
    id: &str,
    session: &RuntimeSession,
) -> Result<SkillHubProfile, String> {
    commands::validate_real_directory(
        &crate::workspace::WorkspacePaths::new(home, session)?
            .skills()
            .join(id),
        "Managed Skill directory",
    )?;
    // No runtime snapshot here: callers may already hold the exclusive session lease.
    let mut profile = commands::read_profile_at_root(
        &crate::workspace::WorkspacePaths::new(home, session)?.skills(),
        id,
    )?;
    if profile.scope.is_none()
        && crate::library_sync::legacy_owner_evidence(home, id, &profile, session)
    {
        profile.scope = Some(SidecarScope::for_session(session));
    }
    Ok(profile)
}

pub(crate) fn profiles(
    home: &Path,
    session: &RuntimeSession,
) -> Result<Vec<(String, SkillHubProfile)>, String> {
    let mut result = Vec::new();
    let entries = match fs::read_dir(crate::workspace::WorkspacePaths::new(home, session)?.skills())
    {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(result),
        Err(e) => return Err(e.to_string()),
    };
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let Some(id) = entry.file_name().to_str().map(str::to_owned) else {
            continue;
        };
        if id == crate::system_skill::SYSTEM_MANAGER_ID
            || !entry.file_type().map_err(|e| e.to_string())?.is_dir()
        {
            continue;
        }
        if let Ok(profile) = profile_for_session(home, &id, session) {
            if !profile.is_system && crate::ownership::require_profile(&profile, session).is_ok() {
                result.push((id, profile));
            }
        }
    }
    Ok(result)
}

fn read_ledger_at(home: &Path, session: &RuntimeSession) -> Result<Deployments, String> {
    let file = path(home, session);
    let state = if fs::symlink_metadata(&file).is_ok() {
        let state: Deployments = runtime_env::read_private_json(&file)?;
        if state.version != 2 || state.scope != SidecarScope::for_session(session) {
            return Err("Invalid deployment identity".into());
        }
        state
    } else {
        Deployments {
            version: 2,
            scope: SidecarScope::for_session(session),
            device_policy: policy_at(home)?,
            assets: BTreeMap::new(),
            managed_links: vec![],
        }
    };
    Ok(state)
}

pub fn load_at(
    home: &Path,
    user_home: &Path,
    session: &RuntimeSession,
) -> Result<Deployments, String> {
    let inventory = Inventory::capture(home, user_home, session)?;
    load_indexed_at(home, user_home, session, &inventory)
}

/// One operation-local directory/target index. It narrows discovery only;
/// owned()/detach_at() still verify the live path before trusting or removing it.
pub(crate) struct Inventory {
    profiles: Vec<(String, SkillHubProfile)>,
    links: BTreeMap<(String, PathBuf), Vec<(String, PathBuf)>>,
    #[cfg(test)]
    directory_reads: usize,
}

impl Inventory {
    pub(crate) fn capture(
        home: &Path,
        user_home: &Path,
        session: &RuntimeSession,
    ) -> Result<Self, String> {
        let profiles = profiles(home, session)?;
        let paths = crate::workspace::WorkspacePaths::new(home, session)?;
        let mut targets = BTreeMap::<PathBuf, Vec<String>>::new();
        for (id, _) in &profiles {
            for target in [
                paths.skills().join(id),
                paths.projections().join(id).join("current"),
            ] {
                if let Ok(target) = fs::canonicalize(target) {
                    targets.entry(target).or_default().push(id.clone());
                }
            }
        }
        let mut index = Self {
            profiles,
            links: BTreeMap::new(),
            #[cfg(test)]
            directory_reads: 0,
        };
        if index.profiles.is_empty() {
            return Ok(index);
        }
        let roots = crate::managed_projection_dirs()
            .into_iter()
            .map(|relative| user_home.join(relative))
            .collect::<std::collections::BTreeSet<_>>();
        for root in roots {
            #[cfg(test)]
            {
                index.directory_reads += 1;
            }
            let entries = match fs::read_dir(&root) {
                Ok(entries) => entries,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(error) => return Err(error.to_string()),
            };
            for entry in entries {
                let entry = entry.map_err(|error| error.to_string())?;
                let slot = entry.file_name().to_string_lossy().into_owned();
                let link = entry.path();
                let mut ids = std::collections::BTreeSet::new();
                if let Ok(target) = fs::canonicalize(&link) {
                    ids.extend(targets.get(&target).into_iter().flatten().cloned());
                }
                // Include broken/dangling declared targets for the switch verifier.
                if let Some(target) = commands::declared_link_target_from(&link, &root) {
                    #[cfg(windows)]
                    let target = commands::strip_windows_verbatim_prefix(&target);
                    for parent in [paths.skills(), paths.projections()] {
                        #[cfg(windows)]
                        let parent = commands::strip_windows_verbatim_prefix(&parent);
                        if let Ok(relative) = target.strip_prefix(&parent) {
                            if let Some(id) = relative
                                .components()
                                .next()
                                .and_then(|id| id.as_os_str().to_str())
                            {
                                if commands::validate_skill_id_for_lock(id).is_ok() {
                                    ids.insert(id.to_string());
                                }
                            }
                        }
                    }
                }
                for id in ids {
                    index
                        .links
                        .entry((id, root.clone()))
                        .or_default()
                        .push((slot.clone(), link.clone()));
                }
            }
        }
        Ok(index)
    }

    fn links_for(&self, id: &str, root: &Path) -> &[(String, PathBuf)] {
        self.links
            .get(&(id.to_string(), root.to_path_buf()))
            .map(Vec::as_slice)
            .unwrap_or_default()
    }
}

pub(crate) fn load_indexed_at(
    home: &Path,
    user_home: &Path,
    session: &RuntimeSession,
    inventory: &Inventory,
) -> Result<Deployments, String> {
    let mut state = read_ledger_at(home, session)?;
    // The ledger is observation evidence, never an authority to remove a path.
    state.managed_links.clear();
    for (id, profile) in &inventory.profiles {
        let key = asset_key(id, profile);
        let slot = commands::projection_name_from_profile(id, profile)?;
        if !state.assets.contains_key(&key) && profile.library_entry_id.is_some() {
            if let Some(local) = state.assets.remove(&format!("local:{id}")) {
                state.assets.insert(key.clone(), local);
            }
        }
        let asset = state.assets.entry(key.clone()).or_insert_with(|| Asset {
            skill_id: id.clone(),
            slot: slot.clone(),
            agents: BTreeMap::new(),
        });
        asset.skill_id = id.clone();
        asset.slot = slot;
        {
            for (agent, _, _) in crate::known_agents() {
                let expected = agent_slot(user_home, agent, &asset.slot)?;
                let slots = inventory
                    .links_for(id, expected.parent().ok_or("Missing Agent root")?)
                    .iter()
                    .filter(|(slot, _)| commands::validate_skill_id_for_lock(slot).is_ok())
                    .map(|(slot, _)| slot.clone())
                    .collect::<std::collections::BTreeSet<_>>();
                for slot in slots {
                    let link = agent_slot(user_home, agent, &slot)?;
                    if owned(&link, home, session, id)? {
                        // A verified current-owner link is evidence even when an
                        // empty/partial ledger already exists. Never replace an
                        // explicit disabled tombstone with an observation.
                        asset.agents.entry(agent.into()).or_insert(Intent::Enabled);
                        let mut observed = asset.clone();
                        observed.slot = slot;
                        state.managed_links.push(record(
                            &key,
                            &observed,
                            agent,
                            &state.scope,
                            &link,
                        )?);
                    }
                }
            }
        }
        for relative in crate::legacy_managed_projection_dirs() {
            let root = user_home.join(relative);
            for (slot, link) in inventory.links_for(id, &root) {
                if commands::validate_skill_id_for_lock(slot).is_err() {
                    continue;
                }
                if owned(link, home, session, id)? {
                    asset
                        .agents
                        .entry("codex".into())
                        .or_insert(Intent::Enabled);
                    let mut observed = asset.clone();
                    observed.slot = slot.clone();
                    let mut link = record(&key, &observed, "codex", &state.scope, link)?;
                    link.legacy_root = true;
                    state.managed_links.push(link);
                }
            }
        }
    }
    Ok(state)
}

/// The list DTO uses the same observation rules as deployment snapshots, without
/// repairing links or scanning unrelated Skills. None means not inventoried yet.
pub(crate) fn skill_agent_states_at(
    home: &Path,
    user_home: &Path,
    session: &RuntimeSession,
    id: &str,
) -> Result<Option<std::collections::HashMap<String, Option<String>>>, String> {
    if !path(home, session).exists() {
        return Ok(None);
    }
    let mut state = read_ledger_at(home, session)?;
    if !state.assets.values().any(|asset| asset.skill_id == id) {
        return Ok(None);
    }
    let targets = crate::known_agents()
        .iter()
        .map(|(key, _, _)| (id.to_string(), key.to_string()))
        .collect();
    let rows = reconcile_scoped_at(
        home,
        user_home,
        session,
        &[],
        &mut state,
        true,
        Some(&targets),
    )?;
    Ok(Some(
        rows.into_iter()
            .map(|row| {
                (
                    row.agent_key,
                    match row.state {
                        Observation::Active => Some("on".into()),
                        Observation::ProjectionBroken => Some("broken".into()),
                        _ => None,
                    },
                )
            })
            .collect(),
    ))
}

pub fn save_at(home: &Path, session: &RuntimeSession, state: &Deployments) -> Result<(), String> {
    runtime_env::write_private_json(&path(home, session), state)
}

pub fn bootstrap_at(
    home: &Path,
    user_home: &Path,
    session: &RuntimeSession,
) -> Result<Deployments, String> {
    let state = load_at(home, user_home, session)?;
    if !path(home, session).exists() {
        save_at(home, session, &state)?;
    }
    Ok(state)
}

pub fn verify_switch_sources_at(
    home: &Path,
    user_home: &Path,
    session: &RuntimeSession,
) -> Result<(), String> {
    let inventory = Inventory::capture(home, user_home, session)?;
    verify_switch_sources_indexed_at(home, user_home, session, &inventory)
}

pub(crate) fn verify_switch_sources_indexed_at(
    home: &Path,
    user_home: &Path,
    session: &RuntimeSession,
    inventory: &Inventory,
) -> Result<(), String> {
    let file = path(home, session);
    if file.exists() {
        let previous: Deployments = runtime_env::read_private_json(&file)?;
        if previous.scope != SidecarScope::for_session(session) {
            return Err("Deployment identity changed; switch blocked".into());
        }
        for link in &previous.managed_links {
            if link.skill_id == crate::system_skill::SYSTEM_MANAGER_ID {
                continue;
            }
            let slot = recorded_slot(user_home, link)?;
            if owned(&slot, home, session, &link.skill_id)?
                || commands::deployment_projection_broken_at(home, &link.skill_id, &slot)
            {
                let profile = profile_for_session(home, &link.skill_id, session)?;
                crate::ownership::require_profile(&profile, session)?;
                if !owned(&slot, home, session, &link.skill_id)?
                    && !dangling_owned_link(&slot, home, session, &link.skill_id)
                {
                    return Err(
                        "An old managed projection cannot be verified. Repair it before switching."
                            .into(),
                    );
                }
            }
        }
    }
    for (id, _) in &inventory.profiles {
        for relative in crate::managed_projection_dirs() {
            for (_, link) in inventory.links_for(id, &user_home.join(relative)) {
                if commands::deployment_projection_broken_at(home, id, link)
                    && !owned(link, home, session, id)?
                    && !dangling_owned_link(link, home, session, id)
                {
                    return Err(
                        "An old managed projection cannot be verified. Repair it before switching."
                            .into(),
                    );
                }
            }
        }
    }
    Ok(())
}

pub(crate) fn owned(
    link: &Path,
    home: &Path,
    session: &RuntimeSession,
    id: &str,
) -> Result<bool, String> {
    Ok(commands::managed_skill_agent_projection_state_at(
        link,
        home,
        &crate::workspace::WorkspacePaths::new(home, session)?.skills(),
        id,
    )? == commands::ManagedSkillAgentProjectionState::Installed)
}

pub(crate) fn record(
    key: &str,
    asset: &Asset,
    agent: &str,
    scope: &SidecarScope,
    link: &Path,
) -> Result<ManagedLink, String> {
    let generation = fs::canonicalize(link)
        .map_err(crate::io_context::io_ctx("canonicalize", link))?
        .file_name()
        .ok_or("Invalid generation")?
        .to_string_lossy()
        .into_owned();
    Ok(ManagedLink {
        asset_key: key.into(),
        skill_id: asset.skill_id.clone(),
        scope: scope.clone(),
        agent_key: agent.into(),
        slot: asset.slot.clone(),
        generation,
        legacy_root: false,
    })
}

/// True only for a link entry whose target no longer exists and whose declared
/// target is this Skill's own SkillHub projection (`projections/<id>/current`
/// or `projections/<id>/generation-*`) or managed directory (`skills/<id>`).
/// Real directories, files, foreign links and links to anything else are never
/// matched, so the caller can neither delete user content nor follow a link.
pub(crate) fn dangling_owned_link(
    link: &Path,
    home: &Path,
    session: &RuntimeSession,
    skill_id: &str,
) -> bool {
    link.parent()
        .is_some_and(|origin| dangling_owned_link_from(link, origin, home, session, skill_id))
}

fn dangling_owned_link_from(
    link: &Path,
    origin_parent: &Path,
    home: &Path,
    session: &RuntimeSession,
    skill_id: &str,
) -> bool {
    if commands::validate_skill_id_for_lock(skill_id).is_err() {
        return false;
    }
    let Ok(metadata) = fs::symlink_metadata(link) else {
        return false;
    };
    // A Windows junction is a mount-point reparse point that std does not
    // report as a symlink, so accept either form there.
    #[cfg(windows)]
    let is_link = metadata.file_type().is_symlink() || junction::exists(link).unwrap_or(false);
    #[cfg(not(windows))]
    let is_link = metadata.file_type().is_symlink();
    if !is_link {
        return false;
    }
    // Following the link must fail with NotFound: a live link is never "dangling".
    if !fs::metadata(link).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) {
        return false;
    }
    let Some(target) = commands::declared_link_target_from(link, origin_parent) else {
        return false;
    };
    let Ok(paths) = crate::workspace::WorkspacePaths::new(home, session) else {
        return false;
    };
    let projection = paths.projections().join(skill_id);
    let managed = paths.skills().join(skill_id);
    #[cfg(windows)]
    let (target, projection, managed) = (
        commands::strip_windows_verbatim_prefix(&target),
        commands::strip_windows_verbatim_prefix(&projection),
        commands::strip_windows_verbatim_prefix(&managed),
    );
    target == managed
        || target == projection.join("current")
        || (target.parent() == Some(projection.as_path())
            && target
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(commands::valid_generation_name))
}

/// Both owner sidecar and exact marker/target are checked again immediately before unlink.
pub fn detach_at(
    home: &Path,
    user_home: &Path,
    session: &RuntimeSession,
    link: &ManagedLink,
) -> Result<(), String> {
    commands::validate_skill_id_for_lock(&link.skill_id)?;
    if link.scope != SidecarScope::for_session(session)
        || link.skill_id == crate::system_skill::SYSTEM_MANAGER_ID
    {
        return Err("Invalid link owner".into());
    }
    let profile = profile_for_session(home, &link.skill_id, session)?;
    crate::ownership::require_profile(&profile, session)?;
    if asset_key(&link.skill_id, &profile) != link.asset_key {
        return Err("Asset identity changed".into());
    }
    let slot = recorded_slot(user_home, link)?;
    if fs::symlink_metadata(&slot).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) {
        return Ok(());
    }
    // A link whose SkillHub target is already gone cannot be classified by
    // `owned` (it canonicalizes the link). Remove it only when its declared
    // target is exactly this Skill's SkillHub projection/managed directory;
    // ownership is re-proven on the isolated entry before the unlink.
    if dangling_owned_link(&slot, home, session, &link.skill_id) {
        commands::validate_real_directory(
            slot.parent().ok_or("Missing Agent root")?,
            "Agent Skill directory",
        )?;
        return commands::isolate_and_unlink_owned_link(&slot, home, |isolated, origin| {
            dangling_owned_link_from(isolated, origin, home, session, &link.skill_id)
        })
        .or_else(|error| {
            if fs::symlink_metadata(&slot).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound)
            {
                Ok(())
            } else {
                Err(format!(
                    "remove dangling Agent projection {}: {error}",
                    slot.display()
                ))
            }
        });
    }
    if !owned(&slot, home, session, &link.skill_id)? {
        return Err("Managed slot changed; switch blocked. Refresh and try again.".into());
    }
    let actual =
        fs::canonicalize(&slot).map_err(crate::io_context::io_ctx("canonicalize", &slot))?;
    if actual
        .file_name()
        .is_none_or(|name| name != link.generation.as_str())
    {
        return Err("Deployment generation changed; switch blocked".into());
    }
    commands::remove_owned_symlink_atomically(
        &slot,
        &[
            actual,
            crate::workspace::WorkspacePaths::new(home, session)?
                .projections()
                .join(&link.skill_id)
                .join("current"),
            crate::workspace::WorkspacePaths::new(home, session)?
                .skills()
                .join(&link.skill_id),
        ],
        home,
    )
}

pub fn policy_at(home: &Path) -> Result<DevicePolicy, String> {
    let path = home.join("runtime/device-deployment-policy.json");
    if !path.exists() {
        return Ok(DevicePolicy::default());
    }
    let policy: DevicePolicy = runtime_env::read_private_json(&path)?;
    validate_policy(&policy)?;
    Ok(policy)
}

pub(crate) fn validate_policy(policy: &DevicePolicy) -> Result<(), String> {
    for key in &policy.default_agents {
        agent_slot(Path::new(""), key, "validation")?;
    }
    Ok(())
}

pub fn reconcile_at(
    home: &Path,
    user_home: &Path,
    session: &RuntimeSession,
    agents: &[AgentInfo],
    state: &mut Deployments,
    dry_run: bool,
) -> Result<Vec<Row>, String> {
    let policy = policy_at(home)?;
    let ids = state
        .assets
        .values()
        .map(|asset| asset.skill_id.clone())
        .collect::<Vec<_>>();
    for id in ids {
        apply_policy(state, &id, &policy, agents);
    }
    reconcile_scoped_at(home, user_home, session, agents, state, dry_run, None)
}

pub(crate) fn reconcile_scoped_at(
    home: &Path,
    user_home: &Path,
    session: &RuntimeSession,
    agents: &[AgentInfo],
    state: &mut Deployments,
    dry_run: bool,
    targets: Option<&std::collections::BTreeSet<(String, String)>>,
) -> Result<Vec<Row>, String> {
    if !dry_run {
        for link in &state.managed_links {
            if let Some(asset) = state.assets.get(&link.asset_key) {
                let in_scope = targets.is_none_or(|targets| {
                    targets.contains(&(asset.skill_id.clone(), link.agent_key.clone()))
                });
                if in_scope && (link.legacy_root || link.slot != asset.slot) {
                    detach_at(home, user_home, session, link)?;
                }
            }
        }
    }
    let mut rows = Vec::new();
    let mut links: Vec<ManagedLink> = state
        .managed_links
        .iter()
        .filter(|link| {
            targets.is_some_and(|targets| {
                !targets.contains(&(link.skill_id.clone(), link.agent_key.clone()))
            })
        })
        .cloned()
        .collect();
    for (key, asset) in &state.assets {
        if targets.is_some_and(|targets| !targets.iter().any(|(id, _)| id == &asset.skill_id)) {
            continue;
        }
        if asset.skill_id == crate::system_skill::SYSTEM_MANAGER_ID {
            continue;
        }
        commands::validate_skill_id_for_lock(&asset.skill_id)?;
        let _skill = if dry_run {
            None
        } else {
            Some(
                crate::skill_lock::try_lock_skill_dir_at(home, &asset.skill_id)?
                    .ok_or("Skill is being updated; retry reconciliation")?,
            )
        };
        let profile = profile_for_session(home, &asset.skill_id, session).ok();
        if targets.is_some()
            && profile
                .as_ref()
                .is_some_and(|profile| asset_key(&asset.skill_id, profile) != *key)
        {
            continue;
        }
        let valid = profile.as_ref().is_some_and(|p| {
            !p.is_system
                && crate::ownership::require_profile(p, session).is_ok()
                && asset_key(&asset.skill_id, p) == *key
        });
        for (agent, _, _) in crate::known_agents() {
            if targets.is_some_and(|targets| {
                !targets.contains(&(asset.skill_id.clone(), agent.to_string()))
            }) {
                continue;
            }
            let intent = asset.agents.get(agent).copied().unwrap_or_default();
            let slot = agent_slot(user_home, agent, &asset.slot)?;
            let observed = commands::managed_skill_agent_projection_state_at(
                &slot,
                home,
                &crate::workspace::WorkspacePaths::new(home, session)?.skills(),
                &asset.skill_id,
            )?;
            let installed = observed == commands::ManagedSkillAgentProjectionState::Installed;
            let occupied = observed == commands::ManagedSkillAgentProjectionState::Occupied;
            let writable = agents
                .iter()
                .any(|a| a.key == agent && crate::admits_skill_writes(a));
            let mut observation = if intent == Intent::Enabled {
                if valid && commands::deployment_projection_broken_at(home, &asset.skill_id, &slot)
                {
                    Observation::ProjectionBroken
                } else if occupied {
                    Observation::UnmanagedConflict
                } else if !valid {
                    Observation::PendingDownload
                } else if installed {
                    Observation::Active
                } else if !writable {
                    Observation::WaitingForAgent
                } else {
                    Observation::MissingLink
                }
            } else if installed && valid {
                Observation::DisabledResidual
            } else if occupied {
                Observation::UnmanagedOnly
            } else {
                Observation::Off
            };
            let mut error = None;
            let execute = !dry_run
                && targets.is_none_or(|targets| {
                    targets.contains(&(asset.skill_id.clone(), agent.to_string()))
                });
            if execute && observation == Observation::DisabledResidual {
                let item = record(key, asset, agent, &state.scope, &slot)?;
                if let Err(e) = detach_at(home, user_home, session, &item) {
                    error = Some(e);
                } else {
                    observation = Observation::Off;
                }
            }
            if execute && observation == Observation::Active {
                if let Err(e) = commands::refresh_deployment_slot_at(
                    home,
                    &crate::workspace::WorkspacePaths::new(home, session)?.skills(),
                    &asset.skill_id,
                    &slot,
                ) {
                    observation = Observation::ProjectionBroken;
                    error = Some(e);
                }
            }
            if execute && observation == Observation::MissingLink {
                let result = (|| {
                    // Never create a root for an absent or unconfirmed Agent.
                    fs::create_dir_all(slot.parent().ok_or("Missing Agent root")?)
                        .map_err(|e| e.to_string())?;
                    commands::validate_real_directory(
                        slot.parent().ok_or("Missing Agent root")?,
                        "Agent Skill directory",
                    )?;
                    let target = commands::refresh_skill_projection_at(
                        home,
                        &crate::workspace::WorkspacePaths::new(home, session)?.skills(),
                        &asset.skill_id,
                    )?;
                    create_link(&target, &slot)
                })();
                match result {
                    Ok(()) => observation = Observation::Active,
                    Err(e) => {
                        observation = Observation::ProjectionBroken;
                        error = Some(e);
                    }
                }
            }
            if valid
                && (observation == Observation::Active || installed)
                && fs::symlink_metadata(&slot).is_ok()
            {
                links.push(record(key, asset, agent, &state.scope, &slot)?);
            }
            rows.push(Row {
                asset_key: key.clone(),
                skill_id: asset.skill_id.clone(),
                agent_key: agent.into(),
                slot: asset.slot.clone(),
                intent,
                state: observation,
                error,
            });
        }
    }
    if !dry_run {
        state.managed_links = links;
        save_at(home, session, state)?;
    }
    Ok(rows)
}

pub(crate) fn create_link(target: &Path, link: &Path) -> Result<(), String> {
    #[cfg(unix)]
    let result = std::os::unix::fs::symlink(target, link);
    #[cfg(windows)]
    let result = crate::platform_fs::unix_fs::symlink(target, link);
    result.map_err(|e| e.to_string())
}

pub(crate) const WRITE_LOCK_WAIT: std::time::Duration = std::time::Duration::from_secs(20);

pub(crate) fn lock_with_wait(
    home: &Path,
    wait: std::time::Duration,
    _busy: &str,
) -> Result<crate::runtime_env::SessionLease, String> {
    crate::workspace_busy::wait(
        crate::workspace_busy::WorkspaceBusy::Deployments,
        wait,
        || false,
        || crate::spaces::try_lock(home, "deployments.lock"),
    )
}

pub fn current(dry_run: bool) -> Result<Snapshot, String> {
    let home = crate::skillhub_dir();
    let user_home = crate::user_home_dir().ok_or("Cannot find home directory")?;
    let session = runtime_env::runtime_session_snapshot_at(&home)?;
    let agents = crate::detect_agents();
    current_at(&home, &user_home, &session, &agents, dry_run)
}

pub(crate) fn current_at(
    home: &Path,
    user_home: &Path,
    session: &RuntimeSession,
    agents: &[crate::AgentInfo],
    dry_run: bool,
) -> Result<Snapshot, String> {
    // Never queue for deployments while holding the session barrier. Try both
    // in the established session -> deployments order, release on contention.
    let (_lease, _lock) = crate::workspace_busy::wait(
        crate::workspace_busy::WorkspaceBusy::Deployments,
        crate::workspace_busy::WAIT,
        || false,
        || {
            let lease = runtime_env::acquire_current_session_lease_at(home, session)?
                .ok_or(crate::spaces::STALE)?;
            Ok(crate::spaces::try_lock(home, "deployments.lock")?.map(|lock| (lease, lock)))
        },
    )?;
    let mut state = load_at(home, user_home, session)?;
    let rows = reconcile_at(home, user_home, session, agents, &mut state, dry_run)?;
    Ok(Snapshot {
        generation: session.generation(),
        device_policy: policy_at(home)?,
        rows,
    })
}

pub fn apply_defaults_at(home: &Path, session: &RuntimeSession, id: &str) -> Result<(), String> {
    let user_home = crate::user_home_dir().ok_or("Cannot find home directory")?;
    let _lock = lock_with_wait(home, WRITE_LOCK_WAIT, "Deployments busy; sync again")?;
    let policy = policy_at(home)?;
    let agents = crate::detect_agents();
    let mut state = load_at(home, &user_home, session)?;
    apply_policy(&mut state, id, &policy, &agents);
    save_at(home, session, &state)?;
    Ok(())
}

/// Explicit acquisition/install paths already hold their ownership lease. Record
/// intent before touching links, without recursively running the reconciler.
pub(crate) fn record_explicit_intent(
    id: &str,
    agents: &[String],
    intent: Intent,
) -> Result<(), String> {
    let home = crate::skillhub_dir();
    let user_home = crate::user_home_dir().ok_or("Cannot find home directory")?;
    let session = runtime_env::read_session_for_recovery_at(&home)?;
    let _lock = lock_with_wait(&home, WRITE_LOCK_WAIT, "Deployments busy; retry")?;
    let mut state = load_at(&home, &user_home, &session)?;
    let profile = profile_for_session(&home, id, &session)?;
    crate::ownership::require_profile(&profile, &session)?;
    let asset = state
        .assets
        .get_mut(&asset_key(id, &profile))
        .ok_or(crate::ownership::UNKNOWN)?;
    for agent in agents {
        agent_slot(&user_home, agent, &asset.slot)?;
        asset.agents.insert(agent.clone(), intent);
    }
    save_at(&home, &session, &state)
}

pub(crate) fn apply_policy(
    state: &mut Deployments,
    id: &str,
    policy: &DevicePolicy,
    agents: &[AgentInfo],
) {
    state.device_policy = policy.clone();
    if policy.auto_enable_mode == AutoEnableMode::DefaultAgents {
        for asset in state
            .assets
            .values_mut()
            .filter(|asset| asset.skill_id == id)
        {
            for key in &policy.default_agents {
                if agents
                    .iter()
                    .any(|a| a.key == *key && crate::admits_skill_writes(a))
                    && asset.agents.get(key).copied().unwrap_or_default() == Intent::Unset
                {
                    asset.agents.insert(key.clone(), Intent::Enabled);
                }
            }
        }
    }
}

pub async fn deployment_snapshot() -> Result<Snapshot, String> {
    // Sync commands run on the main thread; this walks every Skill x Agent link and
    // re-detects Agents, so it must never block the UI thread.
    tokio::task::spawn_blocking(|| current(true))
        .await
        .map_err(|error| error.to_string())?
}

pub async fn deployment_reconcile(dry_run: bool) -> Result<Snapshot, String> {
    tokio::task::spawn_blocking(move || current(dry_run))
        .await
        .map_err(|error| error.to_string())?
}

pub fn deployment_batch(
    space: crate::server_request::SpaceHandle,
    skill_ids: Vec<String>,
    agents: Vec<String>,
    enabled: bool,
) -> Result<Snapshot, String> {
    batch_impl(skill_ids, agents, enabled, Some(&space))
}

pub fn batch_current(
    skill_ids: Vec<String>,
    agents: Vec<String>,
    enabled: bool,
) -> Result<Snapshot, String> {
    batch_impl(skill_ids, agents, enabled, None)
}

pub(crate) fn batch_impl(
    skill_ids: Vec<String>,
    agents: Vec<String>,
    enabled: bool,
    expected: Option<&crate::server_request::SpaceHandle>,
) -> Result<Snapshot, String> {
    let home = crate::skillhub_dir();
    let user_home = crate::user_home_dir().ok_or("Cannot find home directory")?;
    let session = runtime_env::runtime_session_snapshot_at(&home)?;
    if expected
        .is_some_and(|space| *space != crate::server_request::SpaceRegistry::handle(Some(&session)))
    {
        return Err(crate::spaces::STALE.into());
    }
    let detected = crate::detect_agents();
    batch_at(
        &home, &user_home, &session, &detected, skill_ids, agents, enabled,
    )
}

pub(crate) fn batch_at(
    home: &Path,
    user_home: &Path,
    session: &RuntimeSession,
    detected: &[AgentInfo],
    skill_ids: Vec<String>,
    agents: Vec<String>,
    enabled: bool,
) -> Result<Snapshot, String> {
    let (_lease, _lock) = crate::workspace_busy::wait(
        crate::workspace_busy::WorkspaceBusy::Deployments,
        crate::workspace_busy::WAIT,
        || false,
        || {
            let lease = runtime_env::acquire_current_session_lease_at(home, session)?
                .ok_or(crate::spaces::STALE)?;
            Ok(crate::spaces::try_lock(home, "deployments.lock")?.map(|lock| (lease, lock)))
        },
    )?;
    let mut state = if path(home, session).exists() {
        read_ledger_at(home, session)?
    } else {
        load_at(home, user_home, session)?
    };
    // Hydrate only the selected assets. Ordinary toggles never inventory every
    // Skill or every unrelated Agent directory (the first bootstrap still can).
    for id in &skill_ids {
        commands::validate_skill_id_for_lock(id)?;
        if let Ok(profile) = profile_for_session(home, id, session) {
            crate::ownership::require_profile(&profile, session)?;
            let key = asset_key(id, &profile);
            if !state.assets.contains_key(&key) {
                let asset = state
                    .assets
                    .remove(&format!("local:{id}"))
                    .unwrap_or(Asset {
                        skill_id: id.clone(),
                        slot: commands::projection_name_from_profile(id, &profile)?,
                        agents: BTreeMap::new(),
                    });
                state.assets.insert(key.clone(), asset);
            }
            let asset = state
                .assets
                .get_mut(&key)
                .ok_or(crate::ownership::UNKNOWN)?;
            asset.skill_id = id.clone();
            asset.slot = commands::projection_name_from_profile(id, &profile)?;
        }
    }
    for agent in &agents {
        agent_slot(user_home, agent, "validation")?;
    }
    let targets = skill_ids
        .iter()
        .flat_map(|id| agents.iter().map(move |agent| (id.clone(), agent.clone())))
        .collect();
    for id in skill_ids {
        let key = if let Ok(profile) = profile_for_session(home, &id, session) {
            asset_key(&id, &profile)
        } else {
            state
                .assets
                .iter()
                .find(|(_, asset)| asset.skill_id == id)
                .map(|(key, _)| key.clone())
                .ok_or(crate::ownership::UNKNOWN)?
        };
        let asset = state
            .assets
            .get_mut(&key)
            .ok_or(crate::ownership::UNKNOWN)?;
        if id == crate::system_skill::SYSTEM_MANAGER_ID {
            return Err("System Manager is not an account deployment".into());
        }
        match fs::symlink_metadata(
            crate::workspace::WorkspacePaths::new(home, session)?
                .skills()
                .join(&id),
        ) {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.to_string()),
            Ok(_) => crate::ownership::require_profile(
                &profile_for_session(home, &id, session)?,
                session,
            )?,
        }
        for agent in &agents {
            asset.agents.insert(
                agent.clone(),
                if enabled {
                    Intent::Enabled
                } else {
                    Intent::Disabled
                },
            );
        }
    }
    // Persist intent first, so interrupted enabling/disabling is replayable.
    save_at(home, session, &state)?;
    let rows = reconcile_scoped_at(
        home,
        user_home,
        session,
        detected,
        &mut state,
        false,
        Some(&targets),
    )?;
    Ok(Snapshot {
        generation: session.generation(),
        device_policy: policy_at(home)?,
        rows,
    })
}

pub fn deployment_set_policy(policy: DevicePolicy) -> Result<DevicePolicy, String> {
    validate_policy(&policy)?;
    let _lock = lock_with_wait(
        &crate::skillhub_dir(),
        WRITE_LOCK_WAIT,
        "Deployments busy; retry",
    )?;
    runtime_env::write_private_json(
        &crate::skillhub_dir().join("runtime/device-deployment-policy.json"),
        &policy,
    )?;
    Ok(policy)
}
