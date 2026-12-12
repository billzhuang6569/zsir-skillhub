//! On-demand account acquisition and device-local handoff/deployment controls.
use crate::cli::{CliAccountState, CliCommandOutput, CliErrorCode, EXIT_CONFLICT};
use crate::deployments::{AutoEnableMode, DevicePolicy};
use crate::library_sync::{self, api::LibraryApi, engine::AccountGuard, SyncError, SyncReport};
use serde_json::{json, Value};
use std::collections::BTreeSet;

pub const USAGE: &str = concat!(
    "用法：\n",
    "  skillhub skill cloud-list [--json]\n",
    "  skillhub skill pull (--entry-id <id> [--entry-id <id> ...] | --all) [--json]\n",
    "  skillhub skill unmanage preflight --skill-id <id> --agent <key> [--agent <key> ...] [--json]\n",
    "  skillhub skill unmanage apply --skill-id <id> --agent <key> [--agent <key> ...] --plan-digest <digest> [--json]\n",
    "  skillhub agent policy show [--json]\n",
    "  skillhub agent policy set --mode library-only|default-agents [--agent <key> ...] [--json]"
);

#[derive(Debug, PartialEq, Eq)]
enum Command {
    List,
    Pull(Option<Vec<String>>),
    Unmanage {
        skill: String,
        agents: Vec<String>,
        digest: Option<String>,
    },
    PolicyShow,
    PolicySet {
        mode: AutoEnableMode,
        agents: Vec<String>,
    },
}

pub(crate) fn recognizes(args: &[String]) -> bool {
    matches!(
        (
            args.first().map(String::as_str),
            args.get(1).map(String::as_str)
        ),
        (Some("skill"), Some("cloud-list" | "pull" | "unmanage")) | (Some("agent"), Some("policy"))
    )
}

fn parse(args: &[String]) -> Result<Command, ()> {
    let mut json_seen = false;
    let mut words = Vec::new();
    for arg in args {
        if arg == "--json" {
            if json_seen {
                return Err(());
            }
            json_seen = true;
        } else {
            words.push(arg.as_str());
        }
    }
    let (kind, flags) = match words.as_slice() {
        ["skill", "cloud-list"] => return Ok(Command::List),
        ["agent", "policy", "show"] => return Ok(Command::PolicyShow),
        ["skill", "pull", rest @ ..] => ("pull", rest),
        ["skill", "unmanage", "preflight", rest @ ..] => ("preflight", rest),
        ["skill", "unmanage", "apply", rest @ ..] => ("apply", rest),
        ["agent", "policy", "set", rest @ ..] => ("policy", rest),
        _ => return Err(()),
    };
    let mut single = std::collections::BTreeMap::new();
    let mut agents = BTreeSet::new();
    let mut entries = BTreeSet::new();
    let mut all = false;
    let mut i = 0;
    while i < flags.len() {
        let flag = flags[i];
        if flag == "--all" && kind == "pull" && !all {
            all = true;
            i += 1;
            continue;
        }
        let value = *flags.get(i + 1).ok_or(())?;
        if value.starts_with('-') || value.trim().is_empty() {
            return Err(());
        }
        match flag {
            "--entry-id" if kind == "pull" => {
                if !library_sync::api::is_resource_id(value) || !entries.insert(value.to_string()) {
                    return Err(());
                }
            }
            "--agent" if kind != "pull" => {
                if !crate::known_agents()
                    .iter()
                    .any(|(key, _, _)| *key == value)
                    || !agents.insert(value.to_string())
                {
                    return Err(());
                }
            }
            "--skill-id" if matches!(kind, "preflight" | "apply") => {
                crate::commands::validate_skill_id_for_lock(value).map_err(|_| ())?;
                if single.insert(flag, value).is_some() {
                    return Err(());
                }
            }
            "--plan-digest" if kind == "apply" => {
                if value.len() != 64
                    || !value.bytes().all(|b| b.is_ascii_hexdigit())
                    || single.insert(flag, value).is_some()
                {
                    return Err(());
                }
            }
            "--mode" if kind == "policy" => {
                if single.insert(flag, value).is_some() {
                    return Err(());
                }
            }
            _ => return Err(()),
        }
        i += 2;
    }
    let agents = agents.into_iter().collect::<Vec<_>>();
    match kind {
        "pull" if all == entries.is_empty() => Ok(Command::Pull(if all {
            None
        } else {
            Some(entries.into_iter().collect())
        })),
        "preflight" | "apply" if !agents.is_empty() => Ok(Command::Unmanage {
            skill: single.get("--skill-id").ok_or(())?.to_string(),
            agents,
            digest: if kind == "apply" {
                Some(single.get("--plan-digest").ok_or(())?.to_string())
            } else {
                None
            },
        }),
        "policy" => {
            let mode = match single.get("--mode").copied() {
                Some("library-only") if agents.is_empty() => AutoEnableMode::LibraryOnly,
                Some("default-agents") if !agents.is_empty() => AutoEnableMode::DefaultAgents,
                _ => return Err(()),
            };
            Ok(Command::PolicySet { mode, agents })
        }
        _ => Err(()),
    }
}

