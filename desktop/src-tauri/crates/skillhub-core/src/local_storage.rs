//! Cache removal is a verified, recoverable rename, never an account deletion.
use crate::{
    library_sync::{
        api::{HttpLibraryApi, LibraryApi},
        index::SyncIndex,
    },
    runtime_env::{self as runtime, RuntimeSession},
    workspace::WorkspacePaths,
    workspace_migration::{fingerprint, now, RETENTION_SECONDS},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
};

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sizes {
    sources: u64,
    projections: u64,
    trash: u64,
    backups: u64,
    other: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    id: String,
    label: String,
    status: String,
    bytes: u64,
    sizes: Sizes,
    reasons: Vec<String>,
    digest: Option<String>,
    verified_at: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    generation: u64,
    total: u64,
    verified_cleanable: u64,
    quarantined: u64,
    sizes: Sizes,
    accounts: Vec<Account>,
    quarantines: Vec<Quarantine>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Quarantine {
    id: String,
    user_id: String,
    space_id: String,
    created_at: u64,
    retain_until: u64,
    bytes: u64,
    objects: BTreeMap<String, String>,
    status: String,
}

pub(crate) fn is_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

#[cfg(unix)]
pub(crate) fn file_identity(path: &Path, metadata: &fs::Metadata) -> Result<(u64, u64), String> {
    use std::os::unix::fs::MetadataExt;
    let _ = path;
    Ok((metadata.dev(), metadata.ino()))
}

#[cfg(windows)]
pub(crate) fn file_identity(path: &Path, _metadata: &fs::Metadata) -> Result<(u64, u64), String> {
    use std::{
        mem::MaybeUninit,
        os::windows::{fs::OpenOptionsExt, io::AsRawHandle},
    };
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_FLAG_OPEN_REPARSE_POINT,
    };
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|_| "Unable to measure storage file")?;
    let mut info = MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) } == 0 {
        return Err("Unable to identify storage file".into());
    }
    let info = unsafe { info.assume_init() };
    Ok((
        u64::from(info.dwVolumeSerialNumber),
        (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
    ))
}

pub(crate) fn measure(root: &Path, seen: &mut BTreeSet<(u64, u64)>) -> Result<u64, String> {
    if fs::symlink_metadata(root).is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound) {
        return Ok(0);
    }
    let mut size: u64 = 0;
    let mut walk = walkdir::WalkDir::new(root)
        .follow_links(false)
        .sort_by_file_name()
        .into_iter();
    while let Some(entry) = walk.next() {
        let entry = entry.map_err(|_| "Storage contains an unreadable directory")?;
        let metadata = fs::symlink_metadata(entry.path())
            .map_err(|_| "Storage contains an unreadable file")?;
        if is_link(&metadata) {
            if entry.file_type().is_dir() {
                walk.skip_current_dir();
            }
            continue;
        }
        if metadata.is_file() && seen.insert(file_identity(entry.path(), &metadata)?) {
            size = size
                .checked_add(metadata.len())
                .ok_or("Storage size overflow")?;
        }
    }
    Ok(size)
}

pub(crate) fn sizes(root: &Path) -> Result<(Sizes, u64), String> {
    let mut seen = BTreeSet::new();
    let mut sizes = Sizes::default();
    let mut objects = Vec::new();
    let mut walk = walkdir::WalkDir::new(root)
        .follow_links(false)
        .sort_by_file_name()
        .into_iter();
    while let Some(entry) = walk.next() {
        let entry = entry.map_err(|_| "Storage contains an unreadable directory")?;
        let metadata = fs::symlink_metadata(entry.path())
            .map_err(|_| "Storage contains an unreadable file")?;
        if is_link(&metadata) {
            if entry.file_type().is_dir() {
                walk.skip_current_dir();
            }
            continue;
        }
        if !metadata.is_file() {
            continue;
        }
        let relative = entry
            .path()
            .strip_prefix(root)
            .map_err(|_| "Invalid storage path")?;
        let category = relative
            .components()
            .find_map(|component| match component.as_os_str().to_str() {
                Some("quarantine") => Some(4),
                Some("migration-backups" | "adoption-backups" | "backups" | "staging") => Some(3),
                Some("skills") => Some(0),
                Some("projections") => Some(1),
                Some("trash") => Some(2),
                _ => None,
            })
            .unwrap_or(4);
        objects.push((category, entry.path().to_path_buf(), metadata));
    }
    objects.sort_by(|a, b| (&a.0, &a.1).cmp(&(&b.0, &b.1)));
    for (category, path, metadata) in objects {
        if !seen.insert(file_identity(&path, &metadata)?) {
            continue;
        }
        let size = match category {
            0 => &mut sizes.sources,
            1 => &mut sizes.projections,
            2 => &mut sizes.trash,
            3 => &mut sizes.backups,
            _ => &mut sizes.other,
        };
        *size = size
            .checked_add(metadata.len())
            .ok_or("Storage size overflow")?;
    }
    let total = sizes
        .sources
        .saturating_add(sizes.projections)
        .saturating_add(sizes.trash)
        .saturating_add(sizes.backups)
        .saturating_add(sizes.other);
    Ok((sizes, total))
}

