use super::http::{Failure, Transport};
use super::protocol::{AvatarAction, Mutation, Target};
use super::receipt::{Recovery, ResultRef, ResultState};
use crate::operation_outbox::{
    Action, AvatarTarget, Claim, Input, Intent, Job, Outbox, Outcome, Phase, Receipt, ShareSource,
};
use crate::runtime_env::RuntimeSession;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use uuid::Uuid;

const CROSS_PROCESS_CHECK: Duration = Duration::from_secs(20);
const RENEW_LEASE: Duration = Duration::from_secs(30);

pub struct Pass {
    pub changed: bool,
    pub check_after: Duration,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Lane {
    Share,
    Avatar,
    Preparation,
}

impl Lane {
    fn for_intent(intent: &Intent) -> Self {
        match intent {
            Intent::ShareVersion { .. } => Self::Share,
            Intent::SetAvatar { .. }
            | Intent::RestoreAvatar { .. }
            | Intent::SelectAvatarHistory { .. } => Self::Avatar,
            Intent::PrepareVersion { .. } => Self::Preparation,
        }
    }
}

/// Drive one independently claimable step. Desktop drives each lane in a
/// separate loop, so a slow preparation never holds the share lane.
pub async fn run_lane_pass(
    home: &Path,
    session: &RuntimeSession,
    lane: Lane,
) -> Result<Pass, String> {
    let home_owned = home.to_owned();
    let session_owned = session.clone();
    let (outbox, jobs) = blocking(move || {
        // All lanes wake together. A transient writer must not send every
        // losing lane back to its periodic poll or strand a completed lease.
        let queue = Outbox::open_with_wait(&home_owned, &session_owned)?;
        let jobs = queue.jobs()?;
        Ok((Arc::new(queue), jobs))
    })
    .await?;
    let now = super::now_ms().unsigned_abs();
    let changed = advance(home, session, &outbox, &jobs, lane, now).await?;
    let changed = if !changed && lane == Lane::Avatar {
        let mut changed = false;
        for job in jobs.iter().filter(|job| {
            job.attention_reason
                == Some(crate::operation_outbox::AttentionReason::AvatarBindingRequired)
        }) {
            if resume_avatar_draft(home, session, &outbox, job.client_operation_id)
                .await
                .unwrap_or(false)
            {
                changed = true;
                break;
            }
        }
        changed
    } else {
        changed
    };
    let check_after = if changed {
        Duration::ZERO
    } else {
        jobs.iter()
            .filter(|job| {
                runnable(job.phase)
                    && Lane::for_intent(&job.intent) == lane
                    && job.next_attempt_at_ms > now
            })
            .map(|job| Duration::from_millis(job.next_attempt_at_ms - now))
            .min()
            .unwrap_or(CROSS_PROCESS_CHECK)
            .min(CROSS_PROCESS_CHECK)
    };
    Ok(Pass {
        changed,
        check_after,
    })
}

async fn resume_avatar_draft(
    home: &Path,
    session: &RuntimeSession,
    outbox: &Arc<Outbox>,
    id: Uuid,
) -> Result<bool, String> {
    let queue = Arc::clone(outbox);
    let Some(binding) = blocking(move || queue.avatar_draft_binding(id)).await? else {
        let queue = Arc::clone(outbox);
        return Ok(blocking(move || queue.jobs())
            .await?
            .iter()
            .find(|job| job.client_operation_id == id)
            .is_some_and(|job| {
                job.attention_reason
                    != Some(crate::operation_outbox::AttentionReason::AvatarBindingRequired)
            }));
    };
    let transport = Transport::new(home, session).map_err(|_| "无法核对头像归属")?;
    let target = match super::protocol::read_draft_target(&transport, &binding).await {
        Ok(target) => target,
        Err(Failure::Stop) => {
            let queue = Arc::clone(outbox);
            return blocking(move || queue.reject_avatar_draft(id, &binding)).await;
        }
        Err(_) => return Ok(false),
    };
    let revision = match super::protocol::read_avatar_revision(
        &transport,
        &avatar_target(&target).map_err(|_| "头像归属无效")?,
    )
    .await
    {
        Ok(revision) => revision,
        Err(Failure::Stop) => {
            let queue = Arc::clone(outbox);
            return blocking(move || queue.reject_avatar_draft(id, &binding)).await;
        }
        Err(_) => return Ok(false),
    };
    let queue = Arc::clone(outbox);
    blocking(move || queue.bind_avatar_draft(id, &binding, target, revision)).await
}

async fn advance(
    home: &Path,
    session: &RuntimeSession,
    outbox: &Arc<Outbox>,
    jobs: &[Job],
    lane: Lane,
    now: u64,
) -> Result<bool, String> {
    let mut ready: Vec<&Job> = jobs
        .iter()
        .filter(|job| {
            runnable(job.phase)
                && Lane::for_intent(&job.intent) == lane
                && job.next_attempt_at_ms <= now
        })
        .collect();
    ready.sort_by_key(|job| {
        (
            job.phase == Phase::Pending,
            job.next_attempt_at_ms,
            job.sequence,
        )
    });
    for job in ready {
        let id = job.client_operation_id;
        let queue = Arc::clone(outbox);
        match blocking(move || queue.claim(id)).await {
            Ok(Some(claim)) => {
                let claim = Arc::new(claim);
                return run_claim(outbox, &claim, execute(home, session, &claim)).await;
            }
            Ok(None) => {
                let queue = Arc::clone(outbox);
                if blocking(move || queue.job_phase(id))
                    .await
                    .ok()
                    .flatten()
                    .is_some_and(|phase| phase != job.phase)
                {
                    return Ok(true);
                }
            }
            Err(_) => continue,
        }
    }
    Ok(false)
}

fn runnable(phase: Phase) -> bool {
    matches!(phase, Phase::Pending | Phase::Verify | Phase::Project)
}

async fn blocking<T: Send + 'static>(
    operation: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(operation)
        .await
        .map_err(|_| "后台任务执行失败")?
}

