use super::*;

#[test]
fn full_inventory_reads_each_agent_root_once_for_fifty_and_five_hundred_assets() {
    use std::time::{Duration, Instant};
    for count in [50, 500] {
        let f = Fixture::new();
        for index in 0..count {
            let id = format!("indexed-{index}");
            f.skill(&id, &f.session, None);
            f.legacy_link("claude", &id);
        }
        let lease = runtime_env::acquire_current_session_lease_at(&f.root, &f.session)
            .unwrap()
            .unwrap();
        let root = f.root.clone();
        let (started, ready) = std::sync::mpsc::channel();
        let writer = std::thread::spawn(move || {
            let now = Instant::now();
            started.send(()).unwrap();
            let lease = crate::identity_switch::lease_with_budget_at(
                &root,
                Duration::from_secs(60),
                || false,
            )
            .unwrap();
            (lease, now.elapsed())
        });
        ready.recv().unwrap();
        let now = Instant::now();
        let inventory = Inventory::capture(&f.root, &f.home, &f.session).unwrap();
        let state = load_indexed_at(&f.root, &f.home, &f.session, &inventory).unwrap();
        verify_switch_sources_indexed_at(&f.root, &f.home, &f.session, &inventory).unwrap();
        let held = now.elapsed();
        assert_eq!(
            inventory.directory_reads,
            crate::managed_projection_dirs()
                .into_iter()
                .collect::<std::collections::BTreeSet<_>>()
                .len()
        );
        assert_eq!(inventory.links.values().map(Vec::len).sum::<usize>(), count);
        assert_eq!(state.managed_links.len(), count);
        drop(lease);
        let (lease, waited) = writer.join().unwrap();
        drop(lease);
        eprintln!(
            "O08 assets={count} directory_reads={} shared_hold_ms={} switch_wait_ms={}",
            inventory.directory_reads,
            held.as_millis(),
            waited.as_millis()
        );
    }
}

#[test]
fn inventory_is_discovery_only_and_replaced_entries_cannot_be_detached() {
    let f = Fixture::new();
    f.legacy_link("claude", "demo");
    let inventory = Inventory::capture(&f.root, &f.home, &f.session).unwrap();
    let state = load_indexed_at(&f.root, &f.home, &f.session, &inventory).unwrap();
    let link = state
        .managed_links
        .iter()
        .find(|link| link.agent_key == "claude")
        .unwrap();
    crate::platform_fs::remove_link(&f.slot("claude", "demo")).unwrap();
    fs::create_dir(f.slot("claude", "demo")).unwrap();
    fs::write(f.slot("claude", "demo").join("keep.txt"), "user content").unwrap();
    assert!(detach_at(&f.root, &f.home, &f.session, link).is_err());
    assert!(load_indexed_at(&f.root, &f.home, &f.session, &inventory)
        .unwrap()
        .managed_links
        .is_empty());
    assert_eq!(
        fs::read_to_string(f.slot("claude", "demo").join("keep.txt")).unwrap(),
        "user content"
    );
}

fn cli_projection_output(snapshot: Snapshot, enabled: bool) -> crate::cli::CliCommandOutput {
    let outcome =
        commands::ProjectionOutcome::from_snapshot(snapshot, "demo", "claude", enabled).unwrap();
    crate::cli_lifecycle::projection_apply_output(
        if enabled {
            "skill enable apply"
        } else {
            "skill disable apply"
        },
        outcome,
    )
}

#[cfg(unix)]
#[test]
fn cli_projection_failures_report_actual_state_and_reconcile_saved_intent() {
    use std::os::unix::fs::PermissionsExt;
    for enabled in [false, true] {
        let f = Fixture::new();
        if !enabled {
            f.legacy_link("claude", "demo");
        }
        save_at(&f.root, &f.session, &f.state()).unwrap();
        let parent = f.slot("claude", "demo").parent().unwrap().to_path_buf();
        fs::create_dir_all(&parent).unwrap();
        fs::set_permissions(&parent, fs::Permissions::from_mode(0o500)).unwrap();
        let snapshot = batch_at(
            &f.root,
            &f.home,
            &f.session,
            &f.agents,
            vec!["demo".into()],
            vec!["claude".into()],
            enabled,
        )
        .unwrap();
        fs::set_permissions(&parent, fs::Permissions::from_mode(0o700)).unwrap();
        let output = cli_projection_output(snapshot, enabled);
        assert_eq!(output.exit_code(), crate::cli::EXIT_CONFLICT);
        let json: serde_json::Value = serde_json::from_str(output.json()).unwrap();
        assert_eq!(json["ok"], false);
        assert_eq!(json["data"]["applied"], false);
        assert_eq!(json["data"]["pendingRecovery"], true);
        if enabled {
            assert!(json["data"]["enabled"].is_null());
        } else {
            assert_eq!(json["data"]["enabled"], true);
        }
        assert_eq!(
            json["data"]["desired"],
            if enabled { "enabled" } else { "disabled" }
        );
        assert_eq!(
            json["data"]["state"],
            if enabled {
                "projection_broken"
            } else {
                "disabled_residual"
            }
        );
        assert!(json["error"]["message"]
            .as_str()
            .is_some_and(|s| !s.is_empty()));
        let recovered = current_at(&f.root, &f.home, &f.session, &f.agents, false).unwrap();
        let outcome = recovered
            .rows
            .into_iter()
            .find(|row| row.skill_id == "demo" && row.agent_key == "claude")
            .unwrap();
        assert_eq!(
            outcome.state,
            if enabled {
                Observation::Active
            } else {
                Observation::Off
            }
        );
    }
}

