// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
pub use skillhub_core::catalog_publish::*;
use skillhub_core::library_sync::{
    api::{HttpLibraryApi, LibraryApi},
    profile::SyncProfile,
};
use skillhub_core::server_request::{SpaceHandle, SpaceRegistry};
use std::{io::Read, path::Path, sync::LazyLock};

#[tauri::command]
pub async fn catalog_publish(
    registry: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
    input: PublishInput,
) -> Result<Value, String> {
    skillhub_core::catalog_publish::catalog_publish(registry.inner().as_ref(), input).await
}

#[tauri::command]
pub async fn catalog_submission_status(
    registry: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
    space: SpaceHandle,
    source_skill_id: String,
) -> Result<Value, String> {
    skillhub_core::catalog_publish::catalog_submission_status(
        registry.inner().as_ref(),
        space,
        source_skill_id,
    )
    .await
}