fn success(command: &str, value: Value) -> CliCommandOutput {
    CliCommandOutput::success(
        command,
        library_sync::cli_account(CliAccountState::Unverified),
        value,
        vec![],
        vec![],
    )
}

pub(crate) fn sync_output(
    command: &str,
    report: &SyncReport,
    key_warning: Option<String>,
) -> CliCommandOutput {
    let incomplete = !report.problems.is_empty() || key_warning.is_some();
    let mut value = serde_json::to_value(report).unwrap_or_default();
    value["syncState"] = json!(if incomplete { "partial" } else { "complete" });
    let mut warnings = report
        .problems
        .iter()
        .map(|p| p.message.clone())
        .collect::<Vec<_>>();
    warnings.extend(key_warning.map(|e| format!("钥匙同步未完成：{e}")));
    if incomplete {
        CliCommandOutput::incomplete(
            command,
            library_sync::cli_account(CliAccountState::Unverified),
            value,
            warnings,
        )
    } else {
        CliCommandOutput::success(
            command,
            library_sync::cli_account(CliAccountState::Unverified),
            value,
            warnings,
            if report.kept_local > 0 {
                vec![format!("{} 个 Skill 只保留在这台电脑、未加入账号；需要同步时在 SkillHub APP「账号中的其他 Skill」里加入", report.kept_local)]
            } else {
                vec![]
            },
        )
    }
}

async fn inventory(session: &crate::runtime_env::RuntimeSession) -> Result<Value, SyncError> {
    let api = library_sync::api::HttpLibraryApi::new(session).map_err(SyncError::Fatal)?;
    let caps = api
        .capabilities()
        .await
        .map_err(library_sync::engine::api_fatal)?;
    if !caps
        .iter()
        .any(|c| c == library_sync::api::LIBRARY_SYNC_CAPABILITY)
    {
        return Err(SyncError::Unsupported);
    }
    let remote = api.list().await.map_err(library_sync::engine::api_fatal)?;
    let guard = library_sync::SessionGuard {
        session: session.clone(),
    };
    let _held = guard.hold()?;
    let root = session.storage_root(&crate::skillhub_dir());
    let index = library_sync::index::load_index(&root, session.user_id())?;
    let skills = crate::skills_dir();
    let entries = library_sync::summarize_entries(remote, &index, |id| {
        std::fs::symlink_metadata(skills.join(id)).is_ok_and(|m| m.is_dir())
            && crate::commands::library_read_profile_readonly(&skills.join(id)).is_ok_and(|p| {
                crate::ownership::require_profile(&p, session).is_ok()
                    && p.library_account_id.as_deref() == Some(session.user_id())
            })
    });
    Ok(json!({"userId": session.user_id(), "entries": entries}))
}