#[test]
fn cli_waiting_for_agent_is_pending_without_a_false_applied_receipt() {
    let f = Fixture::new();
    let snapshot = batch_at(
        &f.root,
        &f.home,
        &f.session,
        &[],
        vec!["demo".into()],
        vec!["claude".into()],
        true,
    )
    .unwrap();
    let output = cli_projection_output(snapshot, true);
    let json: serde_json::Value = serde_json::from_str(output.json()).unwrap();
    assert_eq!(output.exit_code(), 0);
    assert_eq!(json["data"]["applied"], false);
    assert_eq!(json["data"]["pendingRecovery"], true);
    assert_eq!(json["data"]["state"], "waiting_for_agent");
    assert!(json["data"]["error"].is_null());
}

#[test]
fn cli_shared_agent_directory_conflict_preserves_the_existing_skill() {
    let f = Fixture::new();
    fs::create_dir_all(f.slot("claude", "demo")).unwrap();
    fs::write(f.slot("claude", "demo").join("SKILL.md"), "external skill").unwrap();
    let snapshot = batch_at(
        &f.root,
        &f.home,
        &f.session,
        &f.agents,
        vec!["demo".into()],
        vec!["claude".into()],
        true,
    )
    .unwrap();
    let output = cli_projection_output(snapshot, true);
    assert_eq!(output.exit_code(), crate::cli::EXIT_CONFLICT);
    assert!(output.json().contains("unmanaged_conflict"));
    assert_eq!(
        fs::read_to_string(f.slot("claude", "demo").join("SKILL.md")).unwrap(),
        "external skill"
    );
}

#[test]
fn env_request_origin_errors_keep_one_structured_envelope_and_valid_origins_keep_the_guard() {
    let f = Fixture::new();
    let profile = profile_for_session(&f.root, "demo", &f.session).unwrap();
    let origin = projection_origin("demo", &profile).unwrap();
    let base = vec![
        "env",
        "request",
        "--skill-id",
        "demo",
        "--key",
        "API_KEY",
        "--json",
    ];
    for (scope, asset) in [
        (Some(origin.workspace_scope.as_str()), None),
        (Some("stale"), Some(origin.asset_id.as_str())),
    ] {
        let mut args = base.iter().map(|arg| arg.to_string()).collect::<Vec<_>>();
        if let Some(scope) = scope {
            args.extend(["--workspace-scope".into(), scope.into()]);
        }
        if let Some(asset) = asset {
            args.extend(["--asset-id".into(), asset.into()]);
        }
        let error = guarded_cli_args_at(&args, &f.root).err().unwrap();
        let output = crate::cli_operations::origin_failure(&args, error);
        assert_eq!(output.exit_code(), crate::cli::EXIT_CONFLICT);
        assert_eq!(output.json().lines().count(), 1);
        let json: serde_json::Value = serde_json::from_str(output.json()).unwrap();
        assert_eq!(json["command"], "env request");
        assert_eq!(json["error"]["code"], "WORKSPACE_IDENTITY_MISMATCH");
        assert_eq!(json["ok"], false);
    }
    let mut args = base.iter().map(|arg| arg.to_string()).collect::<Vec<_>>();
    args.extend([
        "--workspace-scope".into(),
        origin.workspace_scope,
        "--asset-id".into(),
        origin.asset_id,
    ]);
    let (clean, lease) = guarded_cli_args_at(&args, &f.root).unwrap();
    assert_eq!(clean, base);
    assert!(runtime_env::try_exclusive_session_lease_at(&f.root)
        .unwrap()
        .is_none());
    drop(lease);
    assert!(runtime_env::try_exclusive_session_lease_at(&f.root)
        .unwrap()
        .is_some());
}

