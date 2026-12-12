// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use skillhub_core::library_sync::profile::SyncProfile;
#[cfg(windows)]
use skillhub_core::platform_fs::{MetadataExt, OpenOptionsExt};
use skillhub_core::runtime_env::{read_private_json, write_private_json, RuntimeSession};
use skillhub_core::server_request::{SpaceHandle, SpaceRegistry};
use skillhub_core::spaces::Deployment;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{Read, Write};
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};

pub use skillhub_core::migration::*;

#[tauri::command]
pub async fn migration_snapshot_begin(
    source_kind: SourceKind,
    options: SnapshotOptions,
    app: tauri::AppHandle,
) -> Result<MigrationStatus, String> {
    skillhub_core::migration::migration_snapshot_begin(
        source_kind,
        options,
        crate::host_services(&app),
    )
    .await
}

#[tauri::command]
pub fn migration_set_choices(
    local_migration_id: String,
    choices: Choices,
    registry: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
    jobs: tauri::State<'_, std::sync::Arc<Jobs>>,
) -> Result<(), String> {
    skillhub_core::migration::migration_set_choices(
        local_migration_id,
        choices,
        registry.inner().as_ref(),
        jobs.inner().as_ref(),
    )
}

#[tauri::command]
pub fn migration_run(local_migration_id: String, app: tauri::AppHandle) -> Result<(), String> {
    skillhub_core::migration::migration_run(local_migration_id, crate::host_services(&app))
}

#[tauri::command]
pub async fn migration_cancel(
    local_migration_id: String,
    jobs: tauri::State<'_, std::sync::Arc<Jobs>>,
    registry: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
) -> Result<(), String> {
    skillhub_core::migration::migration_cancel(
        local_migration_id,
        jobs.inner().as_ref(),
        registry.inner().as_ref(),
    )
    .await
}

#[tauri::command]
pub async fn migration_status(
    local_migration_id: String,
    registry: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
    jobs: tauri::State<'_, std::sync::Arc<Jobs>>,
) -> Result<MigrationStatus, String> {
    skillhub_core::migration::migration_status(
        local_migration_id,
        registry.inner().as_ref(),
        jobs.inner().as_ref(),
    )
    .await
}

#[tauri::command]
pub async fn migration_report(
    local_migration_id: String,
    registry: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
    jobs: tauri::State<'_, std::sync::Arc<Jobs>>,
) -> Result<MigrationStatus, String> {
    skillhub_core::migration::migration_report(
        local_migration_id,
        registry.inner().as_ref(),
        jobs.inner().as_ref(),
    )
    .await
}

#[tauri::command]
pub async fn migration_list(
    registry: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
    jobs: tauri::State<'_, std::sync::Arc<Jobs>>,
) -> Result<Vec<MigrationStatus>, String> {
    skillhub_core::migration::migration_list(registry.inner().as_ref(), jobs.inner().as_ref()).await
}

#[tauri::command]
pub async fn migration_key_names(
    local_migration_id: String,
    registry: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
) -> Result<Vec<MigrationKeyName>, String> {
    skillhub_core::migration::migration_key_names(local_migration_id, registry.inner().as_ref())
        .await
}
