use serde::Serialize;
use serde_json::Value;
use std::io::{self, Write as _};

pub const CLI_PROTOCOL_VERSION: u8 = 1;

pub const EXIT_INTERNAL: i32 = 1;
pub const EXIT_USAGE: i32 = 2;
pub const EXIT_AUTH: i32 = 3;
pub const EXIT_CONFLICT: i32 = 4;
pub const EXIT_NETWORK: i32 = 5;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CliAccountState {
    Unknown,
    Guest,
    Unverified,
    Authenticated,
    Offline,
    Expired,
    SyncPending,
    Invalid,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliAccount {
    state: CliAccountState,
    verified: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    display_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    avatar_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    marketplace_role: Option<String>,
}

impl CliAccount {
    pub fn state(state: CliAccountState) -> Self {
        Self {
            state,
            verified: false,
            id: None,
            email: None,
            display_name: None,
            avatar_url: None,
            marketplace_role: None,
        }
    }

    pub fn local(state: CliAccountState, id: &str) -> Self {
        Self {
            id: Some(id.to_string()),
            ..Self::state(state)
        }
    }

    pub fn verified(
        id: String,
        email: String,
        display_name: String,
        avatar_url: Option<String>,
        marketplace_role: String,
    ) -> Self {
        Self {
            state: CliAccountState::Authenticated,
            verified: true,
            id: Some(id),
            email: Some(email),
            display_name: Some(display_name),
            avatar_url,
            marketplace_role: Some(marketplace_role),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CliErrorCode {
    SpaceUnsupported,
    AuthRequired,
    AuthExpired,
    AuthSyncPending,
    AuthIdentityMismatch,
    AuthSessionUnsafe,
    AccountChanged,
    WorkspaceIdentityMismatch,
    Offline,
    PermissionDenied,
    NotFound,
    Conflict,
    PlanStale,
    ValidationFailed,
    NeedsAuthorOrPersonalCopy,
    ServerUpgradeRequired,
    EnvContentChanged,
    OperationOutcomeUnknown,
    InternalError,
    KeyFailure(&'static str),
}

impl CliErrorCode {
    fn as_str(self) -> &'static str {
        match self {
            Self::SpaceUnsupported => "SPACE_UNSUPPORTED",
            Self::AuthRequired => "AUTH_REQUIRED",
            Self::AuthExpired => "AUTH_EXPIRED",
            Self::AuthSyncPending => "AUTH_SYNC_PENDING",
            Self::AuthIdentityMismatch => "AUTH_IDENTITY_MISMATCH",
            Self::AuthSessionUnsafe => "AUTH_SESSION_UNSAFE",
            Self::AccountChanged => "ACCOUNT_CHANGED",
            Self::WorkspaceIdentityMismatch => "WORKSPACE_IDENTITY_MISMATCH",
            Self::Offline => "OFFLINE",
            Self::PermissionDenied => "PERMISSION_DENIED",
            Self::NotFound => "NOT_FOUND",
            Self::Conflict => "CONFLICT",
            Self::PlanStale => "PLAN_STALE",
            Self::ValidationFailed => "VALIDATION_FAILED",
            Self::NeedsAuthorOrPersonalCopy => "NEEDS_AUTHOR_OR_PERSONAL_COPY",
            Self::ServerUpgradeRequired => "SERVER_UPGRADE_REQUIRED",
            Self::EnvContentChanged => "ENV_CONTENT_CHANGED",
            Self::OperationOutcomeUnknown => "OPERATION_OUTCOME_UNKNOWN",
            Self::InternalError => "INTERNAL_ERROR",
            Self::KeyFailure(code) => code,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliError {
    code: &'static str,
    message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CliEnvelope<'a> {
    schema_version: u8,
    ok: bool,
    command: &'a str,
    account: CliAccount,
    data: Value,
    warnings: Vec<String>,
    next_actions: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<CliError>,
}

pub struct CliCommandOutput {
    json: String,
    exit_code: i32,
}

impl CliCommandOutput {
    /// A partially completed operation keeps its receipts while returning a
    /// nonzero status, so automation cannot mistake it for full completion.
    pub fn incomplete(
        command: &str,
        account: CliAccount,
        data: Value,
        warnings: Vec<String>,
    ) -> Self {
        Self::from_envelope(
            CliEnvelope {
                schema_version: CLI_PROTOCOL_VERSION,
                ok: false,
                command,
                account,
                data,
                warnings,
                next_actions: if command == "skill pull" {
                    vec![
                        "skillhub skill cloud-list --json".into(),
                        "核对 problems 后重试同一条 skill pull 命令".into(),
                    ]
                } else {
                    vec![
                        "skillhub sync status --json".into(),
                        "skillhub sync --retry --json".into(),
                    ]
                },
                error: Some(CliError {
                    code: "SYNC_INCOMPLETE",
                    message: "部分操作未完成；已完成的本机与云端回执已保留".into(),
                }),
            },
            EXIT_CONFLICT,
        )
    }
    pub fn success(
        command: &str,
        account: CliAccount,
        data: Value,
        warnings: Vec<String>,
        next_actions: Vec<String>,
    ) -> Self {
        Self::from_envelope(
            CliEnvelope {
                schema_version: CLI_PROTOCOL_VERSION,
                ok: true,
                command,
                account,
                data,
                warnings,
                next_actions,
                error: None,
            },
            0,
        )
    }

    pub fn failure(
        command: &str,
        account: CliAccount,
        code: CliErrorCode,
        message: impl Into<String>,
        exit_code: i32,
        mut next_actions: Vec<String>,
    ) -> Self {
        if exit_code == EXIT_USAGE {
            let help = if command == "unknown" {
                "skillhub --help".to_string()
            } else {
                format!("skillhub {command} --help")
            };
            if !next_actions.contains(&help) {
                next_actions.push(help);
            }
        }
        Self::from_envelope(
            CliEnvelope {
                schema_version: CLI_PROTOCOL_VERSION,
                ok: false,
                command,
                account,
                data: Value::Object(Default::default()),
                warnings: Vec::new(),
                next_actions,
                error: Some(CliError {
                    code: code.as_str(),
                    message: message.into(),
                }),
            },
            exit_code,
        )
    }

    pub fn with_data(mut self, data: Value) -> Self {
        // Keep the standard failure envelope while retaining partial receipts.
        if let Ok(mut envelope) = serde_json::from_str::<Value>(&self.json) {
            envelope["data"] = data;
            if let Ok(json) = serde_json::to_string(&envelope) {
                self.json = json;
            }
        }
        self
    }

    fn from_envelope(envelope: CliEnvelope<'_>, exit_code: i32) -> Self {
        let json = serde_json::to_string(&envelope).unwrap_or_else(|_| {
            r#"{"schemaVersion":1,"ok":false,"command":"unknown","account":{"state":"unknown","verified":false},"data":{},"warnings":[],"nextActions":[],"error":{"code":"INTERNAL_ERROR","message":"无法序列化 CLI 响应"}}"#.to_string()
        });
        Self { json, exit_code }
    }

    pub fn write_to_stdout(self) -> i32 {
        let mut stdout = io::stdout().lock();
        if writeln!(stdout, "{}", self.json)
            .and_then(|_| stdout.flush())
            .is_err()
        {
            return EXIT_INTERNAL;
        }
        self.exit_code
    }

    #[cfg(test)]
    pub fn json(&self) -> &str {
        &self.json
    }

    #[cfg(test)]
    pub fn exit_code(&self) -> i32 {
        self.exit_code
    }
}

#[cfg(test)]
mod tests {
    use super::{CliAccount, CliAccountState, CliCommandOutput, CliErrorCode, EXIT_AUTH};
    use serde_json::json;

    #[test]
    fn usage_errors_offer_the_corresponding_plain_text_help() {
        for (command, help) in [
            ("unknown", "skillhub --help"),
            ("skill import", "skillhub skill import --help"),
        ] {
            let output = CliCommandOutput::failure(
                command,
                CliAccount::state(CliAccountState::Unknown),
                CliErrorCode::ValidationFailed,
                "参数错误",
                super::EXIT_USAGE,
                Vec::new(),
            );
            let value: serde_json::Value = serde_json::from_str(output.json()).unwrap();
            assert_eq!(value["nextActions"], json!([help]));
        }
    }

    #[test]
    fn envelope_uses_stable_machine_fields() {
        let output = CliCommandOutput::failure(
            "auth status",
            CliAccount::state(CliAccountState::Expired),
            CliErrorCode::AuthExpired,
            "登录已失效",
            EXIT_AUTH,
            vec!["请打开 SkillHub APP 重新登录".into()],
        );
        let value: serde_json::Value =
            serde_json::from_str(output.json()).expect("parse JSON envelope");
        assert_eq!(value["schemaVersion"], 1);
        assert_eq!(value["ok"], false);
        assert_eq!(value["error"]["code"], "AUTH_EXPIRED");
        assert_eq!(output.exit_code(), EXIT_AUTH);
    }

    #[test]
    fn account_output_has_no_place_for_an_auth_token() {
        let output = CliCommandOutput::success(
            "auth status",
            CliAccount::verified(
                "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa".into(),
                "person@example.com".into(),
                "Person".into(),
                None,
                "user".into(),
            ),
            json!({ "refreshRequested": true, "serverValidated": true }),
            Vec::new(),
            Vec::new(),
        );
        assert!(!output.json().contains("authToken"));
        assert!(!output.json().contains("token"));
    }
}
