//! Per-identity, resumable copy/verify/switch/archive. Unknown legacy assets stay put.
//! The caller holds the exclusive session lease; this module never waits on network.
use crate::{runtime_env as runtime, runtime_env::RuntimeSession, workspace::WorkspacePaths};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

pub const RETENTION_SECONDS: u64 = 14 * 24 * 60 * 60;

#[cfg(test)]
thread_local! {
    static TEST_AVAILABLE_BYTES: std::cell::Cell<Option<u64>> = const { std::cell::Cell::new(None) };
    static TEST_FAIL_PHASE: std::cell::Cell<Option<&'static str>> = const { std::cell::Cell::new(None) };
    static TEST_AFTER_SNAPSHOT: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
}

pub(crate) fn checkpoint(phase: &str) -> Result<(), String> {
    #[cfg(test)]
    if TEST_FAIL_PHASE.with(|value| value.get() == Some(phase)) {
        return Err(format!("Injected migration interruption: {phase}"));
    }
    let _ = phase;
    Ok(())
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Item {
    id: String,
    source_digest: String,
    destination_digest: String,
    archived: bool,
    #[serde(default)]
    projection_digest: Option<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Link {
    agent: String,
    slot: String,
    old_target: PathBuf,
    old_declared: PathBuf,
    new_target: PathBuf,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Journal {
    version: u8,
    scope: crate::spaces::SidecarScope,
    backup_id: String,
    created_at: u64,
    retain_until: u64,
    items: BTreeMap<String, Item>,
    #[serde(default)]
    trash_items: BTreeMap<String, Item>,
    links: Vec<Link>,
    deployments_digest: Option<String>,
    completed: bool,
}

pub fn now() -> Result<u64, String> {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|time| time.as_secs())
        .map_err(|_| "Invalid system clock".into())
}

/// Full object fingerprint, including empty directories, ignored files and link text.
/// It deliberately does not use the package hash, which excludes local-only data.
pub fn fingerprint(root: &Path) -> Result<String, String> {
    let mut hash = Sha256::new();
    let mut walk = walkdir::WalkDir::new(root)
        .follow_links(false)
        .sort_by_file_name()
        .into_iter();
    while let Some(entry) = walk.next() {
        let entry = entry.map_err(|_| "Unreadable workspace object")?;
        let relative = entry
            .path()
            .strip_prefix(root)
            .map_err(|_| "Invalid workspace path")?;
        hash.update(relative.as_os_str().as_encoded_bytes());
        let metadata =
            fs::symlink_metadata(entry.path()).map_err(|_| "Unreadable workspace object")?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            hash.update(metadata.permissions().mode().to_le_bytes());
        }
        if is_link(&metadata) {
            if entry.file_type().is_dir() {
                walk.skip_current_dir();
            }
            hash.update([2]);
            hash.update(
                fs::read_link(entry.path())
                    .map_err(|_| "Unreadable link")?
                    .as_os_str()
                    .as_encoded_bytes(),
            );
        } else if metadata.is_dir() {
            hash.update([0]);
        } else if metadata.is_file() {
            hash.update([1]);
            hash.update(metadata.len().to_le_bytes());
            hash.update(read_regular(entry.path(), &metadata)?);
        } else {
            return Err("Unsupported workspace object; original preserved".into());
        }
    }
    Ok(format!("{:x}", hash.finalize()))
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

pub(crate) fn read_regular(path: &Path, expected: &fs::Metadata) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.custom_flags(0x00200000).share_mode(1);
    }
    let mut file = options
        .open(path)
        .map_err(|_| "Unable to open workspace file without following links")?;
    let metadata = file.metadata().map_err(|_| "Unreadable workspace file")?;
    if !metadata.is_file() || is_link(&metadata) || metadata.len() != expected.len() {
        return Err("Workspace file changed during verification".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if metadata.dev() != expected.dev() || metadata.ino() != expected.ino() {
            return Err("Workspace file changed during verification".into());
        }
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)
        .map_err(|_| "Unreadable workspace file")?;
    Ok(bytes)
}

pub fn copy_verified(source: &Path, target: &Path) -> Result<String, String> {
    let before = fingerprint(source)?;
    let mut directories = Vec::new();
    let mut walk = walkdir::WalkDir::new(source)
        .follow_links(false)
        .sort_by_file_name()
        .into_iter();
    while let Some(entry) = walk.next() {
        let entry = entry.map_err(|_| "Unreadable workspace object")?;
        let relative = entry
            .path()
            .strip_prefix(source)
            .map_err(|_| "Invalid workspace path")?;
        let destination = target.join(relative);
        let metadata =
            fs::symlink_metadata(entry.path()).map_err(|_| "Unreadable workspace object")?;
        if is_link(&metadata) {
            if entry.file_type().is_dir() {
                walk.skip_current_dir();
            }
            #[cfg(unix)]
            std::os::unix::fs::symlink(
                fs::read_link(entry.path())
                    .map_err(crate::io_context::io_ctx("read_link", entry.path()))?,
                &destination,
            )
            .map_err(|e| e.to_string())?;
            #[cfg(windows)]
            crate::platform_fs::unix_fs::symlink(
                fs::read_link(entry.path())
                    .map_err(crate::io_context::io_ctx("read_link", entry.path()))?,
                &destination,
            )
            .map_err(|e| e.to_string())?;
        } else if metadata.is_dir() {
            runtime::ensure_private_directory(&destination)?;
            directories.push((destination.clone(), metadata.permissions()));
        } else if metadata.is_file() {
            use std::io::Write;
            let bytes = read_regular(entry.path(), &metadata)?;
            let mut options = fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = options.open(&destination).map_err(|e| e.to_string())?;
            file.write_all(&bytes)
                .and_then(|()| file.sync_all())
                .map_err(|e| e.to_string())?;
            fs::set_permissions(&destination, metadata.permissions())
                .map_err(crate::io_context::io_ctx("set_permissions", &destination))?;
            crate::platform_fs::set_private_acl(&destination)?;
            // FlushFileBuffers requires a writable handle on Windows. Keep
            // the creation handle through metadata updates, including when
            // the copied source is read-only, rather than reopening read-only.
            file.sync_all().map_err(|e| e.to_string())?;
        } else {
            return Err("Unsupported workspace object; original preserved".into());
        }
    }
    // Directory permissions are restored last so read-only trees can be copied.
    for (destination, permissions) in directories.into_iter().rev() {
        fs::set_permissions(&destination, permissions)
            .map_err(crate::io_context::io_ctx("set_permissions", &destination))?;
        crate::platform_fs::set_private_acl(&destination)?;
    }
    if fingerprint(source)? != before || fingerprint(target)? != before {
        return Err("Workspace changed during copy; original preserved".into());
    }
    Ok(before)
}

#[cfg(unix)]
pub(crate) fn available_bytes(path: &Path) -> Result<u64, String> {
    let path = std::ffi::CString::new(path.as_os_str().as_encoded_bytes())
        .map_err(|_| "Invalid storage path")?;
    let mut stats = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    if unsafe { libc::statvfs(path.as_ptr(), stats.as_mut_ptr()) } != 0 {
        return Err("Unable to verify free disk space".into());
    }
    let stats = unsafe { stats.assume_init() };
    #[cfg(target_os = "macos")]
    let blocks = u64::from(stats.f_bavail);
    #[cfg(not(target_os = "macos"))]
    let blocks = stats.f_bavail;
    Ok(blocks.saturating_mul(stats.f_frsize))
}

#[cfg(windows)]
pub(crate) fn available_bytes(path: &Path) -> Result<u64, String> {
    use std::os::windows::ffi::OsStrExt;
    let disk_error = |error| format!("Unable to verify free disk space: {error}");
    // Canonicalizing an existing directory gives Win32 an absolute extended-length
    // path and keeps the query on the volume that actually stores the data.
    let directory = fs::canonicalize(path).map_err(disk_error)?;
    if !fs::metadata(&directory).map_err(disk_error)?.is_dir() {
        return Err("Unable to verify free disk space: expected a directory".into());
    }
    let mut path: Vec<u16> = directory.as_os_str().encode_wide().collect();
    // UNC directory names require the trailing separator.
    if path.last() != Some(&(b'\\' as u16)) {
        path.push(b'\\' as u16);
    }
    path.push(0);
    let mut available = 0;
    if unsafe {
        windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW(
            path.as_ptr(),
            &mut available,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    } == 0
    {
        return Err(disk_error(std::io::Error::last_os_error()));
    }
    Ok(available)
}

pub(crate) fn tree_bytes(root: &Path) -> Result<u64, String> {
    let mut total: u64 = 0;
    for entry in walkdir::WalkDir::new(root).follow_links(false) {
        let entry = entry.map_err(|_| "Unreadable migration source")?;
        total = total.saturating_add(
            fs::symlink_metadata(entry.path())
                .map_err(crate::io_context::io_ctx("symlink_metadata", entry.path()))?
                .len(),
        );
    }
    Ok(total)
}

pub(crate) fn owns(home: &Path, session: &RuntimeSession, id: &str, source: &Path) -> bool {
    crate::commands::library_read_profile_readonly(source).is_ok_and(|mut profile| {
        if profile.scope.is_none()
            && crate::library_sync::legacy_owner_evidence(home, id, &profile, session)
        {
            profile.scope = Some(crate::spaces::SidecarScope::for_session(session));
        }
        !profile.is_system && crate::ownership::require_profile(&profile, session).is_ok()
    })
}

pub fn has_owned_legacy_sources(home: &Path, session: &RuntimeSession) -> Result<bool, String> {
    let entries = match fs::read_dir(WorkspacePaths::legacy_skills(home)) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error.to_string()),
    };
    for entry in entries {
        let entry = entry.map_err(|error| error.to_string())?;
        let id = entry.file_name().to_string_lossy().into_owned();
        if id != crate::system_skill::SYSTEM_MANAGER_ID
            && crate::commands::validate_skill_id_for_lock(&id).is_ok()
            && entry
                .file_type()
                .map_err(|error| error.to_string())?
                .is_dir()
            && owns(home, session, &id, &entry.path())
        {
            return Ok(true);
        }
    }
    Ok(false)
}

