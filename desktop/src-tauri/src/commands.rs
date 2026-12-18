// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
use anyhow::Result;
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
pub use skillhub_core::commands::*;
#[cfg(windows)]
use skillhub_core::platform_fs::{unix_fs, MetadataExt, OpenOptionsExt, PermissionsExt};
use skillhub_core::{
    detect_agents, envs_dir, skillhub_dir, skills_dir, AcquisitionSource, AgentInfo,
    AgentSkillSource, DiffLine, EnvDep, EnvDepRaw, ImportSkillPackageInput, ImportSkillPreflight,
    ImportSkillSource, LocalSkill, SharedSkillState, SkillHubJson, SkillHubProfile, SkillPackage,
    SkillProfileUpdateInput, SkillUpstream, SkillVersion, TrashItem, UnmanagedSkill,
};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
#[cfg(unix)]
use std::ffi::CString;
use std::fs::{self, OpenOptions};
use std::io::{Cursor, Read, Write};
#[cfg(unix)]
use std::os::unix::ffi::OsStrExt;
#[cfg(unix)]
use std::os::unix::fs as unix_fs;
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use walkdir::WalkDir;
use zeroize::Zeroize;
use zip::{write::SimpleFileOptions, DateTime as ZipDateTime, ZipArchive, ZipWriter};

#[tauri::command]
pub async fn get_skill_tree(skill_id: String) -> Result<Vec<SkillTreeViewEntry>, String> {
    skillhub_core::commands::get_skill_tree(skill_id).await
}

#[tauri::command]
pub async fn get_local_skills(
    space: crate::server_request::SpaceHandle,
) -> Result<Vec<LocalSkill>, String> {
    skillhub_core::commands::get_local_skills_in_space(Some(space)).await
}

#[tauri::command]
pub async fn get_local_skill(
    skill_id: String,
    space: Option<crate::server_request::SpaceHandle>,
) -> Result<Option<LocalSkill>, String> {
    skillhub_core::commands::get_local_skill_in_space(skill_id, space).await
}

#[tauri::command]
pub async fn get_unmanaged_agent_skills() -> Result<Vec<UnmanagedSkill>, String> {
    skillhub_core::commands::get_unmanaged_agent_skills().await
}

#[tauri::command]
pub async fn skill_library_fingerprint() -> Result<String, String> {
    skillhub_core::commands::skill_library_fingerprint().await
}

#[tauri::command]
pub async fn preflight_import_skill(
    path: String,
    skill_id: Option<String>,
) -> Result<ImportSkillPreflight, String> {
    skillhub_core::commands::preflight_import_skill(path, skill_id).await
}

#[tauri::command]
pub fn open_agent_skill_dir(
    agent: String,
    skill_name: String,
    group: Option<String>,
) -> Result<(), String> {
    skillhub_core::commands::open_agent_skill_dir(agent, skill_name, group)
}

#[tauri::command]
pub fn open_agent_skill_conflict(agent: String, skill_name: String) -> Result<(), String> {
    skillhub_core::commands::open_agent_skill_conflict(agent, skill_name)
}

#[tauri::command]
pub async fn preflight_install_skill(
    skill_id: String,
    agents: Vec<String>,
    space: Option<crate::server_request::SpaceHandle>,
) -> Result<ImportSkillPreflight, String> {
    skillhub_core::commands::preflight_install_skill_in_space(skill_id, agents, space).await
}

#[tauri::command]
pub async fn install_skill(
    skill_id: String,
    agents: Vec<String>,
    replace_conflicts: Option<bool>,
    plan_digest: Option<String>,
    space: Option<crate::server_request::SpaceHandle>,
) -> Result<(), String> {
    skillhub_core::commands::install_skill_in_space(
        skill_id,
        agents,
        replace_conflicts,
        plan_digest,
        space,
    )
    .await
}

#[tauri::command]
pub fn uninstall_skill(
    skill_id: String,
    space: Option<crate::server_request::SpaceHandle>,
) -> Result<(), String> {
    skillhub_core::commands::uninstall_skill_in_space(skill_id, space)
}

#[tauri::command]
pub fn delete_managed_skill(skill_id: String) -> Result<String, String> {
    skillhub_core::commands::delete_managed_skill(skill_id)
}

