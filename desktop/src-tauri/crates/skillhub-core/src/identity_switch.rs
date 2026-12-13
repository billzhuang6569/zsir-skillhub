//! Recoverable disk projection transaction. Callers hold the exclusive session lease;
//! no network, skill lock acquisition or nested session lease is allowed here.
use crate::{
    deployments,
    runtime_env::{self, RuntimeSession},
    spaces::SidecarScope,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
};

pub fn account_switch_report() -> Result<Option<AccountSwitchReport>, String> {
    let home = crate::skillhub_dir();
    let file = home.join("runtime/account-switch-report.json");
    if !file.exists() {
        return Ok(None);
    }
    let report: AccountSwitchReport = runtime_env::read_private_json(&file)?;
    let current = runtime_env::runtime_session_snapshot_at(&home)?;
    Ok((report.generation == current.generation()).then_some(report))
}

#[cfg(test)]
thread_local! { static FAIL_AT: std::cell::Cell<Option<&'static str>> = const { std::cell::Cell::new(None) }; }
pub(crate) fn checkpoint(phase: &str) -> Result<(), String> {
    #[cfg(test)]
    if FAIL_AT.with(|at| at.get() == Some(phase)) {
        return Err(format!("Injected crash: {phase}"));
    }
    let _ = phase;
    Ok(())
}

#[derive(Clone, Default, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountSwitchReport {
    pub skills_count: usize,
    pub active_links_count: usize,
    pub waiting_count: usize,
    pub conflicts_count: usize,
    pub pending_download_count: usize,
    pub refresh_running_agents: bool,
    pub generation: u64,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Journal {
    version: u8,
    from_scope: SidecarScope,
    from_generation: u64,
    to_scope: SidecarScope,
    to_generation: u64,
    phase: String,
    links: Vec<deployments::ManagedLink>,
}

pub(crate) fn path(home: &Path) -> PathBuf {
    home.join("runtime/switch-deployment-journal.json")
}
pub fn pending(home: &Path) -> bool {
    fs::symlink_metadata(path(home)).is_ok()
}

pub fn same_identity(a: &RuntimeSession, b: &RuntimeSession) -> bool {
    SidecarScope::for_session(a) == SidecarScope::for_session(b)
}

pub fn lease_at(home: &Path) -> Result<runtime_env::ExclusiveSessionLease, String> {
    lease_with_budget_at(home, crate::workspace_busy::WAIT, || false)
}

pub fn lease_with_budget_at(
    home: &Path,
    budget: std::time::Duration,
    cancelled: impl Fn() -> bool,
) -> Result<runtime_env::ExclusiveSessionLease, String> {
    crate::workspace_busy::wait(
        crate::workspace_busy::WorkspaceBusy::Session,
        budget,
        cancelled,
        || runtime_env::try_exclusive_session_lease_at(home),
    )
}

pub fn prepare(
    home: &Path,
    source: Option<&RuntimeSession>,
    target: &RuntimeSession,
) -> Result<(), String> {
    prepare_at(
        home,
        &crate::user_home_dir().ok_or("Cannot find home directory")?,
        source,
        target,
    )
}

pub(crate) fn prepare_at(
    home: &Path,
    user_home: &Path,
    source: Option<&RuntimeSession>,
    target: &RuntimeSession,
) -> Result<(), String> {
    prepare_with_migration_at(home, user_home, source, target, true)
}

pub fn prepare_without_workspace_migration(
    home: &Path,
    source: Option<&RuntimeSession>,
    target: &RuntimeSession,
) -> Result<(), String> {
    prepare_with_migration_at(
        home,
        &crate::user_home_dir().ok_or("Cannot find home directory")?,
        source,
        target,
        false,
    )
}

pub(crate) fn prepare_with_migration_at(
    home: &Path,
    user_home: &Path,
    source: Option<&RuntimeSession>,
    target: &RuntimeSession,
    migrate: bool,
) -> Result<(), String> {
    let Some(source) = source else { return Ok(()) };
    if same_identity(source, target) {
        return Ok(());
    }
    if pending(home) {
        return Err("An identity switch needs recovery. Restart SkillHub.".into());
    }
    if migrate {
        crate::workspace_migration::migrate_at(home, user_home, source)?;
    } else if crate::workspace_migration::has_owned_legacy_sources(home, source)? {
        return Err("Open SkillHub to upgrade this workspace before updating its session".into());
    }
    let _lock = crate::spaces::try_lock(home, "deployments.lock")?
        .ok_or("Deployments busy; retry switching")?;
    deployments::verify_switch_sources_at(home, user_home, source)?;
    let state = deployments::bootstrap_at(home, user_home, source)?;
    let mut skill_locks = Vec::new();
    for id in state
        .managed_links
        .iter()
        .map(|link| &link.skill_id)
        .collect::<BTreeSet<_>>()
    {
        skill_locks.push(
            crate::skill_lock::try_lock_skill_dir_at(home, id)?
                .ok_or("Skill is being updated; retry switching")?,
        );
    }
    // Bootstrap is persisted only once. Existing intent and source assets are never changed.
    let journal = Journal {
        version: 1,
        from_scope: SidecarScope::for_session(source),
        from_generation: source.generation(),
        to_scope: SidecarScope::for_session(target),
        to_generation: target.generation(),
        phase: "deactivating".into(),
        links: state.managed_links.clone(),
    };
    runtime_env::write_private_json(&path(home), &journal)?;
    deployments::retire_origins_at(home, source, &state)?;
    checkpoint("journal")?;
    for link in &journal.links {
        // Fail closed: journal remains and session is not committed on any unlink failure.
        deployments::detach_at(home, user_home, source, link)?;
        checkpoint("detached")?;
    }
    Ok(())
}

pub fn finish(home: &Path, current: &RuntimeSession) -> Result<AccountSwitchReport, String> {
    if !pending(home) {
        return Ok(AccountSwitchReport {
            generation: current.generation(),
            ..Default::default()
        });
    }
    finish_at(
        home,
        &crate::user_home_dir().ok_or("Cannot find home directory")?,
        &crate::detect_agents(),
        current,
    )
}

pub(crate) fn finish_at(
    home: &Path,
    user_home: &Path,
    agents: &[crate::AgentInfo],
    current: &RuntimeSession,
) -> Result<AccountSwitchReport, String> {
    finish_with_migration_at(home, user_home, agents, current, true)
}

pub fn finish_without_workspace_migration(
    home: &Path,
    current: &RuntimeSession,
) -> Result<AccountSwitchReport, String> {
    finish_with_migration_at(
        home,
        &crate::user_home_dir().ok_or("Cannot find home directory")?,
        &crate::detect_agents(),
        current,
        false,
    )
}

pub(crate) fn finish_with_migration_at(
    home: &Path,
    user_home: &Path,
    agents: &[crate::AgentInfo],
    current: &RuntimeSession,
    migrate: bool,
) -> Result<AccountSwitchReport, String> {
    let mut report = AccountSwitchReport {
        generation: current.generation(),
        ..Default::default()
    };
    if !pending(home) {
        return Ok(report);
    }
    let mut journal: Journal = runtime_env::read_private_json(&path(home))?;
    if journal.version != 1 {
        return Err("Unsupported identity switch journal".into());
    }
    let scope = SidecarScope::for_session(current);
    if scope != journal.to_scope && scope != journal.from_scope {
        return Err("Identity switch journal does not match the session".into());
    }
    if (scope == journal.to_scope && current.generation() != journal.to_generation)
        || (scope == journal.from_scope
            && current.generation() != journal.from_generation
            && current.generation() != journal.to_generation)
    {
        return Err("Identity switch journal generation does not match the session".into());
    }
    let _lock = crate::spaces::try_lock(home, "deployments.lock")?
        .ok_or("Deployments busy; restart SkillHub")?;
    journal.phase = "activating".into();
    runtime_env::write_private_json(&path(home), &journal)?;
    checkpoint("activating")?;
    if migrate {
        crate::workspace_migration::migrate_at(home, user_home, current)?;
    }
    let mut state = deployments::load_at(home, user_home, current)?;
    let rows = deployments::reconcile_at(home, user_home, current, agents, &mut state, false)?;
    checkpoint("reconciled")?;
    let mut skills = BTreeSet::new();
    let mut downloads = BTreeSet::new();
    for row in rows {
        use deployments::Observation::*;
        match row.state {
            Active => {
                skills.insert(row.asset_key);
                report.active_links_count += 1;
            }
            WaitingForAgent => report.waiting_count += 1,
            PendingDownload => {
                downloads.insert(row.asset_key);
            }
            UnmanagedConflict | ProjectionBroken => report.conflicts_count += 1,
            _ => {}
        }
    }
    report.skills_count = skills.len();
    report.pending_download_count = downloads.len();
    report.refresh_running_agents = !journal.links.is_empty();
    runtime_env::write_private_json(&home.join("runtime/account-switch-report.json"), &report)?;
    fs::remove_file(path(home)).map_err(|e| e.to_string())?;
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::deployments::{tests::Fixture, Intent};

    #[test]
    fn session_writer_waits_for_normal_readers_and_times_out_without_mutation() {
        use std::time::{Duration, Instant};
        for hold_ms in [200, 500] {
            let f = Fixture::new();
            let reader = runtime_env::acquire_current_session_lease_at(&f.root, &f.session)
                .unwrap()
                .unwrap();
            let root = f.root.clone();
            let (started, ready) = std::sync::mpsc::channel();
            let writer = std::thread::spawn(move || {
                started.send(()).unwrap();
                let now = Instant::now();
                let lease = lease_at(&root).unwrap();
                (lease, now.elapsed())
            });
            ready.recv().unwrap();
            std::thread::sleep(Duration::from_millis(hold_ms));
            drop(reader);
            let (lease, elapsed) = writer.join().unwrap();
            assert!(elapsed >= Duration::from_millis(hold_ms - 25));
            drop(lease);
        }
        let f = Fixture::new();
        let before = fs::read(f.root.join("runtime/session.json")).unwrap();
        let _reader = runtime_env::acquire_current_session_lease_at(&f.root, &f.session)
            .unwrap()
            .unwrap();
        let error = lease_with_budget_at(&f.root, Duration::from_millis(250), || false)
            .err()
            .unwrap();
        assert_eq!(
            crate::workspace_busy::WorkspaceBusy::classify(&error),
            Some(crate::workspace_busy::WorkspaceBusy::Session)
        );
        assert_eq!(
            fs::read(f.root.join("runtime/session.json")).unwrap(),
            before
        );
        assert_eq!(
            lease_with_budget_at(&f.root, Duration::from_secs(5), || true)
                .err()
                .unwrap(),
            "Workspace operation canceled"
        );
    }

    fn target(f: &Fixture) -> RuntimeSession {
        runtime_env::new_space_session_at(
            &f.root,
            crate::spaces::Deployment::Official,
            Some(("fixture.token", &uuid::Uuid::new_v4().to_string())),
            f.session.generation(),
        )
        .unwrap()
    }

    #[test]
    fn deactivation_interruption_rolls_back_from_stable_source_without_changing_intent() {
        let f = Fixture::new();
        f.legacy_link("claude", "demo");
        let state = deployments::bootstrap_at(&f.root, &f.home, &f.session).unwrap();
        let before = serde_json::to_vec(&state).unwrap();
        prepare_at(&f.root, &f.home, Some(&f.session), &target(&f)).unwrap();
        assert!(pending(&f.root));
        assert!(!f.slot("claude", "demo").exists());
        assert!(!f.session.is_sync_pending());
        let restored = finish_at(&f.root, &f.home, &f.agents, &f.session).unwrap();
        assert_eq!(restored.skills_count, 1);
        assert_eq!(restored.active_links_count, 1);
        assert!(!pending(&f.root));
        assert!(f.slot("claude", "demo").exists());
        // Intent is unchanged even though the verified generation has advanced.
        let after = deployments::load_at(&f.root, &f.home, &f.session).unwrap();
        let before: deployments::Deployments = serde_json::from_slice(&before).unwrap();
        assert_eq!(
            serde_json::to_value(after.assets).unwrap(),
            serde_json::to_value(before.assets).unwrap()
        );
        assert_eq!(
            finish_at(&f.root, &f.home, &f.agents, &f.session)
                .unwrap()
                .active_links_count,
            0
        );
    }

    #[test]
    fn activation_interruption_recovers_and_counts_one_skill_with_two_actual_links() {
        let f = Fixture::new();
        f.legacy_link("claude", "demo");
        let target = target(&f);
        f.skill("target", &target, Some("entry-target"));
        let mut desired = deployments::load_at(&f.root, &f.home, &target).unwrap();
        let asset = desired.assets.get_mut("entry:entry-target").unwrap();
        asset.agents.insert("claude".into(), Intent::Enabled);
        asset.agents.insert("codex".into(), Intent::Enabled);
        let mut missing = asset.clone();
        missing.skill_id = "missing".into();
        missing.slot = "missing".into();
        desired.assets.insert("entry:missing".into(), missing);
        deployments::save_at(&f.root, &target, &desired).unwrap();
        prepare_at(&f.root, &f.home, Some(&f.session), &target).unwrap();
        runtime_env::write_space_session_at(&f.root, &target).unwrap();
        // A crash after Stable session write but before activating-journal write.
        let report = finish_at(&f.root, &f.home, &f.agents, &target).unwrap();
        assert_eq!(report.skills_count, 1);
        assert_eq!(report.active_links_count, 2);
        assert_eq!(report.pending_download_count, 1);
        assert!(report.refresh_running_agents);
        assert!(!f.slot("claude", "demo").exists());
        assert!(f.slot("claude", "target").exists());
        assert!(f.slot("codex", "target").exists());
        assert!(!pending(&f.root));
    }

    #[test]
    fn renewal_never_creates_a_journal_or_detaches_links() {
        let f = Fixture::new();
        f.legacy_link("claude", "demo");
        let target = runtime_env::new_space_session_at(
            &f.root,
            f.session.deployment().clone(),
            Some(("renewed.token", f.session.user_id())),
            f.session.generation(),
        )
        .unwrap();
        prepare_at(&f.root, &f.home, Some(&f.session), &target).unwrap();
        assert!(!pending(&f.root));
        assert!(f.slot("claude", "demo").exists());
    }

    #[test]
    fn stable_cli_startup_always_recovers_an_unfinished_journal() {
        let f = Fixture::new();
        let target = target(&f);
        prepare_at(&f.root, &f.home, Some(&f.session), &target).unwrap();
        assert!(pending(&f.root));
        assert!(!runtime_env::read_session_for_recovery_at(&f.root)
            .unwrap()
            .is_sync_pending());
        crate::spaces::recover_cli_startup(&f.root).unwrap();
        assert!(!pending(&f.root));
    }

    #[test]
    fn busy_skill_or_session_refuses_switch_without_committing_the_target() {
        let f = Fixture::new();
        f.legacy_link("claude", "demo");
        let skill = crate::skill_lock::lock_skill_dir_at(&f.root, "demo").unwrap();
        assert!(prepare_at(&f.root, &f.home, Some(&f.session), &target(&f)).is_err());
        assert!(f.slot("claude", "demo").exists());
        assert!(!pending(&f.root));
        drop(skill);
        let lease = runtime_env::acquire_current_session_lease_at(&f.root, &f.session)
            .unwrap()
            .unwrap();
        assert!(lease_at(&f.root).is_err());
        drop(lease);
        assert!(lease_at(&f.root).is_ok());
        assert_eq!(
            runtime_env::read_session_for_recovery_at(&f.root).unwrap(),
            f.session
        );
    }

    #[test]
    fn every_deployment_journal_phase_can_be_replayed_after_an_injected_crash() {
        for phase in ["journal", "detached", "activating", "reconciled"] {
            let f = Fixture::new();
            f.legacy_link("claude", "demo");
            let target = target(&f);
            FAIL_AT.with(|at| at.set(Some(phase)));
            let result = prepare_at(&f.root, &f.home, Some(&f.session), &target);
            if matches!(phase, "journal" | "detached") {
                assert!(result.is_err());
            } else {
                result.unwrap();
                runtime_env::write_space_session_at(&f.root, &target).unwrap();
                assert!(finish_at(&f.root, &f.home, &f.agents, &target).is_err());
            }
            FAIL_AT.with(|at| at.set(None));
            let current = runtime_env::read_session_for_recovery_at(&f.root).unwrap();
            finish_at(&f.root, &f.home, &f.agents, &current).unwrap();
            assert!(!pending(&f.root));
            assert_eq!(
                f.slot("claude", "demo").exists(),
                current.user_id() == f.session.user_id()
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn an_old_link_that_cannot_be_unlinked_blocks_session_commit_and_can_roll_back() {
        use std::os::unix::fs::PermissionsExt;
        let f = Fixture::new();
        f.legacy_link("claude", "demo");
        let parent = f.slot("claude", "demo").parent().unwrap().to_path_buf();
        fs::set_permissions(&parent, fs::Permissions::from_mode(0o500)).unwrap();
        let result = prepare_at(&f.root, &f.home, Some(&f.session), &target(&f));
        fs::set_permissions(&parent, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(result.is_err());
        assert!(pending(&f.root));
        assert_eq!(
            runtime_env::read_session_for_recovery_at(&f.root).unwrap(),
            f.session
        );
        finish_at(&f.root, &f.home, &f.agents, &f.session).unwrap();
        assert!(f.slot("claude", "demo").exists());
    }
}
