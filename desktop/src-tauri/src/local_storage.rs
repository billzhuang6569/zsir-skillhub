// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
pub use skillhub_core::local_storage::*;
use skillhub_core::{
    library_sync::{
        api::{HttpLibraryApi, LibraryApi},
        index::SyncIndex,
    },
    runtime_env::{self as runtime, RuntimeSession},
    workspace::WorkspacePaths,
    workspace_migration::{fingerprint, now, RETENTION_SECONDS},
};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
};

#[tauri::command]
pub async fn local_storage_overview() -> Result<Overview, String> {
    skillhub_core::local_storage::local_storage_overview().await
}

#[tauri::command]
pub async fn local_storage_clear(account_id: String, digest: String) -> Result<String, String> {
    skillhub_core::local_storage::local_storage_clear(account_id, digest).await
}

#[tauri::command]
pub async fn local_storage_quarantine(id: String, permanently_free: bool) -> Result<(), String> {
    skillhub_core::local_storage::local_storage_quarantine(id, permanently_free).await
}