pub(crate) fn git_audit(root: &Path) -> Result<(), String> {
    let git = root.join(".git");
    if !git.exists() {
        return Ok(());
    }
    let repo = crate::skill_repository::SkillRepository::open(root)
        .map_err(|_| "Git repository is unreadable")?;
    let mut options = git2::StatusOptions::new();
    options
        .include_untracked(true)
        .recurse_untracked_dirs(true)
        .include_ignored(true)
        .recurse_ignored_dirs(true);
    let statuses = repo
        .statuses(Some(&mut options))
        .map_err(|_| "Git status could not be verified")?;
    if statuses.iter().any(|entry| {
        entry.path().ok().is_none_or(|path| {
            !crate::profile_storage::is_restore_path(Path::new(path))
                && path != ".skillhub.json"
                && path != ".skillhub/"
                && !crate::profile_storage::is_history_path(Path::new(path))
        }) && entry.status() != git2::Status::CURRENT
    }) {
        return Err("Uncommitted, ignored or untracked local files".into());
    }
    let mut upstreams = Vec::new();
    for branch in repo
        .branches(Some(git2::BranchType::Local))
        .map_err(|_| "Git history is unreadable")?
    {
        let (branch, _) = branch.map_err(|_| "Git branch is unreadable")?;
        let head = branch
            .get()
            .peel_to_commit()
            .map_err(|_| "Git branch is unreadable")?
            .id();
        let upstream = branch
            .upstream()
            .map_err(|_| "Local Git commits have not been pushed")?
            .get()
            .peel_to_commit()
            .map_err(|_| "Git upstream is unreadable")?
            .id();
        if head != upstream
            && !repo
                .graph_descendant_of(upstream, head)
                .map_err(|_| "Git ancestry could not be verified")?
        {
            return Err("Local Git commits have not been pushed".into());
        }
        upstreams.push(upstream);
    }
    if upstreams.is_empty() {
        return Err("Local Git history has no verified upstream".into());
    }
    for reference in repo
        .references()
        .map_err(|_| "Git references are unreadable")?
    {
        let reference = reference.map_err(|_| "Git reference is unreadable")?;
        let name = reference.name().map_err(|_| "Unknown Git reference")?;
        if name.starts_with("refs/remotes/") {
            continue;
        }
        if !name.starts_with("refs/heads/") && !name.starts_with("refs/tags/") {
            return Err("Local-only Git reference".into());
        }
        let commit = reference
            .peel_to_commit()
            .map_err(|_| "Git reference cannot be verified")?
            .id();
        let mut pushed = false;
        for upstream in &upstreams {
            pushed |= commit == *upstream
                || repo
                    .graph_descendant_of(*upstream, commit)
                    .map_err(|_| "Git ancestry could not be verified")?;
        }
        if !pushed {
            return Err("Local Git history has not been pushed".into());
        }
    }
    Ok(())
}

pub(crate) fn full_directory_audit(
    root: &Path,
    cloud_files: &BTreeSet<PathBuf>,
) -> Result<(), String> {
    let mut directories = BTreeSet::from([PathBuf::new()]);
    for file in cloud_files {
        let mut parent = file.parent();
        while let Some(path) = parent {
            directories.insert(path.to_path_buf());
            parent = path.parent();
        }
    }
    for entry in walkdir::WalkDir::new(root)
        .follow_links(false)
        .sort_by_file_name()
    {
        let entry = entry.map_err(|_| "Unreadable local object")?;
        let relative = entry
            .path()
            .strip_prefix(root)
            .map_err(|_| "Invalid local object")?;
        let metadata = fs::symlink_metadata(entry.path()).map_err(|_| "Unreadable local object")?;
        if is_link(&metadata) || (!metadata.is_file() && !metadata.is_dir()) {
            return Err("Symbolic link or unsupported local object".into());
        }
        if crate::profile_storage::is_restore_path(relative) {
            continue;
        }
        if entry
            .file_name()
            .to_str()
            .is_some_and(|name| name == ".env" || name.starts_with(".env."))
        {
            return Err("Local environment file".into());
        }
        if relative.starts_with(".git") {
            continue;
        }
        if metadata.is_dir()
            && relative != Path::new(".skillhub")
            && !directories.contains(relative)
        {
            return Err("Unknown local directory".into());
        }
        if metadata.is_file()
            && relative != Path::new(".skillhub.json")
            && !crate::profile_storage::is_history_path(relative)
            && !cloud_files.contains(relative)
        {
            return Err("Unknown or ignored local file".into());
        }
        if metadata.is_file() {
            if crate::profile_storage::is_history_path(relative) {
                crate::profile_storage::validate_history_file(entry.path())?;
            }
            fs::File::open(entry.path()).map_err(|_| "Unreadable local file")?;
        }
    }
    git_audit(root)
}

pub(crate) fn account_digest(root: &Path, index: &Path) -> Result<String, String> {
    let mut hash = Sha256::new();
    for name in ["skills", "projections"] {
        let path = root.join(name);
        hash.update(name);
        if fs::symlink_metadata(&path).is_ok() {
            hash.update(fingerprint(&path)?);
        }
    }
    hash.update(fingerprint(index)?);
    Ok(format!("{:x}", hash.finalize()))
}

