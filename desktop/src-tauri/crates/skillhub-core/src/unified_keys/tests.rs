use super::*;
use crate::key_vault;
use std::sync::Mutex;
pub(crate) const USER: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
pub(crate) const OTHER: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
pub(crate) const A: &str = "11111111-1111-4111-8111-111111111111";
pub(crate) const B: &str = "22222222-2222-4222-8222-222222222222";

pub(crate) struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("skillhub-unified-{}", uuid::Uuid::new_v4()));
        runtime_env::ensure_private_directory(&root).unwrap();
        Self(root)
    }
    fn session(&self) -> RuntimeSession {
        serde_json::from_value(serde_json::json!({"version": 2, "userId": USER, "authToken": null, "state": "stable", "generation": 0})).unwrap()
    }
    fn migrate(&self) -> Result<(), String> {
        migrate(
            &self.0,
            &self.0.join("envs"),
            &self.0.join("skills"),
            &self.session(),
        )
    }
    fn skill(&self, skill: &str, declared: &str) {
        let root = self.0.join("skills").join(skill);
        fs::create_dir_all(&root).unwrap();
        fs::write(
            root.join(".skillhub.json"),
            serde_json::to_vec(&serde_json::json!({"version":"1", "skillhub": {"id": skill, "scope":{"spaceId":"official", "runtimeUserId":USER}}}))
                .unwrap(),
        )
        .unwrap();
        fs::write(
            root.join("SKILL.md"),
            format!("---\nmetadata:\n  skillhub:\n    env:\n{declared}\n---\n# fixture\n"),
        )
        .unwrap();
    }
    fn override_value(&self, skill: &str, value: &str) -> PathBuf {
        let path = self.0.join("envs").join(USER).join(format!("{skill}.env"));
        runtime_env::ensure_private_directory(path.parent().unwrap()).unwrap();
        crate::commands::write_private_file(&path, &format!("FAL_KEY={value}\n")).unwrap();
        path
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
pub(crate) fn meta(id: &str) -> KeyMetadata {
    KeyMetadata {
        key_id: id.into(),
        env_name: "FAL_KEY".into(),
        note: String::new(),
        revision: 1,
        owner: Person {
            id: USER.into(),
            display_name: "fake".into(),
        },
        is_owner: true,
        sources: vec![Source::Owner],
        grants: Vec::new(),
        status: None,
    }
}
pub(crate) fn store() -> Store {
    let mut s = Store::new("official", USER);
    s.migrated = true;
    s.instance_id = Some(A.into());
    s
}
pub(crate) fn snapshot(keys: Vec<KeyMetadata>) -> Snapshot {
    Snapshot {
        complete: true,
        snapshot_at: "2026-10-31T12:00:00.000Z".into(),
        instance_id: A.into(),
        user_id: USER.into(),
        keys,
        notices: Vec::new(),
    }
}

#[derive(Default)]
pub(crate) struct FakeService {
    failure: Option<&'static str>,
    posts: Mutex<Vec<String>>,
    created: Mutex<Option<KeyMetadata>>,
    acked: Mutex<Vec<String>>,
    patches: Mutex<Vec<(String, u64)>>,
    lose_first_create: std::sync::atomic::AtomicBool,
}
impl SyncService for FakeService {
    async fn health(&self) -> Result<Health, String> {
        if self.failure == Some("timeout") {
            return Err("KEY_NETWORK_ERROR: timeout".into());
        }
        Ok(Health {
            capabilities: if self.failure == Some("capability") {
                Vec::new()
            } else {
                vec![CAPABILITY.into()]
            },
            instance: Some(crate::spaces::InstanceIdentity {
                id: A.into(),
                public_key: "fake-public".into(),
            }),
        })
    }
    async fn snapshot(&self) -> Result<Snapshot, String> {
        if self.failure == Some("401") {
            return Err("401 UNAUTHORIZED".into());
        }
        if self.failure == Some("404") {
            return Err("404 KEY_SERVICE_UNAVAILABLE".into());
        }
        let mut snap = snapshot(self.created.lock().unwrap().clone().into_iter().collect());
        if self.failure == Some("instance") {
            snap.instance_id = B.into();
        }
        if self.failure != Some("no-notices") {
            snap.notices.push(Notice {
                id: B.into(),
                key_id: A.into(),
                env_name: "FAL_KEY".into(),
                note: String::new(),
                reason: "revoked".into(),
                created_at: "2026-10-31T12:00:00.000Z".into(),
            });
        }
        Ok(snap)
    }
    async fn values(&self, keys: &[KeyMetadata]) -> Result<Values, String> {
        Ok(Values {
            values: keys
                .iter()
                .map(|m| ValueResult::Ok {
                    key_id: m.key_id.clone(),
                    revision: m.revision,
                    value: "fake-downloaded".into(),
                })
                .collect(),
        })
    }
    async fn create(&self, plan: &CreatePlan) -> Result<KeyMetadata, String> {
        self.posts.lock().unwrap().push(plan.operation_id.clone());
        match self.failure {
            Some("deleted") => return Err("404 KEY_DELETED".into()),
            Some("operation-conflict") => return Err("409 KEY_OPERATION_CONFLICT".into()),
            _ => {}
        }
        let mut metadata = plan.metadata.clone();
        metadata.key_id = A.into();
        *self.created.lock().unwrap() = Some(metadata.clone());
        if self
            .lose_first_create
            .swap(false, std::sync::atomic::Ordering::SeqCst)
        {
            return Err("KEY_NETWORK_ERROR: response lost".into());
        }
        Ok(metadata)
    }
    async fn list(&self) -> Result<Vec<KeyMetadata>, String> {
        Ok(self.created.lock().unwrap().clone().into_iter().collect())
    }
    async fn update(&self, metadata: &KeyMetadata, _value: &str) -> Result<KeyMetadata, String> {
        self.patches
            .lock()
            .unwrap()
            .push((metadata.key_id.clone(), metadata.revision));
        let mut updated = metadata.clone();
        updated.revision += 1;
        *self.created.lock().unwrap() = Some(updated.clone());
        Ok(updated)
    }
    async fn grant(&self, id: &str, team: &str) -> Result<KeyMetadata, String> {
        let mut current = self.created.lock().unwrap();
        let metadata = current.as_mut().ok_or("not created")?;
        assert_eq!(metadata.key_id, id);
        if !metadata
            .grants
            .iter()
            .any(|g| g.team.as_ref().is_some_and(|t| t.id == team))
        {
            metadata.grants.push(Grant {
                id: B.into(),
                user: None,
                team: Some(Team {
                    id: team.into(),
                    name: "fake team".into(),
                }),
            });
        }
        Ok(metadata.clone())
    }
    async fn ack(&self, ids: &[String]) -> Result<(), String> {
        self.acked.lock().unwrap().extend_from_slice(ids);
        Ok(())
    }
}
pub(crate) fn context(f: &Fixture) -> Context {
    runtime_env::write_private_json(&f.0.join("runtime/session.json"), &f.session()).unwrap();
    Context::capture(&f.0, f.session()).unwrap()
}

#[tokio::test]
pub(crate) async fn repeated_team_share_updates_one_owned_object_and_lost_create_reuses_operation()
{
    let f = Fixture::new();
    let mut ctx = context(&f);
    ctx.store.instance_id = Some(A.into());
    let service = FakeService {
        lose_first_create: std::sync::atomic::AtomicBool::new(true),
        ..Default::default()
    };
    assert!(write_team(&mut ctx, &service, B, "FAL_KEY", "fake-first")
        .await
        .is_err());
    assert_eq!(ctx.store.records.len(), 1);
    write_team(&mut ctx, &service, B, "FAL_KEY", "fake-first")
        .await
        .unwrap();
    let posts = service.posts.lock().unwrap().clone();
    assert_eq!(posts.len(), 2);
    assert_eq!(posts[0], posts[1]);
    write_team(&mut ctx, &service, B, "FAL_KEY", "fake-rotated")
        .await
        .unwrap();
    assert_eq!(service.posts.lock().unwrap().len(), 2);
    assert_eq!(service.patches.lock().unwrap().as_slice(), &[(A.into(), 1)]);
    assert_eq!(ctx.store.records.len(), 1);
    assert_eq!(
        read_value(&f.0, &ctx.store, A).unwrap().as_str(),
        "fake-rotated"
    );
}

#[tokio::test]
pub(crate) async fn received_create_identity_recovers_after_another_device_rotates_without_posting_again(
) {
    let f = Fixture::new();
    let mut ctx = context(&f);
    ctx.store.instance_id = Some(A.into());
    let id = ctx
        .locked(|root, store| {
            let id = compat::add(root, store, "FAL_KEY", "legacy", "fake-old", Some("own"))?;
            commit(root, store)?;
            Ok(id)
        })
        .unwrap();
    queue_uploads(&mut ctx, A, std::slice::from_ref(&id)).unwrap();
    let mut service = FakeService::default();
    FAIL_UPLOAD_POST.with(|f| f.set(true));
    assert!(resume_uploads(&mut ctx, &service).await.is_err());
    service.created.lock().unwrap().as_mut().unwrap().revision = 2;
    service.failure = Some("operation-conflict");
    let mut restarted = Context::capture(&f.0, f.session()).unwrap();
    sync_with(&mut restarted, &service).await.unwrap();
    assert_eq!(service.posts.lock().unwrap().len(), 1);
    assert_eq!(restarted.store.records.len(), 1);
    assert_eq!(restarted.store.selections["own"]["FAL_KEY"].key_id, A);
    assert_eq!(
        read_value(&f.0, &restarted.store, A).unwrap().as_str(),
        "fake-downloaded"
    );
}

#[tokio::test]
pub(crate) async fn failed_or_wrong_instance_uploads_park_but_do_not_block_authorized_revocations()
{
    for failure in ["deleted", "operation-conflict", "old-instance"] {
        let f = Fixture::new();
        let mut ctx = context(&f);
        ctx.locked(|root, store| {
            store.instance_id = Some(A.into());
            put_value(root, store, meta(A), SyncState::Synced, "fake-revoked")?;
            put_value(
                root,
                store,
                meta(B),
                SyncState::PendingUpload,
                "fake-pending",
            )?;
            commit(root, store)
        })
        .unwrap();
        queue_uploads(&mut ctx, A, &[B.into()]).unwrap();
        if failure == "old-instance" {
            ctx.locked(|root, store| {
                store.uploads.get_mut(B).unwrap().instance_id = OTHER.into();
                commit(root, store)
            })
            .unwrap();
        }
        let service = FakeService {
            failure: Some(failure),
            ..Default::default()
        };
        sync_with(&mut ctx, &service).await.unwrap();
        assert!(!ctx.store.records.contains_key(A));
        assert!(ctx.store.records.contains_key(B));
        assert!(ctx.store.uploads[B].parked_reason.is_some());
        assert!(ctx.store.rows()[0].upload_error.is_some());
        let posts = service.posts.lock().unwrap().len();
        sync_with(&mut ctx, &service).await.unwrap();
        assert_eq!(service.posts.lock().unwrap().len(), posts);
    }
}

#[tokio::test]
pub(crate) async fn unchanged_sync_does_not_write_or_advance_epoch() {
    let f = Fixture::new();
    let mut ctx = context(&f);
    let service = FakeService {
        failure: Some("no-notices"),
        ..Default::default()
    };
    sync_with(&mut ctx, &service).await.unwrap();
    let bytes = fs::read(store_path(&f.0, USER)).unwrap();
    let epoch = ctx.store.epoch;
    sync_with(&mut ctx, &service).await.unwrap();
    assert_eq!(ctx.store.epoch, epoch);
    assert_eq!(fs::read(store_path(&f.0, USER)).unwrap(), bytes);
}

#[test]
pub(crate) fn runtime_watch_ignores_an_unrelated_record_but_detects_selected_record_changes() {
    let f = Fixture::new();
    let _ = context(&f);
    let used = create_at(&f.0, USER, "FAL_KEY", "used", "fake-used", Some("own")).unwrap();
    let envs = BTreeSet::from(["FAL_KEY".into()]);
    let ids = vec![used.clone()];
    let watch = runtime_watch_at(&f.0, USER, "own", &envs, &ids).unwrap();
    create_at(&f.0, USER, "OTHER_KEY", "unrelated", "fake-other", None).unwrap();
    assert_eq!(
        runtime_watch_at(&f.0, USER, "own", &envs, &ids).unwrap(),
        watch
    );
    let mut ctx = Context::capture(&f.0, f.session()).unwrap();
    ctx.locked(|root, store| {
        store.blocked.entry(used).or_default().insert("own".into());
        commit(root, store)
    })
    .unwrap();
    assert_ne!(
        runtime_watch_at(&f.0, USER, "own", &envs, &ids).unwrap(),
        watch
    );
}

#[test]
pub(crate) fn failed_transaction_does_not_leave_partial_state_and_retry_is_bounded() {
    let f = Fixture::new();
    let mut ctx = context(&f);
    let result: Result<(), String> = ctx.locked(|_, store| {
        store
            .allowed
            .insert(A.into(), BTreeSet::from(["bad".into()]));
        Err("injected".into())
    });
    assert!(result.is_err());
    assert!(ctx.store.allowed.is_empty());
    assert!(load(&f.0, USER).unwrap().allowed.is_empty());
}

#[tokio::test]
pub(crate) async fn cache_race_retries_exactly_once() {
    let calls = std::cell::Cell::new(0);
    let result = retry_cache(|| {
        calls.set(calls.get() + 1);
        async { Err::<(), _>("KEY_CACHE_CHANGED: race".into()) }
    })
    .await;
    assert!(result.is_err());
    assert_eq!(calls.get(), 2);
}

#[test]
pub(crate) fn unreadable_index_fails_closed_instead_of_creating_plaintext() {
    let f = Fixture::new();
    f.migrate().unwrap();
    crate::commands::write_private_file(&store_path(&f.0, USER), "{invalid").unwrap();
    assert!(exists(&f.0, USER).unwrap_err().contains("VAULT_UNREADABLE"));
    assert!(key_vault::set_vault_key_at(&f.0, USER, "FAL_KEY", "fake", None, 1).is_err());
    assert!(!key_vault::vault_env_path_at(&f.0, USER).exists());
}

#[test]
pub(crate) fn cloud_reset_preserves_pending_local_values_and_the_same_key_generation() {
    let f = Fixture::new();
    let mut ctx = context(&f);
    ctx.locked(|root, store| {
        store.instance_id = Some(A.into());
        put_value(root, store, meta(A), SyncState::Synced, "fake-cloud")?;
        put_value(
            root,
            store,
            meta(B),
            SyncState::PendingUpload,
            "fake-pending",
        )?;
        put_value(root, store, meta(OTHER), SyncState::LocalOnly, "fake-local")?;
        commit(root, store)
    })
    .unwrap();
    queue_uploads(&mut ctx, A, &[B.into()]).unwrap();
    let old_key = *material(&f.0, &ctx.store).unwrap();
    reset_at(&f.0, &f.session()).unwrap();
    let store = load(&f.0, USER).unwrap();
    assert_eq!(store.key_generation, "legacy");
    assert_eq!(*material(&f.0, &store).unwrap(), old_key);
    assert!(!store.records.contains_key(A));
    assert!(store.uploads.is_empty());
    assert_eq!(
        read_value(&f.0, &store, B).unwrap().as_str(),
        "fake-pending"
    );
    assert_eq!(
        read_value(&f.0, &store, OTHER).unwrap().as_str(),
        "fake-local"
    );
}

#[test]
pub(crate) fn rotation_keeps_old_platform_material_and_both_backups_readable() {
    let f = Fixture::new();
    let mut ctx = context(&f);
    let id = ctx
        .locked(|root, store| {
            let id = compat::add(root, store, "FAL_KEY", "old", "fake-original", None)?;
            commit(root, store)?;
            Ok(id)
        })
        .unwrap();
    let backup = f.0.join("env-import-backups/old.env");
    backup_text(
        &f.0,
        &ctx.store,
        &backup,
        &f.0.join("original.env"),
        "FAL_KEY=fake-original\n",
    )
    .unwrap();
    let old_key = *material(&f.0, &ctx.store).unwrap();
    let generation = recovery::rotate_at(&f.0, &f.session()).unwrap();
    let current = load(&f.0, USER).unwrap();
    assert_ne!(current.key_generation, "legacy");
    assert_ne!(*material(&f.0, &current).unwrap(), old_key);
    assert_eq!(
        *vault_crypto::data_key_generation(
            &directory(&f.0, USER),
            &format!("official/{USER}"),
            "legacy"
        )
        .unwrap(),
        old_key
    );
    assert!(open_backup(&f.0, &current, &backup)
        .unwrap()
        .contains("fake-original"));
    let archive =
        f.0.join("env-import-backups")
            .join(format!("key-generation-{generation}"));
    let recovered =
        recovery::restore_at(&f.0, "official", USER, &archive, Some("legacy"), None, None).unwrap();
    assert!(
        fs::read_to_string(Path::new(&recovered).join("keys").join(format!("{id}.env")))
            .unwrap()
            .contains("fake-original")
    );
    recovery::delete_recovery_at(&f.0, "official", USER, Path::new(&recovered)).unwrap();
    assert!(!Path::new(&recovered).exists());
}

#[test]
pub(crate) fn password_export_recovers_a_missing_old_key_without_overwriting_any_generation() {
    let f = Fixture::new();
    let mut ctx = context(&f);
    ctx.locked(|root, store| {
        put_value(root, store, meta(A), SyncState::PendingUpload, "fake-key")?;
        commit(root, store)
    })
    .unwrap();
    let backup = f.0.join("env-import-backups/value.env");
    backup_text(
        &f.0,
        &ctx.store,
        &backup,
        &f.0.join("source.env"),
        "FAL_KEY=fake-key\n",
    )
    .unwrap();
    let key_file = f.0.join("export.json");
    let export = recovery::seal_export(
        "official",
        USER,
        "legacy",
        &material(&f.0, &ctx.store).unwrap(),
        "fake recovery password",
    )
    .unwrap();
    write_json(&key_file, &export).unwrap();
    assert!(!fs::read_to_string(&key_file).unwrap().contains("fake-key"));
    vault_crypto::forget_test_key(&directory(&f.0, USER), &format!("official/{USER}"));
    recovery::rotate_at(&f.0, &f.session()).unwrap();
    assert!(recovery::restore_at(
        &f.0,
        "official",
        USER,
        &backup,
        Some("legacy"),
        Some(&key_file),
        Some("wrong password long enough")
    )
    .is_err());
    let recovered = recovery::restore_at(
        &f.0,
        "official",
        USER,
        &backup,
        Some("legacy"),
        Some(&key_file),
        Some("fake recovery password"),
    )
    .unwrap();
    assert_eq!(
        fs::read_to_string(Path::new(&recovered).join("source.env")).unwrap(),
        "FAL_KEY=fake-key\n"
    );
    assert!(recovery::delete_recovery_at(&f.0, "official", OTHER, Path::new(&recovered)).is_err());
    recovery::delete_recovery_at(&f.0, "official", USER, Path::new(&recovered)).unwrap();
    assert!(vault_crypto::data_key_generation(
        &directory(&f.0, USER),
        &format!("official/{USER}"),
        "legacy"
    )
    .unwrap_err()
    .contains("VAULT_KEY_MISSING"));
}

#[test]
pub(crate) fn corrupt_blob_cannot_make_rotation_copy_outside_the_value_directory() {
    let f = Fixture::new();
    let mut ctx = context(&f);
    ctx.locked(|root, store| {
        put_value(root, store, meta(A), SyncState::PendingUpload, "fake")?;
        commit(root, store)
    })
    .unwrap();
    let mut corrupted = ctx.store.clone();
    corrupted.records.get_mut(A).unwrap().blob = Some("../../outside.json".into());
    write_json(&store_path(&f.0, USER), &corrupted).unwrap();
    assert!(recovery::rotate_at(&f.0, &f.session()).is_err());
    assert_eq!(
        vault_crypto::generations(&directory(&f.0, USER)).unwrap(),
        vec!["legacy"]
    );
}

#[cfg(unix)]
#[test]
pub(crate) fn recovery_delete_rejects_a_symlinked_root_and_preserves_external_files() {
    let f = Fixture::new();
    let external = Fixture::new();
    let id = uuid::Uuid::new_v4().to_string();
    let target = external.0.join(&id);
    runtime_env::ensure_private_directory(&target).unwrap();
    write_json(
        &target.join("recovery-owner.json"),
        &serde_json::json!({"spaceId":"official","userId":USER}),
    )
    .unwrap();
    crate::commands::write_private_file(&target.join("precious.env"), "fake-external").unwrap();
    std::os::unix::fs::symlink(&external.0, f.0.join("key-recovery")).unwrap();
    assert!(recovery::delete_recovery_at(
        &f.0,
        "official",
        USER,
        &f.0.join("key-recovery").join(id)
    )
    .is_err());
    assert!(target.join("precious.env").exists());
}

#[test]
pub(crate) fn import_updates_unique_owned_candidates_and_does_not_create_undeclared_names() {
    let f = Fixture::new();
    let _ctx = context(&f);
    f.skill("own", "      - key: FAL_KEY\n        required: true");
    let id = create_at(&f.0, USER, "FAL_KEY", "existing", "fake-before", None).unwrap();
    let values = BTreeMap::from([
        ("FAL_KEY".into(), "fake-after".into()),
        ("UNDECLARED_KEY".into(), "fake-ignored".into()),
    ]);
    let prepared = prepare_import(&f.0, &f.0, USER, &values).unwrap();
    let outcome = prepared
        .save("own", &BTreeSet::from(["FAL_KEY".into()]), &values)
        .unwrap();
    assert_eq!(outcome.warnings.len(), 1);
    let store = load(&f.0, USER).unwrap();
    assert_eq!(store.records.len(), 1);
    assert_eq!(store.selections["own"]["FAL_KEY"].key_id, id);
    assert_eq!(
        read_value(&f.0, &store, &id).unwrap().as_str(),
        "fake-after"
    );
}

#[test]
pub(crate) fn non_owner_candidates_participate_in_the_resolver_candidate_count() {
    let f = Fixture::new();
    let _ = context(&f);
    let id = create_at(&f.0, USER, "FAL_KEY", "mine", "fake-mine", None).unwrap();
    let mut ctx = Context::capture(&f.0, f.session()).unwrap();
    ctx.locked(|root, store| {
        let mut shared = meta(A);
        shared.is_owner = false;
        shared.owner.id = OTHER.into();
        put_value(root, store, shared, SyncState::Synced, "fake-shared")?;
        commit(root, store)
    })
    .unwrap();
    assert_eq!(
        compat::fill_target(&ctx.root, &ctx.store, "own", "FAL_KEY").unwrap(),
        Some(id)
    );
    assert!(
        personal_values(&f.0, USER, "own", &BTreeSet::from(["FAL_KEY".into()]))
            .err()
            .unwrap()
            .contains("NEEDS_CHOICE")
    );
}

#[test]
pub(crate) fn authorized_team_session_can_release_its_lease_before_network() {
    let f = Fixture::new();
    let session: RuntimeSession = serde_json::from_value(
        serde_json::json!({"version":2,"userId":USER,"authToken":"fake.token"}),
    )
    .unwrap();
    runtime_env::write_private_json(&f.0.join("runtime/session.json"), &session).unwrap();
    let authorized = runtime_env::authorized_runtime_session_at(&f.0, USER).unwrap();
    assert!(!runtime_env::test_sessions::switch_possible(&f.0));
    authorized.release_for_network().unwrap();
    assert!(runtime_env::test_sessions::switch_possible(&f.0));
}

#[tokio::test]
pub(crate) async fn failed_sync_never_interprets_errors_or_missing_capability_as_an_empty_vault() {
    for failure in ["capability", "401", "404", "timeout", "instance"] {
        let f = Fixture::new();
        let mut ctx = context(&f);
        ctx.locked(|root, store| {
            store.instance_id = Some(A.into());
            put_value(root, store, meta(A), SyncState::Synced, "fake-cached")?;
            put_value(
                root,
                store,
                meta(B),
                SyncState::PendingUpload,
                "fake-pending",
            )?;
            commit(root, store)
        })
        .unwrap();
        let service = FakeService {
            failure: Some(failure),
            ..Default::default()
        };
        assert!(sync_with(&mut ctx, &service).await.is_err(), "{failure}");
        let saved = load(&f.0, USER).unwrap();
        assert_eq!(saved.records.len(), 2);
        assert_eq!(read_value(&f.0, &saved, A).unwrap().as_str(), "fake-cached");
    }
}

#[tokio::test]
pub(crate) async fn confirmed_upload_recovers_the_same_operation_after_post_and_remaps_every_binding(
) {
    let f = Fixture::new();
    let mut ctx = context(&f);
    let id = ctx
        .locked(|root, store| {
            store.instance_id = Some(A.into());
            let id = compat::add(root, store, "FAL_KEY", "legacy", "fake-local", Some("own"))?;
            commit(root, store)?;
            Ok(id)
        })
        .unwrap();
    queue_uploads(&mut ctx, A, std::slice::from_ref(&id)).unwrap();
    let operation = load(&f.0, USER).unwrap().uploads[&id].operation_id.clone();
    let service = FakeService::default();
    FAIL_UPLOAD_POST.with(|f| f.set(true));
    assert!(resume_uploads(&mut ctx, &service).await.is_err());
    FAIL_UPLOAD_POST.with(|f| f.set(false));
    assert!(load(&f.0, USER).unwrap().records.contains_key(&id));
    let mut restarted = Context::capture(&f.0, f.session()).unwrap();
    sync_with(&mut restarted, &service).await.unwrap();
    assert_eq!(*service.posts.lock().unwrap(), vec![operation]);
    let saved = load(&f.0, USER).unwrap();
    assert_eq!(saved.records.len(), 1);
    assert!(saved.records.contains_key(A));
    assert_eq!(saved.selections["own"]["FAL_KEY"].key_id, A);
    assert!(saved.allowed[A].contains("own"));
    assert!(saved.uploads.is_empty());
    assert_eq!(saved.legacy[&format!("local/{id}")], A);
    assert!(saved.notices.contains_key(B));
    assert!(saved.notice_acks.contains(B));
    assert_eq!(*service.acked.lock().unwrap(), vec![B.to_string()]);
    sync_with(&mut restarted, &service).await.unwrap();
    assert_eq!(*service.acked.lock().unwrap(), vec![B.to_string()]);
}

#[test]
pub(crate) fn new_and_migrated_users_can_add_same_name_keys_and_fill_a_skill_without_overwriting() {
    for legacy in [false, true] {
        let f = Fixture::new();
        f.skill("own", "      - key: FAL_KEY\n        required: true");
        if legacy {
            f.override_value("own", "fake-before");
        }
        f.migrate().unwrap();
        let initial = load(&f.0, USER).unwrap().records.len();
        let first = create_at(&f.0, USER, "FAL_KEY", "first", "fake-first", None).unwrap();
        let selected =
            create_at(&f.0, USER, "FAL_KEY", "fill", "fake-selected", Some("own")).unwrap();
        let store = load(&f.0, USER).unwrap();
        assert_eq!(store.records.len(), initial + 2);
        assert_ne!(first, selected);
        assert_eq!(
            store.records[&selected].sync_state,
            SyncState::PendingUpload
        );
        assert_eq!(
            personal_values(&f.0, USER, "own", &BTreeSet::from(["FAL_KEY".into()]))
                .unwrap()
                .values()["FAL_KEY"],
            "fake-selected"
        );
    }
}

#[test]
pub(crate) fn empty_migration_and_metadata_listing_do_not_request_a_platform_key_but_missing_key_is_distinct(
) {
    let f = Fixture::new();
    f.migrate().unwrap();
    assert!(!directory(&f.0, USER).join("key-created.json").exists());
    let id = create_at(&f.0, USER, "FAL_KEY", "test", "fake-value", None).unwrap();
    let store = load(&f.0, USER).unwrap();
    vault_crypto::forget_test_key(&directory(&f.0, USER), &format!("official/{USER}"));
    assert_eq!(
        names_at(&f.0, USER).unwrap(),
        BTreeSet::from(["FAL_KEY".into()])
    );
    assert!(read_value(&f.0, &store, &id)
        .unwrap_err()
        .contains("VAULT_KEY_MISSING"));
}

#[test]
pub(crate) fn concurrent_app_and_cli_migration_publish_one_complete_store_and_stable_ids() {
    let f = Fixture::new();
    f.skill("own", "      - key: FAL_KEY\n        required: true");
    f.override_value("own", "fake-concurrent");
    runtime_env::write_private_json(&f.0.join("runtime/session.json"), &f.session()).unwrap();
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
    let workers: Vec<_> = ["APP", "CLI"]
        .into_iter()
        .map(|_| {
            let root = f.0.clone();
            let session = f.session();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                key_vault::ensure_vault_migrated_for_at(
                    &root,
                    &root.join("envs"),
                    USER,
                    Some(&session),
                )
            })
        })
        .collect();
    for worker in workers {
        worker.join().unwrap().unwrap();
    }
    let store = load(&f.0, USER).unwrap();
    assert!(store.migrated);
    assert_eq!(store.records.len(), 1);
    assert!(migration_complete(&f.0, USER).unwrap());
}

