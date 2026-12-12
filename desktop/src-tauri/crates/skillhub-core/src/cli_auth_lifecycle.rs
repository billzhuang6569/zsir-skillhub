//! Human login and local identity transitions share the desktop's vault and projection transaction.
use crate::{account_vault, cli::*, portal_auth as portal, runtime_env as runtime, spaces};
use reqwest::{Client, Url};
use serde_json::{json, Value};
use std::{io::IsTerminal, path::Path, time::Duration};
use zeroize::Zeroizing;

pub(crate) const USAGE: &str = "用法：\n  skillhub auth login [--device | --no-browser] [--ephemeral] [--json]\n  skillhub auth login --email <email> [--password-stdin] [--ephemeral] [--json]\n  skillhub auth status [--refresh] [--json]\n  skillhub auth logout [--all-devices] [--json]\n  skillhub auth accounts [--json]\n  skillhub auth switch <account-id> [--json]\n  skillhub auth import-guest --preflight [--json]\n  skillhub auth import-guest --apply [--skill-id <id> ...] [--no-agent-enablement] [--merge-keys] [--json]\n  skillhub auth import-guest --keep [--json]";

// Check before helpers that may create/chmod storage. Never repair an unsafe vault implicitly.
pub(crate) fn validate_storage(home: &Path) -> Result<(), String> {
    fn check(path: &Path) -> Result<(), String> {
        let meta = match std::fs::symlink_metadata(path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(_) => return Err("无法检查私有凭据存储".into()),
        };
        if meta.file_type().is_symlink() || (!meta.is_file() && !meta.is_dir()) {
            return Err("私有凭据存储包含不安全链接或特殊文件".into());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if meta.uid() != crate::platform_fs::current_uid()
                || meta.mode() & 0o077 != 0
                || (meta.is_dir() && meta.mode() & 0o777 != 0o700)
                || (meta.is_file()
                    && (path.extension().is_some_and(|ext| ext == "json")
                        || path.file_name().is_some_and(|name| name == "data-key.bin"))
                    && meta.mode() & 0o777 != 0o600)
                || (meta.is_file() && meta.nlink() != 1)
            {
                return Err(
                    "私有凭据存储权限或所有者无效；请恢复目录 0700 / 文件 0600，保留原密钥".into(),
                );
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let file = std::fs::OpenOptions::new()
                .read(true)
                .custom_flags(
                    windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS
                        | windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT,
                )
                .open(path)
                .map_err(|_| "无法检查私有 ACL")?;
            crate::platform_fs::validate_private_key_acl(&file)?;
        }
        Ok(())
    }
    check(home)?;
    let dir = home.join("runtime");
    if std::fs::symlink_metadata(&dir).is_ok() {
        for entry in walkdir::WalkDir::new(&dir).follow_links(false) {
            let entry = entry.map_err(|_| "无法检查私有凭据存储")?;
            check(entry.path())?;
            if entry.file_type().is_file()
                && (entry
                    .file_name()
                    .to_string_lossy()
                    .ends_with(".credential.json")
                    || entry.file_name() == "key-created.json")
            {
                let key = entry
                    .path()
                    .parent()
                    .ok_or("私有凭据目录无效")?
                    .join("data-key.bin");
                if std::fs::symlink_metadata(key).is_err() {
                    return Err(crate::vault_crypto::MISSING.into());
                }
            }
        }
    }
    Ok(())
}

fn url(base: &Url, suffix: &str) -> Result<Url, String> {
    Url::parse(&format!(
        "{}/api/auth/{suffix}",
        spaces::canonical_base(base)
    ))
    .map_err(|_| "认证地址无效".into())
}
fn client(base: &Url) -> Result<Client, String> {
    crate::net::client_builder(base)?
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|_| "无法初始化认证连接".into())
}
async fn product(response: reqwest::Response) -> Result<portal::PortalProductSession, String> {
    let status = response.status();
    let bytes = Zeroizing::new(
        portal::response_bytes(
            response,
            portal::MAX_SKILLHUB_RESPONSE_BYTES,
            "账号响应无效",
        )
        .await?,
    );
    if !status.is_success() {
        return Err(portal::skillhub_error_message(status, &bytes));
    }
    let product = serde_json::from_slice::<portal::ProductSessionResponse>(&bytes)
        .map_err(|_| "登录响应无效")?
        .validate()?;
    crate::catalog_session::reject(
        &serde_json::to_value(&product.user).map_err(|_| "账号资料无效")?,
        &[&product.token],
    )?;
    Ok(product)
}

