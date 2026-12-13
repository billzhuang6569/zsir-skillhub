//! Login-independent bootstrap of the bundled system Manager.
use crate::cli::{
    CliAccount, CliAccountState, CliCommandOutput, CliErrorCode, EXIT_CONFLICT, EXIT_USAGE,
};
use crate::system_skill::{SYSTEM_MANAGER_ID, SYSTEM_MANAGER_VERSION};
use crate::{commands, runtime_env, AgentInfo, AgentSkillsStatus};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

pub const USAGE: &str = "用法：\n  skillhub manager status [--json]\n  skillhub manager install [--agent <key> ...] [--preflight | --apply] [--json]\n  skillhub manager repair [--preflight | --apply] [--json]";
const RECEIPT: &str = "runtime/manager-install.json";

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Installation {
    schema_version: u8,
    version: String,
    distribution: String,
    agents: BTreeSet<String>,
    pending: bool,
}

fn receipt(root: &Path) -> Result<Option<Installation>, String> {
    match fs::symlink_metadata(root.join(RECEIPT)) {
        Ok(_) => {
            let value: Installation = runtime_env::read_private_json(&root.join(RECEIPT))?;
            if value.schema_version != 1
                || !matches!(value.distribution.as_str(), "standalone" | "bundled")
            {
                return Err("Manager 安装归属记录不兼容，已保留现场".into());
            }
            crate::distribution::require_no_downgrade(&value.version, SYSTEM_MANAGER_VERSION)?;
            Ok(Some(value))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Junctions and other reparse points must be rejected before chmod,
        // ACL changes, lock creation, or writes through their target.
        if metadata.file_attributes() & 0x00000400 != 0 {
            return true;
        }
    }
    metadata.file_type().is_symlink()
}

fn is_owned_directory(metadata: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.uid() != crate::platform_fs::current_uid() || metadata.mode() & 0o022 != 0 {
            return false;
        }
    }
    metadata.is_dir() && !is_link(metadata)
}

/// Verify ownership before touching canonical contents or projection generations.
pub fn verify_source(managed: &Path) -> Result<(), String> {
    if managed
        .file_name()
        .is_some_and(|name| name == "system-skills")
    {
        let parent = managed.parent().ok_or("Manager 缺少渠道根目录")?;
        match fs::symlink_metadata(parent) {
            Ok(m) if !is_owned_directory(&m) => {
                return Err("SkillHub 根目录不是普通目录，已阻止写入".into())
            }
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.to_string()),
            _ => (),
        }
    }
    match fs::symlink_metadata(managed) {
        Ok(m) if !is_owned_directory(&m) => {
            return Err("系统 Skill 根目录不是普通目录，已阻止写入".into())
        }
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.to_string()),
        _ => (),
    }
    let root = managed.join(SYSTEM_MANAGER_ID);
    match fs::symlink_metadata(&root) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Ok(m) if is_owned_directory(&m) => (),
        _ => return Err("Manager 源码位置存在非受管项目，已保留原文件".into()),
    }
    let profile = commands::read_profile_at_path(&root)?;
    if !profile.is_system || profile.name.as_deref() != Some(SYSTEM_MANAGER_ID) {
        return Err("Manager 同名目录无法证明归属，已保留原用户文件".into());
    }
    let installed_version = profile
        .system_version
        .as_deref()
        .ok_or("Manager 缺少版本归属")?;
    // Before #538 the Manager had its own v2.0.4 numbering domain, stored
    // in the legacy skills pool. This exact legacy source may migrate; a
    // newer version in system-skills never receives this exception.
    if !(managed.file_name().is_some_and(|v| v == "skills") && installed_version == "v2.0.4") {
        crate::distribution::require_no_downgrade(installed_version, SYSTEM_MANAGER_VERSION)?;
    }
    for relative in std::iter::once(".skillhub.json").chain(
        crate::system_skill::files()
            .into_iter()
            .map(|(name, _)| name),
    ) {
        let mut at = root.clone();
        for component in Path::new(relative).components() {
            at.push(component);
            match fs::symlink_metadata(&at) {
                Ok(m) if is_link(&m) => {
                    return Err(format!("Manager 文件是外部链接，已保留：{}", at.display()))
                }
                Ok(m) if at == root.join(relative) && !m.is_file() => {
                    return Err(format!(
                        "Manager 文件位置被目录占用，已保留：{}",
                        at.display()
                    ))
                }
                Ok(_) => (),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                Err(e) => return Err(e.to_string()),
            }
        }
    }
    Ok(())
}

