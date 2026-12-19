use super::*;

const JOURNAL: &str = "share-admission.record";
const MAX_JOURNAL_BYTES: u64 = 16 * 1024 * 1024;
const DIFFERENT_REQUEST: &str = "本机操作编号已用于不同请求";
const INVALID_SHARE: &str = "共享版本或团队确认不一致，请重新确认";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShareAdmission {
    pub id: Uuid,
    pub intent: Intent,
}

pub struct SharePreparation {
    pub id: Uuid,
    pub intent: Intent,
    pub receipt: Option<Uuid>,
    pub git_hash: Option<String>,
}

impl Outbox {
    pub fn enqueue_share(
        &self,
        primary: ShareAdmission,
        additional: Vec<ShareAdmission>,
        preparation: Option<SharePreparation>,
    ) -> Result<Job, String> {
        let shares: Vec<_> = std::iter::once(primary).chain(additional).collect();
        let requested = preparation.map(|value| {
            (
                value.id,
                value.intent,
                SavedRequest::Identity {
                    receipt: value.receipt,
                    git_hash: value.git_hash,
                },
            )
        });
        validate_shares(&shares, requested.as_ref())?;
        let (accepted, needs_freeze) = self.with_lock(false, || {
            let accepted = self.accepted_share(&shares, requested.as_ref())?;
            let needs_freeze = accepted.is_none()
                && requested.is_some()
                && self.reusable_preparation(requested.as_ref())?.is_none();
            Ok((accepted, needs_freeze))
        })?;
        if let Some(job) = accepted {
            return Ok(job);
        }
        let frozen = requested
            .as_ref()
            .filter(|_| needs_freeze)
            .map(|(id, intent, saved)| {
                let (package, input) = self.freeze_saved(*id, intent, saved)?;
                Ok::<_, String>((encode(&package)?, input))
            });
        self.with_lock(false, || {
            if let Some(job) = self.accepted_share(&shares, requested.as_ref())? {
                return Ok(job);
            }
            let mut sequence = self.last_sequence()?;
            let mut next = |id, intent| {
                sequence = sequence.checked_add(1).ok_or("本机操作队列序号已耗尽")?;
                self.pending_share_record(id, intent, sequence)
            };
            let mut records = Vec::new();
            let mut bytes = None;
            let explicitly_reusing = requested.is_none();
            let dependency = if let Some((id, intent, saved)) = requested.as_ref() {
                if let Some(existing) = self.reusable_preparation(requested.as_ref())? {
                    Some(existing)
                } else {
                    let (frozen_bytes, input) = frozen.ok_or(INVALID_SHARE)??;
                    let mut record = next(*id, intent.clone())?;
                    record.input_sha256 = Some(sha256(&frozen_bytes));
                    record.preparation = Some(input);
                    record.saved_request = Some(saved.clone());
                    bytes = Some(frozen_bytes);
                    Some(record)
                }
            } else {
                shares[0]
                    .intent
                    .dependency()
                    .map(|id| self.required_record(id))
                    .transpose()?
            };
            let dependency_id = dependency
                .as_ref()
                .map(|record| record.job.client_operation_id);
            let personal = dependency
                .as_ref()
                .and_then(|record| personal_scope(&record.job.intent))
                .cloned();
            if let Some(ref record) = dependency {
                if !matches!(record.job.intent, Intent::PrepareVersion { .. })
                    || (explicitly_reusing && record.job.phase != Phase::Complete)
                    || (shares[0].intent.dependency().is_some()
                        && !scope_matches(&shares[0].intent, personal.as_ref(), true))
                    || record.preparation.is_none()
                {
                    return Err(INVALID_SHARE.into());
                }
                if bytes.is_none() && record.job.phase.keeps_input() {
                    self.load_input(record)?;
                }
            }
            let digest = dependency
                .as_ref()
                .and_then(|record| record.input_sha256.clone());
            if bytes.is_some() {
                records.extend(dependency);
            }
            let primary_id = shares[0].id;
            for (index, ShareAdmission { id, mut intent }) in shares.into_iter().enumerate() {
                if let Intent::ShareVersion {
                    source: ShareSource::Prepared { operation_id, .. },
                    ..
                } = &mut intent
                {
                    *operation_id = dependency_id.ok_or(INVALID_SHARE)?;
                }
                if !scope_matches(&intent, personal.as_ref(), index == 0) {
                    return Err(INVALID_SHARE.into());
                }
                let mut record = next(id, intent)?;
                if index > 0 {
                    record.personal_batch_scope = personal.clone();
                }
                records.push(record);
            }
            let journal = checked_encode(&records)?;
            if journal.len() as u64 > MAX_JOURNAL_BYTES {
                return Err("本机共享请求超过大小限制".into());
            }
            let reserve = records.len() as u64 * MAX_RECORD_BYTES + journal.len() as u64;
            self.persist_input(
                bytes.as_ref().and(digest.as_deref()),
                bytes.as_deref(),
                reserve,
            )?;
            write_file(&self.root.join(JOURNAL), &journal)?;
            self.recover_share_admission()?;
            Ok(self.required_record(primary_id)?.job)
        })
    }

