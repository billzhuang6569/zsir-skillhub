use super::*;

// Only local UI listings use this DTO; sync metadata and mutation replies stay unchanged.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiKeyRow {
    #[serde(flatten)]
    row: KeyRow,
    masked_value: Option<String>,
}

pub(crate) fn masked_value(value: &str) -> String {
    let count = value.chars().count();
    if count < 16 {
        return "••••••••••••••••".into();
    }
    let mut preview: String = if count >= 24 {
        value.chars().take(4).collect()
    } else {
        "••••".into()
    };
    preview.push_str("••••••••");
    preview.extend(value.chars().skip(count - 4));
    preview
}

pub fn rows(root: &Path, store: &Store) -> Vec<UiKeyRow> {
    store
        .rows()
        .into_iter()
        .map(|row| {
            let masked_value = if row.value_ready {
                read_value(root, store, &row.metadata.key_id)
                    .ok()
                    .map(|value| masked_value(&value))
            } else {
                None
            };
            UiKeyRow { row, masked_value }
        })
        .collect()
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageReply {
    days: u32,
    usage: Vec<UsageRow>,
    next_cursor: Option<String>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageRow {
    actor: Option<Person>,
    skill: UsageSkill,
    count: u64,
    last_at: Option<String>,
}
#[derive(Deserialize, Serialize)]
#[serde(untagged)]
pub enum UsageSkill {
    Hidden {
        hidden: bool,
    },
    Local {
        #[serde(rename = "localSkill")]
        local_skill: bool,
    },
    Visible {
        id: String,
        name: String,
        #[serde(rename = "versionId")]
        version_id: Option<String>,
    },
}
#[derive(Deserialize, Serialize)]
pub struct LeaveImpact {
    keys: Vec<ImpactKey>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImpactKey {
    key_id: String,
    env_name: String,
    note: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiContext {
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    enabled: bool,
    epoch: u64,
    local: bool,
    instance_id: Option<String>,
    server_label: String,
    migration_error: Option<String>,
    keys: Vec<UiKeyRow>,
    notices: Vec<Notice>,
}

pub async fn unified_key_ui_context(
    space: crate::server_request::SpaceHandle,
) -> Result<UiContext, String> {
    let home = crate::skillhub_dir();
    let session = runtime_env::runtime_session_snapshot_at(&home)?;
    crate::spaces::require_handle(&session, &space)?;
    context_at(&home, &session, space)
}
pub(crate) fn context_at(
    home: &Path,
    session: &RuntimeSession,
    space: crate::server_request::SpaceHandle,
) -> Result<UiContext, String> {
    let _session = runtime_env::acquire_current_session_lease_at(home, session)?
        .ok_or(crate::spaces::STALE)?;
    let root = session.storage_root(home);
    let _keys = runtime_env::acquire_key_lock_at(&root, session.user_id())?;
    let migrated = exists(&root, session.user_id())?;
    let enabled = migrated || !legacy_pending(&root, session.user_id())?;
    let error_path = root
        .join("runtime/key-migration-errors")
        .join(format!("{}.json", session.user_id()));
    let mut migration_errors = Vec::new();
    for (path, prefix) in [
        (
            error_path,
            if migrated {
                "旧钥匙恢复记录（请核对处理结果）"
            } else {
                "旧钥匙迁移尚未完成"
            },
        ),
        (
            guest_migration_error_path(&root, session.user_id()),
            "游客旧钥匙尚未恢复",
        ),
    ] {
        // A completed main cache cannot prove that every later-discovered input was recovered.
        if path.try_exists().map_err(|_| "无法检查迁移状态")? {
            let error: serde_json::Value = runtime_env::read_private_json(&path)?;
            if let Some(reason) = error["reason"].as_str() {
                migration_errors.push(format!("{prefix}：{reason}"));
            }
        }
    }
    let migration_error = (!migration_errors.is_empty()).then(|| migration_errors.join("；"));
    let store = if migrated {
        Some(load(&root, session.user_id())?)
    } else {
        None
    };
    Ok(UiContext {
        space,
        account_user_id: session.user_id().into(),
        enabled,
        epoch: store.as_ref().map(|s| s.epoch).unwrap_or_default(),
        local: matches!(session.deployment(), crate::spaces::Deployment::Local),
        instance_id: store.as_ref().and_then(|s| s.instance_id.clone()),
        server_label: match session.deployment() {
            crate::spaces::Deployment::Official => "一探官方".into(),
            crate::spaces::Deployment::Local => "仅本机".into(),
            crate::spaces::Deployment::Selfhost { origin, .. } => origin.clone(),
        },
        migration_error,
        keys: store
            .as_ref()
            .map(|store| rows(&root, store))
            .unwrap_or_default(),
        notices: store
            .as_ref()
            .map(|s| s.notices.values().cloned().collect())
            .unwrap_or_default(),
    })
}
pub(crate) fn legacy_pending(root: &Path, user: &str) -> Result<bool, String> {
    for path in [
        crate::key_vault::vault_env_path_at(root, user),
        crate::key_vault::vault_dir_at(root, user).join("vault.meta.json"),
        runtime_env::policy_path_at(root, user),
        directory(root, user).join("migration.json"),
        directory(root, user).join("staging.json"),
    ] {
        match fs::symlink_metadata(path) {
            Ok(_) => return Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err("无法检查旧钥匙资料".into()),
        }
    }
    let envs = root.join("envs").join(user);
    match fs::symlink_metadata(&envs) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_dir() => {
            return Err("旧钥匙目录不安全".into())
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(_) => return Err("无法检查旧钥匙目录".into()),
    }
    for entry in fs::read_dir(envs).map_err(|_| "无法读取旧钥匙目录")? {
        if entry
            .map_err(|_| "无法读取旧钥匙目录")?
            .file_name()
            .to_string_lossy()
            .ends_with(".env")
        {
            return Ok(true);
        }
    }
    Ok(false)
}

pub async fn unified_key_usage(
    space: crate::server_request::SpaceHandle,
    account_user_id: String,
    key_id: String,
    days: u32,
    cursor: Option<String>,
) -> Result<UsageReply, String> {
    if !(1..=90).contains(&days) || cursor.as_ref().is_some_and(|s| s.len() > 2048) {
        return Err("使用记录范围无效".into());
    }
    let mut ctx = Context::open(&space, &account_user_id).await?;
    owned(&ctx.store, &key_id)?;
    let api = ctx.api().await?;
    let mut query = vec![("days", days.to_string())];
    if let Some(cursor) = cursor {
        query.push(("cursor", cursor));
    }
    let mut url = api.url(&format!("/api/keys/{key_id}/usage"))?;
    url.query_pairs_mut().extend_pairs(query);
    let result = response(api.client.get(url).bearer_auth(ctx.token()?)).await?;
    ctx.locked(|_, store| {
        owned(store, &key_id)?;
        Ok(())
    })?;
    Ok(result)
}

pub async fn unified_key_leave_impact(
    space: crate::server_request::SpaceHandle,
    team_id: String,
) -> Result<LeaveImpact, String> {
    validate_id(&team_id)?;
    let home = crate::skillhub_dir();
    let session = runtime_env::runtime_session_snapshot_at(&home)?;
    crate::spaces::require_handle(&session, &space)?;
    let api = RuntimeApi::for_session(&session).await?;
    let mut url = api.url("/api/keys/leave-impact")?;
    url.query_pairs_mut().append_pair("teamId", &team_id);
    let result = response(
        api.client
            .get(url)
            .bearer_auth(session.auth_token().ok_or("请先登录")?),
    )
    .await?;
    let _lease = runtime_env::acquire_current_session_lease_at(&home, &session)?
        .ok_or(crate::spaces::STALE)?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn masked_preview_fifteen_characters() {
        assert_eq!(masked_value("short"), "••••••••••••••••");
        assert_eq!(masked_value("123456789012345"), "••••••••••••••••");
    }
    #[test]
    fn masked_preview_sixteen_characters() {
        assert_eq!(masked_value("1234567890123456"), "••••••••••••3456");
    }
    #[test]
    fn masked_preview_twenty_three_characters() {
        assert_eq!(masked_value("12345678901234567890123"), "••••••••••••0123");
    }
    #[test]
    fn masked_preview_twenty_four_characters() {
        assert_eq!(masked_value("123456789012345678901234"), "1234••••••••1234");
    }
    #[test]
    fn masked_preview_long_value() {
        assert_eq!(
            masked_value("first-a-much-longer-middle-last"),
            "firs••••••••last"
        );
    }
    #[test]
    fn masked_preview_counts_unicode_characters() {
        for count in [15, 16, 23, 24, 30] {
            let value = format!("{}🔑甲乙丙", "字".repeat(count - 4));
            let preview = masked_value(&value);
            assert_eq!(preview.chars().count(), 16);
            assert_eq!(
                preview,
                if count < 16 {
                    "••••••••••••••••"
                } else if count < 24 {
                    "••••••••••••🔑甲乙丙"
                } else {
                    "字字字字••••••••🔑甲乙丙"
                }
            );
        }
    }
    #[test]
    fn local_listing_masks_decrypted_values_and_never_changes_sync_metadata() {
        let root =
            std::env::temp_dir().join(format!("skillhub-ui-preview-{}", uuid::Uuid::new_v4()));
        let user = "11111111-1111-4111-8111-111111111111";
        let mut initial = Store::new("official", user);
        initial.migrated = true;
        commit(&root, &mut initial).unwrap();
        add_test_key(&root, user, "API_KEY", "fake-middle-secret-tail");
        let mut store = load(&root, user).unwrap();
        let id = store.records.keys().next().unwrap().clone();
        let before = fs::read(store_path(&root, user)).unwrap();
        let listing = rows(&root, &store);
        assert_eq!(listing[0].masked_value.as_deref(), Some("••••••••••••tail"));
        let encoded = serde_json::to_string(&listing).unwrap();
        assert!(!encoded.contains("middle-secret"));
        assert!(!serde_json::to_string(&store.rows())
            .unwrap()
            .contains("maskedValue"));
        assert!(!serde_json::to_string(&store)
            .unwrap()
            .contains("maskedValue"));
        assert_eq!(fs::read(store_path(&root, user)).unwrap(), before);
        let record = store.records.get_mut(&id).unwrap();
        record.pending = Some(record.metadata.clone());
        assert!(rows(&root, &store)[0].masked_value.is_none());
        let record = store.records.get_mut(&id).unwrap();
        record.pending = None;
        record.blob = None;
        assert!(rows(&root, &store)[0].masked_value.is_none());
        store.records.get_mut(&id).unwrap().blob = Some(format!("{}.json", uuid::Uuid::new_v4()));
        assert!(rows(&root, &store)[0].masked_value.is_none());
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn login_with_later_owned_top_level_values_keeps_its_recovery_warning_visible() {
        let home = std::env::temp_dir().join(format!("skillhub-ui-owned-{}", uuid::Uuid::new_v4()));
        let user = "11111111-1111-4111-8111-111111111111";
        let old = RuntimeSession::migration_identity(crate::spaces::Deployment::Official, user);
        runtime_env::write_private_json(&home.join("runtime/session.json"), &old).unwrap();
        let mut store = Store::new(old.space_id(), user);
        store.migrated = true;
        commit(&home, &mut store).unwrap();
        runtime_env::write_private_json(&home.join("skills/late/.skillhub.json"), &serde_json::json!({"version":"1","skillhub":{"id":"late","isOwn":true,"serverOwnerId":user}})).unwrap();
        let legacy = home.join("envs/late.env");
        crate::commands::write_private_file(&legacy, "API_KEY=fake-late-owned\n").unwrap();
        runtime_env::replace_session_at(
            &home,
            &crate::workspace::WorkspacePaths::legacy_skills(&home),
            Some(&old),
            Some(("fake.token", user)),
        )
        .unwrap();
        let session = runtime_env::runtime_session_snapshot_at(&home).unwrap();
        assert_eq!(session.user_id(), user);
        let handle = crate::server_request::SpaceHandle {
            space_id: session.space_id().into(),
            generation: session.generation(),
        };
        let before = fs::read(store_path(&home, user)).unwrap();
        let result = context_at(&home, &session, handle).unwrap();
        assert!(result.enabled);
        assert!(
            result.migration_error.is_none(),
            "login does not migrate unscoped legacy values"
        );
        assert_eq!(
            fs::read_to_string(&legacy).unwrap(),
            "API_KEY=fake-late-owned\n"
        );
        assert_eq!(fs::read(store_path(&home, user)).unwrap(), before);
        fs::remove_dir_all(home).unwrap();
    }
    #[test]
    fn guest_recovery_warning_survives_empty_and_already_migrated_target_accounts() {
        let home = std::env::temp_dir().join(format!("skillhub-ui-guest-{}", uuid::Uuid::new_v4()));
        let user = "11111111-1111-4111-8111-111111111111";
        let guest = "22222222-2222-4222-8222-222222222222";
        let session = RuntimeSession::migration_identity(crate::spaces::Deployment::Official, user);
        runtime_env::write_private_json(&home.join("runtime/session.json"), &session).unwrap();
        record_guest_migration_error(&home, user, guest, "fake recovery required").unwrap();
        let guest_file = crate::key_vault::vault_env_path_at(&home, guest);
        crate::commands::write_private_file(&guest_file, "API_KEY=fake-guest\n").unwrap();
        let handle = crate::server_request::SpaceHandle {
            space_id: session.space_id().into(),
            generation: session.generation(),
        };
        let fresh = context_at(&home, &session, handle.clone()).unwrap();
        assert!(fresh.enabled);
        assert!(fresh
            .migration_error
            .unwrap()
            .contains("游客旧钥匙尚未恢复"));
        assert!(!store_path(&home, user).exists());
        let mut store = Store::new(session.space_id(), user);
        store.migrated = true;
        commit(&home, &mut store).unwrap();
        let before = fs::read(store_path(&home, user)).unwrap();
        let migrated = context_at(&home, &session, handle).unwrap();
        assert!(migrated.enabled);
        assert!(migrated
            .migration_error
            .unwrap()
            .contains("fake recovery required"));
        assert_eq!(fs::read(store_path(&home, user)).unwrap(), before);
        assert_eq!(
            fs::read_to_string(guest_file).unwrap(),
            "API_KEY=fake-guest\n"
        );
        fs::remove_dir_all(home).unwrap();
    }
    #[test]
    fn context_is_readonly_for_fresh_legacy_and_failed_migration_accounts() {
        let home =
            std::env::temp_dir().join(format!("skillhub-ui-readonly-{}", uuid::Uuid::new_v4()));
        let user = "11111111-1111-4111-8111-111111111111";
        let session = RuntimeSession::migration_identity(crate::spaces::Deployment::Official, user);
        runtime_env::write_private_json(&home.join("runtime/session.json"), &session).unwrap();
        let handle = crate::server_request::SpaceHandle {
            space_id: session.space_id().into(),
            generation: session.generation(),
        };
        let fresh = context_at(&home, &session, handle.clone()).unwrap();
        assert!(fresh.enabled);
        assert_eq!(fresh.server_label, "一探官方");
        assert!(!store_path(&home, user).exists());
        let vault = crate::key_vault::vault_env_path_at(&home, user);
        crate::commands::write_private_file(&vault, "API_KEY=fake-legacy\n").unwrap();
        record_migration_error(&home, user, "test migration interrupted").unwrap();
        for _ in 0..2 {
            let legacy = context_at(&home, &session, handle.clone()).unwrap();
            assert!(!legacy.enabled);
            assert_eq!(
                legacy.migration_error.as_deref(),
                Some("旧钥匙迁移尚未完成：test migration interrupted")
            );
            assert_eq!(fs::read_to_string(&vault).unwrap(), "API_KEY=fake-legacy\n");
            assert!(!store_path(&home, user).exists());
            assert!(!home.join("env-import-backups").exists());
        }
        fs::remove_dir_all(home).unwrap();
    }
    #[test]
    fn metadata_responses_strip_unknown_fields_and_private_skill_identity() {
        let reply: UsageReply = serde_json::from_value(serde_json::json!({"days":30,"usage":[{"actor":{"id":"user","displayName":"user","value":"fake-secret"},"skill":{"hidden":true,"id":"private","name":"private"},"count":1,"lastAt":null,"value":"fake-secret"}],"nextCursor":null,"value":"fake-secret"})).unwrap();
        let encoded = serde_json::to_string(&reply).unwrap();
        assert!(!encoded.contains("fake-secret"));
        assert!(!encoded.contains("private"));
        let impact: LeaveImpact = serde_json::from_value(serde_json::json!({"keys":[{"keyId":"id","envName":"API_KEY","note":"note","value":"fake-secret"}]})).unwrap();
        assert!(!serde_json::to_string(&impact)
            .unwrap()
            .contains("fake-secret"));
    }
}
