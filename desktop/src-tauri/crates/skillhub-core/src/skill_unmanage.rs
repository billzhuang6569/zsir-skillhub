//! Hand an independently usable copy back to explicitly selected Agent folders.
//! Never export runtime credentials or overwrite an unrelated native Skill.
use super::*;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnmanagePlan {
    pub destinations: Vec<String>,
    pub affected_agents: Vec<String>,
    pub plan_digest: String,
}

pub(crate) fn destinations(skill_id: &str, agents: &[String]) -> Result<Vec<PathBuf>, String> {
    if agents.is_empty() {
        return Err("请选择至少一个接收文件的工具".into());
    }
    let home = crate::user_home_dir().ok_or("无法找到用户目录")?;
    // A fresh detection pass: a handoff writes into the Agent's Skill root,
    // so it needs the same admission as an install projection.
    destinations_with(
        &home,
        skill_id,
        agents,
        &crate::known_agents(),
        &crate::detect_agents(),
    )
}

pub(crate) fn destinations_with(
    home: &Path,
    skill_id: &str,
    agents: &[String],
    known: &[(&'static str, &'static str, &'static str)],
    detected_agents: &[crate::AgentInfo],
) -> Result<Vec<PathBuf>, String> {
    if agents.is_empty() {
        return Err("请选择至少一个接收文件的工具".into());
    }
    let mut paths = BTreeSet::new();
    for agent in agents {
        let (key, agent_name, relative) = known
            .iter()
            .find(|(key, _, _)| key == agent)
            .ok_or("当前平台不支持所选工具")?;
        if let Some(refusal) = crate::skill_write_refusal(key, agent_name, detected_agents) {
            return Err(refusal);
        }
        let channel = crate::spaces::channel_root(home, crate::official_channel::CHANNEL);
        let managed = crate::workspace::WorkspacePaths::current_skills(&channel);
        let profile = read_current_profile_at_path(&managed.join(skill_id))?;
        crate::spaces::require_profile_at(&channel, &profile)?;
        let name = projection_name_from_profile(skill_id, &profile)?;
        let parent = home.join(relative);
        validate_real_directory(&parent, "工具 Skill 目录")?;
        paths.insert(parent.join(&name));
    }
    Ok(paths.into_iter().collect())
}

pub(crate) fn handoff_link_matches_target(link: &Path, expected: &Path) -> bool {
    let Some(parent) = link.parent() else {
        return false;
    };
    let Some(declared) = declared_link_target_from(link, parent) else {
        return false;
    };
    // Junction creation resolves current to its generation on Windows. Admit
    // that exact sibling only when it still resolves to the expected current.
    #[cfg(windows)]
    let generation = expected.file_name().is_some_and(|name| name == "current")
        && expected
            .parent()
            .and_then(Path::parent)
            .and_then(Path::file_name)
            .is_some_and(|name| name == "projections")
        && declared.parent() == expected.parent()
        && declared
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(valid_generation_name);
    #[cfg(not(windows))]
    let generation = false;
    (declared == expected || generation) && is_symlink_to_path(link, expected)
}

pub(crate) fn plan_at(
    source: &Path,
    paths: &[PathBuf],
    owned_targets: &[PathBuf],
) -> Result<String, String> {
    validate_real_directory(source, "Skill 文件夹")?;
    let mut digest = Sha256::new();
    update_plan_digest_field(&mut digest, &fingerprint_hex(source)?);
    for path in paths {
        update_plan_digest_field(&mut digest, &path.to_string_lossy());
        match fs::symlink_metadata(path) {
            Ok(_) => {
                if !owned_targets
                    .iter()
                    .any(|target| handoff_link_matches_target(path, target))
                {
                    return Err(format!(
                        "{} 已有独立文件或无法验证当前账号/空间归属，已保留；请先处理同名冲突",
                        path.display()
                    ));
                }
                update_plan_digest_field(
                    &mut digest,
                    &fs::read_link(path)
                        .map_err(|e| e.to_string())?
                        .to_string_lossy(),
                );
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                update_plan_digest_field(&mut digest, "absent")
            }
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(format!("{:x}", digest.finalize()))
}

pub(crate) fn owned_targets_at(channel: &Path, managed: &Path, skill_id: &str) -> Vec<PathBuf> {
    let mut targets = vec![
        managed.join(skill_id),
        projection_root_at(
            &crate::workspace::WorkspacePaths::projection_storage_root(channel, managed),
            skill_id,
        )
        .join("current"),
    ];
    // A legacy pathname is not ownership evidence: require the generation's
    // private, healthy marker to bind this exact asset to the active identity.
    if legacy_handoff_is_owned_at(channel, managed, skill_id) {
        targets.push(projection_root_at(channel, skill_id).join("current"));
    }
    targets
}

pub(crate) fn legacy_handoff_is_owned_at(channel: &Path, managed: &Path, id: &str) -> bool {
    let proof = || -> Option<()> {
        let session = crate::runtime_env::read_session_for_recovery_at(channel).ok()?;
        let workspace = crate::workspace::WorkspacePaths::new(channel, &session).ok()?;
        if workspace.skills() != managed {
            return None;
        }
        let profile = read_profile_at_root(managed, id).ok()?;
        crate::ownership::require_profile(&profile, &session).ok()?;
        let origin = crate::deployments::projection_origin(id, &profile)?;
        let root = projection_root_at(channel, id);
        validate_private_projection_directory(&channel.join("projections"), "Legacy projections")
            .ok()?;
        validate_private_projection_directory(&root, "Legacy projection").ok()?;
        let generation = fs::canonicalize(root.join("current")).ok()?;
        let name = generation.file_name()?.to_str()?;
        if generation.parent()? != fs::canonicalize(&root).ok()? || !valid_generation_name(name) {
            return None;
        }
        validate_private_projection_directory(&generation, "Legacy generation").ok()?;
        let bytes = read_owned_projection_file(
            &generation.join(PROJECTION_MARKER_NAME),
            MAX_PROJECTION_MARKER_BYTES,
            true,
            "Legacy marker",
        )
        .ok()?;
        let marker: ProjectionMarker = serde_json::from_slice(&bytes).ok()?;
        (marker_is_structurally_valid(&marker)
            && marker.skill_id == id
            && marker.generation == name
            && marker.origin.as_ref() == Some(&origin)
            && projection_generation_is_coordinated(&marker, &generation))
        .then_some(())
    };
    proof().is_some()
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedLink {
    path: PathBuf,
    target: PathBuf,
    #[serde(default)]
    consumed: bool,
}

pub(crate) fn consume_saved_link_at(journal: &Path, saved: &SavedLink) -> Result<(), String> {
    let bytes = read_owned_projection_file(journal, 1024 * 1024, true, "Handoff record")?;
    let mut value: serde_json::Value =
        serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
    if value["status"] != "completed" {
        return Err("Handoff is not completed".into());
    }
    let entries = value["linkBackups"]
        .as_array_mut()
        .ok_or("Invalid link authorizations")?;
    let entry = entries
        .iter_mut()
        .find(|entry| {
            serde_json::from_value::<SavedLink>((*entry).clone()).is_ok_and(|entry| {
                !entry.consumed && entry.path == saved.path && entry.target == saved.target
            })
        })
        .ok_or("Link authorization is absent or consumed")?;
    entry["consumed"] = serde_json::Value::Bool(true);
    write_private_file(journal, &value.to_string())
}

pub(crate) fn unlink_saved_link_at(
    channel: &Path,
    journal: &Path,
    saved: &SavedLink,
    missing_only: bool,
) -> Result<(), String> {
    // Consume durably after quarantine/verification and before unlink, so a
    // crash cannot leave reusable deletion permission. If unlink then fails,
    // keep the isolated entry for manual recovery rather than reauthorizing it.
    unlink_verified_backup_with(
        channel,
        &saved.path,
        &saved.target,
        missing_only,
        || {},
        || consume_saved_link_at(journal, saved),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompletedHandoff {
    skill_id: String,
    scope: crate::spaces::SidecarScope,
    link_backups: Vec<SavedLink>,
}

pub(crate) fn verified_agent_parent(home: &Path, parent: &Path) -> bool {
    if !crate::known_agents()
        .iter()
        .any(|(_, _, relative)| home.join(relative) == parent)
    {
        return false;
    }
    // Inspect reparse attributes directly: junction::exists returns an error
    // for ordinary directories and false for dangling junctions.
    crate::workspace::WorkspacePaths::validate_components(home, parent).is_ok()
        && validate_real_directory(parent, "Agent root").is_ok()
}

pub(crate) fn verified_target_parent(workspace: &Path, target: &Path) -> bool {
    let Some(parent) = target.parent() else {
        return false;
    };
    crate::workspace::WorkspacePaths::validate_components(workspace, parent).is_ok()
}

pub fn retry_completed_handoff_links_at(channel: &Path) {
    if let Some(home) = crate::user_home_dir() {
        retry_completed_handoff_links_in(channel, &home);
    }
}

pub(crate) fn retry_completed_handoff_links_in(channel: &Path, home: &Path) {
    let Ok(_links) = projection_link_lock_at(channel) else {
        return;
    };
    let Ok(session) = crate::runtime_env::runtime_session_snapshot_at(channel) else {
        return;
    };
    let Ok(_lease) = crate::runtime_env::acquire_current_session_lease_at(channel, &session) else {
        return;
    };
    let Some(_lease) = _lease else { return };
    let Ok(workspace) = crate::workspace::WorkspacePaths::new(channel, &session) else {
        return;
    };
    let journals = channel.join("handoffs");
    if validate_real_directory(&journals, "Handoff journals").is_err() {
        return;
    }
    let Ok(entries) = fs::read_dir(&journals) else {
        return;
    };
    let mut completed = Vec::new();
    for entry in entries {
        let Ok(entry) = entry else { return };
        let path = entry.path();
        let Some(id) = path.file_stem().and_then(|name| name.to_str()) else {
            return;
        };
        let Ok(uuid) = uuid::Uuid::parse_str(id) else {
            return;
        };
        if uuid.to_string() != id || path.extension().is_none_or(|ext| ext != "json") {
            return;
        }
        let Ok(bytes) = read_owned_projection_file(&path, 1024 * 1024, false, "Handoff record")
        else {
            return;
        };
        let Ok(value) = serde_json::from_slice::<serde_json::Value>(&bytes) else {
            return;
        };
        // Any prepared, failed, unknown or unreadable record could still be
        // recovering a backup. Do not guess which paths it may refer to.
        if value["status"] != "completed" {
            return;
        }
        if let Ok(record) = serde_json::from_value::<CompletedHandoff>(value) {
            completed.push((uuid, path, record));
        }
    }
    for (transaction, journal, record) in completed {
        if record.scope != crate::spaces::SidecarScope::for_session(&session)
            || validate_skill_id(&record.skill_id).is_err()
        {
            continue;
        }
        let managed = workspace.skills();
        let projection = workspace.projections().join(&record.skill_id);
        for saved in record.link_backups {
            if saved.consumed {
                continue;
            }
            let Some(parent) = saved.path.parent() else {
                continue;
            };
            if saved
                .path
                .file_name()
                .is_none_or(|name| name != format!(".skillhub-link-{transaction}").as_str())
                || !verified_agent_parent(home, parent)
            {
                continue;
            }
            if fs::symlink_metadata(&saved.path)
                .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
            {
                let _ = consume_saved_link_at(&journal, &saved);
                continue;
            }
            // A legacy unscoped path cannot prove account/space ownership.
            let target_owned = saved.target == managed.join(&record.skill_id)
                || saved.target == projection.join("current")
                || (saved.target.parent() == Some(projection.as_path())
                    && saved
                        .target
                        .file_name()
                        .and_then(|name| name.to_str())
                        .is_some_and(valid_generation_name));
            if target_owned && verified_target_parent(&workspace.root(), &saved.target) {
                let _ = unlink_saved_link_at(channel, &journal, &saved, true);
            }
        }
    }
}

pub fn preflight_unmanage_skill(
    skill_id: String,
    agents: Vec<String>,
) -> Result<UnmanagePlan, String> {
    validate_skill_id(&skill_id)?;
    reject_system_skill_mutation(&skill_id)?;
    read_profile_result(&skill_id)?;
    reconcile_skill_projection_at(&skillhub_dir(), &skills_dir(), &skill_id)?;
    let paths = destinations(&skill_id, &agents)?;
    let source = skill_path(&skill_id);
    let targets = owned_targets_at(&skillhub_dir(), &skills_dir(), &skill_id);
    let plan_digest = plan_at(&source, &paths, &targets)?;
    let affected_agents = crate::known_agents()
        .into_iter()
        .filter(|(_, _, relative)| {
            crate::user_home_dir().is_some_and(|home| {
                paths
                    .iter()
                    .any(|p| p.parent() == Some(home.join(relative).as_path()))
            })
        })
        .map(|(_, name, _)| name.to_string())
        .collect();
    Ok(UnmanagePlan {
        destinations: paths
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect(),
        affected_agents,
        plan_digest,
    })
}

// Use a full file copy (not hard links), retaining supporting files and executable
// bits. Refuse symlinks rather than following data outside the Skill directory.
pub(crate) fn copy_independent(source: &Path, stage: &Path) -> Result<(), String> {
    fs::create_dir(stage).map_err(|e| e.to_string())?;
    let mut count = 0;
    let mut bytes = 0u64;
    for entry in WalkDir::new(source)
        .follow_links(false)
        .into_iter()
        .filter_entry(|e| {
            e.depth() == 0
                || !matches!(
                    e.file_name().to_str(),
                    Some(".git" | ".skillhub.json" | ".skillhub" | ".DS_Store")
                )
        })
    {
        let entry = entry.map_err(|e| e.to_string())?;
        if entry.depth() == 0 {
            continue;
        }
        count += 1;
        if count > 100_000 || entry.depth() > 32 {
            return Err("文件过多，已停止取消托管".into());
        }
        let relative = entry
            .path()
            .strip_prefix(source)
            .map_err(|e| e.to_string())?;
        if entry.file_type().is_symlink() {
            return Err("Skill 含外部链接，请先整理为独立文件后重试".into());
        }
        if is_local_env_value_path(relative) {
            continue;
        }
        let destination = stage.join(relative);
        if entry.file_type().is_dir() {
            fs::create_dir(&destination).map_err(|e| e.to_string())?;
        } else if entry.file_type().is_file() {
            bytes = bytes.saturating_add(entry.metadata().map_err(|e| e.to_string())?.len());
            if bytes > 1024 * 1024 * 1024 {
                return Err("文件超过 1 GB，已停止取消托管".into());
            }
            fs::copy(entry.path(), destination).map_err(|e| e.to_string())?;
        } else {
            return Err("Skill 含不支持的文件类型".into());
        }
    }
    Ok(())
}

pub async fn unmanage_skill(
    skill_id: String,
    agents: Vec<String>,
    plan_digest: String,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || unmanage_skill_blocking(skill_id, agents, plan_digest))
        .await
        .map_err(|e| e.to_string())?
}

pub(crate) fn unmanage_skill_blocking(
    skill_id: String,
    agents: Vec<String>,
    plan_digest: String,
) -> Result<String, String> {
    unmanage_skill_with(skill_id, agents, plan_digest, || Ok(()))
}

pub(crate) fn unmanage_skill_with(
    skill_id: String,
    agents: Vec<String>,
    plan_digest: String,
    after_install: impl FnOnce() -> Result<(), String>,
) -> Result<String, String> {
    let profile = read_profile_result(&skill_id)?;
    let _lease = version_session_lease(&profile)?;
    let plan = preflight_unmanage_skill(skill_id.clone(), agents.clone())?;
    if plan.plan_digest != plan_digest {
        return Err("文件或安装状态已变化，请重新确认".into());
    }
    let paths = destinations(&skill_id, &agents)?;
    let source = skill_path(&skill_id);
    let fingerprint = fingerprint_hex(&source)?;
    let transaction_id = uuid::Uuid::new_v4().to_string();
    let journal_root = skillhub_dir().join("handoffs");
    fs::create_dir_all(&journal_root).map_err(|e| e.to_string())?;
    validate_real_directory(&journal_root, "交回文件记录目录")?;
    let journal = journal_root.join(format!("{transaction_id}.json"));
    let stages: Vec<_> = paths
        .iter()
        .map(|p| {
            p.parent()
                .unwrap()
                .join(format!(".skillhub-handoff-{transaction_id}"))
        })
        .collect();
    let backups: Vec<_> = paths
        .iter()
        .map(|p| {
            p.parent()
                .unwrap()
                .join(format!(".skillhub-link-{transaction_id}"))
        })
        .collect();
    write_private_file(&journal, &serde_json::json!({"status":"prepared", "skillId":skill_id, "destinations":paths, "stages":stages, "linkBackups":backups}).to_string())?;
    for stage in &stages {
        copy_independent(&source, stage)?;
        if fingerprint_hex(stage)? != fingerprint {
            return Err("复制期间文件发生变化，未解除托管，请重试".into());
        }
    }
    // A stale preflight never grants permission to replace a changed target.
    if preflight_unmanage_skill(skill_id.clone(), agents)?.plan_digest != plan_digest
        || fingerprint_hex(&source)? != fingerprint
    {
        return Err("文件已变化，未解除托管；暂存文件已保留供恢复".into());
    }
    let mut moved = Vec::<usize>::new();
    let mut saved_indices = Vec::<usize>::new();
    let mut saved_links = Vec::<SavedLink>::new();
    let result = (|| -> Result<String, String> {
        for (i, path) in paths.iter().enumerate() {
            validate_real_directory(path.parent().ok_or("工具文件夹不存在")?, "工具 Skill 目录")?;
            if fs::symlink_metadata(path).is_ok() {
                let _links = projection_link_lock_at(&skillhub_dir())?;
                rename_noreplace(path, &backups[i]).map_err(|e| e.to_string())?;
                saved_indices.push(i);
                let target = declared_link_target_from(&backups[i], path.parent().unwrap())
                    .ok_or("无法读取已移动的安装链接，已停止交回文件")?;
                if !owned_targets_at(&skillhub_dir(), &skills_dir(), &skill_id)
                    .iter()
                    .any(|target| handoff_link_matches_target(&backups[i], target))
                    || !link_declares_exact(&backups[i], path.parent().unwrap(), &target)
                {
                    return Err("安装位置已变化，已停止交回文件".into());
                }
                saved_links.push(SavedLink {
                    path: backups[i].clone(),
                    target,
                    consumed: false,
                });
            }
            rename_noreplace(&stages[i], path).map_err(|e| e.to_string())?;
            moved.push(i);
        }
        after_install()?;
        // Native deletion archives canonical files, configuration and history;
        // it never calls the Server. Independent destinations are not ours to delete.
        reconcile_skill_projection_at(&skillhub_dir(), &skills_dir(), &skill_id)?;
        if fingerprint_hex(&source)? != fingerprint {
            return Err("交回期间原文件有新修改，请重试".into());
        }
        // A Skill synced with the signed-in account stays managed and keeps
        // syncing (#91): the selected tools got their own copies in place of
        // the SkillHub links, nothing else changes.
        if read_profile_result(&skill_id)
            .ok()
            .as_ref()
            .is_some_and(crate::library_sync::synced_to_signed_in_account)
        {
            return Ok(String::new());
        }
        delete_managed_skill(skill_id.clone())
    })();
    match result {
        Ok(recovery) => {
            let _links = projection_link_lock_at(&skillhub_dir())?;
            write_private_file(&journal, &serde_json::json!({"status":"completed", "skillId":skill_id, "scope":profile.scope, "destinations":paths, "recovery":recovery, "linkBackups":saved_links}).to_string())
                .map_err(|_| "已交回文件，但恢复记录更新失败；请检查本机回收站".to_string())?;
            // The completed record is committed before unlinking. A failure
            // here must never roll back a handoff already durably recorded.
            for saved in &saved_links {
                if crate::user_home_dir()
                    .is_some_and(|home| verified_agent_parent(&home, saved.path.parent().unwrap()))
                {
                    let _ = unlink_saved_link_at(&skillhub_dir(), &journal, saved, false);
                }
            }
            Ok(recovery)
        }
        Err(error) => {
            let mut failures = Vec::new();
            for i in moved.into_iter().rev() {
                // Never erase edits made by an Agent while the transaction runs.
                if fingerprint_hex(&paths[i]).ok().as_deref() != Some(fingerprint.as_str()) {
                    failures.push("交回的文件有新修改，已保留".to_string());
                    continue;
                }
                if let Err(e) = rename_noreplace(&paths[i], &stages[i]) {
                    failures.push(e.to_string());
                }
            }
            for i in saved_indices.into_iter().rev() {
                let _links = projection_link_lock_at(&skillhub_dir())?;
                if let Err(e) = rename_noreplace(&backups[i], &paths[i]) {
                    failures.push(e.to_string());
                }
            }
            Err(if failures.is_empty() {
                format!("取消托管失败，原安装已恢复：{error}")
            } else {
                format!(
                    "取消托管未完成；文件和恢复记录已保留：{error}；{}",
                    failures.join("；")
                )
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleanup_parents_accept_real_directories_and_reject_linked_ancestors() {
        let temp = TestDirectory::new();
        let home = temp.path();
        let agent = home.join(".claude");
        let parent = agent.join("skills");
        fs::create_dir_all(&parent).unwrap();
        let target = parent.join("missing-generation/current");
        assert!(verified_agent_parent(home, &parent));
        assert!(verified_target_parent(home, &target));
        let moved = home.join("saved-agent");
        fs::rename(&agent, &moved).unwrap();
        unix_fs::symlink(&moved, &agent).unwrap();
        assert!(!verified_agent_parent(home, &parent));
        assert!(!verified_target_parent(home, &target));
        fs::remove_dir_all(&moved).unwrap();
        assert!(!verified_agent_parent(home, &parent));
        assert!(!verified_target_parent(home, &target));
        remove_isolated_link_entry(&agent).unwrap();
    }

    #[test]
    fn completed_handoff_sweep_requires_exact_scope_target_name_and_no_active_journal() {
        let temp = TestDirectory::new();
        let home = temp.path();
        let channel = home.join(".skillhub");
        crate::runtime_env::ensure_runtime_session_at(&channel).unwrap();
        let session = crate::runtime_env::runtime_session_snapshot_at(&channel).unwrap();
        let paths = crate::workspace::WorkspacePaths::new(&channel, &session).unwrap();
        let parent = home.join(".claude/skills");
        fs::create_dir_all(&parent).unwrap();
        let journals = channel.join("handoffs");
        fs::create_dir(&journals).unwrap();
        let missing = paths.projections().join("demo/current");
        fs::create_dir_all(&missing).unwrap();
        let foreign = home.join("foreign");
        fs::create_dir(&foreign).unwrap();
        fs::write(foreign.join("keep"), "preserve").unwrap();
        let mut retained = Vec::new();
        let mut proven = None;
        for kind in [
            "proven",
            "regular",
            "directory",
            "retargeted",
            "foreign-scope",
            "foreign-space",
            "foreign-target",
            "bad-name",
            "live",
        ] {
            let uuid = uuid::Uuid::new_v4();
            let name = if kind == "bad-name" {
                ".skillhub-link-not-a-uuid".into()
            } else {
                format!(".skillhub-link-{uuid}")
            };
            let link = parent.join(name);
            let target = if kind == "live" {
                let generation = paths.projections().join(format!("demo/generation-{uuid}"));
                fs::create_dir_all(&generation).unwrap();
                generation
            } else if kind == "foreign-target" {
                foreign.clone()
            } else {
                missing.clone()
            };
            match kind {
                "regular" => fs::write(&link, "preserve").unwrap(),
                "directory" => {
                    fs::create_dir(&link).unwrap();
                    fs::write(link.join("keep"), "preserve").unwrap();
                }
                "retargeted" => unix_fs::symlink(&foreign, &link).unwrap(),
                _ => unix_fs::symlink(&target, &link).unwrap(),
            }
            let mut scope = crate::spaces::SidecarScope::for_session(&session);
            if kind == "foreign-scope" {
                scope.runtime_user_id = uuid::Uuid::new_v4().to_string();
            }
            if kind == "foreign-space" {
                scope.space_id = "other".into();
            }
            write_private_file(&journals.join(format!("{uuid}.json")), &serde_json::json!({"status":"completed", "skillId":"demo", "scope":scope, "linkBackups":[SavedLink{path:link.clone(), target, consumed:false}]}).to_string()).unwrap();
            if kind == "proven" {
                proven = Some(link)
            } else {
                retained.push(link)
            }
        }
        fs::remove_dir(&missing).unwrap();
        let proven = proven.unwrap();
        let active = journals.join(format!("{}.json", uuid::Uuid::new_v4()));
        write_private_file(&active, "{\"status\":\"prepared\"}").unwrap();
        retry_completed_handoff_links_in(&channel, home);
        assert!(
            fs::symlink_metadata(&proven).is_ok(),
            "active recovery must block cleanup"
        );
        fs::remove_file(&active).unwrap();
        write_private_file(&active, "malformed recovery record").unwrap();
        retry_completed_handoff_links_in(&channel, home);
        assert!(fs::symlink_metadata(&proven).is_ok());
        fs::remove_file(&active).unwrap();
        let lock = projection_link_lock_at(&channel).unwrap();
        assert!(
            crate::skill_lock::try_lock_skill_dir_at(&channel, "projection-link-cleanup")
                .unwrap()
                .is_some()
        );
        drop(lock);
        retry_completed_handoff_links_in(&channel, home);
        assert!(fs::symlink_metadata(&proven).is_err());
        // Restoring a directory backup must not reactivate consumed authority.
        fs::create_dir(&missing).unwrap();
        unix_fs::symlink(&missing, &proven).unwrap();
        fs::remove_dir(&missing).unwrap();
        retry_completed_handoff_links_in(&channel, home);
        assert!(fs::symlink_metadata(&proven).is_ok());
        for path in &retained {
            assert!(
                fs::symlink_metadata(path).is_ok(),
                "must retain {}",
                path.display()
            );
        }
        retry_completed_handoff_links_in(&channel, home);
        for path in &retained {
            assert!(fs::symlink_metadata(path).is_ok());
        }
        assert_eq!(
            fs::read_to_string(foreign.join("keep")).unwrap(),
            "preserve"
        );
    }

    #[test]
    fn skill_named_projection_link_cleanup_can_register_a_dependency_and_refresh() {
        let temp = TestDirectory::new();
        let channel = temp.path().join("channel");
        crate::runtime_env::ensure_runtime_session_at(&channel).unwrap();
        let managed = crate::workspace::WorkspacePaths::current_skills(&channel);
        let id = "projection-link-cleanup";
        fs::create_dir_all(managed.join(id)).unwrap();
        fs::write(
            managed.join(id).join("SKILL.md"),
            "# Lock namespace fixture",
        )
        .unwrap();
        crate::runtime_env::test_sessions::own_fixture(&channel, &managed.join(id));
        assert!(
            !request_runtime_env_dependency_at(&channel, &managed, id, "API_KEY", "fixture")
                .unwrap()
        );
        assert!(read_profile_at_root(&managed, id)
            .unwrap()
            .env_dependencies
            .iter()
            .any(|entry| entry.key == "API_KEY"));
        assert!(current_projection_at(&channel, &managed, id).is_some());
    }

    #[test]
    fn same_missing_target_replacement_is_consumed_once_and_failed_consumption_restores() {
        let temp = TestDirectory::new();
        let root = temp.path();
        let target = root.join("target");
        let link = root.join(format!(".skillhub-link-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&target).unwrap();
        unix_fs::symlink(&target, &link).unwrap();
        fs::remove_dir(&target).unwrap();
        let saved = SavedLink {
            path: link.clone(),
            target: target.clone(),
            consumed: false,
        };
        let journal = root.join("journal.json");
        write_private_file(
            &journal,
            &serde_json::json!({"status":"completed", "linkBackups":[saved]}).to_string(),
        )
        .unwrap();
        unlink_verified_backup_with(
            root,
            &link,
            &target,
            true,
            || {
                // The accepted residual case: same target and still missing.
                remove_isolated_link_entry(&link).unwrap();
                fs::create_dir(&target).unwrap();
                unix_fs::symlink(&target, &link).unwrap();
                fs::remove_dir(&target).unwrap();
            },
            || consume_saved_link_at(&journal, &saved),
        )
        .unwrap();
        let record: serde_json::Value =
            serde_json::from_slice(&fs::read(&journal).unwrap()).unwrap();
        assert_eq!(record["linkBackups"][0]["consumed"], true);
        assert!(fs::symlink_metadata(&link).is_err());
        fs::create_dir(&target).unwrap();
        unix_fs::symlink(&target, &link).unwrap();
        fs::remove_dir(&target).unwrap();
        // Reusing the consumed authorization fails after isolation and restores
        // the replacement, rather than deleting it again.
        assert!(unlink_saved_link_at(root, &journal, &saved, true).is_err());
        assert!(link_declares_exact(&link, root, &target));
    }

    #[test]
    fn failed_prepared_install_preserves_replaced_temporary_entries() {
        let temp = TestDirectory::new();
        let root = temp.path();
        let owned = root.join("owned");
        let foreign = root.join("foreign");
        fs::create_dir(&owned).unwrap();
        fs::create_dir(&foreign).unwrap();
        fs::write(foreign.join("keep"), "foreign content").unwrap();
        for kind in ["unchanged", "file", "directory", "link"] {
            let temporary = root.join(format!(".skillhub-link-{}", uuid::Uuid::new_v4()));
            let created_target = create_prepared_projection_link(&owned, &temporary).unwrap();
            let result =
                finish_prepared_projection_install(&temporary, root, &created_target, || {
                    if kind != "unchanged" {
                        remove_isolated_link_entry(&temporary).unwrap();
                        match kind {
                            "file" => fs::write(&temporary, "replacement").unwrap(),
                            "directory" => fs::create_dir(&temporary).unwrap(),
                            _ => unix_fs::symlink(&foreign, &temporary).unwrap(),
                        }
                    }
                    Err("injected install failure".into())
                });
            assert!(result.is_err());
            if kind == "unchanged" {
                assert!(fs::symlink_metadata(&temporary).is_err());
            } else {
                assert!(fs::symlink_metadata(&temporary).is_ok());
                if kind == "file" {
                    assert_eq!(fs::read_to_string(&temporary).unwrap(), "replacement");
                }
                if kind == "link" {
                    assert!(link_declares_exact(&temporary, root, &foreign));
                }
            }
        }
        assert_eq!(
            fs::read_to_string(foreign.join("keep")).unwrap(),
            "foreign content"
        );
    }

    #[test]
    fn backup_cleanup_restores_retargeted_entry_after_quarantine() {
        let temp = TestDirectory::new();
        let root = temp.path();
        let target = root.join("owned");
        let foreign = root.join("foreign");
        fs::create_dir(&target).unwrap();
        fs::create_dir(&foreign).unwrap();
        fs::write(foreign.join("keep"), "preserve").unwrap();
        let link = root.join(format!(".skillhub-link-{}", uuid::Uuid::new_v4()));
        unix_fs::symlink(&target, &link).unwrap();
        fs::remove_dir(&target).unwrap();
        assert!(unlink_verified_backup_with(
            root,
            &link,
            &target,
            true,
            || {
                remove_isolated_link_entry(&link).unwrap();
                unix_fs::symlink(&foreign, &link).unwrap();
            },
            || Ok(())
        )
        .is_err());
        assert!(link_declares_exact(&link, root, &foreign));
        assert_eq!(
            fs::read_to_string(foreign.join("keep")).unwrap(),
            "preserve"
        );
    }

    fn agent_info(key: &str, skills_status: crate::AgentSkillsStatus) -> crate::AgentInfo {
        crate::AgentInfo {
            key: key.into(),
            name: key.into(),
            dir: String::new(),
            detected: true,
            detection_source: crate::AgentDetectionSource::Cli,
            skills_status,
            detection_state: crate::AgentDetectionState::Detected,
            detection_issues: Vec::new(),
        }
    }

    #[test]
    fn handoff_refuses_an_unconfirmed_or_undetected_agent_root() {
        let temp = TestDirectory::new();
        let home = temp.path();
        // An old default root still exists while CODEX_HOME points elsewhere.
        let data = crate::spaces::channel_root(home, crate::official_channel::CHANNEL);
        crate::runtime_env::ensure_runtime_session_at(&data).unwrap();
        let managed = crate::workspace::WorkspacePaths::current_skills(&data);
        fs::create_dir_all(managed.join("demo")).unwrap();
        crate::runtime_env::test_sessions::own_fixture(&data, &managed.join("demo"));
        fs::create_dir_all(home.join(".codex/skills")).unwrap();
        fs::create_dir_all(home.join(".claude/skills")).unwrap();
        let known = [
            ("codex", "ChatGPT", ".codex/skills"),
            ("claude", "Claude Code", ".claude/skills"),
        ];
        let detected = [
            agent_info("codex", crate::AgentSkillsStatus::Unconfirmed),
            agent_info("claude", crate::AgentSkillsStatus::Ready),
        ];
        let refused = destinations_with(home, "demo", &["codex".into()], &known, &detected)
            .expect_err("an unconfirmed root must not receive a handoff");
        assert!(refused.contains("Skill 目录未确认"), "{refused}");
        assert!(!home.join(".codex/skills/demo").exists());

        let undetected = destinations_with(home, "demo", &["claude".into()], &known, &[])
            .expect_err("an undetected Agent must not receive a handoff");
        assert!(undetected.contains("本机未检测到"), "{undetected}");

        assert_eq!(
            destinations_with(home, "demo", &["claude".into()], &known, &detected).unwrap(),
            vec![home.join(".claude/skills").join("demo")]
        );
    }
    struct TestDirectory(PathBuf);
    impl TestDirectory {
        fn new() -> Self {
            let path = std::env::temp_dir()
                .join(format!("skillhub-unmanage-test-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    #[test]
    fn handoff_accepts_current_and_legacy_projections_but_not_other_workspaces() {
        let temp = TestDirectory::new();
        let channel = temp.path().join("channel");
        let managed = channel.join("spaces/local/accounts/current/skills");
        let targets = owned_targets_at(&channel, &managed, "demo");
        for target in &targets {
            fs::create_dir_all(target).unwrap();
            fs::write(target.join("SKILL.md"), "# demo").unwrap();
        }
        let link = temp.path().join("demo");
        for (target, accepted) in targets.iter().cloned().map(|target| (target, true)).chain([
            (projection_root_at(&channel, "demo").join("current"), false),
            (
                channel.join("spaces/local/accounts/other/projections/demo/current"),
                false,
            ),
            (
                channel.join("spaces/other/accounts/current/projections/demo/current"),
                false,
            ),
        ]) {
            fs::create_dir_all(&target).unwrap();
            unix_fs::symlink(&target, &link).unwrap();
            assert_eq!(
                plan_at(&managed.join("demo"), std::slice::from_ref(&link), &targets).is_ok(),
                accepted,
                "{}",
                target.display()
            );
            remove_isolated_link_entry(&link).unwrap();
        }
        #[cfg(unix)]
        {
            // An alias in another account must not gain ownership merely
            // because canonicalization reaches this account's live files.
            let alias = channel.join("spaces/other/accounts/other/projections/demo/current");
            fs::create_dir_all(alias.parent().unwrap()).unwrap();
            unix_fs::symlink(&targets[1], &alias).unwrap();
            unix_fs::symlink(&alias, &link).unwrap();
            assert!(plan_at(&managed.join("demo"), &[link], &targets).is_err());
        }
    }

    #[test]
    fn legacy_handoff_marker_cannot_transfer_account_a_slot_to_same_id_in_b() {
        let temp = TestDirectory::new();
        let channel = temp.path().join("channel");
        let a = uuid::Uuid::new_v4().to_string();
        let b = uuid::Uuid::new_v4().to_string();
        crate::runtime_env::test_sessions::sign_in(&channel, &a);
        let managed_a = crate::workspace::WorkspacePaths::current_skills(&channel);
        fs::create_dir_all(managed_a.join("demo")).unwrap();
        fs::write(managed_a.join("demo/SKILL.md"), "# Account A").unwrap();
        crate::runtime_env::test_sessions::own_fixture(&channel, &managed_a.join("demo"));
        let current = refresh_skill_projection_at(&channel, &managed_a, "demo").unwrap();
        let generation = fs::canonicalize(&current).unwrap();
        let legacy = projection_root_at(&channel, "demo");
        crate::runtime_env::ensure_private_directory(legacy.parent().unwrap()).unwrap();
        crate::runtime_env::ensure_private_directory(&legacy).unwrap();
        let saved = legacy.join(generation.file_name().unwrap());
        fs::rename(&generation, &saved).unwrap();
        unix_fs::symlink(&saved, legacy.join("current")).unwrap();
        let slot = temp.path().join("slot");
        unix_fs::symlink(legacy.join("current"), &slot).unwrap();
        let declared = fs::read_link(&slot).unwrap();
        let bytes = fs::read(saved.join("SKILL.md")).unwrap();
        assert!(owned_targets_at(&channel, &managed_a, "demo").contains(&legacy.join("current")));
        assert!(plan_at(
            &managed_a.join("demo"),
            std::slice::from_ref(&slot),
            &owned_targets_at(&channel, &managed_a, "demo")
        )
        .is_ok());
        crate::runtime_env::test_sessions::sign_in(&channel, &b);
        let managed_b = crate::workspace::WorkspacePaths::current_skills(&channel);
        fs::create_dir_all(managed_b.join("demo")).unwrap();
        fs::write(managed_b.join("demo/SKILL.md"), "# Account B").unwrap();
        crate::runtime_env::test_sessions::own_fixture(&channel, &managed_b.join("demo"));
        refresh_skill_projection_at(&channel, &managed_b, "demo").unwrap();
        let error = plan_at(
            &managed_b.join("demo"),
            std::slice::from_ref(&slot),
            &owned_targets_at(&channel, &managed_b, "demo"),
        )
        .unwrap_err();
        assert!(error.contains("账号/空间归属"));
        assert_eq!(fs::read_link(&slot).unwrap(), declared);
        assert_eq!(fs::read(saved.join("SKILL.md")).unwrap(), bytes);
    }

    #[test]
    fn independent_copy_preserves_contents_not_management_or_credentials() {
        let temp = TestDirectory::new();
        let source = temp.path().join("source");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("SKILL.md"), "# latest changes").unwrap();
        fs::write(source.join(".skillhub.json"), "{}").unwrap();
        fs::create_dir(source.join(".skillhub")).unwrap();
        fs::write(
            source.join(".skillhub/version-history-fixture.json"),
            "private history",
        )
        .unwrap();
        fs::write(source.join(".env"), "KEY=private").unwrap();
        let dest = temp.path().join("independent");
        copy_independent(&source, &dest).unwrap();
        assert_eq!(
            fs::read_to_string(dest.join("SKILL.md")).unwrap(),
            "# latest changes"
        );
        assert!(!dest.join(".skillhub.json").exists());
        assert!(!dest.join(".skillhub").exists());
        assert!(!dest.join(".env").exists());
        fs::write(dest.join("SKILL.md"), "changed separately").unwrap();
        assert_eq!(
            fs::read_to_string(source.join("SKILL.md")).unwrap(),
            "# latest changes"
        );
    }
    #[test]
    fn independent_copy_and_plan_refuse_existing_native_files() {
        let temp = TestDirectory::new();
        let source = temp.path().join("source");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("SKILL.md"), "# skill").unwrap();
        let dest = temp.path().join("native");
        fs::create_dir(&dest).unwrap();
        assert!(copy_independent(&source, &dest).is_err());
        assert!(plan_at(&source, &[dest], &[]).is_err());
    }

    #[test]
    fn handoff_plan_changes_when_content_changes_and_rejects_foreign_links() {
        let temp = TestDirectory::new();
        let source = temp.path().join("source");
        let foreign = temp.path().join("foreign");
        fs::create_dir(&source).unwrap();
        fs::create_dir(&foreign).unwrap();
        fs::write(source.join("SKILL.md"), "# before").unwrap();
        let target = temp.path().join("target");
        unix_fs::symlink(&source, &target).unwrap();
        let paths = vec![target.clone()];
        let owned = vec![source.clone()];
        let before = plan_at(&source, &paths, &owned).unwrap();
        fs::write(source.join("SKILL.md"), "# changed").unwrap();
        assert_ne!(before, plan_at(&source, &paths, &owned).unwrap());
        crate::platform_fs::remove_link(&target).unwrap();
        assert!(fs::symlink_metadata(&target).is_err());
        unix_fs::symlink(&foreign, &target).unwrap();
        assert!(plan_at(&source, &paths, &owned).is_err());
    }

    #[test]
    #[ignore = "run in a dedicated process; uses the isolated cfg(test) home"]
    fn isolated_handoff_end_to_end() {
        isolated_handoff_scenario(false, false);
    }

    #[test]
    #[ignore = "run in a dedicated process; uses the isolated cfg(test) home"]
    fn isolated_synced_handoff_end_to_end() {
        isolated_handoff_scenario(true, false);
    }

    #[test]
    #[ignore = "run in a dedicated process; uses the isolated cfg(test) home"]
    fn isolated_handoff_journal_failure_preserves_backups() {
        isolated_handoff_scenario(false, true);
    }

    fn isolated_handoff_scenario(synced: bool, journal_failure: bool) {
        let fixture = crate::user_home_dir().unwrap();
        assert_eq!(crate::user_home_dir().unwrap(), fixture);
        assert!(fixture
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("skillhub-native-tests-"));
        assert!(!skillhub_dir().exists(), "fixture must be empty");
        let id = "handoff-fixture";
        let account = uuid::Uuid::new_v4().to_string();
        if synced {
            crate::runtime_env::test_sessions::sign_in(&skillhub_dir(), &account);
        }
        crate::runtime_env::ensure_runtime_session_at(&skillhub_dir()).unwrap();
        let home = crate::user_home_dir().unwrap();
        let native = home.join(".claude/skills").join(id);
        fs::create_dir_all(&native).unwrap();
        fs::write(
            native.join("SKILL.md"),
            "---\nname: handoff-fixture\ndescription: fixture\n---\n# Handoff test",
        )
        .unwrap();
        // A handoff needs a detected Agent: give the isolated home a CLI.
        let cli = home.join(if cfg!(windows) {
            ".local/bin/claude.cmd"
        } else {
            ".local/bin/claude"
        });
        fs::create_dir_all(cli.parent().unwrap()).unwrap();
        fs::write(&cli, "#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            fs::set_permissions(&cli, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let known = crate::known_agents();
        let (key, _, relative) = known.iter().find(|(key, _, _)| *key == "claude").unwrap();
        let parent = home.join(relative);
        fs::create_dir_all(&parent).unwrap();
        let target = parent.join(id);
        let snapshot = |step: &str| {
            let mut entries: Vec<_> = fs::read_dir(&parent)
                .unwrap()
                .map(|entry| {
                    let path = entry.unwrap().path();
                    (
                        path.file_name().unwrap().to_string_lossy().into_owned(),
                        fs::read_link(&path).ok(),
                    )
                })
                .collect();
            entries.sort();
            eprintln!("{step}: {entries:?}");
            entries
        };
        snapshot("before adopt");
        let adoption =
            build_import_preflight_at(&home, &native, &native, id, &crate::detected_agent_keys())
                .unwrap();
        import_skill_blocking(
            native.to_string_lossy().into_owned(),
            Some(id.into()),
            None,
            Some(adoption.plan_digest),
        )
        .unwrap();
        assert!(!snapshot("after adopt")
            .iter()
            .any(|(name, _)| name.starts_with(".skillhub-link-")));
        let source = skill_path(id);
        let agents = vec![key.to_string()];
        let (install, _) = install_preflight_for_request(id, &agents).unwrap();
        install_skill_blocking(id.into(), agents.clone(), None, Some(install.plan_digest)).unwrap();
        assert!(!snapshot("after install")
            .iter()
            .any(|(name, _)| name.starts_with(".skillhub-link-")));
        if synced {
            let mut profile = read_profile_result(id).unwrap();
            profile.library_account_id = Some(account);
            profile.library_entry_id = Some(uuid::Uuid::new_v4().to_string());
            write_profile_at_path(&source, &profile).unwrap();
            assert!(crate::library_sync::synced_to_signed_in_account(
                &read_profile_result(id).unwrap()
            ));
        }
        let plan = preflight_unmanage_skill(id.into(), agents.clone()).unwrap();
        assert_eq!(plan.destinations, vec![target.to_string_lossy()]);
        if journal_failure {
            let error = unmanage_skill_with(id.into(), agents, plan.plan_digest, || {
                let journal = fs::read_dir(skillhub_dir().join("handoffs"))
                    .unwrap()
                    .next()
                    .unwrap()
                    .unwrap()
                    .path();
                fs::remove_file(&journal).unwrap();
                fs::create_dir(&journal).unwrap();
                Ok(())
            })
            .unwrap_err();
            assert!(error.contains("恢复记录更新失败"), "{error}");
            assert!(snapshot("failed completed write")
                .iter()
                .any(|(name, _)| name.starts_with(".skillhub-link-")));
            assert!(target.join("SKILL.md").exists());
            return;
        }
        let before_rollback = snapshot("before injected failure");
        let error =
            unmanage_skill_with(id.into(), agents.clone(), plan.plan_digest.clone(), || {
                Err("injected handoff failure".into())
            })
            .unwrap_err();
        assert!(error.contains("原安装已恢复"), "{error}");
        let after_rollback = snapshot("after rollback");
        assert_eq!(
            after_rollback.iter().find(|(name, _)| name == id),
            before_rollback.iter().find(|(name, _)| name == id)
        );
        assert!(!after_rollback
            .iter()
            .any(|(name, _)| name.starts_with(".skillhub-link-")));
        let recorded_target = declared_link_target_from(&target, &parent).unwrap();
        let archive = unmanage_skill_blocking(id.into(), agents, plan.plan_digest).unwrap();
        assert!(!snapshot("after unmanage")
            .iter()
            .any(|(name, _)| name.starts_with(".skillhub-link-")));
        let record = fs::read_dir(skillhub_dir().join("handoffs"))
            .unwrap()
            .map(|entry| {
                serde_json::from_slice::<serde_json::Value>(
                    &fs::read(entry.unwrap().path()).unwrap(),
                )
                .unwrap()
            })
            .find(|value| value["status"] == "completed")
            .unwrap();
        assert_eq!(record["linkBackups"][0]["consumed"], true);
        assert_eq!(
            PathBuf::from(record["linkBackups"][0]["target"].as_str().unwrap()),
            recorded_target
        );
        if synced {
            assert!(archive.is_empty());
            assert!(source.join("SKILL.md").exists());
            assert!(fs::read_link(&target).is_err());
            assert!(target.join("SKILL.md").exists());
            return;
        }
        assert!(!source.exists());
        assert!(Path::new(&archive).join("skill/SKILL.md").exists());
        assert!(target.join("SKILL.md").exists());
        assert!(
            fs::read_link(&target).is_err(),
            "must be independent files, not a projection"
        );
        fs::write(target.join("SKILL.md"), "independent modification").unwrap();
        assert!(
            fs::read_to_string(Path::new(&archive).join("skill/SKILL.md"))
                .unwrap()
                .contains("Handoff test")
        );
    }
}