    fn accepted_share(
        &self,
        shares: &[ShareAdmission],
        requested: Option<&(Uuid, Intent, SavedRequest)>,
    ) -> Result<Option<Job>, String> {
        let Some(primary) = self.read_record(shares[0].id)? else {
            for share in &shares[1..] {
                if self.read_record(share.id)?.is_some() {
                    return Err(DIFFERENT_REQUEST.into());
                }
            }
            return Ok(None);
        };
        let dependency = if let Some((_, intent, saved)) = requested {
            let id = primary.job.intent.dependency().ok_or(DIFFERENT_REQUEST)?;
            self.confirm_existing(self.required_record(id)?, intent, saved)?;
            Some(id)
        } else {
            shares[0].intent.dependency()
        };
        for share in shares {
            let mut intent = share.intent.clone();
            if let Intent::ShareVersion {
                source: ShareSource::Prepared { operation_id, .. },
                ..
            } = &mut intent
            {
                *operation_id = dependency.ok_or(DIFFERENT_REQUEST)?;
            }
            if self.required_record(share.id)?.job.intent != intent {
                return Err(DIFFERENT_REQUEST.into());
            }
        }
        Ok(Some(primary.job))
    }

    fn reusable_preparation(
        &self,
        requested: Option<&(Uuid, Intent, SavedRequest)>,
    ) -> Result<Option<Record>, String> {
        let Some((id, intent, saved)) = requested else {
            return Ok(None);
        };
        let existing = self.read_record(*id)?;
        if let Some(record) = existing {
            if record.job.intent != *intent
                || record.saved_request.as_ref() != Some(saved)
                || !usable_preparation(record.job.phase)
            {
                return Err(DIFFERENT_REQUEST.into());
            }
            return Ok(Some(record));
        }
        // A legacy preparation alone never authorizes sharing. Reuse it only
        // after a new confirmation of the same target and saved selection.
        Ok(self
            .readable_records()?
            .into_iter()
            .filter(|record| {
                record.job.intent == *intent && record.saved_request.as_ref() == Some(saved)
            })
            .filter(|record| usable_preparation(record.job.phase))
            .min_by_key(|record| (record.job.phase != Phase::Complete, record.job.sequence)))
    }

    fn pending_share_record(
        &self,
        id: Uuid,
        intent: Intent,
        sequence: u64,
    ) -> Result<Record, String> {
        Ok(Record {
            format: FORMAT,
            scope: self.scope.clone(),
            job: Job {
                client_operation_id: id,
                intent,
                bound_avatar_target: None,
                receipt: None,
                phase: Phase::Pending,
                attempts: 0,
                next_attempt_at_ms: 0,
                sequence,
                created_at_ms: now_ms()?,
                first_dispatch_at_ms: None,
                dispatch_revision: None,
                retryable: false,
                attention_reason: None,
            },
            input_sha256: None,
            avatar_source_proof: None,
            consecutive_failures: 0,
            lease: None,
            preparation: None,
            checkpoint: None,
            retry_from: None,
            saved_request: None,
            personal_batch_scope: None,
        })
    }

