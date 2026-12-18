//! Restore may change tracked content only. Preserve the actual worktree rather
//! than using a Git tree as a substitute for ignored files or index flags.
use crate::profile_storage::{
    identity, path_key, private_alias_set, same_node, FileId, PrivateAliases,
};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

fn is_link(path: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if junction::exists(path).unwrap_or(false)
            || fs::symlink_metadata(path).is_ok_and(|meta| {
                meta.file_attributes()
                    & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
                    != 0
            })
        {
            return true;
        }
    }
    fs::symlink_metadata(path).is_ok_and(|meta| meta.file_type().is_symlink())
}

fn git_path(path: &str) -> String {
    path.replace('\\', "/")
}

fn private(aliases: &PrivateAliases, path: &Path) -> bool {
    crate::profile_storage::is_reserved_path(aliases, path)
}

fn files(aliases: &PrivateAliases, tree: &git2::Tree<'_>) -> Result<BTreeSet<String>, String> {
    let mut paths = BTreeSet::new();
    tree.walk(git2::TreeWalkMode::PreOrder, |parent, entry| {
        let Ok(name) = entry.name() else {
            return git2::TreeWalkResult::Abort;
        };
        let relative = format!("{parent}{name}");
        if private(aliases, Path::new(&relative)) || super::is_generated_path(Path::new(&relative))
        {
            return git2::TreeWalkResult::Skip;
        }
        if entry.kind() != Some(git2::ObjectType::Tree) {
            paths.insert(relative);
        }
        git2::TreeWalkResult::Ok
    })
    .map_err(|error| error.to_string())?;
    Ok(paths)
}

pub(crate) fn validate_conflicts(
    root: &Path,
    repo: &git2::Repository,
    target: &git2::Tree<'_>,
) -> Result<(), String> {
    let mut index = repo.index().map_err(|error| error.to_string())?;
    let original = repo
        .find_tree(index.write_tree().map_err(|error| error.to_string())?)
        .map_err(|error| error.to_string())?;
    let aliases = private_alias_set(root)?;
    let tracked = files(&aliases, &original)?;
    let mut affected = files(&aliases, target)?;
    affected.extend(tracked.iter().cloned());
    let mut spellings: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for item in walkdir::WalkDir::new(root)
        .min_depth(1)
        .follow_links(false)
        .into_iter()
        .filter_entry(|item| {
            item.path()
                .strip_prefix(root)
                .is_ok_and(|path| !private(&aliases, path))
        })
    {
        let item = item.map_err(|error| error.to_string())?;
        let path = item
            .path()
            .strip_prefix(root)
            .map_err(|error| error.to_string())?;
        let relative = git_path(path.to_str().ok_or("无法安全检查非 UTF-8 工作区路径")?);
        spellings
            .entry(path_key(&relative))
            .or_default()
            .push(relative.clone());
        if tracked.contains(&relative) && item.file_type().is_file() {
            continue;
        }
        // A spelling drift cannot be safely attributed by Git's byte names.
        // Refuse before checkout, rather than guessing during rollback.
        let equivalent = |left: &str, right: &str| {
            path_key(left) == path_key(right) || same_node(&root.join(left), &root.join(right))
        };
        if item.file_type().is_file() && tracked.iter().any(|name| equivalent(name, &relative)) {
            return Err(format!(
                "受控路径与磁盘拼写不一致，请先保存改名: {}",
                path.display()
            ));
        }
        let controlled_directory = item.file_type().is_dir()
            && !is_link(item.path())
            && tracked
                .iter()
                .any(|name| name.starts_with(&format!("{relative}/")))
            && walkdir::WalkDir::new(item.path())
                .min_depth(1)
                .follow_links(false)
                .into_iter()
                .all(|child| {
                    child.is_ok_and(|child| {
                        let Ok(name) = child.path().strip_prefix(root) else {
                            return false;
                        };
                        let Some(name) = name.to_str() else {
                            return false;
                        };
                        let name = git_path(name);
                        !is_link(child.path())
                            && if child.file_type().is_dir() {
                                tracked
                                    .iter()
                                    .any(|tracked| tracked.starts_with(&format!("{name}/")))
                            } else {
                                child.file_type().is_file() && tracked.contains(&name)
                            }
                    })
                });
        if controlled_directory {
            continue;
        }
        let relative_key = path_key(&relative);
        let conflict = affected.iter().any(|controlled| {
            let key = path_key(controlled);
            equivalent(controlled, &relative)
                || ((!item.file_type().is_dir() || is_link(item.path()))
                    && key.starts_with(&format!("{relative_key}/")))
                || relative_key.starts_with(&format!("{key}/"))
        });
        if conflict {
            return Err(format!(
                "恢复路径存在被忽略或未受管的本地内容: {}",
                path.display()
            ));
        }
    }
    for relative in &affected {
        if spellings
            .get(&path_key(relative))
            .is_some_and(|names| names.len() > 1 && !names.contains(relative))
        {
            return Err("恢复路径有多个等价目录项，无法安全确定原始路径".into());
        }
    }
    Ok(())
}

