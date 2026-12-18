use super::{AttentionReason, AvatarDraftBinding, AvatarTarget, Outbox, Phase, Record};
use uuid::Uuid;

impl Outbox {
    pub(crate) fn reject_avatar_draft(
        &self,
        id: Uuid,
        binding: &AvatarDraftBinding,
    ) -> Result<bool, String> {
        self.locked(|| {
            let mut record = self.required_record(id)?;
            if record.job.attention_reason != Some(AttentionReason::AvatarBindingRequired) {
                return Ok(false);
            }
            let Some(profile) = self.avatar_draft_profile(&record) else {
                return Ok(false);
            };
            if self.current_avatar_binding(&record, &profile)?.as_ref() != Some(binding) {
                return Ok(false);
            }
            record.job.attention_reason = Some(AttentionReason::InputUnavailable);
            self.write_record(&record)?;
            Ok(true)
        })
    }
    pub fn ensure_avatar_identity(
        &self,
        skill_id: &str,
        expected: Option<Uuid>,
    ) -> Result<Uuid, String> {
        crate::avatar_draft::ensure(&self.home, &self.session, skill_id, expected)
    }

    pub(crate) fn avatar_draft_binding(
        &self,
        id: Uuid,
    ) -> Result<Option<AvatarDraftBinding>, String> {
        self.locked(|| {
            let mut record = self.required_record(id)?;
            if record.job.attention_reason != Some(AttentionReason::AvatarBindingRequired) {
                return Ok(None);
            }
            if self.cancel_superseded_avatar(&mut record, None)? {
                return Ok(None);
            }
            let Some(_source) = self.draft_source_lock(&record)? else {
                return Ok(None);
            };
            let Some(profile) = self.avatar_draft_profile(&record) else {
                record.job.attention_reason = Some(AttentionReason::InputUnavailable);
                self.write_record(&record)?;
                return Ok(None);
            };
            self.current_avatar_binding(&record, &profile)
        })
    }

    pub(super) fn draft_source_lock(
        &self,
        record: &Record,
    ) -> Result<Option<crate::skill_lock::SkillDirLock>, String> {
        let Some((AvatarTarget::Local { skill_id, .. }, _)) = record.job.intent.avatar() else {
            return Ok(None);
        };
        crate::skill_lock::try_lock_skill_dir_at(&self.session.storage_root(&self.home), skill_id)
    }

    pub(super) fn avatar_draft_profile(&self, record: &Record) -> Option<crate::SkillHubProfile> {
        let (
            AvatarTarget::Local {
                skill_id,
                avatar_local_id,
            },
            _,
        ) = record.job.intent.avatar()?
        else {
            return None;
        };
        let (proof, profile) = crate::avatar_draft::proof(
            &self.home,
            &self.session,
            skill_id,
            *avatar_local_id,
            false,
        )
        .ok()?;
        (record.avatar_source_proof.as_ref() == Some(&proof)).then_some(profile)
    }

    pub(super) fn current_avatar_binding(
        &self,
        record: &Record,
        profile: &crate::SkillHubProfile,
    ) -> Result<Option<AvatarDraftBinding>, String> {
        let Some((AvatarTarget::Local { skill_id, .. }, _)) = record.job.intent.avatar() else {
            return Ok(None);
        };
        if let Some(entry_id) = &profile.library_entry_id {
            if profile.library_account_id.as_deref() != Some(self.session.user_id()) {
                return Ok(None);
            }
            let index = crate::library_sync::index::load_index(
                &self.session.storage_root(&self.home),
                self.session.user_id(),
            )?;
            let Some(entry) = index.entries.get(entry_id).filter(|entry| {
                entry.skill_id.as_ref() == Some(skill_id)
                    && !index.operations.contains_key(entry_id)
            }) else {
                return Ok(None);
            };
            let Ok(id) = Uuid::parse_str(entry_id) else {
                return Ok(None);
            };
            return Ok(Some(AvatarDraftBinding::Entry {
                id,
                index_revision: entry.revision,
            }));
        }
        Ok((profile.is_own == Some(true)
            && profile.server_owner_id.as_deref() == Some(self.session.user_id()))
        .then(|| {
            profile
                .server_id
                .as_deref()
                .and_then(|id| Uuid::parse_str(id).ok())
        })
        .flatten()
        .map(AvatarDraftBinding::Author))
    }

    fn cancel_superseded_avatar(
        &self,
        record: &mut Record,
        bound: Option<&AvatarTarget>,
    ) -> Result<bool, String> {
        let Some((source, _)) = record.job.intent.avatar() else {
            return Ok(false);
        };
        let newer = self.readable_records()?.iter().any(|peer| {
            peer.job.sequence > record.job.sequence
                && peer.job.phase != Phase::Cancelled
                && peer.job.intent.avatar().is_some_and(|(candidate, _)| {
                    source.same_asset(candidate)
                        || bound.is_some_and(|target| {
                            target.same_asset(
                                peer.job.bound_avatar_target.as_ref().unwrap_or(candidate),
                            )
                        })
                })
        });
        if newer {
            record.job.phase = Phase::Cancelled;
            record.job.attention_reason = None;
            self.write_record(record)?;
        }
        Ok(newer)
    }

    pub(crate) fn bind_avatar_draft(
        &self,
        id: Uuid,
        binding: &AvatarDraftBinding,
        target: AvatarTarget,
        revision: u64,
    ) -> Result<bool, String> {
        self.locked(|| {
            let mut record = self.required_record(id)?;
            if !binding.matches(&target)
                || record.job.phase != Phase::NeedsAttention
                || record.job.attention_reason != Some(AttentionReason::AvatarBindingRequired)
                || record.job.first_dispatch_at_ms.is_some()
            {
                return Ok(false);
            }
            if self.cancel_superseded_avatar(&mut record, Some(&target))? {
                return Ok(true);
            }
            let Some(_source) = self.draft_source_lock(&record)? else {
                return Ok(false);
            };
            let Some(profile) = self.avatar_draft_profile(&record) else {
                return Ok(false);
            };
            if self.current_avatar_binding(&record, &profile)?.as_ref() != Some(binding) {
                return Ok(false);
            }
            record.job.bound_avatar_target = Some(target);
            // Only the untouched server selection is a safe automatic baseline.
            // A newer revision must be explicitly reviewed through the existing UI.
            if revision == 0 {
                record.job.dispatch_revision = Some(0);
                record.job.phase = Phase::Pending;
                record.job.attention_reason = None;
            } else {
                record.job.attention_reason = Some(AttentionReason::SelectionRevisionRequired);
            }
            self.write_record(&record)?;
            Ok(true)
        })
    }
}
