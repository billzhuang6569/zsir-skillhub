use super::http::{Failure, Transport};
use crate::commands::frozen_version::FrozenPackage;
use crate::library_sync::api::{ApiError, HttpLibraryApi, LibraryApi, LIBRARY_SYNC_CAPABILITY};
use crate::library_sync::content::ContentIdentity;
use crate::library_sync::targeted::{
    self, FormalReadiness, PreparedAuthorAsset, SavedVersion, TargetEntry, TargetedPreparation,
    PERSONAL_SHARE_CAPABILITY,
};
use crate::library_sync::SyncError;
use crate::operation_outbox::{
    Action, Claim, Input, Intent, Outcome, PreparationCheckpoint, Receipt, SavedSelection,
    VersionTarget,
};
use crate::runtime_env::RuntimeSession;
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::path::Path;
use std::time::Duration;
use uuid::Uuid;

const FORMAL_CAPABILITY: &str = "library.prepare-receipt-version.v1";

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Formal {
    #[serde(flatten)]
    prepared: PreparationCheckpoint,
    version_id: Uuid,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    personal_share: Option<crate::operation_outbox::PersonalSharePreparation>,
}

pub(super) async fn execute(
    home: &Path,
    session: &RuntimeSession,
    claim: &Claim,
) -> Result<Outcome, Failure> {
    let transport = Transport::new(home, session)?;
    let Some(Input::Frozen(frozen)) = &claim.input else {
        return Err(Failure::Stop);
    };
    let id = claim.job.client_operation_id;
    let Intent::PrepareVersion {
        target,
        version_label,
        local_skill_id,
    } = &claim.job.intent
    else {
        return Err(Failure::Stop);
    };
    let personal_share = match target {
        VersionTarget::LibraryEntry {
            share_preparation, ..
        } => share_preparation.as_ref(),
        _ => None,
    };
    if let VersionTarget::ExistingAuthor { skill_id } = target {
        if claim.action == Action::Project {
            return Ok(Outcome::Projected);
        }
        let input = claim.preparation.as_ref().ok_or(Failure::Stop)?;
        if input.author_skill_id != Some(*skill_id) {
            return Err(Failure::Stop);
        }
        let version = existing_author_version(
            home,
            session,
            local_skill_id,
            input.local_id,
            *skill_id,
            version_label,
            content(frozen),
        )
        .await?;
        return Ok(Outcome::Committed(Receipt {
            client_operation_id: id,
            result: json!({ "skillId": skill_id, "versionId": version }),
        }));
    }
    transport
        .require_capabilities(&[LIBRARY_SYNC_CAPABILITY, crate::version_policy::CAPABILITY])
        .await?;
    if claim.action == Action::Project {
        let receipt = claim.job.receipt.as_ref().ok_or(Failure::Stop)?;
        let formal: Formal =
            serde_json::from_value(receipt.result.clone()).map_err(|_| Failure::Stop)?;
        let use_original_target = matches!(
            claim.job.intent,
            Intent::PrepareVersion {
                target: VersionTarget::CreateLibraryEntry,
                ..
            }
        );
        let checkpoint = (!use_original_target).then_some(&formal.prepared);
        let repaired = targeted::prepare_author_asset_at(
            home.to_owned(),
            session.clone(),
            request(claim, frozen, checkpoint)?,
        )
        .await
        .map_err(sync_failure)?;
        if repaired.receipt.formal_version_id.as_deref()
            != Some(formal.version_id.to_string().as_str())
        {
            return Err(Failure::Stop);
        }
        repaired.local_projection.map_err(sync_failure)?;
        return Ok(Outcome::Projected);
    }
    if let Some(prepared) = &claim.checkpoint {
        if let Some(formal) = read_formal(home, session, prepared, content(frozen)).await? {
            return committed(id, formal, personal_share);
        }
        if prepared.readback_only
            || !super::inside_recovery_window(claim.job.first_dispatch_at_ms, super::now_ms())
        {
            return Err(Failure::Stop);
        }
        match transport.require_capabilities(&[FORMAL_CAPABILITY]).await {
            Err(Failure::Stop) => return Ok(Outcome::AwaitFormalVersion),
            result => result?,
        }
        let formal = prepare_formal(&transport, prepared, frozen).await?;
        return committed(id, formal, personal_share);
    }
    if !super::inside_recovery_window(claim.job.first_dispatch_at_ms, super::now_ms()) {
        return Err(Failure::Stop);
    }
    if let Some(share) = personal_share {
        transport
            .require_capabilities(&[PERSONAL_SHARE_CAPABILITY])
            .await?;
        let reply = transport
            .request(Method::GET, &["api", "teams"], None)
            .await?;
        let team = share.team_id.to_string();
        let membership = share.membership_id.to_string();
        if reply.status == 401 {
            return Err(Failure::Departed);
        }
        super::protocol::check_read_status(&reply)?;
        if !reply.body.as_array().is_some_and(|rows| {
            rows.iter()
                .any(|row| row["id"] == team && row["membershipId"] == membership)
        }) {
            return Err(Failure::Stop);
        }
        if let Some(previous) = share.previous_skill_id {
            let state = super::protocol::read_share(&transport, previous, share.team_id).await?;
            if !state.can_share_as_new(share.membership_id) {
                return Err(Failure::Stop);
            }
        }
    }
    let prepared = targeted::prepare_author_asset_at(
        home.to_owned(),
        session.clone(),
        request(claim, frozen, None)?,
    )
    .await
    .map_err(sync_failure)?;
    let (checkpoint, version_id) = checkpoint(prepared, claim)?;
    match version_id {
        Some(version_id) => committed(
            id,
            Formal {
                prepared: checkpoint,
                version_id,
                personal_share: None,
            },
            personal_share,
        ),
        None => Ok(Outcome::Prepared(checkpoint)),
    }
}

