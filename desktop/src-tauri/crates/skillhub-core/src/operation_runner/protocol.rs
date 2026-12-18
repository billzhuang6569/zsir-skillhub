use super::http::{Failure, Reply, Transport};
use super::receipt::{self, Kind, Recovery, ResultRef, ResultState, View};
use crate::operation_outbox::{AvatarDraftBinding, AvatarTarget};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;
use std::time::Duration;
use uuid::Uuid;

const AVATAR_CAPABILITY: &str = "skills.avatar-selection.v1";
const AVATAR_HISTORY_CAPABILITY: &str = "skills.avatar-history.v1";
const PIN_CAPABILITY: &str = "teams.skill-share-pinned.v1";
const SAFE_INTEGER: u64 = (1 << 53) - 1;

pub(super) enum Target {
    Author(Uuid),
    Entry {
        id: Uuid,
        revision: u64,
        author: Option<Uuid>,
    },
}

impl Target {
    fn parts(&self) -> (&'static str, Uuid) {
        match self {
            Self::Author(id) => ("author", *id),
            Self::Entry { id, .. } => ("entry", *id),
        }
    }

    fn body(&self) -> Option<Value> {
        match self {
            Self::Author(id) => Some(json!({ "kind": "author", "skillId": id })),
            Self::Entry {
                id,
                revision,
                author,
            } if (1..=i32::MAX as u64).contains(revision) => Some(
                json!({ "kind": "entry", "entryId": id, "expectedRevision": revision, "expectedAuthorSkillId": author }),
            ),
            _ => None,
        }
    }
}

pub(super) enum Mutation {
    Avatar {
        target: Target,
        selection_revision: u64,
        action: AvatarAction,
    },
    Pin {
        skill: Uuid,
        version: Uuid,
        team: Uuid,
        membership: Uuid,
        revision: u64,
        previous: Option<crate::operation_outbox::PreviousShare>,
    },
}

pub(super) enum AvatarAction {
    Upload,
    Reset,
    History(Uuid),
}

impl AvatarAction {
    fn kind(&self) -> Kind {
        match self {
            Self::Upload => Kind::AvatarUpload,
            Self::Reset => Kind::AvatarReset,
            Self::History(_) => Kind::AvatarHistory,
        }
    }

