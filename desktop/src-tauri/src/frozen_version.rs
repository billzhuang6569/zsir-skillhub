// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
use super::*;
pub use skillhub_core::commands::frozen_version::*;
use std::sync::{LazyLock, Mutex};

#[tauri::command]
pub async fn freeze_skill_version(
    skill_id: String,
    message: String,
    version: String,
) -> Result<String, String> {
    skillhub_core::commands::frozen_version::freeze_skill_version(skill_id, message, version).await
}

#[tauri::command]
pub async fn package_frozen_skill_version(
    skill_id: String,
    snapshot_id: String,
) -> Result<FrozenPackage, String> {
    skillhub_core::commands::frozen_version::package_frozen_skill_version(skill_id, snapshot_id)
        .await
}

#[tauri::command]
pub async fn save_frozen_skill_version(
    skill_id: String,
    snapshot_id: String,
    version: String,
    allocation: String,
) -> Result<(), String> {
    skillhub_core::commands::frozen_version::save_frozen_skill_version(
        skill_id,
        snapshot_id,
        version,
        allocation,
    )
    .await
}

#[tauri::command]
pub fn release_frozen_skill_version(snapshot_id: String) -> Result<(), String> {
    skillhub_core::commands::frozen_version::release_frozen_skill_version(snapshot_id)
}