async fn existing_author_version(
    home: &Path,
    session: &RuntimeSession,
    local_skill: &str,
    local_id: Uuid,
    author: Uuid,
    label: &str,
    expected: ContentIdentity,
) -> Result<Uuid, Failure> {
    let (home, session, local_skill, label) = (
        home.to_owned(),
        session.clone(),
        local_skill.to_owned(),
        label.to_owned(),
    );
    tokio::task::spawn_blocking(move || {
        let check_local = || {
            let _lock = crate::skill_lock::try_lock_skill_dir_at(&home, &local_skill)
                .map_err(|_| Failure::Stop)?
                .ok_or(Failure::Wait(Duration::from_secs(2)))?;
            let _lease = crate::runtime_env::acquire_current_session_lease_at(&home, &session)
                .map_err(|_| Failure::Stop)?
                .ok_or(Failure::Departed)?;
            let root = crate::workspace::WorkspacePaths::new(&home, &session)
                .map_err(|_| Failure::Stop)?
                .skills()
                .join(&local_skill);
            crate::workspace::WorkspacePaths::validate_components(&home, &root)
                .map_err(|_| Failure::Stop)?;
            let profile =
                crate::commands::library_read_profile_readonly(&root).map_err(|_| Failure::Stop)?;
            crate::spaces::require_profile(&profile, &session).map_err(|_| Failure::Departed)?;
            if profile.id.as_deref() != Some(local_id.to_string().as_str())
                || profile.library_entry_id.is_some()
                || profile.library_account_id.is_some()
                || profile.server_id.as_deref() != Some(author.to_string().as_str())
                || profile.server_owner_id.as_deref() != Some(session.user_id())
                || profile.is_system
                || profile.catalog_origin.is_some()
                || crate::commands::library_acquisition_source(&profile)
                    != crate::AcquisitionSource::Local
            {
                return Err(Failure::Stop);
            }
            Ok(())
        };
        check_local()?;
        let api = HttpLibraryApi::for_targeted(&session, &home).map_err(|_| Failure::Stop)?;
        let author = author.to_string();
        let version = crate::library_sync::block_on(async {
            api.verify_author(&author, session.user_id())
                .await
                .map_err(api_failure)?;
            let version = api
                .formal_version_by_label(&author, &label)
                .await
                .map_err(api_failure)?;
            let package = version.package_sha256.as_deref().ok_or(Failure::Stop)?;
            let card = api
                .card_meta(package)
                .await
                .map_err(api_failure)?
                .ok_or(Failure::Stop)?;
            if card.identity() != expected || card.sha256 != package {
                return Err(Failure::Stop);
            }
            Uuid::parse_str(&version.id).map_err(|_| Failure::Stop)
        })
        .map_err(|_| Failure::Stop)??;
        check_local()?;
        Ok(version)
    })
    .await
    .map_err(|_| Failure::Retry(Duration::ZERO))?
}

