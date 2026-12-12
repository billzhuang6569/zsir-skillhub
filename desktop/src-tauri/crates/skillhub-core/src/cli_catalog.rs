//! Independent official Catalog identity; instance bearers never cross origins.
use crate::library_sync::api::{HttpLibraryApi, LibraryApi};
use crate::{catalog_session as catalog, cli::*, cli_team::publishing as ops};
use reqwest::Method;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{io::IsTerminal, path::Path};

pub(crate) const USAGE: &str = "用法：\n  skillhub catalog login [--device | --no-browser] [--json]\n  skillhub catalog status [--json]\n  skillhub catalog logout [--json]\n  skillhub marketplace submit <preflight|apply|status> --skill-id <uuid> --version-id <uuid> --client-operation-id <uuid> [--note <text>] [--plan-digest <64hex>] [--json]\n  skillhub marketplace withdraw <preflight|apply|status> --submission-id <uuid> --client-operation-id <uuid> [--plan-digest <64hex>] [--json]\n  skillhub marketplace unpublish <preflight|apply|status> --skill-id <uuid> --client-operation-id <uuid> [--plan-digest <64hex>] [--json]";

fn begin_attempt(root: &Path) -> ops::Result<uuid::Uuid> {
    let _lock = crate::spaces::try_lock(root, "catalog-attempt.lock")
        .map_err(ops::internal)?
        .ok_or_else(|| ops::fail(CliErrorCode::Conflict, "商店身份正在切换"))?;
    let id = uuid::Uuid::new_v4();
    crate::runtime_env::write_private_json(&root.join("runtime/catalog-login-attempt.json"), &id)
        .map_err(ops::internal)?;
    Ok(id)
}

async fn login(root: &Path, args: &[String]) -> ops::Result<Value> {
    let mut device = false;
    let mut no_browser = false;
    let mut json_requested = false;
    for argument in args {
        match argument.as_str() {
            "--device" if !device => device = true,
            "--no-browser" if !no_browser => no_browser = true,
            "--json" if !json_requested => json_requested = true,
            _ => return Err(ops::fail(CliErrorCode::ValidationFailed, USAGE)),
        }
    }
    if device && no_browser {
        return Err(ops::fail(CliErrorCode::ValidationFailed, USAGE));
    }
    if !std::io::stderr().is_terminal() {
        return Err(ops::fail(
            CliErrorCode::ValidationFailed,
            "请由人在可信终端登录官方商店",
        ));
    }
    let attempt = begin_attempt(root)?;
    let (tokens, nonce) = crate::cli_auth_lifecycle::portal_credentials(device, no_browser)
        .await
        .map_err(ops::internal)?;
    // No product session or selfhost token participates in this exchange.
    let origin = crate::catalog::origin().map_err(ops::internal)?;
    let url = reqwest::Url::parse(&format!("{origin}/api/auth/yitan/exchange"))
        .map_err(|_| ops::fail(CliErrorCode::InternalError, "商店地址无效"))?;
    let client = crate::net::client_builder(&url)
        .map_err(ops::internal)?
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|_| ops::fail(CliErrorCode::Offline, "无法初始化商店连接"))?;
    let response = client
        .post(url)
        .json(&crate::cli_auth_lifecycle::exchange_body(
            &tokens,
            nonce.as_ref(),
            true,
        ))
        .send()
        .await
        .map_err(|_| ops::fail(CliErrorCode::Offline, "商店登录连接失败"))?;
    let status = response.status();
    let bytes = zeroize::Zeroizing::new(
        crate::portal_auth::response_bytes(
            response,
            crate::portal_auth::MAX_SKILLHUB_RESPONSE_BYTES,
            "商店登录响应无效",
        )
        .await
        .map_err(ops::internal)?,
    );
    if !status.is_success() {
        return Err(ops::fail(
            if status.as_u16() == 404 {
                CliErrorCode::ServerUpgradeRequired
            } else {
                CliErrorCode::AuthRequired
            },
            "商店未接受独立 Catalog 登录，请核对服务端能力",
        ));
    }
    let session =
        catalog::decode_exchange(&bytes, origin, &[&tokens.access_token, &tokens.id_token])
            .map_err(ops::internal)?;
    let public = serde_json::to_value(catalog::public(Some(&session)))
        .map_err(|_| ops::fail(CliErrorCode::InternalError, "商店状态编码失败"))?;
    protect_instance(root, &public)?;
    let _lock = crate::spaces::try_lock(root, "catalog-attempt.lock")
        .map_err(ops::internal)?
        .ok_or_else(|| ops::fail(CliErrorCode::Conflict, "商店身份正在切换"))?;
    if crate::runtime_env::read_private_json::<uuid::Uuid>(
        &root.join("runtime/catalog-login-attempt.json"),
    )
    .map_err(ops::internal)?
        != attempt
    {
        return Err(ops::fail(
            CliErrorCode::AccountChanged,
            "商店登录已被更新的登录或登出取消",
        ));
    }
    serde_json::to_value(catalog::save(root, &session).map_err(ops::internal)?)
        .map_err(|_| ops::fail(CliErrorCode::InternalError, "商店状态编码失败"))
}

