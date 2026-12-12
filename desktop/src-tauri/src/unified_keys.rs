// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
#[cfg(test)]
use recovery::reset_at;
use remote::{CreatePlan, HttpService, SessionService, SyncService};
use serde::{Deserialize, Serialize};
pub use skillhub_core::unified_keys::*;
use skillhub_core::{
    runtime_env::{self, RuntimeApi, RuntimeSession},
    vault_crypto::{self, Ciphertext},
};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    sync::OnceLock,
};
use zeroize::Zeroizing;

#[tauri::command]
pub async fn sync_unified_keys(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
) -> Result<Vec<KeyRow>, String> {
    skillhub_core::unified_keys::sync_unified_keys(space, account_user_id).await
}

#[tauri::command]
pub async fn list_unified_keys(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
) -> Result<Vec<ui::UiKeyRow>, String> {
    skillhub_core::unified_keys::list_unified_keys(space, account_user_id).await
}

#[tauri::command]
pub async fn create_unified_key(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    operation_id: String,
    env_name: String,
    note: String,
    value: String,
) -> Result<KeyRow, String> {
    skillhub_core::unified_keys::create_unified_key(
        space,
        account_user_id,
        operation_id,
        env_name,
        note,
        value,
    )
    .await
}

#[tauri::command]
pub async fn create_unified_key_from_existing(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    operation_id: String,
    source_key_id: String,
    env_name: String,
    note: String,
) -> Result<KeyRow, String> {
    skillhub_core::unified_keys::create_unified_key_from_existing(
        space,
        account_user_id,
        operation_id,
        source_key_id,
        env_name,
        note,
    )
    .await
}

#[tauri::command]
pub async fn update_unified_key(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    key_id: String,
    expected_revision: u64,
    env_name: Option<String>,
    note: Option<String>,
    value: Option<String>,
) -> Result<KeyRow, String> {
    skillhub_core::unified_keys::update_unified_key(
        space,
        account_user_id,
        key_id,
        expected_revision,
        env_name,
        note,
        value,
    )
    .await
}

#[tauri::command]
pub async fn delete_unified_key(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    key_id: String,
) -> Result<(), String> {
    skillhub_core::unified_keys::delete_unified_key(space, account_user_id, key_id).await
}

#[tauri::command]
pub async fn share_unified_key(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    key_id: String,
    target: ShareTarget,
) -> Result<GrantReceipt, String> {
    skillhub_core::unified_keys::share_unified_key(space, account_user_id, key_id, target).await
}

#[tauri::command]
pub async fn unshare_unified_key(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    key_id: String,
    grant_id: String,
) -> Result<(), String> {
    skillhub_core::unified_keys::unshare_unified_key(space, account_user_id, key_id, grant_id).await
}

#[tauri::command]
pub async fn confirm_legacy_key_upload(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    target_instance: String,
    key_ids: Vec<String>,
) -> Result<Vec<KeyRow>, String> {
    skillhub_core::unified_keys::confirm_legacy_key_upload(
        space,
        account_user_id,
        target_instance,
        key_ids,
    )
    .await
}

#[tauri::command]
pub async fn set_unified_key_tags(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    key_id: String,
    tags: Vec<String>,
) -> Result<(), String> {
    skillhub_core::unified_keys::set_unified_key_tags(space, account_user_id, key_id, tags).await
}

#[path = "unified_keys/key_resolver.rs"]
pub mod key_resolver;

#[path = "unified_keys/recovery.rs"]
pub mod recovery;

#[path = "unified_keys/ui.rs"]
pub mod ui;
