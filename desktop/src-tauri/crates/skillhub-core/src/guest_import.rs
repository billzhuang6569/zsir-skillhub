//! Explicit, recoverable guest import. Originals remain in a private recovery copy.
use crate::{runtime_env as runtime, runtime_env::RuntimeSession, server_request::SpaceHandle};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{fs, path::Path};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    id: String,
    name: String,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidates {
    skills: Vec<Candidate>,
    key_count: usize,
    handled: bool,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ImportRequest {
    skill_ids: Vec<String>,
    import_agent_enablement: bool,
    merge_guest_keys: bool,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Entry {
    source: String,
    target: String,
    digest: String,
    source_digest: String,
    agents: Vec<String>,
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Journal {
    transaction: uuid::Uuid,
    entries: Vec<Entry>,
    committed: bool,
}

pub(crate) fn session(space: &SpaceHandle) -> Result<RuntimeSession, String> {
    let session = runtime::runtime_session_snapshot()?;
    crate::spaces::require_handle(&session, space)?;
    if session.auth_token().is_none() {
        return Err("Sign in before importing guest skills".into());
    }
    Ok(session)
}
pub(crate) fn handled_path(root: &Path, user: &str) -> std::path::PathBuf {
    root.join("runtime/guest-import")
        .join(user)
        .join("handled.json")
}
pub(crate) fn journal_path(root: &Path, user: &str) -> std::path::PathBuf {
    root.join("runtime/guest-import")
        .join(user)
        .join("journal.json")
}

// Traverse the entire directory, including ignored files and Git. Never follow a link.
pub(crate) fn copy_tree(source: &Path, destination: &Path) -> Result<String, String> {
    let mut digest = Sha256::new();
    let entries = walkdir::WalkDir::new(source)
        .follow_links(false)
        .sort_by_file_name()
        .into_iter();
    for entry in entries {
        let entry = entry.map_err(|_| "Unable to read guest skill")?;
        let relative = entry
            .path()
            .strip_prefix(source)
            .map_err(|_| "Invalid guest path")?;
        if entry.file_type().is_symlink() {
            return Err("Guest skill contains a link; keep it in Guest Space".into());
        }
        let target = destination.join(relative);
        digest.update(relative.to_string_lossy().as_bytes());
        if entry.file_type().is_dir() {
            runtime::ensure_private_directory(&target)?;
            digest.update([0]);
        } else if entry.file_type().is_file() {
            let bytes = fs::read(entry.path()).map_err(|_| "Unable to read guest file")?;
            digest.update([1]);
            digest.update(Sha256::digest(&bytes));
            fs::copy(entry.path(), &target).map_err(|_| "Unable to stage guest file")?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = fs::symlink_metadata(entry.path())
                    .map_err(|_| "Unable to read guest permissions")?
                    .permissions()
                    .mode();
                fs::set_permissions(
                    &target,
                    fs::Permissions::from_mode(if mode & 0o111 != 0 { 0o700 } else { 0o600 }),
                )
                .map_err(|_| "Unable to protect guest file")?;
            }
            crate::platform_fs::set_private_acl(&target)?;
            if fs::read(&target).map_err(|_| "Unable to verify guest file")? != bytes {
                return Err("Guest copy verification failed".into());
            }
        } else {
            return Err("Guest skill contains an unsupported file".into());
        }
    }
    Ok(format!("{:x}", digest.finalize()))
}

pub(crate) fn inspect(home: &Path, current: &RuntimeSession) -> Result<Candidates, String> {
    let paths = crate::workspace::WorkspacePaths::new(home, current)?;
    let root = paths.private_root();
    recover(home, current)?;
    let guest = runtime::read_or_create_guest_user_id_at(&root)?;
    let mut skills = Vec::new();
    let guest_skills = crate::workspace::WorkspacePaths::guest_root(&root).join("skills");
    if guest_skills.exists() {
        for entry in fs::read_dir(guest_skills).map_err(|_| "Unable to inspect guest skills")? {
            let entry = entry.map_err(|_| "Unable to inspect guest skill")?;
            let id = entry.file_name().to_string_lossy().to_string();
            if crate::commands::validate_skill_id_for_lock(&id).is_err()
                || !entry
                    .file_type()
                    .map_err(|_| "Unable to inspect guest skill")?
                    .is_dir()
            {
                continue;
            }
            let Ok(profile) = crate::commands::library_read_profile_readonly(&entry.path()) else {
                continue;
            };
            if !profile.is_system
                && crate::spaces::profile_matches_identity(&profile, current.space_id(), &guest)
            {
                skills.push(Candidate {
                    name: profile.display_name.unwrap_or_else(|| id.clone()),
                    id,
                });
            }
        }
    }
    skills.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(Candidates {
        skills,
        key_count: crate::unified_keys::guest_key_count(&root, &guest)?,
        handled: handled_path(&root, current.user_id()).exists(),
    })
}

/// A prepared transaction rolls published copies back into its private backup.
/// A committed transaction finishes only unchanged source moves. Recovery never
/// removes an externally edited copy or overwrites a destination.
pub(crate) fn recover(home: &Path, current: &RuntimeSession) -> Result<(), String> {
    let root = current.storage_root(home);
    let path = journal_path(&root, current.user_id());
    if !path.exists() {
        return Ok(());
    }
    let journal: Journal = runtime::read_private_json(&path)?;
    let backup = root
        .join("adoption-backups")
        .join(format!("guest-import-{}", journal.transaction));
    let managed = crate::workspace::WorkspacePaths::new(home, current)?.skills();
    let guest_managed = crate::workspace::WorkspacePaths::guest_root(&root).join("skills");
    let _key_lock = runtime::acquire_key_lock_at(&root, current.user_id())?;
    if !journal.committed {
        crate::unified_keys::rollback_guest_keys(&root, current.user_id(), &backup)?;
    }
    for entry in &journal.entries {
        crate::commands::validate_skill_id_for_lock(&entry.source)?;
        crate::commands::validate_skill_id_for_lock(&entry.target)?;
        if journal.committed {
            let source = guest_managed.join(&entry.source);
            let archived = backup.join("sources").join(&entry.source);
            if source.exists() {
                let check = backup.join("recovery-check").join(&entry.source);
                if copy_tree(&source, &check)? != entry.source_digest {
                    return Err(
                        "Guest source changed. Its recovery copy has been preserved.".into(),
                    );
                }
                runtime::ensure_private_directory(
                    archived.parent().ok_or("Invalid guest recovery path")?,
                )?;
                crate::commands::rename_noreplace(&source, &archived)
                    .map_err(|_| "Unable to finish guest import recovery")?;
            } else if !archived.exists() {
                return Err("Guest import recovery source is missing".into());
            }
        } else {
            let destination = managed.join(&entry.target);
            if destination.exists() {
                let check = backup.join("rollback-check").join(&entry.target);
                if copy_tree(&destination, &check)? != entry.digest {
                    return Err("Imported copy changed. It has been preserved for recovery.".into());
                }
                if !entry.agents.is_empty() {
                    crate::commands::uninstall_skill(entry.target.clone())?;
                }
                runtime::ensure_private_directory(&backup.join("rollback"))?;
                crate::commands::rename_noreplace(
                    &destination,
                    &backup.join("rollback").join(&entry.target),
                )
                .map_err(|_| "Unable to roll back guest import")?;
            }
            let archived = backup.join("sources").join(&entry.source);
            if archived.exists() {
                crate::commands::rename_noreplace(&archived, &guest_managed.join(&entry.source))
                    .map_err(|_| "Unable to restore guest source; recovery copy retained")?;
            }
        }
    }
    if journal.committed {
        runtime::write_private_json(
            &handled_path(&root, current.user_id()),
            &serde_json::json!({"decision":"import", "backupId":journal.transaction}),
        )?;
        crate::workspace::WorkspacePaths::new(home, current)?.update_meta(
            serde_json::json!({"guestImportHandledAt":crate::workspace_migration::now()?,"guestImportDecision":"import"}).as_object().ok_or("Invalid guest decision")?.clone(),
        )?;
    } else {
        let handled = handled_path(&root, current.user_id());
        if handled.exists() {
            let value: serde_json::Value = runtime::read_private_json(&handled)?;
            if value["backupId"].as_str() == Some(journal.transaction.to_string().as_str()) {
                fs::remove_file(handled).map_err(|_| "Unable to restore guest decision")?;
            }
        }
    }
    fs::remove_file(path).map_err(|_| "Unable to finish guest import journal".into())
}

pub async fn inspect_guest_import_candidates(space: SpaceHandle) -> Result<Candidates, String> {
    tokio::task::spawn_blocking(move || {
        let current = session(&space)?;
        let _lease =
            runtime::acquire_current_session_lease(&current)?.ok_or(crate::spaces::STALE)?;
        inspect(&crate::skillhub_dir(), &current)
    })
    .await
    .map_err(|_| "Guest inspection interrupted")?
}

pub async fn reopen_guest_import(space: SpaceHandle) -> Result<Candidates, String> {
    tokio::task::spawn_blocking(move || {
        let current = session(&space)?;
        let _lease =
            runtime::acquire_current_session_lease(&current)?.ok_or(crate::spaces::STALE)?;
        let home = crate::skillhub_dir();
        let decision = handled_path(&current.storage_root(&home), current.user_id());
        match fs::remove_file(decision) {
            Ok(()) => (),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
            Err(_) => return Err("Unable to reopen guest import".into()),
        }
        crate::workspace::WorkspacePaths::new(&home, &current)?.update_meta(
            serde_json::json!({"guestImportHandledAt":null,"guestImportDecision":null})
                .as_object()
                .ok_or("Invalid guest decision")?
                .clone(),
        )?;
        inspect(&home, &current)
    })
    .await
    .map_err(|_| "Guest import was interrupted")?
}

pub async fn keep_guest_workspace(space: SpaceHandle) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let current = session(&space)?;
        let _lease =
            runtime::acquire_current_session_lease(&current)?.ok_or(crate::spaces::STALE)?;
        runtime::write_private_json(
            &handled_path(
                &current.storage_root(&crate::skillhub_dir()),
                current.user_id(),
            ),
            &serde_json::json!({"decision":"keep"}),
        )?;
        crate::workspace::WorkspacePaths::new(&crate::skillhub_dir(), &current)?.update_meta(
            serde_json::json!({"guestImportHandledAt":crate::workspace_migration::now()?,"guestImportDecision":"keep"}).as_object().ok_or("Invalid guest decision")?.clone(),
        )
    })
    .await
    .map_err(|_| "Guest decision interrupted")?
}

