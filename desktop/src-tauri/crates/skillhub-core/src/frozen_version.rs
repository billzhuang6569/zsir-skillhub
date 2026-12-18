//! Immutable Git objects for one version submission; tokens never name caller paths.
use super::*;
use crate::server_request::SpaceHandle;
use std::sync::{LazyLock, Mutex};

#[derive(Clone)]
pub struct FrozenVersion {
    skill_id: String,
    space: Option<SpaceHandle>,
    session: Option<crate::runtime_env::RuntimeSession>,
    pub hash: String,
    before: Option<String>,
}

pub(crate) static FROZEN: LazyLock<Mutex<HashMap<String, FrozenVersion>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[cfg(test)]
pub(crate) fn freeze_for_outbox_test(
    root: &Path,
    session: &crate::runtime_env::RuntimeSession,
    skill_id: &str,
    version: &str,
) -> String {
    let profile = SkillHubProfile::default();
    library_write_profile(root, &profile).unwrap();
    let (hash, before) = capture_at(root, "confirm", version, &profile.version_metadata).unwrap();
    let token = uuid::Uuid::new_v4().to_string();
    FROZEN.lock().unwrap().insert(
        token.clone(),
        FrozenVersion {
            skill_id: skill_id.into(),
            space: Some(crate::server_request::SpaceRegistry::handle(Some(session))),
            session: Some(session.clone()),
            hash,
            before,
        },
    );
    token
}

pub(crate) fn capture_at(
    root: &Path,
    message: &str,
    version: &str,
    metadata: &crate::version_policy::VersionMetadata,
) -> Result<(String, Option<String>), String> {
    crate::version_policy::ordinal(version).ok_or("版本号无效")?;
    let repo = crate::version_policy::init_repository(root).map_err(|e| e.to_string())?;
    let before = crate::version_policy::head(root);
    let tree_id = source_edits::content_tree(root, &repo)?;
    if source_edits::content_tree(root, &repo)? != tree_id {
        return Err("内容正在变化，请稍后重试".into());
    }
    let tree = repo.find_tree(tree_id).map_err(|e| e.to_string())?;
    crate::version_policy::tree_content(&repo, &tree)?;
    let md = tree.get_name("SKILL.md").ok_or("快照缺少 SKILL.md")?;
    let blob = repo.find_blob(md.id()).map_err(|e| e.to_string())?;
    let text = std::str::from_utf8(blob.content()).map_err(|e| e.to_string())?;
    crate::skill_document::parse_skill_document(text).env_declarations()?;
    let parent = repo.head().ok().and_then(|h| h.peel_to_commit().ok());
    if let Some(parent) = parent.as_ref().filter(|parent| parent.tree_id() == tree_id) {
        let mapped = metadata
            .commits
            .get(&parent.id().to_string())
            .cloned()
            .or_else(|| crate::version_policy::saved_current(root, metadata));
        let protected = mapped.as_ref().is_some_and(|mapped| {
            mapped.receipt.is_some()
                || mapped.formal_version_id.is_some()
                || matches!(
                    mapped.pending,
                    Some(crate::version_policy::VersionIntent::Formal { .. })
                )
        });
        // An exact pending save must keep its original request identity.
        let pending_save = mapped.as_ref().is_some_and(|mapped| {
            matches!(&mapped.pending,
            Some(crate::version_policy::VersionIntent::Save { label, .. }) if label == version)
        });
        let trailer = format!("SkillHub-Version: {version}");
        if protected
            || pending_save
            || parent
                .message()
                .unwrap_or("")
                .lines()
                .any(|line| line == trailer)
        {
            return Ok((parent.id().to_string(), before));
        }
    }
    let signature =
        git2::Signature::now("SkillHub Local", "skillhub@local").map_err(|e| e.to_string())?;
    crate::profile_storage::prepare_git_write(root)?;
    let hash = repo
        .commit(
            None,
            &signature,
            &signature,
            &format!("{message}\n\nSkillHub-Version: {version}"),
            &tree,
            &parent.iter().collect::<Vec<_>>(),
        )
        .map_err(|e| e.to_string())?;
    Ok((hash.to_string(), before))
}

fn lookup(token: &str) -> Result<FrozenVersion, String> {
    FROZEN
        .lock()
        .map_err(|e| e.to_string())?
        .get(token)
        .cloned()
        .ok_or_else(|| "提交快照已失效，请重新打开版本窗口".into())
}

pub fn checked(token: &str, skill_id: &str) -> Result<FrozenVersion, String> {
    let frozen = lookup(token)?;
    if frozen.skill_id != skill_id {
        return Err("提交快照不属于当前 Skill".into());
    }
    let session = crate::runtime_env::optional_session_snapshot_at(&skillhub_dir())?;
    if let Some(expected) = &frozen.space {
        crate::spaces::require_handle(session.as_ref().ok_or(crate::spaces::STALE)?, expected)?;
    }
    if !frozen.matches_scope(skill_id, &session) {
        return Err(crate::spaces::STALE.into());
    }
    Ok(frozen)
}