#[derive(PartialEq, Eq)]
enum Entry {
    Directory(u32),
    File(Vec<u8>, u32, FileId, u64),
    Link(PathBuf),
}

fn inventory(root: &Path) -> Result<BTreeMap<PathBuf, Entry>, String> {
    let aliases = private_alias_set(root)?;
    let mut entries = BTreeMap::new();
    for item in walkdir::WalkDir::new(root)
        .min_depth(1)
        .follow_links(false)
        .into_iter()
        .filter_entry(|item| {
            item.path()
                .strip_prefix(root)
                .is_ok_and(|path| !private(&aliases, path))
        })
    {
        let item = item.map_err(|error| error.to_string())?;
        let relative = item
            .path()
            .strip_prefix(root)
            .map_err(|error| error.to_string())?
            .to_path_buf();
        let entry = if is_link(item.path()) {
            Entry::Link(fs::read_link(item.path()).map_err(|error| error.to_string())?)
        } else if item.file_type().is_dir() {
            Entry::Directory(mode(
                &fs::symlink_metadata(item.path())
                    .map_err(|error| error.to_string())?
                    .permissions(),
            ))
        } else if item.file_type().is_file() {
            safe_path(root, item.path())?;
            let mut file = fs::File::open(item.path()).map_err(|error| error.to_string())?;
            let mut digest = Sha256::new();
            std::io::copy(&mut file, &mut digest).map_err(|error| error.to_string())?;
            let (id, links) = identity(item.path())?;
            let permissions = file.metadata().map_err(|e| e.to_string())?.permissions();
            Entry::File(digest.finalize().to_vec(), mode(&permissions), id, links)
        } else {
            return Err("恢复现场包含不支持的文件类型".into());
        };
        entries.insert(relative, entry);
    }
    Ok(entries)
}

pub(crate) struct Snapshot {
    entries: BTreeMap<PathBuf, Entry>,
    content: BTreeMap<PathBuf, (Vec<u8>, fs::Permissions)>,
    affected: BTreeSet<String>,
    directories: BTreeMap<PathBuf, fs::Permissions>,
    hardlinks: Vec<(PathBuf, PathBuf)>,
}

fn mode(permissions: &fs::Permissions) -> u32 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        permissions.mode()
    }
    #[cfg(windows)]
    {
        u32::from(permissions.readonly())
    }
}

fn writable(path: &Path) -> Result<(), String> {
    let metadata = fs::symlink_metadata(path).map_err(|error| error.to_string())?;
    if is_link(path) {
        return Err("回滚路径是链接，已保留现场".into());
    }
    let mut permissions = metadata.permissions();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        permissions.set_mode(permissions.mode() | 0o700);
    }
    #[cfg(windows)]
    {
        // 仅 Windows 编译，需清除只读属性才能写回或删除文件，Unix 走 set_mode。
        #[allow(clippy::permissions_set_readonly_false)]
        permissions.set_readonly(false);
    }
    fs::set_permissions(path, permissions).map_err(|error| error.to_string())
}