#[derive(Default, Debug, PartialEq, Eq)]
struct LoginArgs {
    device: bool,
    no_browser: bool,
    ephemeral: bool,
    email: Option<String>,
    password_stdin: bool,
}
fn parse_login(args: &[String]) -> Result<LoginArgs, String> {
    let mut parsed = LoginArgs::default();
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--device" if !parsed.device => parsed.device = true,
            "--no-browser" if !parsed.no_browser => parsed.no_browser = true,
            "--ephemeral" if !parsed.ephemeral => parsed.ephemeral = true,
            "--password-stdin" if !parsed.password_stdin => parsed.password_stdin = true,
            "--email" if parsed.email.is_none() => {
                index += 1;
                parsed.email = Some(args.get(index).ok_or(USAGE)?.clone());
            }
            _ => return Err(USAGE.into()),
        }
        index += 1;
    }
    if (parsed.device && parsed.no_browser)
        || ((parsed.device || parsed.no_browser)
            && (parsed.email.is_some() || parsed.password_stdin))
    {
        return Err(USAGE.into());
    }
    Ok(parsed)
}

fn password_input(args: &LoginArgs) -> Result<(String, Zeroizing<String>), String> {
    let stdin = std::io::stdin();
    let email = if let Some(email) = &args.email {
        email.clone()
    } else {
        if !stdin.is_terminal() || !std::io::stderr().is_terminal() {
            return Err("请指定 --email 并用 --password-stdin 从受控管道输入密码".into());
        }
        eprintln!("邮箱：");
        let mut email = String::new();
        stdin.read_line(&mut email).map_err(|_| "无法读取邮箱")?;
        email.trim().to_string()
    };
    if email.len() > 254 || !email.contains('@') || email.chars().any(char::is_whitespace) {
        return Err("邮箱格式无效".into());
    }
    let password = if args.password_stdin {
        if stdin.is_terminal() {
            return Err("--password-stdin 只接受受控管道或 FD 重定向".into());
        }
        crate::cli_operations::read_env_set_value(&mut stdin.lock())?
    } else {
        if !stdin.is_terminal() || !std::io::stderr().is_terminal() {
            return Err("请在人类终端无回显输入密码，或显式使用 --password-stdin".into());
        }
        let _echo = crate::cli_operations::InputEcho::hide()?;
        eprintln!("密码（不显示；Ctrl-C 取消）：");
        let result = crate::cli_operations::read_tty_value(&mut stdin.lock());
        eprintln!();
        result?
    };
    if password.is_empty() || password.len() > 1024 || password.chars().any(char::is_control) {
        return Err("密码格式无效".into());
    }
    Ok((email, password))
}

