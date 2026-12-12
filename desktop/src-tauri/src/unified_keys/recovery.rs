// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
pub use skillhub_core::unified_keys::recovery::*;
use std::io::{IsTerminal, Read, Write};

#[tauri::command]
pub async fn reset_unified_key_cache(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    confirm: bool,
) -> Result<Vec<KeyRow>, String> {
    skillhub_core::unified_keys::recovery::reset_unified_key_cache(space, account_user_id, confirm)
        .await
}

#[tauri::command]
pub async fn rotate_vault_data_key(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    confirm: bool,
) -> Result<RotationResult, String> {
    skillhub_core::unified_keys::recovery::rotate_vault_data_key(space, account_user_id, confirm)
        .await
}

#[tauri::command]
pub async fn export_vault_data_key(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    generation: Option<String>,
    passphrase: String,
    destination: String,
) -> Result<String, String> {
    skillhub_core::unified_keys::recovery::export_vault_data_key(
        space,
        account_user_id,
        generation,
        passphrase,
        destination,
    )
    .await
}

#[tauri::command]
pub async fn vault_key_generations(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
) -> Result<Vec<String>, String> {
    skillhub_core::unified_keys::recovery::vault_key_generations(space, account_user_id).await
}

#[tauri::command]
pub async fn restore_key_backup(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    backup_path: String,
    confirm: bool,
    generation: Option<String>,
    key_file: Option<String>,
    passphrase: Option<String>,
) -> Result<String, String> {
    skillhub_core::unified_keys::recovery::restore_key_backup(
        space,
        account_user_id,
        backup_path,
        confirm,
        generation,
        key_file,
        passphrase,
    )
    .await
}

#[tauri::command]
pub async fn delete_key_recovery(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    recovery_path: String,
    confirm: bool,
) -> Result<(), String> {
    skillhub_core::unified_keys::recovery::delete_key_recovery(
        space,
        account_user_id,
        recovery_path,
        confirm,
    )
    .await
}