/// Check each component before any path-based read or mutation. Missing
/// components may be recreated, but links/reparse points never grant access.
fn safe_path(root: &Path, path: &Path) -> Result<(), String> {
    let relative = path.strip_prefix(root).map_err(|error| error.to_string())?;
    let mut current = root.to_path_buf();
    for component in std::iter::once(None).chain(relative.components().map(Some)) {
        if let Some(component) = component {
            if !matches!(component, std::path::Component::Normal(_)) {
                return Err("回滚路径无效，已保留现场".into());
            }
            current.push(component);
        }
        match fs::symlink_metadata(&current) {
            Ok(meta) if is_link(&current) || (current != path && !meta.is_dir()) => {
                return Err("回滚路径祖先被替换，已保留现场".into());
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(())
}

// Never open a checkout leaf for writing. It can be another file's hard link.
// Only a private, newly created handle receives bytes and permissions.
pub(crate) fn replace_leaf(
    path: &Path,
    bytes: &[u8],
    permissions: &fs::Permissions,
) -> Result<(), String> {
    use std::io::Write;
    let temporary = path.with_file_name(format!(".restore-{}", uuid::Uuid::new_v4()));
    let mut options = fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary).map_err(|e| e.to_string())?;
    let result = (|| -> std::io::Result<()> {
        #[cfg(test)]
        if let Some(inject) = tests::WRITE_FAULT.take() {
            inject(&mut file, bytes)?;
        }
        file.write_all(bytes)?;
        file.set_permissions(permissions.clone())?;
        drop(file);
        fs::rename(&temporary, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result.map_err(|e| e.to_string())
}

// A crash may leave a short write or the only copy of a renamed item.
// Reserve the prefix for filtering, but only clean our exact UUID names.
fn cleanup_partials(root: &Path, affected: &BTreeSet<String>) {
    let parents: BTreeSet<_> = affected
        .iter()
        .flat_map(|name| Path::new(name).ancestors().skip(1))
        .collect();
    for parent in parents {
        let directory = root.join(parent);
        if safe_path(root, &directory).is_err() {
            continue;
        }
        let Ok(entries) = fs::read_dir(directory) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(suffix) = name.to_str().and_then(|s| s.strip_prefix(".restore-")) else {
                continue;
            };
            let spelling = suffix.strip_prefix("spelling-");
            let id = spelling.unwrap_or(suffix);
            if !uuid::Uuid::parse_str(id).is_ok_and(|uuid| {
                uuid.get_version_num() == 4
                    && uuid.get_variant() == uuid::Variant::RFC4122
                    && uuid.to_string() == id
            }) || is_link(&entry.path())
            {
                continue;
            }
            if spelling.is_some() {
                // Never discard the original if both renames were interrupted.
                let git = root.join(".git");
                if safe_path(root, &git).is_ok() && git.is_dir() {
                    let _ = super::rename_noreplace(
                        &entry.path(),
                        &git.join(format!("skillhub-recovered-{id}")),
                    );
                }
            } else if entry.file_type().is_ok_and(|t| t.is_file())
                && crate::profile_storage::remember_before(root, &[entry.path()]).is_ok()
            {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

impl Snapshot {
    pub(crate) fn capture(root: &Path, affected: &BTreeSet<String>) -> Result<Self, String> {
        cleanup_partials(root, affected);
        let entries = inventory(root)?;
        let mut content = BTreeMap::new();
        let mut directories = BTreeMap::new();
        for (relative, entry) in &entries {
            let path = root.join(relative);
            if matches!(entry, Entry::Directory(..)) {
                directories.insert(
                    relative.clone(),
                    fs::symlink_metadata(&path)
                        .map_err(|error| error.to_string())?
                        .permissions(),
                );
            }
            if matches!(entry, Entry::File(..))
                && affected.iter().any(|name| {
                    path_key(name) == path_key(&relative.to_string_lossy())
                        || same_node(&path, &root.join(name))
                })
            {
                content.insert(
                    PathBuf::from(relative),
                    (
                        fs::read(&path).map_err(|error| error.to_string())?,
                        fs::metadata(&path)
                            .map_err(|error| error.to_string())?
                            .permissions(),
                    ),
                );
            }
        }
        let mut linked = BTreeMap::new();
        let mut hardlinks = Vec::new();
        for relative in content.keys() {
            if let Entry::File(_, _, id, links) = &entries[relative] {
                if *links > 1 {
                    let first = linked.entry(id).or_insert(relative);
                    if *first != relative {
                        hardlinks.push(((*first).clone(), relative.clone()));
                    }
                }
            }
        }
        Ok(Self {
            entries,
            content,
            affected: affected.clone(),
            directories,
            hardlinks,
        })
    }

    pub(crate) fn restore(&self, root: &Path) -> Result<(), String> {
        cleanup_partials(root, &self.affected);
        let result = self.restore_inner(root);
        if result.is_err() {
            cleanup_partials(root, &self.affected);
        }
        result
    }

    fn restore_inner(&self, root: &Path) -> Result<(), String> {
        let aliases = private_alias_set(root)?;
        let mut errors = Vec::new();
        let mut attempt = |result: Result<(), String>| {
            if let Err(error) = result {
                errors.push(error);
            }
        };
        // Open directory access before restoring children; original permissions
        // are applied bottom-up after all content has been recovered.
        for relative in self.directories.keys() {
            let path = root.join(relative);
            if fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_dir()) {
                attempt(safe_path(root, &path).and_then(|()| writable(&path)));
            }
        }
        // Checkout-created directories can be read-only too. Open them before
        // deleting their children, without following a replaced ancestor.
        for item in walkdir::WalkDir::new(root)
            .min_depth(1)
            .follow_links(false)
            .into_iter()
            .filter_entry(|item| {
                item.path()
                    .strip_prefix(root)
                    .is_ok_and(|path| !private(&aliases, path))
            })
        {
            match item {
                Ok(item) if item.file_type().is_dir() => {
                    attempt(safe_path(root, item.path()).and_then(|()| writable(item.path())));
                }
                Ok(_) => {}
                Err(error) => attempt(Err(error.to_string())),
            }
        }
        // Remove only files introduced by this restore, never broad untracked
        // cleanup. Unrelated ignored files are not checkout inputs.
        for relative in &self.affected {
            let path = root.join(relative);
            let original = self.entries.get(Path::new(relative)).or_else(|| {
                self.entries.iter().find_map(|(old, entry)| {
                    (path_key(&old.to_string_lossy()) == path_key(relative)
                        || same_node(&root.join(old), &path))
                    .then_some(entry)
                })
            });
            let replaces_directory = matches!(original, Some(Entry::Directory(..)))
                && fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_file());
            if replaces_directory
                || !self.entries.keys().any(|old| {
                    old == Path::new(relative)
                        || path_key(&old.to_string_lossy()) == path_key(relative)
                        || same_node(&root.join(old), &path)
                })
            {
                match fs::symlink_metadata(&path) {
                    Ok(meta) if meta.is_file() => {
                        attempt(safe_path(root, &path).and_then(|()| {
                            #[cfg(windows)]
                            if meta.permissions().readonly() && identity(&path)?.1 == 1 {
                                writable(&path)?;
                            }
                            fs::remove_file(&path).map_err(|error| error.to_string())
                        }));
                    }
                    Ok(meta) if meta.is_dir() && !is_link(&path) => {}
                    Ok(_) => attempt(Err("回滚路径被并发替换，已保留现场".into())),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => attempt(Err(error.to_string())),
                }
            }
        }
        let after = match inventory(root) {
            Ok(after) => after,
            Err(error) => {
                attempt(Err(error));
                BTreeMap::new()
            }
        };
        for (relative, entry) in after.iter().rev() {
            if matches!(entry, Entry::Directory(..))
                && !self.entries.iter().any(|(old, entry)| {
                    matches!(entry, Entry::Directory(..))
                        && (old == relative
                            || path_key(&old.to_string_lossy())
                                == path_key(&relative.to_string_lossy())
                            || same_node(&root.join(old), &root.join(relative)))
                })
            {
                let path = root.join(relative);
                attempt(
                    safe_path(root, &path)
                        .and_then(|()| fs::remove_dir(&path).map_err(|error| error.to_string())),
                );
            }
        }
        // A target may have legitimately changed the spelling of a tracked
        // path. Restore its actual directory-entry name before writing bytes.
        for relative in self.directories.keys().chain(self.content.keys()) {
            attempt((|| -> Result<(), String> {
                let path = root.join(relative);
                safe_path(root, &path)?;
                let Some(parent) = path.parent() else {
                    return Ok(());
                };
                if !parent.is_dir() {
                    return Ok(());
                }
                let items = fs::read_dir(parent)
                    .map_err(|error| error.to_string())?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|error| error.to_string())?;
                if items
                    .iter()
                    .any(|item| Some(item.file_name().as_os_str()) == path.file_name())
                {
                    return Ok(());
                }
                for item in items {
                    let other_controlled = item
                        .path()
                        .strip_prefix(root)
                        .is_ok_and(|other| self.entries.contains_key(other));
                    if !other_controlled && same_node(&item.path(), &path) && !is_link(&item.path())
                    {
                        let temporary =
                            parent.join(format!(".restore-spelling-{}", uuid::Uuid::new_v4()));
                        fs::rename(item.path(), &temporary).map_err(|error| error.to_string())?;
                        if let Err(error) = fs::rename(&temporary, &path) {
                            let _ = fs::rename(&temporary, item.path());
                            return Err(error.to_string());
                        }
                        break;
                    }
                }
                Ok(())
            })());
        }
        for (relative, (bytes, permissions)) in &self.content {
            attempt((|| -> Result<(), String> {
                let path = root.join(relative);
                safe_path(root, &path)?;
                if fs::symlink_metadata(&path)
                    .is_ok_and(|meta| !meta.is_file() || meta.file_type().is_symlink())
                {
                    return Err("回滚内容路径被替换，已保留现场".into());
                }
                if let Some(parent) = path.parent() {
                    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
                }
                let Entry::File(_, _, id, links) = &self.entries[relative] else {
                    unreachable!()
                };
                if identity(&path).ok() == Some((*id, *links)) {
                    let meta = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
                    if mode(&meta.permissions()) == mode(permissions)
                        && fs::read(&path).ok().as_deref() == Some(bytes.as_slice())
                    {
                        return Ok(());
                    }
                    #[cfg(windows)]
                    if *links == 1 && meta.permissions().readonly() {
                        writable(&path)?;
                    }
                }
                replace_leaf(&path, bytes, permissions)
            })());
        }
        for (original, alias) in &self.hardlinks {
            attempt((|| -> Result<(), String> {
                let original = root.join(original);
                let alias = root.join(alias);
                safe_path(root, &original)?;
                safe_path(root, &alias)?;
                if !same_node(&original, &alias) {
                    fs::remove_file(&alias).map_err(|error| error.to_string())?;
                    fs::hard_link(&original, &alias).map_err(|error| error.to_string())?;
                }
                Ok(())
            })());
        }
        for (relative, permissions) in self.directories.iter().rev() {
            attempt((|| {
                let path = root.join(relative);
                safe_path(root, &path)?;
                fs::create_dir_all(&path).map_err(|error| error.to_string())?;
                fs::set_permissions(&path, permissions.clone()).map_err(|error| error.to_string())
            })());
        }
        attempt(self.verify(root));
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("; "))
        }
    }

    pub(crate) fn verify(&self, root: &Path) -> Result<(), String> {
        for (relative, entry) in &self.entries {
            let path = root.join(relative);
            safe_path(
                root,
                if matches!(entry, Entry::Link(..)) {
                    path.parent().unwrap()
                } else {
                    &path
                },
            )?;
        }
        let after = inventory(root)?;
        // A replacement may have a fresh inode, but every captured group
        // must still map one-to-one, with no new links outside the worktree.
        let mut groups = BTreeMap::new();
        let consistent =
            self.entries
                .iter()
                .all(|(name, before)| match (before, after.get(name)) {
                    (
                        Entry::File(hash, mode, id, count),
                        Some(Entry::File(bytes, permissions, actual, links)),
                    ) => {
                        let group = groups.entry(id).or_insert((actual, 0u64, count));
                        group.1 += 1;
                        hash == bytes && mode == permissions && count == links && group.0 == actual
                    }
                    (_, found) => Some(before) == found,
                });
        if !consistent
            || after.len() != self.entries.len()
            || groups
                .iter()
                .any(|(id, (actual, size, links))| *id != *actual && size != *links)
        {
            return Err("工作区现场未完整恢复，已保留现场".into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn restore_keeps_non_generated_uuid_neighbours() {
        let root = std::env::temp_dir().join(format!("restore-names-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join("file"), "tracked").unwrap();
        let mut neighbours = Vec::new();
        for suffix in [
            "00000000-0000-0000-0000-000000000000",
            "123e4567-e89b-12d3-a456-426614174000",
            "123e4567-e89b-32d3-a456-426614174000",
            "123e4567-e89b-52d3-a456-426614174000",
            "018cc251-f400-7000-8000-000000000000",
            "123e4567-e89b-42d3-0456-426614174000",
            "123E4567-E89B-42D3-A456-426614174000",
            "notes",
        ] {
            for prefix in [".restore-", ".restore-spelling-"] {
                let path = root.join(format!("{prefix}{suffix}"));
                fs::write(&path, "user draft").unwrap();
                neighbours.push(path);
            }
        }
        Snapshot::capture(&root, &BTreeSet::from(["file".into()])).unwrap();
        for path in neighbours {
            assert_eq!(
                fs::read(&path).ok().as_deref(),
                Some(b"user draft".as_slice()),
                "{path:?}"
            );
        }
        fs::remove_dir_all(root).unwrap();
    }

    pub(super) type WriteFault = fn(&mut fs::File, &[u8]) -> std::io::Result<()>;
    thread_local! {
        pub(super) static WRITE_FAULT: std::cell::Cell<Option<WriteFault>> = const { std::cell::Cell::new(None) };
    }

    #[test]
    fn interrupted_restore_partials_never_enter_snapshots_or_packages() {
        use std::io::Write;
        struct Interrupted;
        for handled in [false, true] {
            let root =
                std::env::temp_dir().join(format!("restore-partial-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(root.join("nested")).unwrap();
            fs::write(root.join("SKILL.md"), "# Safe").unwrap();
            fs::write(root.join("nested/file"), [42; 8192]).unwrap();
            let external = root.with_extension("external");
            fs::write(&external, "untouched").unwrap();
            let snapshot =
                Snapshot::capture(&root, &BTreeSet::from(["nested/file".into()])).unwrap();
            fs::remove_file(root.join("nested/file")).unwrap();
            fs::hard_link(&external, root.join("nested/file")).unwrap();
            WRITE_FAULT.set(Some(if handled {
                |file, bytes| {
                    file.write_all(&bytes[..1024])?;
                    Err(std::io::Error::other("injected short write"))
                }
            } else {
                |file, bytes| {
                    file.write_all(&bytes[..1024])?;
                    std::panic::panic_any(Interrupted)
                }
            }));
            let result = std::panic::catch_unwind(|| snapshot.restore(&root));
            if handled {
                assert!(result
                    .unwrap()
                    .unwrap_err()
                    .contains("injected short write"));
            } else {
                assert!(result
                    .expect_err("restore did not interrupt")
                    .is::<Interrupted>());
            }
            assert_eq!(fs::read(&external).unwrap(), b"untouched");
            let partials = || {
                fs::read_dir(root.join("nested"))
                    .unwrap()
                    .filter_map(|p| {
                        let p = p.unwrap();
                        p.file_name()
                            .to_string_lossy()
                            .starts_with(".restore-")
                            .then(|| p.path())
                    })
                    .collect::<Vec<_>>()
            };
            assert_eq!(partials().len(), usize::from(!handled));
            if !handled {
                assert_eq!(fs::read(&partials()[0]).unwrap(), [42; 1024]);
            }
            let spelling = root.join(format!(".restore-spelling-{}", uuid::Uuid::new_v4()));
            fs::write(&spelling, "internal").unwrap();
            crate::commands::library_snapshot_at(&root, "next").unwrap();
            let repo = git2::Repository::open(&root).unwrap();
            let tree = repo.head().unwrap().peel_to_tree().unwrap();
            let bytes = crate::commands::library_package_bytes(&root, None).unwrap();
            let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
            for path in partials().iter().chain([&spelling]) {
                let name = path.strip_prefix(&root).unwrap();
                assert!(tree.get_path(name).is_err(), "{name:?} leaked into HEAD");
                assert!(repo.index().unwrap().get_path(name, 0).is_none());
                assert!(zip.by_name(&git_path(name.to_str().unwrap())).is_err());
            }
            Snapshot::capture(&root, &BTreeSet::from(["nested/file".into()])).unwrap();
            assert!(partials().is_empty() && !spelling.exists());
            fs::remove_dir_all(&root).unwrap();
            fs::remove_file(external).unwrap();
        }
    }

    #[test]
    fn native_child_paths_use_git_separators() {
        let tracked = BTreeSet::from(["payload/sub/a".to_string()]);
        assert!(tracked.contains(&git_path("payload\\sub\\a")));
        assert!(tracked.contains(&git_path("payload/sub/a")));
    }

    #[test]
    fn ambiguous_equivalent_entries_are_refused_before_checkout() {
        let root = std::env::temp_dir().join(format!("restore-ambiguous-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        fs::write(root.join("Payload"), "first").unwrap();
        fs::write(root.join("payload"), "second").unwrap();
        if !same_node(&root.join("Payload"), &root.join("payload")) {
            let repo = git2::Repository::init(&root).unwrap();
            let mut index = repo.index().unwrap();
            for name in ["Payload", "payload"] {
                index.add_path(Path::new(name)).unwrap();
            }
            index.write().unwrap();
            let mut target = repo.treebuilder(None).unwrap();
            target
                .insert("PAYLOAD", repo.blob(b"target").unwrap(), 0o100644)
                .unwrap();
            let tree = repo.find_tree(target.write().unwrap()).unwrap();
            assert!(validate_conflicts(&root, &repo, &tree)
                .unwrap_err()
                .contains("多个等价"));
            assert_eq!(fs::read(root.join("Payload")).unwrap(), b"first");
            assert_eq!(fs::read(root.join("payload")).unwrap(), b"second");
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn substituted_leaf_and_new_link_never_modify_external_bytes_or_permissions() {
        let base = std::env::temp_dir().join(format!("restore-leaf-{}", uuid::Uuid::new_v4()));
        let root = base.join("work");
        fs::create_dir_all(&root).unwrap();
        let runner = root.join("runner");
        let sibling = base.join("sibling");
        fs::write(&runner, "original").unwrap();
        let snapshot =
            Snapshot::capture(&root, &BTreeSet::from(["runner".into(), "new".into()])).unwrap();
        fs::remove_file(&runner).unwrap();
        fs::write(&sibling, "original").unwrap();
        fs::hard_link(&sibling, &runner).unwrap();
        let detected = snapshot.verify(&root).is_err();
        fs::write(&sibling, "precious").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&sibling, fs::Permissions::from_mode(0o750)).unwrap();
        }
        let extra = base.join("other");
        fs::write(&extra, "other").unwrap();
        fs::hard_link(&extra, root.join("new")).unwrap();
        let modes = || [&sibling, &extra].map(|p| mode(&fs::metadata(p).unwrap().permissions()));
        let before = modes();
        let result = snapshot.restore(&root);
        assert_eq!(fs::read(&sibling).unwrap(), b"precious");
        assert_eq!(modes(), before);
        assert!(detected);
        assert_eq!(result.is_ok(), snapshot.verify(&root).is_ok());
        assert!(!same_node(&runner, &sibling));
        fs::remove_dir_all(base).unwrap();
    }

    #[test]
    fn hardlink_siblings_keep_exact_names_and_identity_during_rollback() {
        let root = std::env::temp_dir().join(format!("restore-hardlinks-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        fs::write(root.join("a.sh"), "original").unwrap();
        fs::hard_link(root.join("a.sh"), root.join("b.sh")).unwrap();
        let snapshot =
            Snapshot::capture(&root, &BTreeSet::from(["a.sh".into(), "b.sh".into()])).unwrap();
        fs::write(root.join("a.sh"), "changed").unwrap();
        fs::remove_file(root.join("b.sh")).unwrap();
        fs::write(root.join("b.sh"), "checkout broke the link").unwrap();
        snapshot.restore(&root).unwrap();
        assert!(same_node(&root.join("a.sh"), &root.join("b.sh")));
        assert_eq!(fs::read(root.join("b.sh")).unwrap(), b"original");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 2);
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn replaced_ancestor_never_changes_sibling_and_independent_content_recovers() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let base = std::env::temp_dir().join(format!("restore-ancestor-{}", uuid::Uuid::new_v4()));
        let root = base.join("root");
        let sibling = base.join("sibling");
        fs::create_dir_all(root.join("folder")).unwrap();
        fs::create_dir(&sibling).unwrap();
        fs::write(root.join("folder/original"), "captured").unwrap();
        fs::write(root.join("runner"), "independent").unwrap();
        fs::write(sibling.join("original"), "precious").unwrap();
        fs::write(sibling.join("added"), "sentinel").unwrap();
        fs::set_permissions(&sibling, fs::Permissions::from_mode(0o750)).unwrap();
        let snapshot = Snapshot::capture(
            &root,
            &BTreeSet::from([
                "folder/original".into(),
                "folder/added".into(),
                "runner".into(),
            ]),
        )
        .unwrap();
        fs::remove_dir_all(root.join("folder")).unwrap();
        symlink(&sibling, root.join("folder")).unwrap();
        fs::write(root.join("runner"), "changed").unwrap();
        assert!(snapshot.restore(&root).is_err());
        assert_eq!(fs::read(root.join("runner")).unwrap(), b"independent");
        assert_eq!(fs::read(sibling.join("original")).unwrap(), b"precious");
        assert_eq!(fs::read(sibling.join("added")).unwrap(), b"sentinel");
        assert_eq!(
            fs::metadata(&sibling).unwrap().permissions().mode() & 0o777,
            0o750
        );
        fs::remove_dir_all(base).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn readonly_new_directory_is_removed_before_restoring_original_modes() {
        use std::os::unix::fs::PermissionsExt;
        let root =
            std::env::temp_dir().join(format!("restore-readonly-new-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let snapshot = Snapshot::capture(&root, &BTreeSet::from(["new/sub/a".into()])).unwrap();
        fs::create_dir_all(root.join("new/sub")).unwrap();
        fs::write(root.join("new/sub/a"), "created").unwrap();
        for name in ["new/sub", "new"] {
            fs::set_permissions(root.join(name), fs::Permissions::from_mode(0o555)).unwrap();
        }
        snapshot.restore(&root).unwrap();
        assert!(!root.join("new").exists());
        fs::remove_dir(root).unwrap();
    }

    #[test]
    fn rollback_rewrites_changed_readonly_content_and_continues_after_an_unsafe_item() {
        let root = std::env::temp_dir().join(format!("signoff-snapshot-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("directory")).unwrap();
        let file = root.join("directory/runner");
        fs::write(&file, b"original").unwrap();
        let mut permissions = fs::metadata(&file).unwrap().permissions();
        permissions.set_readonly(true);
        fs::set_permissions(&file, permissions.clone()).unwrap();
        let affected = BTreeSet::from(["directory/runner".into(), "new-item".into()]);
        let snapshot = Snapshot::capture(&root, &affected).unwrap();
        writable(&file).unwrap();
        fs::write(&file, b"changed").unwrap();
        fs::set_permissions(&file, permissions.clone()).unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("directory/runner", root.join("new-item")).unwrap();
            assert!(snapshot.restore(&root).unwrap_err().contains("已保留现场"));
            assert!(fs::symlink_metadata(root.join("new-item"))
                .unwrap()
                .file_type()
                .is_symlink());
            fs::remove_file(root.join("new-item")).unwrap();
        }
        snapshot.restore(&root).unwrap();
        assert_eq!(fs::read(&file).unwrap(), b"original");
        assert_eq!(
            mode(&fs::metadata(&file).unwrap().permissions()),
            mode(&permissions)
        );
        writable(&file).unwrap();
        fs::remove_dir_all(root).unwrap();
    }
}
