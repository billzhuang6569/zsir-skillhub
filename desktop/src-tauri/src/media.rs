// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
use reqwest::Url;
use serde::Serialize;
use sha2::{Digest, Sha256};
pub use skillhub_core::media::*;
use skillhub_core::server_request::{SpaceHandle, SpaceRegistry};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};
use tauri::Manager;
use tokio::io::AsyncReadExt;
use tokio::sync::Mutex;

#[tauri::command]
pub async fn current_media_space(
    state: tauri::State<'_, std::sync::Arc<SpaceRegistry>>,
    catalog: Option<bool>,
) -> Result<MediaSpace, String> {
    skillhub_core::media::current_media_space(state.inner().as_ref(), catalog).await
}

pub(crate) fn respond(
    app: tauri::AppHandle,
    request: tauri::http::Request<Vec<u8>>,
    responder: tauri::UriSchemeResponder,
) {
    tauri::async_runtime::spawn(async move {
        let cache_root = if crate::official_channel::CHANNEL == "dev" {
            Ok(crate::skillhub_dir().join("cache"))
        } else {
            app.path().app_cache_dir()
        };
        let response = match cache_root {
            Ok(root) => {
                app.state::<std::sync::Arc<SpaceRegistry>>()
                    .serve_media(&root, &request)
                    .await
            }
            Err(_) => not_found(),
        };
        responder.respond(response);
    });
}