#[tauri::command]
pub async fn list_trash_items_async(
    space: crate::server_request::SpaceHandle,
) -> Result<Vec<TrashItem>, String> {
    skillhub_core::commands::list_trash_items_async_in_space(Some(space)).await
}

#[tauri::command]
pub async fn restore_trash_item(
    id: String,
    space: crate::server_request::SpaceHandle,
) -> Result<(), String> {
    skillhub_core::commands::restore_trash_item_in_space(id, Some(space)).await
}

#[tauri::command]
pub fn open_trash_item(id: String) -> Result<(), String> {
    skillhub_core::commands::open_trash_item(id)
}

#[tauri::command]
pub async fn enable_skill(skill_id: String, agent: String) -> Result<(), ProjectionError> {
    skillhub_core::commands::enable_skill(skill_id, agent).await
}

#[tauri::command]
pub async fn force_rebuild_skill_projection(skill_id: String) -> Result<String, ProjectionError> {
    skillhub_core::commands::force_rebuild_skill_projection(skill_id).await
}

#[tauri::command]
pub async fn disable_skill(skill_id: String, agent: String) -> Result<(), ProjectionError> {
    skillhub_core::commands::disable_skill_async(skill_id, agent).await
}

#[tauri::command]
pub async fn import_skill(
    path: String,
    skill_id: Option<String>,
    replace_conflicts: Option<bool>,
    plan_digest: Option<String>,
) -> Result<ImportedSkill, String> {
    skillhub_core::commands::import_skill(path, skill_id, replace_conflicts, plan_digest).await
}

#[tauri::command]
pub fn open_skill_dir(skill_id: String) -> Result<(), String> {
    skillhub_core::commands::open_skill_dir(skill_id)
}

#[tauri::command]
pub async fn get_skill_versions(
    skill_id: String,
    space: crate::server_request::SpaceHandle,
) -> Result<Vec<SkillVersion>, String> {
    skillhub_core::commands::get_skill_versions_in_space(skill_id, Some(space)).await
}

#[tauri::command]
pub fn create_skill_snapshot(skill_id: String, message: String) -> Result<(), String> {
    skillhub_core::commands::create_skill_snapshot(skill_id, message)
}

#[tauri::command]
pub fn create_skill_snapshot_with_version(
    skill_id: String,
    message: String,
    version: Option<String>,
    allocation: Option<String>,
) -> Result<(), String> {
    skillhub_core::commands::create_skill_snapshot_with_version(
        skill_id, message, version, allocation,
    )
}

#[tauri::command]
pub async fn get_skill_version_state(
    skill_id: String,
    space: crate::server_request::SpaceHandle,
) -> Result<SkillVersionState, String> {
    skillhub_core::commands::get_skill_version_state_in_space(skill_id, Some(space)).await
}

#[tauri::command]
pub async fn restore_skill_version(
    skill_id: String,
    hash: String,
    receipt_id: Option<String>,
    space: crate::server_request::SpaceHandle,
) -> Result<(), String> {
    skillhub_core::commands::restore_skill_version_in_space(skill_id, hash, receipt_id, Some(space))
        .await
}

#[tauri::command]
pub async fn get_skill_diff(
    skill_id: String,
    from_hash: String,
    to_hash: String,
) -> Result<Vec<DiffLine>, String> {
    skillhub_core::commands::get_skill_diff(skill_id, from_hash, to_hash).await
}

#[tauri::command]
pub async fn get_skill_working_diff(skill_id: String) -> Result<Vec<DiffLine>, String> {
    skillhub_core::commands::get_skill_working_diff(skill_id).await
}

#[tauri::command]
pub async fn detect_env_vars(skill_id: String) -> Result<Vec<String>, String> {
    skillhub_core::commands::detect_env_vars(skill_id).await
}

#[tauri::command]
pub async fn detect_env_var_suggestions(
    skill_id: String,
) -> Result<Vec<crate::env_detect::EnvSuggestion>, String> {
    skillhub_core::commands::detect_env_var_suggestions(skill_id).await
}

#[tauri::command]
pub async fn get_installed_agents() -> Result<Vec<AgentInfo>, String> {
    skillhub_core::commands::get_installed_agents().await
}

