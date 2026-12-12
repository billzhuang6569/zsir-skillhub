// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use reqwest::{Client, StatusCode, Url};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
pub use skillhub_core::portal_auth::*;
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::State;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use uuid::Uuid;
use zeroize::Zeroize;

#[tauri::command]
pub fn cancel_catalog_login() -> Result<bool, String> {
    skillhub_core::portal_auth::cancel_catalog_login()
}

#[tauri::command]
pub async fn start_catalog_login(
    registry: tauri::State<'_, std::sync::Arc<crate::server_request::SpaceRegistry>>,
    expected_user_id: Option<String>,
) -> Result<crate::catalog_session::SessionStatus, String> {
    skillhub_core::portal_auth::start_catalog_login(registry.inner().as_ref(), expected_user_id)
        .await
}

#[tauri::command]
pub async fn start_yitan_portal_auth(
    registry: tauri::State<'_, std::sync::Arc<crate::server_request::SpaceRegistry>>,
    mode: PortalAuthMode,
    expected_user_id: Option<String>,
    space: Option<crate::server_request::SpaceHandle>,
    use_other_account: Option<bool>,
) -> Result<PortalProductSession, String> {
    skillhub_core::portal_auth::start_yitan_portal_auth(
        registry.inner().as_ref(),
        mode,
        expected_user_id,
        space,
        use_other_account,
    )
    .await
}

#[tauri::command]
pub fn cancel_yitan_portal_auth(
    registry: tauri::State<'_, std::sync::Arc<crate::server_request::SpaceRegistry>>,
) -> Result<bool, String> {
    skillhub_core::portal_auth::cancel_yitan_portal_auth(registry.inner().as_ref())
}

#[tauri::command]
pub fn open_yitan_account_portal() -> Result<(), String> {
    skillhub_core::portal_auth::open_yitan_account_portal()
}
