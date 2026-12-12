// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
pub use skillhub_core::library_organizer::*;
use skillhub_core::runtime_env::{validate_user_id, write_private_json};
use skillhub_core::skillhub_dir;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

#[tauri::command]
pub async fn organizer_load(
    account_key: String,
    space: crate::server_request::SpaceHandle,
) -> Result<OrganizerState, String> {
    skillhub_core::library_organizer::organizer_load(account_key, space).await
}

#[tauri::command]
pub async fn organizer_save(
    account_key: String,
    space: crate::server_request::SpaceHandle,
    state: OrganizerState,
) -> Result<(), String> {
    skillhub_core::library_organizer::organizer_save(account_key, space, state).await
}
