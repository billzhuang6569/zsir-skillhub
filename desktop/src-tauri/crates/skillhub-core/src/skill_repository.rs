use std::ops::Deref;
use std::path::Path;

use git2::{Error, Repository};

/// Keeps any Windows path mapping alive until after libgit2 frees the repo.
pub(crate) struct SkillRepository {
    repository: Repository,
    #[cfg(windows)]
    _alias: Option<WindowsAlias>,
}

impl SkillRepository {
    pub(crate) fn open(root: impl AsRef<Path>) -> Result<Self, Error> {
        Self::at(root.as_ref(), false)
    }

    pub(crate) fn init(root: impl AsRef<Path>) -> Result<Self, Error> {
        Self::at(root.as_ref(), true)
    }

    fn at(root: &Path, initialize: bool) -> Result<Self, Error> {
        let load = |path: &Path| {
            if initialize {
                Repository::init(path)
            } else {
                Repository::open(path)
            }
        };
        #[cfg(windows)]
        {
            let absolute = std::path::absolute(root).map_err(path_error)?;
            if needs_alias(&absolute) {
                match std::fs::symlink_metadata(absolute.join(".git")) {
                    Ok(metadata) => {
                        use std::os::windows::fs::MetadataExt;
                        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
                        if !metadata.is_dir()
                            || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
                        {
                            return Err(Error::from_str(
                                "Expected an in-place Skill .git directory",
                            ));
                        }
                        match std::fs::symlink_metadata(absolute.join(".git").join("commondir")) {
                            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                            Err(error) => return Err(path_error(error)),
                            Ok(_) => {
                                return Err(Error::from_str("Expected local Skill Git history"))
                            }
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        if !initialize {
                            return load(root).map(|repository| Self {
                                repository,
                                _alias: None,
                            });
                        }
                        std::fs::create_dir_all(&absolute).map_err(path_error)?;
                    }
                    Err(error) => return Err(path_error(error)),
                }
                let alias = WindowsAlias::new(&absolute)?;
                let repository = if initialize {
                    // The actual worktree already exists. libgit2's mkdir
                    // verification treats a junction itself as a non-directory.
                    Repository::init_opts(
                        &alias.path,
                        git2::RepositoryInitOptions::new()
                            .mkdir(false)
                            .mkpath(false),
                    )?
                } else {
                    load(&alias.path)?
                };
                let workdir = repository.workdir().ok_or_else(|| {
                    Error::from_str("Skill Git repository has no working directory")
                })?;
                if std::fs::canonicalize(workdir).map_err(path_error)?
                    != std::fs::canonicalize(&absolute).map_err(path_error)?
                {
                    return Err(Error::from_str(
                        "Skill Git repository points to a different working directory",
                    ));
                }
                return Ok(Self {
                    repository,
                    _alias: Some(alias),
                });
            }
        }
        Ok(Self {
            repository: load(root)?,
            #[cfg(windows)]
            _alias: None,
        })
    }
}

impl Deref for SkillRepository {
    type Target = Repository;

    fn deref(&self) -> &Repository {
        &self.repository
    }
}

#[cfg(windows)]
fn needs_alias(root: &Path) -> bool {
    use std::os::windows::ffi::OsStrExt;

    // libgit2 1.9 reserves room for "objects/pack/pack-<40hex>.pack.lock"
    // after "<root>/.git/". Its Windows MAX_PATH check is unconditional.
    root.as_os_str().encode_wide().count() + 6 + 68 > 260
}

#[cfg(windows)]
fn path_error(error: std::io::Error) -> Error {
    Error::from_str(&error.to_string())
}

#[cfg(windows)]
struct WindowsAlias {
    directory: std::path::PathBuf,
    path: std::path::PathBuf,
}

#[cfg(windows)]
impl WindowsAlias {
    fn new(root: &Path) -> Result<Self, Error> {
        // Use the Windows known folder for the active profile. An isolated
        // profile must provide its own Local AppData. Never fall back to TEMP.
        let local =
            dirs::data_local_dir().ok_or_else(|| Error::from_str("Local AppData not found"))?;
        let directory = local.join(format!("shg-{}", uuid::Uuid::new_v4().simple()));
        let path = directory.join("r");
        if needs_alias(&path) {
            return Err(Error::from_str(
                "Local AppData path is too long for Skill Git access",
            ));
        }
        std::fs::create_dir(&directory).map_err(path_error)?;
        let alias = Self { directory, path };
        crate::platform_fs::set_private_acl(&alias.directory)
            .map_err(|error| Error::from_str(&error))?;
        let target = std::fs::canonicalize(root).map_err(path_error)?;
        junction::create(&target, &alias.path).map_err(path_error)?;
        if std::fs::canonicalize(&alias.path).map_err(path_error)? != target {
            return Err(Error::from_str(
                "Skill Git path does not resolve to its repository",
            ));
        }
        Ok(alias)
    }
}

#[cfg(windows)]
impl Drop for WindowsAlias {
    fn drop(&mut self) {
        // RemoveDirectoryW removes the junction entry itself. Never use
        // recursive deletion on either of these paths.
        let _ = std::fs::remove_dir(&self.path);
        let _ = std::fs::remove_dir(&self.directory);
    }
}