fn request(
    claim: &Claim,
    frozen: &FrozenPackage,
    checkpoint: Option<&PreparationCheckpoint>,
) -> Result<TargetedPreparation, Failure> {
    let Intent::PrepareVersion {
        local_skill_id,
        target,
        version_label,
    } = &claim.job.intent
    else {
        return Err(Failure::Stop);
    };
    let input = claim.preparation.as_ref().ok_or(Failure::Stop)?;
    let (entry_target, version) = if let Some(prepared) = checkpoint {
        (
            TargetEntry::Bound {
                id: prepared.entry_id.to_string(),
                revision: prepared.entry_revision,
                author_skill_id: Some(prepared.skill_id.to_string()),
            },
            SavedVersion::Receipt(prepared.version_receipt_id.to_string()),
        )
    } else {
        let target = match target {
            VersionTarget::LibraryEntry {
                entry_id,
                expected_revision,
                ..
            } => TargetEntry::Bound {
                id: entry_id.to_string(),
                revision: *expected_revision,
                author_skill_id: input.author_skill_id.map(|id| id.to_string()),
            },
            VersionTarget::CreateLibraryEntry => TargetEntry::Join,
            VersionTarget::ExistingAuthor { .. } => return Err(Failure::Stop),
        };
        let version = match &input.selection {
            SavedSelection::Receipt { id } => SavedVersion::Receipt(id.to_string()),
            SavedSelection::PendingSave { id, allocation } => SavedVersion::PendingSave {
                request_id: id.to_string(),
                allocation: allocation.clone(),
                label: version_label.clone(),
            },
        };
        (target, version)
    };
    Ok(TargetedPreparation {
        skill_id: local_skill_id.clone(),
        local_id: input.local_id.to_string(),
        target: entry_target,
        version,
        content: content(frozen),
        package: STANDARD
            .decode(&frozen.package.base64)
            .map_err(|_| Failure::Stop)?,
        package_sha256: frozen.package.sha256.clone(),
        join_profile: input.join_profile.clone(),
        share_preparation: match target {
            VersionTarget::LibraryEntry {
                share_preparation, ..
            } if checkpoint.is_none() => share_preparation.clone(),
            _ => None,
        },
        expected_label: matches!(
            target,
            VersionTarget::LibraryEntry {
                share_preparation: Some(_),
                ..
            }
        )
        .then(|| version_label.clone()),
        confirmed_git_hash: input.confirmed_git_hash.clone(),
    })
}

fn checkpoint(
    asset: PreparedAuthorAsset,
    claim: &Claim,
) -> Result<(PreparationCheckpoint, Option<Uuid>), Failure> {
    let Intent::PrepareVersion { version_label, .. } = &claim.job.intent else {
        return Err(Failure::Stop);
    };
    let receipt = asset.receipt;
    if receipt.label.as_deref() != Some(version_label)
        || receipt
            .formal_label
            .as_ref()
            .is_some_and(|label| label != version_label)
    {
        return Err(Failure::Stop);
    }
    let parsed = |value: &str| Uuid::parse_str(value).map_err(|_| Failure::Stop);
    let prepared = PreparationCheckpoint {
        entry_id: parsed(&asset.entry_id)?,
        entry_revision: asset.entry_revision,
        skill_id: parsed(&asset.author_skill_id)?,
        version_receipt_id: parsed(&receipt.receipt_id)?,
        label: version_label.clone(),
        card_sha256: receipt.card_sha256.clone(),
        readback_only: false,
    };
    let version = match asset.formal {
        FormalReadiness::Ready { version_id }
            if receipt.formal_version_id.as_ref() == Some(&version_id) =>
        {
            Some(parsed(&version_id)?)
        }
        FormalReadiness::NeedsFormalPublish if receipt.formal_version_id.is_none() => None,
        _ => return Err(Failure::Stop),
    };
    Ok((prepared, version))
}

async fn prepare_formal(
    transport: &Transport<'_>,
    prepared: &PreparationCheckpoint,
    frozen: &FrozenPackage,
) -> Result<Formal, Failure> {
    let entry_id = prepared.entry_id.to_string();
    let reply = transport
        .request(
            Method::POST,
            &["api", "library", &entry_id, "prepare-receipt-version"],
            Some(json!({
                "expectedRevision": prepared.entry_revision,
                "expectedAuthorSkillId": prepared.skill_id,
                "versionReceiptId": prepared.version_receipt_id,
                "label": prepared.label,
                "cardSha256": prepared.card_sha256,
                "contentHash": frozen.package.content_hash,
                "executablePaths": frozen.package.executable_paths,
            })),
        )
        .await?;
    formal_response(reply, prepared)
}

