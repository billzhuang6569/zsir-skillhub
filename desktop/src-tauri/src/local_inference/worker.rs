// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
use super::{
    protocol, Error, Input, Presence, Probe, SessionContinuity, SpaceHandle, SpaceRegistry,
    TaskKind,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use skillhub_core::server_request::{ResponseBody, ServerResponse};
use std::{collections::HashMap, future::Future, sync::Mutex, time::Duration};

pub use skillhub_core::local_inference::worker::*;

#[tauri::command]
pub async fn local_inference_worker_configure(
    app: tauri::AppHandle,
    state: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
    space: SpaceHandle,
    enabled: bool,
    agent: String,
) -> Result<(), Error> {
    skillhub_core::local_inference::worker::local_inference_worker_configure(
        crate::host_services(&app),
        state.inner().as_ref(),
        space,
        enabled,
        agent,
    )
    .await
}

#[tauri::command]
pub async fn local_inference_worker_status(
    state: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
    space: SpaceHandle,
) -> Result<Status, Error> {
    skillhub_core::local_inference::worker::local_inference_worker_status(
        state.inner().as_ref(),
        space,
    )
    .await
}
