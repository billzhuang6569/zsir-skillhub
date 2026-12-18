use super::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn delayed_health_and_authorize_release_origin_lease_and_cancel_after_account_switch() {
    use super::super::test_server::{Mode, Scenario};
    use std::time::{Duration, Instant};
    for route in ["health", "authorize-run"] {
        let mut f = Fixture::new();
        f.key(A, false, "fake-old-account-key");
        let (_, skill, _) = f.skill("alpha", A, false);
        let mut store = load(&f.home, USER).unwrap();
        persist_selection(&mut store, &skill, "API_KEY", A);
        commit(&f.home, &mut store).unwrap();
        let mut scenario = Scenario::new(Mode::Capable);
        if route == "health" {
            scenario.health_delay_ms = 1000;
        } else {
            scenario.authorize_delay_ms = 1000;
        }
        f.server(&scenario);
        let lease = runtime_env::acquire_current_session_lease_at(&f.home, &f.session)
            .unwrap()
            .unwrap();
        let root = f.home.clone();
        let managed = crate::workspace::WorkspacePaths::new(&f.home, &f.session)
            .unwrap()
            .skills();
        let launched = f.home.join("child-launched");
        let args = vec![
            "run".into(),
            "alpha".into(),
            "--".into(),
            "sh".into(),
            "-c".into(),
            format!("touch '{}'", launched.display()),
        ];
        let worker = tokio::spawn(async move {
            runtime_env::execute_cli_guarded_at(
                &root,
                &managed,
                &root.join("envs"),
                &args,
                None,
                Some(lease),
            )
            .await
        });
        tokio::time::timeout(Duration::from_secs(3), async {
            while !Scenario::calls(&f.home).iter().any(|call| call == route) {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("runtime reached delayed network call");
        let now = Instant::now();
        let exclusive = crate::identity_switch::lease_with_budget_at(
            &f.home,
            Duration::from_millis(250),
            || false,
        )
        .unwrap();
        let next = runtime_env::new_space_session_at(
            &f.home,
            f.session.deployment().clone(),
            Some(("new.fixture-token", OTHER)),
            f.session.generation(),
        )
        .unwrap();
        runtime_env::write_space_session_at(&f.home, &next).unwrap();
        drop(exclusive);
        assert!(now.elapsed() < Duration::from_millis(500));
        let error = worker.await.unwrap().unwrap_err();
        assert_eq!(error, crate::spaces::STALE, "{error}");
        assert!(
            !launched.exists(),
            "old-account credentials must never reach a child"
        );
    }
}

#[test]
fn changed_source_version_or_grant_metadata_cancels_authorized_snapshot() {
    for change_source in [false, true] {
        let f = Fixture::new();
        f.key(A, false, "fake-shared");
        let (_, skill, declaration) = f.skill("alpha", A, true);
        let ctx = f.context();
        let used = candidates(&ctx.store);
        let managed = crate::workspace::WorkspacePaths::new(&f.home, &f.session)
            .unwrap()
            .skills();
        if change_source {
            let path = managed.join("alpha/.skillhub.json");
            let mut json: serde_json::Value = runtime_env::read_private_json(&path).unwrap();
            json["skillhub"]["sourceVersionId"] = serde_json::json!(OTHER);
            runtime_env::write_private_json(&path, &json).unwrap();
        } else {
            let mut store = load(&f.home, USER).unwrap();
            let metadata = &mut store.records.get_mut(A).unwrap().metadata;
            metadata.sources = vec![Source::Team {
                team_id: INSTANCE.into(),
                team_name: "Changed grant".into(),
                shared_by: metadata.owner.clone(),
            }];
            commit(&f.home, &mut store).unwrap();
        }
        let error = finish_at(
            &ctx,
            &managed,
            &skill,
            &declaration,
            &used,
            (&[], &mut SecretValues::default()),
            (&BTreeMap::new(), READY),
        )
        .err()
        .unwrap();
        assert!(
            error.starts_with(if change_source {
                "KEY_SKILL_IDENTITY_CHANGED"
            } else {
                "KEY_AUTHORIZATION_CHANGED"
            }),
            "{error}"
        );
    }
}

#[tokio::test]
async fn human_permission_loss_in_an_older_writer_fails_closed_even_with_owner_auto_allow() {
    let f = Fixture::new();
    f.key(A, true, "fake-human-private");
    let (_, skill, declaration) = f.skill("human", A, false);
    let managed = crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills");
    let mut store = load(&f.home, USER).unwrap();
    store.owner_auto_allow = true;
    store
        .allowed
        .entry(A.into())
        .or_default()
        .insert(skill.identity.clone());
    commit(&f.home, &mut store).unwrap();
    super::super::human::Review::capture(&f.home, &managed, &f.session, "human")
        .await
        .unwrap()
        .apply("API_KEY", A, "always")
        .unwrap();
    let authorized = run_at(&f.home, &managed, &f.session, "human", &declaration, B)
        .await
        .unwrap();
    assert_eq!(authorized.values.0["API_KEY"], "fake-human-private");
    drop(authorized);
    let mut store = load(&f.home, USER).unwrap();
    store.human_permissions.clear(); // Simulate an older binary ignoring the added field.
    assert!(!permitted(&store, &skill, A));
    commit(&f.home, &mut store).unwrap();
    let downgraded = run_at(&f.home, &managed, &f.session, "human", &declaration, B)
        .await
        .unwrap();
    assert!(downgraded.values.0.is_empty());
}

#[tokio::test]
async fn human_permission_cannot_survive_key_id_remap_or_legacy_revoke() {
    let f = Fixture::new();
    f.key(A, true, "fake-human-private");
    let (_, skill, declaration) = f.skill("human", A, false);
    let managed = crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills");
    let capture = || super::super::human::Review::capture(&f.home, &managed, &f.session, "human");
    capture()
        .await
        .unwrap()
        .apply("API_KEY", A, "always")
        .unwrap();
    super::super::compat::revoke_at(&f.home, USER, "human", A).unwrap();
    assert!(
        run_at(&f.home, &managed, &f.session, "human", &declaration, B)
            .await
            .is_err()
    );
    capture()
        .await
        .unwrap()
        .apply("API_KEY", A, "always")
        .unwrap();
    let mut store = load(&f.home, USER).unwrap();
    let mut metadata = store.records[A].metadata.clone();
    metadata.key_id = B.into();
    merge_uploaded(&f.home, &mut store, A, metadata, "fake-human-private").unwrap();
    assert_eq!(selection(&store, &skill, "API_KEY"), Some(B));
    assert!(
        run_at(&f.home, &managed, &f.session, "human", &declaration, B)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn human_once_always_revoke_and_session_replay_are_enforced_for_owned_skills() {
    let f = Fixture::new();
    f.key(A, true, "fake-human-private");
    let (_, _, declaration) = f.skill("human", A, false);
    let managed = crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills");
    let review = || super::super::human::Review::capture(&f.home, &managed, &f.session, "human");
    let metadata = review()
        .await
        .unwrap()
        .metadata("API_KEY")
        .unwrap()
        .to_string();
    assert!(!metadata.contains("fake-human-private"));
    assert!(metadata.contains("\"valuesExposed\":false"));
    review().await.unwrap().apply("API_KEY", A, "once").unwrap();
    let first = run_at(&f.home, &managed, &f.session, "human", &declaration, B)
        .await
        .unwrap();
    assert_eq!(first.values.0["API_KEY"], "fake-human-private");
    drop(first);
    assert!(
        run_at(&f.home, &managed, &f.session, "human", &declaration, B)
            .await
            .err()
            .unwrap()
            .starts_with("NEEDS_CONSENT")
    );
    review()
        .await
        .unwrap()
        .apply("API_KEY", A, "always")
        .unwrap();
    for _ in 0..2 {
        let allowed = run_at(&f.home, &managed, &f.session, "human", &declaration, B)
            .await
            .unwrap();
        assert_eq!(allowed.values.0["API_KEY"], "fake-human-private");
    }
    review()
        .await
        .unwrap()
        .apply("API_KEY", A, "revoke")
        .unwrap();
    assert!(
        run_at(&f.home, &managed, &f.session, "human", &declaration, B)
            .await
            .is_err()
    );
    review()
        .await
        .unwrap()
        .apply("API_KEY", A, "always")
        .unwrap();
    // Returning to the same user is a new session, not a restoration of consent.
    let mut changed = f.session.clone();
    changed.begin_switch().unwrap();
    changed.finish_switch().unwrap();
    runtime_env::write_private_json(&f.home.join("runtime/session.json"), &changed).unwrap();
    assert!(
        run_at(&f.home, &managed, &changed, "human", &declaration, B)
            .await
            .err()
            .unwrap()
            .starts_with("NEEDS_CONSENT")
    );
}

#[tokio::test]
async fn human_review_rejects_key_skill_content_and_account_changes() {
    let f = Fixture::new();
    f.key(A, true, "fake-human-private");
    f.skill("human", A, false);
    let managed = crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills");
    let capture = || super::super::human::Review::capture(&f.home, &managed, &f.session, "human");
    assert!(capture()
        .await
        .unwrap()
        .apply("API_KEY", B, "once")
        .is_err());
    assert!(capture().await.unwrap().metadata("OTHER_KEY").is_err());
    let review = capture().await.unwrap();
    let mut store = load(&f.home, USER).unwrap();
    store.owner_auto_allow = true;
    commit(&f.home, &mut store).unwrap();
    assert!(review
        .apply("API_KEY", A, "always")
        .unwrap_err()
        .starts_with("KEY_CACHE_CHANGED"));
    let review = capture().await.unwrap();
    crate::env_declaration::write_fixture(&managed.join("human"), &["API_KEY", "OTHER_KEY"]);
    assert_eq!(
        review.apply("API_KEY", A, "always").unwrap_err(),
        "ENV_CONTENT_CHANGED"
    );
    let review = capture().await.unwrap();
    let mut changed = f.session.clone();
    changed.begin_switch().unwrap();
    changed.finish_switch().unwrap();
    runtime_env::write_private_json(&f.home.join("runtime/session.json"), &changed).unwrap();
    assert!(review.apply("API_KEY", A, "always").is_err());
}

#[tokio::test]
async fn human_shared_offline_or_revoked_selection_never_uses_another_value() {
    let f = Fixture::new();
    f.key(A, false, "fake-human-shared");
    f.key(B, true, "fake-human-fallback");
    let (_, skill, declaration) = f.skill("human", A, false);
    let managed = crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills");
    super::super::human::Review::capture(&f.home, &managed, &f.session, "human")
        .await
        .unwrap()
        .apply("API_KEY", A, "always")
        .unwrap();
    let offline = run_at(&f.home, &managed, &f.session, "human", &declaration, B)
        .await
        .unwrap();
    assert!(offline.values.0.is_empty());
    drop(offline);
    let mut ctx = f.context();
    let mut svc = service(vec![ctx.store.records[A].metadata.clone()]);
    svc.error = Some("403 KEY_REVOKED");
    let mut used = vec![candidates(&ctx.store)
        .into_iter()
        .find(|c| c.key_id == A)
        .unwrap()];
    revalidate(&mut ctx, &svc, &skill, &mut used, B)
        .await
        .unwrap();
    let revoked = run_at(&f.home, &managed, &f.session, "human", &declaration, B)
        .await
        .unwrap();
    assert!(revoked.values.0.is_empty());
    assert_eq!(
        selection(&load(&f.home, USER).unwrap(), &skill, "API_KEY"),
        Some(A)
    );
}
#[tokio::test]
pub(crate) async fn explicit_once_replaces_persistent_and_migrated_consent_after_one_successful_run(
) {
    let f = Fixture::new();
    f.key(A, true, "fake-once");
    let (_, skill, declaration) = f.skill("alpha", A, true);
    let mut ctx = f.context();
    ctx.locked(|root, store| {
        store.owner_auto_allow = true;
        store
            .allowed
            .entry(A.into())
            .or_default()
            .insert("alpha".into());
        persist_selection(store, &skill, "API_KEY", A);
        persist_permission(store, &skill, A, "always");
        assert!(permitted(store, &skill, A));
        persist_permission(store, &skill, A, "once");
        commit(root, store)
    })
    .unwrap();
    let first = run_at(
        &f.home,
        &crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills"),
        &f.session,
        "alpha",
        &declaration,
        B,
    )
    .await
    .unwrap();
    assert_eq!(first.values.0["API_KEY"], "fake-once");
    drop(first);
    let second = run_at(
        &f.home,
        &crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills"),
        &f.session,
        "alpha",
        &declaration,
        B,
    )
    .await
    .unwrap();
    assert!(
        second.values.0.is_empty(),
        "unavailable keys must never be injected"
    );
    drop(second);
}
#[tokio::test]
pub(crate) async fn missing_capability_is_not_a_complete_empty_cloud_inventory_but_keeps_legacy_choices(
) {
    let f = Fixture::new();
    f.key(A, true, "fake-own");
    let (_, skill, decl) = f.skill("alpha", A, false);
    let mut ctx = f.context();
    let before = fs::read(store_path(&f.home, USER)).unwrap();
    let mut svc = service(vec![]);
    svc.capable = false;
    assert!(refresh_candidates(&mut ctx, &svc, None)
        .await
        .unwrap_err()
        .contains("SERVER_UPGRADE_REQUIRED"));
    assert_eq!(fs::read(store_path(&f.home, USER)).unwrap(), before);
    let legacy = Candidate {
        source: "legacy_team".into(),
        team_id: Some(B.into()),
        ..candidate("legacy-team:one", false)
    };
    let old_server = Readiness {
        unified_complete: false,
        legacy_complete: true,
        upgrade_required: true,
    };
    let rows = calculate(
        &ctx.store,
        &skill,
        &decl,
        std::slice::from_ref(&legacy),
        old_server,
        &BTreeMap::new(),
    );
    assert!(matches!(rows[0].state, State::Syncing));
    assert_eq!(rows[0].reason_code, "SERVER_UPGRADE_REQUIRED");
    persist_selection(&mut ctx.store, &skill, "API_KEY", &legacy.key_id);
    assert_eq!(
        calculate(
            &ctx.store,
            &skill,
            &decl,
            &[legacy],
            old_server,
            &BTreeMap::new()
        )[0]
        .configured_id(),
        Some("legacy-team:one")
    );
}
pub(crate) const READY: Readiness = Readiness {
    unified_complete: true,
    legacy_complete: true,
    upgrade_required: false,
};
pub(crate) const NOT_FRESH: Readiness = Readiness {
    unified_complete: false,
    legacy_complete: false,
    upgrade_required: false,
};

#[tokio::test]
pub(crate) async fn revision_refresh_downloads_only_the_selected_key_and_ignores_unrelated_value_failure(
) {
    let f = Fixture::new();
    f.key(A, false, "fake-a");
    f.key(B, false, "fake-b");
    let (_, skill, _) = f.skill("alpha", A, false);
    let mut ctx = f.context();
    let mut newer_a = ctx.store.records[A].metadata.clone();
    newer_a.revision = 2;
    let mut newer_b = ctx.store.records[B].metadata.clone();
    newer_b.revision = 3;
    let mut svc = service(vec![newer_a, newer_b]);
    svc.fail_value_for = Some(B);
    let mut used = vec![candidates(&ctx.store)
        .into_iter()
        .find(|c| c.key_id == A)
        .unwrap()];
    let failures = revalidate(&mut ctx, &svc, &skill, &mut used, B)
        .await
        .unwrap();
    assert!(failures.is_empty());
    assert_eq!(used[0].revision, 2);
    assert!(used[0].value_ready);
    assert_eq!(
        &*read_value(&f.home, &ctx.store, A).unwrap(),
        "fake-updated"
    );
    assert!(ctx.store.records[B].pending.is_some());
    assert_eq!(svc.calls.lock().unwrap().len(), 2);
}
#[tokio::test]
pub(crate) async fn concurrent_download_cannot_authorize_a_revision_this_run_failed_to_refresh() {
    let f = Fixture::new();
    f.key(A, false, "fake-before");
    let (_, skill, decl) = f.skill("alpha", A, false);
    let mut ctx = f.context();
    ctx.locked(|root, store| {
        persist_selection(store, &skill, "API_KEY", A);
        commit(root, store)
    })
    .unwrap();
    let mut newer = ctx.store.records[A].metadata.clone();
    newer.revision = 2;
    let mut svc = service(vec![newer.clone()]);
    svc.download_fails = true;
    let mut used = candidates(&ctx.store);
    let failures = revalidate(&mut ctx, &svc, &skill, &mut used, B)
        .await
        .unwrap();
    assert_eq!(svc.calls.lock().unwrap().len(), 1);
    assert!(failures.contains_key(A));
    let mut downloader = f.context();
    downloader
        .locked(|root, store| {
            put_value(root, store, newer, SyncState::Synced, "fake-after")?;
            commit(root, store)
        })
        .unwrap();
    let error = finish_at(
        &ctx,
        &crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills"),
        &skill,
        &decl,
        &used,
        (&[], &mut SecretValues::default()),
        (&failures, READY),
    )
    .unwrap();
    assert!(
        error.values.0.is_empty(),
        "unavailable keys must never be injected"
    );
    drop(error);
}
#[test]
pub(crate) fn unchanged_complete_snapshots_advance_only_the_security_cursor_and_reject_older_new_contexts(
) {
    let f = Fixture::new();
    let mut ctx = f.context();
    let before = fs::read(store_path(&f.home, USER)).unwrap();
    let epoch = ctx.store.epoch;
    ctx.locked(|root, store| {
        apply_snapshot(
            root,
            store,
            Snapshot {
                complete: true,
                snapshot_at: "2026-11-01T00:05:00.000Z".into(),
                instance_id: INSTANCE.into(),
                user_id: USER.into(),
                keys: vec![],
                notices: vec![],
            },
        )
    })
    .unwrap();
    assert_eq!(fs::read(store_path(&f.home, USER)).unwrap(), before);
    assert_eq!(ctx.store.epoch, epoch);
    let mut restarted = f.context();
    let metadata = local_metadata(USER, A, "API_KEY", "");
    let error = restarted
        .locked(|root, store| {
            apply_snapshot(
                root,
                store,
                Snapshot {
                    complete: true,
                    snapshot_at: "2026-11-01T00:04:00.000Z".into(),
                    instance_id: INSTANCE.into(),
                    user_id: USER.into(),
                    keys: vec![metadata],
                    notices: vec![],
                },
            )
        })
        .unwrap_err();
    assert!(error.contains("KEY_SNAPSHOT_REJECTED"));
    assert!(load(&f.home, USER).unwrap().records.is_empty());
}
#[test]
pub(crate) fn copies_of_one_server_asset_keep_distinct_local_ids_and_ambiguous_sync_is_not_guessed()
{
    let f = Fixture::new();
    let mut identities = Vec::new();
    for (local, id) in [("alpha", A), ("beta", B)] {
        let (mut profile, _, _) = f.skill(local, id, true);
        profile.server_id = Some(A.into());
        profile.source_version_id = Some(B.into());
        profile.team_shared_from = Some(INSTANCE.into());
        profile.acquired_by_user_id = Some(USER.into());
        runtime_env::write_private_json(
            &crate::workspace::WorkspacePaths::identity_root(&f.home, USER)
                .join("skills")
                .join(local)
                .join(".skillhub.json"),
            &crate::SkillHubJson {
                version: "1".into(),
                skillhub: Some(profile.clone()),
            },
        )
        .unwrap();
        let skill = SkillContext::new(&profile, local, USER).unwrap();
        assert!(skill.selection_server.is_some());
        identities.push(skill.identity);
    }
    assert_ne!(identities[0], identities[1]);
    assert!(
        server_local_identity(&f.home, &f.session, A, Some(INSTANCE))
            .unwrap()
            .is_none()
    );
    fs::remove_dir_all(
        crate::workspace::WorkspacePaths::identity_root(&f.home, USER)
            .join("skills")
            .join("beta"),
    )
    .unwrap();
    assert_eq!(
        server_local_identity(&f.home, &f.session, A, Some(INSTANCE))
            .unwrap()
            .as_deref(),
        Some(identities[0].as_str())
    );
}
#[test]
pub(crate) fn metadata_status_commits_only_confirmed_cloud_loss_and_never_a_selection() {
    let f = Fixture::new();
    f.key(A, false, "fake-shared");
    f.key(B, true, "fake-pending");
    let (_, skill, _) = f.skill("alpha", A, false);
    let mut current = load(&f.home, USER).unwrap();
    persist_selection(&mut current, &skill, "API_KEY", A);
    commit(&f.home, &mut current).unwrap();
    let choices = serde_json::to_value(&current.selections).unwrap();
    let mut preview = current.clone();
    preview_snapshot(
        &mut preview,
        Snapshot {
            complete: true,
            snapshot_at: "2026-11-01T00:04:00.000Z".into(),
            instance_id: INSTANCE.into(),
            user_id: USER.into(),
            keys: vec![],
            notices: vec![],
        },
    )
    .unwrap();
    clear_confirmed_losses(&f.home, &mut current, &preview).unwrap();
    assert!(!load(&f.home, USER).unwrap().records.contains_key(A));
    assert!(current.records.contains_key(B));
    assert_eq!(serde_json::to_value(&current.selections).unwrap(), choices);
    assert_eq!(current.invalidated[A], "KEY_ACCESS_LOST");
}
#[tokio::test]
pub(crate) async fn actual_guest_can_first_match_the_complete_local_cache_without_a_cloud_account()
{
    let f = Fixture::new();
    f.key(A, true, "fake-guest");
    runtime_env::write_private_json(
        &f.home.join("runtime/guest.json"),
        &serde_json::json!({"version":1,"userId":USER}),
    )
    .unwrap();
    let (_, skill, decl) = f.skill("alpha", A, false);
    let result = run_at(
        &f.home,
        &crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills"),
        &f.session,
        "alpha",
        &decl,
        B,
    )
    .await
    .unwrap();
    assert_eq!(result.values.0["API_KEY"], "fake-guest");
    assert_eq!(
        selection(&load(&f.home, USER).unwrap(), &skill, "API_KEY"),
        Some(A)
    );
}
#[tokio::test]
pub(crate) async fn offline_shared_required_blocks_and_optional_skips_without_deleting_or_rebinding(
) {
    let f = Fixture::new();
    f.key(A, false, "fake-shared");
    let (profile, skill, mut decl) = f.skill("alpha", A, false);
    let mut store = load(&f.home, USER).unwrap();
    persist_selection(&mut store, &skill, "API_KEY", A);
    commit(&f.home, &mut store).unwrap();
    let error = run_at(
        &f.home,
        &crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills"),
        &f.session,
        "alpha",
        &decl,
        B,
    )
    .await
    .unwrap();
    assert!(
        error.values.0.is_empty(),
        "unavailable keys must never be injected"
    );
    drop(error);
    fs::write(crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills").join("alpha/SKILL.md"),"---\nmetadata:\n  skillhub:\n    env:\n      - key: API_KEY\n        required: false\n---\n").unwrap();
    decl = crate::env_declaration::read(
        &crate::workspace::WorkspacePaths::identity_root(&f.home, USER)
            .join("skills")
            .join("alpha"),
    )
    .unwrap();
    let result = run_at(
        &f.home,
        &crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills"),
        &f.session,
        "alpha",
        &decl,
        B,
    )
    .await
    .unwrap();
    assert!(result.values.0.is_empty());
    assert!(load(&f.home, USER).unwrap().records.contains_key(A));
    let row = &local_status_at(&f.home, USER, "alpha", &profile, &decl).unwrap()[0];
    assert_eq!(row.configured_id(), Some(A));
    assert!(row.next_action.contains("运行前"));
    assert_eq!(row.cause_code, None);
}
#[tokio::test]
pub(crate) async fn old_permission_entrypoints_revoke_stable_consent_and_block_a_retired_directory()
{
    let f = Fixture::new();
    f.key(A, true, "fake-a");
    let (_, old, _) = f.skill("alpha", A, true);
    let mut store = load(&f.home, USER).unwrap();
    store
        .allowed
        .entry(A.into())
        .or_default()
        .insert("alpha".into());
    persist_selection(&mut store, &old, "API_KEY", A);
    commit(&f.home, &mut store).unwrap();
    compat::revoke_at(&f.home, USER, "alpha", A).unwrap();
    assert!(!permitted(&load(&f.home, USER).unwrap(), &old, A));
    let (_, new, decl) = f.skill("alpha", B, true);
    let mut store = load(&f.home, USER).unwrap();
    persist_selection(&mut store, &new, "API_KEY", A);
    store
        .allowed
        .entry(A.into())
        .or_default()
        .insert(new.identity.clone());
    commit(&f.home, &mut store).unwrap();
    compat::access_at(&f.home, USER, "alpha", A, false).unwrap();
    assert!(!permitted(&load(&f.home, USER).unwrap(), &new, A));
    let error = run_at(
        &f.home,
        &crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills"),
        &f.session,
        "alpha",
        &decl,
        B,
    )
    .await
    .unwrap();
    assert!(
        error.values.0.is_empty(),
        "unavailable keys must never be injected"
    );
    drop(error);
}
#[tokio::test]
pub(crate) async fn owner_offline_uses_last_cached_revision_while_same_name_update_is_pending() {
    let f = Fixture::new();
    f.key(A, true, "fake-last-good");
    let (_, skill, decl) = f.skill("alpha", A, false);
    let mut store = load(&f.home, USER).unwrap();
    persist_selection(&mut store, &skill, "API_KEY", A);
    let mut next = store.records[A].metadata.clone();
    next.revision = 2;
    store.records.get_mut(A).unwrap().pending = Some(next);
    commit(&f.home, &mut store).unwrap();
    let result = run_at(
        &f.home,
        &crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills"),
        &f.session,
        "alpha",
        &decl,
        B,
    )
    .await
    .unwrap();
    assert_eq!(result.values.0["API_KEY"], "fake-last-good");
    assert_eq!(candidates(&load(&f.home, USER).unwrap())[0].revision, 1);
}
#[tokio::test]
pub(crate) async fn confirmed_loss_during_revision_refresh_is_invalid_even_when_another_download_fails(
) {
    let f = Fixture::new();
    f.key(A, false, "fake-a");
    f.key(B, false, "fake-b");
    let (_, skill, decl) = f.skill("alpha", A, false);
    let mut ctx = f.context();
    ctx.locked(|root, store| {
        persist_selection(store, &skill, "API_KEY", A);
        commit(root, store)
    })
    .unwrap();
    let mut newer = ctx.store.records[B].metadata.clone();
    newer.revision = 2;
    let mut svc = service(vec![newer]);
    svc.download_fails = true;
    let mut used = vec![candidates(&ctx.store)
        .into_iter()
        .find(|c| c.key_id == A)
        .unwrap()];
    let failures = revalidate(&mut ctx, &svc, &skill, &mut used, B)
        .await
        .unwrap();
    assert!(!failures.contains_key(A));
    assert!(!ctx.store.records.contains_key(A));
    let rows = calculate(&ctx.store, &skill, &decl, &[], READY, &failures);
    assert!(matches!(rows[0].state, State::SelectionInvalid { .. }));
    assert_eq!(rows[0].cause_code.as_deref(), Some("KEY_REVOKED"));
}
#[test]
pub(crate) fn rejected_snapshot_cannot_remove_a_selected_key_from_the_preview() {
    let f = Fixture::new();
    f.key(A, false, "fake-a");
    f.key(B, false, "fake-b");
    let (_, skill, decl) = f.skill("alpha", A, false);
    let mut store = load(&f.home, USER).unwrap();
    let older = store.records[B].metadata.clone();
    let mut newer = older.clone();
    newer.revision = 2;
    put_value(&f.home, &mut store, newer, SyncState::Synced, "fake-b-new").unwrap();
    persist_selection(&mut store, &skill, "API_KEY", A);
    let before = serde_json::to_vec(&store).unwrap();
    assert!(preview_snapshot(
        &mut store,
        Snapshot {
            complete: true,
            snapshot_at: "2026-11-01T00:02:00.000Z".into(),
            instance_id: INSTANCE.into(),
            user_id: USER.into(),
            keys: vec![older],
            notices: vec![]
        }
    )
    .is_err());
    assert_eq!(before, serde_json::to_vec(&store).unwrap());
    assert_eq!(
        calculate(&store, &skill, &decl, &[], NOT_FRESH, &BTreeMap::new())[0].configured_id(),
        Some(A)
    );
}
#[test]
pub(crate) fn reused_directory_never_recovers_previous_skill_consent_even_after_explicit_selection()
{
    let f = Fixture::new();
    f.key(B, false, "fake-shared");
    let (_, old, _) = f.skill("alpha", A, true);
    let mut store = load(&f.home, USER).unwrap();
    store
        .allowed
        .entry(B.into())
        .or_default()
        .insert("alpha".into());
    persist_selection(&mut store, &old, "API_KEY", B);
    assert!(permitted(&store, &old, B));
    let (_, new, _) = f.skill("alpha", B, true);
    assert!(!permitted(&store, &new, B));
    persist_selection(&mut store, &new, "API_KEY", B);
    old_team_choices(&f.home, &mut store, &new, &[]).unwrap();
    assert!(!permitted(&store, &new, B));
    assert!(permitted(&store, &old, B));
    assert_eq!(store.resolver_bindings["alpha"], new.identity);
}
#[tokio::test]
pub(crate) async fn locally_confirmed_revocation_between_authorization_and_spawn_blocks_the_inflight_run(
) {
    let f = Fixture::new();
    f.key(A, false, "fake-shared");
    let (_, skill, decl) = f.skill("alpha", A, false);
    let mut ctx = f.context();
    ctx.locked(|root, store| {
        persist_selection(store, &skill, "API_KEY", A);
        commit(root, store)
    })
    .unwrap();
    let svc = service(vec![ctx.store.records[A].metadata.clone()]);
    let mut used = candidates(&ctx.store);
    let failures = revalidate(&mut ctx, &svc, &skill, &mut used, B)
        .await
        .unwrap();
    assert!(failures.is_empty());
    let mut revoker = f.context();
    revoker
        .locked(|root, store| {
            store.records.remove(A);
            commit(root, store)
        })
        .unwrap();
    let mut legacy_values = SecretValues::default();
    let error = finish_at(
        &ctx,
        &crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills"),
        &skill,
        &decl,
        &used,
        (&[], &mut legacy_values),
        (&failures, READY),
    )
    .unwrap();
    assert!(
        error.values.0.is_empty(),
        "unavailable keys must never be injected"
    );
    drop(error);
}
#[test]
pub(crate) fn an_empty_first_complete_snapshot_is_saved_but_an_unchanged_repeat_does_not_advance_epoch(
) {
    let f = Fixture::new();
    let mut store = load(&f.home, USER).unwrap();
    store.snapshot_at = None;
    store.authorization_ready = false;
    commit(&f.home, &mut store).unwrap();
    let empty = || Snapshot {
        complete: true,
        snapshot_at: "2026-11-01T00:02:00.000Z".into(),
        instance_id: INSTANCE.into(),
        user_id: USER.into(),
        keys: vec![],
        notices: vec![],
    };
    apply_snapshot(&f.home, &mut store, empty()).unwrap();
    assert!(load(&f.home, USER).unwrap().snapshot_at.is_some());
    let epoch = store.epoch;
    apply_snapshot(&f.home, &mut store, empty()).unwrap();
    assert_eq!(store.epoch, epoch);
}
use std::sync::Mutex;
pub(crate) const USER: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
pub(crate) const OTHER: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
pub(crate) const A: &str = "11111111-1111-4111-8111-111111111111";
pub(crate) const B: &str = "22222222-2222-4222-8222-222222222222";
pub(crate) const INSTANCE: &str = "33333333-3333-4333-8333-333333333333";
pub(crate) fn candidate(id: &str, owner: bool) -> Candidate {
    Candidate {
        key_id: id.into(),
        env_name: "API_KEY".into(),
        revision: 1,
        source: if owner { "owner" } else { "shared" }.into(),
        owner,
        value_ready: true,
        team_id: None,
        team_name: None,
        provider_name: None,
    }
}
pub(crate) fn decision(selected: Option<&str>, all: &[Candidate], complete: bool) -> Resolution {
    compute(
        "API_KEY",
        true,
        selected,
        all,
        complete,
        &all.iter().map(|c| c.key_id.clone()).collect(),
        &BTreeMap::new(),
        "skill",
    )
}
#[test]
pub(crate) fn first_zero_one_many_exact_names_and_path_union() {
    assert!(matches!(decision(None, &[], true).state, State::Missing));
    assert!(matches!(
        decision(None, &[candidate(A, true)], true).state,
        State::Configured { .. }
    ));
    assert!(matches!(
        decision(None, &[candidate(A, true), candidate(B, false)], true).state,
        State::NeedsChoice { .. }
    ));
    assert!(matches!(
        decision(None, &[candidate(A, false), candidate(A, false)], true).state,
        State::Configured { .. }
    ));
    let mut other = candidate(B, true);
    other.env_name = "api_key".into();
    assert_eq!(
        decision(None, &[candidate(A, true), other], true).configured_id(),
        Some(A)
    );
}

#[test]
fn source_team_defaults_are_scoped_and_explicit_choices_and_denials_win() {
    let f = Fixture::new();
    f.key(A, false, "fake-team");
    f.key(B, true, "fake-personal");
    let (_, mut skill, declaration) = f.skill("alpha", A, true);
    skill.source_team_id = Some(INSTANCE.into());
    let mut store = load(&f.home, USER).unwrap();
    let record = store.records.get_mut(A).unwrap();
    record.metadata.sources = vec![Source::Team {
        team_id: INSTANCE.into(),
        team_name: "Origin".into(),
        shared_by: record.metadata.owner.clone(),
    }];
    let resolve = |store: &Store, skill: &SkillContext| {
        calculate(
            store,
            skill,
            &declaration,
            &[],
            Readiness {
                unified_complete: true,
                legacy_complete: true,
                upgrade_required: false,
            },
            &BTreeMap::new(),
        )
        .remove(0)
    };
    // One source-team key wins over a same-name personal key, without consent.
    assert_eq!(resolve(&store, &skill).configured_id(), Some(A));
    store.records.remove(B);
    assert_eq!(resolve(&store, &skill).configured_id(), Some(A));
    // Marketplace/personal copies and other teams keep the ordinary consent gate.
    let mut foreign = skill.clone();
    foreign.source_team_id = None;
    assert!(matches!(
        resolve(&store, &foreign).state,
        State::NeedsConsent { .. }
    ));
    foreign.source_team_id = Some(B.into());
    assert!(matches!(
        resolve(&store, &foreign).state,
        State::NeedsConsent { .. }
    ));
    // Multiple keys within the source team remain a visible choice.
    let mut duplicate = store.records[A].clone();
    duplicate.metadata.key_id = B.into();
    store.records.insert(B.into(), duplicate);
    assert!(
        matches!(resolve(&store, &skill).state, State::NeedsChoice { candidates } if candidates.len() == 2)
    );
    store.records.remove(B);
    f.key(B, true, "fake-personal");
    let personal = load(&f.home, USER).unwrap().records.remove(B).unwrap();
    store.records.insert(B.into(), personal);
    persist_selection(&mut store, &skill, "API_KEY", B);
    persist_permission(&mut store, &skill, B, "always");
    assert_eq!(resolve(&store, &skill).configured_id(), Some(B));
    store.records.remove(B);
    assert!(matches!(
        resolve(&store, &skill).state,
        State::SelectionInvalid { .. }
    ));
    persist_selection(&mut store, &skill, "API_KEY", A);
    store
        .blocked
        .entry(A.into())
        .or_default()
        .insert(skill.identity.clone());
    assert!(matches!(
        resolve(&store, &skill).state,
        State::SelectionInvalid { .. }
    ));
    // Revocation/leave removes the candidate: no silent replacement.
    store.records.remove(A);
    assert!(matches!(
        resolve(&store, &skill).state,
        State::SelectionInvalid { .. }
    ));
}
#[test]
pub(crate) fn invalid_selection_never_falls_back_even_with_one_remaining() {
    let result = decision(Some(A), &[candidate(B, true)], true);
    assert!(
        matches!(result.state,State::SelectionInvalid{previous_key_id,..} if previous_key_id==A)
    );
    assert_eq!(
        decision(Some(A), &[candidate(A, true), candidate(B, true)], true).configured_id(),
        Some(A)
    );
}
#[test]
pub(crate) fn partial_snapshot_and_pending_values_never_bind_early() {
    assert!(matches!(
        decision(None, &[candidate(A, true)], false).state,
        State::Syncing
    ));
    let mut pending = candidate(B, false);
    pending.value_ready = false;
    assert!(matches!(
        decision(None, &[candidate(A, true), pending.clone()], true).state,
        State::NeedsChoice { .. }
    ));
    assert!(matches!(
        decision(None, &[pending], true).state,
        State::Syncing
    ));
}
#[test]
pub(crate) fn consent_and_network_are_explicit_and_missing_is_nonblocking() {
    let shared = candidate(A, false);
    assert!(matches!(
        compute(
            "API_KEY",
            true,
            None,
            std::slice::from_ref(&shared),
            true,
            &BTreeSet::new(),
            &BTreeMap::new(),
            "s"
        )
        .state,
        State::NeedsConsent { .. }
    ));
    let failures = BTreeMap::from([(A.into(), "请联网确认".into())]);
    assert!(matches!(
        compute(
            "API_KEY",
            true,
            Some(A),
            &[shared],
            true,
            &BTreeSet::from([A.into()]),
            &failures,
            "s"
        )
        .state,
        State::NeedsOnline { .. }
    ));
    assert!(matches!(
        compute(
            "OTHER_KEY",
            false,
            None,
            &[],
            true,
            &BTreeSet::new(),
            &BTreeMap::new(),
            "s"
        )
        .state,
        State::Missing
    ));
}
pub(crate) struct Fixture {
    home: PathBuf,
    session: RuntimeSession,
}
impl Fixture {
    fn server(&mut self, scenario: &super::super::test_server::Scenario) {
        let mut session = serde_json::to_value(&self.session).unwrap();
        session["authToken"] = "fixture-token".into();
        self.session = serde_json::from_value(session).unwrap();
        runtime_env::write_private_json(&self.home.join("runtime/session.json"), &self.session)
            .unwrap();
        scenario.install(&self.home);
    }
    fn old_team_choice(&self) {
        runtime_env::write_private_json(&runtime_env::policy_path_at(&self.home, USER),
            &serde_json::json!({"version":1,"skills":{"alpha":{"API_KEY":{"kind":"team","teamId":B}}}})).unwrap();
    }
    fn new() -> Self {
        let home = std::env::temp_dir().join(format!("skillhub-601-{}", uuid::Uuid::new_v4()));
        let session = RuntimeSession::migration_identity(crate::spaces::Deployment::Official, USER);
        runtime_env::write_private_json(&home.join("runtime/session.json"), &session).unwrap();
        let mut store = Store::new("official", USER);
        store.migrated = true;
        store.instance_id = Some(INSTANCE.into());
        store.snapshot_at = Some("2026-11-01T00:00:00.000Z".into());
        store.authorization_ready = true;
        commit(&home, &mut store).unwrap();
        Self { home, session }
    }
    fn skill(
        &self,
        local: &str,
        id: &str,
        third_party: bool,
    ) -> (SkillHubProfile, SkillContext, EnvDeclarationSnapshot) {
        let path = crate::workspace::WorkspacePaths::identity_root(&self.home, USER)
            .join("skills")
            .join(local);
        runtime_env::ensure_private_directory(&path).unwrap();
        let profile = SkillHubProfile {
            scope: Some(crate::spaces::SidecarScope::for_session(&self.session)),
            id: Some(id.into()),
            is_own: Some(!third_party),
            source_version_id: third_party.then(|| B.into()),
            ..Default::default()
        };
        runtime_env::write_private_json(
            &path.join(".skillhub.json"),
            &crate::SkillHubJson {
                version: "1".into(),
                skillhub: Some(profile.clone()),
            },
        )
        .unwrap();
        crate::env_declaration::write_fixture(&path, &["API_KEY"]);
        let declaration = crate::env_declaration::read(&path).unwrap();
        let skill = SkillContext::new(&profile, local, USER).unwrap();
        (profile, skill, declaration)
    }
    fn context(&self) -> Context {
        Context::capture(&self.home, self.session.clone()).unwrap()
    }
    fn key(&self, id: &str, owner: bool, value: &str) {
        let mut store = load(&self.home, USER).unwrap();
        let mut meta = local_metadata(USER, id, "API_KEY", "");
        if !owner {
            meta.owner.id = OTHER.into();
            meta.is_owner = false;
            meta.sources = vec![Source::User {
                shared_by: meta.owner.clone(),
            }];
        }
        put_value(
            &self.home,
            &mut store,
            meta,
            if owner {
                SyncState::PendingUpload
            } else {
                SyncState::Synced
            },
            value,
        )
        .unwrap();
        commit(&self.home, &mut store).unwrap();
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.home);
    }
}
#[test]
pub(crate) fn status_is_readonly_and_skill_uuid_rename_and_team_context_are_stable() {
    let f = Fixture::new();
    f.key(A, true, "fake-a");
    let (profile, skill, decl) = f.skill("alpha", A, false);
    let before = fs::read(store_path(&f.home, USER)).unwrap();
    let rows = local_status_at(&f.home, USER, "alpha", &profile, &decl).unwrap();
    assert!(matches!(rows[0].state, State::Syncing));
    assert_eq!(before, fs::read(store_path(&f.home, USER)).unwrap());
    let renamed = SkillContext::new(&profile, "new-folder", USER).unwrap();
    assert_eq!(renamed.identity, skill.identity);
    let mut team = profile;
    team.team_shared_from = Some(B.into());
    assert!(SkillContext::new(&team, "alpha", USER).is_err());
    team.source_version_id = Some(B.into());
    team.server_id = Some(A.into());
    team.server_owner_id = Some(USER.into());
    team.acquisition_source = Some(crate::AcquisitionSource::Team);
    let team_context = SkillContext::new(&team, "alpha", USER).unwrap();
    assert_eq!(team_context.server["sourceTeamId"], B);
    assert_eq!(team_context.server["versionId"], B);
    assert!(team_context.server.get("localSkill").is_none());
    assert_ne!(team_context.identity, skill.identity);
}
#[test]
pub(crate) fn old_global_consent_cannot_allow_a_new_shared_record_and_once_expires() {
    let f = Fixture::new();
    f.key(A, true, "fake-a");
    f.key(B, false, "fake-b");
    let (_, skill, _) = f.skill("third", A, true);
    let mut store = load(&f.home, USER).unwrap();
    store.auto_allowed.extend([A.into(), B.into()]);
    store.owner_auto_allow = true;
    assert!(permitted(&store, &skill, A));
    assert!(!permitted(&store, &skill, B));
    store
        .allowed
        .entry(A.into())
        .or_default()
        .insert(skill.identity.clone());
    assert!(permitted(&store, &skill, A));
    store
        .once_allowed
        .entry(B.into())
        .or_default()
        .insert(skill.identity.clone(), crate::key_vault::now_ms() + 10000);
    assert!(permitted(&store, &skill, B));
    store
        .once_allowed
        .get_mut(B)
        .unwrap()
        .insert(skill.identity.clone(), 1);
    assert!(!permitted(&store, &skill, B));
}
#[test]
pub(crate) fn renamed_skill_preserves_choices_but_replaced_profile_cannot_edit_old_selection() {
    let f = Fixture::new();
    f.key(A, true, "fake-a");
    let (_, skill, _) = f.skill("alpha", A, false);
    let mut store = load(&f.home, USER).unwrap();
    persist_selection(&mut store, &skill, "API_KEY", A);
    commit(&f.home, &mut store).unwrap();
    f.skill("alpha", B, false);
    assert!(compat::fill_target(&f.home, &store, "alpha", "API_KEY")
        .unwrap_err()
        .contains("KEY_SELECTION_INVALID"));
    assert_eq!(&*read_value(&f.home, &store, A).unwrap(), "fake-a");
}
#[test]
pub(crate) fn own_library_working_copy_uses_native_declaration_context() {
    let f = Fixture::new();
    let (mut profile, _, _) = f.skill("alpha", A, false);
    profile.library_entry_id = Some(B.into());
    profile.library_account_id = Some(USER.into());
    let skill = SkillContext::new(&profile, "alpha", USER).unwrap();
    assert_eq!(skill.server, serde_json::json!({"localSkill":true}));
    assert_eq!(
        skill.selection_server,
        Some(serde_json::json!({"librarySkillId":B}))
    );
    assert!(skill.identity.contains("library"));
}
#[test]
pub(crate) fn legacy_sources_are_equal_candidates_and_selected_optional_is_not_hidden() {
    let f = Fixture::new();
    f.key(A, true, "fake-a");
    let (_, skill, mut decl) = f.skill("alpha", A, false);
    let mut legacy = candidate("legacy-team:one", false);
    legacy.source = "legacy_team".into();
    legacy.team_id = Some(B.into());
    let store = load(&f.home, USER).unwrap();
    assert!(matches!(
        calculate(
            &store,
            &skill,
            &decl,
            &[legacy.clone()],
            READY,
            &BTreeMap::new()
        )[0]
        .state,
        State::NeedsChoice { .. }
    ));
    let mut store = store;
    persist_selection(&mut store, &skill, "API_KEY", &legacy.key_id);
    decl.entries[0].required = false;
    assert!(!owned_required(&store, &skill, &decl));
    assert_eq!(
        calculate(&store, &skill, &decl, &[legacy], READY, &BTreeMap::new())[0].configured_id(),
        Some("legacy-team:one")
    );
}
#[tokio::test]
pub(crate) async fn a_and_b_inject_independent_values_and_changing_b_never_changes_a() {
    let f = Fixture::new();
    let (_, a, decl_a) = f.skill("alpha", A, false);
    let (_, b, decl_b) = f.skill("beta", B, false);
    let id_a = crate::key_vault::create_vault_key_variant_at(
        &f.home,
        USER,
        "API_KEY",
        "A",
        "fake-a",
        Some("alpha"),
        1,
    )
    .unwrap();
    let id_b = crate::key_vault::create_vault_key_variant_at(
        &f.home,
        USER,
        "API_KEY",
        "B",
        "fake-b",
        Some("beta"),
        2,
    )
    .unwrap();
    assert_ne!(id_a, id_b);
    let mut store = load(&f.home, USER).unwrap();
    assert_eq!(selection(&store, &a, "API_KEY"), Some(id_a.as_str()));
    assert_eq!(selection(&store, &b, "API_KEY"), Some(id_b.as_str()));
    persist_selection(&mut store, &a, "API_KEY", &id_a);
    persist_selection(&mut store, &b, "API_KEY", &id_b);
    commit(&f.home, &mut store).unwrap();
    for (local, decl, expected) in [("alpha", &decl_a, "fake-a"), ("beta", &decl_b, "fake-b")] {
        let values = run_at(
            &f.home,
            &crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills"),
            &f.session,
            local,
            decl,
            A,
        )
        .await
        .unwrap();
        assert_eq!(values.values.0["API_KEY"], expected);
        #[cfg(unix)]
        {
            drop(values);
            let environment = runtime_env::resolve_env_at(
                &f.home,
                &crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills"),
                &f.home.join("envs"),
                local,
            )
            .await
            .unwrap();
            assert_eq!(
                environment
                    .run(
                        "/bin/sh",
                        &["-c".into(), format!("test \"$API_KEY\" = {expected}")]
                    )
                    .unwrap(),
                0
            );
        }
        #[cfg(windows)]
        {
            drop(values);
            let environment = runtime_env::resolve_env_at(
                &f.home,
                &crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills"),
                &f.home.join("envs"),
                local,
            )
            .await
            .unwrap();
            assert_eq!(
                environment
                    .run(
                        "cmd",
                        &[
                            "/C".into(),
                            format!("if \"%API_KEY%\"==\"{expected}\" (exit 0) else (exit 1)")
                        ]
                    )
                    .unwrap(),
                0
            );
        }
    }
    let environment = runtime_env::resolve_env_at(
        &f.home,
        &crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills"),
        &f.home.join("envs"),
        "alpha",
    )
    .await
    .unwrap();
    let sidecar = crate::workspace::WorkspacePaths::identity_root(&f.home, USER)
        .join("skills")
        .join("alpha/.skillhub.json");
    let original = fs::read(&sidecar).unwrap();
    f.skill("alpha", B, false);
    let error = environment.run("must-not-spawn", &[]).unwrap_err();
    assert!(error.starts_with("ENV_CONTENT_CHANGED"), "{error}");
    fs::write(&sidecar, original).unwrap();
    let mut store = load(&f.home, USER).unwrap();
    let mut meta = store.records[&id_b].metadata.clone();
    meta.revision += 1;
    put_value(
        &f.home,
        &mut store,
        meta,
        SyncState::PendingUpload,
        "fake-b-new",
    )
    .unwrap();
    commit(&f.home, &mut store).unwrap();
    let values = run_at(
        &f.home,
        &crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills"),
        &f.session,
        "alpha",
        &decl_a,
        A,
    )
    .await
    .unwrap();
    assert_eq!(values.values.0["API_KEY"], "fake-a");
}
#[tokio::test]
pub(crate) async fn unavailable_explicit_old_team_never_rebinds_to_the_other_unique_key() {
    let mut f = Fixture::new();
    f.key(A, true, "fake-other-account");
    let (_, skill, declaration) = f.skill("alpha", A, false);
    f.old_team_choice();
    f.server(&super::super::test_server::Scenario::new(
        super::super::test_server::Mode::Capable,
    ));
    for _ in 0..2 {
        let error = run_at(
            &f.home,
            &crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills"),
            &f.session,
            "alpha",
            &declaration,
            B,
        )
        .await
        .unwrap();
        assert!(
            error.values.0.is_empty(),
            "unavailable keys must never be injected"
        );
        drop(error);
        let store = load(&f.home, USER).unwrap();
        assert_ne!(selection(&store, &skill, "API_KEY"), Some(A));
    }
}
#[tokio::test]
pub(crate) async fn explicit_old_team_inherits_consent_but_new_matching_does_not() {
    let mut f = Fixture::new();
    let (_, skill, declaration) = f.skill("alpha", A, true);
    let legacy = Candidate {
        source: "legacy_team".into(),
        team_id: Some(B.into()),
        ..candidate("legacy-team:11111111-1111-4111-8111-111111111111", false)
    };
    let mut scenario =
        super::super::test_server::Scenario::new(super::super::test_server::Mode::NoCapability);
    scenario.legacy.push(legacy.clone());
    scenario
        .values
        .insert(legacy.key_id.clone(), "fake-team".into());
    f.server(&scenario);
    f.old_team_choice();
    let run = run_at(
        &f.home,
        &crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills"),
        &f.session,
        "alpha",
        &declaration,
        B,
    )
    .await
    .unwrap();
    assert_eq!(run.values.0["API_KEY"], "fake-team");
    drop(run);
    let (_, other, other_decl) = f.skill("beta", B, true);
    let store = load(&f.home, USER).unwrap();
    assert!(permitted(&store, &skill, &legacy.key_id));
    let mut store = store;
    persist_permission(&mut store, &skill, &legacy.key_id, "once");
    commit(&f.home, &mut store).unwrap();
    let once = run_at(
        &f.home,
        &crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills"),
        &f.session,
        "alpha",
        &declaration,
        B,
    )
    .await
    .unwrap();
    drop(once);
    let error = run_at(
        &f.home,
        &crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills"),
        &f.session,
        "alpha",
        &declaration,
        B,
    )
    .await
    .unwrap();
    assert!(
        error.values.0.is_empty(),
        "unavailable keys must never be injected"
    );
    drop(error);
    assert!(matches!(
        calculate(
            &store,
            &other,
            &other_decl,
            &[legacy],
            READY,
            &BTreeMap::new()
        )[0]
        .state,
        State::NeedsConsent { .. }
    ));
}
#[test]
pub(crate) fn cached_shared_list_status_and_unselected_optional_are_readonly() {
    let f = Fixture::new();
    f.key(A, false, "fake-shared");
    let (profile, skill, mut declaration) = f.skill("alpha", A, false);
    let mut store = load(&f.home, USER).unwrap();
    persist_selection(&mut store, &skill, "API_KEY", A);
    commit(&f.home, &mut store).unwrap();
    let before = fs::read(store_path(&f.home, USER)).unwrap();
    let rows = local_status_at(&f.home, USER, "alpha", &profile, &declaration).unwrap();
    assert_eq!(rows[0].configured_id(), Some(A));
    assert!(rows[0].next_action.contains("运行前"));
    assert_eq!(before, fs::read(store_path(&f.home, USER)).unwrap());
    store.selections.clear();
    declaration.entries[0].required = false;
    assert!(matches!(
        calculate(
            &store,
            &skill,
            &declaration,
            &[],
            NOT_FRESH,
            &BTreeMap::new()
        )[0]
        .state,
        State::Syncing
    ));
}
#[tokio::test]
pub(crate) async fn selected_shared_rename_invalidates_name_without_deleting_the_asset() {
    let f = Fixture::new();
    f.key(A, false, "fake-before");
    let (_, skill, declaration) = f.skill("alpha", A, false);
    let mut ctx = f.context();
    persist_selection(&mut ctx.store, &skill, "API_KEY", A);
    commit(&f.home, &mut ctx.store).unwrap();
    let mut renamed = ctx.store.records[A].metadata.clone();
    renamed.env_name = "OTHER_KEY".into();
    renamed.revision += 1;
    let svc = service(vec![renamed]);
    let mut used = candidates(&ctx.store);
    let failures = revalidate(&mut ctx, &svc, &skill, &mut used, B)
        .await
        .unwrap();
    assert!(failures.is_empty());
    let row = calculate(&ctx.store, &skill, &declaration, &[], READY, &failures).remove(0);
    assert!(matches!(row.state, State::SelectionInvalid { .. }));
    assert_eq!(row.cause_code.as_deref(), Some("KEY_NAME_CHANGED"));
    assert_eq!(ctx.store.records[A].metadata.env_name, "OTHER_KEY");
    assert!(!ctx.store.invalidated.contains_key(A));
}
#[test]
pub(crate) fn unchanged_selection_does_not_queue_an_upload_and_missing_remote_version_fails_closed()
{
    let f = Fixture::new();
    let (mut profile, mut skill, _) = f.skill("alpha", A, false);
    skill.selection_server = Some(serde_json::json!({"serverSkillId": A,"versionId": B}));
    let mut store = load(&f.home, USER).unwrap();
    persist_selection(&mut store, &skill, "API_KEY", A);
    assert_eq!(store.selection_uploads.len(), 1);
    store.selection_uploads.clear();
    persist_selection(&mut store, &skill, "API_KEY", A);
    assert!(store.selection_uploads.is_empty());
    persist_selection(&mut store, &skill, "API_KEY", B);
    assert_eq!(store.selection_uploads.len(), 1);
    profile.acquisition_source = Some(crate::AcquisitionSource::Marketplace);
    profile.is_own = Some(false);
    profile.source_version_id = None;
    let error = SkillContext::new(&profile, "alpha", USER).err().unwrap();
    assert!(error.starts_with("KEY_SKILL_SYNC_REQUIRED"), "{error}");
}
#[tokio::test]
pub(crate) async fn optional_flag_still_checks_the_current_cloud_inventory() {
    let mut f = Fixture::new();
    f.key(A, false, "fake-unselected-shared");
    let (_, _, _) = f.skill("alpha", A, false);
    crate::env_declaration::write_fixture(
        &crate::workspace::WorkspacePaths::identity_root(&f.home, USER)
            .join("skills")
            .join("alpha"),
        &[],
    );
    fs::write(crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills").join("alpha/SKILL.md"), "---\nmetadata:\n  skillhub:\n    env:\n      - key: API_KEY\n        required: false\n---\n# optional\n").unwrap();
    f.server(&super::super::test_server::Scenario::new(
        super::super::test_server::Mode::Offline,
    ));
    let rows = status_once_at(
        &f.home,
        &crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills"),
        &f.session,
        "alpha",
    )
    .await
    .unwrap();
    assert!(matches!(rows[0].state, State::Syncing));
    assert_eq!(rows[0].cause_code.as_deref(), Some("KEY_NETWORK_ERROR"));
    assert!(super::super::test_server::Scenario::calls(&f.home)
        .iter()
        .any(|call| call == "health"));
}
#[test]
pub(crate) fn restored_authorized_metadata_clears_old_invalidation() {
    let f = Fixture::new();
    f.key(A, false, "fake-before");
    let mut store = load(&f.home, USER).unwrap();
    let metadata = store.records[A].metadata.clone();
    store.records.remove(A);
    store.invalidated.insert(A.into(), "KEY_REVOKED".into());
    merge_snapshot(
        &mut store,
        Snapshot {
            complete: true,
            snapshot_at: "2026-11-01T00:01:00.000Z".into(),
            instance_id: INSTANCE.into(),
            user_id: USER.into(),
            keys: vec![metadata],
            notices: vec![],
        },
    )
    .unwrap();
    assert!(store.records.contains_key(A));
    assert!(!store.invalidated.contains_key(A));
}
#[tokio::test]
pub(crate) async fn unit_runtime_clients_reject_real_servers_before_identity_verification() {
    let f = Fixture::new();
    let error = runtime_env::RuntimeApi::for_session(&f.session)
        .await
        .err()
        .unwrap();
    assert!(error.starts_with("TEST_SERVER_NOT_CONFIGURED"), "{error}");
    let session = RuntimeSession::migration_identity(
        crate::spaces::Deployment::Selfhost {
            origin: "https://selfhost-fixture.invalid".into(),
            initial_origin: "https://selfhost-fixture.invalid".into(),
            instance: crate::spaces::InstanceIdentity {
                id: INSTANCE.into(),
                public_key: "fixture-public".into(),
            },
        },
        USER,
    );
    let error = runtime_env::RuntimeApi::for_session(&session)
        .await
        .err()
        .unwrap();
    assert!(error.starts_with("TEST_SERVER_NOT_CONFIGURED"), "{error}");
}
pub(crate) struct Service {
    capable: bool,
    keys: Vec<KeyMetadata>,
    error: Option<&'static str>,
    full: bool,
    download_fails: bool,
    fail_value_for: Option<&'static str>,
    calls: Mutex<Vec<serde_json::Value>>,
}
impl SyncService for Service {
    async fn health(&self) -> Result<Health, String> {
        Ok(Health {
            capabilities: if self.capable {
                vec![CAPABILITY.into()]
            } else {
                vec![]
            },
            instance: Some(crate::spaces::InstanceIdentity {
                id: INSTANCE.into(),
                public_key: "fake-public".into(),
            }),
        })
    }
    async fn snapshot(&self) -> Result<Snapshot, String> {
        Ok(Snapshot {
            complete: self.full,
            snapshot_at: "2026-11-01T00:01:00.000Z".into(),
            instance_id: INSTANCE.into(),
            user_id: USER.into(),
            keys: self.keys.clone(),
            notices: vec![],
        })
    }
    async fn values(&self, keys: &[KeyMetadata]) -> Result<Values, String> {
        if self.download_fails
            || keys
                .iter()
                .any(|m| self.fail_value_for == Some(m.key_id.as_str()))
        {
            return Err("KEY_NETWORK_ERROR".into());
        }
        Ok(Values {
            values: keys
                .iter()
                .map(|m| ValueResult::Ok {
                    key_id: m.key_id.clone(),
                    revision: m.revision,
                    value: "fake-updated".into(),
                })
                .collect(),
        })
    }
    async fn create(&self, _plan: &CreatePlan) -> Result<KeyMetadata, String> {
        unreachable!()
    }
    async fn ack(&self, _ids: &[String]) -> Result<(), String> {
        Ok(())
    }
    async fn authorize(&self, _id: &str, body: &serde_json::Value) -> Result<u64, String> {
        self.calls.lock().unwrap().push(body.clone());
        if let Some(error) = self.error {
            return Err(error.into());
        }
        let revision = self.keys[0].revision;
        if body["expectedRevision"] != revision {
            return Err("409 KEY_REVISION_CHANGED".into());
        }
        Ok(revision)
    }
}
pub(crate) fn service(keys: Vec<KeyMetadata>) -> Service {
    Service {
        capable: true,
        keys,
        error: None,
        full: true,
        download_fails: false,
        fail_value_for: None,
        calls: Mutex::new(vec![]),
    }
}

#[tokio::test]
async fn source_team_default_still_authorizes_online_and_cannot_survive_runtime_denial() {
    for owner in [false, true] {
        for denial in [
            "403 KEY_REVOKED",
            "403 KEY_ACCESS_DENIED",
            "409 KEY_RUN_CONFLICT",
        ] {
            let f = Fixture::new();
            f.key(A, owner, "fake-team");
            let (_, mut skill, declaration) = f.skill("alpha", A, true);
            skill.source_team_id = Some(INSTANCE.into());
            skill.server =
                serde_json::json!({"serverSkillId": A, "versionId": B, "sourceTeamId": INSTANCE});
            let mut ctx = f.context();
            let record = ctx.store.records.get_mut(A).unwrap();
            record.metadata.sources = vec![Source::Team {
                team_id: INSTANCE.into(),
                team_name: "Origin".into(),
                shared_by: record.metadata.owner.clone(),
            }];
            let mut svc = service(vec![record.metadata.clone()]);
            assert_eq!(
                calculate(
                    &ctx.store,
                    &skill,
                    &declaration,
                    &[],
                    READY,
                    &BTreeMap::new()
                )[0]
                .configured_id(),
                Some(A)
            );
            persist_selection(&mut ctx.store, &skill, "API_KEY", A);
            commit(&f.home, &mut ctx.store).unwrap();
            let mut used = candidates(&ctx.store);
            assert!(revalidate(&mut ctx, &svc, &skill, &mut used, B)
                .await
                .unwrap()
                .is_empty());
            assert_eq!(
                svc.calls.lock().unwrap()[0]["skill"]["sourceTeamId"],
                INSTANCE
            );
            assert_eq!(svc.calls.lock().unwrap()[0]["requiredTeamId"], INSTANCE);
            svc.error = Some(denial);
            let failures = revalidate(&mut ctx, &svc, &skill, &mut used, B)
                .await
                .unwrap();
            assert!(
                calculate(&ctx.store, &skill, &declaration, &[], READY, &failures)[0]
                    .configured_id()
                    .is_none()
            );
            if denial.contains("KEY_ACCESS_DENIED") {
                let row = &calculate(&ctx.store, &skill, &declaration, &[], READY, &failures)[0];
                assert_eq!(row.cause_code.as_deref(), Some("KEY_ACCESS_DENIED"));
                assert!(failures[A].contains("来源团队"));
                assert!(ctx.store.records.contains_key(A));
                assert!(load(&f.home, USER).unwrap().records.contains_key(A));
                // Denial of this source must not revoke personal/other-team access.
                let mut other = skill.clone();
                other.source_team_id = None;
                other.requires_consent = false;
                assert!(!from_source_team(&ctx.store, &other, A));
                if owner {
                    assert!(calculate(
                        &ctx.store,
                        &other,
                        &declaration,
                        &[],
                        READY,
                        &BTreeMap::new()
                    )[0]
                    .configured_id()
                    .is_some());
                }
            }
            assert_eq!(svc.calls.lock().unwrap().len(), 2);
        }
    }
}

#[test]
fn marketplace_provenance_never_inherits_source_team_defaults() {
    let f = Fixture::new();
    let (mut profile, _, _) = f.skill("marketplace", A, true);
    profile.acquisition_source = Some(crate::AcquisitionSource::Marketplace);
    profile.team_shared_from = Some(INSTANCE.into());
    assert!(SkillContext::new(&profile, "marketplace", USER)
        .unwrap()
        .source_team_id
        .is_none());
}
#[tokio::test]
pub(crate) async fn fresh_complete_snapshot_counts_new_undownloaded_candidate_and_partial_does_not_bind(
) {
    let f = Fixture::new();
    f.key(A, true, "fake-a");
    f.key(B, false, "fake-b");
    let (_, skill, decl) = f.skill("alpha", A, false);
    let mut ctx = f.context();
    ctx.store.records.get_mut(A).unwrap().sync_state = SyncState::Synced;
    let all = ctx
        .store
        .records
        .values()
        .map(|r| r.metadata.clone())
        .collect::<Vec<_>>();
    ctx.store.records.remove(B);
    commit(&f.home, &mut ctx.store).unwrap();
    let mut svc = service(all.clone());
    svc.download_fails = true;
    assert!(refresh_candidates(&mut ctx, &svc, None).await.unwrap());
    assert!(matches!(
        calculate(&ctx.store, &skill, &decl, &[], READY, &BTreeMap::new())[0].state,
        State::NeedsChoice { .. }
    ));
    svc.full = false;
    assert!(refresh_candidates(&mut ctx, &svc, None).await.is_err());
    assert!(ctx.store.selections.is_empty());
}
#[tokio::test]
pub(crate) async fn shared_revision_refresh_authorizes_same_run_id_and_revocation_is_immediate() {
    let f = Fixture::new();
    f.key(A, false, "fake-old");
    let (_, skill, _) = f.skill("third", A, true);
    let mut ctx = f.context();
    let mut updated = ctx.store.records[A].metadata.clone();
    updated.revision = 2;
    let mut svc = service(vec![updated]);
    let mut used = candidates(&ctx.store);
    assert!(revalidate(&mut ctx, &svc, &skill, &mut used, B)
        .await
        .unwrap()
        .is_empty());
    let calls = svc.calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 2);
    assert!(calls.iter().all(|c| c["runId"] == B));
    assert_eq!(used[0].revision, 2);
    svc.error = Some("403 KEY_REVOKED");
    revalidate(&mut ctx, &svc, &skill, &mut used, B)
        .await
        .unwrap();
    assert!(!load(&f.home, USER).unwrap().records.contains_key(A));
}
#[tokio::test]
pub(crate) async fn shared_network_failure_keeps_cache_while_owner_never_authorizes_for_statistics()
{
    let f = Fixture::new();
    f.key(A, false, "fake-old");
    f.key(B, true, "fake-owned");
    let (_, skill, _) = f.skill("alpha", A, false);
    let mut ctx = f.context();
    let mut svc = service(vec![ctx.store.records[A].metadata.clone()]);
    svc.error = Some("KEY_NETWORK_ERROR");
    let mut used = candidates(&ctx.store);
    let failures = revalidate(&mut ctx, &svc, &skill, &mut used, B)
        .await
        .unwrap();
    assert!(failures.contains_key(A));
    assert!(!failures.contains_key(B));
    assert_eq!(svc.calls.lock().unwrap().len(), 1);
    assert!(load(&f.home, USER).unwrap().records.contains_key(A));
}
#[tokio::test]
pub(crate) async fn run_without_current_snapshot_never_binds_cached_sole_owner() {
    let f = Fixture::new();
    f.key(A, true, "fake-a");
    let (_, _, decl) = f.skill("alpha", A, false);
    let before = fs::read(store_path(&f.home, USER)).unwrap();
    let error = run_at(
        &f.home,
        &crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills"),
        &f.session,
        "alpha",
        &decl,
        B,
    )
    .await
    .unwrap();
    assert!(
        error.values.0.is_empty(),
        "unavailable keys must never be injected"
    );
    drop(error);
    assert_eq!(before, fs::read(store_path(&f.home, USER)).unwrap());
}

#[tokio::test]
pub(crate) async fn missing_choice_and_consent_never_prevent_other_ready_variables() {
    let f = Fixture::new();
    f.key(A, true, "fake-ready");
    let (_, skill, _) = f.skill("alpha", A, false);
    fs::write(crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills").join("alpha/SKILL.md"), "---\nmetadata:\n  skillhub:\n    env:\n      - key: API_KEY\n      - key: OTHER_KEY\n        required: true\n---\n").unwrap();
    let declaration = crate::env_declaration::read(
        &crate::workspace::WorkspacePaths::identity_root(&f.home, USER)
            .join("skills")
            .join("alpha"),
    )
    .unwrap();
    let mut store = load(&f.home, USER).unwrap();
    persist_selection(&mut store, &skill, "API_KEY", A);
    commit(&f.home, &mut store).unwrap();
    let result = run_at(
        &f.home,
        &crate::workspace::WorkspacePaths::identity_root(&f.home, USER).join("skills"),
        &f.session,
        "alpha",
        &declaration,
        B,
    )
    .await
    .unwrap();
    assert_eq!(result.values.0["API_KEY"], "fake-ready");
    assert!(!result.values.0.contains_key("OTHER_KEY"));
}
