// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
use api::{device_label, ApiError, HttpLibraryApi, LibraryApi, RemoteEntry};
use engine::{scan_managed, AccountGuard, Engine, Held, LocalOps, SyncOptions, SyncPaths};
use index::{account_dir, ensure_private_dir, load_index, save_index, SyncIndex};
use serde::Serialize;
use skillhub_core::cli::{
    CliAccount, CliAccountState, CliCommandOutput, CliErrorCode, EXIT_AUTH, EXIT_NETWORK,
    EXIT_USAGE,
};
use skillhub_core::commands::{
    land_library_package_at, library_read_profile, library_read_profile_readonly,
    library_trash_skill, LibraryLanding, LibraryLandingError,
};
use skillhub_core::runtime_env::{
    acquire_current_session_lease, runtime_session_snapshot, RuntimeSession,
};
use skillhub_core::skill_lock::lock_skill_dir_at;
use skillhub_core::SkillHubProfile;
use std::fs;
use std::path::PathBuf;

pub use skillhub_core::library_sync::*;

#[tauri::command]
pub async fn library_sync_run(app: tauri::AppHandle, manual: bool) -> Result<SyncReport, String> {
    skillhub_core::library_sync::library_sync_run(crate::host_services(&app), manual).await
}

#[tauri::command]
pub async fn library_list_entries(
    space: crate::server_request::SpaceHandle,
) -> Result<LibraryEntryList, String> {
    skillhub_core::library_sync::library_list_entries(Some(space)).await
}

#[tauri::command]
pub async fn library_sync_status() -> Result<LibrarySyncStatus, String> {
    skillhub_core::library_sync::library_sync_status().await
}

#[tauri::command]
pub async fn library_join_local(local_ids: Vec<String>) -> Result<SyncReport, String> {
    skillhub_core::library_sync::library_join_local(local_ids).await
}

#[tauri::command]
pub async fn library_restore_entry(
    entry_id: String,
    space: crate::server_request::SpaceHandle,
) -> Result<SyncReport, String> {
    skillhub_core::library_sync::library_restore_entry(entry_id, Some(space)).await
}

#[tauri::command]
pub async fn library_delete_from_account(
    skill_id: Option<String>,
    account_id: Option<String>,
    entry_id: Option<String>,
) -> Result<AccountDeleteOutcome, String> {
    skillhub_core::library_sync::library_delete_from_account(skill_id, account_id, entry_id).await
}

#[tauri::command]
pub async fn library_share_preflight(
    skill_id: String,
    account_id: String,
) -> Result<String, String> {
    skillhub_core::library_sync::library_share_preflight(skill_id, account_id).await
}

#[tauri::command]
pub async fn library_author_asset(skill_id: String) -> Result<LibraryAuthorAsset, String> {
    skillhub_core::library_sync::library_author_asset(skill_id).await
}

#[tauri::command]
pub async fn record_skill_formal_version(
    skill_id: String,
    version_id: String,
    git_hash: Option<String>,
    frozen_token: Option<String>,
    space: crate::server_request::SpaceHandle,
) -> Result<(), String> {
    skillhub_core::library_sync::record_skill_formal_version(
        skill_id,
        version_id,
        git_hash,
        frozen_token,
        Some(space),
    )
    .await
}
