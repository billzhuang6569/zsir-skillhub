//! The profile is small; numbered history is a private, content-addressed object.
//! Publish the history before atomically replacing its reference. Readers retry
//! if a concurrent writer retired the old object. Backups use expanded bytes.
//!
//! .git, .skillhub, .skillhub.json and .restore-* are always excluded by
//! path. A private file there alone has no packaging size limit. The alias
//! limit applies to identified nodes: live links and recorded identities,
//! including visible detached files. A digestless size claim blocks only
//! while its identity and length match. Generated output and local env files
//! are never payload candidates.
//!
//! Legacy (path, id) alias records cannot prove the old contents. Upgrade
//! only from an exact match and refuse an unverified rename. An in-place
//! rewrite before the first upgrade can still remain hidden.
#[cfg(windows)]
use crate::platform_fs::PermissionsExt;
use crate::{SkillHubJson, SkillHubProfile};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
};

pub(crate) const PROFILE_BYTES: usize = 1024 * 1024;
pub(crate) const HISTORY_BYTES: u64 = 128 * 1024 * 1024;
const MAPS: [&str; 4] = ["commits", "receiptHistory", "sourceCards", "historyReviews"];
const REFERENCE: &str = "historySha256";

/// Git paths are bytes on Unix. Inspect components without lossy decoding so
/// private aliases are excluded even when another component is not UTF-8.
pub(crate) fn is_private_path_bytes(path: &[u8]) -> bool {
    path.split(|byte| *byte == b'/' || (cfg!(windows) && *byte == b'\\'))
        .any(|part| {
            is_restore_name(part)
                || part.eq_ignore_ascii_case(b".git")
                || part.eq_ignore_ascii_case(b".skillhub")
                || part.eq_ignore_ascii_case(b".skillhub.json")
                || std::str::from_utf8(part).is_ok_and(|name| {
                    matches!(
                        path_key(name).as_str(),
                        ".git" | ".skillhub" | ".skillhub.json"
                    )
                })
        })
}

fn is_restore_name(name: &[u8]) -> bool {
    const PREFIX: &[u8] = b".restore-";
    name.get(..PREFIX.len())
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case(PREFIX))
}

pub(crate) fn is_restore_path(path: &Path) -> bool {
    path.components()
        .any(|part| is_restore_name(part.as_os_str().as_encoded_bytes()))
}

/// Uppercase before lowercase includes expanding folds (ß, long s). NFC also
/// binds composed/decomposed names without discarding non-UTF-8 byte checks.
pub(crate) fn path_key(name: &str) -> String {
    icu_normalizer::ComposingNormalizerBorrowed::new_nfc()
        .normalize(&name.to_uppercase().to_lowercase())
        .into_owned()
}

pub(crate) fn same_node(left: &Path, right: &Path) -> bool {
    #[cfg(windows)]
    if let (Ok((av, ai, _)), Ok((bv, bi, _))) = (
        crate::platform_fs::file_identity(left),
        crate::platform_fs::file_identity(right),
    ) {
        return av == bv && ai == bi;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let (Ok(a), Ok(b)) = (fs::symlink_metadata(left), fs::symlink_metadata(right)) {
            return a.dev() == b.dev() && a.ino() == b.ino();
        }
    }
    // Windows canonicalization resolves the on-volume spelling, including
    // case/normalization aliases. No probe ever opens a private node for write.
    matches!((fs::canonicalize(left), fs::canonicalize(right)), (Ok(a), Ok(b)) if a == b)
}

pub(crate) type FileId = (u64, u64);
#[derive(Default)]
pub(crate) struct PrivateAliases {
    root: PathBuf,
    names: BTreeMap<PathBuf, FileId>,
    normalized: BTreeSet<PathBuf>,
    verified: BTreeMap<FileId, (u64, [u8; 32])>,
    observed: BTreeMap<FileId, FileStamp>,
}

impl std::ops::Deref for PrivateAliases {
    type Target = BTreeMap<PathBuf, FileId>;
    fn deref(&self) -> &Self::Target {
        &self.names
    }
}

const CHANGED: &str = "Skill 文件或私有别名已变化，请重试";
const TOO_LARGE: &str = "私有文件别名超过 20 MB，无法验证，请先移出 Skill 目录";
const LEDGER: &str = ".git/skillhub-private-aliases.json";

pub(crate) fn identity(path: &Path) -> Result<(FileId, u64), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let meta = fs::symlink_metadata(path).map_err(|e| e.to_string())?;
        Ok(((meta.dev(), meta.ino()), meta.nlink()))
    }
    #[cfg(windows)]
    {
        let (volume, id, links) =
            crate::platform_fs::file_identity(path).map_err(|e| e.to_string())?;
        Ok(((volume.into(), id), links.into()))
    }
}

pub(crate) fn is_reserved_path_at(aliases: &PrivateAliases, path: &[u8]) -> bool {
    if is_private_path_bytes(path) {
        return true;
    }
    #[cfg(unix)]
    let relative = {
        use std::os::unix::ffi::OsStrExt;
        Path::new(std::ffi::OsStr::from_bytes(path))
    };
    #[cfg(windows)]
    let relative = match std::str::from_utf8(path) {
        Ok(path) => Path::new(path),
        Err(_) => return true,
    };
    is_alias(aliases, relative)
}

// These keys are only for comparison. Keep non-UTF-8 components byte-exact.
fn alias_key(path: &Path) -> PathBuf {
    path.iter()
        .map(|part| match part.to_str() {
            Some(name) => PathBuf::from(
                icu_normalizer::ComposingNormalizerBorrowed::new_nfc()
                    .normalize(name)
                    .as_ref(),
            ),
            None => PathBuf::from(part),
        })
        .collect()
}

fn is_alias(aliases: &PrivateAliases, path: &Path) -> bool {
    if aliases.is_empty() || crate::commands::should_skip(path) {
        return false;
    }
    path.ancestors()
        .filter(|p| !p.as_os_str().is_empty())
        .any(|p| {
            // Only probe actual relative components. Different spellings can
            // denote one entry, but different entries can also share an NFC key.
            if p.components()
                .all(|part| matches!(part, std::path::Component::Normal(_)))
            {
                if let Ok((id, _)) = identity(&aliases.root.join(p)) {
                    return aliases.verified.contains_key(&id);
                }
            }
            aliases.contains_key(p) || aliases.normalized.contains(&alias_key(p))
        })
}

pub(crate) fn is_reserved_path(aliases: &PrivateAliases, path: &Path) -> bool {
    is_private_path(path) || is_alias(aliases, path)
}

pub(crate) fn is_private_path(path: &Path) -> bool {
    path.components().any(|part| {
        matches!(part, std::path::Component::Normal(name) if is_private_path_bytes(name.as_encoded_bytes()))
    })
}

// Append size to preserve the old path/id/digest prefix. Ledger paths are
// untrusted bytes and are never resolved against the filesystem.
#[derive(serde::Deserialize, serde::Serialize, PartialEq, Eq)]
struct AliasRecord(
    Vec<u8>,
    FileId,
    #[serde(default)] Option<[u8; 32]>,
    #[serde(default)] Option<u64>,
);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct FileStamp {
    id: FileId,
    links: u64,
    pub(crate) size: u64,
    modified: std::time::SystemTime,
    #[cfg(unix)]
    changed: (i64, i64),
}

impl FileStamp {
    fn inspect(path: &Path, file: Option<&fs::File>) -> Result<Self, String> {
        let meta = match file {
            Some(file) => file.metadata(),
            None => fs::symlink_metadata(path),
        }
        .map_err(|e| e.to_string())?;
        if !meta.is_file() || crate::local_storage::is_link(&meta) {
            return Err(CHANGED.into());
        }
        #[cfg(unix)]
        use std::os::unix::fs::MetadataExt;
        #[cfg(unix)]
        let (id, links) = ((meta.dev(), meta.ino()), meta.nlink());
        #[cfg(windows)]
        let (id, links) = match file {
            Some(file) => {
                let (volume, index, links) =
                    crate::platform_fs::handle_identity(file).map_err(|e| e.to_string())?;
                ((volume.into(), index), links.into())
            }
            None => identity(path)?,
        };
        Ok(Self {
            id,
            links,
            size: meta.len(),
            modified: meta.modified().map_err(|e| e.to_string())?,
            #[cfg(unix)]
            changed: (meta.ctime(), meta.ctime_nsec()),
        })
    }

    pub(crate) fn check(self, path: &Path) -> Result<(), String> {
        if Self::inspect(path, None)? != self {
            return Err(CHANGED.into());
        }
        Ok(())
    }

    pub(crate) fn copy_to(self, path: &Path, out: &mut impl std::io::Write) -> Result<(), String> {
        use std::io::Read;
        let file = crate::cli_operations::open_regular_file(path).map_err(|_| CHANGED)?;
        if Self::inspect(path, Some(&file))? != self {
            return Err(CHANGED.into());
        }
        let read = std::io::copy(&mut (&file).take(self.size), out).map_err(|e| e.to_string())?;
        if read != self.size || Self::inspect(path, Some(&file))? != self {
            return Err(CHANGED.into());
        }
        drop(file);
        #[cfg(test)]
        if let Some(run) = tests::DURING_HASH.take() {
            run();
        }
        self.check(path)
    }

    pub(crate) fn read(self, path: &Path) -> Result<Vec<u8>, String> {
        if self.size > crate::commands::MAX_SKILL_FILE_BYTES {
            return Err("Skill 单个文件超过 20 MB".into());
        }
        let mut bytes = Vec::with_capacity(self.size as usize);
        self.copy_to(path, &mut bytes)?;
        Ok(bytes)
    }
}