async fn login_credentials(
    deployment: &spaces::Deployment,
    args: &LoginArgs,
) -> Result<portal::PortalProductSession, String> {
    let base = deployment
        .base()?
        .ok_or("仅本机空间不需要登录；请先 server use official 或指定自部署地址")?;
    let client = client(&base)?;
    if matches!(deployment, spaces::Deployment::Selfhost { .. }) {
        if args.device || args.no_browser {
            return Err("自部署空间使用邮箱和密码登录".into());
        }
        deployment.verify_pin(&crate::skillhub_dir(), false)?;
        spaces::verify_deployment_identity(deployment).await?;
        let info = spaces::public_json(&client, &base, "/health")
            .await
            .map_err(|e| e.message)?;
        if info["auth"]["password"] != true {
            return Err("此实例未提供密码登录".into());
        }
        let (email, password) = password_input(args)?;
        // Recheck after interactive input, before transmitting any credential.
        spaces::verify_deployment_identity(deployment).await?;
        let response = client
            .post(url(&base, "login")?)
            .json(&json!({"email":email,"password":&*password}))
            .send()
            .await
            .map_err(|_| "登录连接失败；未跟随任何重定向")?;
        let result = product(response).await?;
        crate::catalog_session::reject(
            &serde_json::to_value(&result.user).map_err(|_| "账号资料无效")?,
            &[&password],
        )?;
        return Ok(result);
    }
    if args.email.is_some() || args.password_stdin {
        return Err("官方空间必须通过一探门户登录".into());
    }
    let (tokens, nonce) = portal_credentials(args.device, args.no_browser).await?;
    let body = exchange_body(&tokens, nonce.as_ref(), false);
    let response = client
        .post(url(&base, "yitan/exchange")?)
        .json(&body)
        .send()
        .await
        .map_err(|_| "无法连接账号交换服务")?;
    let result = product(response).await?;
    crate::catalog_session::reject(
        &serde_json::to_value(&result.user).map_err(|_| "账号资料无效")?,
        &[&tokens.access_token, &tokens.id_token],
    )?;
    Ok(result)
}

pub(crate) async fn portal_credentials(
    device: bool,
    no_browser: bool,
) -> Result<(portal::PortalTokens, Option<portal::SecretString>), String> {
    Ok(if device {
        if !std::io::stderr().is_terminal() {
            return Err("请在人类终端运行 --device；确认代码不会输出到日志或 JSON".into());
        }
        let tokens = crate::portal_device::credentials(|uri, complete, code, expires| {
            eprintln!("请在可信设备上打开 {uri}\n输入代码：{code}\n有效期：{expires} 秒。Ctrl-C 仅停止本机等待，门户授权请求将自行过期。");
            if let Some(complete) = complete { eprintln!("也可打开：{complete}"); }
            Ok(())
        }).await?;
        (tokens, None)
    } else {
        let client_id = crate::portal_device::cli_client_id(false)?;
        let (_cancel, mut receiver) = tokio::sync::watch::channel(false);
        let (tokens, nonce) = portal::portal_credentials_with(portal::PortalAuthMode::Login, &mut receiver, &client_id, |url, port| {
            if no_browser {
                if !std::io::stderr().is_terminal() { return Err("请在人类终端运行 --no-browser；授权 URL 不写入日志或 JSON".into()); }
                eprintln!("在有浏览器的电脑执行（将 <host> 换成 SSH 主机）：\nssh -N -L 127.0.0.1:{port}:127.0.0.1:{port} <host>\n保持转发，再在该电脑浏览器打开：\n{url}");
                Ok(())
            } else { open::that(url.as_str()).map_err(|_| "无法打开浏览器；请使用 --no-browser 或 --device".into()) }
        }).await?;
        (tokens, Some(nonce))
    })
}

pub(crate) fn exchange_body(
    tokens: &portal::PortalTokens,
    nonce: Option<&portal::SecretString>,
    catalog: bool,
) -> Value {
    let mut body = json!({"accessToken":tokens.access_token,"idToken":tokens.id_token});
    if let Some(nonce) = nonce {
        body["nonce"] = nonce.as_str().into();
    } else {
        body["grantType"] = "device_code".into();
    }
    if catalog {
        body["purpose"] = "catalog".into();
    }
    body
}

static LOGIN: std::sync::LazyLock<portal::PortalAuthState> =
    std::sync::LazyLock::new(portal::PortalAuthState::default);

async fn login(home: &Path, args: &[String]) -> Result<Value, String> {
    login_with(home, args, |deployment, args| async move {
        login_credentials(&deployment, &args).await
    })
    .await
}

struct LoginAttempt(uuid::Uuid);
impl Drop for LoginAttempt {
    fn drop(&mut self) {
        LOGIN.finish(self.0);
    }
}