#[test]
fn targeted_toggle_observations_and_list_dto_agree_without_locking_other_skills() {
    let f = Fixture::new();
    f.skill("other", &f.session, Some("other-entry"));
    save_at(&f.root, &f.session, &f.state()).unwrap();
    let _unrelated = crate::skill_lock::lock_skill_dir_at(&f.root, "other").unwrap();
    for enabled in [true, false, true] {
        let snapshot = batch_at(
            &f.root,
            &f.home,
            &f.session,
            &f.agents,
            vec!["demo".into()],
            vec!["claude".into()],
            enabled,
        )
        .unwrap();
        assert_eq!(snapshot.rows.len(), 1);
        assert_eq!(snapshot.rows[0].asset_key, "entry:entry-demo");
        assert_eq!(
            snapshot.rows[0].state,
            if enabled {
                Observation::Active
            } else {
                Observation::Off
            }
        );
        assert_eq!(
            fs::symlink_metadata(f.slot("claude", "demo")).is_ok(),
            enabled
        );
        let list = skill_agent_states_at(&f.root, &f.home, &f.session, "demo")
            .unwrap()
            .unwrap();
        assert_eq!(list["claude"].as_deref(), enabled.then_some("on"));
        let current = current_at(&f.root, &f.home, &f.session, &f.agents, true).unwrap();
        assert_eq!(
            current
                .rows
                .iter()
                .find(|row| row.skill_id == "demo" && row.agent_key == "claude")
                .unwrap()
                .state,
            snapshot.rows[0].state
        );
        assert_eq!(
            read_ledger_at(&f.root, &f.session).unwrap().assets["entry:entry-demo"].agents
                ["claude"],
            if enabled {
                Intent::Enabled
            } else {
                Intent::Disabled
            }
        );
    }
    let next = runtime_env::new_space_session_at(
        &f.root,
        crate::spaces::Deployment::Official,
        Some(("next.fixture", &uuid::Uuid::new_v4().to_string())),
        f.session.generation(),
    )
    .unwrap();
    runtime_env::write_space_session_at(&f.root, &next).unwrap();
    assert!(batch_at(
        &f.root,
        &f.home,
        &f.session,
        &f.agents,
        vec!["demo".into()],
        vec!["claude".into()],
        false
    )
    .is_err());
}

#[test]
fn queued_snapshot_releases_session_barrier_and_rejects_changed_generation() {
    let f = Fixture::new();
    let held = crate::spaces::try_lock(&f.root, "deployments.lock")
        .unwrap()
        .unwrap();
    let root = f.root.clone();
    let home = f.home.clone();
    let session = f.session.clone();
    let worker = std::thread::spawn(move || current_at(&root, &home, &session, &[], true));
    std::thread::sleep(std::time::Duration::from_millis(200));
    let started = std::time::Instant::now();
    let lease = crate::identity_switch::lease_with_budget_at(
        &f.root,
        std::time::Duration::from_secs(1),
        || false,
    )
    .unwrap();
    assert!(started.elapsed() < std::time::Duration::from_secs(1));
    let next = runtime_env::new_space_session_at(
        &f.root,
        crate::spaces::Deployment::Official,
        Some(("fixture.next", f.session.user_id())),
        f.session.generation(),
    )
    .unwrap();
    runtime_env::write_space_session_at(&f.root, &next).unwrap();
    drop(lease);
    drop(held);
    assert_eq!(worker.join().unwrap().err().unwrap(), crate::spaces::STALE);
}

#[test]
pub(crate) fn empty_existing_ledger_recovers_verified_links_without_overwriting_disabled_intent() {
    let f = Fixture::new();
    let empty = Deployments {
        assets: BTreeMap::new(),
        ..f.state()
    };
    save_at(&f.root, &f.session, &empty).unwrap();
    f.legacy_link("claude", "demo");
    let mut recovered = f.state();
    assert_eq!(
        claude(&f.reconcile(&mut recovered, true)).state,
        Observation::Active
    );
    recovered
        .assets
        .get_mut("entry:entry-demo")
        .unwrap()
        .agents
        .insert("claude".into(), Intent::Disabled);
    save_at(&f.root, &f.session, &recovered).unwrap();
    let mut disabled = f.state();
    assert_eq!(
        claude(&f.reconcile(&mut disabled, true)).intent,
        Intent::Disabled
    );
    f.reconcile(&mut disabled, false);
    assert!(!f.slot("claude", "demo").exists());
}

#[test]
pub(crate) fn guest_pool_is_scanned_even_with_empty_ledger_and_unmanaged_files_stay_external() {
    let mut f = Fixture::new();
    crate::runtime_env::test_sessions::sign_out(&f.root);
    f.session = runtime_env::runtime_session_snapshot_at(&f.root).unwrap();
    f.skill("demo", &f.session, None);
    let empty = Deployments {
        assets: BTreeMap::new(),
        ..f.state()
    };
    save_at(&f.root, &f.session, &empty).unwrap();
    let external = f.slot("claude", "external");
    fs::create_dir_all(&external).unwrap();
    fs::write(external.join("SKILL.md"), "Original external files").unwrap();
    let mut state = f.state();
    let rows = f.reconcile(&mut state, true);
    assert_eq!(claude(&rows).state, Observation::Off);
    assert!(rows.iter().all(|row| row.skill_id == "demo"));
    assert_eq!(
        fs::read_to_string(external.join("SKILL.md")).unwrap(),
        "Original external files"
    );
}