impl PrivateAliases {
    /// The path is only a spelling hint. Admit only files observed by the
    /// scan, and bind each later read to the same open-file identity.
    pub(crate) fn candidate(&self, relative: &Path) -> Result<Option<FileStamp>, String> {
        if crate::commands::should_skip(relative) {
            return Ok(None);
        }
        let path = self.root.join(relative);
        let file = FileStamp::inspect(&path, None)?;
        if self.observed.get(&file.id) != Some(&file) {
            return Err(CHANGED.into());
        }
        if let Some(&(size, digest)) = self.verified.get(&file.id) {
            if alias_digest(&path, file.id, size)? != digest {
                return Err(CHANGED.into());
            }
            return Ok(None);
        }
        if self.names.contains_key(relative) {
            return Err(CHANGED.into());
        }
        Ok(Some(file))
    }
}

fn alias_digest(path: &Path, id: FileId, size: u64) -> Result<[u8; 32], String> {
    if size > crate::commands::MAX_SKILL_FILE_BYTES {
        return Err(TOO_LARGE.into());
    }
    let stamp = FileStamp::inspect(path, None)?;
    if stamp.id != id || stamp.size != size {
        return Err(CHANGED.into());
    }
    let mut hash = Sha256::new();
    stamp.copy_to(path, &mut hash)?;
    Ok(hash.finalize().into())
}

pub(crate) fn private_alias_set(root: &Path) -> Result<PrivateAliases, String> {
    Ok(scan_aliases(root, false)?.aliases)
}

fn mutable_git_path(path: &Path) -> bool {
    // Fixed Git metadata names may use any casing on a case-insensitive
    // volume. This fold must never be used to compare user alias names.
    let mut parts = path.iter().map(|part| path_key(&part.to_string_lossy()));
    match parts.next().as_deref() {
        Some("refs" | "logs") => true,
        Some("head" | "index" | "packed-refs" | "config") => parts.next().is_none(),
        Some("info") => {
            matches!(parts.next().as_deref(), Some("attributes" | "exclude"))
                && parts.next().is_none()
        }
        _ => false,
    }
}

