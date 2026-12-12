// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
use reqwest::{Method, Url};
use routes::{Route, RouteParams};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use skillhub_core::runtime_env::{runtime_session_snapshot_at, RuntimeSession};
pub use skillhub_core::server_request::*;
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::watch;

#[tauri::command]
pub async fn current_space(
    state: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
) -> Result<SpaceHandle, String> {
    skillhub_core::server_request::current_space(state.inner().as_ref()).await
}

#[tauri::command]
pub async fn test_space_connection(
    target: String,
) -> Result<crate::spaces::ConnectionReport, String> {
    skillhub_core::server_request::test_space_connection(target).await
}

#[tauri::command]
pub async fn begin_space_switch(
    state: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
    space: SpaceHandle,
    target: String,
    rebind: Option<bool>,
) -> Result<SpaceHandle, String> {
    skillhub_core::server_request::begin_space_switch(state.inner().as_ref(), space, target, rebind)
        .await
}

#[tauri::command]
pub async fn commit_space_switch(
    state: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
    space: SpaceHandle,
) -> Result<SpaceHandle, String> {
    skillhub_core::server_request::commit_space_switch(state.inner().as_ref(), space).await
}

#[tauri::command]
pub fn cancel_space_switch(
    state: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
    space: SpaceHandle,
) -> Result<(), String> {
    skillhub_core::server_request::cancel_space_switch(state.inner().as_ref(), space)
}

#[tauri::command]
pub async fn auth_state(
    state: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
) -> Result<AuthState, String> {
    skillhub_core::server_request::auth_state(state.inner().as_ref()).await
}

#[tauri::command]
pub async fn clear_auth_session(
    state: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
    space: SpaceHandle,
) -> Result<Option<SpaceHandle>, String> {
    skillhub_core::server_request::clear_auth_session(state.inner().as_ref(), space).await
}

#[tauri::command]
pub async fn list_remembered_accounts(
    state: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
    space: SpaceHandle,
    selected_space_id: Option<String>,
) -> Result<Vec<crate::account_vault::AccountSummary>, String> {
    skillhub_core::server_request::list_remembered_accounts(
        state.inner().as_ref(),
        space,
        selected_space_id,
    )
    .await
}

#[tauri::command]
pub async fn remembered_account_spaces(
    state: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
    space: SpaceHandle,
) -> Result<Vec<crate::account_vault::AccountSummary>, String> {
    skillhub_core::server_request::remembered_account_spaces(state.inner().as_ref(), space).await
}

#[tauri::command]
pub async fn forget_remembered_account(
    state: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
    space: SpaceHandle,
    account_id: String,
) -> Result<(), String> {
    skillhub_core::server_request::forget_remembered_account(
        state.inner().as_ref(),
        space,
        account_id,
    )
    .await
}

#[tauri::command]
pub async fn switch_remembered_account(
    state: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
    space: SpaceHandle,
    account_id: String,
    request_id: String,
) -> Result<SpaceHandle, String> {
    skillhub_core::server_request::switch_remembered_account(
        state.inner().as_ref(),
        space,
        account_id,
        request_id,
    )
    .await
}

#[tauri::command]
pub fn cancel_remembered_account_switch(
    state: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
    request_id: String,
) -> Result<(), String> {
    skillhub_core::server_request::cancel_remembered_account_switch(
        state.inner().as_ref(),
        request_id,
    )
}

#[tauri::command]
pub async fn import_legacy_auth(
    state: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
    token: String,
) -> Result<bool, String> {
    skillhub_core::server_request::import_legacy_auth(state.inner().as_ref(), token).await
}

#[tauri::command]
pub async fn server_request(
    state: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
    request: ServerRequest,
) -> Result<tauri::ipc::Response, String> {
    skillhub_core::server_request::server_request(state.inner().as_ref(), request)
        .await
        .map(|body| match body {
            skillhub_core::server_request::IpcBody::Raw(bytes) => tauri::ipc::Response::new(bytes),
            skillhub_core::server_request::IpcBody::Json(json) => tauri::ipc::Response::new(json),
        })
}

#[tauri::command]
pub fn cancel_server_request(
    state: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
    space: SpaceHandle,
    request_id: String,
) -> Result<bool, String> {
    skillhub_core::server_request::cancel_server_request(state.inner().as_ref(), space, request_id)
}
