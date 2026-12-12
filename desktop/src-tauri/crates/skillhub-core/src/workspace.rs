//! Space × account physical storage. Secrets and sync indexes keep their existing roots.
use crate::runtime_env::RuntimeSession;
use std::path::{Path, PathBuf};

pub struct WorkspacePaths<'a> {
    pub session: &'a RuntimeSession,
    pub home: &'a Path,
}

impl<'a> WorkspacePaths<'a> {
    pub fn for_recovery(home: &'a Path, session: &'a RuntimeSession) -> Result<Self, String> {
        crate::runtime_env::validate_user_id(session.user_id())?;
        let paths = Self { session, home };
        for target in [
            paths.root(),
            paths.skills(),
            paths.projections(),
            paths.trash(),
        ] {
            Self::validate_components(home, &target)?;
        }
        Ok(paths)
    }

    pub fn validate_components(home: &Path, target: &Path) -> Result<(), String> {
        let mut path = home.to_path_buf();
        let relative = target
            .strip_prefix(home)
            .map_err(|_| "Workspace escaped its channel")?;
        for component in std::iter::once(None).chain(relative.components().map(Some)) {
            if let Some(component) = component {
                if !matches!(component, std::path::Component::Normal(_)) {
                    return Err("Invalid workspace component".into());
                }
                path.push(component);
            }
            match std::fs::symlink_metadata(&path) {
                Ok(metadata) => {
                    #[cfg(windows)]
                    let linked = {
                        use std::os::windows::fs::MetadataExt;
                        metadata.file_attributes() & 0x400 != 0
                    };
                    #[cfg(not(windows))]
                    let linked = metadata.file_type().is_symlink();
                    if linked || !metadata.is_dir() {
                        return Err("Workspace contains a linked or invalid directory".into());
                    }
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => break,
                Err(_) => return Err("Workspace directory is unreadable".into()),
            }
        }
        Ok(())
    }
    pub fn new(home: &'a Path, session: &'a RuntimeSession) -> Result<Self, String> {
        if session.is_sync_pending() {
            return Err(crate::spaces::STALE.into());
        }
        Self::for_recovery(home, session)
    }

    pub fn skills(&self) -> PathBuf {
        self.root().join("skills")
    }

    pub fn root(&self) -> PathBuf {
        let root = self.private_root();
        Self::identity_root(&root, self.session.user_id())
    }

    pub fn identity_root(storage_root: &Path, user: &str) -> PathBuf {
        if crate::runtime_env::validate_user_id(user).is_err() {
            return storage_root.join("runtime/unavailable-workspace");
        }
        if crate::runtime_env::guest_identity_matches_at(storage_root, user) {
            Self::guest_root(storage_root)
        } else {
            storage_root.join("accounts").join(user)
        }
    }

    pub fn guest_root(storage_root: &Path) -> PathBuf {
        storage_root.join("guest")
    }

    /// Only legacy recovery and the incremental migrator may read this pool.
    pub fn legacy_skills(home: &Path) -> PathBuf {
        home.join("skills")
    }
    pub fn trash_in(workspace: &Path) -> PathBuf {
        workspace.join("trash")
    }
    pub fn projections_in(workspace: &Path) -> PathBuf {
        workspace.join("projections")
    }
    pub fn update_meta(
        &self,
        fields: serde_json::Map<String, serde_json::Value>,
    ) -> Result<(), String> {
        let path = self.root().join("meta.json");
        let mut meta: serde_json::Map<String, serde_json::Value> = if path.exists() {
            crate::runtime_env::read_private_json(&path)?
        } else {
            serde_json::Map::new()
        };
        meta.extend(fields);
        crate::runtime_env::write_private_json(&path, &meta)
    }
    pub fn projection_storage_root(home: &Path, managed: &Path) -> PathBuf {
        if managed == Self::system_skills(home) {
            managed.to_path_buf()
        } else {
            managed.parent().unwrap_or(home).to_path_buf()
        }
    }

    pub fn channel_for_skills(managed: &Path) -> Option<PathBuf> {
        if managed.file_name()? != "skills" {
            return Some(managed.parent()?.to_path_buf());
        }
        let parent = managed.parent()?;
        let storage = if parent.file_name()? == "guest" {
            parent.parent()?
        } else if parent.parent()?.file_name()? == "accounts" {
            crate::runtime_env::validate_user_id(parent.file_name()?.to_str()?).ok()?;
            parent.parent()?.parent()?
        } else {
            parent
        };
        if storage
            .parent()
            .and_then(Path::file_name)
            .is_some_and(|name| name == "spaces")
        {
            Some(storage.parent()?.parent()?.to_path_buf())
        } else {
            Some(storage.to_path_buf())
        }
    }

    pub fn projections(&self) -> PathBuf {
        self.root().join("projections")
    }

    pub fn trash(&self) -> PathBuf {
        self.root().join("trash")
    }

    pub fn deployments(&self) -> PathBuf {
        self.root().join("deployments.json")
    }

    pub fn system_skills(home: &Path) -> PathBuf {
        home.join("system-skills")
    }

    /// Callers already hold their session lease. Never recursively lock here.
    pub fn current_root(home: &Path) -> Result<PathBuf, String> {
        if std::fs::symlink_metadata(home.join("runtime/session.json"))
            .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
        {
            return Ok(Self::guest_root(home));
        }
        let session = crate::runtime_env::read_session_for_recovery_at(home)?;
        Ok(WorkspacePaths::new(home, &session)?.root())
    }

    pub fn current_skills(home: &Path) -> PathBuf {
        Self::current_root(home)
            .unwrap_or_else(|_| home.join("runtime/unavailable-workspace"))
            .join("skills")
    }

    pub fn current_trash(home: &Path) -> PathBuf {
        if let Ok(session) = crate::runtime_env::read_session_for_recovery_at(home) {
            if let Ok(paths) = WorkspacePaths::new(home, &session) {
                return paths.trash();
            }
        }
        Self::current_skills(home)
            .parent()
            .unwrap_or(home)
            .join("trash")
    }

    pub fn private_root(&self) -> PathBuf {
        self.session.storage_root(self.home)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accounts_and_spaces_are_disjoint_and_shared_state_keeps_its_root() {
        let home = std::env::temp_dir().join(format!("workspace-{}", uuid::Uuid::new_v4()));
        let a = RuntimeSession::migration_identity(
            crate::spaces::Deployment::Official,
            &uuid::Uuid::new_v4().to_string(),
        );
        let b = RuntimeSession::migration_identity(
            crate::spaces::Deployment::Official,
            &uuid::Uuid::new_v4().to_string(),
        );
        let local =
            RuntimeSession::migration_identity(crate::spaces::Deployment::Local, a.user_id());
        let pa = WorkspacePaths::new(&home, &a).unwrap();
        let pb = WorkspacePaths::new(&home, &b).unwrap();
        let pl = WorkspacePaths::new(&home, &local).unwrap();
        assert_ne!(pa.skills(), pb.skills());
        assert_ne!(pa.skills(), pl.skills());
        assert_eq!(pa.private_root(), home);
        assert_eq!(pa.trash().parent(), Some(pa.root().as_path()));
        assert_eq!(pa.projections().parent(), Some(pa.root().as_path()));
        assert_eq!(pa.deployments(), pa.root().join("deployments.json"));
        assert!(!WorkspacePaths::system_skills(&home).starts_with(pa.root()));
        assert!(!WorkspacePaths::guest_root(&home).starts_with(pa.root()));
    }
}