#[test]
pub(crate) fn reset_never_accepts_a_late_response_from_the_previous_cache_generation() {
    let f = Fixture::new();
    let mut old = context(&f);
    old.locked(|root, store| {
        put_value(root, store, meta(A), SyncState::Synced, "fake-old")?;
        commit(root, store)
    })
    .unwrap();
    reset_at(&f.0, &f.session()).unwrap();
    assert!(old
        .locked(commit)
        .unwrap_err()
        .contains("KEY_CACHE_CHANGED"));
    assert!(load(&f.0, USER).unwrap().records.is_empty());
}

#[test]
pub(crate) fn encrypted_space_copy_preserves_independent_ids_and_never_recreates_plaintext() {
    let source = Fixture::new();
    source.migrate().unwrap();
    let first = create_at(
        &source.0,
        USER,
        "FAL_KEY",
        "first",
        "fake-first",
        Some("own"),
    )
    .unwrap();
    create_at(&source.0, USER, "FAL_KEY", "second", "fake-second", None).unwrap();
    let target = Fixture::new();
    target.migrate().unwrap();
    let choices = vec![key_vault::MigrationKeyChoice {
        name: "FAL_KEY".into(),
        conflict: key_vault::MigrationKeyConflict::Overwrite,
    }];
    let mapping = BTreeMap::from([("own".into(), "copied".into())]);
    let receipt = "e".repeat(64);
    copy_space_keys_at(
        &source.0, USER, &target.0, USER, &choices, &mapping, &receipt,
    )
    .unwrap();
    let store = load(&target.0, USER).unwrap();
    assert_eq!(store.records.len(), 2);
    let chosen = &store.selections["copied"]["FAL_KEY"].key_id;
    assert_ne!(chosen, &first);
    assert_eq!(
        read_value(&target.0, &store, chosen).unwrap().as_str(),
        "fake-first"
    );
    assert!(!key_vault::vault_env_path_at(&target.0, USER).exists());
    copy_space_keys_at(
        &source.0, USER, &target.0, USER, &choices, &mapping, &receipt,
    )
    .unwrap();
    assert_eq!(load(&target.0, USER).unwrap().records.len(), 2);
    let mut store = load(&source.0, USER).unwrap();
    for record in store.records.values_mut() {
        record.metadata.owner.id = OTHER.into();
        record.metadata.is_owner = false;
    }
    commit(&source.0, &mut store).unwrap();
    let receipt = "f".repeat(64);
    assert!(
        copy_space_keys_at(&source.0, USER, &target.0, USER, &choices, &mapping, &receipt)
            .unwrap_err()
            .contains("NOT_COPYABLE")
    );
    assert!(!key_vault::migration_key_receipt(&target.0, USER, &receipt)
        .unwrap()
        .exists());
}