impl FrozenVersion {
    fn matches_scope(
        &self,
        skill_id: &str,
        session: &Option<crate::runtime_env::RuntimeSession>,
    ) -> bool {
        self.skill_id == skill_id && &self.session == session
    }
    pub fn record_hash(&self, root: &Path) -> Result<String, String> {
        let head = crate::version_policy::head(root);
        if head == self.before || head.as_deref() == Some(&self.hash) {
            return Ok(self.hash.clone());
        }
        let repo = crate::version_policy::open_repository(root).map_err(|e| e.to_string())?;
        let saved = repo
            .find_commit(git2::Oid::from_str(&self.hash).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        let current = repo
            .head()
            .and_then(|h| h.peel_to_commit())
            .map_err(|e| e.to_string())?;
        if saved.tree_id() != current.tree_id() {
            return Err("本机版本记录已变化，请补全本机记录".into());
        }
        // Reuse the matching current commit; never rewind intervening history.
        Ok(current.id().to_string())
    }
    pub fn require_matching_working_tree(&self, root: &Path) -> Result<(), String> {
        let repo = crate::version_policy::open_repository(root).map_err(|e| e.to_string())?;
        let commit = repo
            .find_commit(git2::Oid::from_str(&self.hash).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
        let identity = crate::version_policy::commit_content(&repo, &commit)?;
        let current =
            crate::library_sync::content::local_identity(root, Some(&identity.executable_paths))?.0;
        if current != identity {
            return Err("内容已变化，请补全本机记录".into());
        }
        Ok(())
    }
    pub fn activate(&self, root: &Path) -> Result<(), String> {
        let head = crate::version_policy::head(root);
        if head.as_deref() == Some(&self.hash) {
            return Ok(());
        }
        let repo = crate::version_policy::open_repository(root).map_err(|e| e.to_string())?;
        if head != self.before {
            return Err("本机版本记录已变化，请补全本机记录".into());
        }
        let name = repo
            .find_reference("HEAD")
            .ok()
            .and_then(|h| h.symbolic_target().ok().flatten().map(str::to_string))
            .ok_or("当前历史分支状态无效，请核对后重试")?;
        let previous = self
            .before
            .as_deref()
            .map(git2::Oid::from_str)
            .transpose()
            .map_err(|e| e.to_string())?
            .unwrap_or(git2::Oid::ZERO_SHA1);
        crate::profile_storage::prepare_git_write(root)?;
        repo.reference_matching(
            &name,
            git2::Oid::from_str(&self.hash).map_err(|e| e.to_string())?,
            true,
            previous,
            "保存已提交快照",
        )
        .map_err(|e| e.to_string())?;
        crate::profile_storage::prepare_git_write(root)?;
        repo.set_head(&name).map_err(|e| e.to_string())?;
        let tree = repo
            .find_commit(git2::Oid::from_str(&self.hash).map_err(|e| e.to_string())?)
            .and_then(|c| c.tree())
            .map_err(|e| e.to_string())?;
        let mut index = repo.index().map_err(|e| e.to_string())?;
        index.read_tree(&tree).map_err(|e| e.to_string())?;
        crate::profile_storage::prepare_git_write(root)?;
        index.write().map_err(|e| e.to_string())
    }
}

#[cfg(test)]
#[test]
fn frozen_tree_excludes_live_and_retired_private_aliases() {
    let root = std::env::temp_dir().join(format!("frozen-alias-{}", uuid::Uuid::new_v4()));
    fs::create_dir_all(root.join("nested/.skillhub")).unwrap();
    fs::write(root.join("SKILL.md"), "# Safe").unwrap();
    fs::write(root.join("nested/.skillhub/private"), "fixture").unwrap();
    git2::Repository::init(&root).unwrap();
    for (private, alias) in [
        (".git/config", "config"),
        ("nested/.skillhub/private", "note"),
    ] {
        fs::hard_link(root.join(private), root.join(alias)).unwrap();
    }
    for version in ["0.1.0", "0.1.1"] {
        let (hash, _) = capture_at(&root, "save", version, &Default::default()).unwrap();
        let repo = git2::Repository::open(&root).unwrap();
        let tree = repo
            .find_commit(hash.parse().unwrap())
            .unwrap()
            .tree()
            .unwrap();
        assert!(tree.get_name("SKILL.md").is_some());
        assert!(tree.get_name("config").is_none() && tree.get_name("note").is_none());
    }
    fs::remove_dir_all(root).unwrap();
}

pub async fn freeze_skill_version(
    skill_id: String,
    message: String,
    version: String,
    space: Option<SpaceHandle>,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let _expected = expected_session_lease(space.as_ref())?;
        validate_skill_id(&skill_id)?;
        reject_system_skill_mutation(&skill_id)?;
        if !crate::version_note::valid_message(&message) {
            return Err("变更说明需为 1–500 字符".into());
        }
        let _lock = crate::skill_lock::lock_skill_dir(&skill_id)?;
        reconcile_skill_projection_at(&skillhub_dir(), &skills_dir(), &skill_id)?;
        let root = skill_path(&skill_id);
        let profile = library_read_profile_readonly(&root)?;
        let session = crate::runtime_env::optional_session_snapshot_at(&skillhub_dir())?;
        let _lease = version_session_lease(&profile)?;
        let (hash, before) = capture_at(&root, &message, &version, &profile.version_metadata)?;
        let token = uuid::Uuid::new_v4().to_string();
        let mut snapshots = FROZEN.lock().map_err(|e| e.to_string())?;
        // A stale release cannot enter the new workspace. Retire unreachable
        // snapshots when the next verified session freezes a version.
        if space.is_some() {
            snapshots.retain(|_, entry| entry.space.is_none() || entry.space == space);
        }
        snapshots.insert(
            token.clone(),
            FrozenVersion {
                skill_id,
                space,
                session,
                hash,
                before,
            },
        );
        Ok(token)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrozenPackage {
    pub package: SkillPackage,
    pub skill_md: String,
    pub env_dependencies: Vec<crate::skill_document::EnvDeclaration>,
}

/// The outbox caller holds the current-session lease. Compare against that
/// session without recursively acquiring the session lock.
pub(crate) fn package_for_outbox(
    home: &Path,
    session: &crate::runtime_env::RuntimeSession,
    skill_id: &str,
    token: &str,
    version_label: &str,
) -> Result<FrozenPackage, String> {
    validate_skill_id(skill_id)?;
    let frozen = lookup(token)?;
    if frozen.skill_id != skill_id || frozen.session.as_ref() != Some(session) {
        return Err(crate::spaces::STALE.into());
    }
    if let Some(handle) = &frozen.space {
        crate::spaces::require_handle(session, handle)?;
    }
    let _lock = crate::skill_lock::lock_skill_dir_at(home, skill_id)?;
    let paths = crate::workspace::WorkspacePaths::new(home, session)?;
    let root = paths.skills().join(skill_id);
    crate::workspace::WorkspacePaths::validate_components(home, &root)?;
    let profile = library_read_profile_readonly(&root)?;
    if is_system_skill_id(skill_id) || profile.is_system {
        return Err("系统 Skill 不能共享".into());
    }
    let repo = crate::version_policy::open_repository(&root).map_err(|e| e.to_string())?;
    let commit = repo
        .find_commit(git2::Oid::from_str(&frozen.hash).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    let label = profile
        .version_metadata
        .commits
        .get(&frozen.hash)
        .map(|version| version.label.as_str())
        .or_else(|| {
            commit
                .message()
                .ok()?
                .lines()
                .last()?
                .strip_prefix("SkillHub-Version: ")
        });
    if label != Some(version_label) {
        return Err("冻结快照与确认的版本号不一致".into());
    }
    package_at(&root, &frozen.hash)
}

pub(crate) fn package_at(root: &Path, hash: &str) -> Result<FrozenPackage, String> {
    let repo = crate::version_policy::open_repository(root).map_err(|e| e.to_string())?;
    let tree = repo
        .find_commit(git2::Oid::from_str(hash).map_err(|e| e.to_string())?)
        .and_then(|c| c.tree())
        .map_err(|e| e.to_string())?;
    let identity = crate::version_policy::tree_content(&repo, &tree)?;
    let mut files = Vec::new();
    let mut failure = None;
    tree.walk(git2::TreeWalkMode::PreOrder, |prefix, entry| {
        let relative = format!("{prefix}{}", entry.name().unwrap_or_default());
        if relative == ".skillhub.json" || should_skip(Path::new(&relative)) {
            return git2::TreeWalkResult::Ok;
        }
        if entry.kind() == Some(git2::ObjectType::Blob) {
            match repo.find_blob(entry.id()) {
                Ok(blob) => files.push((relative, blob.content().to_vec())),
                Err(e) => {
                    failure = Some(e.to_string());
                    return git2::TreeWalkResult::Abort;
                }
            }
        }
        git2::TreeWalkResult::Ok
    })
    .map_err(|e| e.to_string())?;
    if let Some(error) = failure {
        return Err(error);
    }
    files.sort_by(|a, b| a.0.cmp(&b.0));
    let skill_md = String::from_utf8(
        files
            .iter()
            .find(|(name, _)| name == "SKILL.md")
            .ok_or("快照缺少 SKILL.md")?
            .1
            .clone(),
    )
    .map_err(|e| e.to_string())?;
    let env_dependencies =
        crate::skill_document::parse_skill_document(&skill_md).env_declarations()?;
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    for (name, bytes) in files {
        let mode = if identity.executable_paths.contains(&name) {
            0o755
        } else {
            0o644
        };
        writer
            .start_file(
                name,
                SimpleFileOptions::default()
                    .compression_method(zip::CompressionMethod::Deflated)
                    .last_modified_time(ZipDateTime::default())
                    .unix_permissions(mode),
            )
            .map_err(|e| e.to_string())?;
        writer.write_all(&bytes).map_err(|e| e.to_string())?;
    }
    let bytes = writer.finish().map_err(|e| e.to_string())?.into_inner();
    if bytes.len() > 20 * 1024 * 1024 {
        return Err("Skill 压缩包超过 20 MB".into());
    }
    Ok(FrozenPackage {
        package: SkillPackage {
            base64: BASE64.encode(&bytes),
            sha256: format!("{:x}", Sha256::digest(&bytes)),
            size: bytes.len(),
            content_hash: identity.content_hash,
            executable_paths: identity.executable_paths,
        },
        skill_md,
        env_dependencies,
    })
}

/// Resolve the user's confirmed saved identity while holding the Skill lock.
/// The caller already holds the current-session lease.
pub(crate) fn saved_for_outbox(
    home: &Path,
    session: &crate::runtime_env::RuntimeSession,
    intent: &crate::operation_outbox::Intent,
    expected_receipt: Option<uuid::Uuid>,
    expected_hash: Option<&str>,
    operation_id: uuid::Uuid,
) -> Result<(FrozenPackage, crate::operation_outbox::PreparationInput), String> {
    use crate::operation_outbox::{Intent, PreparationInput, SavedSelection, VersionTarget};
    use crate::version_policy::{CommitVersion, VersionIntent};
    let stale = || "已保存版本或账号绑定已变化，请重新确认".to_string();
    let Intent::PrepareVersion {
        local_skill_id,
        target,
        version_label,
    } = intent
    else {
        return Err(stale());
    };
    validate_skill_id(local_skill_id)?;
    crate::version_policy::ordinal(version_label).ok_or_else(stale)?;
    if is_system_skill_id(local_skill_id) || (expected_receipt.is_none() && expected_hash.is_none())
    {
        return Err(stale());
    }
    let _lock = crate::skill_lock::lock_skill_dir_at(home, local_skill_id)?;
    let root = crate::workspace::WorkspacePaths::new(home, session)?
        .skills()
        .join(local_skill_id);
    crate::workspace::WorkspacePaths::validate_components(home, &root)?;
    let profile = library_read_profile_readonly(&root)?;
    crate::spaces::require_profile(&profile, session)?;
    if profile.is_system {
        return Err(stale());
    }
    let local_id = profile
        .id
        .as_deref()
        .and_then(|id| uuid::Uuid::parse_str(id).ok())
        .ok_or_else(stale)?;
    let author_skill_id = match target {
        VersionTarget::LibraryEntry {
            entry_id,
            expected_revision,
            expected_author_skill_id,
            share_preparation,
        } if *expected_revision > 0
            && profile.library_account_id.as_deref() == Some(session.user_id())
            && profile.library_entry_id.as_deref() == Some(entry_id.to_string().as_str()) =>
        {
            let local = profile.server_id.as_deref();
            let owned = profile.server_owner_id.as_deref() == Some(session.user_id());
            let expected_local = if let Some(share) = share_preparation {
                if expected_author_skill_id.is_some() {
                    return Err(stale());
                }
                share.previous_skill_id
            } else {
                *expected_author_skill_id
            };
            if (local.is_some()
                && (local != expected_local.map(|id| id.to_string()).as_deref()
                    || profile
                        .server_owner_id
                        .as_deref()
                        .is_some_and(|owner| owner != session.user_id())
                    || (share_preparation.is_some() && !owned)))
                || (share_preparation.is_some() && expected_local.is_some() && local.is_none())
            {
                return Err(stale());
            }
            if expected_author_skill_id.is_none()
                && (profile.catalog_origin.is_some()
                    || library_acquisition_source(&profile) != crate::AcquisitionSource::Local)
            {
                return Err(stale());
            }
            *expected_author_skill_id
        }
        VersionTarget::ExistingAuthor { skill_id }
            if profile.library_entry_id.is_none()
                && profile.library_account_id.is_none()
                && profile.server_id.as_deref() == Some(skill_id.to_string().as_str())
                && profile.server_owner_id.as_deref() == Some(session.user_id())
                && profile.catalog_origin.is_none()
                && library_acquisition_source(&profile) == crate::AcquisitionSource::Local =>
        {
            Some(*skill_id)
        }
        VersionTarget::CreateLibraryEntry
            if profile.library_entry_id.is_none()
                && profile.library_account_id.is_none()
                && profile.server_id.is_none()
                && profile.catalog_origin.is_none()
                && library_acquisition_source(&profile) == crate::AcquisitionSource::Local =>
        {
            None
        }
        _ => return Err(stale()),
    };
    let selection = |mapped: &CommitVersion| -> Option<SavedSelection> {
        if mapped.label != *version_label {
            return None;
        }
        let parse = |id: &str| {
            let id = uuid::Uuid::parse_str(id).ok()?;
            expected_receipt
                .is_none_or(|expected| expected == id)
                .then_some(id)
        };
        if let Some(receipt) = &mapped.receipt {
            return Some(SavedSelection::Receipt {
                id: parse(&receipt.receipt_id)?,
            });
        }
        match &mapped.pending {
            Some(VersionIntent::Save {
                request_id,
                allocation,
                label,
                ..
            }) if label == version_label && matches!(allocation.as_str(), "auto" | "manual") => {
                Some(SavedSelection::PendingSave {
                    id: parse(request_id)?,
                    allocation: allocation.clone(),
                })
            }
            _ => None,
        }
    };
    let mut candidates = profile
        .version_metadata
        .commits
        .iter()
        .chain(
            profile
                .version_metadata
                .receipt_history
                .values()
                .map(|row| (&row.git_hash, &row.mapping)),
        )
        .filter(|(hash, _)| expected_hash.is_none_or(|expected| expected == hash.as_str()))
        .filter_map(|(hash, mapped)| Some((hash, mapped, selection(mapped)?)));
    let strict_head = matches!(
        target,
        VersionTarget::ExistingAuthor { .. }
            | VersionTarget::LibraryEntry {
                share_preparation: Some(_),
                ..
            }
    );
    let head = crate::version_policy::head(&root);
    let normalized;
    let (hash, mapped, selection) = if let Some((hash, mapped, selection)) = candidates.next() {
        if candidates.any(|(other, mapping, other_selection)| {
            other != hash || mapping.content != mapped.content || other_selection != selection
        }) {
            return Err(stale());
        }
        (hash, mapped, selection)
    } else if strict_head && expected_receipt.is_none() && expected_hash.is_some() {
        normalized = crate::version_policy::saved_current(&root, &profile.version_metadata)
            .filter(|mapped| {
                mapped.label == *version_label
                    && mapped.receipt.is_none()
                    && mapped.pending.is_none()
            })
            .ok_or_else(stale)?;
        // This request UUID belongs to the durable operation. Replaying the
        // same frozen confirmation cannot allocate a second receipt.
        (
            head.as_ref().ok_or_else(stale)?,
            &normalized,
            SavedSelection::PendingSave {
                id: operation_id,
                allocation: "manual".into(),
            },
        )
    } else {
        return Err(stale());
    };
    if strict_head
        && (head.as_ref() != Some(hash) || expected_hash.is_some_and(|expected| expected != hash))
    {
        return Err(stale());
    }
    if matches!(target, VersionTarget::CreateLibraryEntry)
        && !matches!(selection, SavedSelection::PendingSave { .. })
    {
        return Err(stale());
    }
    let repo = crate::version_policy::open_repository(&root).map_err(|_| stale())?;
    let commit = repo
        .find_commit(git2::Oid::from_str(hash).map_err(|_| stale())?)
        .map_err(|_| stale())?;
    let current = source_edits::content_tree(&root, &repo)?;
    if current != commit.tree_id() {
        return Err("工作区有未保存的修改，请保存或放弃修改后再共享".into());
    }
    let package = package_at(&root, hash)?;
    if package.package.content_hash != mapped.content.content_hash
        || package.package.executable_paths != mapped.content.executable_paths
    {
        return Err(stale());
    }
    let join_profile = if matches!(target, VersionTarget::CreateLibraryEntry) {
        Some(crate::library_sync::profile::SyncProfile::from_sidecar(
            &profile,
            local_skill_id,
            &crate::env_declaration::parse(&package.skill_md),
        )?)
    } else {
        None
    };
    Ok((
        package,
        PreparationInput {
            local_id,
            author_skill_id,
            selection,
            join_profile,
            confirmed_git_hash: strict_head.then(|| hash.clone()),
        },
    ))
}

pub(crate) fn outbox_snapshot_hash(
    session: &crate::runtime_env::RuntimeSession,
    intent: &crate::operation_outbox::Intent,
    token: &str,
) -> Result<String, String> {
    let crate::operation_outbox::Intent::PrepareVersion { local_skill_id, .. } = intent else {
        return Err("此操作不能使用版本快照".into());
    };
    let snapshot = FROZEN
        .lock()
        .map_err(|_| "无法读取版本快照")?
        .get(token)
        .cloned()
        .ok_or("提交快照已失效")?;
    if snapshot.skill_id != *local_skill_id || snapshot.session.as_ref() != Some(session) {
        return Err(crate::spaces::STALE.into());
    }
    if let Some(space) = &snapshot.space {
        crate::spaces::require_handle(session, space)?;
    }
    Ok(snapshot.hash)
}

pub async fn package_frozen_skill_version(
    skill_id: String,
    snapshot_id: String,
    space: Option<SpaceHandle>,
) -> Result<FrozenPackage, String> {
    tokio::task::spawn_blocking(move || {
        let _expected = expected_session_lease(space.as_ref())?;
        let frozen = checked(&snapshot_id, &skill_id)?;
        // Opening a pinned repository can detach metadata and publish aliases.
        let _lock = crate::skill_lock::lock_skill_dir(&skill_id)?;
        package_at(&skill_path(&skill_id), &frozen.hash)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub async fn save_frozen_skill_version(
    skill_id: String,
    snapshot_id: String,
    version: String,
    allocation: String,
    space: Option<SpaceHandle>,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let _expected = expected_session_lease(space.as_ref())?;
        validate_skill_id(&skill_id)?;
        reject_system_skill_mutation(&skill_id)?;
        let _lock = crate::skill_lock::lock_skill_dir(&skill_id)?;
        let frozen = checked(&snapshot_id, &skill_id)?;
        let root = skill_path(&skill_id);
        let mut profile = library_read_profile_readonly(&root)?;
        let _lease = version_session_lease(&profile)?;
        checked(&snapshot_id, &skill_id)?;
        // Saving changes only version metadata; projections read content and runtime/env fields.
        save_at(&root, &mut profile, &frozen, &version, &allocation)
    })
    .await
    .map_err(|e| e.to_string())?
}

pub(crate) fn save_at(
    root: &Path,
    profile: &mut SkillHubProfile,
    frozen: &FrozenVersion,
    version: &str,
    allocation: &str,
) -> Result<(), String> {
    let _expected = expected_session_lease(frozen.space.as_ref())?;
    if !matches!(allocation, "auto" | "manual") {
        return Err("版本分配方式无效".into());
    }
    source_edits::preserve_acquisition_version(root, profile)?;
    crate::version_policy::normalize_history(root, &mut profile.version_metadata)?;
    let repo = crate::version_policy::open_repository(root).map_err(|e| e.to_string())?;
    let commit = repo
        .find_commit(git2::Oid::from_str(&frozen.hash).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    let content = crate::version_policy::commit_content(&repo, &commit)?;
    let mapped = profile
        .version_metadata
        .commits
        .get(&frozen.hash)
        .cloned()
        .or_else(|| {
            let head = crate::version_policy::head(root);
            let same_head_content = head.as_deref() == Some(&frozen.hash)
                || (head == frozen.before
                    && repo
                        .head()
                        .and_then(|head| head.peel_to_commit())
                        .is_ok_and(|head| head.tree_id() == commit.tree_id()));
            same_head_content
                .then(|| crate::version_policy::saved_current(root, &profile.version_metadata))
                .flatten()
        });
    if let Some(mapped) = mapped.as_ref().filter(|mapped| {
        mapped.receipt.is_some()
            || mapped.formal_version_id.is_some()
            || matches!(
                mapped.pending,
                Some(crate::version_policy::VersionIntent::Formal { .. })
            )
    }) {
        return if mapped.label == version {
            Ok(())
        } else {
            Err("当前内容已有版本；仅未确认的保存可以改号，请先修改内容再保存新版本".into())
        };
    }
    let mapped = mapped.filter(|mapped| mapped.content == content);
    let pending = mapped.as_ref().and_then(|mapped| mapped.pending.as_ref());
    let reuse = matches!(pending, Some(crate::version_policy::VersionIntent::Save { label, .. }) if label == version);
    if let Some(crate::version_policy::VersionIntent::Save {
        label,
        allocation: previous,
        ..
    }) = pending
    {
        if label == version && previous == allocation {
            frozen.activate(root)?;
            return Ok(());
        }
    }
    if !reuse {
        crate::version_policy::allocate(profile.version_metadata.high_water, Some(version))?;
    }
    frozen.activate(root)?;
    record_local_numbered_commit_at(
        root,
        profile,
        frozen.hash.clone(),
        content,
        version,
        allocation,
        true,
    )
}

pub async fn release_frozen_skill_version(
    snapshot_id: String,
    space: Option<SpaceHandle>,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let _expected = expected_session_lease(space.as_ref())?;
        let mut frozen = FROZEN.lock().map_err(|e| e.to_string())?;
        if frozen
            .get(&snapshot_id)
            .is_some_and(|entry| entry.space != space)
        {
            return Err(crate::spaces::STALE.into());
        }
        frozen.remove(&snapshot_id);
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unchanged_unlabelled_head_gets_recoverable_trailer_without_rewriting_history() {
        let home = std::env::temp_dir().join(format!("frozen-trailer-{}", uuid::Uuid::new_v4()));
        let root = home.join("skills/demo");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("SKILL.md"), "# A\n").unwrap();
        source_edits::snapshot(&root, "external snapshot").unwrap();
        let previous = crate::version_policy::head(&root).unwrap();
        let mut profile = SkillHubProfile::default();
        let (hash, before) =
            capture_at(&root, "save A", "0.1.1", &profile.version_metadata).unwrap();
        assert_ne!(hash, previous);
        let frozen = FrozenVersion {
            skill_id: "demo".into(),
            space: None,
            session: None,
            hash: hash.clone(),
            before,
        };
        save_at(&root, &mut profile, &frozen, "0.1.1", "manual").unwrap();
        let mut recovered = crate::version_policy::VersionMetadata::default();
        crate::version_policy::normalize_history(&root, &mut recovered).unwrap();
        assert_eq!(recovered.commits[&hash].label, "0.1.1");
        let repo = crate::version_policy::open_repository(&root).unwrap();
        let commit = repo
            .find_commit(git2::Oid::from_str(&hash).unwrap())
            .unwrap();
        assert_eq!(commit.author().name().ok(), Some("SkillHub Local"));
        assert_eq!(commit.parent_id(0).unwrap().to_string(), previous);
        assert_eq!(
            commit.message().unwrap(),
            "save A\n\nSkillHub-Version: 0.1.1"
        );
        drop(commit);
        drop(repo);
        fs::remove_dir_all(home).unwrap();
    }
    #[test]
    fn same_tree_head_accepted_after_freeze_still_rejects_new_number() {
        let home =
            std::env::temp_dir().join(format!("frozen-late-receipt-{}", uuid::Uuid::new_v4()));
        let root = home.join("skills/demo");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("SKILL.md"), "# A\n").unwrap();
        let mut profile = SkillHubProfile::default();
        create_numbered_snapshot_at(&root, &mut profile, "0.1.1", "auto", "A").unwrap();
        let head = crate::version_policy::head(&root).unwrap();
        let (hash, before) =
            capture_at(&root, "renumber", "0.1.2", &profile.version_metadata).unwrap();
        assert_ne!(hash, head);
        profile
            .version_metadata
            .commits
            .get_mut(&head)
            .unwrap()
            .formal_version_id = Some("accepted-during-freeze".into());
        let original = profile.version_metadata.clone();
        let frozen = FrozenVersion {
            skill_id: "demo".into(),
            space: None,
            session: None,
            hash,
            before,
        };
        assert!(save_at(&root, &mut profile, &frozen, "0.1.2", "manual")
            .unwrap_err()
            .contains("当前内容已有版本"));
        assert_eq!(profile.version_metadata, original);
        assert_eq!(crate::version_policy::head(&root), Some(head));
        fs::remove_dir_all(home).unwrap();
    }
    #[test]
    fn accepted_or_formal_head_cannot_be_renumbered_and_same_label_is_noop() {
        for protection in ["receipt", "formal", "pending-formal"] {
            let home =
                std::env::temp_dir().join(format!("frozen-accepted-{}", uuid::Uuid::new_v4()));
            let root = home.join("skills/demo");
            fs::create_dir_all(&root).unwrap();
            fs::write(root.join("SKILL.md"), "# A\n").unwrap();
            let mut profile = SkillHubProfile::default();
            create_numbered_snapshot_at(&root, &mut profile, "0.1.1", "auto", "A").unwrap();
            let hash = crate::version_policy::head(&root).unwrap();
            let mapping = profile.version_metadata.commits.get_mut(&hash).unwrap();
            mapping.pending = None;
            match protection {
                "receipt" => {
                    mapping.receipt = Some(crate::version_policy::VersionReceipt {
                        receipt_id: "accepted".into(),
                        label: "0.1.1".into(),
                        card_sha256: String::new(),
                        formal_version_id: None,
                        formal_label: None,
                    })
                }
                "formal" => mapping.formal_version_id = Some("formal-version".into()),
                _ => {
                    mapping.pending = Some(crate::version_policy::VersionIntent::Formal {
                        version_id: "formal-version".into(),
                    })
                }
            }
            let original = profile.version_metadata.clone();
            let (hash, before) =
                capture_at(&root, "unchanged", "0.1.2", &profile.version_metadata).unwrap();
            let frozen = FrozenVersion {
                skill_id: "demo".into(),
                space: None,
                session: None,
                hash: hash.clone(),
                before,
            };
            assert_eq!(
                save_at(&root, &mut profile, &frozen, "0.1.2", "manual").unwrap_err(),
                "当前内容已有版本；仅未确认的保存可以改号，请先修改内容再保存新版本"
            );
            assert_eq!(profile.version_metadata, original);
            save_at(&root, &mut profile, &frozen, "0.1.1", "auto").unwrap();
            assert_eq!(profile.version_metadata, original);
            assert_eq!(crate::version_policy::head(&root), Some(hash));
            fs::remove_dir_all(home).unwrap();
        }
    }
    #[test]
    fn snapshot_scope_rejects_other_skill_account_and_space_generation() {
        let session: crate::runtime_env::RuntimeSession =
            serde_json::from_value(serde_json::json!({
                "version": 2, "userId": "account-a", "spaceId": "space-a", "generation": 1
            }))
            .unwrap();
        let frozen = FrozenVersion {
            skill_id: "demo".into(),
            space: None,
            session: Some(session.clone()),
            hash: "unused".into(),
            before: None,
        };
        assert!(frozen.matches_scope("demo", &Some(session.clone())));
        assert!(!frozen.matches_scope("other-skill", &Some(session.clone())));
        assert!(!frozen.matches_scope("demo", &None));
        for (user, space, generation) in [
            ("account-b", "space-a", 1),
            ("account-a", "space-b", 1),
            ("account-a", "space-a", 2),
        ] {
            let changed = serde_json::from_value(serde_json::json!({ "version": 2, "userId": user, "spaceId": space, "generation": generation })).unwrap();
            assert!(!frozen.matches_scope("demo", &Some(changed)));
        }
    }
    #[test]
    fn pending_save_keeps_original_request_while_later_edits_remain_dirty() {
        let home = std::env::temp_dir().join(format!("frozen-pending-{}", uuid::Uuid::new_v4()));
        let root = home.join("skills/demo");
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("SKILL.md"), "# A\n").unwrap();
        let mut profile = SkillHubProfile::default();
        create_numbered_snapshot_at(&root, &mut profile, "0.1.1", "auto", "A").unwrap();
        let hash = crate::version_policy::head(&root).unwrap();
        let original = profile.version_metadata.commits[&hash].pending.clone();
        let (hash, before) =
            capture_at(&root, "retry A", "0.1.1", &profile.version_metadata).unwrap();
        let frozen = FrozenVersion {
            skill_id: "demo".into(),
            space: None,
            session: None,
            hash: hash.clone(),
            before,
        };
        fs::write(root.join("SKILL.md"), "# B\n").unwrap();
        save_at(&root, &mut profile, &frozen, "0.1.1", "auto").unwrap();
        assert_eq!(profile.version_metadata.commits[&hash].pending, original);
        assert_eq!(fs::read_to_string(root.join("SKILL.md")).unwrap(), "# B\n");
        assert!(working_copy_state_for_path(&root).0);
        save_at(&root, &mut profile, &frozen, "0.1.2", "manual").unwrap();
        let changed = profile.version_metadata.commits[&hash].pending.clone();
        assert_ne!(changed, original);
        save_at(&root, &mut profile, &frozen, "0.1.2", "manual").unwrap();
        assert_eq!(profile.version_metadata.commits[&hash].pending, changed);
        fs::remove_dir_all(home).unwrap();
    }
    #[test]
    fn frozen_package_and_saved_head_keep_a_while_working_tree_is_b() {
        let root = std::env::temp_dir().join(format!("frozen-version-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("SKILL.md"), "# A\r\n").unwrap();
        let (hash, before) = capture_at(&root, "save A", "0.1.1", &Default::default()).unwrap();
        let repo = crate::version_policy::open_repository(&root).unwrap();
        let commit = repo
            .find_commit(git2::Oid::from_str(&hash).unwrap())
            .unwrap();
        assert_eq!(
            commit.message().unwrap(),
            "save A\n\nSkillHub-Version: 0.1.1"
        );
        drop(commit);
        drop(repo);
        fs::write(root.join("SKILL.md"), "# B\n").unwrap();
        let first = package_at(&root, &hash).unwrap();
        let second = package_at(&root, &hash).unwrap();
        assert_eq!(first.skill_md, "# A\r\n");
        assert_eq!(first.package.base64, second.package.base64);
        let frozen = FrozenVersion {
            skill_id: "demo".into(),
            space: None,
            session: None,
            hash: hash.clone(),
            before,
        };
        assert!(frozen
            .require_matching_working_tree(&root)
            .unwrap_err()
            .contains("内容已变化"));
        frozen.activate(&root).unwrap();
        assert_eq!(crate::version_policy::head(&root), Some(hash.clone()));
        let mut recovered = crate::version_policy::VersionMetadata::default();
        crate::version_policy::normalize_history(&root, &mut recovered).unwrap();
        assert_eq!(recovered.commits[&hash].label, "0.1.1");
        assert_eq!(fs::read_to_string(root.join("SKILL.md")).unwrap(), "# B\n");
        assert!(working_copy_state_for_path(&root).0);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn capture_rejects_missing_document_and_does_not_change_head() {
        let root = std::env::temp_dir().join(format!("frozen-invalid-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        assert!(capture_at(&root, "invalid", "0.1.1", &Default::default()).is_err());
        assert_eq!(crate::version_policy::head(&root), None);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn matching_later_head_is_reused_without_rewinding_history() {
        let root = std::env::temp_dir().join(format!("frozen-history-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("SKILL.md"), "# baseline\n").unwrap();
        source_edits::snapshot(&root, "baseline").unwrap();
        fs::write(root.join("SKILL.md"), "# A\n").unwrap();
        let (hash, before) = capture_at(&root, "freeze A", "0.1.1", &Default::default()).unwrap();
        let frozen = FrozenVersion {
            skill_id: "demo".into(),
            space: None,
            session: None,
            hash,
            before,
        };
        fs::write(root.join("SKILL.md"), "# C\n").unwrap();
        source_edits::snapshot(&root, "saved C").unwrap();
        let c = crate::version_policy::head(&root).unwrap();
        fs::write(root.join("SKILL.md"), "# A\n").unwrap();
        source_edits::snapshot(&root, "saved A again").unwrap();
        let d = crate::version_policy::head(&root).unwrap();
        assert_eq!(frozen.record_hash(&root).unwrap(), d);
        assert!(frozen.activate(&root).is_err());
        assert_eq!(crate::version_policy::head(&root), Some(d.clone()));
        let repo = crate::version_policy::open_repository(&root).unwrap();
        assert!(repo
            .graph_descendant_of(
                git2::Oid::from_str(&d).unwrap(),
                git2::Oid::from_str(&c).unwrap()
            )
            .unwrap());
        drop(repo);
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn frozen_package_preserves_declarations_and_executable_baseline() {
        let root = std::env::temp_dir().join(format!("frozen-exec-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("SKILL.md"), "---\nname: demo\nmetadata:\n  skillhub:\n    env:\n      - key: A_KEY\n        required: true\n---\n# A\n").unwrap();
        fs::write(root.join("run.sh"), "echo A\n").unwrap();
        #[cfg(unix)]
        fs::set_permissions(root.join("run.sh"), fs::Permissions::from_mode(0o755)).unwrap();
        source_edits::snapshot(&root, "baseline").unwrap();
        let repo = crate::version_policy::open_repository(&root).unwrap();
        // Seed a portable executable baseline, including on NTFS.
        let mut index = repo.index().unwrap();
        let mut entry = index.get_path(Path::new("run.sh"), 0).unwrap();
        entry.mode = 0o100755;
        index.add(&entry).unwrap();
        let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
        let parent = repo.head().unwrap().peel_to_commit().unwrap();
        let sig = git2::Signature::now("Test", "test@example.invalid").unwrap();
        repo.commit(Some("HEAD"), &sig, &sig, "executable", &tree, &[&parent])
            .unwrap();
        fs::write(root.join("run.sh"), "echo submitted\n").unwrap();
        let (hash, _) = capture_at(&root, "freeze", "0.1.1", &Default::default()).unwrap();
        fs::write(root.join("SKILL.md"), "# B\n").unwrap();
        let package = package_at(&root, &hash).unwrap();
        assert_eq!(package.env_dependencies[0].key, "A_KEY");
        assert_eq!(package.package.executable_paths, vec!["run.sh"]);
        let bytes = BASE64.decode(&package.package.base64).unwrap();
        let mut archive = ZipArchive::new(Cursor::new(bytes)).unwrap();
        assert_ne!(
            archive.by_name("run.sh").unwrap().unix_mode().unwrap() & 0o111,
            0
        );
        drop(archive);
        drop(tree);
        drop(parent);
        drop(index);
        drop(repo);
        fs::remove_dir_all(root).unwrap();
    }
}
