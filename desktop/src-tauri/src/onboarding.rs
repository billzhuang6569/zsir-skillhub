// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
pub use skillhub_core::onboarding::*;
use std::path::Path;

#[tauri::command]
pub fn onboarding_evidence(state: tauri::State<'_, StartupEvidence>) -> Result<Evidence, String> {
    skillhub_core::onboarding::onboarding_evidence(state.inner())
}
