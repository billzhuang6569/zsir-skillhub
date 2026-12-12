//! Metadata-only CLI review snapshots. Confirmation lives in the terminal adapter.
use super::*;
use key_resolver::{Resolution, SkillContext};
use sha2::{Digest as _, Sha256};

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Permission {
    session: String,
    mode: String,
    expires_at: Option<u64>,
}
impl Permission {
    pub(crate) fn permits(&self, session: Option<&str>) -> bool {
        session == Some(self.session.as_str())
            && matches!(self.mode.as_str(), "once" | "always")
            && self
                .expires_at
                .is_none_or(|at| at > crate::key_vault::now_ms())
    }
    pub(crate) fn consume(&mut self) {
        if self.mode == "once" {
            self.mode = "consumed".into();
        }
    }
    pub(crate) fn invalidate_key(&mut self) {
        self.mode = "key_changed".into();
    }
    pub(crate) fn revoke(&mut self) {
        self.mode = "revoke".into();
    }
}

// Token is hashed in memory and never serialized into the metadata ledger.
pub(crate) fn session_binding(session: &RuntimeSession) -> String {
    let mut hash = Sha256::new();
    for field in [
        crate::official_channel::CHANNEL,
        session.space_id(),
        session.user_id(),
        &session.generation().to_string(),
        session.auth_token().unwrap_or(""),
    ] {
        hash.update((field.len() as u64).to_be_bytes());
        hash.update(field.as_bytes());
    }
    format!("{:x}", hash.finalize())
}

pub(crate) struct Review {
    ctx: Context,
    managed: PathBuf,
    skill: SkillContext,
    content: String,
    pub rows: Vec<Resolution>,
}
impl Review {
    pub(crate) async fn capture(
        home: &Path,
        managed: &Path,
        session: &RuntimeSession,
        local: &str,
    ) -> Result<Self, String> {
        // Runs migration and discovery using existing local/old-server degradation.
        let ctx = Context::capture_async(home, session).await?;
        let profile_before = runtime_env::read_profile_at(managed, local)?;
        let identity_before =
            SkillContext::new(&profile_before, local, session.user_id())?.identity;
        let content_before = crate::env_declaration::read(&managed.join(local))?.content_sha256;
        let rows = key_resolver::status_at(home, managed, session, local).await?;
        let ctx = Context::capture_async(home, &ctx.session).await?;
        let profile = runtime_env::read_profile_at(managed, local)?;
        crate::spaces::require_profile(&profile, session)?;
        let declaration = crate::env_declaration::read(&managed.join(local))?;
        declaration.require_valid()?;
        crate::env_declaration::require_source(&managed.join(local), &profile)?;
        let mut skill = SkillContext::new(&profile, local, session.user_id())?;
        if skill.identity != identity_before || declaration.content_sha256 != content_before {
            return Err("ENV_CONTENT_CHANGED".into());
        }
        skill.session_binding = Some(session_binding(session));
        Ok(Self {
            ctx,
            managed: managed.into(),
            skill,
            content: declaration.content_sha256,
            rows,
        })
    }
    pub(crate) fn metadata(&self, env: &str) -> Result<serde_json::Value, String> {
        let row = self
            .rows
            .iter()
            .find(|r| r.env_name == env)
            .ok_or("ENV_UNDECLARED")?;
        let choices = row.available_candidates.iter().map(|c| {
            let metadata = self.ctx.store.records.get(&c.key_id).map(|r| &r.metadata);
            serde_json::json!({"keyId":c.key_id,"source":c.source,"teamId":c.team_id,"teamName":c.team_name,"providerName":c.provider_name,"note":metadata.map(|m| &m.note),"sources":metadata.map(|m| &m.sources),"scope":{"spaceId":self.ctx.session.space_id(),"localSkillId":self.skill.local_id,"envName":env},"valueReady":c.value_ready})
        }).collect::<Vec<_>>();
        let permissions = self.ctx.store.human_permissions.get(&self.skill.identity).into_iter().flatten().map(|(id,p)| {
            serde_json::json!({"keyId":id,"mode":p.mode,"active":p.permits(self.skill.session_binding.as_deref()),"expiresAt":p.expires_at})
        }).collect::<Vec<_>>();
        Ok(
            serde_json::json!({"localSkillId":self.skill.local_id,"key":env,"selectedKeyId":row.selected_key_id,"state":row.state,"reasonCode":row.reason_code,"causeCode":row.cause_code,"nextAction":row.next_action,"candidates":choices,"permissions":permissions,"valuesExposed":false}),
        )
    }
    pub(crate) fn check_candidate(&self, env: &str, id: &str) -> Result<(), String> {
        if !self
            .rows
            .iter()
            .any(|r| r.env_name == env && r.available_candidates.iter().any(|c| c.key_id == id))
        {
            return Err("KEY_SELECTION_INVALID".into());
        }
        if !id.starts_with("legacy-team:")
            && self
                .ctx
                .store
                .records
                .get(id)
                .is_none_or(|r| r.metadata.env_name != env)
        {
            return Err("KEY_SELECTION_INVALID".into());
        }
        Ok(())
    }
    pub(crate) fn apply(mut self, env: &str, id: &str, mode: &str) -> Result<(), String> {
        if mode != "revoke" {
            self.check_candidate(env, id)?;
        }
        let skill = &self.skill;
        let session = self.ctx.session.clone();
        self.ctx.locked(|root, store| {
            let profile = runtime_env::read_profile_at(&self.managed, &skill.local_id)?;
            crate::spaces::require_profile(&profile, &session)?;
            if SkillContext::new(&profile, &skill.local_id, &store.user_id)?.identity
                != skill.identity
                || crate::env_declaration::read(&self.managed.join(&skill.local_id))?.content_sha256
                    != self.content
            {
                return Err("ENV_CONTENT_CHANGED".into());
            }
            if mode == "select" {
                key_resolver::persist_selection(store, skill, env, id);
            } else {
                if mode != "revoke" {
                    key_resolver::persist_selection(store, skill, env, id);
                }
                // Older writers may discard unknown fields. Mirror a denial in
                // their existing format so losing this session-bound record can
                // never widen it into owner auto-allow or a former persistent grant.
                store
                    .blocked
                    .entry(id.into())
                    .or_default()
                    .insert(skill.identity.clone());
                if let Some(old) = key_resolver::legacy_scope(store, skill).map(str::to_string) {
                    store.blocked.entry(id.into()).or_default().insert(old);
                }
                // Keep a denial/consumed record so owner auto-allow cannot widen an explicit CLI decision.
                store
                    .human_permissions
                    .entry(skill.identity.clone())
                    .or_default()
                    .insert(
                        id.into(),
                        Permission {
                            session: skill.session_binding.clone().ok_or(crate::spaces::STALE)?,
                            mode: mode.into(),
                            expires_at: (mode == "once")
                                .then(|| crate::key_vault::now_ms() + 10 * 60 * 1000),
                        },
                    );
            }
            commit(root, store)
        })
    }
}