struct PersistentAttempt<'a> {
    home: &'a Path,
    id: uuid::Uuid,
}
impl<'a> PersistentAttempt<'a> {
    fn begin(home: &'a Path, id: uuid::Uuid) -> Result<Self, String> {
        let _lock = spaces::try_lock(home, "auth-attempt.lock")?.ok_or("正在发起登录，请重试")?;
        runtime::write_private_json(&home.join("runtime/auth-attempt.json"), &id)?;
        Ok(Self { home, id })
    }
    fn current(&self) -> bool {
        runtime::read_private_json::<uuid::Uuid>(&self.home.join("runtime/auth-attempt.json"))
            .is_ok_and(|id| id == self.id)
    }
    async fn superseded(&self) {
        loop {
            if !self.current() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
}

async fn login_with<F, Fut>(home: &Path, args: &[String], authenticate: F) -> Result<Value, String>
where
    F: FnOnce(spaces::Deployment, LoginArgs) -> Fut,
    Fut: std::future::Future<Output = Result<portal::PortalProductSession, String>>,
{
    let args = parse_login(args)?;
    let (id, mut cancel) = LOGIN.begin()?;
    let _attempt = LoginAttempt(id);
    let ephemeral =
        args.ephemeral || std::env::var("SKILLHUB_AUTH_EPHEMERAL").is_ok_and(|v| v == "1");
    let initial = runtime::optional_session_snapshot_at(home)?;
    let deployment = initial
        .as_ref()
        .map_or(spaces::Deployment::Official, |s| s.deployment().clone());
    let persistent = if ephemeral {
        None
    } else {
        runtime::ensure_private_directory(home)?;
        Some(PersistentAttempt::begin(home, id)?)
    };
    // Hold no persistent session/transaction at all in temporary-container mode.
    let mut transaction = if ephemeral {
        None
    } else {
        let mut attempts = 0;
        loop {
            if !persistent.as_ref().is_some_and(PersistentAttempt::current) {
                return Err("登录已被新的请求取代".into());
            }
            match spaces::SwitchTransaction::begin(home, true) {
                Ok(transaction) => {
                    if transaction.pending().deployment() != &deployment {
                        return Err("登录期间服务器空间已改变，请重试".into());
                    }
                    break Some(transaction);
                }
                Err(error) if attempts >= 20 => return Err(error),
                Err(_) => {
                    attempts += 1;
                    tokio::time::sleep(Duration::from_millis(50)).await;
                }
            }
        }
    };
    let product = tokio::select! {
        biased;
        _ = cancel.changed() => return Err("登录已被新的请求取代，本次结果已丢弃".into()),
        _ = async { match &persistent { Some(attempt) => attempt.superseded().await, None => std::future::pending().await } } => return Err("登录已被新的进程取代，本次结果已丢弃".into()),
        _ = tokio::signal::ctrl_c() => return Err("登录已取消；门户请求将自行过期，本机未保存新会话".into()),
        result = authenticate(deployment.clone(), args) => result?,
    };
    let user = serde_json::to_value(&product.user).map_err(|_| "账号资料无效")?;
    let _attempt_lock = if let Some(attempt) = &persistent {
        let lock = spaces::try_lock(home, "auth-attempt.lock")?.ok_or("登录请求已改变，请重试")?;
        if !attempt.current() {
            return Err("登录已被新的进程取代，本次结果已丢弃".into());
        }
        Some(lock)
    } else {
        None
    };
    LOGIN.commit_if_active(id, || {
        if let Some(transaction) = &mut transaction {
            let session =
                transaction.commit(deployment, Some((&product.token, &product.user.id)))?;
            account_vault::remember(home, &session, &user)?;
        }
        Ok(())
    })?;
    Ok(
        json!({"user":user,"ephemeral":ephemeral,"persisted":!ephemeral,"guestImported":false,
        "nextAction":if ephemeral { "此进程结束即丢弃会话；未改动持久账号" } else { "skillhub auth import-guest --preflight" }}),
    )
}

async fn logout(home: &Path, args: &[String]) -> Result<Value, String> {
    let all = match args {
        [] => false,
        [flag] if flag == "--all-devices" => true,
        _ => return Err(USAGE.into()),
    };
    let Some(current) = runtime::optional_session_snapshot_at(home)? else {
        return if all {
            Err("当前没有可用于全设备登出的会话".into())
        } else {
            Ok(json!({"localSignedOut":true,"allDevicesSignedOut":false}))
        };
    };
    let mut transaction = spaces::SwitchTransaction::begin_expected(home, true, Some(&current))?;
    if all {
        let token = current
            .auth_token()
            .ok_or("当前没有可用于全设备登出的会话")?;
        spaces::verify_remote_identity(&current).await?;
        let base = current.server_origin()?;
        let response = client(&base)?
            .post(url(&base, "logout-all")?)
            .bearer_auth(token)
            .send()
            .await
            .map_err(|_| "远端全设备登出失败；本机会话保留，远端结果未确认")?;
        if !response.status().is_success() {
            return Err("远端全设备登出未成功，本机会话保留".into());
        }
    }
    transaction.commit(current.deployment().clone(), None)?;
    // Delete only this exact issuer/instance/user's reusable business credential.
    let id = account_vault::id(&current)?;
    if account_vault::list(home, &current)?
        .iter()
        .any(|account| account.id == id)
    {
        account_vault::forget(home, &current, &id)?;
    }
    Ok(json!({"localSignedOut":true,"allDevicesSignedOut":all}))
}

async fn switch(home: &Path, selected: &str) -> Result<Value, String> {
    let current = runtime::runtime_session_snapshot_at(home)?;
    if !account_vault::list(home, &current)?
        .iter()
        .any(|a| a.id == selected)
    {
        return Err("此空间没有该账号；请先切换服务器或重新登录".into());
    }
    let target = account_vault::restore_selected(home, selected)?;
    let mut transaction = spaces::SwitchTransaction::begin_expected(home, true, Some(&current))?;
    spaces::verify_remote_identity(&target).await?;
    let base = target.server_origin()?;
    let token = target.auth_token().ok_or("请重新登录此账号")?;
    let response = client(&base)?
        .get(url(&base, "me")?)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|_| "无法在线验证账号，原会话保留")?;
    let status = response.status();
    let bytes = Zeroizing::new(
        portal::response_bytes(
            response,
            crate::cli_auth::MAX_AUTH_RESPONSE_BYTES,
            "账号响应无效",
        )
        .await?,
    );
    let user = crate::cli_auth::parse_me_response(&bytes).map_err(|_| "请重新登录此账号")?;
    if !status.is_success() || user.id != target.user_id() {
        return Err("账号已失效或身份不符，请重新登录".into());
    }
    let session =
        transaction.commit(target.deployment().clone(), Some((token, target.user_id())))?;
    let value: Value = serde_json::from_slice(&bytes).map_err(|_| "账号响应无效")?;
    account_vault::remember(home, &session, &value["user"])?;
    Ok(json!({"accountId":selected,"switched":true,"guestImported":false}))
}

async fn import_guest(args: &[String]) -> Result<Value, String> {
    let current = runtime::runtime_session_snapshot()?;
    let space = crate::server_request::SpaceRegistry::handle(Some(&current));
    let mut mode = None;
    let mut skill_ids = Vec::new();
    let mut agents = true;
    let mut keys = false;
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--preflight" | "--apply" | "--keep" if mode.is_none() => {
                mode = Some(args[index].as_str())
            }
            "--skill-id" => {
                index += 1;
                skill_ids.push(args.get(index).ok_or(USAGE)?.clone());
            }
            "--no-agent-enablement" if agents => agents = false,
            "--merge-keys" if !keys => keys = true,
            _ => return Err(USAGE.into()),
        }
        index += 1;
    }
    let mode = mode.ok_or(USAGE)?;
    let candidates = crate::guest_import::inspect_guest_import_candidates(space.clone()).await?;
    let candidates = serde_json::to_value(candidates).map_err(|_| "访客预检失败")?;
    if skill_ids.is_empty() {
        skill_ids = candidates["skills"]
            .as_array()
            .ok_or("访客预检失败")?
            .iter()
            .filter_map(|v| v["id"].as_str().map(str::to_owned))
            .collect();
    }
    let options =
        json!({"skillIds":skill_ids,"importAgentEnablement":agents,"mergeGuestKeys":keys});
    match mode {
        "--apply" => {
            crate::guest_import::import_guest_workspace_to_current_account(
                space,
                serde_json::from_value(options.clone()).map_err(|_| "导入选项无效")?,
            )
            .await?
        }
        "--keep" => crate::guest_import::keep_guest_workspace(space).await?,
        _ => (),
    }
    Ok(
        json!({"candidates":candidates,"options":options,"applied":mode == "--apply","kept":mode == "--keep"}),
    )
}

