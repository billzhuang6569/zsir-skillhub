// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
pub use skillhub_core::guest_import::*;
use skillhub_core::{
    runtime_env as runtime, runtime_env::RuntimeSession, server_request::SpaceHandle,
};
use std::{fs, path::Path};

#[tauri::command]
pub async fn inspect_guest_import_candidates(space: SpaceHandle) -> Result<Candidates, String> {
    skillhub_core::guest_import::inspect_guest_import_candidates(space).await
}

#[tauri::command]
pub async fn reopen_guest_import(space: SpaceHandle) -> Result<Candidates, String> {
    skillhub_core::guest_import::reopen_guest_import(space).await
}

#[tauri::command]
pub async fn keep_guest_workspace(space: SpaceHandle) -> Result<(), String> {
    skillhub_core::guest_import::keep_guest_workspace(space).await
}

#[tauri::command]
pub async fn import_guest_workspace_to_current_account(
    space: SpaceHandle,
    request: ImportRequest,
) -> Result<(), String> {
    skillhub_core::guest_import::import_guest_workspace_to_current_account(space, request).await
}
