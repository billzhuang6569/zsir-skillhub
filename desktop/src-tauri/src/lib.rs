pub use skillhub_core::*;
use tauri::{Emitter, Manager};
pub mod app_links;
pub mod avatar_upload;
pub mod catalog_publish;
pub mod catalog_session;
pub mod commands;
pub mod deployments;
pub mod donation;
pub mod guest_import;
pub mod identity_switch;
pub mod library_organizer;
pub mod library_sync;
pub mod local_inference;
pub mod local_storage;
pub mod media;
pub mod migration;
pub mod onboarding;
pub mod operation_runner;
pub mod portal_auth;
pub mod public_release_history;
pub mod runtime_env;
pub mod server_request;
pub mod spaces;
pub mod team_keys;
pub mod unified_keys;
// ── Tauri app entry point ──────────────────────────────────────────────────────────────────────────────

fn app_context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let onboarding_evidence = onboarding::StartupEvidence(onboarding::capture(&skillhub_dir()));
    let builder = tauri::Builder::default()
        .manage(onboarding_evidence)
        .register_asynchronous_uri_scheme_protocol(
            "skillhub-media",
            |context, request, responder| {
                media::respond(context.app_handle().clone(), request, responder);
            },
        )
        .manage(app_links::PendingDeepLinks::default())
        .manage(operation_runner::Driver::default())
        .manage(std::sync::Arc::new(migration::Jobs::default()))
        .manage(std::sync::Arc::new(
            server_request::SpaceRegistry::from_runtime()
                .expect("invalid compiled server configuration"),
        ))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_deep_link::init());
    #[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
        app_links::enqueue_deep_links(app, args);
    }));
    let app = builder
        .setup(|app| {
            tauri::Manager::manage(
                app,
                spaces::start_app(&skillhub_dir()).map_err(anyhow::Error::msg)?,
            );
            spaces::observe_session(app.handle().clone());
            deployments::observe(app.handle().clone());
            app_links::setup(app)?;
            ensure_skillhub_dirs()?;
            operation_runner::start(app.handle().clone());
            if commands::source_edits::cleanup_team_previews().is_err() {
                eprintln!("SkillHub: temporary team preview cleanup deferred until next startup");
            }
            // Older builds aggregated every Skill secret into one shell file.
            // Retire only files that carry SkillHub's marker; values continue
            // to live per Skill and are injected into an explicit CLI session.
            commands::retire_legacy_active_env().map_err(anyhow::Error::msg)?;
            // Discover interrupted Marketplace swaps before projection refresh.
            // The refresh path skips those Skill ids so a crash-recovery pair is
            // never mistaken for a user edit during application startup.
            let _ = commands::discover_interrupted_marketplace_replacements();
            // The Manager is a bundled system protocol, not a removable user
            // asset. Startup recreates its canonical files and Agent
            // projections if they were deleted or modified outside SkillHub.
            let _ = commands::repair_system_manager();
            // A single conflicting projection or pre-existing CLI name must
            // be visible as a repairable status, never prevent the GUI from
            // opening. Each projection records its own conflict marker.
            let _ = commands::refresh_installed_projections();
            // One-time per-Skill → personal key vault migration (#253) for
            // the current runtime identity; idempotent, never blocks startup.
            if let Some(user_id) = runtime_env::active_runtime_user_id() {
                let _ = key_vault::ensure_vault_migrated_at(&skillhub_dir(), &envs_dir(), &user_id);
            }
            tauri::async_runtime::spawn(async {
                let _ = runtime_env::recheck_runtime_cli().await;
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            deployments::deployment_snapshot,
            deployments::deployment_reconcile,
            deployments::deployment_batch,
            deployments::deployment_set_policy,
            identity_switch::account_switch_report,
            local_storage::local_storage_overview,
            local_storage::local_storage_clear,
            local_storage::local_storage_quarantine,
            guest_import::reopen_guest_import,
            onboarding::onboarding_evidence,
            operation_runner::operation_enqueue,
            operation_runner::operation_enqueue_share,
            operation_runner::operation_jobs,
            operation_runner::operation_cancel,
            operation_runner::operation_retry,
            operation_runner::operation_share_state,
            operation_runner::operation_avatar_preview,
            operation_runner::operation_avatar_identity,
            operation_runner::operation_wake,
            local_inference::local_inference_probe,
            local_inference::worker::local_inference_worker_configure,
            local_inference::worker::local_inference_worker_status,
            local_inference::local_inference_run,
            local_inference::local_inference_cancel,
            server_request::current_space,
            public_release_history::fetch_public_release_history,
            public_release_history::public_release_history_status,
            server_request::test_space_connection,
            app_links::normalize_invite_server,
            server_request::begin_space_switch,
            server_request::commit_space_switch,
            server_request::cancel_space_switch,
            media::current_media_space,
            server_request::auth_state,
            server_request::clear_auth_session,
            guest_import::inspect_guest_import_candidates,
            guest_import::import_guest_workspace_to_current_account,
            guest_import::keep_guest_workspace,
            server_request::list_remembered_accounts,
            server_request::remembered_account_spaces,
            server_request::switch_remembered_account,
            server_request::cancel_remembered_account_switch,
            server_request::forget_remembered_account,
            server_request::import_legacy_auth,
            server_request::server_request,
            server_request::cancel_server_request,
            avatar_upload::pick_and_upload_avatar,
            avatar_upload::pick_avatar_source,
            app_links::read_clipboard_text,
            app_links::take_pending_deep_links,
            portal_auth::start_yitan_portal_auth,
            portal_auth::start_catalog_login,
            portal_auth::cancel_catalog_login,
            catalog_session::catalog_session_status,
            catalog_session::catalog_logout,
            catalog_publish::catalog_publish,
            catalog_publish::catalog_submission_status,
            portal_auth::cancel_yitan_portal_auth,
            portal_auth::open_yitan_account_portal,
            commands::get_local_skills,
            commands::get_local_skill,
            commands::get_unmanaged_agent_skills,
            commands::skill_library_fingerprint,
            commands::open_agent_skill_dir,
            commands::open_agent_skill_conflict,
            commands::preflight_install_skill,
            commands::install_skill,
            commands::uninstall_skill,
            commands::unmanage::preflight_unmanage_skill,
            commands::unmanage::unmanage_skill,
            commands::delete_managed_skill,
            commands::list_trash_items_async,
            commands::restore_trash_item,
            commands::open_trash_item,
            commands::enable_skill,
            commands::force_rebuild_skill_projection,
            commands::disable_skill,
            commands::preflight_import_skill,
            commands::import_skill,
            commands::open_skill_dir,
            commands::get_skill_versions,
            commands::create_skill_snapshot,
            commands::create_skill_snapshot_with_version,
            commands::get_skill_version_state,
            library_sync::record_skill_formal_version,
            commands::frozen_version::freeze_skill_version,
            commands::frozen_version::package_frozen_skill_version,
            commands::frozen_version::save_frozen_skill_version,
            commands::frozen_version::release_frozen_skill_version,
            commands::restore_skill_version,
            commands::get_skill_diff,
            commands::get_skill_working_diff,
            commands::detect_env_vars,
            commands::detect_env_var_suggestions,
            commands::get_installed_agents,
            commands::read_skill_md,
            commands::inspect_skill_markdown,
            commands::read_skill_file,
            commands::get_skill_tree,
            commands::update_skill_profile,
            commands::ensure_skill_avatar_identity,
            commands::source_edits::get_skill_source_diff,
            commands::source_edits::get_skill_package_diff,
            commands::source_edits::get_skill_package_file_diffs,
            commands::source_edits::get_skill_working_file_diffs,
            commands::source_edits::save_skill_as_personal,
            commands::source_edits::discard_skill_source_changes,
            commands::cache_skill_avatar,
            commands::read_avatar_parking,
            commands::write_avatar_parking,
            commands::set_skill_env,
            commands::delete_skill_env,
            commands::list_vault_keys,
            commands::get_key_vault_settings,
            commands::list_env_backups,
            commands::reveal_env_backups,
            commands::delete_env_backups,
            commands::set_vault_key,
            commands::create_vault_key_variant,
            commands::set_vault_key_variant_label,
            commands::set_vault_default_variant,
            commands::convert_skill_override_to_variant,
            commands::delete_vault_key,
            commands::set_key_auto_allow,
            commands::set_vault_key_aliases,
            commands::suggest_vault_key_alias,
            commands::grant_key_access,
            commands::list_last_run_failures,
            commands::list_run_history,
            commands::clear_run_history,
            commands::clear_last_run_failure,
            commands::revoke_key_access,
            commands::set_vault_key_skill_access,
            commands::list_key_consent_requests,
            commands::dismiss_key_consent_request,
            commands::sync_env_dependencies,
            commands::read_skill_env_declaration,
            commands::declare_skill_env,
            commands::read_env_declarations,
            commands::write_env_declarations,
            commands::check_shell_integration,
            commands::disable_legacy_shell_integration,
            commands::create_skill_package,
            commands::import_skill_package,
            commands::rollback_marketplace_replacement,
            runtime_env::get_skill_env_source_policy,
            runtime_env::set_skill_env_source,
            runtime_env::provide_personal_env_to_team,
            team_keys::list_team_keys,
            unified_keys::list_unified_keys,
            unified_keys::set_unified_key_tags,
            unified_keys::sync_unified_keys,
            unified_keys::create_unified_key,
            unified_keys::create_unified_key_from_existing,
            unified_keys::update_unified_key,
            unified_keys::delete_unified_key,
            unified_keys::share_unified_key,
            unified_keys::unshare_unified_key,
            unified_keys::confirm_legacy_key_upload,
            unified_keys::key_resolver::resolve_skill_keys,
            unified_keys::ui::unified_key_ui_context,
            unified_keys::ui::unified_key_usage,
            unified_keys::ui::unified_key_leave_impact,
            unified_keys::key_resolver::select_skill_key,
            unified_keys::key_resolver::use_skill_key,
            unified_keys::recovery::reset_unified_key_cache,
            unified_keys::recovery::restore_key_backup,
            unified_keys::recovery::rotate_vault_data_key,
            unified_keys::recovery::export_vault_data_key,
            unified_keys::recovery::delete_key_recovery,
            unified_keys::recovery::vault_key_generations,
            donation::donation_create_order,
            donation::donation_get_order,
            team_keys::put_team_key,
            team_keys::delete_team_key,
            team_keys::set_team_key_exclusion,
            team_keys::set_team_key_aliases,
            team_keys::team_key_usage,
            runtime_env::get_runtime_cli_status,
            runtime_env::get_runtime_cli_storage,
            runtime_env::cleanup_runtime_cli,
            runtime_env::recheck_runtime_cli,
            library_sync::library_sync_run,
            library_sync::library_sync_status,
            library_sync::library_list_entries,
            library_sync::library_join_local,
            library_sync::library_delete_from_account,
            library_sync::library_author_asset,
            library_sync::library_share_preflight,
            library_sync::library_restore_entry,
            library_organizer::organizer_load,
            library_organizer::organizer_save,
            migration::migration_snapshot_begin,
            migration::migration_set_choices,
            migration::migration_run,
            migration::migration_cancel,
            migration::migration_status,
            migration::migration_report,
            migration::migration_list,
            migration::migration_key_names,
        ])
        .build(app_context())
        .expect("error while building tauri application");
    app.run(|app, event| {
        if matches!(
            event,
            tauri::RunEvent::ExitRequested { .. } | tauri::RunEvent::Exit
        ) {
            // Let Tauri retain the original exit code / RESTART_EXIT_CODE.
            // macOS Cmd+Q / Apple Event quit can bypass ExitRequested entirely.
            skillhub_core::local_inference::worker::cleanup_exit(&host_services(app));
        }
    });
}

fn host_services(app: &tauri::AppHandle) -> skillhub_core::host::HostServices {
    let handle = app.clone();
    skillhub_core::host::HostServices {
        registry: app
            .state::<std::sync::Arc<skillhub_core::server_request::SpaceRegistry>>()
            .inner()
            .clone(),
        jobs: app
            .state::<std::sync::Arc<skillhub_core::migration::Jobs>>()
            .inner()
            .clone(),
        events: std::sync::Arc::new(move |event, payload| {
            let _ = handle.emit(event, payload);
        }),
    }
}

#[cfg(test)]
pub mod channel_tests {
    use super::official_channel::*;
    #[test]
    fn compiled_updater_and_identity_match_embedded_tauri_context() {
        let context = crate::app_context();
        let config = context.config();
        let updater = &config.plugins.0["updater"];
        assert_eq!(updater["pubkey"], COMPILED.updater.pubkey);
        assert_eq!(
            updater["endpoints"],
            serde_json::json!([COMPILED.updater.endpoint])
        );
        assert_eq!(
            config.plugins.0["deep-link"]["desktop"]["schemes"],
            serde_json::json!([DEEP_LINK_SCHEME])
        );
        assert_eq!(
            config.identifier,
            if CHANNEL == "dev" {
                "com.yitan.skillhub.dev"
            } else {
                "com.yitan.skillhub"
            }
        );
    }
}