#[test]
pub(crate) fn legacy_space_recovery_journal_is_encrypted_instead_of_writing_vault_env() {
    let f = Fixture::new();
    f.migrate().unwrap();
    let receipt = "d".repeat(64);
    let journal = key_vault::vault_dir_at(&f.0, USER).join("skill-migration.pending.json");
    runtime_env::write_private_json(
        &journal,
        &(
            receipt,
            vec!["FAL_KEY"],
            "before",
            "before",
            key_vault::VaultMeta::default(),
            BTreeMap::from([("FAL_KEY", "fake-recovered")]),
        ),
    )
    .unwrap();
    key_vault::apply_migration_key_journal(&f.0, USER).unwrap();
    assert!(!journal.exists());
    assert!(!key_vault::vault_env_path_at(&f.0, USER).exists());
    assert_eq!(
        native_value_at(&f.0, USER, "FAL_KEY", None).unwrap(),
        "fake-recovered"
    );
    let backup =
        f.0.join("env-import-backups")
            .join(format!("space-journal-{}.json", "d".repeat(64)));
    assert!(!fs::read_to_string(&backup)
        .unwrap()
        .contains("fake-recovered"));
    assert!(open_backup(&f.0, &load(&f.0, USER).unwrap(), &backup)
        .unwrap()
        .contains("fake-recovered"));
}