#[test]
pub(crate) fn lost_owner_proof_for_a_previously_verified_link_blocks_switch() {
    let f = Fixture::new();
    f.legacy_link("claude", "demo");
    bootstrap_at(&f.root, &f.home, &f.session).unwrap();
    fs::write(
        crate::workspace::WorkspacePaths::new(&f.root, &f.session)
            .unwrap()
            .skills()
            .join("demo/.skillhub.json"),
        "broken",
    )
    .unwrap();
    assert!(verify_switch_sources_at(&f.root, &f.home, &f.session).is_err());
    assert!(f.slot("claude", "demo").exists());
}

pub(crate) struct Fixture {
    pub root: PathBuf,
    pub home: PathBuf,
    pub session: RuntimeSession,
    pub agents: Vec<AgentInfo>,
}

impl Fixture {
    pub fn new() -> Self {
        let root =
            std::env::temp_dir().join(format!("skillhub-deployments-{}", uuid::Uuid::new_v4()));
        let home = root.join("user-home");
        fs::create_dir_all(&home).unwrap();
        let user = uuid::Uuid::new_v4().to_string();
        crate::runtime_env::test_sessions::sign_in(&root, &user);
        let session = runtime_env::runtime_session_snapshot_at(&root).unwrap();
        let agents = ["claude", "codex"]
            .into_iter()
            .map(|key| AgentInfo {
                key: key.into(),
                name: key.into(),
                dir: String::new(),
                detected: true,
                detection_source: crate::AgentDetectionSource::Cli,
                skills_status: crate::AgentSkillsStatus::Ready,
                detection_state: crate::AgentDetectionState::Detected,
                detection_issues: vec![],
            })
            .collect();
        let fixture = Self {
            root,
            home,
            session,
            agents,
        };
        fixture.skill("demo", &fixture.session, Some("entry-demo"));
        fixture
    }

    pub fn skill(&self, id: &str, session: &RuntimeSession, entry: Option<&str>) {
        let path = crate::workspace::WorkspacePaths::new(&self.root, session)
            .unwrap()
            .skills()
            .join(id);
        runtime_env::ensure_private_directory(&path).unwrap();
        fs::write(
            path.join("SKILL.md"),
            "---\nname: demo\ndescription: Fixture\n---\n# Demo\n",
        )
        .unwrap();
        let profile = SkillHubProfile {
            id: Some(id.into()),
            name: Some(id.into()),
            scope: Some(SidecarScope::for_session(session)),
            library_entry_id: entry.map(str::to_string),
            library_account_id: Some(session.user_id().into()),
            ..Default::default()
        };
        runtime_env::write_private_json(
            &path.join(".skillhub.json"),
            &crate::SkillHubJson {
                version: "1".into(),
                skillhub: Some(profile),
            },
        )
        .unwrap();
    }