pub(crate) fn audit_local(
    home: &Path,
    target: &RuntimeSession,
    source_url: bool,
) -> Result<(SyncIndex, String), String> {
    let paths = WorkspacePaths::new(home, target)?;
    let index_path = target
        .storage_root(home)
        .join("library-sync")
        .join(target.user_id())
        .join("index.json");
    let index: SyncIndex = runtime::read_private_json(&index_path)
        .map_err(|_| "Sync metadata is missing or unreadable")?;
    if index.version != crate::library_sync::index::INDEX_VERSION
        || index.user_id != target.user_id()
    {
        return Err("Sync metadata belongs to another account".into());
    }
    if !index.operations.is_empty() {
        return Err("Sync is blocked or in progress".into());
    }
    let before = account_digest(&paths.root(), &index_path)?;
    let entries = fs::read_dir(paths.skills()).map_err(|_| "Skill cache is unreadable")?;
    let mut count = 0;
    let mut reasons = Vec::new();
    for (ordinal, entry) in entries.enumerate() {
        let entry = entry.map_err(|_| "Skill cache is unreadable")?;
        let audit = (|| -> Result<(), String> {
            let id = entry
                .file_name()
                .to_str()
                .ok_or("Invalid local Skill identifier")?
                .to_string();
            crate::commands::validate_skill_id_for_lock(&id)
                .map_err(|_| "Invalid local Skill identifier")?;
            if !entry
                .file_type()
                .map_err(|_| "Unreadable Skill directory")?
                .is_dir()
            {
                return Err("Unknown object in Skill cache".into());
            }
            let profile = crate::commands::library_read_profile_readonly(&entry.path())
                .map_err(|_| "Skill metadata is missing or damaged")?;
            if !source_url && profile.source_url.is_some() {
                return Err("Server cannot restore the local source URL".into());
            }
            crate::ownership::require_profile(&profile, target)
                .map_err(|_| "Skill ownership could not be verified")?;
            if profile.is_system || profile.library_account_id.as_deref() != Some(target.user_id())
            {
                return Err("Local-only or unbound Skill".into());
            }
            let entry_id = profile
                .library_entry_id
                .as_deref()
                .ok_or("Local-only or unbound Skill")?;
            let baseline = index
                .entries
                .get(entry_id)
                .ok_or("Skill is missing from the sync index")?;
            if baseline.skill_id.as_deref() != Some(&id) || baseline.blocked.is_some() {
                return Err("Sync is blocked or metadata does not match".into());
            }
            let (content, files) = crate::library_sync::content::local_identity(
                &entry.path(),
                Some(&baseline.baseline.content.executable_paths),
            )
            .map_err(|_| "Local package cannot be verified")?;
            if content != baseline.baseline.content
                || crate::library_sync::engine::synced_profile(
                    &entry.path(),
                    &profile,
                    &id,
                    source_url,
                )
                .map_err(|_| "Local profile cannot be verified")?
                    != baseline.baseline.profile
            {
                return Err("Unsynced content or profile changes".into());
            }
            if profile
                .version_metadata
                .commits
                .values()
                .any(|commit| commit.pending.is_some())
                || baseline
                    .baseline
                    .version_state
                    .version_high_water
                    .is_some_and(|water| water != profile.version_metadata.high_water)
                || baseline.baseline.version_state.version_mapping_digest
                    != profile.version_metadata.mapping_digest
            {
                return Err("Pending version changes".into());
            }
            let cloud_files = files
                .into_iter()
                .map(|file| PathBuf::from(file.path))
                .collect();
            full_directory_audit(&entry.path(), &cloud_files)?;
            crate::commands::audit_workspace_projections(home, &paths.skills(), &id)
                .map_err(|_| "Projection has local edits or cannot be verified")?;
            Ok(())
        })();
        match audit {
            Ok(()) => count += 1,
            Err(reason) => reasons.push(format!("Skill {}: {reason}", ordinal + 1)),
        }
    }
    if !reasons.is_empty() {
        return Err(reasons.join("\n"));
    }
    if count == 0 {
        return Err("No verified cache to clear".into());
    }
    if paths.projections().exists() {
        for entry in fs::read_dir(paths.projections()).map_err(|_| "Projections are unreadable")? {
            let entry = entry.map_err(|_| "Projection is unreadable")?;
            if !paths.skills().join(entry.file_name()).is_dir() {
                return Err("Projection has no verified source".into());
            }
        }
    }
    if account_digest(&paths.root(), &index_path)? != before {
        return Err("Local files changed during verification".into());
    }
    Ok((index, before))
}

pub(crate) async fn verify_remote(
    home: &Path,
    current: &RuntimeSession,
    summary: &crate::account_vault::AccountSummary,
) -> Result<(RuntimeSession, bool), String> {
    let target = crate::account_vault::restore_selected(home, &summary.id)
        .map_err(|_| "Sign in to verify the cloud copy")?;
    if target.user_id() != summary.user_id || target.space_id() != current.space_id() {
        return Err("Saved account identity does not match".into());
    }
    target
        .deployment()
        .verify_pin(home, false)
        .map_err(|_| "Server identity could not be verified")?;
    let api = HttpLibraryApi::new(&target)?;
    api.verify_account(target.user_id()).await?;
    let capabilities = api
        .capabilities()
        .await
        .map_err(|_| "Connect to verify cloud capabilities")?;
    let source_url = capabilities
        .iter()
        .any(|c| c == crate::library_sync::profile::SOURCE_URL_CAPABILITY);
    let (index, _) = audit_local(home, &target, source_url)?;
    let remote = api
        .list()
        .await
        .map_err(|_| "Connect to verify the cloud copy")?;
    for (entry_id, entry) in index.entries.iter().filter(|(_, entry)| {
        entry.skill_id.as_ref().is_some_and(|id| {
            WorkspacePaths::new(home, &target).is_ok_and(|paths| paths.skills().join(id).exists())
        })
    }) {
        verify_remote_entry(entry_id, entry, &remote)?;
        let meta = api
            .card_meta(&entry.card_sha256)
            .await
            .map_err(|_| "Cloud package access could not be verified")?;
        verify_grant(entry, meta.as_ref())?;
        let bytes = api
            .download_card(&entry.card_sha256)
            .await
            .map_err(|_| "Cloud package is not readable")?;
        if format!("{:x}", Sha256::digest(bytes)) != entry.card_sha256 {
            return Err("Cloud package verification failed".into());
        }
    }
    Ok((target, source_url))
}