async fn run_claim(
    outbox: &Arc<Outbox>,
    claim: &Arc<Claim>,
    step: impl std::future::Future<Output = Result<Outcome, Failure>>,
) -> Result<bool, String> {
    tokio::pin!(step);
    let outcome = loop {
        tokio::select! {
            outcome = &mut step => break outcome,
            _ = tokio::time::sleep(RENEW_LEASE) => {
                let queue = Arc::clone(outbox);
                let claim = Arc::clone(claim);
                blocking(move || queue.renew(&claim)).await?;
            }
        }
    };
    let outcome = match outcome {
        Ok(outcome) => outcome,
        Err(Failure::Departed) => return Ok(false),
        Err(Failure::Wait(retry_after)) => Outcome::Wait { retry_after },
        Err(Failure::CheckFormalVersion) => Outcome::CheckFormalVersion,
        Err(Failure::Retry(retry_after)) => Outcome::Retry { retry_after },
        Err(Failure::Uncertain(retry_after)) if claim.action == Action::Dispatch => {
            Outcome::Uncertain { retry_after }
        }
        Err(Failure::Uncertain(retry_after)) => Outcome::Retry { retry_after },
        Err(Failure::Stop) => Outcome::NeedsAttention,
    };
    let queue = Arc::clone(outbox);
    let claim = Arc::clone(claim);
    blocking(move || queue.settle(&claim, outcome)).await?;
    Ok(true)
}

async fn execute(home: &Path, session: &RuntimeSession, claim: &Claim) -> Result<Outcome, Failure> {
    if claim.action == Action::Dispatch
        && !super::inside_recovery_window(claim.job.first_dispatch_at_ms, super::now_ms())
    {
        return Err(Failure::Stop);
    }
    if matches!(claim.job.intent, Intent::PrepareVersion { .. }) {
        return super::prepare::execute(home, session, claim).await;
    }
    let transport = Transport::new(home, session)?;
    let operation = mutation(claim)?;
    let id = claim.job.client_operation_id;
    match claim.action {
        Action::Dispatch => {
            let image = match &claim.input {
                Some(Input::Avatar(bytes)) => Some(bytes.as_slice()),
                None => None,
                _ => return Err(Failure::Stop),
            };
            let result = operation.dispatch(&transport, id, image).await?;
            Ok(commit(id, result))
        }
        Action::Verify => match operation
            .verify(&transport, id, claim.job.first_dispatch_at_ms)
            .await?
        {
            Recovery::Completed(result) => Ok(commit(id, result)),
            Recovery::Replay => Ok(Outcome::VerifiedRetry {
                retry_after: Duration::ZERO,
            }),
            Recovery::Wait(wait) => Ok(Outcome::Wait { retry_after: wait }),
            Recovery::Stop => Err(Failure::Stop),
        },
        Action::Project => {
            let receipt = claim.job.receipt.as_ref().ok_or(Failure::Stop)?;
            let result: ResultRef = serde_json::from_value(receipt.result["resultRef"].clone())
                .map_err(|_| Failure::Stop)?;
            let current = operation.project(&transport, &result).await?;
            Ok(Outcome::ProjectedResult {
                result: json!({ "resultRef": result, "current": current }),
                conflict: result.outcome == ResultState::Conflict,
            })
        }
    }
}