    pub fn state(&self) -> Deployments {
        load_at(&self.root, &self.home, &self.session).unwrap()
    }
    pub fn slot(&self, agent: &str, id: &str) -> PathBuf {
        agent_slot(&self.home, agent, id).unwrap()
    }
    pub fn legacy_link(&self, agent: &str, id: &str) {
        let slot = self.slot(agent, id);
        fs::create_dir_all(slot.parent().unwrap()).unwrap();
        let managed = crate::workspace::WorkspacePaths::new(&self.root, &self.session)
            .unwrap()
            .skills();
        let source = if managed.join(id).exists() {
            managed.join(id)
        } else {
            fs::read_dir(self.root.join("accounts"))
                .unwrap()
                .filter_map(Result::ok)
                .map(|entry| entry.path().join("skills").join(id))
                .find(|path| path.exists())
                .unwrap()
        };
        create_link(&source, &slot).unwrap();
    }
    pub fn reconcile(&self, state: &mut Deployments, dry: bool) -> Vec<Row> {
        reconcile_at(
            &self.root,
            &self.home,
            &self.session,
            &self.agents,
            state,
            dry,
        )
        .unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

pub(crate) fn claude(rows: &[Row]) -> &Row {
    rows.iter()
        .find(|row| row.agent_key == "claude" && row.skill_id == "demo")
        .unwrap()
}

#[test]
pub(crate) fn six_states_are_observed_and_nonmanaged_data_is_never_changed() {
    let f = Fixture::new();
    let mut state = f.state();
    state
        .assets
        .get_mut("entry:entry-demo")
        .unwrap()
        .agents
        .insert("claude".into(), Intent::Enabled);
    assert_eq!(
        claude(&f.reconcile(&mut state, true)).state,
        Observation::MissingLink
    );
    let mut unavailable = f.agents.clone();
    unavailable[0].detected = false;
    let rows = reconcile_at(
        &f.root,
        &f.home,
        &f.session,
        &unavailable,
        &mut state,
        false,
    )
    .unwrap();
    assert_eq!(claude(&rows).state, Observation::WaitingForAgent);
    assert!(!f.slot("claude", "demo").parent().unwrap().exists());
    assert_eq!(
        claude(&f.reconcile(&mut state, false)).state,
        Observation::Active
    );
    assert!(f.slot("claude", "demo").join("SKILL.md").exists());
    state
        .assets
        .get_mut("entry:entry-demo")
        .unwrap()
        .agents
        .insert("claude".into(), Intent::Disabled);
    assert_eq!(
        claude(&f.reconcile(&mut state, true)).state,
        Observation::DisabledResidual
    );
    f.reconcile(&mut state, false);
    assert!(fs::symlink_metadata(f.slot("claude", "demo")).is_err());
    fs::create_dir_all(f.slot("claude", "demo")).unwrap();
    fs::write(f.slot("claude", "demo").join("user.txt"), "untouched").unwrap();
    assert_eq!(
        claude(&f.reconcile(&mut state, false)).state,
        Observation::UnmanagedOnly
    );
    state
        .assets
        .get_mut("entry:entry-demo")
        .unwrap()
        .agents
        .insert("claude".into(), Intent::Enabled);
    assert_eq!(
        claude(&f.reconcile(&mut state, false)).state,
        Observation::UnmanagedConflict
    );
    assert_eq!(
        fs::read_to_string(f.slot("claude", "demo").join("user.txt")).unwrap(),
        "untouched"
    );
}

#[test]
pub(crate) fn bootstrap_proves_legacy_links_and_excludes_manager_and_unknown_owners() {
    let f = Fixture::new();
    f.legacy_link("claude", "demo");
    f.skill(crate::system_skill::SYSTEM_MANAGER_ID, &f.session, None);
    f.legacy_link("claude", crate::system_skill::SYSTEM_MANAGER_ID);
    let other = RuntimeSession::migration_identity(
        crate::spaces::Deployment::Official,
        &uuid::Uuid::new_v4().to_string(),
    );
    f.skill("other", &other, None);
    f.legacy_link("claude", "other");
    let state = bootstrap_at(&f.root, &f.home, &f.session).unwrap();
    assert_eq!(state.assets.len(), 1);
    assert_eq!(state.managed_links.len(), 1);
    assert_eq!(state.managed_links[0].generation, "demo");
    assert_eq!(
        state.assets["entry:entry-demo"].agents["claude"],
        Intent::Enabled
    );
    detach_at(&f.root, &f.home, &f.session, &state.managed_links[0]).unwrap();
    assert!(f.slot("claude", "other").exists());
    assert!(f
        .slot("claude", crate::system_skill::SYSTEM_MANAGER_ID)
        .exists());
}

#[test]
pub(crate) fn ledger_tampering_and_replaced_slots_cannot_delete_other_assets() {
    let f = Fixture::new();
    f.legacy_link("claude", "demo");
    let state = f.state();
    let mut record = state.managed_links[0].clone();
    record.slot = "../outside".into();
    assert!(detach_at(&f.root, &f.home, &f.session, &record).is_err());
    let record = &state.managed_links[0];
    crate::platform_fs::remove_link(&f.slot("claude", "demo")).unwrap();
    fs::create_dir_all(f.slot("claude", "demo")).unwrap();
    assert!(detach_at(&f.root, &f.home, &f.session, record).is_err());
    assert!(f.slot("claude", "demo").is_dir());
    assert!(agent_slot(&f.home, "claude-code", "demo").is_err());
}

#[test]
pub(crate) fn batch_reconciliation_never_repairs_outside_its_requested_subset() {
    let f = Fixture::new();
    f.skill("hidden", &f.session, Some("entry-hidden"));
    let mut state = f.state();
    for asset in state.assets.values_mut() {
        asset.agents.insert("claude".into(), Intent::Enabled);
    }
    let targets = [("demo".into(), "claude".into())].into_iter().collect();
    reconcile_scoped_at(
        &f.root,
        &f.home,
        &f.session,
        &f.agents,
        &mut state,
        false,
        Some(&targets),
    )
    .unwrap();
    assert!(f.slot("claude", "demo").exists());
    assert!(!f.slot("claude", "hidden").exists());
}

#[test]
pub(crate) fn old_cached_origin_is_rejected_before_same_name_new_account_keys_can_resolve() {
    let f = Fixture::new();
    let profile = commands::library_read_profile_readonly(
        &crate::workspace::WorkspacePaths::new(&f.root, &f.session)
            .unwrap()
            .skills()
            .join("demo"),
    )
    .unwrap();
    let origin = projection_origin("demo", &profile).unwrap();
    validate_origin_at(&f.root, "demo", &origin).unwrap();
    let other = uuid::Uuid::new_v4().to_string();
    crate::runtime_env::test_sessions::sign_in(&f.root, &other);
    let session = runtime_env::runtime_session_snapshot_at(&f.root).unwrap();
    f.skill("demo", &session, Some("entry-demo"));
    fs::write(
        crate::workspace::WorkspacePaths::new(&f.root, &f.session)
            .unwrap()
            .skills()
            .join("demo/marker.txt"),
        "B-VALUE-NOT-A-SECRET",
    )
    .unwrap();
    assert!(validate_origin_at(&f.root, "demo", &origin)
        .unwrap_err()
        .contains("WORKSPACE_IDENTITY_MISMATCH"));
    let new = projection_origin(
        "demo",
        &commands::library_read_profile_readonly(
            &crate::workspace::WorkspacePaths::new(&f.root, &session)
                .unwrap()
                .skills()
                .join("demo"),
        )
        .unwrap(),
    )
    .unwrap();
    assert_ne!(origin.workspace_scope, new.workspace_scope);
    validate_origin_at(&f.root, "demo", &new).unwrap();
}

#[test]
pub(crate) fn stable_entry_identity_survives_local_rename_and_disabled_tombstone_survives_reload() {
    let f = Fixture::new();
    let mut state = f.state();
    state
        .assets
        .get_mut("entry:entry-demo")
        .unwrap()
        .agents
        .insert("claude".into(), Intent::Disabled);
    save_at(&f.root, &f.session, &state).unwrap();
    fs::rename(
        crate::workspace::WorkspacePaths::new(&f.root, &f.session)
            .unwrap()
            .skills()
            .join("demo"),
        crate::workspace::WorkspacePaths::new(&f.root, &f.session)
            .unwrap()
            .skills()
            .join("renamed"),
    )
    .unwrap();
    let state = f.state();
    assert_eq!(state.assets["entry:entry-demo"].skill_id, "renamed");
    assert_eq!(
        state.assets["entry:entry-demo"].agents["claude"],
        Intent::Disabled
    );
}

#[test]
pub(crate) fn default_policy_only_sets_unset_intent_for_detected_confirmed_agents() {
    let f = Fixture::new();
    let mut state = f.state();
    let policy = DevicePolicy {
        auto_enable_mode: AutoEnableMode::DefaultAgents,
        default_agents: vec!["claude".into(), "codex".into()],
    };
    state
        .assets
        .get_mut("entry:entry-demo")
        .unwrap()
        .agents
        .insert("claude".into(), Intent::Disabled);
    apply_policy(&mut state, "demo", &policy, &f.agents);
    assert_eq!(
        state.assets["entry:entry-demo"].agents["claude"],
        Intent::Disabled
    );
    assert_eq!(
        state.assets["entry:entry-demo"].agents["codex"],
        Intent::Enabled
    );
    for _ in 0..3 {
        apply_policy(&mut state, "demo", &policy, &f.agents);
    }
    assert_eq!(
        state.assets["entry:entry-demo"].agents["claude"],
        Intent::Disabled
    );
    let asset = state.assets.get_mut("entry:entry-demo").unwrap();
    asset.agents.clear();
    let mut agents = f.agents.clone();
    agents[0].detected = false;
    agents[1].skills_status = crate::AgentSkillsStatus::Unconfirmed;
    apply_policy(&mut state, "demo", &policy, &agents);
    assert!(state.assets["entry:entry-demo"].agents.is_empty());
}

#[test]
fn reconcile_reads_changed_device_policy_and_preserves_disabled_across_reloads() {
    let f = Fixture::new();
    let mut state = f.state();
    state
        .assets
        .get_mut("entry:entry-demo")
        .unwrap()
        .agents
        .insert("claude".into(), Intent::Disabled);
    save_at(&f.root, &f.session, &state).unwrap();
    let policy = DevicePolicy {
        auto_enable_mode: AutoEnableMode::DefaultAgents,
        default_agents: vec!["claude".into(), "codex".into()],
    };
    runtime_env::write_private_json(
        &f.root.join("runtime/device-deployment-policy.json"),
        &policy,
    )
    .unwrap();
    let before = fs::read(path(&f.root, &f.session)).unwrap();
    let mut preview = f.state();
    f.reconcile(&mut preview, true);
    assert_eq!(fs::read(path(&f.root, &f.session)).unwrap(), before);
    assert!(!f.slot("codex", "demo").exists());
    for _ in 0..2 {
        let mut state = f.state();
        f.reconcile(&mut state, false);
        assert_eq!(
            state.assets["entry:entry-demo"].agents["claude"],
            Intent::Disabled
        );
        assert_eq!(
            state.assets["entry:entry-demo"].agents["codex"],
            Intent::Enabled
        );
        assert!(!f.slot("claude", "demo").exists());
        assert!(f.slot("codex", "demo").exists());
    }
}

#[test]
pub(crate) fn binding_a_local_asset_to_library_keeps_its_disabled_tombstone() {
    let f = Fixture::new();
    f.skill("local-one", &f.session, None);
    let mut state = f.state();
    state
        .assets
        .get_mut("local:local-one")
        .unwrap()
        .agents
        .insert("claude".into(), Intent::Disabled);
    save_at(&f.root, &f.session, &state).unwrap();
    f.skill("local-one", &f.session, Some("new-entry"));
    let state = f.state();
    assert_eq!(
        state.assets["entry:new-entry"].agents["claude"],
        Intent::Disabled
    );
    assert!(!state.assets.contains_key("local:local-one"));
}

#[test]
pub(crate) fn bootstrap_inventories_old_named_slots_and_reconcile_safely_retires_them() {
    let f = Fixture::new();
    f.legacy_link("claude", "demo");
    let mut profile = commands::library_read_profile_readonly(
        &crate::workspace::WorkspacePaths::new(&f.root, &f.session)
            .unwrap()
            .skills()
            .join("demo"),
    )
    .unwrap();
    profile.name = Some("renamed-slot".into());
    commands::library_write_profile(
        &crate::workspace::WorkspacePaths::new(&f.root, &f.session)
            .unwrap()
            .skills()
            .join("demo"),
        &profile,
    )
    .unwrap();
    let mut state = f.state();
    assert_eq!(state.managed_links[0].slot, "demo");
    assert_eq!(state.assets["entry:entry-demo"].slot, "renamed-slot");
    f.reconcile(&mut state, false);
    assert!(!f.slot("claude", "demo").exists());
    assert!(f.slot("claude", "renamed-slot").exists());
}

#[test]
pub(crate) fn legacy_shared_agent_root_is_inventoried_without_json_absolute_paths() {
    let f = Fixture::new();
    let Some(relative) = crate::legacy_managed_projection_dirs().into_iter().next() else {
        return;
    };
    let slot = f.home.join(relative).join("old-slot");
    fs::create_dir_all(slot.parent().unwrap()).unwrap();
    create_link(
        &crate::workspace::WorkspacePaths::new(&f.root, &f.session)
            .unwrap()
            .skills()
            .join("demo"),
        &slot,
    )
    .unwrap();
    let state = f.state();
    let link = state
        .managed_links
        .iter()
        .find(|link| link.legacy_root)
        .unwrap();
    assert_eq!(link.agent_key, "codex");
    detach_at(&f.root, &f.home, &f.session, link).unwrap();
    assert!(fs::symlink_metadata(slot).is_err());
}

#[test]
pub(crate) fn unbound_legacy_calls_are_rejected_after_an_identity_collision_even_without_agent_environment_signals(
) {
    let f = Fixture::new();
    retire_origins_at(&f.root, &f.session, &f.state()).unwrap();
    reject_ambiguous_origin_at(&f.root, "demo").unwrap();
    let user = uuid::Uuid::new_v4().to_string();
    crate::runtime_env::test_sessions::sign_in(&f.root, &user);
    let target = runtime_env::runtime_session_snapshot_at(&f.root).unwrap();
    f.skill("demo", &target, Some("entry-demo"));
    assert!(reject_ambiguous_origin_at(&f.root, "demo")
        .unwrap_err()
        .contains("WORKSPACE_IDENTITY_MISMATCH"));
}

#[test]
pub(crate) fn reconcile_never_writes_a_disabled_intent_for_a_never_configured_skill() {
    let f = Fixture::new();
    let mut state = f.state();
    f.reconcile(&mut state, false);
    let rows = f.reconcile(&mut state, false);
    let row = claude(&rows);
    assert_eq!(row.intent, Intent::Unset);
    assert_eq!(row.state, Observation::Off);
    assert!(state.assets.values().all(|asset| asset
        .agents
        .values()
        .all(|intent| *intent != Intent::Disabled)));
}

#[test]
pub(crate) fn deployment_lock_wait_outlasts_a_short_holder_and_times_out_when_held() {
    let f = Fixture::new();
    let held = crate::spaces::try_lock(&f.root, "deployments.lock")
        .unwrap()
        .unwrap();
    let root = f.root.clone();
    let waiter = std::thread::spawn(move || {
        lock_with_wait(&root, std::time::Duration::from_secs(5), "busy").map(|_| ())
    });
    std::thread::sleep(std::time::Duration::from_millis(150));
    drop(held);
    assert!(waiter.join().unwrap().is_ok());
    let _held = crate::spaces::try_lock(&f.root, "deployments.lock")
        .unwrap()
        .unwrap();
    assert_eq!(
        lock_with_wait(&f.root, std::time::Duration::from_millis(100), "busy").err(),
        Some(crate::workspace_busy::WorkspaceBusy::Deployments.message())
    );
}

/// Replace the Agent slot with a link whose target directory no longer exists.
fn dangle(f: &Fixture, target: &Path) {
    let slot = f.slot("claude", "demo");
    crate::platform_fs::remove_link(&slot).unwrap();
    fs::create_dir_all(target).unwrap();
    create_link(target, &slot).unwrap();
    fs::remove_dir_all(target).unwrap();
    assert!(fs::symlink_metadata(&slot).is_ok());
    assert!(fs::metadata(&slot).is_err());
}

fn own_generation_target(f: &Fixture) -> PathBuf {
    crate::workspace::WorkspacePaths::new(&f.root, &f.session)
        .unwrap()
        .projections()
        .join("demo")
        .join(format!("generation-{}", uuid::Uuid::new_v4()))
}

#[test]
pub(crate) fn dangling_skillhub_projection_is_removed_instead_of_blocking_detach() {
    let f = Fixture::new();
    f.legacy_link("claude", "demo");
    let record = f.state().managed_links[0].clone();
    dangle(&f, &own_generation_target(&f));
    detach_at(&f.root, &f.home, &f.session, &record).unwrap();
    assert!(fs::symlink_metadata(f.slot("claude", "demo")).is_err());
    // Idempotent: a second pass sees the slot gone.
    detach_at(&f.root, &f.home, &f.session, &record).unwrap();
}

#[test]
pub(crate) fn dangling_foreign_links_and_real_directories_are_still_protected() {
    let f = Fixture::new();
    f.legacy_link("claude", "demo");
    let record = f.state().managed_links[0].clone();
    // Dangling link into a user-owned location is not SkillHub's.
    dangle(&f, &f.home.join("user-notes/demo"));
    assert!(detach_at(&f.root, &f.home, &f.session, &record).is_err());
    assert!(fs::symlink_metadata(f.slot("claude", "demo")).is_ok());
    // Dangling link into another Skill's projection is not this Skill's.
    let other = crate::workspace::WorkspacePaths::new(&f.root, &f.session)
        .unwrap()
        .projections()
        .join("other")
        .join(format!("generation-{}", uuid::Uuid::new_v4()));
    dangle(&f, &other);
    assert!(detach_at(&f.root, &f.home, &f.session, &record).is_err());
    assert!(fs::symlink_metadata(f.slot("claude", "demo")).is_ok());
    // A real directory is never touched.
    crate::platform_fs::remove_link(&f.slot("claude", "demo")).unwrap();
    fs::create_dir_all(f.slot("claude", "demo")).unwrap();
    fs::write(f.slot("claude", "demo").join("mine.txt"), "keep").unwrap();
    assert!(detach_at(&f.root, &f.home, &f.session, &record).is_err());
    assert!(f.slot("claude", "demo").join("mine.txt").is_file());
}

#[test]
pub(crate) fn a_dangling_projection_does_not_block_the_account_switch() {
    let f = Fixture::new();
    f.legacy_link("claude", "demo");
    let record = f.state().managed_links[0].clone();
    dangle(&f, &own_generation_target(&f));
    verify_switch_sources_at(&f.root, &f.home, &f.session).unwrap();
    detach_at(&f.root, &f.home, &f.session, &record).unwrap();
}

/// Windows links are junctions; the dangling-junction case must behave like
/// the Unix symlink case, including the junction ownership proof.
#[cfg(windows)]
#[test]
pub(crate) fn dangling_junction_is_recognised_removed_and_foreign_junctions_are_kept() {
    let f = Fixture::new();
    f.legacy_link("claude", "demo");
    let record = f.state().managed_links[0].clone();
    let slot = f.slot("claude", "demo");
    dangle(&f, &f.home.join("user-notes/demo"));
    assert!(junction::exists(&slot).unwrap_or(false));
    assert!(!dangling_owned_link(&slot, &f.root, &f.session, "demo"));
    assert!(detach_at(&f.root, &f.home, &f.session, &record).is_err());
    assert!(fs::symlink_metadata(&slot).is_ok());
    // `dangle` replaces the foreign junction with one into our own projection area.
    dangle(&f, &own_generation_target(&f));
    assert!(junction::exists(&slot).unwrap_or(false));
    assert!(dangling_owned_link(&slot, &f.root, &f.session, "demo"));
    detach_at(&f.root, &f.home, &f.session, &record).unwrap();
    assert!(fs::symlink_metadata(&slot).is_err());
}