#[tauri::command]
pub async fn read_skill_md(skill_id: String) -> Result<String, String> {
    skillhub_core::commands::read_skill_md(skill_id).await
}

#[tauri::command]
pub fn inspect_skill_markdown(content: String) -> Result<SkillMarkdownInspection, String> {
    skillhub_core::commands::inspect_skill_markdown(content)
}

#[tauri::command]
pub async fn read_skill_file(skill_id: String, path: String) -> Result<SkillFilePreview, String> {
    skillhub_core::commands::read_skill_file(skill_id, path).await
}

#[tauri::command]
pub async fn read_avatar_parking(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
) -> Result<Option<String>, String> {
    skillhub_core::commands::read_avatar_parking(space, account_user_id).await
}

#[tauri::command]
pub async fn write_avatar_parking(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    json: String,
) -> Result<(), String> {
    skillhub_core::commands::write_avatar_parking(space, account_user_id, json).await
}

#[tauri::command]
pub async fn ensure_skill_avatar_identity(skill_id: String) -> Result<String, String> {
    skillhub_core::commands::ensure_skill_avatar_identity(skill_id).await
}

#[tauri::command]
pub async fn cache_skill_avatar(
    space: crate::server_request::SpaceHandle,
    state: tauri::State<'_, std::sync::Arc<crate::server_request::SpaceRegistry>>,
    skill_id: String,
    account_user_id: String,
    avatar_url: Option<String>,
    avatar_status: String,
) -> Result<(), String> {
    skillhub_core::commands::cache_skill_avatar(
        space,
        state.inner().as_ref(),
        skill_id,
        account_user_id,
        avatar_url,
        avatar_status,
    )
    .await
}

#[tauri::command]
pub fn update_skill_profile(
    space: crate::server_request::SpaceHandle,
    skill_id: String,
    profile: SkillProfileUpdateInput,
) -> Result<LocalSkill, String> {
    skillhub_core::commands::update_skill_profile(space, skill_id, profile)
}

#[tauri::command]
pub async fn set_skill_env(
    space: crate::server_request::SpaceHandle,
    skill_id: String,
    key: String,
    value: String,
    account_user_id: Option<String>,
    scope: Option<SkillEnvScope>,
) -> Result<(), String> {
    skillhub_core::commands::set_skill_env(space, skill_id, key, value, account_user_id, scope)
        .await
}

#[tauri::command]
pub fn delete_skill_env(
    skill_id: String,
    key: String,
    account_user_id: Option<String>,
) -> Result<(), String> {
    skillhub_core::commands::delete_skill_env(skill_id, key, account_user_id)
}

#[tauri::command]
pub async fn list_vault_keys(
    space: crate::server_request::SpaceHandle,
    account_user_id: Option<String>,
) -> Result<Vec<crate::key_vault::VaultKeyRow>, String> {
    skillhub_core::commands::list_vault_keys(space, account_user_id).await
}

#[tauri::command]
pub async fn list_env_backups() -> Result<EnvBackupSummary, String> {
    skillhub_core::commands::list_env_backups().await
}

#[tauri::command]
pub fn reveal_env_backups() -> Result<(), String> {
    skillhub_core::commands::reveal_env_backups()
}

#[tauri::command]
pub fn delete_env_backups() -> Result<EnvBackupDeletion, String> {
    skillhub_core::commands::delete_env_backups()
}

#[tauri::command]
pub async fn get_key_vault_settings(
    space: crate::server_request::SpaceHandle,
    account_user_id: Option<String>,
) -> Result<crate::key_vault::KeyVaultSettings, String> {
    skillhub_core::commands::get_key_vault_settings(space, account_user_id).await
}

#[tauri::command]
pub async fn set_vault_key(
    space: crate::server_request::SpaceHandle,
    key: String,
    value: String,
    variant: Option<String>,
    account_user_id: Option<String>,
) -> Result<(), String> {
    skillhub_core::commands::set_vault_key(space, key, value, variant, account_user_id).await
}

