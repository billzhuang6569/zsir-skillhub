// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
use runtime_env::RuntimeSession;
use serde::{Deserialize, Serialize};
pub use skillhub_core::deployments::*;
use skillhub_core::{commands, runtime_env, spaces::SidecarScope, AgentInfo, SkillHubProfile};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};

#[tauri::command]
pub async fn deployment_snapshot() -> Result<Snapshot, String> {
    skillhub_core::deployments::deployment_snapshot().await
}

#[tauri::command]
pub async fn deployment_reconcile(dry_run: bool) -> Result<Snapshot, String> {
    skillhub_core::deployments::deployment_reconcile(dry_run).await
}

#[tauri::command]
pub async fn deployment_batch(
    space: crate::server_request::SpaceHandle,
    skill_ids: Vec<String>,
    agents: Vec<String>,
    enabled: bool,
) -> Result<Snapshot, String> {
    tokio::task::spawn_blocking(move || {
        skillhub_core::deployments::deployment_batch(space, skill_ids, agents, enabled)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn deployment_set_policy(policy: DevicePolicy) -> Result<DevicePolicy, String> {
    tokio::task::spawn_blocking(move || skillhub_core::deployments::deployment_set_policy(policy))
        .await
        .map_err(|error| error.to_string())?
}

pub fn observe(app: tauri::AppHandle) {
    use tauri::Emitter;
    tauri::async_runtime::spawn(async move {
        let mut previous = None;
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
            let home = crate::skillhub_dir();
            let Ok(session) = runtime_env::runtime_session_snapshot_at(&home) else {
                continue;
            };
            if session.is_sync_pending() {
                continue;
            }
            let modified = |file| {
                fs::metadata(file)
                    .ok()
                    .and_then(|metadata| metadata.modified().ok())
            };
            let space = crate::server_request::SpaceRegistry::handle(Some(&session));
            let observed = (
                space.clone(),
                modified(path(&home, &session)),
                modified(home.join("runtime/device-deployment-policy.json")),
            );
            if previous.as_ref() != Some(&observed) {
                let _ = app.emit("deployments-changed", &space);
                previous = Some(observed);
            }
        }
    });
}
