// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
use super::*;
pub use skillhub_core::unified_keys::key_resolver::*;
use skillhub_core::{env_declaration::EnvDeclarationSnapshot, SkillHubProfile};

#[tauri::command]
pub async fn resolve_skill_keys(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    skill_id: String,
) -> Result<Vec<Resolution>, String> {
    skillhub_core::unified_keys::key_resolver::resolve_skill_keys(space, account_user_id, skill_id)
        .await
}

#[tauri::command]
pub async fn select_skill_key(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    skill_id: String,
    env_name: String,
    key_id: String,
) -> Result<Vec<Resolution>, String> {
    skillhub_core::unified_keys::key_resolver::select_skill_key(
        space,
        account_user_id,
        skill_id,
        env_name,
        key_id,
    )
    .await
}

#[tauri::command]
pub async fn use_skill_key(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    skill_id: String,
    env_name: String,
    key_id: String,
    permission: String,
) -> Result<Vec<Resolution>, String> {
    skillhub_core::unified_keys::key_resolver::use_skill_key(
        space,
        account_user_id,
        skill_id,
        env_name,
        key_id,
        permission,
    )
    .await
}
