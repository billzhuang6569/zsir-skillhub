// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
use super::*;
pub use skillhub_core::unified_keys::ui::*;

#[tauri::command]
pub async fn unified_key_ui_context(
    space: crate::server_request::SpaceHandle,
) -> Result<UiContext, String> {
    skillhub_core::unified_keys::ui::unified_key_ui_context(space).await
}

#[tauri::command]
pub async fn unified_key_usage(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    key_id: String,
    days: u32,
    cursor: Option<String>,
) -> Result<UsageReply, String> {
    skillhub_core::unified_keys::ui::unified_key_usage(space, account_user_id, key_id, days, cursor)
        .await
}

#[tauri::command]
pub async fn unified_key_leave_impact(
    space: crate::server_request::SpaceHandle,
    team_id: String,
) -> Result<LeaveImpact, String> {
    skillhub_core::unified_keys::ui::unified_key_leave_impact(space, team_id).await
}