pub async fn import_guest_workspace_to_current_account(
    space: SpaceHandle,
    request: ImportRequest,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || import(&crate::skillhub_dir(), &session(&space)?, request))
        .await
        .map_err(|_| "Guest import interrupted")?
}

pub(crate) fn import(
    home: &Path,
    current: &RuntimeSession,
    request: ImportRequest,
) -> Result<(), String> {
    import_with_hook(home, current, request, || Ok(()))
}

pub(crate) fn import_with_hook(
    home: &Path,
    current: &RuntimeSession,
    request: ImportRequest,
    after_keys: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let paths = crate::workspace::WorkspacePaths::new(home, current)?;
    let root = paths.private_root();
    let guest = runtime::read_or_create_guest_user_id_at(&root)?;
    let guest_skills = crate::workspace::WorkspacePaths::guest_root(&root).join("skills");
    runtime::ensure_private_directory(&paths.skills())?;
    let _lease =
        runtime::acquire_current_session_lease_at(home, current)?.ok_or(crate::spaces::STALE)?;
    let candidates = inspect(home, current)?;
    if candidates.handled {
        return Ok(());
    }
    let mut selected = request.skill_ids;
    selected.sort();
    selected.dedup();
    if selected.iter().any(|id| {
        !candidates
            .skills
            .iter()
            .any(|candidate| candidate.id == *id)
    }) {
        return Err("Guest skills changed. Reopen import.".into());
    }
    let mut journal = Journal {
        transaction: uuid::Uuid::new_v4(),
        entries: Vec::new(),
        committed: false,
    };
    let backup = root
        .join("adoption-backups")
        .join(format!("guest-import-{}", journal.transaction));
    runtime::ensure_private_directory(&backup)?;
    let mut locks = Vec::new();
    for id in &selected {
        locks.push(
            crate::skill_lock::try_lock_skill_dir_at(home, id)?
                .ok_or("Guest skill is busy. Try again.")?,
        );
    }
    let mut key_locks = Vec::new();
    if request.merge_guest_keys {
        let mut users = [guest.as_str(), current.user_id()];
        users.sort();
        for user in users {
            key_locks.push(runtime::acquire_key_lock_at(&root, user)?);
        }
    }
    let result = (|| {
        for id in &selected {
            let target = format!(
                "{}-guest-copy-{}",
                id.chars().take(60).collect::<String>(),
                uuid::Uuid::new_v4()
            );
            let stage = backup.join("staged").join(&target);
            let source_digest = copy_tree(&guest_skills.join(id), &stage)?;
            let mut profile = crate::commands::library_read_profile_readonly(&stage)?;
            profile.scope = Some(crate::spaces::SidecarScope::for_session(current));
            profile.library_account_id = None;
            profile.library_entry_id = None;
            profile.id = Some(target.clone());
            profile.is_system = false;
            profile.name = Some(target.clone());
            profile.teams.clear();
            profile.team_ids.clear();
            profile.server_id = None;
            profile.server_owner_id = None;
            profile.acquired_by_user_id = None;
            profile.team_shared_from = None;
            profile.added_by_account_id = Some(current.user_id().into());
            profile.acquisition_source = Some(crate::AcquisitionSource::Local);
            profile.acquisition_version = None;
            profile.acquisition_package_sha256 = None;
            profile.catalog_origin = None;
            profile.source_version_id = None;
            profile.upstream = None;
            profile.copy_origin = None;
            profile.version_metadata = Default::default();
            // Local secret files stay with the recoverable guest original.
            // Key import is a separate opt-in encrypted transaction.
            for entry in walkdir::WalkDir::new(&stage).follow_links(false) {
                let entry = entry.map_err(|_| "Unable to inspect guest secret files")?;
                if entry.file_type().is_file()
                    && crate::commands::is_local_env_value_path(
                        entry
                            .path()
                            .strip_prefix(&stage)
                            .map_err(|_| "Invalid guest file")?,
                    )
                {
                    fs::remove_file(entry.path())
                        .map_err(|_| "Unable to keep guest secret files separate")?;
                }
            }
            crate::commands::library_write_profile(&stage, &profile)?;
            let verified = backup.join("verified").join(&target);
            let digest = copy_tree(&stage, &verified)?;
            let agents = if request.import_agent_enablement {
                crate::commands::guest_enabled_agents(home, &guest_skills, id)?
            } else {
                Vec::new()
            };
            journal.entries.push(Entry {
                source: id.clone(),
                target,
                digest,
                source_digest,
                agents,
            });
        }
        runtime::write_private_json(&journal_path(&root, current.user_id()), &journal)?;
        for entry in &journal.entries {
            crate::commands::rename_noreplace(
                &backup.join("verified").join(&entry.target),
                &paths.skills().join(&entry.target),
            )
            .map_err(|_| "Guest import destination changed")?;
            if !entry.agents.is_empty() {
                crate::commands::install_skill_blocking(
                    entry.target.clone(),
                    entry.agents.clone(),
                    None,
                    None,
                )?;
            }
        }
        if request.merge_guest_keys {
            let source = RuntimeSession::migration_identity(current.deployment().clone(), &guest);
            crate::unified_keys::migrate(&root, &root.join("envs"), &guest_skills, &source)?;
            crate::unified_keys::migrate(&root, &root.join("envs"), &paths.skills(), current)?;
            crate::unified_keys::import_guest_keys(&root, &guest, current.user_id(), &backup)?;
        }
        after_keys()?;
        // Recoverable originals are kept outside the guest's active library.
        for entry in &journal.entries {
            let source = guest_skills.join(&entry.source);
            if copy_tree(&source, &backup.join("source-check").join(&entry.source))?
                != entry.source_digest
            {
                return Err(
                    "Guest source changed during import. Original files have been preserved."
                        .into(),
                );
            }
            let archived = backup.join("sources").join(&entry.source);
            runtime::ensure_private_directory(archived.parent().ok_or("Invalid backup path")?)?;
            crate::commands::rename_noreplace(&source, &archived)
                .map_err(|_| "Import saved; guest source cleanup needs recovery")?;
        }
        runtime::write_private_json(
            &handled_path(&root, current.user_id()),
            &serde_json::json!({"decision":"import", "backupId": journal.transaction}),
        )?;
        // Set the in-memory flag only after its durable write succeeded.
        let committed = Journal {
            transaction: journal.transaction,
            entries: std::mem::take(&mut journal.entries),
            committed: true,
        };
        let write =
            runtime::write_private_json(&journal_path(&root, current.user_id()), &committed);
        journal.entries = committed.entries;
        write?;
        journal.committed = true;
        Ok(())
    })();
    drop(key_locks);
    if result.is_err() && !journal.committed {
        recover(home, current)?;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> (std::path::PathBuf, RuntimeSession, String) {
        let home =
            std::env::temp_dir().join(format!("skillhub-guest-import-{}", uuid::Uuid::new_v4()));
        runtime::ensure_private_directory(&home).unwrap();
        let guest = runtime::read_or_create_guest_user_id_at(&home).unwrap();
        let current = runtime::new_space_session_at(
            &home,
            crate::spaces::Deployment::Official,
            Some(("fixture-auth", &uuid::Uuid::new_v4().to_string())),
            0,
        )
        .unwrap();
        runtime::write_space_session_at(&home, &current).unwrap();
        (home, current, guest)
    }
    fn skill(home: &Path, id: &str, user: &str, body: &str) {
        let root = crate::workspace::WorkspacePaths::identity_root(home, user)
            .join("skills")
            .join(id);
        runtime::ensure_private_directory(&root).unwrap();
        fs::write(root.join("SKILL.md"), body).unwrap();
        let profile = crate::SkillHubProfile {
            id: Some("11111111-1111-4111-8111-111111111111".into()),
            name: Some("same-name".into()),
            scope: Some(crate::spaces::SidecarScope {
                space_id: "official".into(),
                runtime_user_id: user.into(),
            }),
            ..Default::default()
        };
        crate::commands::library_write_profile(&root, &profile).unwrap();
    }

    #[test]
    fn key_commit_followed_by_failure_rolls_back_keys_skills_and_sources() {
        let (home, current, guest) = fixture();
        skill(&home, "guest", &guest, "# Guest\n");
        crate::key_vault::set_vault_key_at(&home, &guest, "NEW_KEY", "fixture-guest", None, 1)
            .unwrap();
        crate::key_vault::set_vault_key_at(
            &home,
            current.user_id(),
            "OLD_KEY",
            "fixture-old",
            None,
            1,
        )
        .unwrap();
        let result = import_with_hook(
            &home,
            &current,
            ImportRequest {
                skill_ids: vec!["guest".into()],
                import_agent_enablement: false,
                merge_guest_keys: true,
            },
            || Err("injected journal failure".into()),
        );
        assert!(result.is_err());
        assert!(home.join("guest/skills/guest/SKILL.md").is_file());
        assert_eq!(fs::read_dir(home.join("guest/skills")).unwrap().count(), 1);
        assert!(
            crate::unified_keys::resolve_at(&home, current.user_id(), "NEW_KEY", None).is_err()
        );
        assert!(crate::unified_keys::resolve_at(&home, current.user_id(), "OLD_KEY", None).is_ok());
        assert!(!handled_path(&home, current.user_id()).exists());
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn keys_only_import_is_explicit_and_preserves_target_names_and_permissions() {
        let (home, current, guest) = fixture();
        crate::key_vault::set_vault_key_at(&home, &guest, "NEW_KEY", "fixture-new", None, 1)
            .unwrap();
        crate::key_vault::set_vault_key_at(&home, &guest, "OLD_KEY", "fixture-guest-old", None, 1)
            .unwrap();
        crate::key_vault::set_vault_key_at(
            &home,
            current.user_id(),
            "OLD_KEY",
            "fixture-account-old",
            None,
            1,
        )
        .unwrap();
        import(
            &home,
            &current,
            ImportRequest {
                skill_ids: vec![],
                import_agent_enablement: false,
                merge_guest_keys: true,
            },
        )
        .unwrap();
        assert!(crate::unified_keys::resolve_at(&home, current.user_id(), "NEW_KEY", None).is_ok());
        assert!(crate::unified_keys::resolve_at(&home, current.user_id(), "OLD_KEY", None).is_ok());
        assert!(inspect(&home, &current).unwrap().handled);
        fs::remove_dir_all(home).unwrap();
    }
    #[test]
    fn import_is_explicit_keeps_conflicting_asset_and_source_backup_and_is_idempotent() {
        let (home, current, guest) = fixture();
        skill(&home, "guest", &guest, "# Guest\n");
        skill(&home, "owned", current.user_id(), "# Existing\n");
        fs::write(
            home.join("guest/skills/guest/.env"),
            "DO_NOT_IMPORT=fixture-only\n",
        )
        .unwrap();
        let before = inspect(&home, &current).unwrap();
        assert_eq!(before.skills.len(), 1);
        assert!(
            home.join("guest/skills/guest").exists(),
            "inspection never imports"
        );
        let request = || ImportRequest {
            skill_ids: vec!["guest".into()],
            import_agent_enablement: false,
            merge_guest_keys: false,
        };
        import(&home, &current, request()).unwrap();
        import(&home, &current, request()).unwrap();
        assert_eq!(
            fs::read_to_string(
                crate::workspace::WorkspacePaths::new(&home, &current)
                    .unwrap()
                    .skills()
                    .join("owned/SKILL.md")
            )
            .unwrap(),
            "# Existing\n"
        );
        let copies = fs::read_dir(
            crate::workspace::WorkspacePaths::new(&home, &current)
                .unwrap()
                .skills(),
        )
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().contains("guest-copy"))
        .collect::<Vec<_>>();
        assert_eq!(copies.len(), 1);
        assert_eq!(
            fs::read_to_string(copies[0].path().join("SKILL.md")).unwrap(),
            "# Guest\n"
        );
        assert!(!copies[0].path().join(".env").exists());
        assert!(
            crate::commands::library_read_profile_readonly(&copies[0].path())
                .unwrap()
                .library_entry_id
                .is_none()
        );
        assert!(walkdir::WalkDir::new(home.join("adoption-backups"))
            .into_iter()
            .flatten()
            .any(|e| e.path().ends_with("sources/guest/.env")));
        assert!(!crate::unified_keys::exists(&home, current.user_id()).unwrap());
        fs::remove_dir_all(home).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn unverified_link_fails_without_mutating_guest_or_current_asset() {
        let (home, current, guest) = fixture();
        skill(&home, "guest", &guest, "# Guest\n");
        std::os::unix::fs::symlink("/etc", home.join("guest/skills/guest/external")).unwrap();
        assert!(import(
            &home,
            &current,
            ImportRequest {
                skill_ids: vec!["guest".into()],
                import_agent_enablement: false,
                merge_guest_keys: false
            }
        )
        .is_err());
        assert_eq!(
            fs::read_to_string(home.join("guest/skills/guest/SKILL.md")).unwrap(),
            "# Guest\n"
        );
        assert_eq!(fs::read_dir(home.join("guest/skills")).unwrap().count(), 1);
        fs::remove_dir_all(home).unwrap();
    }
}