#[tauri::command]
pub async fn create_vault_key_variant(
    space: crate::server_request::SpaceHandle,
    key: String,
    label: String,
    value: String,
    account_user_id: Option<String>,
) -> Result<CreatedKeyVariant, String> {
    skillhub_core::commands::create_vault_key_variant(space, key, label, value, account_user_id)
        .await
}

#[tauri::command]
pub async fn set_vault_key_variant_label(
    space: crate::server_request::SpaceHandle,
    key: String,
    variant: String,
    label: String,
    account_user_id: Option<String>,
) -> Result<(), String> {
    skillhub_core::commands::set_vault_key_variant_label(
        space,
        key,
        variant,
        label,
        account_user_id,
    )
    .await
}

#[tauri::command]
pub fn set_vault_default_variant(
    space: crate::server_request::SpaceHandle,
    key: String,
    variant: Option<String>,
    account_user_id: Option<String>,
) -> Result<(), String> {
    skillhub_core::commands::set_vault_default_variant(space, key, variant, account_user_id)
}

#[tauri::command]
pub fn convert_skill_override_to_variant(
    space: crate::server_request::SpaceHandle,
    skill_id: String,
    key: String,
    label: String,
    account_user_id: Option<String>,
) -> Result<CreatedKeyVariant, String> {
    skillhub_core::commands::convert_skill_override_to_variant(
        space,
        skill_id,
        key,
        label,
        account_user_id,
    )
}

#[tauri::command]
pub async fn list_last_run_failures(
    space: crate::server_request::SpaceHandle,
    account_user_id: Option<String>,
) -> Result<Vec<crate::last_run::LastRunRecord>, String> {
    skillhub_core::commands::list_last_run_failures(space, account_user_id).await
}

#[tauri::command]
pub fn list_run_history(
    space: crate::server_request::SpaceHandle,
    skill_id: String,
    account_user_id: Option<String>,
) -> Result<Vec<crate::run_history::RunHistoryRecord>, String> {
    skillhub_core::commands::list_run_history(space, skill_id, account_user_id)
}

#[tauri::command]
pub fn clear_run_history(
    space: crate::server_request::SpaceHandle,
    skill_id: String,
    account_user_id: Option<String>,
) -> Result<(), String> {
    skillhub_core::commands::clear_run_history(space, skill_id, account_user_id)
}

#[tauri::command]
pub fn clear_last_run_failure(
    space: crate::server_request::SpaceHandle,
    skill_id: String,
    account_user_id: Option<String>,
) -> Result<(), String> {
    skillhub_core::commands::clear_last_run_failure(space, skill_id, account_user_id)
}

#[tauri::command]
pub async fn set_vault_key_aliases(
    space: crate::server_request::SpaceHandle,
    key: String,
    aliases: Vec<String>,
    variant: Option<String>,
    account_user_id: Option<String>,
) -> Result<(), String> {
    skillhub_core::commands::set_vault_key_aliases(space, key, aliases, variant, account_user_id)
        .await
}

#[tauri::command]
pub async fn suggest_vault_key_alias(
    space: crate::server_request::SpaceHandle,
    key: String,
    account_user_id: Option<String>,
) -> Result<Option<KeyAliasSuggestion>, String> {
    skillhub_core::commands::suggest_vault_key_alias(space, key, account_user_id).await
}

#[tauri::command]
pub async fn delete_vault_key(
    space: crate::server_request::SpaceHandle,
    key: String,
    variant: Option<String>,
    account_user_id: Option<String>,
) -> Result<(), String> {
    skillhub_core::commands::delete_vault_key(space, key, variant, account_user_id).await
}

#[tauri::command]
pub fn set_key_auto_allow(
    space: crate::server_request::SpaceHandle,
    enabled: bool,
    key: Option<String>,
    variant: Option<String>,
    account_user_id: Option<String>,
) -> Result<(), String> {
    skillhub_core::commands::set_key_auto_allow(space, enabled, key, variant, account_user_id)
}

#[tauri::command]
pub fn grant_key_access(
    space: crate::server_request::SpaceHandle,
    skill_id: String,
    key: String,
    once: Option<bool>,
    variant: Option<String>,
    account_user_id: Option<String>,
) -> Result<(), String> {
    skillhub_core::commands::grant_key_access(space, skill_id, key, once, variant, account_user_id)
}