    fn request_fields(
        &self,
        body: &mut Value,
        image: Option<&[u8]>,
    ) -> Result<&'static str, Failure> {
        match (self, image) {
            (Self::Upload, Some(image)) => {
                body["image"] = json!({ "mimeType": image_mime(image).ok_or(Failure::Stop)?, "dataBase64": STANDARD.encode(image) });
                Ok("upload")
            }
            (Self::Reset, None) => Ok("reset"),
            (Self::History(id), None) => {
                body["historyId"] = json!(id);
                Ok("history")
            }
            _ => Err(Failure::Stop),
        }
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct AvatarState {
    avatar_url: Option<String>,
    avatar_status: String,
    avatar_source: String,
    selection_revision: u64,
    restore_pending: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareState {
    shared: bool,
    version_id: Option<Uuid>,
    version: Option<String>,
    share_revision: u64,
    membership_id: Uuid,
}

impl ShareState {
    pub(super) fn can_share_as_new(&self, membership: Uuid) -> bool {
        !self.shared && self.membership_id == membership
    }
}

pub async fn read_share_state(
    home: &Path,
    session: &crate::runtime_env::RuntimeSession,
    skill: Uuid,
    team: Uuid,
) -> Result<ShareState, String> {
    let message = "无法核对当前精确共享状态";
    let transport = Transport::new(home, session).map_err(|_| message)?;
    transport
        .require_capabilities(&[receipt::CAPABILITY, PIN_CAPABILITY])
        .await
        .map_err(|_| message)?;
    read_share(&transport, skill, team)
        .await
        .map_err(|_| message.into())
}

pub(super) async fn read_share(
    transport: &Transport<'_>,
    skill: Uuid,
    team: Uuid,
) -> Result<ShareState, Failure> {
    let reply = transport
        .request(
            Method::GET,
            &[
                "api",
                "skills",
                &skill.to_string(),
                "share-state",
                &team.to_string(),
            ],
            None,
        )
        .await?;
    check_read_status(&reply)?;
    let current: ShareState = serde_json::from_value(reply.body).map_err(|_| Failure::Stop)?;
    if (!current.shared && current.version_id.is_some())
        || current
            .version
            .as_ref()
            .is_some_and(|label| label.len() > 100)
        || current.share_revision > SAFE_INTEGER
    {
        return Err(Failure::Stop);
    }
    Ok(current)
}

impl Mutation {
    fn kind(&self) -> Kind {
        match self {
            Self::Avatar { action, .. } => action.kind(),
            Self::Pin { .. } => Kind::SharePin,
        }
    }

    async fn check_server(&self, transport: &Transport<'_>) -> Result<(), Failure> {
        let capability = match self {
            Self::Avatar {
                action: AvatarAction::History(_),
                ..
            } => AVATAR_HISTORY_CAPABILITY,
            Self::Avatar { .. } => AVATAR_CAPABILITY,
            Self::Pin { .. } => PIN_CAPABILITY,
        };
        if matches!(
            self,
            Self::Pin {
                previous: Some(_),
                ..
            }
        ) {
            transport
                .require_capabilities(&[crate::library_sync::targeted::PERSONAL_SHARE_CAPABILITY])
                .await?;
        }
        transport
            .require_capabilities(&[receipt::CAPABILITY, capability])
            .await
    }

    fn valid_result(&self, result: &ResultRef) -> bool {
        result.valid_rejection()
            && match self {
                Self::Avatar { target, .. } => {
                    result.target_id == target.parts().1
                        && result.version_id.is_none()
                        && result
                            .revision
                            .is_some_and(|revision| revision <= i32::MAX as u64)
                }
                Self::Pin { skill, version, .. } => {
                    result.target_id == *skill
                        && result
                            .revision
                            .is_some_and(|revision| revision <= SAFE_INTEGER)
                        && (result.outcome == ResultState::Conflict
                            || result.version_id == Some(*version))
                }
            }
    }

    pub async fn dispatch(
        &self,
        transport: &Transport<'_>,
        id: Uuid,
        image: Option<&[u8]>,
    ) -> Result<ResultRef, Failure> {
        self.check_server(transport).await?;
        let reply = match self {
            Self::Avatar {
                target,
                selection_revision,
                action,
            } => {
                if *selection_revision > i32::MAX as u64 {
                    return Err(Failure::Stop);
                }
                let mut body = json!({ "clientOperationId": id, "expectedRevision": selection_revision,
                    "target": target.body().ok_or(Failure::Stop)? });
                let action = action.request_fields(&mut body, image)?;
                transport
                    .request(
                        Method::POST,
                        &["api", "skill-avatars", "selection", action],
                        Some(body),
                    )
                    .await?
            }
            Self::Pin {
                skill,
                version,
                team,
                membership,
                revision,
                previous,
            } => {
                if *revision > SAFE_INTEGER {
                    return Err(Failure::Stop);
                }
                let mut body = json!({ "clientOperationId": id, "teamId": team, "versionId": version,
                    "expectedShareRevision": revision, "membershipId": membership });
                if let Some(previous) = previous {
                    if previous.expected_share_revision > SAFE_INTEGER
                        || previous.skill_id == *skill
                    {
                        return Err(Failure::Stop);
                    }
                    body["previousShare"] = json!(previous);
                }
                transport
                    .request(
                        Method::POST,
                        &["api", "skills", &skill.to_string(), "shares", "pinned"],
                        Some(body),
                    )
                    .await?
            }
        };
        self.write_result(reply, id)
    }

    fn write_result(&self, reply: Reply, id: Uuid) -> Result<ResultRef, Failure> {
        let uncertain = || Failure::Uncertain(reply.retry_after);
        if matches!(reply.status, 200 | 201 | 400 | 404 | 409) {
            let result = match self {
                Self::Avatar { .. }
                    if reply.body["clientOperationId"] == id.to_string()
                        && reply.body["status"] == "completed" =>
                {
                    serde_json::from_value::<ResultRef>(reply.body["resultRef"].clone()).ok()
                }
                Self::Pin { .. } => serde_json::from_value::<View>(reply.body["receipt"].clone())
                    .ok()
                    .and_then(
                        |view| match view.recover(self.kind(), id, super::now_ms(), false) {
                            Recovery::Completed(result) => Some(result),
                            _ => None,
                        },
                    ),
                _ => None,
            };
            if let Some(result) = result.filter(|result| self.valid_result(result)) {
                return Ok(result);
            }
        }
        match (reply.status, reply.body["code"].as_str()) {
            (_, Some("OPERATION_EXPIRED" | "OPERATION_DIGEST_MISMATCH")) => Err(Failure::Stop),
            (202 | 408 | 429 | 500..=599, _)
            | (409, Some("OPERATION_PENDING" | "OPERATION_LEASE_LOST")) => Err(uncertain()),
            (200..=299, _) => Err(uncertain()),
            _ => Err(Failure::Stop),
        }
    }

    pub async fn verify(
        &self,
        transport: &Transport<'_>,
        id: Uuid,
        first_dispatch_ms: Option<u64>,
    ) -> Result<Recovery, Failure> {
        self.check_server(transport).await?;
        let reply = transport
            .request(
                Method::GET,
                &["api", "operations", self.kind().path(), &id.to_string()],
                None,
            )
            .await?;
        self.read_recovery(reply, id, super::now_ms(), first_dispatch_ms)
    }

    fn read_recovery(
        &self,
        reply: Reply,
        id: Uuid,
        now_ms: i64,
        first_dispatch_ms: Option<u64>,
    ) -> Result<Recovery, Failure> {
        let inside_window = super::inside_recovery_window(first_dispatch_ms, now_ms);
        match reply.status {
            200 => {
                let view: View = serde_json::from_value(reply.body).map_err(|_| Failure::Stop)?;
                match view.recover(self.kind(), id, now_ms, inside_window) {
                    Recovery::Completed(result) if !self.valid_result(&result) => {
                        Ok(Recovery::Stop)
                    }
                    result => Ok(result),
                }
            }
            // #821 retains expired rows. Only this exact authenticated response
            // proves the original ID has never been claimed on this instance.
            404 if inside_window && reply.body["code"] == "OPERATION_NOT_FOUND" => {
                Ok(Recovery::Replay)
            }
            408 | 429 | 500..=599 => Err(Failure::Retry(reply.retry_after)),
            // Missing, inaccessible or expired receipt. No fallback to older routes.
            _ => Ok(Recovery::Stop),
        }
    }

    pub async fn project(
        &self,
        transport: &Transport<'_>,
        result: &ResultRef,
    ) -> Result<Value, Failure> {
        if !self.valid_result(result) {
            return Err(Failure::Stop);
        }
        self.check_server(transport).await?;
        let (revision, state) = match self {
            Self::Avatar { target, .. } => {
                let (kind, id) = target.parts();
                let reply = transport
                    .request(
                        Method::GET,
                        &["api", "skill-avatars", "selection", kind, &id.to_string()],
                        None,
                    )
                    .await?;
                check_read_status(&reply)?;
                let current: AvatarState =
                    serde_json::from_value(reply.body).map_err(|_| Failure::Stop)?;
                if !matches!(current.avatar_source.as_str(), "generated" | "custom")
                    || current.avatar_status.len() > 32
                    || current
                        .avatar_url
                        .as_ref()
                        .is_some_and(|url| url.len() > 4096)
                {
                    return Err(Failure::Stop);
                }
                (current.selection_revision, serde_json::to_value(current))
            }
            Self::Pin { skill, team, .. } => {
                let current = read_share(transport, *skill, *team).await?;
                (current.share_revision, serde_json::to_value(current))
            }
        };
        if result.revision.is_some_and(|expected| revision < expected) {
            return Err(Failure::Retry(Duration::ZERO));
        }
        state.map_err(|_| Failure::Stop)
    }
}

pub(super) fn check_read_status(reply: &Reply) -> Result<(), Failure> {
    match reply.status {
        200 => Ok(()),
        408 | 429 | 500..=599 => Err(Failure::Retry(reply.retry_after)),
        _ => Err(Failure::Stop),
    }
}

pub(super) async fn read_avatar_revision(
    transport: &Transport<'_>,
    target: &Target,
) -> Result<u64, Failure> {
    let (kind, id) = target.parts();
    let reply = transport
        .request(
            Method::GET,
            &["api", "skill-avatars", "selection", kind, &id.to_string()],
            None,
        )
        .await?;
    if reply.status == 404 {
        return Err(Failure::Retry(Duration::ZERO));
    }
    check_read_status(&reply)?;
    let current: AvatarState = serde_json::from_value(reply.body).map_err(|_| Failure::Stop)?;
    Ok(current.selection_revision)
}

pub(super) async fn read_draft_target(
    transport: &Transport<'_>,
    binding: &AvatarDraftBinding,
) -> Result<AvatarTarget, Failure> {
    transport
        .require_capabilities(&[receipt::CAPABILITY, AVATAR_CAPABILITY])
        .await?;
    match *binding {
        AvatarDraftBinding::Entry { id, index_revision } => {
            let reply = transport
                .request(Method::GET, &["api", "library"], None)
                .await?;
            check_read_status(&reply)?;
            let snapshot = crate::library_sync::api::decode_snapshot(reply.body)
                .map_err(|_| Failure::Retry(Duration::ZERO))?;
            if !snapshot.complete {
                return Err(Failure::Retry(Duration::ZERO));
            }
            let entry = snapshot
                .entries
                .into_iter()
                .find(|entry| Uuid::parse_str(&entry.id).ok() == Some(id))
                .ok_or(Failure::Retry(Duration::ZERO))?;
            if entry.deleted || entry.source_kind != "local" {
                return Err(Failure::Stop);
            }
            if entry.revision < index_revision || entry.revision == 0 {
                return Err(Failure::Retry(Duration::ZERO));
            }
            Ok(AvatarTarget::LibraryEntry {
                entry_id: id,
                author_skill_id: entry
                    .author_skill_id
                    .as_deref()
                    .map(Uuid::parse_str)
                    .transpose()
                    .map_err(|_| Failure::Stop)?,
                entry_revision: entry.revision,
            })
        }
        AvatarDraftBinding::Author(id) => {
            let reply = transport
                .request(Method::GET, &["api", "skills"], None)
                .await?;
            check_read_status(&reply)?;
            let own: Vec<crate::library_sync::api::OwnSkill> =
                serde_json::from_value(reply.body).map_err(|_| Failure::Retry(Duration::ZERO))?;
            if own
                .iter()
                .filter(|skill| Uuid::parse_str(&skill.id).ok() == Some(id))
                .count()
                != 1
            {
                return Err(Failure::Retry(Duration::ZERO));
            }
            Ok(AvatarTarget::Author { skill_id: id })
        }
    }
}

pub(super) fn image_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\xff\xd8\xff") {
        return Some("image/jpeg");
    }
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("image/png");
    }
    if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        return Some("image/webp");
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reply(status: u16, body: Value) -> Reply {
        Reply {
            status,
            body,
            retry_after: Duration::from_secs(30),
        }
    }

    #[test]
    fn pinned_conflict_retains_the_server_rejection_from_post_and_get() {
        let [id, skill, desired, actual, team, membership] =
            std::array::from_fn(|_| Uuid::new_v4());
        let mutation = Mutation::Pin {
            skill,
            version: desired,
            team,
            membership,
            revision: 1,
            previous: None,
        };
        for (status, code) in [
            (400, "VERSION_NOT_OWNED_BY_SKILL"),
            (409, "TEAM_SHARE_ALREADY_PINNED"),
            (409, "TEAM_MEMBERSHIP_CHANGED"),
        ] {
            let receipt = json!({
                "kind": "share.pin", "clientOperationId": id, "status": "completed",
                "createdAt": "2026-12-18T08:00:00.000Z", "expiresAt": "2027-01-17T08:00:00.000Z",
                "resultRef": { "targetId": skill, "outcome": "conflict", "versionId": actual, "revision": 2,
                    "rejection": { "status": status, "code": code } }
            });
            let direct = json!({"status": status, "outcome": "conflict", "code": code,
                "receipt": receipt, "current": {"shared":true,"versionId":actual,"version":"1.0.0","shareRevision":2,"membershipId":membership},
                "versionId": actual, "version": "1.0.0"});
            let Ok(result) = mutation.write_result(reply(status, direct), id) else {
                panic!("direct conflict lost")
            };
            assert_eq!(result.outcome, ResultState::Conflict);
            assert_eq!(result.version_id, Some(actual));
            let rejection = result.rejection.as_ref().unwrap();
            assert_eq!((rejection.status, rejection.code.as_str()), (status, code));
            assert!(
                matches!(mutation.read_recovery(reply(200, receipt.clone()), id, 10, Some(1)),
                Ok(Recovery::Completed(recovered)) if recovered == result)
            );
            let mut legacy = receipt;
            legacy["resultRef"]
                .as_object_mut()
                .unwrap()
                .remove("rejection");
            assert!(
                matches!(mutation.read_recovery(reply(200, legacy), id, 10, Some(1)),
                Ok(Recovery::Completed(recovered)) if recovered.outcome == ResultState::Conflict && recovered.rejection.is_none())
            );
        }
    }

    #[test]
    fn lost_response_recovers_original_version_and_rejects_a_wrong_one() {
        let [id, skill, version, team, membership] = std::array::from_fn(|_| Uuid::new_v4());
        let mutation = Mutation::Pin {
            skill,
            version,
            team,
            membership,
            revision: 1,
            previous: None,
        };
        let receipt = |actual| {
            json!({ "kind": "share.pin", "clientOperationId": id,
            "status": "completed", "resultRef": { "targetId": skill, "outcome": "applied", "revision": 2, "versionId": actual } })
        };
        let result = mutation.read_recovery(reply(200, receipt(version)), id, 10, Some(1));
        assert!(
            matches!(result, Ok(Recovery::Completed(result)) if result.version_id == Some(version))
        );
        assert!(matches!(
            mutation.read_recovery(reply(200, receipt(Uuid::new_v4())), id, 10, Some(1)),
            Ok(Recovery::Stop)
        ));
        assert!(
            matches!(mutation.write_result(reply(503, Value::Null), id), Err(Failure::Uncertain(delay)) if delay == Duration::from_secs(30))
        );
    }

    #[test]
    fn missing_receipt_replays_only_under_the_same_protocol_inside_the_window() {
        let id = Uuid::new_v4();
        let mutation = Mutation::Avatar {
            target: Target::Entry {
                id,
                author: None,
                revision: 3,
            },
            selection_revision: 1,
            action: AvatarAction::History(Uuid::new_v4()),
        };
        let missing = || reply(404, json!({"code":"OPERATION_NOT_FOUND"}));
        assert!(matches!(
            mutation.read_recovery(missing(), id, 10, Some(1)),
            Ok(Recovery::Replay)
        ));
        assert!(matches!(
            mutation.read_recovery(missing(), id, 10, None),
            Ok(Recovery::Stop)
        ));
        assert!(matches!(
            mutation.read_recovery(missing(), id, i64::MAX, Some(1)),
            Ok(Recovery::Stop)
        ));
        assert!(matches!(
            mutation.read_recovery(reply(404, Value::Null), id, 10, Some(1)),
            Ok(Recovery::Stop)
        ));
        let terminal = json!({"clientOperationId":id,"status":"completed","resultRef":{"targetId":id,"outcome":"conflict","revision":2}});
        assert!(
            matches!(mutation.write_result(reply(409, terminal), id), Ok(result) if result.outcome == ResultState::Conflict)
        );
        for (kind, target, valid) in [
            ("avatar.history", id, true),
            ("avatar.reset", id, false),
            ("avatar.history", Uuid::new_v4(), false),
        ] {
            let receipt = json!({"kind":kind,"clientOperationId":id,"status":"completed",
                "resultRef":{"targetId":target,"outcome":"applied","revision":2}});
            let recovered = mutation.read_recovery(reply(200, receipt), id, 10, Some(1));
            assert_eq!(matches!(recovered, Ok(Recovery::Completed(_))), valid);
        }
    }
}
