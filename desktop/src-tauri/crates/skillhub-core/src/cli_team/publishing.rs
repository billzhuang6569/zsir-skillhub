//! Author publication and per-team CAS pushes. Journals survive CLI processes.
use super::*;
use crate::library_sync::api::{ApiError, HttpLibraryApi, LibraryApi};
use std::{collections::BTreeMap, path::PathBuf};

pub(crate) const USAGE: &str = "用法：\n  skillhub skill publish <preflight|apply|status> --local-skill-id <id> --client-operation-id <uuid> [--plan-digest <64hex>] [--json]\n  skillhub team push <preflight|apply|status> --skill-id <uuid> --team-id <uuid> --version-id <uuid> --package-sha256 <64hex> --client-operation-id <uuid> [--merged-proposal-id <uuid> ...] [--plan-digest <64hex>] [--json]";

pub(crate) type Failure = (CliErrorCode, String);
pub(crate) type Result<T> = std::result::Result<T, Failure>;

pub(crate) fn fail(code: CliErrorCode, message: &str) -> Failure {
    (code, message.into())
}
pub(crate) fn internal(error: String) -> Failure {
    (CliErrorCode::Conflict, error)
}
pub(crate) fn api_error(error: ApiError) -> Failure {
    match error {
        ApiError::Unauthorized => fail(CliErrorCode::AuthExpired, "账号登录已失效"),
        ApiError::Rejected {
            status: 404 | 405, ..
        } => fail(
            CliErrorCode::ServerUpgradeRequired,
            "服务端未提供此版本接口，或目标共享已撤销；请查询状态",
        ),
        ApiError::Rejected { status: 403, .. } => {
            fail(CliErrorCode::PermissionDenied, "没有作者或团队权限")
        }
        ApiError::Rejected { .. } => fail(CliErrorCode::Conflict, "服务端拒绝此操作，请重新预检"),
        _ => fail(CliErrorCode::Offline, "无法核验服务端状态，请检查连接"),
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Args {
    pub(crate) family: String,
    pub(crate) action: String,
    #[serde(skip)]
    pub(crate) phase: String,
    pub(crate) values: BTreeMap<String, String>,
    pub(crate) proposals: BTreeSet<String>,
    #[serde(skip)]
    pub(crate) digest: Option<String>,
}
impl Args {
    pub(crate) fn value(&self, key: &str) -> Result<&str> {
        self.values
            .get(key)
            .map(String::as_str)
            .ok_or_else(|| fail(CliErrorCode::ValidationFailed, USAGE))
    }
}
pub(crate) fn parse(args: &[String], allowed: &[&str], required: &[&str]) -> Result<Args> {
    let mut parsed = Args {
        family: args[0].clone(),
        action: args[1].clone(),
        phase: args.get(2).cloned().unwrap_or_default(),
        values: BTreeMap::new(),
        proposals: BTreeSet::new(),
        digest: None,
    };
    if !matches!(parsed.phase.as_str(), "preflight" | "apply" | "status") {
        return Err(fail(CliErrorCode::ValidationFailed, USAGE));
    }
    let mut i = 3;
    let mut json = false;
    while i < args.len() {
        let key = args[i].as_str();
        if key == "--json" && !json {
            json = true;
            i += 1;
            continue;
        }
        let value = args
            .get(i + 1)
            .ok_or_else(|| fail(CliErrorCode::ValidationFailed, USAGE))?;
        if key == "--plan-digest" && parsed.digest.is_none() {
            parsed.digest = Some(
                normalized_digest(value)
                    .ok_or_else(|| fail(CliErrorCode::ValidationFailed, USAGE))?,
            );
        } else if key == "--merged-proposal-id"
            && parsed.family == "team"
            && parsed.proposals.len() < 20
        {
            let id = normalized_uuid(value)
                .ok_or_else(|| fail(CliErrorCode::ValidationFailed, USAGE))?;
            if !parsed.proposals.insert(id) {
                return Err(fail(CliErrorCode::ValidationFailed, USAGE));
            }
        } else if allowed.contains(&key) && !parsed.values.contains_key(key) {
            let valid = match key {
                "--local-skill-id" => valid_local_skill_id(value),
                "--package-sha256" => normalized_digest(value).as_deref() == Some(value.as_str()),
                "--note" => valid_text(value, 1000, true),
                _ => normalized_uuid(value).as_deref() == Some(value.as_str()),
            };
            if !valid {
                return Err(fail(CliErrorCode::ValidationFailed, USAGE));
            }
            parsed.values.insert(key.into(), value.clone());
        } else {
            return Err(fail(CliErrorCode::ValidationFailed, USAGE));
        }
        i += 2;
    }
    if required.iter().any(|key| !parsed.values.contains_key(*key))
        || (parsed.phase == "apply") != parsed.digest.is_some()
    {
        return Err(fail(CliErrorCode::ValidationFailed, USAGE));
    }
    Ok(parsed)
}

pub(crate) fn digest(value: &Value) -> Result<String> {
    serde_json::to_vec(value)
        .map(|bytes| format!("{:x}", Sha256::digest(bytes)))
        .map_err(|_| fail(CliErrorCode::InternalError, "无法编码确认计划"))
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Journal {
    pub(crate) input: Value,
    pub(crate) plan: Value,
    pub(crate) plan_digest: String,
    pub(crate) outcome: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) request: Option<Value>,
}
pub(crate) fn journal_path(root: &Path, origin: &str, user: &str, args: &Args) -> Result<PathBuf> {
    let key = json!([origin, user, args.value("--client-operation-id")?]);
    Ok(root
        .join("runtime/publish-operations")
        .join(format!("{}.json", digest(&key)?)))
}
pub(crate) fn read_journal(path: &Path, args: &Args) -> Result<Option<Journal>> {
    if !path.try_exists().map_err(|e| internal(e.to_string()))? {
        return Ok(None);
    }
    // A frozen 20 MiB ZIP expands to ~28 MiB base64. Session files retain
    // their existing 8 MiB ceiling; only publication journals use this bound.
    let journal: Journal =
        crate::runtime_env::read_private_json_bounded(path, 32 * 1024 * 1024).map_err(internal)?;
    if journal.input != json!(args) {
        return Err(fail(
            CliErrorCode::Conflict,
            "操作 ID 已用于其他内容；请查询原操作",
        ));
    }
    if digest(&journal.plan)? != journal.plan_digest {
        return Err(fail(CliErrorCode::Conflict, "操作计划记录无效，已保留现场"));
    }
    Ok(Some(journal))
}
pub(crate) fn write_journal(path: &Path, journal: &Journal) -> Result<()> {
    crate::runtime_env::write_private_json(path, journal).map_err(internal)
}
pub(crate) fn preview(plan: Value) -> Result<Value> {
    Ok(json!({"phase":"preflight","planDigest":digest(&plan)?,"plan":plan,"canApply":true}))
}
pub(crate) fn check_digest(args: &Args, plan: &Value) -> Result<()> {
    if args.digest.as_deref() != Some(digest(plan)?.as_str()) {
        return Err(fail(CliErrorCode::PlanStale, "确认计划已变化，请重新预检"));
    }
    Ok(())
}
pub(crate) fn output(command: &str, result: Result<Value>) -> CliCommandOutput {
    output_for(command, result, local_account())
}

fn output_for(command: &str, result: Result<Value>, account: CliAccount) -> CliCommandOutput {
    match result {
        Ok(data) => CliCommandOutput::success(command, account, data, vec![], vec![]),
        Err((code, message)) => {
            let exit = match code {
                CliErrorCode::ValidationFailed => EXIT_USAGE,
                CliErrorCode::AuthRequired
                | CliErrorCode::AuthExpired
                | CliErrorCode::AccountChanged => EXIT_AUTH,
                CliErrorCode::Offline | CliErrorCode::OperationOutcomeUnknown => EXIT_NETWORK,
                CliErrorCode::InternalError => EXIT_INTERNAL,
                _ => EXIT_CONFLICT,
            };
            let account = if code == CliErrorCode::AccountChanged {
                CliAccount::state(CliAccountState::Unknown)
            } else {
                account
            };
            CliCommandOutput::failure(command, account, code, message, exit, vec![])
        }
    }
}

async fn share(api: &HttpLibraryApi, args: &Args) -> Result<Value> {
    api.json(
        Method::GET,
        &format!(
            "api/skills/{}/shares/{}",
            args.value("--skill-id")?,
            args.value("--team-id")?
        ),
        None,
    )
    .await
    .map_err(api_error)
}
fn pushed(state: &Value, args: &Args) -> bool {
    state["versionId"].as_str() == args.value("--version-id").ok()
        && state["packageSha256"].as_str() == args.value("--package-sha256").ok()
}

async fn proposal_states(api: &HttpLibraryApi, args: &Args) -> Result<Value> {
    if args.proposals.is_empty() {
        return Ok(json!([]));
    }
    let values: Vec<Value> = api
        .json(
            Method::GET,
            &format!("api/skills/{}/proposals", args.value("--skill-id")?),
            None,
        )
        .await
        .map_err(api_error)?;
    let mut selected = Vec::new();
    for id in &args.proposals {
        let proposal = values
            .iter()
            .find(|v| {
                v["id"] == id.as_str() && v["teamId"].as_str() == args.value("--team-id").ok()
            })
            .ok_or_else(|| {
                fail(
                    CliErrorCode::Conflict,
                    "指定建议不属于此 Skill 与团队，或已不可读",
                )
            })?;
        selected.push(json!({"id":id,"status":proposal["status"],"mergedVersionId":proposal["mergedVersionId"]}));
    }
    Ok(json!(selected))
}

fn proposals_merged(states: &Value, args: &Args) -> bool {
    states.as_array().is_some_and(|values| {
        values.len() == args.proposals.len()
            && values.iter().all(|v| {
                v["status"] == "merged"
                    && v["mergedVersionId"].as_str() == args.value("--version-id").ok()
            })
    })
}
async fn push(args: &Args, guard: &CliAuthGuard) -> Result<Value> {
    let api = HttpLibraryApi::new(guard.session()).map_err(internal)?;
    let path = journal_path(
        &crate::skillhub_dir(),
        guard.origin().map_err(internal)?.as_ref(),
        guard.user_id(),
        args,
    )?;
    let _lock = if args.phase == "apply" {
        Some(
            crate::spaces::try_lock(&crate::skillhub_dir(), "publish.lock")
                .map_err(internal)?
                .ok_or_else(|| fail(CliErrorCode::Conflict, "另一个发布正在执行"))?,
        )
    } else {
        None
    };
    let existing = read_journal(&path, args)?;
    let current = share(&api, args).await?;
    let proposals = proposal_states(&api, args).await?;
    if args.phase == "status" {
        return Ok(
            json!({"state":current,"serverConfirmed":pushed(&current,args)&&proposals_merged(&proposals,args),"proposalsConfirmed":proposals_merged(&proposals,args),"operationRecorded":existing.is_some()}),
        );
    }
    if let Some(mut journal) = existing {
        if args.phase == "preflight" {
            return preview(journal.plan);
        }
        check_digest(args, &journal.plan)?;
        if !pushed(&current, args) || !proposals_merged(&proposals, args) {
            return Err(fail(
                CliErrorCode::OperationOutcomeUnknown,
                "原推送未能读回；保留操作 ID，禁止自动重复写入",
            ));
        }
        journal.outcome = Some(current.clone());
        write_journal(&path, &journal)?;
        return Ok(json!({"serverConfirmed":true,"recovered":true,"state":current}));
    }
    let caps = api.capabilities().await.map_err(api_error)?;
    if !caps.iter().any(|c| c == "skills.version-policy.v1") {
        return Err(fail(
            CliErrorCode::ServerUpgradeRequired,
            "此 Server 不支持正式版本推送，请升级实例",
        ));
    }
    api.author_share_state(args.value("--skill-id")?, guard.user_id())
        .await
        .map_err(api_error)?;
    let version = api
        .formal_version(args.value("--skill-id")?, args.value("--version-id")?)
        .await
        .map_err(api_error)?;
    if version.package_sha256.as_deref() != Some(args.value("--package-sha256")?) {
        return Err(fail(CliErrorCode::Conflict, "正式版本包摘要不匹配"));
    }
    if !pushed(&current, args) {
        let newer = crate::version_policy::ordinal(&version.version)
            .zip(
                current["version"]
                    .as_str()
                    .and_then(crate::version_policy::ordinal),
            )
            .is_some_and(|(target, previous)| {
                target > previous || (target == previous && current["versionId"].is_null())
            });
        if !newer {
            return Err(fail(
                CliErrorCode::Conflict,
                "团队推送必须推进正式版本，不能回退或复用其他同号版本",
            ));
        }
    }
    if !args.proposals.is_empty()
        && !proposals_merged(&proposals, args)
        && (pushed(&current, args)
            || proposals
                .as_array()
                .unwrap()
                .iter()
                .any(|p| p["status"] != "open"))
    {
        return Err(fail(
            CliErrorCode::Conflict,
            "建议已处理或团队版本已推进；不能将建议附加到旧推送",
        ));
    }
    let plan = json!({"schemaVersion":1,"operation":"team-push","origin":guard.origin().map_err(internal)?.to_string(),"userId":guard.user_id(),"input":args,"expectedVersionId":current["versionId"],"recipientCount":current["recipientCount"],"proposalState":proposals,"memberLocalChanges":"preserved_until_member_confirms_update"});
    if args.phase == "preflight" {
        return preview(plan);
    }
    check_digest(args, &plan)?;
    let mut journal = Journal {
        input: json!(args),
        plan: plan.clone(),
        plan_digest: digest(&plan)?,
        outcome: None,
        request: None,
    };
    write_journal(&path, &journal)?;
    if !pushed(&current, args) {
        guard
            .verify_current()
            .map_err(|_| fail(CliErrorCode::AccountChanged, "账号已切换"))?;
        let body = json!({"versionId":version.id,"packageSha256":version.package_sha256,"clientOperationId":args.value("--client-operation-id")?,"expectedVersionId":current["versionId"],"mergedProposalIds":args.proposals});
        // The Server uses expectedVersionId CAS; recovery is always GET first.
        let response = api
            .json::<Value>(
                Method::PUT,
                &format!(
                    "api/skills/{}/shares/{}",
                    args.value("--skill-id")?,
                    args.value("--team-id")?
                ),
                Some(&body),
            )
            .await;
        if let Err(ApiError::Rejected { .. } | ApiError::Unauthorized) = response {
            return Err(api_error(response.unwrap_err()));
        }
    }
    let confirmed = share(&api, args).await.map_err(|_| {
        fail(
            CliErrorCode::OperationOutcomeUnknown,
            "推送结果未知，请用相同操作 ID 查询 status",
        )
    })?;
    let merged = proposal_states(&api, args).await.map_err(|_| {
        fail(
            CliErrorCode::OperationOutcomeUnknown,
            "团队版本已写入，但建议采用状态尚未读回",
        )
    })?;
    if !pushed(&confirmed, args) || !proposals_merged(&merged, args) {
        return Err(fail(
            CliErrorCode::OperationOutcomeUnknown,
            "团队版本未收敛，请查询 status",
        ));
    }
    journal.outcome = Some(confirmed.clone());
    write_journal(&path, &journal)?;
    Ok(
        json!({"serverConfirmed":true,"clientOperationId":args.value("--client-operation-id")?,"state":confirmed}),
    )
}

async fn publish(
    args: &Args,
    guard: &CliAuthGuard,
    account: CliAccount,
) -> std::result::Result<Value, CliCommandOutput> {
    let command = "skill publish";
    let failure = |error| output_for(command, Err(error), account.clone());
    let local_id = args.value("--local-skill-id").map_err(failure)?;
    let client = team_client(guard).map_err(|e| failure(internal(e)))?;
    let path = journal_path(
        &crate::skillhub_dir(),
        guard.origin().map_err(|e| failure(internal(e)))?.as_ref(),
        guard.user_id(),
        args,
    )
    .map_err(failure)?;
    let _lock = if args.phase == "apply" {
        Some(
            crate::spaces::try_lock(&crate::skillhub_dir(), "publish.lock")
                .map_err(|e| failure(internal(e)))?
                .ok_or_else(|| failure(fail(CliErrorCode::Conflict, "另一个发布正在执行")))?,
        )
    } else {
        None
    };
    let prior = read_journal(&path, args).map_err(failure)?;
    if let Some(prior) = &prior {
        if args.phase == "preflight" {
            return preview(prior.plan.clone()).map_err(failure);
        }
        if args.phase == "apply" {
            check_digest(args, &prior.plan).map_err(failure)?;
        }
        let server_id = prior
            .outcome
            .as_ref()
            .and_then(|v| v["serverSkillId"].as_str())
            .map(str::to_owned)
            .or_else(|| read_profile(local_id).ok().and_then(|(p, _)| p.server_id));
        if let Some(server_id) = server_id {
            let remote = fetch_remote_by_id(&client, guard, &server_id)
                .await
                .map_err(|_| {
                    failure(fail(
                        CliErrorCode::OperationOutcomeUnknown,
                        "原正式版本无法读回，请保留操作 ID",
                    ))
                })?;
            if let Some(version) = remote.versions.iter().find(|v| {
                Some(v.version.as_str()) == prior.plan["version"].as_str()
                    && v.package_sha256.as_deref() == prior.plan["packageSha256"].as_str()
            }) {
                let result = json!({"serverSkillId":server_id,"versionId":version.id,"version":version.version,"packageSha256":version.package_sha256,"serverConfirmed":true,"recovered":true,"clientOperationId":args.value("--client-operation-id").map_err(failure)?});
                if args.phase == "apply" {
                    write_journal(
                        &path,
                        &Journal {
                            input: prior.input.clone(),
                            plan: prior.plan.clone(),
                            plan_digest: prior.plan_digest.clone(),
                            outcome: Some(result.clone()),
                            request: None,
                        },
                    )
                    .map_err(failure)?;
                }
                return Ok(result);
            }
        }
        if args.phase == "status" {
            return Err(failure(fail(
                CliErrorCode::OperationOutcomeUnknown,
                "原冻结包尚无正式版本回执；相同内容和原计划可精确恢复",
            )));
        }
    }
    let mut local = load_local_context_inner(local_id, guard.user_id(), true, true)
        .await
        .map_err(|e| local_context_failure(command, account.clone(), e))?;
    if local.working_copy_dirty {
        return Err(failure(fail(
            CliErrorCode::Conflict,
            "请先保存干净的本机版本；发布冻结当前内容包",
        )));
    }
    let remote = fetch_remote(command, &client, guard, account.clone(), &local.profile).await?;
    if remote.as_ref().is_some_and(|r| {
        r.versions.iter().any(|v| {
            v.version == local.profile.version
                && v.package_sha256.as_deref() != Some(local.package_sha256.as_str())
        })
    }) {
        return Err(failure(fail(
            CliErrorCode::Conflict,
            "同一正式版本标签已有不同内容，请先保存新版本",
        )));
    }
    let plan = json!({"schemaVersion":1,"operation":"author-publish","userId":guard.user_id(),"origin":guard.origin().map_err(|e| failure(internal(e)))?.to_string(),"input":args,"version":local.profile.version,"gitHead":local.git_head,"packageSha256":local.package_sha256,"contentSha256":local.content_sha256});
    let known = remote.as_ref().and_then(|r| {
        r.versions.iter().find(|v| {
            v.version == local.profile.version
                && v.package_sha256.as_deref() == Some(local.package_sha256.as_str())
        })
    });
    if args.phase == "status" {
        return Ok(
            json!({"serverSkillId":remote.as_ref().map(|r|&r.id),"versionId":known.map(|v|&v.id),"packageSha256":local.package_sha256,"serverConfirmed":known.is_some(),"operationRecorded":prior.is_some()}),
        );
    }
    if args.phase == "preflight" {
        return preview(plan).map_err(failure);
    }
    check_digest(args, &plan).map_err(failure)?;
    if let Some(prior) = &prior {
        if prior.plan != plan {
            return Err(failure(fail(
                CliErrorCode::PlanStale,
                "冻结内容已变化，请查询原操作",
            )));
        }
    }
    let mut journal = Journal {
        input: json!(args),
        plan: plan.clone(),
        plan_digest: digest(&plan).map_err(failure)?,
        outcome: None,
        request: None,
    };
    write_journal(&path, &journal).map_err(failure)?;
    if local.profile.server_id.is_some() && local.profile.server_owner_id.is_none() {
        // Account pulls carry an author Skill ID without asserting ownership.
        // Use the existing native author-asset transaction to verify and bind it;
        // never turn a library ID alone into author rights.
        crate::library_sync::library_author_asset(local_id.into())
            .await
            .map_err(|e| failure(internal(e)))?;
        let rebound = load_local_context_inner(local_id, guard.user_id(), true, true)
            .await
            .map_err(|e| local_context_failure(command, account.clone(), e))?;
        if rebound.package_sha256 != local.package_sha256
            || rebound.profile.version != local.profile.version
            || rebound.git_head != local.git_head
        {
            return Err(failure(fail(
                CliErrorCode::PlanStale,
                "作者绑定期间冻结内容发生变化，请重新预检",
            )));
        }
        local = rebound;
    }
    let server_id = if let Some(remote) = &remote {
        if known.is_none() {
            upload_version(
                command,
                &client,
                guard,
                account.clone(),
                TeamTarget {
                    local_skill_id: local_id,
                    team_id: "",
                },
                &remote.id,
                &local,
            )
            .await?;
        }
        remote.id.clone()
    } else {
        let imported = import_skill(command, &client, guard, account.clone(), &local).await?;
        persist_import_binding(
            command,
            guard,
            account.clone(),
            local_id,
            "",
            &local.profile_sha256,
            &imported,
        )?;
        imported.id
    };
    let confirmed = fetch_remote_by_id(&client, guard, &server_id)
        .await
        .map_err(|_| {
            failure(fail(
                CliErrorCode::OperationOutcomeUnknown,
                "正式版本写入后无法读回，请查询 status",
            ))
        })?;
    let version = confirmed
        .versions
        .iter()
        .find(|v| {
            v.version == local.profile.version
                && v.package_sha256.as_deref() == Some(local.package_sha256.as_str())
        })
        .ok_or_else(|| {
            failure(fail(
                CliErrorCode::OperationOutcomeUnknown,
                "正式版本包身份无法确认",
            ))
        })?;
    let result = json!({"serverSkillId":server_id,"versionId":version.id,"version":version.version,"packageSha256":local.package_sha256,"serverConfirmed":true,"clientOperationId":args.value("--client-operation-id").map_err(failure)?});
    journal.outcome = Some(result.clone());
    write_journal(&path, &journal).map_err(failure)?;
    Ok(result)
}

pub(crate) async fn execute(args: &[String]) -> Option<CliCommandOutput> {
    let is_push =
        args.first().is_some_and(|v| v == "team") && args.get(1).is_some_and(|v| v == "push");
    let is_publish =
        args.first().is_some_and(|v| v == "skill") && args.get(1).is_some_and(|v| v == "publish");
    if !is_push && !is_publish {
        return None;
    }
    let command = if is_push {
        "team push"
    } else {
        "skill publish"
    };
    let required = if is_push {
        vec![
            "--skill-id",
            "--team-id",
            "--version-id",
            "--package-sha256",
            "--client-operation-id",
        ]
    } else {
        vec!["--local-skill-id", "--client-operation-id"]
    };
    let parsed = match parse(args, &required, &required) {
        Ok(p) => p,
        Err(e) => return Some(output(command, Err(e))),
    };
    let (guard, account) = match verified_guard(command).await {
        Ok(v) => v,
        Err(e) => return Some(e),
    };
    Some(if is_push {
        let result = push(&parsed, &guard).await;
        if guard.verify_current().is_err() {
            output(
                command,
                Err(fail(
                    CliErrorCode::AccountChanged,
                    "推送期间账号已切换，请查询原操作",
                )),
            )
        } else {
            output_for(command, result, account)
        }
    } else {
        match publish(&parsed, &guard, account.clone()).await {
            Ok(v) => output_for(command, Ok(v), account),
            Err(e) => e,
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn phase_and_digest_do_not_change_operation_identity() {
        let mut a = Args {
            family: "team".into(),
            action: "push".into(),
            phase: "preflight".into(),
            values: BTreeMap::new(),
            proposals: BTreeSet::new(),
            digest: None,
        };
        let input = json!(a);
        a.phase = "apply".into();
        a.digest = Some("a".repeat(64));
        assert_eq!(input, json!(a));
        a.proposals.insert(uuid::Uuid::new_v4().to_string());
        assert_ne!(input, json!(a));
    }

    #[test]
    fn publication_and_catalog_identity_locks_are_exclusive() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        for name in ["publish.lock", "catalog-attempt.lock"] {
            let held = crate::spaces::try_lock(&root, name).unwrap().unwrap();
            assert!(crate::spaces::try_lock(&root, name).unwrap().is_none());
            drop(held);
            assert!(crate::spaces::try_lock(&root, name).unwrap().is_some());
        }
        assert!(crate::spaces::try_lock(&root, "../foreign.lock").is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn journals_bind_origin_account_operation_and_content() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let mut a = Args {
            family: "team".into(),
            action: "push".into(),
            phase: "apply".into(),
            values: BTreeMap::from([(
                "--client-operation-id".into(),
                uuid::Uuid::new_v4().to_string(),
            )]),
            proposals: BTreeSet::new(),
            digest: None,
        };
        let path = journal_path(&root, "https://one.invalid", "user-a", &a).unwrap();
        assert_ne!(
            path,
            journal_path(&root, "https://two.invalid", "user-a", &a).unwrap()
        );
        assert_ne!(
            path,
            journal_path(&root, "https://one.invalid", "user-b", &a).unwrap()
        );
        let plan = json!({"expectedVersionId":"v1"});
        write_journal(
            &path,
            &Journal {
                input: json!(a),
                plan: plan.clone(),
                plan_digest: digest(&plan).unwrap(),
                outcome: None,
                request: None,
            },
        )
        .unwrap();
        assert!(read_journal(&path, &a).unwrap().is_some());
        let mut large = read_journal(&path, &a).unwrap().unwrap();
        large.request = Some(json!({"packageBase64":"x".repeat(9*1024*1024)}));
        write_journal(&path, &large).unwrap();
        assert_eq!(
            read_journal(&path, &a).unwrap().unwrap().request.unwrap()["packageBase64"]
                .as_str()
                .unwrap()
                .len(),
            9 * 1024 * 1024
        );
        assert!(
            crate::runtime_env::read_private_json::<Journal>(&path).is_err(),
            "session JSON limit must remain unchanged"
        );
        a.values.insert("--version-id".into(), "different".into());
        assert!(read_journal(&path, &a).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
}