pub(crate) fn legacy_deployments(home: &Path, session: &RuntimeSession) -> PathBuf {
    session
        .storage_root(home)
        .join("deployments")
        .join(session.user_id())
        .join("deployments.json")
}

pub(crate) fn preserve_projection(
    home: &Path,
    paths: &WorkspacePaths<'_>,
    backup: &Path,
    id: &str,
) -> Result<(), String> {
    let old = home.join("projections").join(id);
    if !old.exists() || paths.projections().join(id).exists() {
        return Ok(());
    }
    let stage = backup.join(format!("projection-stage-{}", uuid::Uuid::new_v4()));
    copy_verified(&old, &stage)?;
    let source = home.join("skills").join(id);
    let destination = paths.skills().join(id);
    let old_source =
        fs::canonicalize(&source).map_err(crate::io_context::io_ctx("canonicalize", &source))?;
    let new_source = fs::canonicalize(&destination)
        .map_err(crate::io_context::io_ctx("canonicalize", &destination))?;
    let old_projection =
        fs::canonicalize(&old).map_err(crate::io_context::io_ctx("canonicalize", &old))?;
    let final_projection = paths.projections().join(id);
    let mut walk = walkdir::WalkDir::new(&stage)
        .follow_links(false)
        .sort_by_file_name()
        .into_iter();
    while let Some(entry) = walk.next() {
        let entry = entry.map_err(|_| "Unreadable projection snapshot")?;
        let metadata =
            fs::symlink_metadata(entry.path()).map_err(|_| "Unreadable projection snapshot")?;
        if is_link(&metadata) {
            if entry.file_type().is_dir() {
                walk.skip_current_dir();
            }
            let target = fs::read_link(entry.path()).map_err(|_| "Unreadable projection link")?;
            let replacement = if let Ok(relative) = target.strip_prefix(&old_source) {
                Some(new_source.join(relative))
            } else if let Ok(relative) = target.strip_prefix(&source) {
                Some(new_source.join(relative))
            } else if let Ok(relative) = target.strip_prefix(&old_projection) {
                Some(final_projection.join(relative))
            } else if let Ok(relative) = target.strip_prefix(&old) {
                Some(final_projection.join(relative))
            } else {
                None
            };
            if let Some(target) = replacement {
                crate::platform_fs::remove_link(entry.path()).map_err(|e| e.to_string())?;
                #[cfg(unix)]
                std::os::unix::fs::symlink(target, entry.path()).map_err(|e| e.to_string())?;
                #[cfg(windows)]
                {
                    let staged_target = target
                        .strip_prefix(&final_projection)
                        .map_or(target.clone(), |relative| stage.join(relative));
                    crate::platform_fs::unix_fs::symlink(staged_target, entry.path())
                        .map_err(|e| e.to_string())?;
                }
            }
        } else if entry.file_name() == ".skillhub-projection.json" {
            let mut marker: serde_json::Value = runtime::read_private_json(entry.path())
                .map_err(|_| "Damaged projection snapshot; originals preserved")?;
            if marker["sourceRoot"]
                .as_str()
                .is_some_and(|value| Path::new(value) == old_source || Path::new(value) == source)
            {
                marker["sourceRoot"] = new_source.to_string_lossy().to_string().into();
                runtime::write_private_json(entry.path(), &marker)?;
            }
        }
    }
    runtime::ensure_private_directory(&paths.projections())?;
    // read_link strips the verbatim prefix for short junction targets. Compare
    // both spellings consistently before rebasing a moved stage.
    #[cfg(windows)]
    let canonical_stage = crate::commands::strip_windows_verbatim_prefix(
        &fs::canonicalize(&stage).map_err(crate::io_context::io_ctx("canonicalize", &stage))?,
    );
    crate::commands::rename_noreplace(&stage, &final_projection).map_err(
        crate::io_context::io_ctx2("rename", &stage, &final_projection),
    )?;
    #[cfg(windows)]
    {
        let mut walk = walkdir::WalkDir::new(&final_projection)
            .follow_links(false)
            .into_iter();
        while let Some(entry) = walk.next() {
            let entry = entry.map_err(|_| "Unreadable published projection")?;
            if is_link(
                &fs::symlink_metadata(entry.path())
                    .map_err(crate::io_context::io_ctx("symlink_metadata", entry.path()))?,
            ) {
                if entry.file_type().is_dir() {
                    walk.skip_current_dir();
                }
                let target = crate::commands::strip_windows_verbatim_prefix(
                    &fs::read_link(entry.path())
                        .map_err(crate::io_context::io_ctx("read_link", entry.path()))?,
                );
                if let Ok(relative) = target.strip_prefix(&canonical_stage) {
                    crate::platform_fs::remove_link(entry.path()).map_err(|e| e.to_string())?;
                    crate::platform_fs::unix_fs::symlink(
                        final_projection.join(relative),
                        entry.path(),
                    )
                    .map_err(|e| e.to_string())?;
                }
            }
        }
    }
    Ok(())
}

