// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
use reqwest::{redirect::Policy, Url};
use serde::Serialize;
use serde_json::Value;
pub use skillhub_core::public_release_history::*;
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, LazyLock},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tokio::sync::Mutex;

#[tauri::command]
pub async fn public_release_history_status() -> Result<Snapshot, String> {
    skillhub_core::public_release_history::public_release_history_status().await
}

#[tauri::command]
pub async fn fetch_public_release_history() -> Result<Snapshot, String> {
    skillhub_core::public_release_history::fetch_public_release_history().await
}