pub(crate) async fn execute(args: &[String]) -> CliCommandOutput {
    let command = match (
        args.first().map(String::as_str),
        args.get(1).map(String::as_str),
        args.get(2).map(String::as_str),
    ) {
        (Some("skill"), Some("cloud-list"), _) => "skill cloud-list",
        (Some("skill"), Some("pull"), _) => "skill pull",
        (Some("skill"), Some("unmanage"), Some("apply")) => "skill unmanage apply",
        (Some("skill"), Some("unmanage"), _) => "skill unmanage preflight",
        (_, _, Some("set")) => "agent policy set",
        _ => "agent policy show",
    };
    let parsed = match parse(args) {
        Ok(parsed) => parsed,
        Err(()) => return crate::cli_cloud::usage_failure(command, USAGE),
    };
    match parsed {
        Command::List | Command::Pull(_) => {
            let session = match library_sync::cli_sync_session(command) {
                Ok(session) => session,
                Err(output) => return output,
            };
            if let Command::Pull(selected) = parsed {
                match library_sync::run_for_session(
                    session.clone(),
                    false,
                    None,
                    library_sync::RunMode::Acquire(selected.clone()),
                )
                .await
                {
                    Ok(report) => {
                        // Receipts are read under the original identity, never a
                        // newly selected account after the network pass.
                        let guard = library_sync::SessionGuard {
                            session: session.clone(),
                        };
                        let _held = match guard.hold() {
                            Ok(held) => held,
                            Err(e) => return library_sync::cli_failure(command, &e),
                        };
                        let root = session.storage_root(&crate::skillhub_dir());
                        let index = match library_sync::index::load_index(&root, session.user_id())
                        {
                            Ok(index) => index,
                            Err(e) => {
                                return library_sync::cli_failure(command, &SyncError::Fatal(e))
                            }
                        };
                        let receipts = index.entries.iter()
                            .filter(|(id, _)| selected.as_ref().is_none_or(|ids| ids.contains(id)))
                            .filter_map(|(id, e)| e.skill_id.as_ref().map(|skill| {
                                let path = crate::skills_dir().join(skill);
                                let downloaded = std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_dir())
                                    && crate::commands::library_read_profile_readonly(&path).is_ok_and(|p|
                                        crate::ownership::require_profile(&p, &session).is_ok()
                                        && p.library_account_id.as_deref() == Some(session.user_id())
                                        && p.library_entry_id.as_deref() == Some(id));
                                json!({"entryId":id,"localSkillId":skill,"downloaded":downloaded,"revision":e.revision})
                            })).collect::<Vec<_>>();
                        let mut value = serde_json::to_value(&report).unwrap_or_default();
                        value["receipts"] = json!(receipts);
                        value["syncState"] = json!(if report.problems.is_empty() {
                            "complete"
                        } else {
                            "partial"
                        });
                        if report.problems.is_empty() {
                            success(command, value)
                        } else {
                            CliCommandOutput::incomplete(
                                command,
                                library_sync::cli_account(CliAccountState::Unverified),
                                value,
                                report.problems.iter().map(|p| p.message.clone()).collect(),
                            )
                        }
                    }
                    Err(error) => library_sync::cli_failure(command, &error),
                }
            } else {
                match inventory(&session).await {
                    Ok(value) => {
                        let guard = library_sync::SessionGuard { session };
                        let _held = match guard.hold() {
                            Ok(held) => held,
                            Err(e) => return library_sync::cli_failure(command, &e),
                        };
                        success(command, value)
                    }
                    Err(e) => library_sync::cli_failure(command, &e),
                }
            }
        }
        Command::PolicyShow => match crate::deployments::policy_at(&crate::skillhub_dir()) {
            Ok(policy) => success(command, json!(policy)),
            Err(e) => crate::cli_mutation::safe_command_failure(command, &e),
        },
        Command::PolicySet { mode, agents } => {
            match crate::deployments::deployment_set_policy(DevicePolicy {
                auto_enable_mode: mode,
                default_agents: agents,
            }) {
                Ok(policy) => CliCommandOutput::success(
                    command,
                    library_sync::cli_account(CliAccountState::Unverified),
                    json!(policy),
                    vec![],
                    vec![
                        "skillhub agent reconcile --dry-run --json".into(),
                        "skillhub agent reconcile --json".into(),
                    ],
                ),
                Err(e) => crate::cli_mutation::safe_command_failure(command, &e),
            }
        }
        Command::Unmanage {
            skill,
            agents,
            digest,
        } => {
            let session = match crate::runtime_env::runtime_session_snapshot() {
                Ok(session) => session,
                Err(e) => return crate::cli_mutation::safe_command_failure(command, &e),
            };
            let expected = session.clone();
            let result = tokio::task::spawn_blocking(move || -> Result<Value, String> {
                // Bind preflight, apply and the local receipt to one identity.
                // The core apply takes a compatible nested shared lease.
                let guard = library_sync::SessionGuard { session };
                let _held = guard.hold().map_err(|e| e.message())?;
                match digest {
                    None => {
                        let plan =
                            crate::commands::unmanage::preflight_unmanage_skill(skill, agents)?;
                        Ok(json!(plan))
                    }
                    Some(digest) => {
                        let recovery = crate::commands::unmanage::unmanage_skill_blocking(
                            skill.clone(),
                            agents,
                            digest,
                        )?;
                        Ok(json!({
                            "skillId": skill,
                            "recovery": recovery,
                            "managedSourceRetained": crate::skills_dir().join(skill).is_dir(),
                            "handoffCompleted": true,
                        }))
                    }
                }
            })
            .await;
            match result {
                Ok(Ok(value)) => {
                    let guard = library_sync::SessionGuard { session: expected };
                    let _held = match guard.hold() {
                        Ok(held) => held,
                        Err(e) => return library_sync::cli_failure(command, &e),
                    };
                    success(command, value)
                }
                Ok(Err(e)) => crate::cli_mutation::safe_command_failure(command, &e),
                Err(_) => CliCommandOutput::failure(
                    command,
                    library_sync::cli_account(CliAccountState::Unverified),
                    CliErrorCode::OperationOutcomeUnknown,
                    "交回任务中断，请检查 handoffs 日志与目标目录后再决定下一步",
                    EXIT_CONFLICT,
                    vec![],
                ),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn partial_sync_keeps_receipts_and_returns_nonzero() {
        let report = SyncReport {
            downloaded: 2,
            problems: vec![library_sync::engine::SyncProblem {
                skill_id: Some("demo".into()),
                entry_id: None,
                message: "offline".into(),
            }],
            ..SyncReport::default()
        };
        let output = sync_output("sync", &report, None);
        assert_eq!(output.exit_code(), EXIT_CONFLICT);
        let value: Value = serde_json::from_str(output.json()).unwrap();
        assert_eq!(value["ok"], false);
        assert_eq!(value["error"]["code"], "SYNC_INCOMPLETE");
        assert_eq!(value["data"]["downloaded"], 2);
        assert_eq!(value["data"]["syncState"], "partial");
        let clean = sync_output("sync", &SyncReport::default(), None);
        assert_eq!(clean.exit_code(), 0);
    }
    #[test]
    fn parser_rejects_ambiguous_targets_and_unconfirmed_handoffs() {
        for words in [
            "skill pull",
            "skill pull --all --entry-id a",
            "skill pull --all --all",
            "skill cloud-list --json --json",
            "agent policy set --mode default-agents",
            "agent policy set --mode library-only --agent codex",
            "agent policy set --mode default-agents --agent unknown",
            "skill unmanage apply --skill-id demo --agent codex",
            "skill unmanage preflight --skill-id ../demo --agent codex",
        ] {
            assert!(
                parse(
                    &words
                        .split_whitespace()
                        .map(str::to_string)
                        .collect::<Vec<_>>()
                )
                .is_err(),
                "{words}"
            );
        }
        for words in [
            "skill pull --all",
            "skill pull --entry-id abc --json",
            "agent policy show --json",
            "agent policy set --mode library-only",
        ] {
            assert!(
                parse(
                    &words
                        .split_whitespace()
                        .map(str::to_string)
                        .collect::<Vec<_>>()
                )
                .is_ok(),
                "{words}"
            );
        }
    }
}