pub(crate) fn verify_remote_entry(
    id: &str,
    entry: &crate::library_sync::index::IndexEntry,
    remote: &[crate::library_sync::api::RemoteEntry],
) -> Result<(), String> {
    let remote = remote
        .iter()
        .find(|remote| remote.id == id && !remote.deleted)
        .ok_or("Cloud entry was deleted or access was revoked")?;
    let card = remote.card.as_ref().ok_or("Cloud package is unavailable")?;
    if remote.revision != entry.revision
        || card.sha256 != entry.card_sha256
        || card.identity() != entry.baseline.content
        || remote.profile != entry.baseline.profile
        || remote.version_state != entry.baseline.version_state
    {
        return Err("Cloud version changed; switch accounts and sync".into());
    }
    Ok(())
}

pub(crate) fn verify_grant(
    entry: &crate::library_sync::index::IndexEntry,
    meta: Option<&crate::library_sync::api::RemoteCard>,
) -> Result<(), String> {
    let meta = meta.ok_or("Cloud package access was revoked")?;
    if meta.identity() != entry.baseline.content || meta.sha256 != entry.card_sha256 {
        return Err("Cloud package does not match".into());
    }
    Ok(())
}

pub(crate) fn quarantine_root(home: &Path, id: &str) -> Result<PathBuf, String> {
    let id = uuid::Uuid::parse_str(id).map_err(|_| "Invalid quarantine identifier")?;
    Ok(home.join("quarantine").join(id.to_string()))
}

pub(crate) fn read_quarantine(home: &Path, id: &str) -> Result<Quarantine, String> {
    let root = quarantine_root(home, id)?;
    crate::commands::validate_real_directory(&root, "Quarantine directory")?;
    let record: Quarantine = runtime::read_private_json(&root.join("manifest.json"))?;
    runtime::validate_user_id(&record.user_id)?;
    if record.id != id
        || record
            .objects
            .keys()
            .any(|name| !matches!(name.as_str(), "skills" | "projections"))
        || !matches!(
            record.status.as_str(),
            "preparing" | "quarantined" | "restoring" | "restored" | "freeing" | "freed"
        )
        || record.retain_until < record.created_at.saturating_add(RETENTION_SECONDS)
    {
        return Err("Invalid quarantine manifest; files preserved".into());
    }
    Ok(record)
}

pub(crate) fn quarantines(home: &Path, space: &str) -> Result<Vec<Quarantine>, String> {
    let entries = match fs::read_dir(home.join("quarantine")) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(_) => return Err("Quarantine is unreadable".into()),
    };
    let mut result = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|_| "Quarantine is unreadable")?;
        let id = entry
            .file_name()
            .to_str()
            .ok_or("Invalid quarantine path")?
            .to_string();
        let mut record = read_quarantine(home, &id)?;
        if record.space_id == space && record.status != "freed" && record.status != "restored" {
            record.bytes = measure(&entry.path(), &mut BTreeSet::new())?;
            result.push(record);
        }
    }
    result.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(result)
}

pub async fn local_storage_overview() -> Result<Overview, String> {
    tokio::task::spawn_blocking(|| crate::host::block_on(overview()))
        .await
        .map_err(|_| "Storage verification was interrupted")?
}

pub(crate) async fn overview() -> Result<Overview, String> {
    let home = crate::skillhub_dir();
    let current = runtime::runtime_session_snapshot_at(&home)?;
    let summaries = crate::account_vault::list(&home, &current)?;
    let root = current.storage_root(&home);
    let (summary_sizes, total) = sizes(&home)?;
    let mut accounts = Vec::new();
    let mut cleanable_roots = Vec::new();
    if let Ok(entries) = fs::read_dir(root.join("accounts")) {
        for entry in entries {
            let entry = entry.map_err(|_| "Accounts directory is unreadable")?;
            let user = entry
                .file_name()
                .to_str()
                .ok_or("Invalid account directory")?
                .to_string();
            runtime::validate_user_id(&user)?;
            crate::commands::validate_real_directory(&entry.path(), "Account workspace")?;
            let (sizes, bytes) = sizes(&entry.path())?;
            let summary = summaries.iter().find(|summary| summary.user_id == user);
            let mut account = Account {
                id: summary.map_or_else(|| format!("local:{user}"), |summary| summary.id.clone()),
                label: summary.map_or_else(
                    || "Local account".into(),
                    |summary| summary.display_name.clone(),
                ),
                status: "protected".into(),
                bytes,
                sizes,
                reasons: vec![],
                digest: None,
                verified_at: None,
            };
            if user == current.user_id() {
                account.status = "in_use".into();
                account.label = "Current account".into();
            } else if let Some(summary) = summary {
                match verify_remote(&home, &current, summary)
                    .await
                    .and_then(|(target, source_url)| audit_local(&home, &target, source_url))
                {
                    Ok((_, digest)) => {
                        account.status = "cleanable".into();
                        account.digest = Some(digest);
                        account.verified_at = Some(now()?);
                        cleanable_roots.push(entry.path());
                    }
                    Err(reason) => account.reasons.extend(reason.lines().map(|line| {
                        if line.chars().any(|c| ('\u{3400}'..='\u{9fff}').contains(&c)) {
                            "Local or cloud state could not be verified".into()
                        } else {
                            line.to_owned()
                        }
                    })),
                }
            } else {
                account
                    .reasons
                    .push("Sign in to verify the cloud copy".into());
            }
            accounts.push(account);
        }
    }
    let guest = WorkspacePaths::guest_root(&root);
    if guest.exists() {
        let (sizes, bytes) = sizes(&guest)?;
        accounts.push(Account {
            id: "guest".into(),
            label: "Guest Space".into(),
            status: "guest".into(),
            bytes,
            sizes,
            reasons: vec!["Local guest workspace".into()],
            digest: None,
            verified_at: None,
        });
    }
    if home.join("skills").exists() {
        let bytes = measure(&home.join("skills"), &mut BTreeSet::new())?;
        if bytes > 0 {
            accounts.push(Account {
                id: "legacy".into(),
                label: "Legacy protected assets".into(),
                status: "protected".into(),
                bytes,
                sizes: Sizes {
                    sources: bytes,
                    ..Default::default()
                },
                reasons: vec!["Ownership is unverified; originals are preserved".into()],
                digest: None,
                verified_at: None,
            });
        }
    }
    // Do not publish a stale overview after switching accounts during remote checks.
    let _lease =
        runtime::acquire_current_session_lease_at(&home, &current)?.ok_or(crate::spaces::STALE)?;
    let mut quarantines = quarantines(&home, current.space_id())?;
    let mut seen = BTreeSet::new();
    let mut quarantined: u64 = 0;
    for record in &mut quarantines {
        record.bytes = measure(&quarantine_root(&home, &record.id)?, &mut seen)?;
        quarantined = quarantined.saturating_add(record.bytes);
    }
    let mut verified_cleanable: u64 = 0;
    for root in cleanable_roots {
        for name in ["skills", "projections"] {
            verified_cleanable =
                verified_cleanable.saturating_add(measure(&root.join(name), &mut seen)?);
        }
    }
    accounts.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(Overview {
        generation: current.generation(),
        total,
        verified_cleanable,
        quarantined,
        sizes: summary_sizes,
        accounts,
        quarantines,
    })
}