/// A new login only migrates its own objects. There is intentionally no global done flag.
pub fn migrate_at(home: &Path, user_home: &Path, session: &RuntimeSession) -> Result<(), String> {
    #[cfg(test)]
    {
        let real_home = dirs::home_dir().ok_or("Unable to identify real home")?;
        if home.starts_with(real_home.join(".skillhub"))
            || home.starts_with(real_home.join(".skillhub-dev"))
            || user_home == real_home
        {
            return Err("TEST_STORAGE_GUARD: refusing to migrate real user storage".into());
        }
    }
    let journal_path = WorkspacePaths::new(home, session)?
        .root()
        .join("migration-state.json");
    let before = fs::read(&journal_path).ok();
    let previously_completed = before
        .as_ref()
        .and_then(|bytes| serde_json::from_slice::<Journal>(bytes).ok())
        .is_some_and(|journal| journal.completed);
    match migrate_inner(home, user_home, session) {
        Ok(()) => Ok(()),
        // A failed later increment must not undo an earlier completed migration.
        // Partial new objects remain journaled and can be resumed or explicitly rolled back.
        Err(error) if previously_completed || fs::read(&journal_path).ok() == before => Err(error),
        Err(error) => match rollback_at(home, user_home, session) {
            Ok(()) => Err(error),
            Err(_) => Err(format!(
                "{error}; rollback needs review, both copies and the journal are preserved"
            )),
        },
    }
}

pub fn initialize_current(home: &Path) -> Result<(), String> {
    if !home.join("runtime/session.json").exists() {
        return Ok(());
    }
    // A stale/pending snapshot cannot prove the fast path. Let the original
    // exclusive path reread the recovery session and report any real errors.
    if let Ok(current) = runtime::runtime_session_snapshot_at(home) {
        #[cfg(test)]
        TEST_AFTER_SNAPSHOT.with(|hook| {
            if let Some(hook) = hook.borrow_mut().take() {
                hook();
            }
        });
        if !current.is_sync_pending() {
            if let Ok(Some(_lease)) = runtime::acquire_current_session_lease_at(home, &current) {
                if completed_without_pending_sources(home, &current)? {
                    return Ok(());
                }
            }
        }
    }
    let _switch = crate::workspace_busy::wait(
        crate::workspace_busy::WorkspaceBusy::Switch,
        crate::workspace_busy::WAIT,
        || false,
        || crate::spaces::try_lock(home, "switch.lock"),
    )?;
    let _lease = crate::identity_switch::lease_at(home)?;
    let current = runtime::read_session_for_recovery_at(home)?;
    if crate::identity_switch::pending(home) {
        return Err("Finish workspace recovery before migrating".into());
    }
    migrate_at(
        home,
        &crate::user_home_dir().ok_or("Cannot find home directory")?,
        &current,
    )
}

