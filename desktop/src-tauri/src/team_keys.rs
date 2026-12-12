// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
use reqwest::{Method, StatusCode, Url};
use serde::{Deserialize, Serialize};
use skillhub_core::runtime_env::{
    authorized_runtime_session, parse_response, valid_env_key, validate_user_id,
    AuthorizedRuntimeSession, RuntimeApi,
};
pub use skillhub_core::team_keys::*;
use std::collections::BTreeSet;
use zeroize::Zeroize;

#[tauri::command]
pub async fn list_team_keys(
    space: crate::server_request::SpaceHandle,
    team_id: String,
    account_user_id: String,
) -> Result<TeamKeyList, String> {
    skillhub_core::team_keys::list_team_keys(space, team_id, account_user_id).await
}

#[tauri::command]
pub async fn put_team_key(
    space: crate::server_request::SpaceHandle,
    team_id: String,
    key: String,
    variant: Option<String>,
    account_user_id: String,
) -> Result<TeamKeyWrite, String> {
    skillhub_core::team_keys::put_team_key(space, team_id, key, variant, account_user_id).await
}

#[tauri::command]
pub async fn set_team_key_aliases(
    space: crate::server_request::SpaceHandle,
    team_id: String,
    key: String,
    aliases: Vec<String>,
    account_user_id: String,
) -> Result<TeamKeyAliases, String> {
    skillhub_core::team_keys::set_team_key_aliases(space, team_id, key, aliases, account_user_id)
        .await
}

#[tauri::command]
pub async fn delete_team_key(
    space: crate::server_request::SpaceHandle,
    team_id: String,
    key: String,
    account_user_id: String,
) -> Result<(), String> {
    skillhub_core::team_keys::delete_team_key(space, team_id, key, account_user_id).await
}

#[tauri::command]
pub async fn set_team_key_exclusion(
    space: crate::server_request::SpaceHandle,
    team_id: String,
    key: String,
    skill_id: String,
    excluded: bool,
    account_user_id: String,
) -> Result<TeamKeyExclusion, String> {
    skillhub_core::team_keys::set_team_key_exclusion(
        space,
        team_id,
        key,
        skill_id,
        excluded,
        account_user_id,
    )
    .await
}

#[tauri::command]
pub async fn team_key_usage(
    space: crate::server_request::SpaceHandle,
    team_id: String,
    key: String,
    account_user_id: String,
) -> Result<TeamKeyUsage, String> {
    skillhub_core::team_keys::team_key_usage(space, team_id, key, account_user_id).await
}