pub(crate) fn move_cache(
    home: &Path,
    current: &RuntimeSession,
    target: &RuntimeSession,
    source_url: bool,
    expected: &str,
) -> Result<String, String> {
    if crate::identity_switch::same_identity(current, target) {
        return Err("Current workspace is in use".into());
    }
    if runtime::guest_identity_matches_at(&target.storage_root(home), target.user_id()) {
        return Err("Local guest workspace is protected".into());
    }
    let _switch = crate::workspace_busy::wait(
        crate::workspace_busy::WorkspaceBusy::Switch,
        crate::workspace_busy::WAIT,
        || false,
        || crate::spaces::try_lock(home, "switch.lock"),
    )?;
    let _lease = crate::identity_switch::lease_at(home)?;
    let observed = runtime::read_session_for_recovery_at(home)?;
    if observed != *current || crate::identity_switch::pending(home) {
        return Err(crate::spaces::STALE.into());
    }
    let (index, digest) = audit_local(home, target, source_url)?;
    let _ = index;
    if digest != expected {
        return Err("Cache changed. Refresh Local Storage.".into());
    }
    let paths = WorkspacePaths::new(home, target)?;
    let id = uuid::Uuid::new_v4().to_string();
    let quarantine = quarantine_root(home, &id)?;
    runtime::ensure_private_directory(&quarantine)?;
    let mut objects = BTreeMap::new();
    for name in ["skills", "projections"] {
        let source = paths.root().join(name);
        if fs::symlink_metadata(&source).is_ok() {
            objects.insert(name.into(), fingerprint(&source)?);
        }
    }
    let created_at = now()?;
    let mut record = Quarantine {
        id: id.clone(),
        user_id: target.user_id().into(),
        space_id: target.space_id().into(),
        created_at,
        retain_until: created_at.saturating_add(RETENTION_SECONDS),
        bytes: 0,
        objects,
        status: "preparing".into(),
    };
    runtime::write_private_json(&quarantine.join("manifest.json"), &record)?;
    let result = (|| {
        for (name, digest) in &record.objects {
            let source = paths.root().join(name);
            let moved = quarantine.join(name);
            crate::commands::rename_noreplace(&source, &moved)
                .map_err(|_| "Unable to quarantine cache; originals preserved")?;
            if fingerprint(&moved)? != *digest {
                return Err("Cache changed while moving; recoverable files preserved".into());
            }
        }
        Ok(())
    })();
    if let Err(error) = result {
        for name in record.objects.keys() {
            let moved = quarantine.join(name);
            if moved.exists() {
                let _ = crate::commands::rename_noreplace(&moved, &paths.root().join(name));
            }
        }
        return Err(error);
    }
    record.bytes = measure(&quarantine, &mut BTreeSet::new())?;
    record.status = "quarantined".into();
    runtime::write_private_json(&quarantine.join("manifest.json"), &record)?;
    Ok(id)
}

pub async fn local_storage_clear(account_id: String, digest: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || crate::host::block_on(clear(account_id, digest)))
        .await
        .map_err(|_| "Cache verification was interrupted")?
}

pub(crate) async fn clear(account_id: String, digest: String) -> Result<String, String> {
    let home = crate::skillhub_dir();
    let current = runtime::runtime_session_snapshot_at(&home)?;
    let summary = crate::account_vault::list(&home, &current)?
        .into_iter()
        .find(|summary| summary.id == account_id && summary.user_id != current.user_id())
        .ok_or("Protected workspace")?;
    // Network checks happen before taking the exclusive identity lease.
    let (target, source_url) = verify_remote(&home, &current, &summary).await?;
    move_cache(&home, &current, &target, source_url, &digest)
}