fn source(root: &Path) -> PathBuf {
    crate::workspace::WorkspacePaths::system_skills(root)
}

fn link_owned(home: &Path, root: &Path, key: &str) -> bool {
    let Some((_, _, relative)) = crate::known_agents()
        .into_iter()
        .find(|(agent, _, _)| *agent == key)
    else {
        return false;
    };
    let link = home.join(relative).join(SYSTEM_MANAGER_ID);
    commands::managed_skill_agent_projection_state_at(&link, root, &source(root), SYSTEM_MANAGER_ID)
        .is_ok_and(|state| matches!(state, commands::ManagedSkillAgentProjectionState::Installed))
}

fn check_targets(home: &Path, root: &Path, keys: &BTreeSet<String>) -> Result<(), String> {
    let saved = receipt(root)?;
    for key in keys {
        let (_, _, relative) = crate::known_agents()
            .into_iter()
            .find(|(agent, _, _)| *agent == key)
            .ok_or("不支持的 Agent")?;
        // A symlinked skills directory can redirect writes outside the confirmed root.
        let mut at = home.to_path_buf();
        for component in Path::new(relative).components() {
            at.push(component);
            if let Ok(m) = fs::symlink_metadata(&at) {
                if m.file_type().is_symlink() || !m.is_dir() {
                    return Err(format!("Agent 目录不是已确认普通目录：{}", at.display()));
                }
            }
        }
        let link = home.join(relative).join(SYSTEM_MANAGER_ID);
        // A recorded selection plus its exact stable target proves a link's
        // ownership while a crashed generation rebuild leaves current absent.
        let recorded = saved
            .as_ref()
            .is_some_and(|value| value.agents.contains(key))
            && commands::declared_link_target_from(&link, &home.join(relative))
                == Some(
                    commands::projection_root_at(&source(root), SYSTEM_MANAGER_ID).join("current"),
                );
        if fs::symlink_metadata(&link).is_ok() && !link_owned(home, root, key) && !recorded {
            return Err(format!(
                "{key} 有同名用户文件、目录或非 SkillHub 链接；已保留：{}",
                link.display()
            ));
        }
    }
    Ok(())
}

fn targets(home: &Path, root: &Path, saved: Option<&Installation>) -> BTreeSet<String> {
    let mut keys = saved.map(|v| v.agents.clone()).unwrap_or_default();
    keys.extend(
        crate::known_agents()
            .into_iter()
            .filter(|(key, _, _)| link_owned(home, root, key))
            .map(|(key, _, _)| key.to_string()),
    );
    keys
}

fn apply(home: &Path, root: &Path, keys: BTreeSet<String>, owner: &str) -> Result<(), String> {
    verify_source(&source(root))?;
    let _lock =
        crate::spaces::try_lock(root, "manager.lock")?.ok_or("Manager 正被另一个进程维护")?;
    verify_source(&source(root))?;
    check_targets(home, root, &keys)?;
    // Persist intent before any source/link mutation. A new process resumes it.
    let mut installation = Installation {
        schema_version: 1,
        version: SYSTEM_MANAGER_VERSION.into(),
        distribution: owner.into(),
        agents: keys.clone(),
        pending: true,
    };
    runtime_env::write_private_json(&root.join(RECEIPT), &installation)?;
    // Install source before creating selected roots; never create unselected roots.
    commands::ensure_system_manager_files_at(&source(root))?;
    for (_, _, relative) in crate::known_agents()
        .into_iter()
        .filter(|(key, _, _)| keys.contains(*key))
    {
        fs::create_dir_all(home.join(relative)).map_err(|e| e.to_string())?;
    }
    commands::repair_system_manager_at(home, root, &source(root), &keys.iter().cloned().collect())?;
    installation.pending = false;
    runtime_env::write_private_json(&root.join(RECEIPT), &installation)
}