pub(crate) async fn execute(args: &[String]) -> CliCommandOutput {
    let home = crate::skillhub_dir();
    let args = args.strip_suffix(&["--json".to_string()]).unwrap_or(args);
    let command = match args.get(1).map(String::as_str) {
        Some("login") => "auth login",
        Some("logout") => "auth logout",
        Some("accounts") => "auth accounts",
        Some("switch") => "auth switch",
        Some("import-guest") => "auth import-guest",
        _ => "auth",
    };
    let result = async {
        validate_storage(&home)?;
        match args.get(1).map(String::as_str) {
            Some("login") => login(&home, &args[2..]).await,
            Some("logout") => logout(&home, &args[2..]).await,
            Some("accounts") if args.len() == 2 => {
                let Some(session) = runtime::optional_session_snapshot_at(&home)? else {
                    return Ok(json!([]));
                };
                serde_json::to_value(account_vault::list(&home, &session)?)
                    .map_err(|_| "账号列表不可用".into())
            }
            Some("switch") if args.len() == 3 => switch(&home, &args[2]).await,
            Some("import-guest") => import_guest(&args[2..]).await,
            _ => Err(USAGE.into()),
        }
    }
    .await;
    match result {
        Ok(data) => CliCommandOutput::success(
            command,
            CliAccount::state(CliAccountState::Unknown),
            data,
            vec![],
            vec![],
        ),
        Err(message) => crate::cli_server::failure(
            command,
            if message == USAGE {
                CliErrorCode::ValidationFailed
            } else {
                CliErrorCode::AuthSessionUnsafe
            },
            message.clone(),
            if message == USAGE {
                EXIT_USAGE
            } else {
                EXIT_AUTH
            },
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn persistent_attempt_ids_invalidate_other_processes_without_storing_credentials() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        runtime::ensure_private_directory(&root).unwrap();
        let first = PersistentAttempt::begin(&root, uuid::Uuid::new_v4()).unwrap();
        assert!(first.current());
        let second = PersistentAttempt::begin(&root, uuid::Uuid::new_v4()).unwrap();
        assert!(!first.current());
        assert!(second.current());
        tokio::time::timeout(Duration::from_millis(100), first.superseded())
            .await
            .unwrap();
        assert!(!root.join("runtime/session.json").exists());
        assert!(!root.join("runtime/account-vault").exists());
        std::fs::remove_dir_all(root).unwrap();
    }
    fn fixture_product() -> portal::PortalProductSession {
        serde_json::from_value::<portal::ProductSessionResponse>(json!({
            "token":"fixture.ephemeral.bearer","tokenType":"Bearer","expiresIn":3600,
            "user":{"id":uuid::Uuid::new_v4().to_string(),"email":"ephemeral@example.test","displayName":"Temporary"}
        })).unwrap().validate().unwrap()
    }

    #[tokio::test]
    async fn ephemeral_success_and_superseded_attempts_never_write_sessions_or_vaults() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let args = vec!["--ephemeral".into()];
        let output = login_with(&root, &args, |_, _| async { Ok(fixture_product()) })
            .await
            .unwrap();
        assert_eq!(output["persisted"], false);
        assert!(!root.exists());
        assert!(!output.to_string().contains("fixture.ephemeral.bearer"));
        let old = login_with(&root, &args, |_, _| std::future::pending());
        let new = async {
            tokio::task::yield_now().await;
            login_with(&root, &args, |_, _| async { Ok(fixture_product()) }).await
        };
        let (old, new) = tokio::join!(old, new);
        assert!(old.is_err());
        assert!(new.is_ok());
        assert!(!root.exists());
    }
    #[tokio::test]
    async fn local_logout_forgets_only_current_account_and_never_contacts_server() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        runtime::ensure_private_directory(&root).unwrap();
        let deployment = spaces::Deployment::Official;
        let old = runtime::new_space_session_at(
            &root,
            deployment.clone(),
            Some(("old.fixture.token", &uuid::Uuid::new_v4().to_string())),
            0,
        )
        .unwrap();
        runtime::write_space_session_at(&root, &old).unwrap();
        account_vault::remember(&root, &old, &json!({})).unwrap();
        let other = runtime::new_space_session_at(
            &root,
            deployment,
            Some(("other.fixture.token", &uuid::Uuid::new_v4().to_string())),
            0,
        )
        .unwrap();
        account_vault::remember(&root, &other, &json!({})).unwrap();
        let result = logout(&root, &[]).await.unwrap();
        assert_eq!(result["allDevicesSignedOut"], false);
        let guest = runtime::read_session_at(&root).unwrap();
        assert!(guest.auth_token().is_none());
        assert_ne!(guest.user_id(), old.user_id());
        let accounts = account_vault::list(&root, &guest).unwrap();
        assert_eq!(accounts.len(), 1);
        assert_eq!(accounts[0].user_id, other.user_id());
        assert!(!crate::identity_switch::pending(&root));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[tokio::test]
    async fn failed_remote_logout_keeps_original_session_and_credential() {
        use spaces::rebind_tests::{Home, HttpFixture};
        let root = Home::new();
        let server = HttpFixture::start("ok");
        let report = spaces::inspect_connection(&root.0, &server.origin).await;
        let current = root.signed_in(report.deployment.unwrap());
        account_vault::remember(&root.0, &current, &json!({})).unwrap();
        assert!(logout(&root.0, &["--all-devices".into()]).await.is_err());
        let after = runtime::read_session_at(&root.0).unwrap();
        assert_eq!(after.auth_token(), current.auth_token());
        assert_eq!(after.user_id(), current.user_id());
        assert_eq!(account_vault::list(&root.0, &after).unwrap().len(), 1);
        let requests = server.requests.lock().unwrap();
        assert!(requests
            .iter()
            .any(|r| r.contains("POST /prefix/api/auth/logout-all ")));
        assert!(requests
            .iter()
            .all(|r| !r.contains("POST /prefix/api/auth/logout ")));
    }
    #[test]
    fn login_parser_rejects_plaintext_password_and_conflicting_modes() {
        for args in [
            vec!["--password", "secret"],
            vec!["--device", "--no-browser"],
            vec!["--device", "--email", "a@b.test"],
        ] {
            assert!(parse_login(&args.into_iter().map(str::to_owned).collect::<Vec<_>>()).is_err());
        }
        assert!(parse_login(&["--ephemeral".into(), "--device".into()]).is_ok());
    }
    #[cfg(unix)]
    #[test]
    fn storage_refuses_unsafe_permissions_symlinks_and_hardlinks_without_repair() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        runtime::ensure_private_directory(&root).unwrap();
        runtime::ensure_private_directory(&root.join("runtime")).unwrap();
        runtime::write_private_json(&root.join("runtime/session.json"), &json!({})).unwrap();
        assert!(validate_storage(&root).is_ok());
        std::fs::set_permissions(
            root.join("runtime/session.json"),
            std::fs::Permissions::from_mode(0o644),
        )
        .unwrap();
        assert!(validate_storage(&root).is_err());
        assert_eq!(
            std::fs::metadata(root.join("runtime/session.json"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o644
        );
        std::fs::remove_file(root.join("runtime/session.json")).unwrap();
        symlink("/tmp", root.join("runtime/link")).unwrap();
        assert!(validate_storage(&root).is_err());
        std::fs::remove_file(root.join("runtime/link")).unwrap();
        runtime::write_private_json(&root.join("runtime/a.json"), &json!({})).unwrap();
        std::fs::hard_link(root.join("runtime/a.json"), root.join("runtime/b.json")).unwrap();
        assert!(validate_storage(&root).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }
}