fn commit(id: Uuid, result: ResultRef) -> Outcome {
    Outcome::Committed(Receipt {
        client_operation_id: id,
        result: json!({ "resultRef": result }),
    })
}

fn mutation(claim: &Claim) -> Result<Mutation, Failure> {
    match &claim.job.intent {
        Intent::RestoreAvatar {
            target,
            expected_revision,
        }
        | Intent::SetAvatar {
            target,
            expected_revision,
        } => Ok(Mutation::Avatar {
            target: avatar_target(claim.job.bound_avatar_target.as_ref().unwrap_or(target))?,
            selection_revision: claim
                .job
                .dispatch_revision
                .or(*expected_revision)
                .ok_or(Failure::Stop)?,
            action: if matches!(claim.job.intent, Intent::SetAvatar { .. }) {
                AvatarAction::Upload
            } else {
                AvatarAction::Reset
            },
        }),
        Intent::SelectAvatarHistory {
            target,
            expected_revision,
            history_id,
        } => Ok(Mutation::Avatar {
            target: avatar_target(target)?,
            selection_revision: *expected_revision,
            action: AvatarAction::History(*history_id),
        }),
        Intent::ShareVersion {
            source,
            team_id,
            expected_share_revision,
            membership_id,
        } => {
            let (skill, version, previous) = match source {
                ShareSource::Formal {
                    skill_id,
                    version_id,
                } => (*skill_id, *version_id, None),
                ShareSource::Prepared {
                    operation_id,
                    expected_skill_id,
                    previous_share,
                } => {
                    // A newly prepared author asset may have reused an existing
                    // UUID. Only a relation confirmed at revision zero is eligible.
                    let receipt = claim
                        .dependency_receipt
                        .as_ref()
                        .filter(|receipt| receipt.client_operation_id == *operation_id)
                        .ok_or(Failure::Stop)?;
                    let skill = result_id(&receipt.result, "skillId")?;
                    let personal = receipt
                        .result
                        .get("personalShare")
                        .map(|value| {
                            serde_json::from_value::<
                                crate::operation_outbox::PersonalSharePreparation,
                            >(value.clone())
                            .map_err(|_| Failure::Stop)
                        })
                        .transpose()?;
                    let scope_matches = match &claim.personal_batch_scope {
                        Some(confirmed) => personal.as_ref() == Some(confirmed),
                        None => personal.as_ref().is_none_or(|scope| {
                            scope.team_id == *team_id && scope.membership_id == *membership_id
                        }),
                    };
                    if !scope_matches
                        || personal.and_then(|scope| scope.previous_skill_id)
                            != previous_share.as_ref().map(|previous| previous.skill_id)
                    {
                        return Err(Failure::Stop);
                    }
                    if expected_skill_id.is_some_and(|expected| expected != skill)
                        || (expected_skill_id.is_none() && *expected_share_revision != 0)
                    {
                        return Err(Failure::Stop);
                    }
                    (
                        skill,
                        result_id(&receipt.result, "versionId")?,
                        previous_share.clone(),
                    )
                }
            };
            Ok(Mutation::Pin {
                skill,
                version,
                team: *team_id,
                membership: *membership_id,
                revision: *expected_share_revision,
                previous,
            })
        }
        Intent::PrepareVersion { .. } => Err(Failure::Stop),
    }
}

fn avatar_target(target: &AvatarTarget) -> Result<Target, Failure> {
    Ok(match target {
        AvatarTarget::Local { .. } => return Err(Failure::Stop),
        AvatarTarget::Author { skill_id } => Target::Author(*skill_id),
        AvatarTarget::LibraryEntry {
            entry_id,
            author_skill_id,
            entry_revision,
        } => Target::Entry {
            id: *entry_id,
            revision: *entry_revision,
            author: *author_skill_id,
        },
    })
}

pub(super) fn result_id(result: &Value, key: &str) -> Result<Uuid, Failure> {
    result[key]
        .as_str()
        .and_then(|id| Uuid::parse_str(id).ok())
        .ok_or(Failure::Stop)
}