async fn request(
    root: &Path,
    user: &str,
    method: Method,
    route: &str,
    body: Option<&Value>,
) -> ops::Result<Value> {
    let value = catalog::request(root, method, route, body, user)
        .await
        .map_err(|e| {
            if e == catalog::EXPIRED {
                ops::fail(CliErrorCode::AuthExpired, &e)
            } else if e == catalog::UNSUPPORTED {
                ops::fail(CliErrorCode::ServerUpgradeRequired, &e)
            } else {
                ops::fail(CliErrorCode::OperationOutcomeUnknown, &e)
            }
        })?;
    protect_instance(root, &value)?;
    Ok(value)
}

fn protect_instance(root: &Path, value: &Value) -> ops::Result<()> {
    let session = crate::runtime_env::optional_session_snapshot_at(root).map_err(ops::internal)?;
    if let Some(token) = session.as_ref().and_then(|s| s.auth_token()) {
        catalog::reject(value, &[token]).map_err(ops::internal)?;
    }
    Ok(())
}
async fn mine(root: &Path, user: &str, skill: &str) -> ops::Result<Value> {
    let value = request(root, user, Method::GET, "/api/marketplace/mine", None).await?;
    let items = value["items"].as_array().ok_or_else(|| {
        ops::fail(
            CliErrorCode::ServerUpgradeRequired,
            "商店没有可核验的作者投稿接口",
        )
    })?;
    Ok(items
        .iter()
        .find(|v| v["skillId"] == skill)
        .cloned()
        .unwrap_or(Value::Null))
}
fn source_match(value: &Value, version: &str, hash: &str) -> bool {
    // Submission DTO embeds the exact immutable version and its package hash.
    value["version"]["id"] == version && value["version"]["packageSha256"] == hash
}
async fn prepare_submit(
    args: &ops::Args,
    guard: &crate::cli_auth::CliAuthGuard,
    user: &str,
) -> ops::Result<Value> {
    let api = HttpLibraryApi::new(guard.session()).map_err(ops::internal)?;
    let skill = args.value("--skill-id")?;
    let version_id = args.value("--version-id")?;
    api.author_share_state(skill, guard.user_id())
        .await
        .map_err(ops::api_error)?;
    let formal = api
        .formal_version(skill, version_id)
        .await
        .map_err(ops::api_error)?;
    let hash = formal
        .package_sha256
        .ok_or_else(|| ops::fail(CliErrorCode::Conflict, "正式版本缺少内容包"))?;
    let selfhost = guard.session().deployment().profile() == "selfhost";
    let mut prepared = json!({"sourceOrigin":guard.origin().map_err(ops::internal)?.to_string(),"sourceUserId":guard.user_id(),"catalogUserId":user,"catalogOrigin":crate::catalog::origin().map_err(ops::internal)?,"input":args,"versionId":version_id,"packageSha256":hash,"version":formal.version});
    if selfhost {
        let own = api
            .own_skills()
            .await
            .map_err(ops::api_error)?
            .into_iter()
            .find(|s| s.id == skill)
            .ok_or_else(|| ops::fail(CliErrorCode::PermissionDenied, "当前实例账号没有作者权限"))?;
        let bytes = api.download_card(&hash).await.map_err(ops::api_error)?;
        if format!("{:x}", Sha256::digest(&bytes)) != hash {
            return Err(ops::fail(CliErrorCode::Conflict, "实例正式版本包校验失败"));
        }
        crate::catalog_publish::reject_package_token(
            &bytes,
            guard
                .token_for_request()
                .map_err(|_| ops::fail(CliErrorCode::AccountChanged, "账号已变化"))?,
        )
        .map_err(ops::internal)?;
        let input:crate::catalog_publish::PublishInput=serde_json::from_value(json!({"space":crate::server_request::SpaceRegistry::handle(Some(guard.session())),"sourceSkillId":skill,"clientOperationId":args.value("--client-operation-id")?,"profile":own.profile(),"note":args.values.get("--note")})).map_err(|_|ops::fail(CliErrorCode::ValidationFailed,"实例投稿资料无效"))?;
        prepared["body"] = crate::catalog_publish::body(
            &input,
            prepared["sourceOrigin"].as_str().unwrap(),
            &own.name,
            &formal.version,
            &bytes,
        )
        .map_err(ops::internal)?;
        prepared["route"] = "/api/marketplace/catalog-submissions".into();
    } else {
        if guard.user_id() != user {
            return Err(ops::fail(
                CliErrorCode::AuthIdentityMismatch,
                "官方空间作者与独立商店账号不同，请由人重新选择商店账号",
            ));
        }
        prepared["body"] = json!({"versionId":version_id});
        if let Some(note) = args.values.get("--note") {
            prepared["body"]["note"] = note.clone().into();
        }
        prepared["route"] = format!("/api/marketplace/skills/{skill}/submissions").into();
    }
    catalog::reject(
        &prepared,
        &[guard
            .token_for_request()
            .map_err(|_| ops::fail(CliErrorCode::AccountChanged, "账号已变化"))?],
    )
    .map_err(ops::internal)?;
    Ok(prepared)
}