/// No fingerprint/copy or exclusive lock in the steady state. Revalidate the
/// per-account journal and scan legacy object metadata on every CLI process;
/// a new object, interrupted journal, or switch recovery always takes the slow path.
fn completed_without_pending_sources(
    home: &Path,
    session: &RuntimeSession,
) -> Result<bool, String> {
    if crate::identity_switch::pending(home) {
        return Ok(false);
    }
    let paths = WorkspacePaths::new(home, session)?;
    let journal_path = paths.root().join("migration-state.json");
    if !journal_path.try_exists().map_err(|e| e.to_string())? {
        return Ok(false);
    }
    let journal: Journal = runtime::read_private_json(&journal_path)?;
    if journal.version != 3 || journal.scope != crate::spaces::SidecarScope::for_session(session) {
        return Err("Invalid workspace migration identity".into());
    }
    if !journal.completed
        || journal
            .items
            .values()
            .chain(journal.trash_items.values())
            .any(|item| !item.archived)
        || has_owned_legacy_sources(home, session)?
    {
        return Ok(false);
    }
    // Trash is a separate legacy pool and can receive new owned objects too.
    let entries = match fs::read_dir(home.join("trash")) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(true),
        Err(e) => return Err(e.to_string()),
    };
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        if !entry.file_type().map_err(|e| e.to_string())?.is_dir() {
            continue;
        }
        let manifest = entry.path().join("recovery-manifest.json");
        if !manifest.try_exists().map_err(|e| e.to_string())? {
            continue;
        }
        let manifest: serde_json::Value = runtime::read_private_json(&manifest)?;
        if let Some(id) = manifest["skillId"].as_str() {
            if manifest["kind"] == "managed_asset"
                && crate::commands::validate_skill_id_for_lock(id).is_ok()
                && owns(home, session, id, &entry.path().join("skill"))
            {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

pub(crate) fn migrate_inner(
    home: &Path,
    user_home: &Path,
    session: &RuntimeSession,
) -> Result<(), String> {
    let paths = WorkspacePaths::new(home, session)?;
    runtime::ensure_private_directory(&paths.root())?;
    if runtime::guest_identity_matches_at(&session.storage_root(home), session.user_id()) {
        runtime::read_or_create_guest_user_id_at(&session.storage_root(home))?;
    } else if !paths.root().join("meta.json").exists() {
        paths.update_meta(
            serde_json::json!({"spaceId":session.space_id(),"userId":session.user_id()})
                .as_object()
                .ok_or("Invalid account metadata")?
                .clone(),
        )?;
    }
    let journal_path = paths.root().join("migration-state.json");
    let mut journal = if journal_path.exists() {
        let journal: Journal = runtime::read_private_json(&journal_path)?;
        if journal.version != 3
            || journal.scope != crate::spaces::SidecarScope::for_session(session)
        {
            return Err("Invalid workspace migration identity".into());
        }
        crate::commands::validate_skill_id_for_lock(&journal.backup_id)?;
        journal
    } else {
        let created_at = now()?;
        Journal {
            version: 3,
            scope: crate::spaces::SidecarScope::for_session(session),
            backup_id: format!("pool-v3-{}-{}", created_at, uuid::Uuid::new_v4()),
            created_at,
            retain_until: created_at.saturating_add(RETENTION_SECONDS),
            items: BTreeMap::new(),
            trash_items: BTreeMap::new(),
            links: vec![],
            deployments_digest: None,
            completed: false,
        }
    };
    let backup = home.join("migration-backups").join(&journal.backup_id);
    for (id, item) in journal.items.iter().chain(journal.trash_items.iter()) {
        crate::commands::validate_skill_id_for_lock(id)?;
        if id != &item.id {
            return Err("Invalid migration object identity".into());
        }
    }
    runtime::ensure_private_directory(&backup)?;
    // A process can stop after the atomic archive rename but before the journal write.
    // Only acknowledge that boundary after verifying both complete copies again.
    for (items, old_root, new_root, archive_root) in [
        (
            &mut journal.items,
            home.join("skills"),
            paths.skills(),
            backup.join("archived-legacy-skills"),
        ),
        (
            &mut journal.trash_items,
            home.join("trash"),
            paths.trash(),
            backup.join("archived-legacy-trash"),
        ),
    ] {
        for item in items.values_mut().filter(|item| !item.archived) {
            if fs::symlink_metadata(old_root.join(&item.id)).is_ok() {
                continue;
            }
            if fingerprint(&archive_root.join(&item.id))? != item.source_digest
                || fingerprint(&new_root.join(&item.id))? != item.source_digest
            {
                return Err("Interrupted archive cannot be verified; all copies preserved".into());
            }
            if let Some(expected) = &item.projection_digest {
                if fingerprint(&paths.projections().join(&item.id))? != *expected {
                    return Err("Interrupted projection changed; all copies preserved".into());
                }
            }
            item.archived = true;
        }
    }
    let old_state = legacy_deployments(home, session);
    let legacy = home.join("skills");
    let entries = match fs::read_dir(&legacy) {
        Ok(entries) => entries
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => vec![],
        Err(e) => return Err(e.to_string()),
    };
    let mut required: u64 = if old_state.exists() && !paths.deployments().exists() {
        fs::metadata(&old_state)
            .map_err(|e| e.to_string())?
            .len()
            .saturating_mul(2)
    } else {
        0
    };
    let mut candidates = Vec::new();
    for entry in entries {
        let id = entry.file_name().to_string_lossy().into_owned();
        if id == crate::system_skill::SYSTEM_MANAGER_ID
            || crate::commands::validate_skill_id_for_lock(&id).is_err()
            || !entry.file_type().map_err(|e| e.to_string())?.is_dir()
            || !owns(home, session, &id, &entry.path())
        {
            continue;
        }
        required = required.saturating_add(tree_bytes(&entry.path())?);
        let projection = home.join("projections").join(&id);
        if projection.exists() {
            required = required.saturating_add(tree_bytes(&projection)?);
        }
        candidates.push(id);
    }
    let mut trash_candidates = Vec::new();
    if let Ok(entries) = fs::read_dir(home.join("trash")) {
        for entry in entries {
            let entry = entry.map_err(|_| "Legacy Trash is unreadable")?;
            let id = entry.file_name().to_string_lossy().into_owned();
            if crate::commands::validate_skill_id_for_lock(&id).is_err()
                || !entry.file_type().map_err(|e| e.to_string())?.is_dir()
            {
                continue;
            }
            let manifest: serde_json::Value =
                match runtime::read_private_json(&entry.path().join("recovery-manifest.json")) {
                    Ok(value) => value,
                    Err(_) => continue,
                };
            let Some(skill) = manifest["skillId"].as_str() else {
                continue;
            };
            if manifest["kind"] != "managed_asset"
                || crate::commands::validate_skill_id_for_lock(skill).is_err()
                || !owns(home, session, skill, &entry.path().join("skill"))
            {
                continue;
            }
            required = required.saturating_add(tree_bytes(&entry.path())?);
            trash_candidates.push(id);
        }
    }
    let available = available_bytes(home)?.min(available_bytes(&paths.root())?);
    #[cfg(test)]
    let available = TEST_AVAILABLE_BYTES
        .with(|value| value.get())
        .unwrap_or(available);
    if available
        < required
            .checked_mul(22)
            .ok_or("Migration size overflow")?
            .div_ceil(10)
    {
        return Err("Not enough disk space for verified migration; original preserved".into());
    }
    if journal.completed && candidates.is_empty() && trash_candidates.is_empty() {
        return Ok(());
    }
    if paths.deployments().exists() && (journal.deployments_digest.is_none() || journal.completed) {
        let state: crate::deployments::Deployments =
            runtime::read_private_json(&paths.deployments())?;
        if state.version != 2 || state.scope != journal.scope {
            return Err("Invalid current deployment intent".into());
        }
        let digest = fingerprint(&paths.deployments())?;
        let snapshot = backup.join(format!("deployment-intent-{}.json", uuid::Uuid::new_v4()));
        fs::copy(paths.deployments(), &snapshot).map_err(crate::io_context::io_ctx2(
            "copy",
            &paths.deployments(),
            &snapshot,
        ))?;
        if fingerprint(&snapshot)? != digest {
            return Err("Deployment intent changed while preserving its snapshot".into());
        }
        journal.deployments_digest = Some(digest);
    }
    if !candidates.is_empty() || !trash_candidates.is_empty() {
        journal.retain_until = journal
            .retain_until
            .max(now()?.saturating_add(RETENTION_SECONDS));
    }
    journal.completed = false;
    runtime::write_private_json(&journal_path, &journal)?;
    if old_state.exists() && !paths.deployments().exists() {
        let value: crate::deployments::Deployments = runtime::read_private_json(&old_state)?;
        if value.scope != journal.scope || value.version != 2 {
            return Err("Invalid legacy deployments".into());
        }
        journal.deployments_digest = Some(fingerprint(&old_state)?);
        runtime::write_private_json(&journal_path, &journal)?;
        fs::copy(&old_state, backup.join("deployments.json")).map_err(
            crate::io_context::io_ctx2("copy", &old_state, &backup.join("deployments.json")),
        )?;
        fs::copy(&old_state, paths.deployments()).map_err(crate::io_context::io_ctx2(
            "copy",
            &old_state,
            &paths.deployments(),
        ))?;
        if fingerprint(&paths.deployments())? != fingerprint(&old_state)? {
            return Err("Deployment intent verification failed".into());
        }
    }
    for id in candidates {
        let source = legacy.join(&id);
        let destination = paths.skills().join(&id);
        if !journal.items.contains_key(&id) {
            let source_digest = fingerprint(&source)?;
            journal.items.insert(
                id.clone(),
                Item {
                    id: id.clone(),
                    source_digest,
                    destination_digest: String::new(),
                    archived: false,
                    projection_digest: None,
                },
            );
            journal.completed = false;
            runtime::write_private_json(&journal_path, &journal)?;
        }
        let item = journal
            .items
            .get(&id)
            .ok_or("Missing migration item")?
            .clone();
        if fingerprint(&source)? != item.source_digest {
            return Err("Legacy source changed; original preserved".into());
        }
        if !destination.exists() {
            let stage = backup.join("staging").join(&id);
            runtime::ensure_private_directory(stage.parent().ok_or("Invalid stage")?)?;
            if stage.exists() && fingerprint(&stage)? != item.source_digest {
                let interrupted = backup.join(format!("interrupted-{}", uuid::Uuid::new_v4()));
                crate::commands::rename_noreplace(&stage, &interrupted)
                    .map_err(|e| e.to_string())?;
            }
            if !stage.exists() {
                copy_verified(&source, &stage)?;
            }
            runtime::ensure_private_directory(&paths.skills())?;
            crate::commands::rename_noreplace(&stage, &destination)
                .map_err(crate::io_context::io_ctx2("rename", &stage, &destination))?;
        }
        if fingerprint(&destination)? != item.source_digest {
            return Err("Destination has local changes; migration paused".into());
        }
        checkpoint("copied")?;
        let old_projection = home.join("projections").join(&id);
        if old_projection.exists() {
            let preserved = backup.join("legacy-projections").join(&id);
            if !preserved.exists() {
                runtime::ensure_private_directory(preserved.parent().ok_or("Invalid backup")?)?;
                copy_verified(&old_projection, &preserved)?;
            } else if fingerprint(&preserved)? != fingerprint(&old_projection)? {
                return Err("Legacy projection changed; migration paused".into());
            }
            // Preserve the active and retired edit surfaces before changing Agent links.
            preserve_projection(home, &paths, &backup, &id)?;
        }
        journal
            .items
            .get_mut(&id)
            .ok_or("Missing migration item")?
            .destination_digest = fingerprint(&destination)?;
        runtime::write_private_json(&journal_path, &journal)?;
        // Registered Agent roots are reconstructed; paths in metadata never authorize a link mutation.
        for (agent, _, relative) in crate::known_agents() {
            let directory = user_home.join(relative);
            let slots = match fs::read_dir(&directory) {
                Ok(slots) => slots,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(e.to_string()),
            };
            for slot in slots {
                let slot = slot.map_err(|e| e.to_string())?;
                let actual = match fs::canonicalize(slot.path()) {
                    Ok(path) => path,
                    Err(_) => continue,
                };
                let canonical_source = fs::canonicalize(&source)
                    .map_err(crate::io_context::io_ctx("canonicalize", &source))?;
                let old_generations = fs::canonicalize(&old_projection).ok();
                if actual != canonical_source
                    && !old_generations
                        .as_ref()
                        .is_some_and(|root| actual.starts_with(root))
                {
                    continue;
                }
                // Marker ownership is validated by the existing projection implementation.
                if !crate::commands::migration_link_owned_at(home, &legacy, &id, &slot.path()) {
                    return Err("Legacy Agent link cannot be verified; original preserved".into());
                }
                let generated = if paths.projections().join(&id).join("current").exists() {
                    crate::commands::migrated_projection_at(home, &paths.skills(), &id)?
                } else {
                    crate::commands::refresh_skill_projection_at(home, &paths.skills(), &id)?
                };
                let slot_name = slot.file_name().to_string_lossy().into_owned();
                let old_declared = fs::read_link(slot.path())
                    .map_err(|_| "Unable to snapshot original Agent link")?;
                let record = Link {
                    agent: agent.into(),
                    slot: slot_name.clone(),
                    old_target: actual.clone(),
                    old_declared,
                    new_target: generated.clone(),
                };
                journal
                    .links
                    .retain(|link| link.agent != agent || link.slot != slot_name);
                journal.links.push(record);
                runtime::write_private_json(&journal_path, &journal)?;
                crate::commands::migrate_agent_projection_link(
                    &slot.path(),
                    &actual,
                    &generated,
                    home,
                )?;
                if !crate::platform_fs::projection_resource_matches(&slot.path(), &generated) {
                    return Err("Agent link switch failed; migration journal preserved".into());
                }
                checkpoint("link_switched")?;
            }
        }
        let new_projection = paths.projections().join(&id);
        if new_projection.exists() {
            journal
                .items
                .get_mut(&id)
                .ok_or("Missing migration item")?
                .projection_digest = Some(fingerprint(&new_projection)?);
            runtime::write_private_json(&journal_path, &journal)?;
        }
        if let Some(expected) = &journal.deployments_digest {
            if fingerprint(&paths.deployments())? != *expected {
                return Err("Deployment intent changed; archive refused".into());
            }
        }
        if fingerprint(&source)? != item.source_digest
            || fingerprint(&destination)? != item.source_digest
        {
            return Err("Workspace changed before archive; both copies preserved".into());
        }
        if old_projection.exists()
            && fingerprint(&old_projection)?
                != fingerprint(&backup.join("legacy-projections").join(&id))?
        {
            return Err(
                "Legacy projection changed before archive; both edit surfaces preserved".into(),
            );
        }
        let archive = backup.join("archived-legacy-skills").join(&id);
        runtime::ensure_private_directory(archive.parent().ok_or("Invalid archive")?)?;
        crate::commands::rename_noreplace(&source, &archive)
            .map_err(crate::io_context::io_ctx2("rename", &source, &archive))?;
        journal
            .items
            .get_mut(&id)
            .ok_or("Missing migration item")?
            .archived = true;
        runtime::write_private_json(&journal_path, &journal)?;
        checkpoint("archived")?;
    }
    for id in trash_candidates {
        let source = home.join("trash").join(&id);
        let destination = paths.trash().join(&id);
        let digest = fingerprint(&source)?;
        let item = journal
            .trash_items
            .entry(id.clone())
            .or_insert_with(|| Item {
                id: id.clone(),
                source_digest: digest.clone(),
                destination_digest: digest.clone(),
                archived: false,
                projection_digest: None,
            });
        if item.source_digest != digest {
            return Err("Legacy Trash changed; both copies preserved".into());
        }
        runtime::write_private_json(&journal_path, &journal)?;
        if !destination.exists() {
            let stage = backup.join(format!("trash-stage-{}", uuid::Uuid::new_v4()));
            copy_verified(&source, &stage)?;
            runtime::ensure_private_directory(&paths.trash())?;
            crate::commands::rename_noreplace(&stage, &destination)
                .map_err(crate::io_context::io_ctx2("rename", &stage, &destination))?;
        }
        if fingerprint(&destination)? != digest || fingerprint(&source)? != digest {
            return Err("Trash copy verification failed; originals preserved".into());
        }
        let archive = backup.join("archived-legacy-trash").join(&id);
        runtime::ensure_private_directory(archive.parent().ok_or("Invalid Trash archive")?)?;
        crate::commands::rename_noreplace(&source, &archive)
            .map_err(crate::io_context::io_ctx2("rename", &source, &archive))?;
        journal
            .trash_items
            .get_mut(&id)
            .ok_or("Missing Trash journal item")?
            .archived = true;
        runtime::write_private_json(&journal_path, &journal)?;
    }
    journal.completed = true;
    runtime::write_private_json(&journal_path, &journal)
}

/// Restores the original objects only while every published copy is unchanged.
/// New copies are retained in the backup; this never deletes a user's work.
pub fn rollback_at(home: &Path, user_home: &Path, session: &RuntimeSession) -> Result<(), String> {
    let paths = WorkspacePaths::new(home, session)?;
    let journal_path = paths.root().join("migration-state.json");
    if !journal_path.exists() {
        return Ok(());
    }
    let mut journal: Journal = runtime::read_private_json(&journal_path)?;
    if journal.version != 3
        || journal.scope != crate::spaces::SidecarScope::for_session(session)
        || now()? > journal.retain_until
    {
        return Err("Migration rollback identity or retention window is invalid".into());
    }
    crate::commands::validate_skill_id_for_lock(&journal.backup_id)?;
    let backup = home.join("migration-backups").join(&journal.backup_id);
    if let Some(expected) = &journal.deployments_digest {
        if paths.deployments().exists() && fingerprint(&paths.deployments())? != *expected {
            return Err("Deployment intent changed after migration; rollback refused".into());
        }
    }
    // Complete preflight before restoring even one directory or link.
    for item in journal.items.values() {
        crate::commands::validate_skill_id_for_lock(&item.id)?;
        let original = home.join("skills").join(&item.id);
        let archived = backup.join("archived-legacy-skills").join(&item.id);
        let destination = paths.skills().join(&item.id);
        if original.exists() && fingerprint(&original)? != item.source_digest {
            return Err("Legacy files changed after migration; rollback refused".into());
        }
        if archived.exists() && fingerprint(&archived)? != item.source_digest {
            return Err("Migration backup changed; rollback refused".into());
        }
        if !item.destination_digest.is_empty()
            && destination.exists()
            && fingerprint(&destination)? != item.destination_digest
        {
            return Err("Migrated files contain new changes; rollback refused".into());
        }
        if let Some(expected) = &item.projection_digest {
            if fingerprint(&paths.projections().join(&item.id))? != *expected {
                return Err("Migrated projection contains new changes; rollback refused".into());
            }
        }
    }
    for item in journal.trash_items.values() {
        crate::commands::validate_skill_id_for_lock(&item.id)?;
        for (path, expected) in [
            (paths.trash().join(&item.id), &item.destination_digest),
            (home.join("trash").join(&item.id), &item.source_digest),
            (
                backup.join("archived-legacy-trash").join(&item.id),
                &item.source_digest,
            ),
        ] {
            if path.exists() && fingerprint(&path)? != *expected {
                return Err("Trash contains new changes; rollback refused".into());
            }
        }
    }
    for link in &journal.links {
        let slot = crate::deployments::agent_slot(user_home, &link.agent, &link.slot)?;
        if fs::read_link(&slot).is_ok_and(|target| target == link.old_declared) {
            continue;
        }
        if !crate::platform_fs::projection_resource_matches(&slot, &link.new_target) {
            return Err("Agent link changed independently; rollback refused".into());
        }
    }
    for item in journal.items.values_mut() {
        let original = home.join("skills").join(&item.id);
        let archived = backup.join("archived-legacy-skills").join(&item.id);
        if !original.exists() && archived.exists() {
            crate::commands::rename_noreplace(&archived, &original)
                .map_err(crate::io_context::io_ctx2("rename", &archived, &original))?;
        }
        item.archived = false;
    }
    for item in journal.trash_items.values_mut() {
        let original = home.join("trash").join(&item.id);
        let archived = backup.join("archived-legacy-trash").join(&item.id);
        if !original.exists() && archived.exists() {
            crate::commands::rename_noreplace(&archived, &original)
                .map_err(crate::io_context::io_ctx2("rename", &archived, &original))?;
        }
        item.archived = false;
    }
    for link in &journal.links {
        let slot = crate::deployments::agent_slot(user_home, &link.agent, &link.slot)?;
        if fs::read_link(&slot).is_ok_and(|target| target == link.old_declared) {
            continue;
        }
        crate::commands::replace_migration_link_at(
            home,
            &slot,
            &link.new_target,
            &link.old_declared,
        )?;
        if fs::canonicalize(&slot).map_err(crate::io_context::io_ctx("canonicalize", &slot))?
            != link.old_target
        {
            return Err("Restored Agent target did not match its snapshot".into());
        }
    }
    journal.links.clear();
    journal.completed = false;
    runtime::write_private_json(&journal_path, &journal)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn available_bytes_checks_an_existing_long_directory() {
        use std::os::windows::ffi::OsStrExt;

        let fixture = Fixture::new();
        let component = "queue".repeat(24);
        let directory = fixture
            .root
            .join(&component)
            .join(&component)
            .join("inputs");
        assert!(directory.as_os_str().encode_wide().count() > 260);
        assert!(available_bytes(&directory).is_err());
        fs::create_dir_all(&directory).unwrap();
        available_bytes(&directory).unwrap();
        let file = directory.join("record");
        fs::write(&file, b"queue record").unwrap();
        assert!(available_bytes(&file).is_err());
    }

    #[test]
    fn fast_path_snapshot_switch_race_initializes_the_latest_identity() {
        let f = Fixture::new();
        f.migrate().unwrap();
        let next = runtime::new_space_session_at(
            &f.root,
            crate::spaces::Deployment::Official,
            Some(("next.fixture", &uuid::Uuid::new_v4().to_string())),
            f.session.generation(),
        )
        .unwrap();
        f.skill(
            "next-owned",
            Some(crate::spaces::SidecarScope::for_session(&next)),
        );
        let root = f.root.clone();
        let switched = next.clone();
        TEST_AFTER_SNAPSHOT.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move || {
                let _lease = crate::identity_switch::lease_at(&root).unwrap();
                runtime::write_space_session_at(&root, &switched).unwrap();
            }))
        });
        initialize_current(&f.root).unwrap();
        assert_eq!(runtime::runtime_session_snapshot_at(&f.root).unwrap(), next);
        let paths = WorkspacePaths::new(&f.root, &next).unwrap();
        assert!(paths.skills().join("next-owned/SKILL.md").is_file());
        assert!(!f.paths().skills().join("next-owned").exists());
        let journal: Journal =
            runtime::read_private_json(&paths.root().join("migration-state.json")).unwrap();
        assert!(journal.completed);
        assert_eq!(
            journal.scope,
            crate::spaces::SidecarScope::for_session(&next)
        );
    }

    #[test]
    fn completed_cli_fast_path_skips_exclusive_locks_but_detects_recovery_and_increments() {
        let f = Fixture::new();
        f.migrate().unwrap();
        let _switch = crate::spaces::try_lock(&f.root, "switch.lock")
            .unwrap()
            .unwrap();
        let _reader = runtime::acquire_current_session_lease_at(&f.root, &f.session)
            .unwrap()
            .unwrap();
        for _ in 0..8 {
            initialize_current(&f.root).unwrap();
        }
        let journal_path = f.paths().root().join("migration-state.json");
        let mut journal: Journal = runtime::read_private_json(&journal_path).unwrap();
        journal.completed = false;
        runtime::write_private_json(&journal_path, &journal).unwrap();
        assert!(!completed_without_pending_sources(&f.root, &f.session).unwrap());
        journal.completed = true;
        runtime::write_private_json(&journal_path, &journal).unwrap();
        f.skill(
            "increment",
            Some(crate::spaces::SidecarScope::for_session(&f.session)),
        );
        assert!(!completed_without_pending_sources(&f.root, &f.session).unwrap());
        drop(_reader);
        drop(_switch);
        initialize_current(&f.root).unwrap();
        assert!(f.paths().skills().join("increment/SKILL.md").is_file());
        let trash = f.root.join("trash/new-owned");
        runtime::ensure_private_directory(&trash).unwrap();
        copy_verified(&f.paths().skills().join("increment"), &trash.join("skill")).unwrap();
        runtime::write_private_json(
            &trash.join("recovery-manifest.json"),
            &serde_json::json!({"kind":"managed_asset", "skillId":"increment"}),
        )
        .unwrap();
        assert!(!completed_without_pending_sources(&f.root, &f.session).unwrap());
        initialize_current(&f.root).unwrap();
        assert!(f.paths().trash().join("new-owned/skill/SKILL.md").is_file());
        fs::write(crate::identity_switch::path(&f.root), "pending recovery").unwrap();
        assert!(!completed_without_pending_sources(&f.root, &f.session).unwrap());
        fs::remove_file(crate::identity_switch::path(&f.root)).unwrap();
        let other = RuntimeSession::migration_identity(
            crate::spaces::Deployment::Official,
            &uuid::Uuid::new_v4().to_string(),
        );
        assert!(!completed_without_pending_sources(&f.root, &other).unwrap());
    }
    use crate::{
        deployments::{Asset, Deployments, DevicePolicy, Intent},
        spaces::SidecarScope,
    };

    #[test]
    fn copy_verified_flushes_and_preserves_readonly_files() {
        let f = Fixture::new();
        let source = f.root.join("readonly-source");
        runtime::ensure_private_directory(&source).unwrap();
        let original = source.join("content");
        fs::write(&original, b"preserved bytes").unwrap();
        let writable = fs::metadata(&original).unwrap().permissions();
        let mut readonly = writable.clone();
        readonly.set_readonly(true);
        fs::set_permissions(&original, readonly).unwrap();
        let target = f.root.join("readonly-copy");
        let digest = copy_verified(&source, &target).unwrap();
        assert_eq!(digest, fingerprint(&source).unwrap());
        assert_eq!(digest, fingerprint(&target).unwrap());
        assert_eq!(
            fs::read(target.join("content")).unwrap(),
            b"preserved bytes"
        );
        assert!(fs::metadata(target.join("content"))
            .unwrap()
            .permissions()
            .readonly());
        // Restore the fixture's original permissions for portable teardown.
        fs::set_permissions(&original, writable.clone()).unwrap();
        fs::set_permissions(target.join("content"), writable).unwrap();
    }

    #[test]
    fn resumes_archive_rename_before_journal_commit_and_preserves_unknown_trash() {
        let fixture = Fixture::new();
        let trash = fixture.root.join("trash/unknown");
        runtime::ensure_private_directory(&trash).unwrap();
        fs::write(trash.join("local-note"), "keep").unwrap();
        let owned_trash = fixture.root.join("trash/owned");
        runtime::ensure_private_directory(&owned_trash).unwrap();
        copy_verified(
            &fixture.root.join("skills/demo"),
            &owned_trash.join("skill"),
        )
        .unwrap();
        runtime::write_private_json(
            &owned_trash.join("recovery-manifest.json"),
            &serde_json::json!({"kind":"managed_asset", "skillId":"demo"}),
        )
        .unwrap();
        migrate_at(&fixture.root, &fixture.home, &fixture.session).unwrap();
        let paths = WorkspacePaths::new(&fixture.root, &fixture.session).unwrap();
        let journal_path = paths.root().join("migration-state.json");
        let mut journal: Journal = runtime::read_private_json(&journal_path).unwrap();
        journal.items.get_mut("demo").unwrap().archived = false;
        journal.completed = false;
        runtime::write_private_json(&journal_path, &journal).unwrap();
        migrate_at(&fixture.root, &fixture.home, &fixture.session).unwrap();
        let journal: Journal = runtime::read_private_json(&journal_path).unwrap();
        assert!(journal.completed && journal.items["demo"].archived);
        assert_eq!(
            fs::read_to_string(trash.join("local-note")).unwrap(),
            "keep"
        );
        assert!(paths.skills().join("demo/.env").is_file());
        assert!(paths.trash().join("owned/skill/.env").is_file());
        assert!(!owned_trash.exists());
    }
    struct Fixture {
        root: PathBuf,
        home: PathBuf,
        session: RuntimeSession,
    }
    impl Fixture {
        fn new() -> Self {
            let root =
                std::env::temp_dir().join(format!("workspace-migration-{}", uuid::Uuid::new_v4()));
            let home = root.join("test-user-home");
            runtime::ensure_private_directory(&home).unwrap();
            runtime::test_sessions::sign_in(&root, &uuid::Uuid::new_v4().to_string());
            let session = runtime::read_session_for_recovery_at(&root).unwrap();
            let f = Self {
                root,
                home,
                session,
            };
            f.skill("demo", Some(SidecarScope::for_session(&f.session)));
            crate::commands::write_private_file(
                &f.root.join("skills/demo/.env"),
                "PRIVATE_FIXTURE=local-only\n",
            )
            .unwrap();
            let state = Deployments {
                version: 2,
                scope: SidecarScope::for_session(&f.session),
                device_policy: DevicePolicy::default(),
                assets: BTreeMap::from([
                    (
                        "local:demo".into(),
                        Asset {
                            skill_id: "demo".into(),
                            slot: "demo".into(),
                            agents: BTreeMap::from([
                                ("claude".into(), Intent::Enabled),
                                ("codex".into(), Intent::Disabled),
                                ("opencode".into(), Intent::Enabled),
                            ]),
                        },
                    ),
                    (
                        "entry:not-downloaded".into(),
                        Asset {
                            skill_id: "not-downloaded".into(),
                            slot: "not-downloaded".into(),
                            agents: BTreeMap::from([("claude".into(), Intent::Enabled)]),
                        },
                    ),
                ]),
                managed_links: vec![],
            };
            runtime::write_private_json(&legacy_deployments(&f.root, &f.session), &state).unwrap();
            f
        }
        fn skill(&self, id: &str, scope: Option<SidecarScope>) {
            let root = self.root.join("skills").join(id);
            runtime::ensure_private_directory(&root).unwrap();
            crate::commands::write_private_file(
                &root.join("SKILL.md"),
                "---\nname: demo\ndescription: Migration fixture\n---\n# Original\n",
            )
            .unwrap();
            runtime::write_private_json(
                &root.join(".skillhub.json"),
                &crate::SkillHubJson {
                    version: "1".into(),
                    skillhub: Some(crate::SkillHubProfile {
                        id: Some(id.into()),
                        name: Some(id.into()),
                        scope,
                        ..Default::default()
                    }),
                },
            )
            .unwrap();
        }
        fn paths(&self) -> WorkspacePaths<'_> {
            WorkspacePaths::new(&self.root, &self.session).unwrap()
        }
        fn migrate(&self) -> Result<(), String> {
            migrate_at(&self.root, &self.home, &self.session)
        }
        fn link(&self) -> PathBuf {
            crate::deployments::agent_slot(&self.home, "claude", "demo").unwrap()
        }
        fn link_original(&self) -> PathBuf {
            let projection = crate::commands::refresh_skill_projection_at(
                &self.root,
                &self.root.join("skills"),
                "demo",
            )
            .unwrap();
            runtime::ensure_private_directory(self.link().parent().unwrap()).unwrap();
            #[cfg(unix)]
            std::os::unix::fs::symlink(&projection, self.link()).unwrap();
            #[cfg(windows)]
            crate::platform_fs::unix_fs::symlink(&projection, self.link()).unwrap();
            projection
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn incremental_migration_preserves_all_bytes_owners_tombstones_and_waiting_intent() {
        let f = Fixture::new();
        let other = RuntimeSession::migration_identity(
            crate::spaces::Deployment::Official,
            &uuid::Uuid::new_v4().to_string(),
        );
        f.skill("other", Some(SidecarScope::for_session(&other)));
        f.skill("unknown", None);
        let untouched = fingerprint(&f.root.join("skills/other")).unwrap();
        let unknown = fingerprint(&f.root.join("skills/unknown")).unwrap();
        let before = fingerprint(&f.root.join("skills/demo")).unwrap();
        let desired = fs::read(legacy_deployments(&f.root, &f.session)).unwrap();
        f.migrate().unwrap();
        assert_eq!(
            fingerprint(&f.paths().skills().join("demo")).unwrap(),
            before
        );
        assert_eq!(fs::read(f.paths().deployments()).unwrap(), desired);
        assert_eq!(
            fingerprint(&f.root.join("skills/other")).unwrap(),
            untouched
        );
        assert_eq!(
            fingerprint(&f.root.join("skills/unknown")).unwrap(),
            unknown
        );
        let mut state = crate::deployments::load_at(&f.root, &f.home, &f.session).unwrap();
        let rows =
            crate::deployments::reconcile_at(&f.root, &f.home, &f.session, &[], &mut state, true)
                .unwrap();
        assert!(rows
            .iter()
            .any(|row| row.state == crate::deployments::Observation::WaitingForAgent));
        assert!(rows
            .iter()
            .any(|row| row.state == crate::deployments::Observation::PendingDownload));
        assert_eq!(state.assets["local:demo"].agents["codex"], Intent::Disabled);
        f.migrate().unwrap();
        assert!(!f.root.join("migration-complete.json").exists());
        state
            .assets
            .get_mut("local:demo")
            .unwrap()
            .agents
            .insert("claude".into(), Intent::Disabled);
        runtime::write_private_json(&f.paths().deployments(), &state).unwrap();
        let changed_intent = fs::read(f.paths().deployments()).unwrap();
        f.skill("later-owned", Some(SidecarScope::for_session(&f.session)));
        f.migrate().unwrap();
        assert!(f.paths().skills().join("later-owned/SKILL.md").is_file());
        assert_eq!(fs::read(f.paths().deployments()).unwrap(), changed_intent);
    }

    #[test]
    fn insufficient_space_never_copies_or_unlinks_original_data() {
        let f = Fixture::new();
        let old = f.link_original();
        let before = fingerprint(&f.root.join("skills")).unwrap();
        TEST_AVAILABLE_BYTES.with(|value| value.set(Some(0)));
        let result = f.migrate();
        TEST_AVAILABLE_BYTES.with(|value| value.set(None));
        assert!(result.unwrap_err().contains("Not enough disk space"));
        assert_eq!(fingerprint(&f.root.join("skills")).unwrap(), before);
        assert!(crate::platform_fs::projection_resource_matches(
            &f.link(),
            &old
        ));
        assert!(!f.paths().skills().join("demo").exists());
        assert!(!f.paths().deployments().exists());
    }

    #[test]
    fn every_object_boundary_resumes_and_failed_switch_restores_exact_link_text() {
        for phase in ["copied", "link_switched", "archived"] {
            let f = Fixture::new();
            f.link_original();
            let original_text = fs::read_link(f.link()).unwrap();
            TEST_FAIL_PHASE.with(|value| value.set(Some(phase)));
            assert!(f.migrate().is_err());
            TEST_FAIL_PHASE.with(|value| value.set(None));
            assert_eq!(fs::read_link(f.link()).unwrap(), original_text);
            assert!(f.root.join("skills/demo/.env").is_file());
            f.migrate().unwrap();
            assert!(fs::canonicalize(f.link())
                .unwrap()
                .starts_with(fs::canonicalize(f.paths().projections()).unwrap()));
            assert_eq!(
                fs::read_to_string(f.paths().skills().join("demo/.env")).unwrap(),
                "PRIVATE_FIXTURE=local-only\n"
            );
        }
    }

    #[test]
    fn rollback_keeps_fourteen_days_and_refuses_to_overwrite_new_edits() {
        let f = Fixture::new();
        f.link_original();
        let before = now().unwrap();
        f.migrate().unwrap();
        let after = now().unwrap();
        let mut journal: Journal =
            runtime::read_private_json(&f.paths().root().join("migration-state.json")).unwrap();
        assert!((before..=after).contains(&journal.created_at));
        assert!(journal.retain_until - journal.created_at >= RETENTION_SECONDS);
        assert!(journal.retain_until <= after + RETENTION_SECONDS);
        fs::write(
            f.paths().skills().join("demo/.env"),
            "PRIVATE_FIXTURE=new-edit\n",
        )
        .unwrap();
        assert!(rollback_at(&f.root, &f.home, &f.session)
            .unwrap_err()
            .contains("new changes"));
        assert!(!f.root.join("skills/demo").exists());
        assert_eq!(
            fs::read_to_string(f.paths().skills().join("demo/.env")).unwrap(),
            "PRIVATE_FIXTURE=new-edit\n"
        );
        journal.retain_until = 0;
        runtime::write_private_json(&f.paths().root().join("migration-state.json"), &journal)
            .unwrap();
        assert!(rollback_at(&f.root, &f.home, &f.session).is_err());
    }

    #[test]
    fn unflushed_projection_edits_and_retired_generations_keep_their_live_bytes() {
        let f = Fixture::new();
        let old = f.link_original();
        let edited = "# Unflushed Agent edit\n";
        fs::write(old.join("SKILL.md"), edited).unwrap();
        f.migrate().unwrap();
        assert_eq!(
            fs::read_to_string(f.link().join("SKILL.md")).unwrap(),
            edited
        );
        let journal: Journal =
            runtime::read_private_json(&f.paths().root().join("migration-state.json")).unwrap();
        let preserved = f
            .root
            .join("migration-backups")
            .join(journal.backup_id)
            .join("legacy-projections/demo");
        assert!(walkdir::WalkDir::new(preserved)
            .follow_links(false)
            .into_iter()
            .filter_map(Result::ok)
            .any(|entry| entry.file_name() == "SKILL.md"
                && fs::read_to_string(entry.path()).is_ok_and(|body| body == edited)));
    }

    #[cfg(unix)]
    #[test]
    fn full_copy_preserves_private_modes_empty_directories_and_does_not_follow_links() {
        use std::os::unix::fs::PermissionsExt;
        let f = Fixture::new();
        let source = f.root.join("skills/demo");
        runtime::ensure_private_directory(&source.join("empty")).unwrap();
        std::os::unix::fs::symlink("/does-not-exist/private", source.join("external")).unwrap();
        let copy = f.root.join("copy");
        copy_verified(&source, &copy).unwrap();
        assert_eq!(
            fs::read_link(copy.join("external")).unwrap(),
            PathBuf::from("/does-not-exist/private")
        );
        assert_eq!(
            fs::metadata(copy.join(".env"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        assert!(copy.join("empty").is_dir());
    }
}
