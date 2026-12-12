// Native IPC adapters. Business logic lives in skillhub-core.
#![allow(unused_imports)]
use reqwest::Url;
use serde::{Deserialize, Serialize};
pub use skillhub_core::donation::*;
use skillhub_core::{net, official_channel};
use std::time::Duration;

#[tauri::command]
pub async fn donation_create_order(
    session_id: String,
    amount_yuan: u32,
    client_operation_id: String,
) -> Result<DonationOrderDto, String> {
    skillhub_core::donation::donation_create_order(session_id, amount_yuan, client_operation_id)
        .await
}

#[tauri::command]
pub async fn donation_get_order(
    session_id: String,
    order_id: String,
) -> Result<DonationOrderDto, String> {
    skillhub_core::donation::donation_get_order(session_id, order_id).await
}
