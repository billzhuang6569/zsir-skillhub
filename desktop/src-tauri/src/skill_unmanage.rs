// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
use super::*;
pub use skillhub_core::commands::unmanage::*;

#[tauri::command]
pub fn preflight_unmanage_skill(
    skill_id: String,
    agents: Vec<String>,
) -> Result<UnmanagePlan, String> {
    skillhub_core::commands::unmanage::preflight_unmanage_skill(skill_id, agents)
}

#[tauri::command]
pub async fn unmanage_skill(
    skill_id: String,
    agents: Vec<String>,
    plan_digest: String,
) -> Result<String, String> {
    skillhub_core::commands::unmanage::unmanage_skill(skill_id, agents, plan_digest).await
}