pub(crate) fn operate_quarantine(
    home: &Path,
    current: &RuntimeSession,
    id: &str,
    free: bool,
) -> Result<(), String> {
    let _switch = crate::workspace_busy::wait(
        crate::workspace_busy::WorkspaceBusy::Switch,
        crate::workspace_busy::WAIT,
        || false,
        || crate::spaces::try_lock(home, "switch.lock"),
    )?;
    let _lease = crate::identity_switch::lease_at(home)?;
    if runtime::read_session_for_recovery_at(home)? != *current
        || crate::identity_switch::pending(home)
    {
        return Err(crate::spaces::STALE.into());
    }
    let root = quarantine_root(home, id)?;
    let mut record = read_quarantine(home, id)?;
    if record.space_id != current.space_id()
        || record.status == "freed"
        || record.status == "restored"
    {
        return Err("Quarantine is unavailable in this workspace".into());
    }
    let destination = WorkspacePaths::identity_root(&current.storage_root(home), &record.user_id);
    crate::commands::validate_real_directory(&destination, "Account workspace")?;
    for (name, digest) in &record.objects {
        let payload = root.join(name);
        if payload.exists() {
            if fingerprint(&payload)? != *digest {
                return Err("Quarantined files changed; preserved for review".into());
            }
            if !free && fs::symlink_metadata(destination.join(name)).is_ok() {
                return Err("Restore would overwrite local files; both copies preserved".into());
            }
        } else if (free && record.status == "freeing")
            || (!free
                && matches!(record.status.as_str(), "preparing" | "restoring")
                && fingerprint(&destination.join(name))? == *digest)
        {
            continue;
        } else {
            return Err("Quarantine is incomplete; files preserved".into());
        }
    }
    record.status = if free { "freeing" } else { "restoring" }.into();
    runtime::write_private_json(&root.join("manifest.json"), &record)?;
    for name in record.objects.keys() {
        let payload = root.join(name);
        if !payload.exists() {
            continue;
        }
        if free {
            // Explicit second-stage action; remove only the verified quarantine object.
            fs::remove_dir_all(&payload).map_err(|_| "Unable to free quarantined cache")?;
        } else {
            crate::commands::rename_noreplace(&payload, &destination.join(name))
                .map_err(|_| "Restore interrupted; recoverable files preserved")?;
        }
    }
    record.status = if free { "freed" } else { "restored" }.into();
    record.bytes = 0;
    runtime::write_private_json(&root.join("manifest.json"), &record)
}