    pub(super) fn recover_share_admission(&self) -> Result<(), String> {
        let path = self.root.join(JOURNAL);
        let Some(bytes) = read_file(&path, MAX_JOURNAL_BYTES)? else {
            return Ok(());
        };
        let records: Vec<Record> = checked_decode(&bytes)?;
        if records.is_empty()
            || records.iter().any(|record| {
                record.scope != self.scope
                    || record.format != FORMAT
                    || record.job.phase != Phase::Pending
                    || !matches!(
                        record.job.intent,
                        Intent::PrepareVersion { .. } | Intent::ShareVersion { .. }
                    )
            })
        {
            return Err(CORRUPT.into());
        }
        // If the journal rename succeeded without its sync, finish that sync
        // before publishing any job. All queue readers take this same lock.
        runtime_env::sync_directory(&self.root)?;
        for record in records {
            match self.read_record(record.job.client_operation_id)? {
                Some(existing)
                    if existing.job.intent == record.job.intent
                        && existing.input_sha256 == record.input_sha256
                        && existing.saved_request == record.saved_request
                        && existing.personal_batch_scope == record.personal_batch_scope =>
                {
                    runtime_env::sync_directory(&self.record_dir(record.job.client_operation_id))?;
                }
                Some(_) => return Err(CORRUPT.into()),
                None => self.write_record(&record)?,
            }
        }
        remove_file(&path)?;
        runtime_env::sync_directory(&self.root)
    }
}

fn usable_preparation(phase: Phase) -> bool {
    matches!(
        phase,
        Phase::Pending | Phase::Verify | Phase::Project | Phase::Complete
    )
}

fn personal_scope(intent: &Intent) -> Option<&PersonalSharePreparation> {
    match intent {
        Intent::PrepareVersion {
            target:
                VersionTarget::LibraryEntry {
                    share_preparation, ..
                },
            ..
        } => share_preparation.as_ref(),
        _ => None,
    }
}

fn scope_matches(intent: &Intent, scope: Option<&PersonalSharePreparation>, primary: bool) -> bool {
    match intent {
        Intent::ShareVersion {
            source: ShareSource::Prepared { previous_share, .. },
            team_id,
            membership_id,
            ..
        } => {
            scope.is_none_or(|scope| {
                !primary || (scope.team_id == *team_id && scope.membership_id == *membership_id)
            }) && scope.and_then(|scope| scope.previous_skill_id)
                == previous_share.as_ref().map(|prior| prior.skill_id)
        }
        _ => scope.is_none(),
    }
}

fn validate_shares(
    shares: &[ShareAdmission],
    requested: Option<&(Uuid, Intent, SavedRequest)>,
) -> Result<(), String> {
    let mut ids = HashSet::new();
    let mut teams = HashSet::new();
    let Intent::ShareVersion { source: first, .. } = &shares[0].intent else {
        return Err(INVALID_SHARE.into());
    };
    if let Some((id, intent, _)) = requested {
        ids.insert(*id);
        if shares[0].intent.dependency() != Some(*id)
            || !matches!(intent, Intent::PrepareVersion { .. })
            || !scope_matches(&shares[0].intent, personal_scope(intent), true)
        {
            return Err(INVALID_SHARE.into());
        }
    } else if shares.len() > 1 && shares[0].intent.dependency().is_some() {
        return Err(INVALID_SHARE.into());
    }
    for share in shares {
        let Intent::ShareVersion {
            source,
            team_id,
            expected_share_revision,
            ..
        } = &share.intent
        else {
            return Err(INVALID_SHARE.into());
        };
        let same_source = match (first, source) {
            (
                ShareSource::Prepared {
                    operation_id: first_id,
                    expected_skill_id: first_skill,
                    ..
                },
                ShareSource::Prepared {
                    operation_id,
                    expected_skill_id,
                    ..
                },
            ) => {
                first_id == operation_id
                    && first_skill == expected_skill_id
                    && (expected_skill_id.is_some() || *expected_share_revision == 0)
            }
            _ => first == source,
        };
        if !same_source || !ids.insert(share.id) || !teams.insert(*team_id) {
            return Err(INVALID_SHARE.into());
        }
    }
    Ok(())
}