// Public plans show only metadata. ZIP bytes and source text remain private.
fn public_plan(prepared: &Value) -> Value {
    let mut plan = prepared.clone();
    plan.as_object_mut().unwrap().remove("body");
    plan["requestSha256"] = format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&prepared["body"]).unwrap_or_default())
    )
    .into();
    plan
}

fn confirmed_submission(value: &Value, plan: &Value) -> bool {
    value["id"]
        .as_str()
        .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
        && value["skillId"]
            .as_str()
            .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
        && value["version"]["version"] == plan["version"]
        && value["version"]["packageSha256"] == plan["packageSha256"]
}
async fn execute_mutation(args: &ops::Args, root: &Path) -> ops::Result<Value> {
    let user = catalog::user_id(root).map_err(|_| {
        ops::fail(
            CliErrorCode::AuthRequired,
            "请先由人运行 skillhub catalog login",
        )
    })?;
    let origin = crate::catalog::origin().map_err(ops::internal)?;
    let path = ops::journal_path(root, &origin, &user, args)?;
    let _lock = if args.phase == "apply" {
        Some(
            crate::spaces::try_lock(root, "publish.lock")
                .map_err(ops::internal)?
                .ok_or_else(|| ops::fail(CliErrorCode::Conflict, "另一个发布正在执行"))?,
        )
    } else {
        None
    };
    let previous = ops::read_journal(&path, args)?;
    let source_guard = if args.action == "submit" {
        Some(
            crate::cli_team::verified_guard("marketplace submit")
                .await
                .map_err(|_| ops::fail(CliErrorCode::AuthRequired, "请先登录并验证当前实例账号"))?
                .0,
        )
    } else {
        None
    };
    if let (Some(journal), Some(guard)) = (&previous, &source_guard) {
        if journal.plan["sourceOrigin"] != guard.origin().map_err(ops::internal)?.to_string()
            || journal.plan["sourceUserId"] != guard.user_id()
        {
            return Err(ops::fail(
                CliErrorCode::AccountChanged,
                "此投稿操作属于其他来源空间或账号",
            ));
        }
    }
    if let Some(journal) = &previous {
        if args.phase == "preflight" {
            return ops::preview(journal.plan.clone());
        }
        if args.phase == "apply" {
            ops::check_digest(args, &journal.plan)?;
        }
        if let Some(outcome) = &journal.outcome {
            let result = if args.action == "submit" || args.action == "withdraw" {
                request(
                    root,
                    &user,
                    Method::GET,
                    &format!(
                        "/api/marketplace/mine/{}",
                        outcome["id"]
                            .as_str()
                            .ok_or_else(|| ops::fail(CliErrorCode::Conflict, "投稿回执无效"))?
                    ),
                    None,
                )
                .await?
            } else {
                mine(root, &user, args.value("--skill-id")?).await?
            };
            let matches = match args.action.as_str() {
                "submit" => {
                    result["id"] == outcome["id"]
                        && result["skillId"] == outcome["skillId"]
                        && confirmed_submission(&result, &journal.plan)
                }
                "withdraw" => result["id"] == outcome["id"] && result["status"] == "withdrawn",
                _ => {
                    !result.is_null()
                        && result["skillId"].as_str() == Some(args.value("--skill-id")?)
                        && result["listing"].is_null()
                }
            };
            if !matches {
                return Err(ops::fail(
                    CliErrorCode::OperationOutcomeUnknown,
                    "原操作的目标或固定版本未能读回，请保留操作记录",
                ));
            }
            if let Some(guard) = &source_guard {
                guard
                    .verify_current()
                    .map_err(|_| ops::fail(CliErrorCode::AccountChanged, "实例账号已切换"))?;
            }
            return Ok(json!({"serverConfirmed":true,"recovered":true,"state":result}));
        }
    }
    if args.action == "submit" {
        let guard = source_guard
            .as_ref()
            .ok_or_else(|| ops::fail(CliErrorCode::AuthRequired, "请先登录实例"))?;
        // Probe the restricted author endpoint before offering a confirmable
        // plan. Older Catalog servers must fail before any submission write.
        request(root, &user, Method::GET, "/api/marketplace/mine", None).await?;
        let prepared = match previous.as_ref().and_then(|j| j.request.as_ref()) {
            Some(prepared) => prepared.clone(),
            None => prepare_submit(args, guard, &user).await?,
        };
        let plan = public_plan(&prepared);
        if args.phase == "preflight" {
            return ops::preview(plan);
        }
        if args.phase == "status" {
            // Official source has the same Skill ID; selfhost status needs the
            // idempotency operation's receipt, never a guessed name or label.
            if guard.session().deployment().profile() == "selfhost" {
                return Err(ops::fail(
                    CliErrorCode::OperationOutcomeUnknown,
                    "尚无投稿回执；相同操作 ID 与原计划 apply 可恢复同一投稿",
                ));
            }
            return mine(root, &user, args.value("--skill-id")?).await;
        }
        ops::check_digest(args, &plan)?;
        if previous.as_ref().is_some_and(|j| j.plan != plan) {
            return Err(ops::fail(
                CliErrorCode::PlanStale,
                "投稿冻结内容已变化，请保留原操作记录",
            ));
        }
        let mut journal = ops::Journal {
            input: json!(args),
            plan: plan.clone(),
            plan_digest: ops::digest(&plan)?,
            outcome: None,
            request: Some(prepared.clone()),
        };
        ops::write_journal(&path, &journal)?;
        guard
            .verify_current()
            .map_err(|_| ops::fail(CliErrorCode::AccountChanged, "实例账号已切换"))?;
        let route = prepared["route"].as_str().unwrap();
        let response = if previous.is_some() && guard.session().deployment().profile() != "selfhost"
        {
            let existing = mine(root, &user, args.value("--skill-id")?).await?;
            let submission = &existing["latestSubmission"];
            if source_match(
                submission,
                args.value("--version-id")?,
                prepared["packageSha256"].as_str().unwrap(),
            ) {
                submission.clone()
            } else {
                return Err(ops::fail(
                    CliErrorCode::OperationOutcomeUnknown,
                    "原投稿无法读回；禁止重复提交",
                ));
            }
        } else {
            request(root, &user, Method::POST, route, Some(&prepared["body"])).await?
        };
        let id = response["id"]
            .as_str()
            .filter(|id| uuid::Uuid::parse_str(id).is_ok())
            .ok_or_else(|| {
                ops::fail(
                    CliErrorCode::OperationOutcomeUnknown,
                    "投稿已发送但没有稳定回执，请保留操作 ID",
                )
            })?;
        if !confirmed_submission(&response, &plan)
            || (guard.session().deployment().profile() != "selfhost"
                && response["skillId"].as_str() != Some(args.value("--skill-id")?))
        {
            return Err(ops::fail(
                CliErrorCode::OperationOutcomeUnknown,
                "商店返回的投稿包身份与冻结计划不同，请查询状态",
            ));
        }
        // Save the response before a final GET, so a dropped read is recoverable.
        journal.outcome = Some(response.clone());
        ops::write_journal(&path, &journal)?;
        let confirmed = request(
            root,
            &user,
            Method::GET,
            &format!("/api/marketplace/mine/{id}"),
            None,
        )
        .await?;
        if confirmed["id"] != response["id"]
            || confirmed["skillId"] != response["skillId"]
            || !confirmed_submission(&confirmed, &plan)
        {
            return Err(ops::fail(
                CliErrorCode::OperationOutcomeUnknown,
                "投稿读回的固定版本不一致，请保留操作 ID",
            ));
        }
        catalog::reject(
            &confirmed,
            &[guard
                .token_for_request()
                .map_err(|_| ops::fail(CliErrorCode::AccountChanged, "实例账号已变化"))?],
        )
        .map_err(ops::internal)?;
        guard
            .verify_current()
            .map_err(|_| ops::fail(CliErrorCode::AccountChanged, "实例账号已切换"))?;
        return Ok(
            json!({"serverConfirmed":true,"clientOperationId":args.value("--client-operation-id")?,"submission":confirmed}),
        );
    }
    let before = if args.action == "withdraw" {
        request(
            root,
            &user,
            Method::GET,
            &format!("/api/marketplace/mine/{}", args.value("--submission-id")?),
            None,
        )
        .await?
    } else {
        mine(root, &user, args.value("--skill-id")?).await?
    };
    let complete = if args.action == "withdraw" {
        before["status"] == "withdrawn"
    } else {
        !before.is_null() && before["listing"].is_null()
    };
    if args.phase == "status" {
        return Ok(json!({"state":before,"serverConfirmed":complete}));
    }
    let plan = json!({"operation":args.action,"catalogUserId":user,"catalogOrigin":origin,"input":args,"before":before});
    if args.phase == "preflight" {
        return ops::preview(plan);
    }
    if previous.is_none() {
        ops::check_digest(args, &plan)?;
    } else if !complete {
        return Err(ops::fail(
            CliErrorCode::OperationOutcomeUnknown,
            "原撤回或下架结果无法确认，请查询 status",
        ));
    }
    let mut journal = ops::Journal {
        input: json!(args),
        plan: plan.clone(),
        plan_digest: ops::digest(&plan)?,
        outcome: None,
        request: None,
    };
    ops::write_journal(&path, &journal)?;
    if !complete {
        if args.action == "withdraw" {
            request(
                root,
                &user,
                Method::POST,
                &format!(
                    "/api/marketplace/submissions/{}/withdraw",
                    args.value("--submission-id")?
                ),
                None,
            )
            .await?;
        } else {
            request(
                root,
                &user,
                Method::DELETE,
                &format!("/api/marketplace/skills/{}", args.value("--skill-id")?),
                None,
            )
            .await?;
        }
    }
    let confirmed = if args.action == "withdraw" {
        request(
            root,
            &user,
            Method::GET,
            &format!("/api/marketplace/mine/{}", args.value("--submission-id")?),
            None,
        )
        .await?
    } else {
        mine(root, &user, args.value("--skill-id")?).await?
    };
    let valid = if args.action == "withdraw" {
        confirmed["status"] == "withdrawn"
    } else {
        !confirmed.is_null() && confirmed["listing"].is_null()
    };
    if !valid {
        return Err(ops::fail(
            CliErrorCode::OperationOutcomeUnknown,
            "撤回或下架状态未收敛，请查询 status",
        ));
    }
    journal.outcome = Some(confirmed.clone());
    ops::write_journal(&path, &journal)?;
    Ok(json!({"serverConfirmed":true,"state":confirmed}))
}