pub async fn local_storage_quarantine(id: String, permanently_free: bool) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let home = crate::skillhub_dir();
        let current = runtime::runtime_session_snapshot_at(&home)?;
        operate_quarantine(&home, &current, &id, permanently_free)
    })
    .await
    .map_err(|_| "Quarantine operation was interrupted")?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::library_sync::{
        api::{RemoteCard, RemoteEntry},
        index::{Baseline, IndexEntry, INDEX_VERSION},
    };
    struct Fixture {
        home: PathBuf,
        current: RuntimeSession,
        target: RuntimeSession,
    }
    impl Fixture {
        fn new() -> Self {
            let home = std::env::temp_dir().join(format!("local-storage-{}", uuid::Uuid::new_v4()));
            runtime::test_sessions::sign_in(&home, &uuid::Uuid::new_v4().to_string());
            let current = runtime::read_session_for_recovery_at(&home).unwrap();
            let target = RuntimeSession::migration_identity(
                crate::spaces::Deployment::Official,
                &uuid::Uuid::new_v4().to_string(),
            );
            let f = Self {
                home,
                current,
                target,
            };
            runtime::ensure_private_directory(&f.skill()).unwrap();
            crate::commands::write_private_file(
                &f.skill().join("SKILL.md"),
                "---\nname: demo\ndescription: Storage fixture\n---\n# Demo\n",
            )
            .unwrap();
            let profile = crate::SkillHubProfile {
                id: Some("demo".into()),
                name: Some("demo".into()),
                display_name: Some("Demo".into()),
                scope: Some(crate::spaces::SidecarScope::for_session(&f.target)),
                library_account_id: Some(f.target.user_id().into()),
                library_entry_id: Some("entry-one".into()),
                ..Default::default()
            };
            crate::commands::library_write_profile(&f.skill(), &profile).unwrap();
            let (content, _) =
                crate::library_sync::content::local_identity(&f.skill(), None).unwrap();
            let synced =
                crate::library_sync::engine::synced_profile(&f.skill(), &profile, "demo", true)
                    .unwrap();
            let mut index = SyncIndex::new(f.target.user_id());
            index.entries.insert(
                "entry-one".into(),
                IndexEntry {
                    skill_id: Some("demo".into()),
                    revision: 1,
                    card_sha256: "a".repeat(64),
                    baseline: Baseline {
                        content,
                        profile: synced,
                        version_state: Default::default(),
                    },
                    blocked: None,
                    blocked_version_request_id: None,
                },
            );
            runtime::write_private_json(&f.index_path(), &index).unwrap();
            let state = crate::deployments::Deployments {
                version: 2,
                scope: crate::spaces::SidecarScope::for_session(&f.target),
                device_policy: Default::default(),
                assets: BTreeMap::from([(
                    "entry:entry-one".into(),
                    crate::deployments::Asset {
                        skill_id: "demo".into(),
                        slot: "demo".into(),
                        agents: BTreeMap::from([
                            ("claude".into(), crate::deployments::Intent::Enabled),
                            ("codex".into(), crate::deployments::Intent::Disabled),
                        ]),
                    },
                )]),
                managed_links: vec![],
            };
            crate::deployments::save_at(&f.home, &f.target, &state).unwrap();
            runtime::write_private_json(
                &f.paths().root().join("meta.json"),
                &serde_json::json!({"displayName":"Saved account"}),
            )
            .unwrap();
            for path in [
                "keys/keep/value.enc",
                "envs/keep.env",
                "organizer/keep.json",
            ] {
                runtime::ensure_private_directory(f.home.join(path).parent().unwrap()).unwrap();
                crate::commands::write_private_file(&f.home.join(path), "private-fixture").unwrap();
            }
            f
        }
        fn paths(&self) -> WorkspacePaths<'_> {
            WorkspacePaths::new(&self.home, &self.target).unwrap()
        }
        fn skill(&self) -> PathBuf {
            self.paths().skills().join("demo")
        }
        fn index_path(&self) -> PathBuf {
            self.home
                .join("library-sync")
                .join(self.target.user_id())
                .join("index.json")
        }
        fn index(&self) -> SyncIndex {
            runtime::read_private_json(&self.index_path()).unwrap()
        }
        fn digest(&self) -> String {
            audit_local(&self.home, &self.target, true).unwrap().1
        }
        fn clear(&self) -> String {
            move_cache(
                &self.home,
                &self.current,
                &self.target,
                true,
                &self.digest(),
            )
            .unwrap()
        }
        fn remote(&self) -> RemoteEntry {
            let entry = self.index().entries["entry-one"].clone();
            RemoteEntry {
                source_origin: None,
                source_version_id: None,
                version_state: entry.baseline.version_state.clone(),
                accepted_version_receipt: None,
                id: "entry-one".into(),
                name: "demo".into(),
                revision: entry.revision,
                deleted: false,
                profile: entry.baseline.profile,
                source_kind: "local".into(),
                source_skill_id: None,
                author_skill_id: None,
                migration_key: None,
                card: Some(RemoteCard {
                    sha256: entry.card_sha256,
                    size: 1,
                    content_hash: entry.baseline.content.content_hash,
                    executable_paths: entry.baseline.content.executable_paths,
                }),
            }
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.home);
        }
    }

    #[test]
    fn environment_ignored_unknown_broken_sidecar_and_unreadable_repository_are_protected() {
        for case in ["env", "ignored", "unknown", "sidecar", "repository"] {
            let f = Fixture::new();
            match case {
                "env" => fs::write(f.skill().join(".env.local"), "LOCAL_FIXTURE=private").unwrap(),
                "ignored" => {
                    fs::create_dir(f.skill().join("node_modules")).unwrap();
                    fs::write(f.skill().join("node_modules/private.txt"), "local-only").unwrap();
                }
                "unknown" => fs::write(f.skill().join("private-notes.txt"), "local-only").unwrap(),
                "sidecar" => fs::write(f.skill().join(".skillhub.json"), "{broken").unwrap(),
                "repository" => {
                    fs::write(f.skill().join(".git"), "unreadable repository fixture").unwrap()
                }
                _ => unreachable!(),
            }
            let before = fingerprint(&f.skill()).unwrap();
            assert!(audit_local(&f.home, &f.target, true).is_err(), "{case}");
            assert!(
                move_cache(&f.home, &f.current, &f.target, true, "stale-digest").is_err(),
                "{case}"
            );
            assert_eq!(
                fingerprint(&f.skill()).unwrap(),
                before,
                "{case}: zero deletion"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn dangling_links_and_unpushed_commits_never_become_cleanable() {
        let f = Fixture::new();
        std::os::unix::fs::symlink("/missing/local/file", f.skill().join("external")).unwrap();
        assert!(audit_local(&f.home, &f.target, true).is_err());
        assert!(fs::symlink_metadata(f.skill().join("external")).is_ok());
        fs::remove_file(f.skill().join("external")).unwrap();
        let repo = git2::Repository::init(f.skill()).unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("SKILL.md")).unwrap();
        index.write().unwrap();
        let tree_id = index.write_tree().unwrap();
        let tree = repo.find_tree(tree_id).unwrap();
        let author = git2::Signature::now("Fixture", "fixture@example.com").unwrap();
        repo.commit(
            Some("HEAD"),
            &author,
            &author,
            "Local-only commit",
            &tree,
            &[],
        )
        .unwrap();
        assert!(audit_local(&f.home, &f.target, true)
            .unwrap_err()
            .contains("not been pushed"));
        assert!(repo.head().unwrap().target().is_some());
    }

    #[test]
    fn cloud_tombstones_revoked_grants_and_revision_drift_are_protected() {
        let f = Fixture::new();
        let entry = f.index().entries["entry-one"].clone();
        let mut remote = f.remote();
        verify_remote_entry("entry-one", &entry, &[remote.clone()]).unwrap();
        verify_grant(&entry, remote.card.as_ref()).unwrap();
        remote.deleted = true;
        assert!(verify_remote_entry("entry-one", &entry, &[remote.clone()]).is_err());
        remote.deleted = false;
        remote.revision += 1;
        assert!(verify_remote_entry("entry-one", &entry, &[remote]).is_err());
        assert!(verify_grant(&entry, None).unwrap_err().contains("revoked"));
        assert!(f.skill().join("SKILL.md").is_file());
    }

    #[tokio::test]
    async fn missing_target_credentials_and_guest_workspaces_are_protected() {
        let f = Fixture::new();
        let before = fingerprint(&f.skill()).unwrap();
        let summary = crate::account_vault::AccountSummary {
            id: "b".repeat(64),
            space_id: "official".into(),
            user_id: f.target.user_id().into(),
            display_name: "Account".into(),
            email: String::new(),
            last_seen_at: 0,
            profile: "official".into(),
            server_base: None,
        };
        assert!(verify_remote(&f.home, &f.current, &summary).await.is_err());
        let guest = runtime::read_or_create_guest_user_id_at(&f.home).unwrap();
        let guest = RuntimeSession::migration_identity(crate::spaces::Deployment::Official, &guest);
        assert!(move_cache(&f.home, &f.current, &guest, true, "")
            .unwrap_err()
            .contains("guest workspace"));
        assert_eq!(fingerprint(&f.skill()).unwrap(), before);
    }

    #[test]
    fn quarantine_preserves_intent_and_secrets_restore_then_explicit_free_is_separate() {
        let f = Fixture::new();
        let original = fingerprint(&f.skill()).unwrap();
        let deployments = fs::read(f.paths().deployments()).unwrap();
        let id = f.clear();
        let quarantine = quarantine_root(&f.home, &id).unwrap();
        assert!(!f.skill().exists());
        assert_eq!(
            fingerprint(&quarantine.join("skills/demo")).unwrap(),
            original
        );
        let mut state =
            crate::deployments::load_at(&f.home, &f.home.join("test-agents"), &f.target).unwrap();
        let rows = crate::deployments::reconcile_at(
            &f.home,
            &f.home.join("test-agents"),
            &f.target,
            &[],
            &mut state,
            true,
        )
        .unwrap();
        assert!(rows
            .iter()
            .any(|row| row.state == crate::deployments::Observation::PendingDownload));
        assert_eq!(fs::read(f.paths().deployments()).unwrap(), deployments);
        operate_quarantine(&f.home, &f.current, &id, false).unwrap();
        assert_eq!(fingerprint(&f.skill()).unwrap(), original);
        let id = f.clear();
        operate_quarantine(&f.home, &f.current, &id, true).unwrap();
        assert!(!quarantine_root(&f.home, &id)
            .unwrap()
            .join("skills")
            .exists());
        for path in [
            "keys/keep/value.enc",
            "envs/keep.env",
            "organizer/keep.json",
        ] {
            assert_eq!(
                fs::read_to_string(f.home.join(path)).unwrap(),
                "private-fixture"
            );
        }
        assert!(f.paths().root().join("meta.json").is_file());
        assert_eq!(fs::read(f.paths().deployments()).unwrap(), deployments);
    }

    #[test]
    fn current_account_stale_digest_and_restore_conflicts_cannot_overwrite_local_work() {
        let f = Fixture::new();
        assert!(move_cache(&f.home, &f.target, &f.target, true, "").is_err());
        let stale = f.digest();
        fs::write(f.skill().join("new-local.txt"), "new content").unwrap();
        assert!(move_cache(&f.home, &f.current, &f.target, true, &stale).is_err());
        assert!(f.skill().join("new-local.txt").is_file());
        fs::remove_file(f.skill().join("new-local.txt")).unwrap();
        let id = f.clear();
        fs::create_dir_all(f.paths().skills()).unwrap();
        fs::write(f.paths().skills().join("new-local.txt"), "new content").unwrap();
        assert!(operate_quarantine(&f.home, &f.current, &id, false).is_err());
        assert_eq!(
            fs::read_to_string(f.paths().skills().join("new-local.txt")).unwrap(),
            "new content"
        );
        assert!(quarantine_root(&f.home, &id)
            .unwrap()
            .join("skills/demo/SKILL.md")
            .is_file());
    }

    #[test]
    fn profile_capability_pending_sync_and_projection_edits_fail_closed() {
        let f = Fixture::new();
        let mut profile = crate::commands::library_read_profile_readonly(&f.skill()).unwrap();
        profile.source_url = Some("https://example.com/source".into());
        crate::commands::library_write_profile(&f.skill(), &profile).unwrap();
        assert!(audit_local(&f.home, &f.target, false)
            .unwrap_err()
            .contains("source URL"));
        assert!(audit_local(&f.home, &f.target, true).is_err());
        profile.source_url = None;
        crate::commands::library_write_profile(&f.skill(), &profile).unwrap();
        let mut index = f.index();
        index.entries.get_mut("entry-one").unwrap().blocked = Some("fixture blocked".into());
        runtime::write_private_json(&f.index_path(), &index).unwrap();
        assert!(audit_local(&f.home, &f.target, true).is_err());
        index.entries.get_mut("entry-one").unwrap().blocked = None;
        runtime::write_private_json(&f.index_path(), &index).unwrap();
        let projection =
            crate::commands::refresh_skill_projection_at(&f.home, &f.paths().skills(), "demo")
                .unwrap();
        fs::write(projection.join("SKILL.md"), "# Agent edit\n").unwrap();
        assert!(audit_local(&f.home, &f.target, true).is_err());
        assert!(f.skill().join("SKILL.md").is_file());
        assert_eq!(f.index().version, INDEX_VERSION);
    }

    #[test]
    fn measurement_does_not_follow_links_or_count_hardlinked_bytes_twice() {
        let f = Fixture::new();
        let root = f.home.join("measurement");
        runtime::ensure_private_directory(&root).unwrap();
        fs::write(root.join("one"), "12345").unwrap();
        fs::hard_link(root.join("one"), root.join("two")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&f.home, root.join("external")).unwrap();
        assert_eq!(measure(&root, &mut BTreeSet::new()).unwrap(), 5);
        let (_, total) = sizes(&root).unwrap();
        assert_eq!(total, 5);
    }
}