#[test]
pub(crate) fn choosing_unselected_keys_never_binds_a_skill_from_another_scope() {
    let f = Fixture::new();
    f.skill("foreign", "      - key: FAL_KEY\n        required: true");
    let profile = f.0.join("skills/foreign/.skillhub.json");
    runtime_env::write_private_json(&profile,&serde_json::json!({"version":"1","skillhub":{"scope":{"spaceId":"local","runtimeUserId":OTHER}}})).unwrap();
    f.migrate().unwrap();
    let id = create_at(&f.0, USER, "FAL_KEY", "test", "fake", None).unwrap();
    choose_unselected_at(&f.0, USER, "FAL_KEY", Some(&id)).unwrap();
    assert!(!load(&f.0, USER).unwrap().selections.contains_key("foreign"));
}

#[test]
pub(crate) fn team_alias_uses_the_owned_team_grant_instead_of_a_different_personal_default() {
    let f = Fixture::new();
    f.migrate().unwrap();
    create_at(
        &f.0,
        USER,
        "FAL_KEY",
        "personal",
        "fake-other-account",
        None,
    )
    .unwrap();
    let mut store = load(&f.0, USER).unwrap();
    let mut shared = meta(A);
    shared.grants.push(Grant {
        id: B.into(),
        user: None,
        team: Some(Team {
            id: B.into(),
            name: "team".into(),
        }),
    });
    put_value(
        &f.0,
        &mut store,
        shared.clone(),
        SyncState::Synced,
        "fake-selected-team-account",
    )
    .unwrap();
    commit(&f.0, &mut store).unwrap();
    assert_eq!(
        team_alias_value_at(&f.0, USER, B, "FAL_KEY").unwrap(),
        "fake-selected-team-account"
    );
    shared.key_id = OTHER.into();
    put_value(
        &f.0,
        &mut store,
        shared,
        SyncState::Synced,
        "fake-another-team-account",
    )
    .unwrap();
    commit(&f.0, &mut store).unwrap();
    assert!(team_alias_value_at(&f.0, USER, B, "FAL_KEY")
        .unwrap_err()
        .contains("NEEDS_CHOICE"));
}

