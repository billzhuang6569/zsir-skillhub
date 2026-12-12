//! Fail closed: an unscoped sidecar is evidence to preserve, never a new owner.
use crate::{runtime_env::RuntimeSession, SkillHubProfile};
use std::path::Path;

pub const UNKNOWN: &str =
    "OWNERSHIP_REQUIRED: This skill has no verified owner in the current workspace.";

pub fn with_legacy_scope(root: &Path, mut profile: SkillHubProfile) -> SkillHubProfile {
    if profile.scope.is_none() {
        if let (Some(managed), Some(id)) = (
            root.parent(),
            root.file_name().and_then(|name| name.to_str()),
        ) {
            if managed.file_name().is_some_and(|name| name == "skills") {
                if let Some(home) = crate::workspace::WorkspacePaths::channel_for_skills(managed) {
                    // This is a read-only view used while the switch coordinator
                    // may already own the exclusive lease. Mutation callers take
                    // their own lease and recheck ownership before writing.
                    if let Ok(session) = crate::runtime_env::read_session_for_recovery_at(&home) {
                        if !session.is_sync_pending()
                            && crate::library_sync::legacy_owner_evidence(
                                &home, id, &profile, &session,
                            )
                        {
                            profile.scope =
                                Some(crate::spaces::SidecarScope::for_session(&session));
                        }
                    }
                }
            }
        }
    }
    profile
}

pub fn require_profile(profile: &SkillHubProfile, session: &RuntimeSession) -> Result<(), String> {
    if !session.is_sync_pending() && crate::spaces::profile_matches(profile, session) {
        Ok(())
    } else {
        Err(UNKNOWN.into())
    }
}

pub fn require_at(
    home: &Path,
    managed: &Path,
    id: &str,
) -> Result<Option<crate::runtime_env::CurrentSessionLease>, String> {
    crate::commands::validate_skill_id_for_lock(id)?;
    let root = managed.join(id);
    let meta = std::fs::symlink_metadata(&root).map_err(|_| UNKNOWN)?;
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return Err(UNKNOWN.into());
    }
    if id == crate::system_skill::SYSTEM_MANAGER_ID
        && managed == crate::workspace::WorkspacePaths::system_skills(home)
        && crate::commands::system_manager_files_are_current_at(managed)
    {
        return Ok(None);
    }
    let session = crate::runtime_env::runtime_session_snapshot_at(home)?;
    let paths = crate::workspace::WorkspacePaths::new(home, &session)?;
    if paths.skills() != managed {
        return Err(UNKNOWN.into());
    }
    let mut profile = crate::commands::library_read_profile_readonly(&root)?;
    if profile.scope.is_none()
        && crate::library_sync::legacy_owner_evidence(home, id, &profile, &session)
    {
        profile.scope = Some(crate::spaces::SidecarScope::for_session(&session));
    }
    if profile.is_system {
        return Err(UNKNOWN.into());
    }
    require_profile(&profile, paths.session)?;
    crate::runtime_env::acquire_current_session_lease_at(home, &session)?
        .ok_or_else(|| UNKNOWN.to_string())
        .map(Some)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn legacy_index_requires_matching_directory_account_entry_and_valid_json() {
        let home =
            std::env::temp_dir().join(format!("skillhub-ownership-{}", uuid::Uuid::new_v4()));
        let user = uuid::Uuid::new_v4().to_string();
        crate::runtime_env::test_sessions::sign_in(&home, &user);
        let session = crate::runtime_env::runtime_session_snapshot_at(&home).unwrap();
        let root = home.join("skills/demo");
        crate::runtime_env::ensure_private_directory(&root).unwrap();
        let profile = SkillHubProfile {
            id: Some("demo".into()),
            library_account_id: Some(user.clone()),
            library_entry_id: Some("entry".into()),
            ..Default::default()
        };
        crate::runtime_env::write_private_json(
            &root.join(".skillhub.json"),
            &crate::SkillHubJson {
                version: "1".into(),
                skillhub: Some(profile.clone()),
            },
        )
        .unwrap();
        let path = home.join("library-sync").join(&user).join("index.json");
        let index = serde_json::json!({"version":2,"userId":user,"entries":{"entry":{"skillId":"demo","revision":1,"cardSha256":"fixture","baseline":{"contentHash":"fixture","executablePaths":[],"profile": {"name":"demo", "displayName":"demo", "description":null,"category":null,"labels":[],"triggerScenarios":[],"compatibleAgents":[],"envDependencies":[]}}}}});
        crate::runtime_env::write_private_json(&path, &index).unwrap();
        assert!(crate::library_sync::legacy_owner_evidence(
            &home, "demo", &profile, &session
        ));
        crate::workspace_migration::migrate_at(&home, &home.join("test-home"), &session).unwrap();
        let managed = crate::workspace::WorkspacePaths::new(&home, &session)
            .unwrap()
            .skills();
        assert!(require_at(&home, &managed, "demo").is_ok());
        for (field, value) in [
            (
                "userId",
                serde_json::json!(uuid::Uuid::new_v4().to_string()),
            ),
            ("version", serde_json::json!(99)),
        ] {
            let mut bad = index.clone();
            bad[field] = value;
            crate::runtime_env::write_private_json(&path, &bad).unwrap();
            assert!(require_at(&home, &managed, "demo").is_err());
        }
        let mut bad = index.clone();
        bad["entries"]["entry"]["skillId"] = "other".into();
        crate::runtime_env::write_private_json(&path, &bad).unwrap();
        assert!(require_at(&home, &managed, "demo").is_err());
        crate::commands::write_private_file(&path, "{broken").unwrap();
        assert!(require_at(&home, &managed, "demo").is_err());
        std::fs::remove_dir_all(home).unwrap();
    }
    #[test]
    fn first_login_never_owns_unknown_or_another_users_assets() {
        let a = RuntimeSession::migration_identity(
            crate::spaces::Deployment::Official,
            &uuid::Uuid::new_v4().to_string(),
        );
        let b = RuntimeSession::migration_identity(
            crate::spaces::Deployment::Official,
            &uuid::Uuid::new_v4().to_string(),
        );
        let mut unknown = SkillHubProfile::default();
        for session in [&a, &b, &a] {
            assert!(require_profile(&unknown, session).is_err());
        }
        unknown.is_system = true;
        assert!(
            require_profile(&unknown, &a).is_err(),
            "untrusted system flag grants nothing"
        );
        unknown.is_system = false;
        unknown.scope = Some(crate::spaces::SidecarScope::for_session(&a));
        assert!(require_profile(&unknown, &a).is_ok());
        assert!(require_profile(&unknown, &b).is_err());
        unknown.library_account_id = Some(b.user_id().into());
        assert!(
            require_profile(&unknown, &a).is_err(),
            "conflicting owner evidence fails closed"
        );
    }
}