pub fn recover(home: &Path, root: &Path) -> Result<(), String> {
    if let Some(saved) = receipt(root)?.filter(|v| v.pending) {
        apply(home, root, saved.agents, &saved.distribution)?;
    }
    Ok(())
}

pub fn status_at(home: &Path, root: &Path, agents: &[AgentInfo]) -> serde_json::Value {
    let saved = receipt(root);
    let installed = commands::read_profile_at_path(&source(root).join(SYSTEM_MANAGER_ID)).ok();
    let selected = targets(home, root, saved.as_ref().ok().and_then(Option::as_ref));
    json!({
        "id": SYSTEM_MANAGER_ID, "expectedVersion": SYSTEM_MANAGER_VERSION,
        "installedVersion": installed.as_ref().and_then(|p| p.system_version.as_deref()),
        "installed": installed.as_ref().is_some_and(|p| p.is_system),
        "valid": commands::system_manager_files_are_current_at(&source(root)),
        "distribution": saved.as_ref().ok().and_then(Option::as_ref).map(|v| &v.distribution),
        "ownershipError": saved.err(),
        "pending": saved_pending(root),
        "sourcePath": source(root).join(SYSTEM_MANAGER_ID),
        "agents": agents,
        "projectedAgents": selected.iter().filter(|key| link_owned(home, root, key)).collect::<Vec<_>>()
    })
}

fn saved_pending(root: &Path) -> bool {
    receipt(root).ok().flatten().is_some_and(|v| v.pending)
}