fn read_ledger(root: &Path) -> Result<Vec<AliasRecord>, String> {
    match fs::symlink_metadata(root.join(".git")) {
        Ok(meta) if meta.is_dir() && !crate::local_storage::is_link(&meta) => {}
        Ok(_) => return Err("Skill 版本目录必须是真实目录".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(e.to_string()),
    }
    crate::cli_lifecycle::read_bounded_regular(&root.join(LEDGER), HISTORY_BYTES)
        .map_err(|_| "无法安全读取私有文件别名记录")?
        .map(|bytes| serde_json::from_slice(&bytes).map_err(|e| e.to_string()))
        .unwrap_or_else(|| Ok(Vec::new()))
}

#[derive(Default)]
struct AliasScan {
    aliases: PrivateAliases,
    missing: BTreeSet<FileId>,
    previous: Vec<AliasRecord>,
    records: BTreeMap<FileId, AliasRecord>,
    inactive_claims: BTreeSet<(FileId, u64)>,
    shared_git: BTreeMap<FileId, Vec<PathBuf>>,
    metadata_bytes: BTreeMap<FileId, (FileStamp, Vec<u8>)>,
}

// Private paths are excluded from payloads too, but must remain visible to
// the metadata scan (including Git branches named "build" or "target").
fn ignored_worktree_path(relative: &Path) -> bool {
    !is_private_path(relative) && crate::commands::should_skip(relative)
}

fn scan_aliases(root: &Path, writing: bool) -> Result<AliasScan, String> {
    let git = root.join(".git");
    let mut scan = AliasScan {
        previous: read_ledger(root)?,
        ..Default::default()
    };
    let mut known = BTreeMap::new();
    let mut legacy = BTreeSet::new();
    for AliasRecord(path, id, digest, size) in &scan.previous {
        known.insert(*id, (*digest, *size));
        if digest.is_none() && size.is_none() {
            legacy.insert((*id, path.as_slice()));
        }
    }

    // Keep actual directory entries separate from comparison keys. Grouping
    // by inode lets every hard link share one size check and one digest.
    let mut paths = BTreeMap::<FileId, Vec<PathBuf>>::new();
    let mut linked = BTreeSet::new();
    let mut directories = Vec::new();
    let mut has_links = false;
    let mut walk = walkdir::WalkDir::new(root)
        .min_depth(1)
        .follow_links(false)
        .into_iter();
    while let Some(item) = walk.next() {
        let item = item.map_err(|e| e.to_string())?;
        let relative = item.path().strip_prefix(root).map_err(|e| e.to_string())?;
        if item.file_type().is_dir() {
            #[cfg(test)]
            if writing {
                if let Some((at, from, to)) = tests::DURING_SCAN.take() {
                    if item.path() == at {
                        fs::rename(from, to).unwrap();
                    } else {
                        tests::DURING_SCAN.set(Some((at, from, to)));
                    }
                }
            }
            if is_private_path(relative) {
                directories.push(item.into_path());
                walk.skip_current_dir();
            } else if crate::commands::is_generated_path(relative) {
                walk.skip_current_dir();
            }
            continue;
        }
        if !item.file_type().is_file() || ignored_worktree_path(relative) {
            continue;
        }
        let stamp = FileStamp::inspect(item.path(), None)?;
        let (id, links) = (stamp.id, stamp.links);
        if !writing {
            scan.aliases.observed.insert(id, stamp);
        }
        has_links |= links > 1;
        if links > 1 || known.contains_key(&id) {
            if links > 1 && is_private_path(relative) {
                linked.insert(id);
            }
            paths.entry(id).or_default().push(relative.to_owned());
        }
    }
    // A size claim can still match a single private link after its last
    // visible alias disappears. Check that identity even on package reads.
    let missing_claim = known
        .iter()
        .any(|(id, (digest, size))| digest.is_none() && size.is_some() && !paths.contains_key(id));
    if writing || has_links || missing_claim {
        // Avoid a full Git object walk on ordinary saves. An old identity
        // not yet seen could be parked anywhere, including under objects.
        let inspect_objects = has_links || known.keys().any(|id| !paths.contains_key(id));
        for directory in directories {
            let git_root = writing && same_node(&directory, &git);
            for entry in walkdir::WalkDir::new(&directory)
                .follow_root_links(false)
                .follow_links(false)
                .into_iter()
                .filter_entry(|entry| {
                    inspect_objects
                        || !git_root
                        || entry.depth() != 1
                        || path_key(&entry.file_name().to_string_lossy()) != "objects"
                })
            {
                let item = entry.map_err(|e| e.to_string())?;
                if !item.file_type().is_file() {
                    continue;
                }
                let (id, links) = identity(item.path())?;
                if links > 1 {
                    linked.insert(id);
                    if git_root
                        && item
                            .path()
                            .strip_prefix(&directory)
                            .is_ok_and(mutable_git_path)
                    {
                        scan.shared_git
                            .entry(id)
                            .or_default()
                            .push(item.path().to_owned());
                    }
                }
                if links > 1 || known.contains_key(&id) {
                    let relative = item.path().strip_prefix(root).map_err(|e| e.to_string())?;
                    paths.entry(id).or_default().push(relative.to_owned());
                }
            }
        }
    }
    if writing {
        // A verified rewrite is distinct from an identity we never saw.
        scan.missing = known
            .keys()
            .filter(|id| !paths.contains_key(id))
            .copied()
            .collect();
    }
    scan.aliases.root = root.to_owned();
    let mut remaining = crate::commands::MAX_SKILL_FILE_BYTES;
    for (id, names) in paths {
        let live = linked.contains(&id);
        let (digest, size) = known.get(&id).copied().unwrap_or_default();
        if !live && digest.is_none() && size.is_none() {
            if !known.contains_key(&id) {
                continue;
            }
            if !names
                .iter()
                .any(|name| legacy.contains(&(id, name.as_os_str().as_encoded_bytes())))
            {
                return Err("旧版私有文件别名已改名，无法验证，请先恢复原文件名".into());
            }
        }
        let name = names
            .iter()
            .min_by_key(|name| (is_private_path(name), *name))
            .unwrap();
        let path = root.join(name);
        let stamp = FileStamp::inspect(&path, None)?;
        let len = stamp.size;
        if stamp.id != id {
            return Err(CHANGED.into());
        }
        // Never rebase an unverifiable claim onto unrelated bytes. A live
        // private link is independent evidence and must still be checked.
        if !live && digest.is_none() {
            if let Some(recorded) = size.filter(|&s| s != len) {
                if writing {
                    scan.inactive_claims.insert((id, recorded));
                    scan.records.insert(
                        id,
                        AliasRecord(name.as_os_str().as_encoded_bytes().to_vec(), id, None, size),
                    );
                }
                continue;
            }
        }
        let actual = if len > crate::commands::MAX_SKILL_FILE_BYTES
            || (digest.is_none() && size == Some(len))
        {
            None
        } else {
            // An already detached, verifiably rewritten file is ordinary
            // only after a writer has pruned its record. A read-only
            // collection must not admit a still-recorded mismatch.
            if !live && size.is_some_and(|s| s != len) {
                scan.aliases.observed.remove(&id);
                continue;
            }
            // Use the bytes we hashed for Git metadata detachment. Bound the
            // total cache, not just each individual object.
            let actual = if scan.shared_git.contains_key(&id) && len <= remaining {
                let bytes = stamp.read(&path)?;
                let actual = Sha256::digest(&bytes).into();
                scan.metadata_bytes.insert(id, (stamp, bytes));
                remaining -= len;
                actual
            } else {
                alias_digest(&path, id, len)?
            };
            if digest.is_some_and(|old| old != actual) {
                if live {
                    return Err(CHANGED.into());
                }
                scan.aliases.observed.remove(&id);
                continue;
            }
            Some(actual)
        };
        if writing || actual.is_none() {
            scan.records.insert(
                id,
                AliasRecord(
                    name.as_os_str().as_encoded_bytes().to_vec(),
                    id,
                    actual,
                    Some(len),
                ),
            );
        } else {
            scan.aliases
                .verified
                .insert(id, (len, actual.ok_or(TOO_LARGE)?));
            for name in names {
                if !is_private_path(&name) {
                    scan.aliases.normalized.insert(alias_key(&name));
                    scan.aliases.names.insert(name, id);
                }
            }
        }
    }
    if !writing && !scan.records.is_empty() {
        // A refused package can be the last observation before detach.
        // Refresh the size of a live link that grew, but never prune an
        // unrelated claim or overwrite a newer concurrent generation.
        scan.previous
            .retain(|row| scan.records.contains_key(&row.1));
        persist_aliases(root, &mut scan)?;
        return Err(TOO_LARGE.into());
    }
    Ok(scan)
}

/// Persist the worktree aliases before libgit2 replaces a ref or appends a
/// reflog. Also detach metadata linked outside the Skill, even without a
/// worktree alias. Immutable objects are never updated by these writes.
pub(crate) fn prepare_git_write(root: &Path) -> Result<(), String> {
    let mut scan = scan_aliases(root, true)?;
    let _publication = persist_aliases(root, &mut scan)?;
    if scan.records.values().any(|row| {
        row.2.is_none()
            && !row
                .3
                .is_some_and(|size| scan.inactive_claims.contains(&(row.1, size)))
    }) {
        return Err(TOO_LARGE.into());
    }
    for (id, paths) in scan.shared_git {
        for path in paths {
            let stamp = FileStamp::inspect(&path, None)?;
            // A concurrent preparer can already have detached this node.
            if stamp.links == 1 {
                continue;
            }
            if stamp.id != id {
                return Err(CHANGED.into());
            }
            let bytes = match scan.metadata_bytes.remove(&id) {
                Some((old, bytes)) if stamp == old => bytes,
                _ => {
                    let bytes = stamp.read(&path)?;
                    if scan.records.get(&id).and_then(|r| r.2)
                        != Some(Sha256::digest(&bytes).into())
                    {
                        return Err(CHANGED.into());
                    }
                    bytes
                }
            };
            let metadata = fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
            stamp.check(&path)?;
            crate::commands::restore_worktree::replace_leaf(
                &path,
                &bytes,
                &metadata.permissions(),
            )?;
        }
    }
    Ok(())
}

/// A private rename/unlink can drop the last evidence linking ordinary names
/// to that inode. Only persist when a file about to change has such an alias.
pub(crate) fn remember_before(root: &Path, paths: &[PathBuf]) -> Result<(), String> {
    let mut retiring = BTreeSet::new();
    for path in paths {
        if path.strip_prefix(root).is_ok_and(ignored_worktree_path) {
            continue;
        }
        match fs::symlink_metadata(path) {
            Ok(m) if m.is_file() => {
                let (id, links) = identity(path)?;
                if links > 1 {
                    retiring.insert(id);
                }
            }
            Ok(_) => {}
            Err(e) if missing_path(&e) => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    if retiring.is_empty() {
        return Ok(());
    }
    let mut scan = scan_aliases(root, true)?;
    if retiring.iter().any(|id| !scan.records.contains_key(id)) {
        return Err(CHANGED.into());
    }
    persist_aliases(root, &mut scan).map(drop)
}

pub(crate) fn missing_path(error: &std::io::Error) -> bool {
    matches!(
        error.kind(),
        std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
    )
}

#[cfg(unix)]
fn directory_stamp(path: &Path) -> Option<(FileId, std::time::SystemTime, i64, i64)> {
    use std::os::unix::fs::MetadataExt;
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_dir() {
        return None;
    }
    Some((
        (meta.dev(), meta.ino()),
        meta.modified().ok()?,
        meta.ctime(),
        meta.ctime_nsec(),
    ))
}

#[cfg(windows)]
fn directory_stamp(path: &Path) -> Option<(Vec<u64>, std::time::SystemTime)> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    };
    let file = fs::File::options()
        .read(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_dir() || crate::local_storage::is_link(&meta) {
        return None;
    }
    // The handle stamp includes volume, file index and native ChangeTime.
    Some((
        crate::platform_fs::private_key_stamp(&file).ok()?,
        meta.modified().ok()?,
    ))
}

// Only run under the publication lock, and only on a proposed absence.
// Inventory directories before either pass, including private and ignored
// subtrees. Never read file contents here. Any uncertainty cancels pruning.
fn confirmed_absent(root: &Path, mut missing: BTreeSet<FileId>) -> Option<BTreeSet<FileId>> {
    let walk = || walkdir::WalkDir::new(root).follow_root_links(false);
    let mut dirs = BTreeMap::new();
    for entry in walk() {
        let entry = entry.ok()?;
        if entry.file_type().is_dir() {
            dirs.insert(entry.path().to_owned(), directory_stamp(entry.path())?);
        }
    }
    if !dirs.contains_key(root) {
        return None;
    }
    for _pass in 0..2 {
        let mut count = 0;
        for entry in walk() {
            let entry = entry.ok()?;
            if entry.file_type().is_dir() {
                if directory_stamp(entry.path())? != *dirs.get(entry.path())? {
                    return None;
                }
                count += 1;
            } else if entry.file_type().is_file() {
                missing.remove(&identity(entry.path()).ok()?.0);
            }
        }
        if count != dirs.len() {
            return None;
        }
        #[cfg(test)]
        if tests::CHANGE_AFTER_PASS.get() == Some(_pass) {
            tests::CHANGE_AFTER_PASS.set(None);
            fs::write(root.join("nested/change"), [_pass]).unwrap();
        }
        for (path, stamp) in &dirs {
            if directory_stamp(path)? != *stamp {
                return None;
            }
        }
    }
    Some(missing)
}

fn persist_aliases(
    root: &Path,
    scan: &mut AliasScan,
) -> Result<Option<crate::skill_lock::SkillDirLock>, String> {
    if scan.records.is_empty() && scan.previous.is_empty() {
        return Ok(None);
    }
    let git = root.join(".git");
    fs::create_dir_all(&git).map_err(|e| e.to_string())?;
    crate::cli_lifecycle::require_real_directory(&git, "Skill 版本目录必须是真实目录")
        .map_err(|_| "Skill 版本目录必须是真实目录")?;
    // Not all writers have a managed skill id (e.g. raw library paths).
    // Serialize every read/merge/replace on a stable sibling, never the
    // ledger inode itself, which is replaced by the atomic rename.
    let lock = crate::skill_lock::acquire_file(&git.join("skillhub-private-aliases.lock"), false)?
        .ok_or("私有文件别名记录正在更新，请重试")?;
    // Only prune the exact generation we inspected. Preserve records added
    // during the walk, even if their paths weren't visible to this scan.
    let latest = read_ledger(root)?;
    if latest.iter().eq(scan.records.values()) {
        return Ok(Some(lock));
    }
    let inspected: BTreeMap<_, _> = scan.previous.iter().map(|row| (row.1, row)).collect();
    let absent = if scan.missing.is_empty() {
        BTreeSet::new()
    } else {
        confirmed_absent(root, scan.missing.clone()).unwrap_or_default()
    };
    let mut retained = Vec::new();
    for record in latest {
        if inspected.get(&record.1).copied() != Some(&record) {
            scan.records.insert(record.1, record);
        } else if scan.missing.contains(&record.1) && !absent.contains(&record.1) {
            // Retaining an unseen claim is not evidence of an active size violation.
            retained.push(record);
        }
    }
    let entries = scan.records.values().chain(&retained).collect::<Vec<_>>();
    let contents = serde_json::to_string(&entries).map_err(|e| e.to_string())?;
    crate::commands::write_private_file(&root.join(LEDGER), &contents)?;
    Ok(Some(lock))
}

fn valid_digest(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub(crate) fn is_history_path(relative: &Path) -> bool {
    relative.parent() == Some(Path::new(".skillhub"))
        && relative
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|name| {
                name.strip_prefix("version-history-")
                    .and_then(|name| name.strip_suffix(".json"))
                    .is_some_and(valid_digest)
            })
}

fn history_directory(root: &Path) -> Result<std::path::PathBuf, String> {
    let directory = root.join(".skillhub");
    crate::cli_lifecycle::require_real_directory(&directory, "版本历史目录必须是真实目录")
        .map_err(|_| "版本历史目录必须是真实目录".to_string())?;
    Ok(directory)
}

pub(crate) fn secure_history_permissions(root: &Path) -> Result<(), String> {
    let profile_path = root.join(".skillhub.json");
    let Some(bytes) = read_raw(&profile_path)? else {
        return Ok(());
    };
    fs::set_permissions(&profile_path, fs::Permissions::from_mode(0o600))
        .map_err(|error| error.to_string())?;
    crate::platform_fs::set_private_acl(&profile_path)?;
    let json: Value = serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
    if let Some(digest) = reference(&json) {
        if !valid_digest(digest) {
            return Err("Skill Profile 版本历史引用无效".into());
        }
        let directory = history_directory(root)?;
        let object = directory.join(format!("version-history-{digest}.json"));
        validate_history_file(&object)?;
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
        crate::platform_fs::set_private_acl(&directory)?;
        fs::set_permissions(&object, fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())?;
        crate::platform_fs::set_private_acl(&object)?;
    }
    Ok(())
}

fn reference(json: &Value) -> Option<&str> {
    json.pointer("/skillhub/versionMetadata/historySha256")
        .and_then(Value::as_str)
}

fn read_raw(path: &Path) -> Result<Option<Vec<u8>>, String> {
    for _ in 0..32 {
        match crate::cli_lifecycle::read_bounded_regular(path, HISTORY_BYTES) {
            Ok(bytes) => return Ok(bytes),
            Err(error) if error.is_file_generation_change() => std::thread::yield_now(),
            Err(_) => return Err("Skill Profile 无法安全读取".into()),
        }
    }
    Err("Skill Profile 在读取时发生变化，请重试".into())
}

pub(crate) fn validate_history_file(path: &Path) -> Result<(), String> {
    let relative = Path::new(".skillhub").join(path.file_name().ok_or("Invalid history path")?);
    if !is_history_path(&relative) {
        return Err("Invalid history path".into());
    }
    let bytes = read_raw(path)?.ok_or("Missing version history")?;
    let digest = format!("{:x}", Sha256::digest(&bytes));
    if path.file_name().and_then(|name| name.to_str())
        != Some(format!("version-history-{digest}.json").as_str())
    {
        return Err("Version history digest mismatch".into());
    }
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct History {
        commits: std::collections::BTreeMap<String, crate::version_policy::CommitVersion>,
        receipt_history: std::collections::BTreeMap<String, crate::version_policy::ReceiptCommit>,
        source_cards: std::collections::BTreeMap<String, String>,
        history_reviews: std::collections::BTreeMap<String, String>,
    }
    let History {
        commits,
        receipt_history,
        source_cards,
        history_reviews,
    } = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    drop((commits, receipt_history, source_cards, history_reviews));
    Ok(())
}

pub(crate) fn read(path: &Path) -> Result<Option<Vec<u8>>, String> {
    for _ in 0..32 {
        let Some(bytes) = read_raw(path)? else {
            return Ok(None);
        };
        let mut json: Value = match serde_json::from_slice(&bytes) {
            Ok(json) => json,
            // Keep the existing callers' malformed-profile classification.
            // A small malformed file needs no history recovery or merge.
            Err(_) if bytes.len() <= PROFILE_BYTES => return Ok(Some(bytes)),
            Err(_) => return Err("Skill Profile JSON 已损坏".into()),
        };
        if json
            .pointer("/skillhub/versionMetadata/historySha256")
            .is_some_and(|value| !value.is_string())
        {
            return Err("Skill Profile 版本历史引用无效".into());
        }
        // Only known, typed history maps may exceed the ordinary profile cap.
        // Do not relax limits for descriptions or arbitrary unknown fields.
        let mut core = json.clone();
        if let Some(metadata) = core
            .pointer_mut("/skillhub/versionMetadata")
            .and_then(Value::as_object_mut)
        {
            for key in MAPS.into_iter().chain(["revisions"]) {
                if metadata.remove(key).is_some_and(|value| !value.is_object()) {
                    return Err("Skill Profile 版本历史格式无效".into());
                }
            }
        }
        if serde_json::to_vec_pretty(&core)
            .map_err(|e| e.to_string())?
            .len()
            > PROFILE_BYTES
        {
            return Err("Skill Profile 超过安全读取上限".into());
        }
        if let Some(digest) = reference(&json) {
            if !valid_digest(digest) || bytes.len() > PROFILE_BYTES {
                return Err("Skill Profile 版本历史引用无效".into());
            }
            let directory = history_directory(path.parent().ok_or("Skill Profile 路径无效")?)?;
            let history_path = directory.join(format!("version-history-{digest}.json"));
            let history = read_raw(&history_path)?;
            let Some(history) = history else {
                // A reader may have captured the previous profile immediately
                // before the writer published a new reference and retired it.
                if read_raw(path)?.as_deref() != Some(bytes.as_slice()) {
                    continue;
                }
                return Err("Skill Profile 版本历史不存在".into());
            };
            if format!("{:x}", Sha256::digest(&history)) != digest {
                return Err("Skill Profile 版本历史摘要不匹配".into());
            }
            let history: Map<String, Value> =
                serde_json::from_slice(&history).map_err(|e| e.to_string())?;
            if history.len() != MAPS.len()
                || MAPS
                    .iter()
                    .any(|key| !history.get(*key).is_some_and(Value::is_object))
            {
                return Err("Skill Profile 版本历史格式无效".into());
            }
            let metadata = json
                .pointer_mut("/skillhub/versionMetadata")
                .and_then(Value::as_object_mut)
                .ok_or("Skill Profile 缺少版本元数据")?;
            if MAPS.iter().any(|key| {
                metadata
                    .get(*key)
                    .and_then(Value::as_object)
                    .is_some_and(|map| !map.is_empty())
            }) {
                return Err("Skill Profile 包含冲突的版本历史".into());
            }
            metadata.remove(REFERENCE);
            metadata.extend(history);
            serde_json::from_value::<SkillHubJson>(json.clone()).map_err(|e| e.to_string())?;
            return serde_json::to_vec(&json)
                .map(Some)
                .map_err(|e| e.to_string());
        }
        // Validate all legacy mapping values before admitting a large file.
        if bytes.len() > PROFILE_BYTES {
            serde_json::from_value::<SkillHubJson>(json).map_err(|e| e.to_string())?;
        }
        return Ok(Some(bytes));
    }
    Err("Skill Profile 在读取时发生变化，请重试".into())
}

pub(crate) fn write(root: &Path, profile: &SkillHubProfile) -> Result<(), String> {
    let path = root.join(".skillhub.json");
    let mut json = serde_json::to_value(SkillHubJson {
        version: "1.0".into(),
        skillhub: Some(profile.clone()),
    })
    .map_err(|e| e.to_string())?;
    let metadata = json
        .pointer_mut("/skillhub/versionMetadata")
        .and_then(Value::as_object_mut)
        .ok_or("Skill Profile 缺少版本元数据")?;
    let mut history = Map::new();
    for key in MAPS {
        history.insert(
            key.into(),
            metadata
                .remove(key)
                .unwrap_or_else(|| Value::Object(Map::new())),
        );
    }
    let has_history = history
        .values()
        .any(|value| value.as_object().is_some_and(|map| !map.is_empty()));
    let history = serde_json::to_string(&history).map_err(|e| e.to_string())?;
    if history.len() as u64 > HISTORY_BYTES {
        return Err("Skill Profile 版本历史超过安全上限".into());
    }
    let digest = format!("{:x}", Sha256::digest(history.as_bytes()));
    if has_history {
        metadata.insert(REFERENCE.into(), Value::String(digest.clone()));
    }
    let contents = serde_json::to_string_pretty(&json).map_err(|e| e.to_string())?;
    if contents.len() > PROFILE_BYTES {
        return Err("Skill Profile 超过安全读取上限".into());
    }
    let previous = read_raw(&path)?
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|json| {
            reference(&json)
                .filter(|s| valid_digest(s))
                .map(str::to_string)
        });
    let mut replaced = vec![path.clone()];
    if let Some(previous) = &previous {
        replaced.push(root.join(format!(".skillhub/version-history-{previous}.json")));
    }
    if has_history {
        replaced.push(root.join(format!(".skillhub/version-history-{digest}.json")));
    }
    remember_before(root, &replaced)?;
    if has_history {
        let git = root.join(".git");
        match fs::symlink_metadata(&git) {
            Ok(_) => {
                crate::cli_lifecycle::require_real_directory(&git, "Skill 版本目录必须是真实目录")
                    .map_err(|_| "Skill 版本目录必须是真实目录".to_string())?;
                crate::commands::ensure_git_excludes(root).map_err(|e| e.to_string())?;
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
        let directory = root.join(".skillhub");
        match fs::create_dir(&directory) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e.to_string()),
        }
        let directory = history_directory(root)?;
        fs::set_permissions(&directory, fs::Permissions::from_mode(0o700))
            .map_err(|e| e.to_string())?;
        crate::platform_fs::set_private_acl(&directory).map_err(|e| e.to_string())?;
        let history_path = directory.join(format!("version-history-{digest}.json"));
        // Refuse a corrupt object at a content-addressed path. Republishing
        // also restores 0600/ACLs if an external tool changed permissions.
        match read_raw(&history_path)? {
            Some(bytes) if bytes != history.as_bytes() => {
                return Err("Skill Profile 版本历史摘要不匹配".into())
            }
            _ => crate::commands::write_private_file(&history_path, &history)?,
        }
    }
    crate::commands::write_private_file(&path, &contents)?;
    // Retire only the previously referenced object, never arbitrary local
    // files or a concurrently prepared generation. Backups are self-contained.
    if let Some(previous) = previous.filter(|previous| !has_history || previous != &digest) {
        if let Ok(directory) = history_directory(root) {
            let _ = fs::remove_file(directory.join(format!("version-history-{previous}.json")));
        }
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::version_policy::{self as policy, CommitVersion, VersionReceipt};

    thread_local! {
        pub(crate) static BEFORE_PUBLISH: std::cell::Cell<Option<Box<dyn FnOnce()>>> = const { std::cell::Cell::new(None) };
        pub(super) static DURING_HASH: std::cell::Cell<Option<Box<dyn FnOnce()>>> = const { std::cell::Cell::new(None) };
        pub(super) static DURING_SCAN: std::cell::Cell<Option<(PathBuf, PathBuf, PathBuf)>> = const { std::cell::Cell::new(None) };
        pub(super) static CHANGE_AFTER_PASS: std::cell::Cell<Option<u8>> = const { std::cell::Cell::new(None) };
    }

    fn alias_fixture() -> PathBuf {
        let root = std::env::temp_dir().join(format!("alias-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        fs::write(root.join("SKILL.md"), "# Safe").unwrap();
        crate::commands::library_snapshot_at(&root, "base").unwrap();
        root
    }

    #[test]
    fn r9_in_tree_rename_during_write_keeps_detached_history() {
        let root = alias_fixture();
        let parent = root.join("siblings");
        for name in ["aaa", "middle", "zzz"] {
            fs::create_dir_all(parent.join(name)).unwrap();
        }
        let dirs: Vec<_> = fs::read_dir(parent)
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect();
        let old = dirs[2].join("manual");
        let new = dirs[0].join("manual");
        let private = root.join(".skillhub/version-history-test.json");
        fs::create_dir_all(private.parent().unwrap()).unwrap();
        fs::write(&private, [42; 453]).unwrap();
        fs::hard_link(&private, &old).unwrap();
        prepare_git_write(&root).unwrap();
        fs::remove_file(private).unwrap();
        let id = identity(&old).unwrap().0;
        DURING_SCAN.set(Some((dirs[1].clone(), old, new.clone())));
        prepare_git_write(&root).unwrap();
        assert_eq!(identity(&new).unwrap(), (id, 1));
        assert!(read_ledger(&root).unwrap().iter().any(|row| row.1 == id));
        assert_eq!(fs::read(&new).unwrap(), [42; 453]);
        fs::remove_file(new).unwrap();
        prepare_git_write(&root).unwrap();
        assert!(read_ledger(&root).unwrap().is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn r9_directory_change_in_either_pass_defers_pruning() {
        let root = alias_fixture();
        fs::create_dir(root.join("nested")).unwrap();
        let alias = root.join("manual");
        fs::hard_link(root.join(".git/HEAD"), &alias).unwrap();
        prepare_git_write(&root).unwrap();
        fs::remove_file(alias).unwrap();
        for pass in 0..2 {
            CHANGE_AFTER_PASS.set(Some(pass));
            prepare_git_write(&root).unwrap();
            assert_eq!(read_ledger(&root).unwrap().len(), 1);
            fs::remove_file(root.join("nested/change")).unwrap();
        }
        prepare_git_write(&root).unwrap();
        assert!(read_ledger(&root).unwrap().is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn r9_tracked_directory_and_file_can_replace_each_other() {
        use crate::commands::{create_numbered_snapshot_at, library_snapshot_at};
        for numbered in [false, true] {
            let root = alias_fixture();
            let docs = root.join("docs");
            let child = docs.join("child");
            let mut profile = Default::default();
            for (version, directory) in [("0.1.0", true), ("0.2.0", false), ("0.3.0", true)] {
                if directory {
                    if docs.is_file() {
                        fs::remove_file(&docs).unwrap();
                    }
                    fs::create_dir(&docs).unwrap();
                    fs::write(&child, version).unwrap();
                } else {
                    fs::remove_file(&child).unwrap();
                    fs::remove_dir(&docs).unwrap();
                    fs::write(&docs, version).unwrap();
                }
                if numbered {
                    create_numbered_snapshot_at(&root, &mut profile, version, "manual", "save")
                        .unwrap();
                } else {
                    library_snapshot_at(&root, version).unwrap();
                }
                let repo = git2::Repository::open(&root).unwrap();
                let tree = repo.head().unwrap().peel_to_tree().unwrap();
                let index = repo.index().unwrap();
                for (name, present) in [("docs", !directory), ("docs/child", directory)] {
                    let path = Path::new(name);
                    assert_eq!(index.get_path(path, 0).is_some(), present);
                    let blob = tree
                        .get_path(path)
                        .ok()
                        .and_then(|e| repo.find_blob(e.id()).ok());
                    assert_eq!(
                        blob.as_ref().map(|b| b.content()),
                        present.then_some(version.as_bytes())
                    );
                }
            }
            fs::remove_dir_all(root).unwrap();
        }
    }

    fn r8_log(root: &Path) -> PathBuf {
        let log = root.join(".git/logs/HEAD");
        let mut line = fs::read(&log).unwrap();
        line.truncate(line.iter().position(|&b| b == b'\t').unwrap() + 1);
        line.resize(153, b'x');
        line.push(b'\n');
        fs::write(&log, line).unwrap();
        log
    }

    fn r8_enlarge(path: &Path) {
        fs::OpenOptions::new()
            .write(true)
            .open(path)
            .unwrap()
            .set_len(21 * 1024 * 1024)
            .unwrap();
    }

    #[test]
    fn r8_restore_154_byte_log_resumes_freeze_and_numbered_save() {
        use crate::commands::{create_numbered_snapshot_at, frozen_version, library_package_bytes};
        let root = alias_fixture();
        let log = r8_log(&root);
        let original = fs::read(&log).unwrap();
        let id = identity(&log).unwrap().0;
        r8_enlarge(&log);
        let alias = root.join("manual");
        fs::hard_link(&log, &alias).unwrap();
        assert_eq!(library_package_bytes(&root, None).unwrap_err(), TOO_LARGE);
        fs::remove_file(alias).unwrap();
        fs::write(&log, &original).unwrap();
        assert_eq!(original.len(), 154);
        assert_eq!(identity(&log).unwrap(), (id, 1));
        fs::write(root.join("draft"), "two").unwrap();
        let freeze = frozen_version::capture_at(&root, "freeze", "0.1.0", &Default::default());
        let save =
            create_numbered_snapshot_at(&root, &mut Default::default(), "0.1.0", "manual", "save");
        assert!(freeze.is_ok() && save.is_ok(), "{freeze:?} {save:?}");
        let repo = git2::Repository::open(&root).unwrap();
        assert!(repo
            .head()
            .unwrap()
            .peel_to_tree()
            .unwrap()
            .get_name("draft")
            .is_some());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn r8_absent_oversize_identity_is_pruned() {
        let root = alias_fixture();
        let private = root.join(".git/notes");
        fs::File::create(&private).unwrap();
        r8_enlarge(&private);
        let alias = root.join("manual");
        fs::hard_link(&private, &alias).unwrap();
        assert_eq!(prepare_git_write(&root).unwrap_err(), TOO_LARGE);
        assert_eq!(read_ledger(&root).unwrap().len(), 1);
        fs::remove_file(private).unwrap();
        fs::remove_file(alias).unwrap();
        prepare_git_write(&root).unwrap();
        assert!(read_ledger(&root).unwrap().is_empty());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn r8_generated_and_local_env_files_never_become_candidates() {
        for source in [
            crate::AcquisitionSource::Local,
            crate::AcquisitionSource::Marketplace,
        ] {
            let root = alias_fixture();
            let mut profile = SkillHubProfile {
                acquisition_source: Some(source),
                ..Default::default()
            };
            fs::write(root.join("draft"), "one").unwrap();
            crate::commands::create_numbered_snapshot_at(
                &root,
                &mut profile,
                "0.1.0",
                "manual",
                "first",
            )
            .unwrap();
            fs::write(root.join("draft"), "two").unwrap();
            let ignored = [
                "__pycache__/a.pyc",
                "node_modules/x",
                "target/x",
                "nested/dist/x",
                "build/x",
                ".envrc",
                "nested/.env.local",
            ];
            for name in ignored {
                let path = root.join(name);
                fs::create_dir_all(path.parent().unwrap()).unwrap();
                fs::File::create(&path).unwrap();
                r8_enlarge(&path);
            }
            crate::commands::create_numbered_snapshot_at(
                &root,
                &mut profile,
                "0.1.1",
                "manual",
                "second",
            )
            .unwrap();
            let repo = git2::Repository::open(&root).unwrap();
            let tree = repo.head().unwrap().peel_to_tree().unwrap();
            let draft = tree.get_name("draft").unwrap();
            assert_eq!(repo.find_blob(draft.id()).unwrap().content(), b"two");
            let aliases = private_alias_set(&root).unwrap();
            for name in ignored {
                assert!(!aliases
                    .observed
                    .contains_key(&identity(&root.join(name)).unwrap().0));
                assert!(tree.get_path(Path::new(name)).is_err());
                assert!(repo.index().unwrap().get_path(Path::new(name), 0).is_none());
                assert_eq!(
                    fs::metadata(root.join(name)).unwrap().len(),
                    21 * 1024 * 1024
                );
            }
            assert!(!root.join(LEDGER).exists());
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn r8_ignored_links_do_not_initialize_git_on_retirement() {
        let root = std::env::temp_dir().join(format!("alias-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("build")).unwrap();
        let path = root.join("build/file");
        fs::write(&path, "ignored").unwrap();
        fs::hard_link(&path, root.join(".env")).unwrap();
        remember_before(&root, &[path, root.join(".env")]).unwrap();
        assert!(!root.join(".git").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn r8_ordinary_21_mib_only_hits_existing_package_limits() {
        use crate::commands as c;
        let root = alias_fixture();
        let path = root.join("ordinary.bin");
        fs::File::create(&path).unwrap();
        r8_enlarge(&path);
        for err in [
            c::library_package_bytes(&root, None).unwrap_err(),
            c::create_skill_package_from_root(&root).unwrap_err(),
            c::frozen_version::capture_at(&root, "freeze", "0.1.0", &Default::default())
                .unwrap_err(),
            c::create_numbered_snapshot_at(
                &root,
                &mut Default::default(),
                "0.1.0",
                "manual",
                "save",
            )
            .unwrap_err(),
        ] {
            assert!(err.contains("单个文件超过 20 MB"), "{err}");
        }
        c::library_snapshot_at(&root, "local only").unwrap();
        let repo = git2::Repository::open(&root).unwrap();
        let tree = repo.head().unwrap().peel_to_tree().unwrap();
        let blob = repo
            .find_blob(tree.get_name("ordinary.bin").unwrap().id())
            .unwrap();
        assert_eq!(blob.size(), 21 * 1024 * 1024);
        assert!(!root.join(LEDGER).exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn r8_private_log_excluded_from_six_outputs_until_identified() {
        use crate::commands as c;
        use base64::{engine::general_purpose::STANDARD, Engine};
        let root = alias_fixture();
        let log = r8_log(&root);
        let line = fs::read(&log).unwrap();
        fs::write(
            &log,
            line.repeat(1 + c::MAX_SKILL_FILE_BYTES as usize / line.len()),
        )
        .unwrap();
        fs::write(root.join("draft"), "two").unwrap();
        let (hash, _) =
            c::frozen_version::capture_at(&root, "freeze", "0.1.0", &Default::default()).unwrap();
        let frozen = c::frozen_version::package_at(&root, &hash).unwrap();
        let public = c::create_skill_package_from_root(&root).unwrap();
        for bytes in [
            c::library_package_bytes(&root, None).unwrap(),
            STANDARD.decode(public.base64).unwrap(),
            STANDARD.decode(frozen.package.base64).unwrap(),
        ] {
            let zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).unwrap();
            assert_eq!(zip.file_names().collect::<Vec<_>>(), ["SKILL.md", "draft"]);
        }
        c::library_snapshot_at(&root, "save").unwrap();
        let repo = git2::Repository::open(&root).unwrap();
        let frozen = repo
            .find_commit(git2::Oid::from_str(&hash).unwrap())
            .unwrap()
            .tree()
            .unwrap();
        let head = repo.head().unwrap().peel_to_tree().unwrap();
        let index = repo.index().unwrap();
        assert_eq!(index.len(), 2);
        for tree in [frozen, head] {
            assert_eq!(tree.len(), 2);
            for name in ["SKILL.md", "draft"] {
                assert_eq!(
                    tree.get_name(name).unwrap().id(),
                    index.get_path(Path::new(name), 0).unwrap().id
                );
            }
        }
        assert!(read_ledger(&root).unwrap().is_empty());
        let alias = root.join("manual");
        fs::hard_link(&log, &alias).unwrap();
        assert_eq!(
            c::library_package_bytes(&root, None).unwrap_err(),
            TOO_LARGE
        );
        fs::remove_file(&alias).unwrap();
        assert_eq!(prepare_git_write(&root).unwrap_err(), TOO_LARGE);
        assert_eq!(
            c::library_package_bytes(&root, None).err().as_deref(),
            Some(TOO_LARGE)
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn r8_recorded_detached_node_refuses_only_at_recorded_size() {
        let root = alias_fixture();
        let log = r8_log(&root);
        r8_enlarge(&log);
        let alias = root.join("manual");
        fs::hard_link(&log, &alias).unwrap();
        assert_eq!(prepare_git_write(&root).unwrap_err(), TOO_LARGE);
        fs::remove_file(&log).unwrap();
        assert_eq!(
            crate::commands::library_package_bytes(&root, None).unwrap_err(),
            TOO_LARGE
        );
        assert_eq!(prepare_git_write(&root).unwrap_err(), TOO_LARGE);
        fs::write(&alias, "ordinary").unwrap();
        crate::commands::library_package_bytes(&root, None).unwrap();
        prepare_git_write(&root).unwrap();
        assert_eq!(fs::read(&alias).unwrap(), b"ordinary");
        r8_enlarge(&alias);
        assert_eq!(prepare_git_write(&root).unwrap_err(), TOO_LARGE);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn r8_live_resize_refreshes_claim_before_detach() {
        use crate::commands::{library_package_bytes, library_snapshot_at};
        let root = alias_fixture();
        let log = r8_log(&root);
        let alias = root.join("manual");
        fs::hard_link(&log, &alias).unwrap();
        for mib in [21, 22] {
            fs::OpenOptions::new()
                .write(true)
                .open(&log)
                .unwrap()
                .set_len(mib * 1024 * 1024)
                .unwrap();
            assert_eq!(library_package_bytes(&root, None).unwrap_err(), TOO_LARGE);
        }
        fs::remove_file(log).unwrap();
        let before = policy::head(&root);
        assert!(library_snapshot_at(&root, "detached").is_err());
        assert_eq!(policy::head(&root), before);
        assert_eq!(read_ledger(&root).unwrap()[0].3, Some(22 * 1024 * 1024));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn r7_frozen_package_cannot_overwrite_concurrent_save() {
        use std::{sync::mpsc, time::Duration};
        let root = alias_fixture();
        let (hash, _) = crate::commands::frozen_version::capture_at(
            &root,
            "freeze",
            "0.1.0",
            &Default::default(),
        )
        .unwrap();
        fs::hard_link(root.join(".git/HEAD"), root.join("first")).unwrap();
        let (start, ready) = mpsc::channel();
        let (done, finished) = mpsc::channel();
        let other = root.clone();
        let save = std::thread::spawn(move || {
            ready.recv_timeout(Duration::from_secs(10)).unwrap();
            fs::hard_link(other.join(".git/config"), other.join("second")).unwrap();
            fs::write(other.join("ordinary"), "next").unwrap();
            crate::commands::library_snapshot_at(&other, "save").unwrap();
            done.send(()).ok();
        });
        BEFORE_PUBLISH.set(Some(Box::new(move || {
            start.send(()).unwrap();
            // A serialized writer must wait for this publication to finish.
            let _ = finished.recv_timeout(Duration::from_millis(500));
        })));
        let package = crate::commands::frozen_version::package_at(&root, &hash);
        save.join().unwrap();
        package.unwrap();
        assert_eq!(read_ledger(&root).unwrap().len(), 2);
        assert_eq!(private_alias_set(&root).unwrap().len(), 2);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn r7_rename_during_hash_aborts_collection_and_snapshot() {
        let root = alias_fixture();
        fs::hard_link(root.join(".git/HEAD"), root.join("a")).unwrap();
        prepare_git_write(&root).unwrap();
        let before = fs::read(root.join(".git/index")).unwrap();
        let mut refused = Vec::new();
        for (i, pair) in ["a", "b", "c", "d", "e"].windows(2).enumerate() {
            let (old, new) = (root.join(pair[0]), root.join(pair[1]));
            DURING_HASH.set(Some(Box::new(move || fs::rename(old, new).unwrap())));
            refused.push(match i {
                0 => crate::commands::library_package_bytes(&root, None).is_err(),
                1 => crate::commands::library_tree_files(&root).is_err(),
                2 => crate::commands::library_snapshot_at(&root, "save").is_err(),
                _ => crate::commands::frozen_version::capture_at(
                    &root,
                    "freeze",
                    "0.1.0",
                    &Default::default(),
                )
                .is_err(),
            });
        }
        assert_eq!(refused, [true; 4]);
        assert!(fs::read(root.join(".git/index")).unwrap() == before);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn r7_oversize_history_and_log_remain_unverifiable_after_detach() {
        for name in [".skillhub/history", ".git/logs/HEAD"] {
            let root = alias_fixture();
            let path = root.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            let len = crate::commands::MAX_SKILL_FILE_BYTES + 1;
            fs::File::create(&path).unwrap().set_len(len).unwrap();
            let alias = root.join("manual");
            fs::hard_link(&path, &alias).unwrap();
            let id = identity(&alias).unwrap().0;
            let before = fs::read(root.join(".git/index")).unwrap();
            assert!(crate::commands::library_package_bytes(&root, None).is_err());
            assert!(read_ledger(&root).unwrap().iter().any(|r| r.1 == id));
            remember_before(&root, std::slice::from_ref(&path)).unwrap();
            assert!(read_ledger(&root)
                .unwrap()
                .iter()
                .any(|r| r.1 == id && r.2.is_none() && r.3 == Some(len)));
            for detached in [false, true] {
                if detached {
                    fs::remove_file(&path).unwrap();
                    fs::rename(&alias, root.join("moved")).unwrap();
                }
                assert!(crate::commands::library_package_bytes(&root, None).is_err());
                assert!(crate::commands::library_snapshot_at(&root, "save").is_err());
                assert!(fs::read(root.join(".git/index")).unwrap() == before);
            }
            assert_eq!(identity(&root.join("moved")).unwrap().0, id);
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn r7_checked_reads_refuse_late_swaps_and_unverified_rewrites() {
        let root = alias_fixture();
        let ordinary = root.join("ordinary");
        let alias = root.join("alias");
        fs::hard_link(root.join(".git/HEAD"), &alias).unwrap();
        prepare_git_write(&root).unwrap();
        let len = fs::metadata(&alias).unwrap().len() as usize;
        fs::write(&ordinary, vec![b'x'; len]).unwrap();
        let files = crate::commands::library_tree_files(&root).unwrap();
        let file = files.iter().find(|f| f.path == "ordinary").unwrap();
        fs::rename(&ordinary, root.join("safe")).unwrap();
        fs::rename(&alias, &ordinary).unwrap();
        assert!(file.read().is_err());
        let aliases = private_alias_set(&root).unwrap();
        fs::write(&ordinary, vec![b'y'; len]).unwrap();
        assert!(aliases.candidate(Path::new("ordinary")).is_err());
        assert!(crate::commands::library_package_bytes(&root, None).is_err());
        prepare_git_write(&root).unwrap();
        assert!(crate::commands::library_package_bytes(&root, None).is_ok());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn r7_dotless_i_does_not_hide_tracked_ordinary_file() {
        let root = alias_fixture();
        fs::write(root.join("i.txt"), "ordinary").unwrap();
        crate::commands::library_snapshot_at(&root, "track").unwrap();
        fs::hard_link(root.join(".git/HEAD"), root.join("ı.txt")).unwrap();
        assert!(!same_node(&root.join("i.txt"), &root.join("ı.txt")));
        crate::commands::library_snapshot_at(&root, "next").unwrap();
        let repo = git2::Repository::open(&root).unwrap();
        let tree = repo.head().unwrap().peel_to_tree().unwrap();
        let index = repo.index().unwrap();
        let files = crate::commands::library_tree_files(&root).unwrap();
        for (name, included) in [("i.txt", true), ("ı.txt", false)] {
            assert_eq!(tree.get_name(name).is_some(), included);
            assert_eq!(index.get_path(Path::new(name), 0).is_some(), included);
            assert_eq!(files.iter().any(|f| f.path == name), included);
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn snapshot_excludes_a_hardlink_to_the_current_referenced_history_object() {
        let root =
            std::env::temp_dir().join(format!("private-history-hardlink-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let mut profile = SkillHubProfile::default();
        profile
            .version_metadata
            .source_cards
            .insert("current".into(), "private digest".into());
        write(&root, &profile).unwrap();
        let object = fs::read_dir(root.join(".skillhub"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        let original = fs::read(&object).unwrap();
        let profile_bytes = fs::read(root.join(".skillhub.json")).unwrap();
        fs::hard_link(&object, root.join("ordinary-history.txt")).unwrap();
        fs::write(root.join("SKILL.md"), "# Safe").unwrap();
        crate::commands::library_snapshot_at(&root, "exclude history alias").unwrap();
        let repo = git2::Repository::open(&root).unwrap();
        assert!(repo
            .head()
            .unwrap()
            .peel_to_tree()
            .unwrap()
            .get_name("ordinary-history.txt")
            .is_none());
        assert!(repo
            .index()
            .unwrap()
            .get_path(Path::new("ordinary-history.txt"), 0)
            .is_none());
        assert_eq!(fs::read(&object).unwrap(), original);
        assert_eq!(
            fs::read(root.join("ordinary-history.txt")).unwrap(),
            original
        );
        assert_eq!(
            fs::read(root.join(".skillhub.json")).unwrap(),
            profile_bytes
        );
        assert_eq!(
            serde_json::from_slice::<SkillHubJson>(
                &read(&root.join(".skillhub.json")).unwrap().unwrap()
            )
            .unwrap()
            .skillhub
            .unwrap()
            .version_metadata,
            profile.version_metadata
        );
        drop(repo);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn git_write_detaches_shared_metadata_once_without_changing_modes() {
        let root = std::env::temp_dir().join(format!("git-metadata-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        write(&root, &SkillHubProfile::default()).unwrap();
        assert!(!root.join(".git").exists());
        let git = root.join(".git");
        let files = [
            "HEAD",
            "index",
            "packed-refs",
            "refs/heads/topic/sub",
            "logs/HEAD",
            "logs/refs/heads/topic/sub",
        ];
        for (i, name) in files.iter().enumerate() {
            let path = git.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, name).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
            fs::hard_link(&path, root.join(format!("alias-{i}"))).unwrap();
        }
        prepare_git_write(&root).unwrap();
        let first = identity(&root.join(LEDGER)).unwrap();
        prepare_git_write(&root).unwrap();
        assert_eq!(first, identity(&root.join(LEDGER)).unwrap());
        for (i, name) in files.iter().enumerate() {
            let path = git.join(name);
            let alias = root.join(format!("alias-{i}"));
            assert!(!same_node(&path, &alias));
            assert_eq!(fs::read(&path).unwrap(), name.as_bytes());
            assert_eq!(
                fs::metadata(&path).unwrap().permissions(),
                fs::metadata(&alias).unwrap().permissions()
            );
        }
        assert_eq!(private_alias_set(&root).unwrap().len(), files.len());
        for dir in ["logs", "refs"] {
            fs::rename(git.join(dir), git.join(dir.to_uppercase())).unwrap();
        }
        // On case-insensitive volumes the repository itself can change spelling.
        if root.join(".GIT").exists() {
            fs::rename(&git, root.join(".GIT")).unwrap();
        }
        for name in [
            "LOGS/HEAD",
            "REFS/heads/topic/sub",
            "INFO/ATTRIBUTES",
            "Config",
        ] {
            let path = git.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, name).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
            let alias = root.join("mixed-case");
            fs::hard_link(&path, &alias).unwrap();
            prepare_git_write(&root).unwrap();
            assert!(!same_node(&path, &alias), "{name}");
            assert_eq!(
                fs::metadata(&path).unwrap().permissions(),
                fs::metadata(&alias).unwrap().permissions()
            );
            assert_eq!(fs::read(&alias).unwrap(), name.as_bytes());
            fs::remove_file(alias).unwrap();
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn detached_alias_matches_normalized_ancestors() {
        let root = std::env::temp_dir().join(format!("alias-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join(".git/HEAD"), "private").unwrap();
        fs::hard_link(root.join(".git/HEAD"), root.join("e\u{301}.txt")).unwrap();
        // On case-sensitive volumes these spellings must actually refer to
        // the same file. On APFS the existing directory entry already does.
        for spelling in ["E\u{301}.TXT", "É.txt"] {
            if !root.join(spelling).exists() {
                fs::hard_link(root.join(".git/HEAD"), root.join(spelling)).unwrap();
            }
        }
        prepare_git_write(&root).unwrap();
        let aliases = private_alias_set(&root).unwrap();
        for path in ["é.txt", "E\u{301}.TXT", "É.txt/sub"] {
            assert!(is_reserved_path_at(&aliases, path.as_bytes()), "{path}");
        }
        assert!(!is_reserved_path_at(&aliases, b"e.txt"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn alias_ledger_merges_concurrent_additions_and_prunes_only_verified_changes() {
        let root = std::env::temp_dir().join(format!("merge-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join(".git")).unwrap();
        let head = root.join(".git/HEAD");
        fs::write(&head, "first").unwrap();
        let draft = root.join(".restore-notes");
        fs::hard_link(&head, &draft).unwrap();
        let mut earlier = scan_aliases(&root, true).unwrap();
        let second = root.join("second");
        fs::write(root.join(".git/config"), "other").unwrap();
        fs::hard_link(root.join(".git/config"), &second).unwrap();
        prepare_git_write(&root).unwrap();
        persist_aliases(&root, &mut earlier).unwrap();
        assert_eq!(read_ledger(&root).unwrap().len(), 2);
        fs::create_dir_all(root.join(".skillhub")).unwrap();
        let mut current = draft;
        for hidden in [".skillhub/notes", ".git/notes", ".restore-notes"] {
            let path = root.join(hidden);
            fs::rename(current, &path).unwrap();
            current = path;
            prepare_git_write(&root).unwrap();
            assert_eq!(read_ledger(&root).unwrap().len(), 2);
        }
        fs::rename(current, root.join("first")).unwrap();
        assert_eq!(private_alias_set(&root).unwrap().len(), 2);
        fs::remove_file(second).unwrap();
        prepare_git_write(&root).unwrap();
        assert_eq!(read_ledger(&root).unwrap().len(), 1);
        assert_eq!(fs::read(root.join("first")).unwrap(), b"first");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn alias_digest_rejects_oversized_files() {
        let file = std::env::temp_dir().join(format!("oversize-{}", uuid::Uuid::new_v4()));
        fs::File::create(&file)
            .unwrap()
            .set_len(crate::commands::MAX_SKILL_FILE_BYTES + 1)
            .unwrap();
        let result = alias_digest(
            &file,
            identity(&file).unwrap().0,
            fs::metadata(&file).unwrap().len(),
        );
        fs::remove_file(file).unwrap();
        assert!(result.is_err());
    }

    #[test]
    fn reused_alias_id_with_new_bytes_is_ordinary_content() {
        let root = std::env::temp_dir().join(format!("reused-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join("SKILL.md"), "# Safe").unwrap();
        let alias = root.join("manual.txt");
        fs::write(root.join(".git/HEAD"), "private").unwrap();
        fs::hard_link(root.join(".git/HEAD"), &alias).unwrap();
        prepare_git_write(&root).unwrap();
        let id = identity(&alias).unwrap();
        assert_eq!(id.1, 1);
        // A pre-digest ledger still protects the original name and is
        // upgraded before a later rename.
        let legacy = serde_json::to_vec(&[(b"manual.txt".as_slice(), id.0)]).unwrap();
        fs::write(root.join(LEDGER), legacy).unwrap();
        prepare_git_write(&root).unwrap();
        let rows: Value = serde_json::from_slice(&fs::read(root.join(LEDGER)).unwrap()).unwrap();
        assert_eq!(rows[0][3], 7);
        assert_eq!(
            rows[0][2],
            serde_json::json!(Sha256::digest(b"private").to_vec())
        );
        let moved = root.join("moved.txt");
        fs::rename(&alias, &moved).unwrap();
        assert!(private_alias_set(&root)
            .unwrap()
            .contains_key(Path::new("moved.txt")));
        fs::rename(moved, &alias).unwrap();
        fs::write(&alias, "ordinary").unwrap();
        assert_eq!(identity(&alias).unwrap(), id);
        assert!(private_alias_set(&root).unwrap().is_empty());
        prepare_git_write(&root).unwrap();
        let rows: Value = serde_json::from_slice(&fs::read(root.join(LEDGER)).unwrap()).unwrap();
        assert_eq!(rows, serde_json::json!([]));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn snapshot_remembers_private_aliases_before_git_replaces_internal_nodes() {
        let root =
            std::env::temp_dir().join(format!("private-git-hardlink-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        git2::Repository::init(&root).unwrap();
        let original = fs::read(root.join(".git/config")).unwrap();
        fs::hard_link(root.join(".git/config"), root.join("ordinary-config.txt")).unwrap();
        fs::write(root.join("SKILL.md"), "# Safe").unwrap();
        crate::commands::library_snapshot_at(&root, "exclude pre-init Git alias").unwrap();
        assert_eq!(
            fs::read(root.join("ordinary-config.txt")).unwrap(),
            original
        );
        assert!(root.join(".git/config").is_file());
        let repo = git2::Repository::open(&root).unwrap();
        assert!(repo
            .head()
            .unwrap()
            .peel_to_tree()
            .unwrap()
            .get_name("ordinary-config.txt")
            .is_none());
        assert!(repo
            .index()
            .unwrap()
            .get_path(Path::new("ordinary-config.txt"), 0)
            .is_none());
        drop(repo);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn private_aliases_survive_config_and_history_rotation_but_not_file_replacement() {
        let mut leaks = Vec::new();
        for setup in ["raw", "preinit", "tracked"] {
            let root = std::env::temp_dir().join(format!("aliases-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&root).unwrap();
            fs::write(root.join("SKILL.md"), "# Safe").unwrap();
            let mut profile = SkillHubProfile::default();
            profile
                .version_metadata
                .source_cards
                .insert("initial".into(), "fixture".into());
            write(&root, &profile).unwrap();
            let object = fs::read_dir(root.join(".skillhub"))
                .unwrap()
                .next()
                .unwrap()
                .unwrap()
                .path();
            fs::hard_link(&object, root.join("history")).unwrap();
            let history = fs::read(&object).unwrap();
            write(&root, &SkillHubProfile::default()).unwrap();
            assert!(!object.exists());
            let repo = git2::Repository::init(&root).unwrap();
            fs::hard_link(root.join(".git/config"), root.join("config")).unwrap();
            let config = fs::read(root.join("config")).unwrap();
            if setup == "tracked" {
                let mut index = repo.index().unwrap();
                index.add_path(Path::new("config")).unwrap();
                index.write().unwrap();
            } else if setup == "preinit" {
                policy::init_repository(&root).unwrap();
            }
            drop(repo);
            for (private, alias) in [
                ("nested/.skillhub/file", "nested-private"),
                ("nested/.git/file", "nested-git"),
                (".git/info/exclude", "legacy-exclude"),
                ("nested/.skillhub.json", "nested-profile"),
                #[cfg(unix)]
                ("nested/.skillhub/another", r"literal\backslash"),
            ] {
                fs::create_dir_all(root.join(private).parent().unwrap()).unwrap();
                fs::write(root.join(private), alias).unwrap();
                fs::hard_link(root.join(private), root.join(alias)).unwrap();
            }
            for round in 1..=2 {
                fs::write(root.join("normal"), round.to_string()).unwrap();
                crate::commands::library_snapshot_at(&root, "save").unwrap();
                let repo = git2::Repository::open(&root).unwrap();
                let tree = repo.head().unwrap().peel_to_tree().unwrap();
                for name in [
                    "history",
                    "config",
                    "nested-private",
                    "nested-profile",
                    "nested-git",
                    "legacy-exclude",
                    r"literal\backslash",
                ] {
                    if tree.get_name(name).is_some()
                        || repo.index().unwrap().get_path(Path::new(name), 0).is_some()
                    {
                        leaks.push(format!("{setup}/{round}/{name}"));
                    }
                }
                assert_eq!(fs::read(root.join("history")).unwrap(), history);
                assert_eq!(fs::read(root.join("config")).unwrap(), config);
                assert_eq!(
                    fs::read(root.join("legacy-exclude")).unwrap(),
                    b"legacy-exclude"
                );
                assert!(tree.get_name("normal").is_some());
            }
            fs::rename(root.join("config"), root.join(".git/old-config")).unwrap();
            fs::write(root.join("config"), "ordinary").unwrap();
            crate::commands::library_snapshot_at(&root, "ordinary replacement").unwrap();
            assert!(git2::Repository::open(&root)
                .unwrap()
                .head()
                .unwrap()
                .peel_to_tree()
                .unwrap()
                .get_name("config")
                .is_some());
            fs::remove_dir_all(root).unwrap();
        }
        assert!(leaks.is_empty(), "{leaks:?}");
    }

    #[test]
    fn concurrent_atomic_generations_never_mix_or_fail_transient_reads() {
        let root =
            std::env::temp_dir().join(format!("history-generations-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let profiles = [0, 1].map(|generation| {
            let mut profile = SkillHubProfile {
                description: Some(format!("generation-{generation}")),
                ..Default::default()
            };
            profile.version_metadata.high_water = generation;
            profile.version_metadata.source_cards.insert(
                "generation".into(),
                generation.to_string().repeat(16 * 1024),
            );
            profile
                .version_metadata
                .history_reviews
                .insert("generation".into(), generation.to_string());
            profile
        });
        write(&root, &profiles[0]).unwrap();
        let barrier = std::sync::Barrier::new(4);
        std::thread::scope(|threads| {
            threads.spawn(|| {
                barrier.wait();
                for index in 0..1000 {
                    write(&root, &profiles[index % 2]).unwrap();
                }
            });
            for _ in 0..3 {
                threads.spawn(|| {
                    barrier.wait();
                    for _ in 0..800 {
                        let bytes = read(&root.join(".skillhub.json"))
                            .expect("legal atomic generation must read")
                            .unwrap();
                        let actual: SkillHubJson = serde_json::from_slice(&bytes).unwrap();
                        let actual = actual.skillhub.unwrap();
                        let expected = &profiles[actual.version_metadata.high_water as usize];
                        assert_eq!(actual.description, expected.description);
                        assert_eq!(actual.version_metadata, expected.version_metadata);
                    }
                });
            }
        });
        // A truly missing history object is still an error after the writer
        // stops; the retries do not turn damage into an empty history.
        for entry in fs::read_dir(root.join(".skillhub")).unwrap() {
            fs::remove_file(entry.unwrap().path()).unwrap();
        }
        assert!(read(&root.join(".skillhub.json"))
            .unwrap_err()
            .contains("不存在"));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn separating_history_does_not_reduce_the_payload_file_budget() {
        let root =
            std::env::temp_dir().join(format!("history-file-budget-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        for i in 0..crate::cli_lifecycle::MAX_TREE_FILES - 1 {
            fs::write(root.join(format!("file-{i}")), "").unwrap();
        }
        let mut profile = SkillHubProfile::default();
        profile
            .version_metadata
            .source_cards
            .insert("hash".into(), "digest".into());
        write(&root, &profile).unwrap();
        assert!(
            !root.join(".git").exists(),
            "a profile write must not initialize Git"
        );
        assert!(crate::cli_lifecycle::summarize_tree(&root).is_ok());
        fs::write(root.join("one-file-too-many"), "").unwrap();
        assert!(crate::cli_lifecycle::summarize_tree(&root).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    pub(crate) fn numbered_fixture(root: &Path, profile: &mut SkillHubProfile) {
        for i in 0..8 {
            let path = root.join(format!("script-{i}-{}.sh", "x".repeat(110)));
            fs::write(&path, "#!/bin/sh\ntrue\n").unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        }
        for ordinal in 0..1000 {
            fs::write(root.join("SKILL.md"), format!("# Snapshot {ordinal}\n")).unwrap();
            crate::commands::create_skill_snapshot_at_path(root, &format!("snapshot {ordinal}"))
                .unwrap();
            let hash = policy::head(root).unwrap();
            let repository = git2::Repository::open(root).unwrap();
            let commit = repository
                .find_commit(git2::Oid::from_str(&hash).unwrap())
                .unwrap();
            let content = policy::commit_content(&repository, &commit).unwrap();
            let label = policy::label(ordinal).unwrap();
            let receipt = VersionReceipt {
                receipt_id: uuid::Uuid::new_v4().to_string(),
                label: label.clone(),
                card_sha256: "b".repeat(64),
                formal_version_id: None,
                formal_label: None,
            };
            let mapping = CommitVersion {
                label: label.clone(),
                original_label: label,
                content,
                receipt: Some(receipt.clone()),
                formal_version_id: None,
                pending: None,
            };
            profile
                .version_metadata
                .commits
                .insert(hash.clone(), mapping.clone());
            profile.version_metadata.receipt_history.insert(
                receipt.receipt_id.clone(),
                policy::ReceiptCommit {
                    git_hash: hash.clone(),
                    mapping,
                },
            );
            profile
                .version_metadata
                .source_cards
                .insert(hash.clone(), "c".repeat(64));
            profile
                .version_metadata
                .history_reviews
                .insert(format!("retired-{hash}"), "d".repeat(64));
            profile.version_metadata.current_receipt = Some(receipt);
            if matches!(ordinal, 749 | 999) {
                profile.version_metadata.high_water = ordinal;
                profile.version = policy::label(ordinal).unwrap();
                crate::commands::library_write_profile(root, profile).unwrap();
                assert!(
                    fs::metadata(root.join(".skillhub.json")).unwrap().len() < PROFILE_BYTES as u64
                );
                assert_eq!(
                    crate::commands::library_read_profile_readonly(root)
                        .unwrap()
                        .version_metadata,
                    profile.version_metadata
                );
            }
        }
        profile.version_metadata.high_water = 999;
        profile.version = "9.9.9".into();
    }

    #[test]
    fn private_history_is_bounded_tamper_evident_and_backups_are_self_contained() {
        let base = std::env::temp_dir().join(format!("history-storage-{}", uuid::Uuid::new_v4()));
        let root = base.join("skills/demo");
        fs::create_dir_all(&root).unwrap();
        let mut profile = SkillHubProfile::default();
        profile
            .version_metadata
            .source_cards
            .insert("hash".into(), "a".repeat(2 * 1024 * 1024));
        write(&root, &profile).unwrap();
        let history = fs::read_dir(root.join(".skillhub"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        assert!(validate_history_file(&history).is_ok());
        #[cfg(unix)]
        {
            assert_eq!(
                fs::metadata(&history).unwrap().permissions().mode() & 0o777,
                0o600
            );
            assert_eq!(
                fs::metadata(root.join(".skillhub.json"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }
        let before = read(&root.join(".skillhub.json")).unwrap().unwrap();
        crate::commands::write_version_profile_at(&root, &profile).unwrap();
        let backup = fs::read_dir(base.join("version-metadata-backups"))
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        assert_eq!(fs::read(&backup).unwrap(), before);
        assert!(
            serde_json::from_slice::<SkillHubJson>(&before)
                .unwrap()
                .skillhub
                .unwrap()
                .version_metadata
                == profile.version_metadata
        );
        let files = std::collections::BTreeSet::new();
        crate::local_storage::full_directory_audit(&root, &files).unwrap();
        fs::write(root.join(".skillhub/unknown"), "unmanaged").unwrap();
        assert!(crate::local_storage::full_directory_audit(&root, &files).is_err());
        fs::remove_file(root.join(".skillhub/unknown")).unwrap();
        let bytes = fs::read(&history).unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(&history)
            .unwrap()
            .set_len(HISTORY_BYTES + 1)
            .unwrap();
        assert!(read(&root.join(".skillhub.json")).is_err());
        fs::write(&history, &bytes).unwrap();
        fs::write(&history, "{}").unwrap();
        assert!(read(&root.join(".skillhub.json")).is_err());
        fs::write(&history, bytes).unwrap();
        let mut invalid = profile.clone();
        invalid.description = Some("x".repeat(PROFILE_BYTES));
        assert!(write(&root, &invalid).is_err());
        assert_eq!(read(&root.join(".skillhub.json")).unwrap().unwrap(), before);
        #[cfg(unix)]
        {
            let outside = base.join("outside");
            fs::rename(&history, &outside).unwrap();
            std::os::unix::fs::symlink(&outside, &history).unwrap();
            assert!(read(&root.join(".skillhub.json")).is_err());
            assert!(write(&root, &profile).is_err());
            fs::remove_file(&history).unwrap();
            fs::rename(outside, history).unwrap();
            let outside = base.join("outside-dir");
            fs::rename(root.join(".skillhub"), &outside).unwrap();
            std::os::unix::fs::symlink(&outside, root.join(".skillhub")).unwrap();
            assert!(read(&root.join(".skillhub.json")).is_err());
            assert!(write(&root, &profile).is_err());
        }
        fs::remove_dir_all(base).unwrap();
    }
}