#[tauri::command]
pub fn revoke_key_access(
    space: crate::server_request::SpaceHandle,
    skill_id: String,
    key: String,
    variant: Option<String>,
    account_user_id: Option<String>,
) -> Result<(), String> {
    skillhub_core::commands::revoke_key_access(space, skill_id, key, variant, account_user_id)
}

#[tauri::command]
pub fn set_vault_key_skill_access(
    space: crate::server_request::SpaceHandle,
    key: String,
    skill_id: String,
    enabled: bool,
    variant: Option<String>,
    account_user_id: Option<String>,
) -> Result<(), String> {
    skillhub_core::commands::set_vault_key_skill_access(
        space,
        key,
        skill_id,
        enabled,
        variant,
        account_user_id,
    )
}

#[tauri::command]
pub async fn list_key_consent_requests(
    space: crate::server_request::SpaceHandle,
    account_user_id: Option<String>,
) -> Result<Vec<crate::key_vault::KeyConsentRequest>, String> {
    skillhub_core::commands::list_key_consent_requests(space, account_user_id).await
}

#[tauri::command]
pub fn dismiss_key_consent_request(
    space: crate::server_request::SpaceHandle,
    skill_id: String,
    account_user_id: Option<String>,
) -> Result<(), String> {
    skillhub_core::commands::dismiss_key_consent_request(space, skill_id, account_user_id)
}

#[tauri::command]
pub async fn sync_env_dependencies(
    skill_id: String,
    keys: Vec<String>,
    suggestions: Option<Vec<crate::env_detect::EnvSuggestion>>,
) -> Result<LocalSkill, String> {
    skillhub_core::commands::sync_env_dependencies(skill_id, keys, suggestions).await
}

#[tauri::command]
pub fn read_skill_env_declaration(
    skill_id: String,
) -> Result<crate::env_declaration::EnvDeclarationSnapshot, String> {
    skillhub_core::commands::read_skill_env_declaration(skill_id)
}

#[tauri::command]
pub async fn read_env_declarations(
    skill_id: String,
) -> Result<Vec<crate::skill_document::EnvDeclaration>, String> {
    skillhub_core::commands::read_env_declarations(skill_id).await
}

#[tauri::command]
pub async fn declare_skill_env(
    skill_id: String,
    deps: Vec<crate::skill_document::EnvDeclaration>,
    confirm_personal_copy: bool,
    expected_content_sha256: String,
) -> Result<LocalSkill, crate::env_declaration::DeclarationError> {
    skillhub_core::commands::declare_skill_env(
        skill_id,
        deps,
        confirm_personal_copy,
        expected_content_sha256,
    )
    .await
}

#[tauri::command]
pub async fn write_env_declarations(
    skill_id: String,
    deps: Vec<crate::skill_document::EnvDeclaration>,
) -> Result<LocalSkill, String> {
    skillhub_core::commands::write_env_declarations(skill_id, deps).await
}

#[tauri::command]
pub async fn check_shell_integration() -> Result<bool, String> {
    skillhub_core::commands::check_shell_integration().await
}

#[tauri::command]
pub fn disable_legacy_shell_integration() -> Result<Option<String>, String> {
    skillhub_core::commands::disable_legacy_shell_integration()
}

#[tauri::command]
pub async fn create_skill_package(skill_id: String) -> Result<SkillPackage, String> {
    skillhub_core::commands::create_skill_package(skill_id).await
}

#[tauri::command]
pub async fn rollback_marketplace_replacement(
    recovery_id: String,
    space: Option<crate::server_request::SpaceHandle>,
) -> Result<(), String> {
    skillhub_core::commands::rollback_marketplace_replacement_in_space(recovery_id, space).await
}

#[tauri::command]
pub fn import_skill_package(
    space: crate::server_request::SpaceHandle,
    data: ImportSkillPackageInput,
) -> Result<LocalSkill, String> {
    skillhub_core::commands::import_skill_package(space, data)
}

#[path = "frozen_version.rs"]
pub mod frozen_version;

#[path = "source_edits.rs"]
pub mod source_edits;

#[path = "skill_unmanage.rs"]
pub mod unmanage;