fn formal_response(
    reply: super::http::Reply,
    prepared: &PreparationCheckpoint,
) -> Result<Formal, Failure> {
    if !matches!(reply.status, 200 | 201) {
        return Err(match reply.status {
            409 if reply.body["code"] == "VERSION_PACKAGE_MISMATCH" => Failure::CheckFormalVersion,
            408 | 429 | 500..=599 => Failure::Uncertain(reply.retry_after),
            _ => Failure::Stop,
        });
    }
    let body = reply.body;
    let invalid = || Failure::Uncertain(Duration::ZERO);
    let entry_revision = body["entryRevision"]
        .as_u64()
        .filter(|revision| *revision >= prepared.entry_revision)
        .ok_or_else(invalid)?;
    let version_id = super::executor::result_id(&body, "versionId").map_err(|_| invalid())?;
    if body["entryId"] != prepared.entry_id.to_string()
        || body["skillId"] != prepared.skill_id.to_string()
        || body["versionReceiptId"] != prepared.version_receipt_id.to_string()
        || body["version"] != prepared.label
        || body["cardSha256"] != prepared.card_sha256
    {
        return Err(invalid());
    }
    Ok(Formal {
        prepared: PreparationCheckpoint {
            entry_revision,
            ..prepared.clone()
        },
        version_id,
        personal_share: None,
    })
}

async fn read_formal(
    home: &Path,
    session: &RuntimeSession,
    prepared: &PreparationCheckpoint,
    content: ContentIdentity,
) -> Result<Option<Formal>, Failure> {
    let (home, session, prepared) = (home.to_owned(), session.clone(), prepared.clone());
    // The library HTTP client releases its session lease at dispatch. Keep
    // that non-Send lease on the shared library runtime.
    tokio::task::spawn_blocking(move || {
        let api = HttpLibraryApi::for_targeted(&session, &home).map_err(|_| Failure::Stop)?;
        crate::library_sync::block_on(published(&api, &prepared, content))
            .map_err(|_| Failure::Stop)?
    })
    .await
    .map_err(|_| Failure::Retry(Duration::ZERO))?
}

async fn published(
    api: &impl LibraryApi,
    prepared: &PreparationCheckpoint,
    original: ContentIdentity,
) -> Result<Option<Formal>, Failure> {
    let entry_id = prepared.entry_id.to_string();
    let skill_id = prepared.skill_id.to_string();
    let receipt_id = prepared.version_receipt_id.to_string();
    let entry = api
        .lookup_entry(&entry_id)
        .await
        .map_err(api_failure)?
        .ok_or(Failure::Stop)?;
    if entry.id != entry_id
        || entry.deleted
        || entry.author_skill_id.as_deref() != Some(skill_id.as_str())
    {
        return Err(Failure::Stop);
    }
    let history = api
        .receipts(&entry_id)
        .await
        .map_err(api_failure)?
        .ok_or(Failure::Stop)?;
    if history.entry_id != entry_id || history.version_policy != 1 || history.next_cursor.is_some()
    {
        return Err(Failure::Stop);
    }
    if history.entry_revision != entry.revision {
        return Err(Failure::Retry(Duration::ZERO));
    }
    let mut matches = history
        .receipts
        .iter()
        .filter(|receipt| receipt.receipt_id == receipt_id);
    let receipt = matches
        .next()
        .filter(|receipt| receipt.valid() && receipt.label.as_ref() == Some(&prepared.label))
        .ok_or(Failure::Stop)?;
    if matches.next().is_some() {
        return Err(Failure::Stop);
    }
    let Some(version) = receipt.formal_version_id.as_deref() else {
        return if entry.revision == prepared.entry_revision
            && receipt.card_sha256 == prepared.card_sha256
        {
            Ok(None)
        } else {
            Err(Failure::Stop)
        };
    };
    let version_id = Uuid::parse_str(version).map_err(|_| Failure::Stop)?;
    let card = api
        .formal_card(&skill_id, version)
        .await
        .map_err(api_failure)?
        .ok_or(Failure::Stop)?;
    if card.identity() != original
        || card.sha256 != receipt.card_sha256
        || receipt.formal_label.as_ref() != Some(&prepared.label)
        || entry.revision < prepared.entry_revision
    {
        return Err(Failure::Stop);
    }
    Ok(Some(Formal {
        prepared: PreparationCheckpoint {
            entry_revision: entry.revision,
            card_sha256: receipt.card_sha256.clone(),
            ..prepared.clone()
        },
        version_id,
        personal_share: None,
    }))
}