pub(crate) async fn execute(args: &[String]) -> Option<CliCommandOutput> {
    let family = args.first().map(String::as_str)?;
    let action = args.get(1).map(String::as_str).unwrap_or("");
    if family != "catalog"
        && !(family == "marketplace" && matches!(action, "submit" | "withdraw" | "unpublish"))
    {
        return None;
    }
    let root = crate::skillhub_dir();
    let command = format!("{family} {action}");
    let result = if family == "catalog" {
        match action {
            "login" => login(&root, &args[2..]).await,
            "status" if args[2..].is_empty() || args[2..] == ["--json"] => catalog::read(&root)
                .and_then(|s| {
                    serde_json::to_value(catalog::public(s.as_ref()))
                        .map_err(|_| "商店状态编码失败".into())
                })
                .map_err(ops::internal),
            "logout" if args[2..].is_empty() || args[2..] == ["--json"] => {
                if let Err(error) = begin_attempt(&root) {
                    return Some(ops::output(&command, Err(error)));
                }
                let logout_root = &root;
                catalog::logout_at(&root, |session| async move {
                    catalog::send(
                        logout_root,
                        &session,
                        Method::POST,
                        "/api/auth/catalog/logout",
                        None,
                    )
                    .await
                    .map(|_| ())
                })
                .await
                .map(|()| json!({"signedIn":false}))
                .map_err(ops::internal)
            }
            _ => Err(ops::fail(CliErrorCode::ValidationFailed, USAGE)),
        }
    } else {
        let required = match action {
            "submit" => vec!["--skill-id", "--version-id", "--client-operation-id"],
            "withdraw" => vec!["--submission-id", "--client-operation-id"],
            _ => vec!["--skill-id", "--client-operation-id"],
        };
        let mut allowed = required.clone();
        if action == "submit" {
            allowed.push("--note");
        }
        match ops::parse(args, &allowed, &required) {
            Ok(p) => execute_mutation(&p, &root).await,
            Err(_) => Err(ops::fail(CliErrorCode::ValidationFailed, USAGE)),
        }
    };
    Some(ops::output(&command, result))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn public_plan_never_returns_package_or_source_text() {
        let p = public_plan(
            &json!({"packageSha256":"hash","body":{"packageBase64":"PRIVATE_PACKAGE","skillMd":"PRIVATE_TEXT"}}),
        );
        assert!(!p.to_string().contains("PRIVATE"));
        assert!(p["requestSha256"].as_str().is_some());
    }

    #[test]
    fn submission_readback_requires_the_frozen_package_and_label() {
        let plan = json!({"version":"0.1.1","packageSha256":"a".repeat(64)});
        let mut value = json!({"id":uuid::Uuid::new_v4(),"skillId":uuid::Uuid::new_v4(),"version":{"version":"0.1.1","packageSha256":"a".repeat(64)}});
        assert!(confirmed_submission(&value, &plan));
        value["version"]["packageSha256"] = json!("b".repeat(64));
        assert!(!confirmed_submission(&value, &plan));
    }
}
