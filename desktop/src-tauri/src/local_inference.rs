// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
use process::{execute, TIMEOUT};
use protocol::{arguments, parse_result, prompt, schema, Input, TaskKind};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
pub use skillhub_core::local_inference::*;
use skillhub_core::server_request::{SpaceHandle, SpaceRegistry};
use std::{collections::HashMap, path::PathBuf, sync::Mutex, time::Instant};
use tokio::sync::watch;

#[tauri::command]
pub async fn local_inference_probe(
    state: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
    space: SpaceHandle,
    run_id: String,
) -> Result<ProbeResponse, Error> {
    skillhub_core::local_inference::local_inference_probe(state.inner().as_ref(), space, run_id)
        .await
}

#[tauri::command]
pub async fn local_inference_run(
    state: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
    space: SpaceHandle,
    run_id: String,
    agent: String,
) -> Result<Value, Error> {
    skillhub_core::local_inference::local_inference_run(
        state.inner().as_ref(),
        space,
        run_id,
        agent,
    )
    .await
}

#[tauri::command]
pub fn local_inference_cancel(
    state: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
    space: SpaceHandle,
    run_id: String,
) -> bool {
    skillhub_core::local_inference::local_inference_cancel(state.inner().as_ref(), space, run_id)
}

#[path = "local_inference/worker.rs"]
pub mod worker;
