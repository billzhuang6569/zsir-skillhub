// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
use super::*;
pub use skillhub_core::commands::source_edits::*;
use skillhub_core::skill_lock::lock_skill_dir_at;
use skillhub_core::{SkillPackageDiffLine, SkillPackageFileDiff};

#[tauri::command]
pub async fn get_skill_source_diff(skill_id: String) -> Result<Vec<DiffLine>, String> {
    skillhub_core::commands::source_edits::get_skill_source_diff(skill_id).await
}

#[tauri::command]
pub async fn get_skill_package_diff(
    skill_id: String,
    package_base64: String,
    expected_sha256: String,
) -> Result<(usize, Vec<DiffLine>), String> {
    skillhub_core::commands::source_edits::get_skill_package_diff(
        skill_id,
        package_base64,
        expected_sha256,
    )
    .await
}

#[tauri::command]
pub async fn get_skill_package_file_diffs(
    skill_id: String,
    package_base64: String,
    expected_sha256: String,
) -> Result<Vec<SkillPackageFileDiff>, String> {
    skillhub_core::commands::source_edits::get_skill_package_file_diffs(
        skill_id,
        package_base64,
        expected_sha256,
    )
    .await
}

#[tauri::command]
pub async fn get_skill_working_file_diffs(
    skill_id: String,
) -> Result<Vec<SkillPackageFileDiff>, String> {
    skillhub_core::commands::source_edits::get_skill_working_file_diffs(skill_id).await
}

#[tauri::command]
pub async fn save_skill_as_personal(skill_id: String) -> Result<LocalSkill, String> {
    skillhub_core::commands::source_edits::save_skill_as_personal(skill_id).await
}

#[tauri::command]
pub async fn discard_skill_source_changes(skill_id: String) -> Result<LocalSkill, String> {
    skillhub_core::commands::source_edits::discard_skill_source_changes(skill_id).await
}