pub fn execute(
    args: &[String],
    home: &Path,
    root: &Path,
    agents: &[AgentInfo],
) -> CliCommandOutput {
    let account = || CliAccount::state(CliAccountState::Guest);
    let mut selected = BTreeSet::new();
    let action = args.get(1).map(String::as_str).unwrap_or("");
    let command = match action {
        "status" => "manager status",
        "install" => "manager install",
        "repair" => "manager repair",
        _ => "manager",
    };
    let usage = || {
        CliCommandOutput::failure(
            command,
            account(),
            CliErrorCode::ValidationFailed,
            USAGE,
            EXIT_USAGE,
            Vec::new(),
        )
    };
    if !matches!(action, "status" | "install" | "repair") {
        return usage();
    }
    let mut apply_requested = false;
    let mut preview = false;
    let mut i = 2;
    while i < args.len() {
        match args[i].as_str() {
            "--json" => (),
            "--preflight" if action != "status" && !preview => preview = true,
            "--apply" if action != "status" && !apply_requested => apply_requested = true,
            "--agent" if action == "install" => {
                i += 1;
                let Some(key) = args.get(i).filter(|key| !key.starts_with('-')) else {
                    return usage();
                };
                selected.insert(key.clone());
            }
            _ => return usage(),
        }
        i += 1;
    }
    if preview && apply_requested {
        return usage();
    }
    let result = (|| {
        if action == "status" {
            return Ok(status_at(home, root, agents));
        }
        let saved = receipt(root)?;
        verify_source(&source(root))?;
        for key in &selected {
            if !agents.iter().any(|agent| {
                agent.key == *key
                    && agent.detected
                    && agent.skills_status != AgentSkillsStatus::Unconfirmed
            }) {
                return Err(format!(
                    "{key} 未检测到真实安装或 Skill 根目录未确认；未写入"
                ));
            }
        }
        let mut keys = targets(home, root, saved.as_ref());
        keys.extend(selected);
        check_targets(home, root, &keys)?;
        if apply_requested {
            recover(home, root)?;
            if crate::distribution::name() == "standalone"
                && crate::official_channel::CHANNEL == "official"
            {
                crate::runtime_env::install_standalone_entry(home)?;
            }
            apply(home, root, keys.clone(), crate::distribution::name())?;
        }
        Ok(
            json!({"applied": apply_requested, "preflight": !apply_requested, "selectedAgents": keys,
            "availableAgents": agents.iter().filter(|a| a.detected && a.skills_status != AgentSkillsStatus::Unconfirmed).collect::<Vec<_>>(),
            "manager": status_at(home, root, agents)}),
        )
    })();
    match result {
        Ok(data) => CliCommandOutput::success(command, account(), data, Vec::new(), Vec::new()),
        Err(error) => CliCommandOutput::failure(
            command,
            account(),
            CliErrorCode::Conflict,
            error,
            EXIT_CONFLICT,
            vec!["skillhub manager status --json".into()],
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let home =
                std::env::temp_dir().join(format!("skillhub-manager-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&home).unwrap();
            Self(home)
        }
        fn root(&self) -> PathBuf {
            self.0.join(".skillhub")
        }
        fn command(&self, args: &[&str]) -> CliCommandOutput {
            let args = args.iter().map(|v| v.to_string()).collect::<Vec<_>>();
            let agents = crate::detect_agents_with_context(
                &self.0,
                &[],
                &[],
                &[],
                crate::current_agent_platform(),
            );
            execute(&args, &self.0, &self.root(), &agents)
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            // System assets are intentionally read-only, including directories.
            #[cfg(unix)]
            for entry in walkdir::WalkDir::new(&self.0).into_iter().flatten() {
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = fs::set_permissions(entry.path(), fs::Permissions::from_mode(0o700));
                }
            }
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn guest_preflight_is_readonly_and_install_repair_are_idempotent() {
        let f = Fixture::new();
        assert_eq!(
            f.command(&["manager", "install", "--preflight"])
                .exit_code(),
            0
        );
        assert!(!f.root().exists());
        assert_eq!(f.command(&["manager", "install", "--apply"]).exit_code(), 0);
        let manager = source(&f.root()).join(SYSTEM_MANAGER_ID);
        for (relative, content) in crate::system_skill::files() {
            assert_eq!(fs::read_to_string(manager.join(relative)).unwrap(), content);
        }
        assert_eq!(f.command(&["manager", "install", "--apply"]).exit_code(), 0);
        assert_eq!(f.command(&["manager", "repair", "--apply"]).exit_code(), 0);
        assert!(!f.root().join("runtime/session.json").exists());
        assert!(commands::system_manager_files_are_current_at(&source(
            &f.root()
        )));
        assert!(receipt(&f.root()).unwrap().is_some_and(|v| !v.pending));
    }

    #[test]
    fn unowned_source_directory_and_file_are_preserved() {
        for directory in [false, true] {
            let f = Fixture::new();
            let path = source(&f.root()).join(SYSTEM_MANAGER_ID);
            fs::create_dir_all(source(&f.root())).unwrap();
            if directory {
                fs::create_dir(&path).unwrap();
                fs::write(path.join("mine"), "user").unwrap();
            } else {
                fs::write(&path, "user").unwrap();
            }
            let output = f.command(&["manager", "install", "--apply"]);
            assert_eq!(output.exit_code(), EXIT_CONFLICT, "{}", output.json());
            assert_eq!(
                fs::read_to_string(if directory { path.join("mine") } else { path }).unwrap(),
                "user"
            );
        }
    }

    #[test]
    fn source_version_high_water_prevents_downgrade_before_projection_mutation() {
        let f = Fixture::new();
        assert_eq!(f.command(&["manager", "install", "--apply"]).exit_code(), 0);
        let manager = source(&f.root()).join(SYSTEM_MANAGER_ID);
        let profile_path = manager.join(".skillhub.json");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&manager, fs::Permissions::from_mode(0o700)).unwrap();
        }
        let mut sidecar: crate::SkillHubJson =
            serde_json::from_str(&fs::read_to_string(&profile_path).unwrap()).unwrap();
        sidecar.skillhub.as_mut().unwrap().system_version = Some("v99.0.0".into());
        commands::write_private_file(&profile_path, &serde_json::to_string(&sidecar).unwrap())
            .unwrap();
        let before = fs::read(&profile_path).unwrap();
        assert_eq!(
            f.command(&["manager", "repair", "--apply"]).exit_code(),
            EXIT_CONFLICT
        );
        assert_eq!(fs::read(profile_path).unwrap(), before);
    }

    #[cfg(unix)]
    #[test]
    fn cursor_projection_conflicts_are_preserved_and_selected_install_recovers_journal() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let f = Fixture::new();
        let bin = f.0.join("bin");
        fs::create_dir_all(&bin).unwrap();
        fs::write(bin.join("cursor-agent"), "#!/bin/sh\nexit 0\n").unwrap();
        fs::set_permissions(bin.join("cursor-agent"), fs::Permissions::from_mode(0o700)).unwrap();
        let agents = crate::detect_agents_with_context(
            &f.0,
            &[bin],
            &[],
            &[],
            crate::current_agent_platform(),
        );
        let cursor = agents.iter().find(|a| a.key == "cursor").unwrap();
        assert!(cursor.detected);
        let args = ["manager", "install", "--agent", "cursor", "--apply"].map(String::from);
        let link = f.0.join(".cursor/skills").join(SYSTEM_MANAGER_ID);
        fs::create_dir_all(link.parent().unwrap()).unwrap();
        let user = f.0.join("user");
        fs::create_dir(&user).unwrap();
        fs::write(user.join("SKILL.md"), "mine").unwrap();
        for kind in ["file", "directory", "symlink"] {
            match kind {
                "file" => fs::write(&link, "mine").unwrap(),
                "directory" => fs::create_dir(&link).unwrap(),
                _ => symlink(&user, &link).unwrap(),
            }
            assert_eq!(
                execute(&args, &f.0, &f.root(), &agents).exit_code(),
                EXIT_CONFLICT
            );
            assert_eq!(fs::read_to_string(user.join("SKILL.md")).unwrap(), "mine");
            if kind == "directory" {
                fs::remove_dir(&link).unwrap();
            } else {
                fs::remove_file(&link).unwrap();
            }
        }
        let output = execute(&args, &f.0, &f.root(), &agents);
        assert_eq!(output.exit_code(), 0, "{}", output.json());
        assert!(link_owned(&f.0, &f.root(), "cursor"));
        // Simulate a process dying after recording its intended target set.
        let mut journal = receipt(&f.root()).unwrap().unwrap();
        journal.pending = true;
        runtime_env::write_private_json(&f.root().join(RECEIPT), &journal).unwrap();
        fs::remove_file(&link).unwrap();
        let manager = source(&f.root()).join(SYSTEM_MANAGER_ID);
        fs::set_permissions(&manager, fs::Permissions::from_mode(0o700)).unwrap();
        fs::remove_file(manager.join("SKILL.md")).unwrap();
        recover(&f.0, &f.root()).unwrap();
        assert!(link_owned(&f.0, &f.root(), "cursor"));
        assert!(commands::system_manager_files_are_current_at(&source(
            &f.root()
        )));
        assert!(!receipt(&f.root()).unwrap().unwrap().pending);
        let mut journal = receipt(&f.root()).unwrap().unwrap();
        journal.pending = true;
        runtime_env::write_private_json(&f.root().join(RECEIPT), &journal).unwrap();
        commands::remove_projection_root_at(&source(&f.root()), SYSTEM_MANAGER_ID).unwrap();
        assert!(!link.exists());
        assert!(fs::symlink_metadata(&link)
            .unwrap()
            .file_type()
            .is_symlink());
        recover(&f.0, &f.root()).unwrap();
        assert!(link_owned(&f.0, &f.root(), "cursor"));
        // The existing shared projection transaction also handles Cursor.
        let target = fs::read_link(&link).unwrap();
        commands::remove_owned_symlink_atomically(&link, std::slice::from_ref(&target), &f.root())
            .unwrap();
        assert!(!link.exists());
        commands::install_skill_projections_with(&target, vec![link.clone()], |from, to| {
            symlink(from, to).map_err(|e| e.to_string())
        })
        .unwrap();
        assert!(link_owned(&f.0, &f.root(), "cursor"));
        commands::remove_owned_symlink_atomically(&link, &[target], &f.root()).unwrap();
        assert!(!link.exists());
    }

    #[test]
    fn manager_parser_keeps_schema_and_usage_exit_codes() {
        let f = Fixture::new();
        for args in [
            &["manager", "install", "--preflight", "--apply"][..],
            &["manager", "repair", "--agent", "cursor"],
            &["manager", "install", "--agent"],
        ] {
            let output = f.command(args);
            assert_eq!(output.exit_code(), EXIT_USAGE);
            let body: serde_json::Value = serde_json::from_str(output.json()).unwrap();
            assert_eq!(body["schemaVersion"], 1);
            assert_eq!(body["error"]["code"], "VALIDATION_FAILED");
        }
    }
}