fn committed(
    id: Uuid,
    mut formal: Formal,
    personal_share: Option<&crate::operation_outbox::PersonalSharePreparation>,
) -> Result<Outcome, Failure> {
    formal.personal_share = personal_share.cloned();
    let result = serde_json::to_value(formal).map_err(|_| Failure::Stop)?;
    Ok(Outcome::Committed(Receipt {
        client_operation_id: id,
        result,
    }))
}

fn content(frozen: &FrozenPackage) -> ContentIdentity {
    ContentIdentity {
        content_hash: frozen.package.content_hash.clone(),
        executable_paths: frozen.package.executable_paths.clone(),
    }
}

fn api_failure(error: ApiError) -> Failure {
    match error {
        ApiError::AccountChanged | ApiError::Unauthorized => Failure::Departed,
        ApiError::Transient(_) | ApiError::Rejected { status: 429, .. } => {
            Failure::Retry(Duration::ZERO)
        }
        _ => Failure::Stop,
    }
}

fn sync_failure(error: SyncError) -> Failure {
    match error {
        SyncError::AccountChanged => Failure::Departed,
        SyncError::Busy => Failure::Wait(Duration::from_secs(2)),
        SyncError::Offline(_) => Failure::Uncertain(Duration::ZERO),
        _ => Failure::Stop,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::operation_runner::http::Reply;

    #[test]
    fn formal_server_acknowledgement_matches_the_exact_receipt() {
        let prepared = PreparationCheckpoint {
            entry_id: Uuid::new_v4(),
            entry_revision: 3,
            skill_id: Uuid::new_v4(),
            version_receipt_id: Uuid::new_v4(),
            label: "1.2.0".into(),
            card_sha256: "a".repeat(64),
            readback_only: false,
        };
        let version = Uuid::new_v4();
        let result = json!({"entryId":prepared.entry_id,"entryRevision":4,"skillId":prepared.skill_id,
            "versionReceiptId":prepared.version_receipt_id,"versionId":version,"version":prepared.label,"cardSha256":prepared.card_sha256});
        let reply = |status, body| Reply {
            status,
            body,
            retry_after: Duration::from_secs(73),
        };
        let Ok(formal) = formal_response(reply(201, result.clone()), &prepared) else {
            panic!("valid #835 acknowledgement rejected")
        };
        assert_eq!(formal.version_id, version);
        assert_eq!(formal.prepared.entry_revision, 4);
        let persisted = serde_json::to_value(formal).unwrap();
        let restored: Formal = serde_json::from_value(persisted).unwrap();
        assert_eq!(
            restored.prepared.version_receipt_id,
            prepared.version_receipt_id
        );
        assert_eq!(restored.version_id, version);
        let scope = crate::operation_outbox::PersonalSharePreparation {
            team_id: Uuid::new_v4(),
            membership_id: Uuid::new_v4(),
            previous_skill_id: Some(Uuid::new_v4()),
        };
        let Ok(Outcome::Committed(recovered)) = committed(Uuid::new_v4(), restored, Some(&scope))
        else {
            panic!("readback could not be committed")
        };
        assert_eq!(recovered.result["versionId"], json!(version));
        assert_eq!(recovered.result["personalShare"], json!(scope));
        let mut mismatched = result;
        mismatched["versionReceiptId"] = json!(Uuid::new_v4());
        assert!(matches!(
            formal_response(reply(200, mismatched), &prepared),
            Err(Failure::Uncertain(_))
        ));
        assert!(matches!(
            formal_response(
                reply(409, json!({"code":"VERSION_PACKAGE_MISMATCH"})),
                &prepared
            ),
            Err(Failure::CheckFormalVersion)
        ));
        assert!(matches!(
            formal_response(
                reply(409, json!({"code":"VERSION_OUT_OF_ORDER"})),
                &prepared
            ),
            Err(Failure::Stop)
        ));
        assert!(
            matches!(formal_response(reply(429, json!({})), &prepared), Err(Failure::Uncertain(delay)) if delay == Duration::from_secs(73))
        );
    }
}
