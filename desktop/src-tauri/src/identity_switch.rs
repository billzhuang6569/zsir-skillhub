// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
use serde::{Deserialize, Serialize};
pub use skillhub_core::identity_switch::*;
use skillhub_core::{
    deployments,
    runtime_env::{self, RuntimeSession},
    spaces::SidecarScope,
};
use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
};

#[tauri::command]
pub fn account_switch_report() -> Result<Option<AccountSwitchReport>, String> {
    skillhub_core::identity_switch::account_switch_report()
}
