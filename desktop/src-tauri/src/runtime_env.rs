// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
use regex::Regex;
use reqwest::{Client, StatusCode, Url};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sha2::{Digest, Sha256};
#[cfg(windows)]
use skillhub_core::platform_fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
pub use skillhub_core::runtime_env::*;
use skillhub_core::{envs_dir, skillhub_dir, skills_dir, SkillHubJson};
use std::collections::{BTreeMap, BTreeSet};
#[cfg(unix)]
use std::ffi::CString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
#[cfg(unix)]
use std::os::fd::AsRawFd;
#[cfg(unix)]
use std::os::unix::ffi::OsStrExt;
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};
use zeroize::Zeroize;

#[tauri::command]
pub async fn provide_personal_env_to_team(
    space: crate::server_request::SpaceHandle,
    skill_id: String,
    team_id: String,
    key: String,
    account_user_id: String,
) -> Result<crate::team_keys::TeamKeyWrite, String> {
    skillhub_core::runtime_env::provide_personal_env_to_team(
        space,
        skill_id,
        team_id,
        key,
        account_user_id,
    )
    .await
}

#[tauri::command]
pub async fn get_skill_env_source_policy(
    space: crate::server_request::SpaceHandle,
    skill_id: String,
    account_user_id: Option<String>,
    include_team_sources: Option<bool>,
) -> Result<Vec<SkillEnvSourcePolicyRow>, String> {
    skillhub_core::runtime_env::get_skill_env_source_policy(
        space,
        skill_id,
        account_user_id,
        include_team_sources,
    )
    .await
}

#[tauri::command]
pub fn set_skill_env_source(
    space: crate::server_request::SpaceHandle,
    skill_id: String,
    key: String,
    source: SkillEnvSource,
    account_user_id: Option<String>,
) -> Result<(), String> {
    skillhub_core::runtime_env::set_skill_env_source(space, skill_id, key, source, account_user_id)
}

#[tauri::command]
pub fn get_runtime_cli_status() -> Result<RuntimeCliStatus, String> {
    skillhub_core::runtime_env::get_runtime_cli_status()
}

#[tauri::command]
pub async fn recheck_runtime_cli() -> Result<RuntimeCliStatus, String> {
    skillhub_core::runtime_env::recheck_runtime_cli().await
}

#[tauri::command]
pub async fn get_runtime_cli_storage() -> Result<RuntimeCliStorage, String> {
    skillhub_core::runtime_env::get_runtime_cli_storage().await
}

#[tauri::command]
pub async fn cleanup_runtime_cli() -> Result<RuntimeCliCleanup, String> {
    skillhub_core::runtime_env::cleanup_runtime_cli().await
}