pub(crate) struct Update {
    ctx: Context,
    managed: PathBuf,
    local: String,
    identity: String,
    content: String,
    pub metadata: KeyMetadata,
}
impl Update {
    pub(crate) async fn capture(
        space: &crate::server_request::SpaceHandle,
        user: &str,
        id: &str,
        local: &str,
        env: &str,
    ) -> Result<Self, String> {
        let ctx = Context::open(space, user).await?;
        let metadata = owned(&ctx.store, id)?.metadata;
        if metadata.env_name != env {
            return Err("KEY_SELECTION_INVALID".into());
        }
        let managed = crate::skills_dir();
        let profile = runtime_env::read_profile_at(&managed, local)?;
        crate::spaces::require_profile(&profile, &ctx.session)?;
        let declaration = crate::env_declaration::read(&managed.join(local))?;
        declaration.require_valid()?;
        crate::env_declaration::require_source(&managed.join(local), &profile)?;
        if !declaration.entries.iter().any(|d| d.key == env) {
            return Err("ENV_UNDECLARED".into());
        }
        Ok(Self {
            identity: SkillContext::new(&profile, local, user)?.identity,
            ctx,
            managed,
            local: local.into(),
            content: declaration.content_sha256,
            metadata,
        })
    }
    pub(crate) async fn apply(
        mut self,
        note: Option<String>,
        value: Zeroizing<String>,
    ) -> Result<String, String> {
        let session = self.ctx.session.clone();
        self.ctx.locked(|_, store| {
            let profile = runtime_env::read_profile_at(&self.managed, &self.local)?;
            crate::spaces::require_profile(&profile, &session)?;
            if SkillContext::new(&profile, &self.local, &store.user_id)?.identity != self.identity
                || crate::env_declaration::read(&self.managed.join(&self.local))?.content_sha256
                    != self.content
            {
                return Err("ENV_CONTENT_CHANGED".into());
            }
            Ok(())
        })?;
        let id = self.metadata.key_id;
        // No retry: approval is bound to the reviewed revision and sharing metadata.
        update_in_context(
            &mut self.ctx,
            &id,
            self.metadata.revision,
            None,
            note,
            Some(value),
        )
        .await?;
        Ok(id)
    }
}
