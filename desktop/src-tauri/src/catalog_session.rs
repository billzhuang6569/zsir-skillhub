// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
use reqwest::{Method, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;
pub use skillhub_core::catalog_session::*;
use std::{
    path::Path,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use zeroize::{Zeroize, Zeroizing};

#[tauri::command]
pub async fn catalog_session_status(
    registry: tauri::State<'_, std::sync::Arc<crate::server_request::SpaceRegistry>>,
) -> Result<SessionStatus, String> {
    skillhub_core::catalog_session::catalog_session_status(registry.inner().as_ref()).await
}

#[tauri::command]
pub async fn catalog_logout(
    registry: tauri::State<'_, std::sync::Arc<crate::server_request::SpaceRegistry>>,
) -> Result<(), String> {
    skillhub_core::catalog_session::catalog_logout(registry.inner().as_ref()).await
}
