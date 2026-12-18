use crate::{
    commands, runtime_env::RuntimeSession, workspace::WorkspacePaths, AcquisitionSource,
    SkillHubProfile,
};
use std::{
    fs,
    path::{Path, PathBuf},
};
use uuid::Uuid;

fn source(
    home: &Path,
    session: &RuntimeSession,
    skill_id: &str,
) -> Result<(PathBuf, SkillHubProfile), String> {
    commands::validate_skill_id(skill_id)?;
    let root = WorkspacePaths::new(home, session)?.skills().join(skill_id);
    WorkspacePaths::validate_components(home, &root)?;
    for name in ["SKILL.md", ".skillhub.json"] {
        if !fs::symlink_metadata(root.join(name)).is_ok_and(|file| file.file_type().is_file()) {
            return Err("无法核对本机 Skill 身份".into());
        }
    }
    let mut profile = commands::library_read_profile_readonly(&root)?;
    if profile.scope.is_none()
        && crate::library_sync::legacy_owner_evidence(home, skill_id, &profile, session)
    {
        profile.scope = Some(crate::spaces::SidecarScope::for_session(session));
    }
    crate::spaces::require_profile(&profile, session)?;
    if profile.is_system
        || profile.catalog_origin.is_some()
        || profile.team_shared_from.is_some()
        || commands::library_acquisition_source(&profile) != AcquisitionSource::Local
        || profile
            .library_account_id
            .as_deref()
            .is_some_and(|id| id != session.user_id())
        || profile
            .added_by_account_id
            .as_deref()
            .is_some_and(|id| id != session.user_id())
    {
        return Err("无法核对本机 Skill 归属".into());
    }
    Ok((root, profile))
}

pub(crate) fn unique(root: &Path, id: Uuid) -> Result<bool, String> {
    let parent = root.parent().ok_or("本机 Skill 路径无效")?;
    for entry in fs::read_dir(parent).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        if entry.path() == root
            || entry.file_name().to_string_lossy().starts_with('.')
            || !entry.file_type().map_err(|e| e.to_string())?.is_dir()
            || WorkspacePaths::validate_components(parent, &entry.path()).is_err()
        {
            continue;
        }
        let sidecar = entry.path().join(".skillhub.json");
        if fs::symlink_metadata(&sidecar).is_ok_and(|file| file.file_type().is_file())
            && commands::library_read_profile_readonly(&entry.path())
                .ok()
                .and_then(|profile| profile.avatar_local_id)
                .and_then(|value| Uuid::parse_str(&value).ok())
                == Some(id)
        {
            return Ok(false);
        }
    }
    Ok(true)
}

pub(crate) fn ensure(
    home: &Path,
    session: &RuntimeSession,
    skill_id: &str,
    expected: Option<Uuid>,
) -> Result<Uuid, String> {
    let _lease = crate::runtime_env::acquire_current_session_lease_at(home, session)?
        .ok_or(crate::spaces::STALE)?;
    let (root, profile) = source(home, session, skill_id)?;
    require_expected(&profile, expected)?;
    if let Some(id) = independent_id(&profile) {
        if unique(&root, id)? {
            return Ok(id);
        }
    }
    let paths = WorkspacePaths::new(home, session)?;
    let _lock = crate::skill_lock::lock_skill_dir_at(&paths.private_root(), skill_id)?;
    let (root, mut profile) = source(home, session, skill_id)?;
    require_expected(&profile, expected)?;
    if let Some(id) = independent_id(&profile) {
        if unique(&root, id)? {
            return Ok(id);
        }
    }
    let id = Uuid::new_v4();
    profile.avatar_local_id = Some(id.to_string());
    profile.avatar_local_proof = None;
    commands::library_write_profile(&root, &profile)?;
    Ok(id)
}

fn require_expected(profile: &SkillHubProfile, expected: Option<Uuid>) -> Result<(), String> {
    if expected.is_some()
        && profile
            .avatar_local_id
            .as_deref()
            .and_then(|id| Uuid::parse_str(id).ok())
            != expected
    {
        return Err("头像本机标识已经变更，请重新打开 Skill".into());
    }
    Ok(())
}

#[derive(Debug, Clone, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalProof {
    id: Uuid,
    original: String,
    directory: String,
}

fn lineage(profile: &SkillHubProfile, id: Uuid, physical: String) -> String {
    profile
        .avatar_local_proof
        .as_ref()
        .filter(|proof| proof.id == id && proof.directory == physical)
        .map(|proof| proof.original.clone())
        .unwrap_or(physical)
}

/// Only the guarded native sync replacement can move the draft's directory
/// identity forward. Copying its sidecar does not copy the filesystem identity.
pub(crate) fn carry_proof(
    source: &Path,
    stage: &Path,
    next: &mut SkillHubProfile,
) -> Result<(), String> {
    next.avatar_local_proof = None;
    let Some(id) = independent_id(next) else {
        return Ok(());
    };
    if commands::library_acquisition_source(next) != AcquisitionSource::Local
        || next.catalog_origin.is_some()
    {
        return Ok(());
    }
    let old = commands::library_read_profile_readonly(source)?;
    if independent_id(&old) != Some(id)
        || commands::library_acquisition_source(&old) != AcquisitionSource::Local
        || old.catalog_origin.is_some()
    {
        return Ok(());
    }
    if old
        .scope
        .as_ref()
        .zip(next.scope.as_ref())
        .is_none_or(|(left, right)| {
            left.space_id != right.space_id || left.runtime_user_id != right.runtime_user_id
        })
    {
        return Ok(());
    }
    next.avatar_local_proof = Some(LocalProof {
        id,
        original: lineage(&old, id, physical_identity(source)?),
        directory: physical_identity(stage)?,
    });
    Ok(())
}

pub(crate) fn independent_id(profile: &SkillHubProfile) -> Option<Uuid> {
    let id = Uuid::parse_str(profile.avatar_local_id.as_deref()?).ok()?;
    let is_alias = [profile.id.as_deref(), profile.library_entry_id.as_deref()]
        .into_iter()
        .flatten()
        .any(|value| Uuid::parse_str(value).ok() == Some(id));
    (!is_alias).then_some(id)
}

pub(crate) fn proof(
    home: &Path,
    session: &RuntimeSession,
    skill_id: &str,
    id: Uuid,
    require_unique: bool,
) -> Result<(String, SkillHubProfile), String> {
    let (root, profile) = source(home, session, skill_id)?;
    if independent_id(&profile) != Some(id) || (require_unique && !unique(&root, id)?) {
        return Err("头像本机标识重复或已经变更".into());
    }
    let identity = lineage(&profile, id, physical_identity(&root)?);
    Ok((identity, profile))
}

fn physical_identity(root: &Path) -> Result<String, String> {
    let metadata = fs::symlink_metadata(root).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    let identity = {
        use std::os::unix::fs::MetadataExt;
        (metadata.dev(), metadata.ino())
    };
    #[cfg(windows)]
    let identity = {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS;
        let directory = fs::OpenOptions::new()
            .read(true)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(root)
            .map_err(|e| e.to_string())?;
        let (volume, index, _) =
            crate::platform_fs::handle_identity(&directory).map_err(|e| e.to_string())?;
        (u64::from(volume), index)
    };
    let created = metadata
        .created()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok());
    Ok(format!("{identity:?}:{created:?}"))
}