#[test]
pub(crate) fn encryption_is_bound_to_space_account_id_env_and_revision() {
    let f = Fixture::new();
    let mut s = store();
    put_value(&f.0, &mut s, meta(A), SyncState::Synced, "fake-secret").unwrap();
    commit(&f.0, &mut s).unwrap();
    assert_eq!(read_value(&f.0, &s, A).unwrap().as_str(), "fake-secret");
    let mut other = s.clone();
    other.space_id = "local".into();
    assert!(read_value(&f.0, &other, A).is_err());
    let mut other = s.clone();
    other.user_id = OTHER.into();
    assert!(read_value(&f.0, &other, A).is_err());
    for change in ["id", "env", "revision"] {
        let mut other = s.clone();
        let r = other.records.get_mut(A).unwrap();
        match change {
            "id" => r.metadata.key_id = B.into(),
            "env" => r.metadata.env_name = "FAL_API_KEY".into(),
            _ => r.metadata.revision += 1,
        }
        assert!(read_value(&f.0, &other, A).is_err());
    }
    let serialized = fs::read_to_string(store_path(&f.0, USER)).unwrap();
    assert!(!serialized.contains("fake-secret"));
    let blob = s.records[A].blob.as_ref().unwrap();
    let path = directory(&f.0, USER).join("values").join(blob);
    assert!(!fs::read_to_string(&path).unwrap().contains("fake-secret"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    fs::write(&path, "{\"nonce\":\"broken\",\"ciphertext\":\"broken\"}").unwrap();
    assert!(read_value(&f.0, &s, A).is_err());
}

#[test]
pub(crate) fn only_complete_current_identity_snapshot_clears_cloud_and_never_pending() {
    let f = Fixture::new();
    let mut s = store();
    put_value(&f.0, &mut s, meta(A), SyncState::Synced, "cloud-fake").unwrap();
    put_value(
        &f.0,
        &mut s,
        meta(B),
        SyncState::PendingUpload,
        "pending-fake",
    )
    .unwrap();
    commit(&f.0, &mut s).unwrap();
    for failure in ["partial", "instance", "user", "old"] {
        let mut snap = snapshot(Vec::new());
        match failure {
            "partial" => snap.complete = false,
            "instance" => snap.instance_id = B.into(),
            "user" => snap.user_id = OTHER.into(),
            _ => {
                s.snapshot_at = Some("2026-10-31T13:00:00.000Z".into());
            }
        }
        assert!(apply_snapshot(&f.0, &mut s, snap).is_err());
        assert!(load(&f.0, USER).unwrap().records.contains_key(A));
        s.snapshot_at = None;
    }
    apply_snapshot(&f.0, &mut s, snapshot(Vec::new())).unwrap();
    let saved = load(&f.0, USER).unwrap();
    assert!(!saved.records.contains_key(A));
    assert!(saved.records.contains_key(B));
}

#[test]
pub(crate) fn revocation_is_committed_before_other_key_download_and_sources_are_a_union() {
    let f = Fixture::new();
    let mut s = store();
    put_value(&f.0, &mut s, meta(A), SyncState::Synced, "fake-a").unwrap();
    put_value(&f.0, &mut s, meta(B), SyncState::Synced, "fake-b").unwrap();
    commit(&f.0, &mut s).unwrap();
    let mut next = meta(B);
    next.revision = 2;
    assert_eq!(
        apply_snapshot(&f.0, &mut s, snapshot(vec![next]))
            .unwrap()
            .len(),
        1
    );
    let saved = load(&f.0, USER).unwrap();
    assert!(!saved.records.contains_key(A));
    assert!(saved.records[B].pending.is_some());
    assert_eq!(read_value(&f.0, &saved, B).unwrap().as_str(), "fake-b");
    assert!(read_value(&f.0, &saved, A).is_err());
    let mut surviving = meta(B);
    surviving.revision = 2;
    surviving.sources = vec![Source::User {
        shared_by: Person {
            id: USER.into(),
            display_name: "owner".into(),
        },
    }];
    apply_snapshot(&f.0, &mut s, snapshot(vec![surviving])).unwrap();
    assert!(load(&f.0, USER).unwrap().records.contains_key(B));
}

#[test]
pub(crate) fn selection_never_falls_back_after_original_key_is_lost() {
    let f = Fixture::new();
    let mut s = store();
    put_value(
        &f.0,
        &mut s,
        meta(B),
        SyncState::Synced,
        "other-account-fake",
    )
    .unwrap();
    s.selections.entry("skill".into()).or_default().insert(
        "FAL_KEY".into(),
        Selection {
            key_id: A.into(),
            legacy_identity: "FAL_KEY".into(),
            source: "vault".into(),
        },
    );
    commit(&f.0, &mut s).unwrap();
    assert!(
        personal_values(&f.0, USER, "skill", &BTreeSet::from(["FAL_KEY".into()]))
            .err()
            .unwrap()
            .contains("NEEDS_CHOICE")
    );
}

#[test]
pub(crate) fn migration_preserves_default_variant_alias_and_effective_override_values() {
    let f = Fixture::new();
    key_vault::set_vault_key_at(&f.0, USER, "FAL_KEY", "fake-default", Some("first"), 1).unwrap();
    let variant = key_vault::create_vault_key_variant_at(
        &f.0,
        USER,
        "FAL_KEY",
        "work",
        "fake-work",
        Some("first"),
        2,
    )
    .unwrap();
    key_vault::set_vault_key_aliases_at(&f.0, USER, "FAL_KEY", vec!["FAL_API_KEY".into()], 3)
        .unwrap();
    f.skill("first", "      - key: FAL_KEY\n        required: true\n      - key: FAL_API_KEY\n        required: true");
    f.skill("override", "      - key: FAL_KEY\n        required: true");
    f.skill("team", "      - key: FAL_KEY\n        required: true");
    f.override_value("override", "fake-override");
    f.override_value("team", "fake-residual");
    runtime_env::set_personal_variant_policy_at(&f.0, USER, "first", "FAL_KEY", Some(&variant))
        .unwrap();
    let policy_path = runtime_env::policy_path_at(&f.0, USER);
    let mut policy: serde_json::Value = runtime_env::read_private_json(&policy_path).unwrap();
    policy["skills"]["team"] = serde_json::json!({"FAL_KEY": {"kind":"team", "teamId": A}});
    runtime_env::write_private_json(&policy_path, &policy).unwrap();
    let declared = BTreeSet::from(["FAL_KEY".into(), "FAL_API_KEY".into()]);
    let choices = runtime_env::personal_variant_choices_at(&f.0, USER, "first");
    let before = key_vault::read_personal_values_at(
        &f.0,
        &f.0.join("envs"),
        USER,
        "first",
        &declared,
        &choices,
    )
    .unwrap();
    f.migrate().unwrap();
    let after = personal_values(&f.0, USER, "first", &declared).unwrap();
    assert_eq!(before.values(), after.values());
    assert_eq!(
        personal_values(&f.0, USER, "override", &BTreeSet::from(["FAL_KEY".into()]))
            .unwrap()
            .values()["FAL_KEY"],
        "fake-override"
    );
    let s = load(&f.0, USER).unwrap();
    assert_eq!(s.records.len(), 6);
    assert!(!s.selections.contains_key("team"));
    assert_eq!(
        s.records
            .values()
            .filter(|r| r.metadata.env_name == "FAL_API_KEY")
            .count(),
        2
    );
    assert!(!key_vault::vault_env_path_at(&f.0, USER).exists());
    assert!(!f.0.join("envs").join(USER).join("team.env").exists());
    assert!(
        personal_values(&f.0, USER, "new-skill", &BTreeSet::from(["FAL_KEY".into()]))
            .err()
            .unwrap()
            .contains("NEEDS_CHOICE")
    );
    let ids: Vec<_> = s.records.keys().cloned().collect();
    f.migrate().unwrap();
    assert_eq!(
        load(&f.0, USER)
            .unwrap()
            .records
            .keys()
            .cloned()
            .collect::<Vec<_>>(),
        ids
    );
}

#[test]
pub(crate) fn migration_restarts_without_duplicate_ids_at_every_write_boundary() {
    for stage in ["plan", "values", "selections", "commit"] {
        let f = Fixture::new();
        f.skill("own", "      - key: FAL_KEY\n        required: true");
        let old = f.override_value("own", "fake-migrate");
        migration::FAIL_AT.with(|fail| fail.set(Some(stage)));
        assert!(f.migrate().is_err());
        migration::FAIL_AT.with(|fail| fail.set(None));
        let journal: serde_json::Value =
            runtime_env::read_private_json(&directory(&f.0, USER).join("migration.json")).unwrap();
        assert!(old.exists());
        let id = journal["ids"]["override/own/FAL_KEY"].as_str().unwrap();
        f.migrate().unwrap();
        let s = load(&f.0, USER).unwrap();
        assert_eq!(s.records.len(), 1);
        assert!(s.records.contains_key(id));
        assert!(!old.exists());
        assert_eq!(
            personal_values(&f.0, USER, "own", &BTreeSet::from(["FAL_KEY".into()]))
                .unwrap()
                .values()["FAL_KEY"],
            "fake-migrate"
        );
    }
}

#[test]
pub(crate) fn orphan_values_switch_completely_but_corrupt_items_keep_old_files() {
    let f = Fixture::new();
    f.skill("own", "      - key: OTHER_KEY\n        required: true");
    let old = f.override_value("own", "fake-preserve");
    let orphan = f.override_value("uninstalled", "fake-orphan");
    f.skill("working", "      - key: API_KEY\n        required: true");
    key_vault::set_vault_key_at(&f.0, USER, "API_KEY", "fake-working", Some("working"), 1).unwrap();
    f.migrate().unwrap();
    assert!(exists(&f.0, USER).unwrap());
    assert!(!old.exists() && !orphan.exists());
    let store = load(&f.0, USER).unwrap();
    assert!(store.migrated);
    assert!(store
        .selections
        .get("own")
        .is_none_or(|s| !s.contains_key("FAL_KEY")));
    assert!(!store.selections.contains_key("uninstalled"));
    assert_eq!(store.records.len(), 3);
    assert_eq!(
        personal_values(&f.0, USER, "working", &BTreeSet::from(["API_KEY".into()]))
            .unwrap()
            .values()["API_KEY"],
        "fake-working"
    );
    let report: serde_json::Value =
        runtime_env::read_private_json(&directory(&f.0, USER).join("migration-report.json"))
            .unwrap();
    assert!(report["unselectedLegacySkills"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v == "uninstalled"));
    let f = Fixture::new();
    f.skill("own", "      - key: FAL_KEY\n        required: true");
    let old = f.override_value("own", "fake");
    fs::write(&old, [0xff, 0xfe]).unwrap();
    assert!(f.migrate().is_err());
    assert!(old.exists());
    assert!(!exists(&f.0, USER).unwrap());
    let f = Fixture::new();
    key_vault::ensure_vault_dir_at(&f.0, USER).unwrap();
    let orphan = key_vault::vault_env_path_at(&f.0, USER);
    crate::commands::write_private_file(&orphan, "FAL_KEY__V99=fake-orphan\n").unwrap();
    assert!(f.migrate().unwrap_err().contains("KEY_MIGRATION_REQUIRED"));
    assert!(orphan.exists());
    assert!(!exists(&f.0, USER).unwrap());
}

#[test]
pub(crate) fn legacy_update_is_atomic_keeps_id_and_never_edits_cloud() {
    let f = Fixture::new();
    f.skill("own", "      - key: FAL_KEY\n        required: true");
    f.override_value("own", "fake-old");
    f.migrate().unwrap();
    let id = load(&f.0, USER).unwrap().legacy["override/own/FAL_KEY"].clone();
    update_legacy_personal(&f.0, USER, "own", "FAL_KEY", "fake-new").unwrap();
    let mut s = load(&f.0, USER).unwrap();
    assert_eq!(s.records[&id].metadata.revision, 2);
    assert_eq!(read_value(&f.0, &s, &id).unwrap().as_str(), "fake-new");
    s.records.get_mut(&id).unwrap().sync_state = SyncState::Synced;
    commit(&f.0, &mut s).unwrap();
    assert!(update_legacy_personal(&f.0, USER, "own", "FAL_KEY", "fake-downgrade").is_err());
    assert_eq!(
        read_value(&f.0, &load(&f.0, USER).unwrap(), &id)
            .unwrap()
            .as_str(),
        "fake-new"
    );
}

#[test]
pub(crate) fn metadata_never_exposes_server_added_secret_fields() {
    let mut value = serde_json::to_value(meta(A)).unwrap();
    value["value"] = "fake-secret".into();
    value["ciphertext"] = "fake-sealed".into();
    let parsed: KeyMetadata = serde_json::from_value(value).unwrap();
    let forwarded = serde_json::to_string(&parsed).unwrap();
    assert!(!forwarded.contains("fake-secret"));
    assert!(!forwarded.contains("ciphertext"));
}

#[test]
pub(crate) fn server_conflicts_keep_their_reason_without_echoing_response_values() {
    assert_eq!(
        service_error(
            409,
            br#"{"reasonCode":"KEY_OPERATION_CONFLICT","value":"fake-secret"}"#
        ),
        "409 KEY_OPERATION_CONFLICT"
    );
    assert_eq!(
        service_error(401, br#"{"error":"fake-secret"}"#),
        "401 UNAUTHORIZED"
    );
    assert_eq!(
        service_error(404, b"proxy page fake-secret"),
        "404 KEY_SERVICE_UNAVAILABLE"
    );
}

#[test]
pub(crate) fn guest_login_into_encrypted_account_is_idempotent_and_preserves_independent_ids() {
    let f = Fixture::new();
    f.skill("own", "      - key: FAL_KEY\n        required: true");
    f.override_value("own", "fake-guest");
    f.migrate().unwrap();
    let mut target = Store::new("official", OTHER);
    target.migrated = true;
    let mut same_name = meta(B);
    same_name.owner.id = OTHER.into();
    put_value(
        &f.0,
        &mut target,
        same_name,
        SyncState::PendingUpload,
        "fake-account",
    )
    .unwrap();
    commit(&f.0, &mut target).unwrap();
    merge_guest_at(&f.0, USER, OTHER).unwrap();
    let first = load(&f.0, OTHER).unwrap();
    assert_eq!(first.records.len(), 2);
    assert_eq!(
        personal_values(&f.0, OTHER, "own", &BTreeSet::from(["FAL_KEY".into()]))
            .unwrap()
            .values()["FAL_KEY"],
        "fake-guest"
    );
    assert_eq!(
        read_value(&f.0, &first, B).unwrap().as_str(),
        "fake-account"
    );
    merge_guest_at(&f.0, USER, OTHER).unwrap();
    assert_eq!(load(&f.0, OTHER).unwrap().records.len(), 2);
    assert_eq!(load(&f.0, USER).unwrap().records.len(), 1);
}

#[test]
pub(crate) fn disabled_variant_keeps_its_choice_and_guest_adoption_keeps_denials() {
    let f = Fixture::new();
    f.skill("own", "      - key: FAL_KEY\n        required: true");
    key_vault::set_vault_key_at(&f.0, USER, "FAL_KEY", "fake-default", None, 1).unwrap();
    let work =
        key_vault::create_vault_key_variant_at(&f.0, USER, "FAL_KEY", "work", "fake-work", None, 2)
            .unwrap();
    runtime_env::set_personal_variant_policy_at(&f.0, USER, "own", "FAL_KEY", Some(&work)).unwrap();
    key_vault::set_vault_key_skill_access_variant_at(
        &f.0,
        USER,
        "FAL_KEY",
        Some(&work),
        "own",
        None,
        false,
        3,
    )
    .unwrap();
    f.migrate().unwrap();
    let declared = BTreeSet::from(["FAL_KEY".into()]);
    assert!(personal_values(&f.0, USER, "own", &declared)
        .unwrap()
        .values()
        .is_empty());
    let mut target = Store::new("official", OTHER);
    target.migrated = true;
    let _material = material(&f.0, &target).unwrap();
    commit(&f.0, &mut target).unwrap();
    merge_guest_at(&f.0, USER, OTHER).unwrap();
    assert!(personal_values(&f.0, OTHER, "own", &declared)
        .unwrap()
        .values()
        .is_empty());
    key_vault::set_vault_key_skill_access_variant_at(
        &f.0,
        USER,
        "FAL_KEY",
        Some(&work),
        "own",
        None,
        true,
        4,
    )
    .unwrap();
    assert_eq!(
        personal_values(&f.0, USER, "own", &declared)
            .unwrap()
            .values()["FAL_KEY"],
        "fake-work"
    );
}

#[test]
pub(crate) fn migrated_consent_revocation_and_blocks_use_current_exact_identity() {
    let f = Fixture::new();
    f.skill("market", "      - key: FAL_KEY\n        required: true");
    key_vault::set_vault_key_at(&f.0, USER, "FAL_KEY", "fake", Some("market"), 1).unwrap();
    f.migrate().unwrap();
    assert!(legacy_consent_allowed(&f.0, USER, "market", "FAL_KEY").unwrap());
    key_vault::revoke_key_access_at(&f.0, USER, "market", "FAL_KEY").unwrap();
    assert!(!legacy_consent_allowed(&f.0, USER, "market", "FAL_KEY").unwrap());
    let required = BTreeSet::from(["FAL_KEY".into()]);
    key_vault::set_vault_key_skill_access_at(&f.0, USER, "FAL_KEY", "market", None, false, 2)
        .unwrap();
    assert!(personal_values(&f.0, USER, "market", &required)
        .unwrap()
        .values()
        .is_empty());
    key_vault::set_vault_key_skill_access_at(&f.0, USER, "FAL_KEY", "market", None, true, 3)
        .unwrap();
    assert_eq!(
        personal_values(&f.0, USER, "market", &required)
            .unwrap()
            .values()["FAL_KEY"],
        "fake"
    );
    key_vault::set_key_auto_allow_at(&f.0, USER, true, None, 4).unwrap();
    add_test_key(&f.0, USER, "OTHER_KEY", "fake-new");
    let s = load(&f.0, USER).unwrap();
    let id = s
        .records
        .values()
        .find(|r| r.metadata.env_name == "OTHER_KEY")
        .unwrap()
        .metadata
        .key_id
        .clone();
    assert!(legacy_consent_allowed(&f.0, USER, "market", &id).unwrap());
}

#[test]
pub(crate) fn optional_ambiguity_does_not_block_other_required_values() {
    let f = Fixture::new();
    let mut s = store();
    put_value(&f.0, &mut s, meta(A), SyncState::Synced, "fake-a").unwrap();
    put_value(&f.0, &mut s, meta(B), SyncState::Synced, "fake-b").unwrap();
    let mut required_key = meta(OTHER);
    required_key.env_name = "REQUIRED_KEY".into();
    put_value(
        &f.0,
        &mut s,
        required_key,
        SyncState::Synced,
        "fake-required",
    )
    .unwrap();
    commit(&f.0, &mut s).unwrap();
    let p = personal_values_for_runtime(
        &f.0,
        USER,
        "skill",
        &BTreeSet::from(["FAL_KEY".into(), "REQUIRED_KEY".into()]),
        &BTreeSet::from(["REQUIRED_KEY".into()]),
    )
    .unwrap();
    assert_eq!(p.values().len(), 1);
    assert_eq!(p.values()["REQUIRED_KEY"], "fake-required");
}

#[test]
pub(crate) fn explicit_revoke_survives_another_invalid_download_and_stale_values_cannot_restore_it()
{
    let f = Fixture::new();
    let mut s = store();
    put_value(&f.0, &mut s, meta(A), SyncState::Synced, "fake-a").unwrap();
    put_value(&f.0, &mut s, meta(B), SyncState::Synced, "fake-b").unwrap();
    commit(&f.0, &mut s).unwrap();
    let results = Values {
        values: vec![
            ValueResult::Revoked { key_id: A.into() },
            ValueResult::Ok {
                key_id: B.into(),
                revision: 999,
                value: "fake-invalid".into(),
            },
        ],
    };
    assert!(apply_download(&f.0, &mut s, &[meta(A), meta(B)], &results).is_err());
    let mut saved = load(&f.0, USER).unwrap();
    assert!(!saved.records.contains_key(A));
    assert_eq!(read_value(&f.0, &saved, B).unwrap().as_str(), "fake-b");
    let late = Values {
        values: vec![ValueResult::Ok {
            key_id: A.into(),
            revision: 1,
            value: "fake-late".into(),
        }],
    };
    assert!(apply_download(&f.0, &mut saved, &[meta(A)], &late).is_err());
    assert!(!load(&f.0, USER).unwrap().records.contains_key(A));
}

#[test]
pub(crate) fn incomplete_migration_still_accepts_existing_legacy_value_updates_and_reads_last_success(
) {
    let f = Fixture::new();
    f.skill("own", "      - key: OTHER_KEY\n        required: true");
    f.override_value("own", "fake-old");
    runtime_env::write_private_json(&f.0.join("runtime/session.json"), &f.session()).unwrap();
    migration::FAIL_AT.with(|f| f.set(Some("values")));
    assert!(f.migrate().is_err());
    migration::FAIL_AT.with(|f| f.set(None));
    assert!(!exists(&f.0, USER).unwrap());
    assert!(!store_path(&f.0, USER).exists());
    let session = f.session();
    let handle = crate::server_request::SpaceHandle {
        space_id: session.space_id().into(),
        generation: session.generation(),
    };
    assert!(update_unmigrated_value(
        &f.0,
        &handle,
        Some(USER),
        Some("own"),
        "FAL_KEY",
        "fake-updated"
    )
    .unwrap());
    assert!(!update_unmigrated_value(
        &f.0,
        &handle,
        Some(USER),
        Some("own"),
        "NEW_KEY",
        "fake-new"
    )
    .unwrap());
    f.skill("own", "      - key: FAL_KEY\n        required: true");
    f.migrate().unwrap();
    assert_eq!(
        personal_values(&f.0, USER, "own", &BTreeSet::from(["FAL_KEY".into()]))
            .unwrap()
            .values()["FAL_KEY"],
        "fake-updated"
    );
}

#[test]
pub(crate) fn recovery_backup_restores_values_metadata_policy_consent_and_old_marker_together() {
    let f = Fixture::new();
    f.skill("own", "      - key: FAL_KEY\n        required: true");
    f.override_value("own", "fake-override");
    key_vault::set_vault_key_at(&f.0, USER, "FAL_KEY", "fake-vault", Some("own"), 1).unwrap();
    runtime_env::set_personal_variant_policy_at(&f.0, USER, "own", "FAL_KEY", None).unwrap();
    runtime_env::write_private_json(
        &key_vault::migration_marker_path_at(&f.0, USER),
        &serde_json::json!({"version":1,"migratedAt":10}),
    )
    .unwrap();
    let consent = key_vault::vault_dir_at(&f.0, USER).join("grants/own-FAL_KEY");
    runtime_env::write_private_json(&consent, &serde_json::json!({"version":1,"skillId":"own","key":"FAL_KEY","expiresAt":9999999999999_u64})).unwrap();
    let declared = BTreeSet::from(["FAL_KEY".into()]);
    let before = key_vault::read_personal_values_at(
        &f.0,
        &f.0.join("envs"),
        USER,
        "own",
        &declared,
        &BTreeMap::new(),
    )
    .unwrap();
    let meta_bytes = fs::read(key_vault::vault_dir_at(&f.0, USER).join("vault.meta.json")).unwrap();
    f.migrate().unwrap();
    let journal: serde_json::Value =
        runtime_env::read_private_json(&directory(&f.0, USER).join("migration.json")).unwrap();
    let backup = PathBuf::from(journal["backup"].as_str().unwrap());
    let restored = Fixture::new();
    for (input, output) in [
        (
            backup.join("vault.env"),
            key_vault::vault_env_path_at(&restored.0, USER),
        ),
        (
            backup.join("vault.meta.json"),
            key_vault::vault_dir_at(&restored.0, USER).join("vault.meta.json"),
        ),
        (
            backup.join("vault-migration.json"),
            key_vault::migration_marker_path_at(&restored.0, USER),
        ),
        (
            backup.join("policy.json"),
            runtime_env::policy_path_at(&restored.0, USER),
        ),
        (
            backup.join("grants/own-FAL_KEY"),
            key_vault::vault_dir_at(&restored.0, USER).join("grants/own-FAL_KEY"),
        ),
        (
            backup.join("overrides/own.env"),
            restored.0.join("envs").join(USER).join("own.env"),
        ),
    ] {
        runtime_env::ensure_private_directory(output.parent().unwrap()).unwrap();
        let restored_value = open_backup(&f.0, &load(&f.0, USER).unwrap(), &input).unwrap();
        assert!(!fs::read_to_string(&input).unwrap().contains("fake-"));
        crate::commands::write_private_file(&output, &restored_value).unwrap();
        assert_eq!(restored_value.as_bytes(), fs::read(output).unwrap());
    }
    assert_eq!(
        fs::read(key_vault::vault_dir_at(&restored.0, USER).join("vault.meta.json")).unwrap(),
        meta_bytes
    );
    assert_eq!(
        key_vault::read_personal_values_at(
            &restored.0,
            &restored.0.join("envs"),
            USER,
            "own",
            &declared,
            &BTreeMap::new()
        )
        .unwrap()
        .values(),
        before.values()
    );
}

#[test]
pub(crate) fn completed_migration_never_deletes_restored_or_new_plaintext_paths() {
    let f = Fixture::new();
    f.skill("own", "      - key: FAL_KEY\n        required: true");
    f.override_value("own", "fake-original");
    f.migrate().unwrap();
    let restored = f.override_value("own", "fake-restored");
    f.migrate().unwrap();
    assert!(restored.exists());
    // A cleanup interrupted after commit must also refuse changed source files.
    let f = Fixture::new();
    f.skill("own", "      - key: FAL_KEY\n        required: true");
    f.override_value("own", "fake-original");
    migration::FAIL_AT.with(|fail| fail.set(Some("commit")));
    assert!(f.migrate().is_err());
    migration::FAIL_AT.with(|fail| fail.set(None));
    let changed = f.override_value("own", "fake-edited");
    assert!(f.migrate().is_err());
    assert!(changed.exists());
}

#[tokio::test(flavor = "current_thread")]
pub(crate) async fn local_sync_does_no_network_and_rejects_stale_session() {
    let f = Fixture::new();
    let session: RuntimeSession = serde_json::from_value(serde_json::json!({"version":2,"deployment":{"profile":"local"},"spaceId":"local","userId":USER,"authToken":null,"generation":0})).unwrap();
    runtime_env::write_private_json(&f.0.join("runtime/session.json"), &session).unwrap();
    let (a, b) = tokio::join!(sync_at(&f.0, &session), sync_at(&f.0, &session));
    assert!(a.unwrap().is_empty());
    assert!(b.unwrap().is_empty());
    let mut stale = serde_json::to_value(&session).unwrap();
    stale["generation"] = 1.into();
    let stale: RuntimeSession = serde_json::from_value(stale).unwrap();
    assert!(sync_at(&f.0, &stale).await.is_err());
}

#[test]
pub(crate) fn local_tags_validate_unicode_and_never_enter_remote_metadata() {
    for tags in [
        vec![],
        vec!["新值".to_string()],
        vec!["一二三四五六".into(), "🗝️".into(), "测试".into()],
    ] {
        validate_tags(&tags).unwrap();
    }
    for tags in [
        vec!["一二三四五六七".to_string()],
        vec!["x".into(), "x".into()],
        vec!["".into()],
        vec!["a".into(), "b".into(), "c".into(), "d".into()],
    ] {
        assert!(validate_tags(&tags).is_err());
    }
    let f = Fixture::new();
    let mut ctx = context(&f);
    ctx.locked(|root, store| {
        put_value(
            root,
            store,
            meta(B),
            SyncState::PendingUpload,
            "fake-tagged",
        )?;
        store.tags.insert(B.into(), vec!["本机".into()]);
        commit(root, store)
    })
    .unwrap();
    assert_eq!(load(&f.0, USER).unwrap().rows()[0].tags, vec!["本机"]);
    assert!(!serde_json::to_string(&ctx.store.records[B].metadata)
        .unwrap()
        .contains("本机"));
    let mut metadata = meta(A);
    metadata.env_name = ctx.store.records[B].metadata.env_name.clone();
    ctx.locked(|root, store| merge_uploaded(root, store, B, metadata, "fake-tagged"))
        .unwrap();
    assert_eq!(ctx.store.tags[A], vec!["本机"]);
    assert!(!ctx.store.tags.contains_key(B));
}
#[tokio::test]
pub(crate) async fn pending_upload_is_automatic_and_transient_retry_keeps_its_operation_id() {
    let f = Fixture::new();
    let mut ctx = context(&f);
    ctx.locked(|root, store| {
        put_value(
            root,
            store,
            meta(B),
            SyncState::PendingUpload,
            "fake-pending",
        )?;
        commit(root, store)
    })
    .unwrap();
    let service = FakeService {
        failure: Some("no-notices"),
        lose_first_create: std::sync::atomic::AtomicBool::new(true),
        ..Default::default()
    };
    sync_with(&mut ctx, &service).await.unwrap();
    assert!(ctx.store.uploads[B].parked_reason.is_some());
    let operation = ctx.store.uploads[B].operation_id.clone();
    sync_with(&mut ctx, &service).await.unwrap();
    assert_eq!(
        *service.posts.lock().unwrap(),
        vec![operation.clone(), operation]
    );
    assert!(!ctx.store.records.contains_key(B));
    assert!(ctx.store.records.contains_key(A));
}

#[test]
pub(crate) fn deleted_or_revoked_records_also_remove_their_local_tags() {
    let f = Fixture::new();
    let mut ctx = context(&f);
    ctx.locked(|root, store| {
        put_value(root, store, meta(A), SyncState::Synced, "fake-a")?;
        put_value(root, store, meta(B), SyncState::Synced, "fake-b")?;
        store.tags.insert(A.into(), vec!["A".into()]);
        store.tags.insert(B.into(), vec!["B".into()]);
        commit(root, store)?;
        store.records.remove(A);
        commit(root, store)?;
        assert!(!store.tags.contains_key(A));
        assert!(store.tags.contains_key(B));
        let record = store.records[B].metadata.clone();
        apply_download(
            root,
            store,
            &[record],
            &Values {
                values: vec![ValueResult::Revoked { key_id: B.into() }],
            },
        )?;
        assert!(store.tags.is_empty());
        Ok(())
    })
    .unwrap();
    assert!(load(&f.0, USER).unwrap().tags.is_empty());
}
#[test]
pub(crate) fn env_set_retry_journal_reuses_created_key_and_never_contains_the_value() {
    let f = Fixture::new();
    let mut ctx = context(&f);
    let secret = "fake-journal-secret";
    let operation = ctx
        .locked(|root, store| {
            prepare_env_set(root, store, "stable-skill/API_KEY", "FAL_KEY", "", secret)
        })
        .unwrap();
    ctx.locked(|root, store| {
        put_value(root, store, meta(B), SyncState::PendingUpload, secret)?;
        store
            .env_set_operations
            .get_mut("stable-skill/API_KEY")
            .unwrap()
            .key_id = Some(B.into());
        commit(root, store)
    })
    .unwrap();
    // Simulate a failed choice and another CLI process retrying after reload.
    let mut next = context(&f);
    let retry = next
        .locked(|root, store| {
            prepare_env_set(root, store, "stable-skill/API_KEY", "FAL_KEY", "", secret)
        })
        .unwrap();
    assert_eq!(retry.operation_id, operation.operation_id);
    assert_eq!(retry.key_id.as_deref(), Some(B));
    assert_eq!(next.store.records.len(), 1);
    let mut deleted = next.store.clone();
    abandon_env_set_key(&mut deleted, B);
    deleted.records.remove(B);
    assert!(deleted.env_set_operations.is_empty());
    assert!(!fs::read_to_string(store_path(&f.0, USER))
        .unwrap()
        .contains(secret));
    let changed = next
        .locked(|root, store| {
            prepare_env_set(
                root,
                store,
                "stable-skill/API_KEY",
                "FAL_KEY",
                "",
                "fake-new-value",
            )
        })
        .unwrap();
    assert_ne!(changed.operation_id, retry.operation_id);
}

#[test]
pub(crate) fn unconfirmed_env_set_operations_bind_all_request_fields_with_the_account_key() {
    let f = Fixture::new();
    let mut ctx = context(&f);
    let first = ctx
        .locked(|root, store| prepare_env_set(root, store, "slot", "API_KEY", "note", "fake-value"))
        .unwrap();
    assert!(first.request_digest.is_some());
    assert!(first.key_id.is_none());
    let same = ctx
        .locked(|root, store| prepare_env_set(root, store, "slot", "API_KEY", "note", "fake-value"))
        .unwrap();
    assert_eq!(same.operation_id, first.operation_id);
    for (env, note, value) in [
        ("OTHER_KEY", "note", "fake-value"),
        ("API_KEY", "new note", "fake-value"),
        ("API_KEY", "note", "fake-corrected"),
    ] {
        ctx.locked(|root, store| {
            store
                .env_set_operations
                .insert("slot".into(), first.clone());
            commit(root, store)
        })
        .unwrap();
        let changed = ctx
            .locked(|root, store| prepare_env_set(root, store, "slot", env, note, value))
            .unwrap();
        assert_ne!(changed.operation_id, first.operation_id);
        assert_ne!(changed.request_digest, first.request_digest);
    }
    // Old journals cannot prove that the retried payload is the same.
    ctx.locked(|root, store| {
        let legacy: EnvSetOperation = serde_json::from_value(
            serde_json::json!({"operationId":first.operation_id,"keyId":null}),
        )
        .unwrap();
        store.env_set_operations.insert("slot".into(), legacy);
        commit(root, store)
    })
    .unwrap();
    let upgraded = ctx
        .locked(|root, store| prepare_env_set(root, store, "slot", "API_KEY", "note", "fake-value"))
        .unwrap();
    assert_ne!(upgraded.operation_id, first.operation_id);
    assert_eq!(upgraded.request_digest, first.request_digest);
    let other = Fixture::new();
    let mut other_ctx = context(&other);
    let different_key = other_ctx
        .locked(|root, store| prepare_env_set(root, store, "slot", "API_KEY", "note", "fake-value"))
        .unwrap();
    assert_ne!(different_key.request_digest, first.request_digest);
    assert!(!fs::read_to_string(store_path(&f.0, USER))
        .unwrap()
        .contains("fake-value"));
}

#[cfg(unix)]
#[test]
pub(crate) fn repeated_reads_in_the_same_store_recheck_data_key_identity() {
    let f = Fixture::new();
    let mut ctx = context(&f);
    ctx.locked(|root, store| {
        put_value(
            root,
            store,
            meta(B),
            SyncState::PendingUpload,
            "fake-same-store",
        )?;
        commit(root, store)
    })
    .unwrap();
    assert_eq!(
        read_value(&f.0, &ctx.store, B).unwrap().as_str(),
        "fake-same-store"
    );
    let key = directory(&f.0, USER).join("data-key.bin");
    let link = directory(&f.0, USER).join("another-key-link");
    fs::hard_link(&key, &link).unwrap();
    assert!(read_value(&f.0, &ctx.store, B)
        .unwrap_err()
        .starts_with("VAULT_KEY_INSECURE"));
    fs::remove_file(link).unwrap();
    fs::remove_file(key).unwrap();
    assert!(read_value(&f.0, &ctx.store, B)
        .unwrap_err()
        .starts_with("VAULT_KEY_MISSING"));
}

#[tokio::test(flavor = "current_thread")]
pub(crate) async fn create_from_existing_copies_independently_and_enforces_ownership_and_idempotency(
) {
    let f = Fixture::new();
    let session: RuntimeSession = serde_json::from_value(serde_json::json!({
        "version": 2,
        "deployment": { "profile": "local" },
        "spaceId": "local",
        "userId": USER,
        "authToken": null,
        "generation": 0
    }))
    .unwrap();
    runtime_env::write_private_json(&f.0.join("runtime/session.json"), &session).unwrap();
    let handle = crate::server_request::SpaceHandle {
        space_id: session.space_id().into(),
        generation: session.generation(),
    };
    let root = session.storage_root(&f.0);
    // Initialize migrated local store with one owned key, one unready owned key, and one shared key.
    let mut store = Store::new(session.space_id(), USER);
    store.migrated = true;
    let source_id = "11111111-1111-4111-8111-111111111111";
    let unready_id = "22222222-2222-4222-8222-222222222222";
    let shared_id = "33333333-3333-4333-8333-333333333333";
    let mut source_meta = meta(source_id);
    source_meta.env_name = "SOURCE_API_KEY".into();
    put_value(
        &root,
        &mut store,
        source_meta,
        SyncState::LocalOnly,
        "fake-secret-orig",
    )
    .unwrap();

    let mut unready_meta = meta(unready_id);
    unready_meta.env_name = "UNREADY_KEY".into();
    store.records.insert(
        unready_id.into(),
        Record {
            metadata: unready_meta,
            sync_state: SyncState::Synced,
            blob: None,
            pending: None,
        },
    );

    let mut shared_meta = meta(shared_id);
    shared_meta.env_name = "TEAM_ONLY_KEY".into();
    shared_meta.is_owner = false;
    shared_meta.owner.id = "99999999-9999-4999-8999-999999999999".into();
    put_value(
        &root,
        &mut store,
        shared_meta,
        SyncState::Synced,
        "fake-team-secret",
    )
    .unwrap();
    commit(&root, &mut store).unwrap();

    // 1. Copy across env names creates an independent key with its own key_id.
    let op1 = "44444444-4444-4444-8444-444444444444";
    let copied = create_key_from_existing_at(
        &f.0,
        handle.clone(),
        USER.into(),
        op1.into(),
        source_id.into(),
        "TARGET_API_KEY".into(),
        "Copied for target skill".into(),
    )
    .await
    .unwrap();
    assert_ne!(copied.metadata.key_id, source_id);
    assert_eq!(copied.metadata.env_name, "TARGET_API_KEY");
    assert!(copied.value_ready);

    // 2. Duplicate operation_id is idempotent and does not create a second key.
    let retried = create_key_from_existing_at(
        &f.0,
        handle.clone(),
        USER.into(),
        op1.into(),
        source_id.into(),
        "TARGET_API_KEY".into(),
        "Copied for target skill".into(),
    )
    .await
    .unwrap();
    assert_eq!(retried.metadata.key_id, copied.metadata.key_id);

    // 3. Same-name copy produces another independent key_id.
    let op2 = "55555555-5555-4555-8555-555555555555";
    let same_name = create_key_from_existing_at(
        &f.0,
        handle.clone(),
        USER.into(),
        op2.into(),
        source_id.into(),
        "SOURCE_API_KEY".into(),
        "".into(),
    )
    .await
    .unwrap();
    assert_ne!(same_name.metadata.key_id, source_id);
    assert_eq!(same_name.metadata.env_name, "SOURCE_API_KEY");

    // 4. Updating and deleting the source key leaves copied values untouched.
    let mut loaded = load(&root, USER).unwrap();
    let updated_source = loaded.records[source_id].metadata.clone();
    put_value(
        &root,
        &mut loaded,
        updated_source,
        SyncState::LocalOnly,
        "fake-secret-mutated",
    )
    .unwrap();
    loaded.records.remove(source_id);
    commit(&root, &mut loaded).unwrap();

    let after = load(&root, USER).unwrap();
    assert_eq!(
        read_value(&root, &after, &copied.metadata.key_id)
            .unwrap()
            .as_str(),
        "fake-secret-orig"
    );
    assert_eq!(
        read_value(&root, &after, &same_name.metadata.key_id)
            .unwrap()
            .as_str(),
        "fake-secret-orig"
    );

    // 5. Team-shared non-owner key is rejected.
    let err_shared = create_key_from_existing_at(
        &f.0,
        handle.clone(),
        USER.into(),
        "66666666-6666-4666-8666-666666666666".into(),
        shared_id.into(),
        "COPY_TEAM_KEY".into(),
        "".into(),
    )
    .await
    .err()
    .expect("shared key copy should fail");
    assert!(err_shared.contains("KEY_OWNER_REQUIRED"));

    // 6. Unready owned key is rejected.
    let err_unready = create_key_from_existing_at(
        &f.0,
        handle.clone(),
        USER.into(),
        "77777777-7777-4777-8777-777777777777".into(),
        unready_id.into(),
        "COPY_UNREADY_KEY".into(),
        "".into(),
    )
    .await
    .err()
    .expect("unready key copy should fail");
    assert!(err_unready.contains("KEY_VALUE_NOT_READY"));

    // 7. Deleted/missing source key is rejected.
    assert!(create_key_from_existing_at(
        &f.0,
        handle.clone(),
        USER.into(),
        "88888888-8888-4888-8888-888888888888".into(),
        source_id.into(),
        "COPY_MISSING_KEY".into(),
        "".into(),
    )
    .await
    .is_err());

    // 8. Stale space handle or mismatched account is rejected.
    let stale_handle = crate::server_request::SpaceHandle {
        space_id: session.space_id().into(),
        generation: session.generation() + 1,
    };
    assert!(create_key_from_existing_at(
        &f.0,
        stale_handle,
        USER.into(),
        "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa".into(),
        copied.metadata.key_id.clone(),
        "COPY_STALE".into(),
        "".into(),
    )
    .await
    .is_err());
    assert!(create_key_from_existing_at(
        &f.0,
        handle,
        "other-account".into(),
        "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb".into(),
        copied.metadata.key_id,
        "COPY_OTHER_ACCOUNT".into(),
        "".into(),
    )
    .await
    .is_err());
}
