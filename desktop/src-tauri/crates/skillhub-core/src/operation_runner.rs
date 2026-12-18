//! Recovery and execution of account-scoped native operations.

mod executor;
mod http;
mod prepare;
mod protocol;
mod receipt;

pub use executor::{run_lane_pass, Lane, Pass};
pub use protocol::{read_share_state, ShareState};

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AvatarPreview {
    mime_type: &'static str,
    image_base64: String,
}

pub fn avatar_preview(
    outbox: &crate::operation_outbox::Outbox,
    id: uuid::Uuid,
) -> Result<Option<AvatarPreview>, String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let Some(image) = outbox.retained_avatar(id)? else {
        return Ok(None);
    };
    Ok(Some(AvatarPreview {
        mime_type: protocol::image_mime(&image).ok_or("头像图片格式无效")?,
        image_base64: STANDARD.encode(image),
    }))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| {
            elapsed.as_millis().try_into().unwrap_or(i64::MAX)
        })
}

fn inside_recovery_window(first_dispatch_ms: Option<u64>, now_ms: i64) -> bool {
    first_dispatch_ms
        .and_then(|started| u64::try_from(now_ms).ok()?.checked_sub(started))
        .is_some_and(|age| age < 30 * 24 * 60 * 60 * 1000)
}
