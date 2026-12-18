use chrono::DateTime;
use serde::{Deserialize, Serialize};
use std::time::Duration;
use uuid::Uuid;

pub const CAPABILITY: &str = "operations.receipts.v1";

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
pub enum Kind {
    #[serde(rename = "avatar.upload")]
    AvatarUpload,
    #[serde(rename = "avatar.reset")]
    AvatarReset,
    #[serde(rename = "avatar.history")]
    AvatarHistory,
    #[serde(rename = "share.pin")]
    SharePin,
}

impl Kind {
    pub fn path(self) -> &'static str {
        match self {
            Self::AvatarUpload => "avatar.upload",
            Self::AvatarReset => "avatar.reset",
            Self::AvatarHistory => "avatar.history",
            Self::SharePin => "share.pin",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ResultState {
    Applied,
    Unchanged,
    Conflict,
}

#[derive(Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ResultRef {
    pub target_id: Uuid,
    pub outcome: ResultState,
    pub version_id: Option<Uuid>,
    pub revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rejection: Option<Rejection>,
}

#[derive(Debug, Deserialize, PartialEq, Eq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Rejection {
    pub status: u16,
    pub code: String,
}

impl ResultRef {
    pub fn valid_rejection(&self) -> bool {
        self.rejection.as_ref().is_none_or(|rejection| {
            let code = rejection.code.as_bytes();
            self.outcome == ResultState::Conflict
                && matches!(rejection.status, 400 | 404 | 409)
                && (2..=64).contains(&code.len())
                && code[0].is_ascii_uppercase()
                && code[1..]
                    .iter()
                    .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || *byte == b'_')
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    kind: Kind,
    client_operation_id: Uuid,
    #[serde(flatten)]
    state: State,
}

#[derive(Deserialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum State {
    Pending {
        lease_until: String,
        expires_at: String,
    },
    Completed {
        result_ref: ResultRef,
    },
    Expired,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Recovery {
    Completed(ResultRef),
    Wait(Duration),
    Replay,
    Stop,
}

impl View {
    /// A missing receipt is deliberately handled separately by the caller.
    /// It is not evidence of an operation that never reached the server.
    pub fn recover(self, kind: Kind, id: Uuid, now_ms: i64, can_replay: bool) -> Recovery {
        if self.kind != kind || self.client_operation_id != id {
            return Recovery::Stop;
        }
        match self.state {
            State::Completed { result_ref } => Recovery::Completed(result_ref),
            State::Pending {
                lease_until,
                expires_at,
            } => {
                let parse = |value: &str| {
                    DateTime::parse_from_rfc3339(value)
                        .map(|timestamp| timestamp.timestamp_millis())
                };
                let (Ok(lease), Ok(expires)) = (parse(&lease_until), parse(&expires_at)) else {
                    return Recovery::Stop;
                };
                if now_ms >= expires || lease > expires {
                    return Recovery::Stop;
                }
                if lease > now_ms {
                    return Recovery::Wait(Duration::from_millis(
                        lease.saturating_sub(now_ms).unsigned_abs(),
                    ));
                }
                if can_replay {
                    Recovery::Replay
                } else {
                    Recovery::Stop
                }
            }
            State::Expired => Recovery::Stop,
        }
    }
}

pub fn retry_after(header: Option<&str>, now_ms: i64) -> Duration {
    let Some(value) = header.map(str::trim) else {
        return Duration::ZERO;
    };
    if let Ok(seconds) = value.parse::<u64>() {
        return Duration::from_secs(seconds);
    }
    // HTTP dates use GMT. Their weekday is informational here.
    let date = value.replace(" GMT", " +0000");
    DateTime::parse_from_rfc2822(&date)
        .ok()
        .and_then(|timestamp| {
            u64::try_from(timestamp.timestamp_millis().saturating_sub(now_ms)).ok()
        })
        .map_or(Duration::ZERO, Duration::from_millis)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn pending_lease_and_expiry_bound_recovery() {
        let id = Uuid::new_v4();
        let view = || {
            serde_json::from_value::<View>(json!({
                "kind": "share.pin", "clientOperationId": id, "status": "pending",
                "createdAt": "2026-12-18T08:00:00.000Z", "expiresAt": "2027-01-17T08:00:00.000Z",
                "leaseUntil": "2026-12-18T08:02:00.000Z"
            }))
            .unwrap()
        };
        let lease = DateTime::parse_from_rfc3339("2026-12-18T08:02:00Z")
            .unwrap()
            .timestamp_millis();
        let expires = DateTime::parse_from_rfc3339("2027-01-17T08:00:00Z")
            .unwrap()
            .timestamp_millis();
        assert_eq!(
            view().recover(Kind::SharePin, id, lease - 1000, true),
            Recovery::Wait(Duration::from_secs(1))
        );
        assert_eq!(
            view().recover(Kind::SharePin, id, lease, true),
            Recovery::Replay
        );
        assert_eq!(
            view().recover(Kind::SharePin, id, lease, false),
            Recovery::Stop
        );
        assert_eq!(
            view().recover(Kind::SharePin, Uuid::new_v4(), lease, true),
            Recovery::Stop
        );
        assert_eq!(
            view().recover(Kind::SharePin, id, expires, true),
            Recovery::Stop
        );
    }

    #[test]
    fn parses_retry_after_in_both_http_formats() {
        assert_eq!(retry_after(Some("20"), 0), Duration::from_secs(20));
        assert_eq!(
            retry_after(Some("Thu, 01 Jan 1970 00:00:20 GMT"), 1000),
            Duration::from_secs(19)
        );
        assert_eq!(retry_after(Some("invalid"), 0), Duration::ZERO);
    }
}
