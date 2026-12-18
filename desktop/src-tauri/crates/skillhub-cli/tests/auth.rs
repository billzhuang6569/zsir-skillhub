use serde_json::{json, Value};
use std::{
    io::{Read, Write},
    net::TcpListener,
    path::PathBuf,
    process::{Command, Output, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU16, Ordering},
        Arc, Mutex,
    },
    thread,
    time::Duration,
};

const USER: &str = "72700000-0000-4000-8000-000000000001";
const INSTANCE: &str = "72700000-0000-4000-8000-000000000002";
const CARD_SHA: &str = "9cff48413e85d7e710852002fa87c41a3ba8a1c914c0cdf5589a74034e799f66";
// Stored ZIP fixture, containing only the public SKILL.md below.
const CARD_PACKAGE: &[u8] = b"PK\x03\x04\x14\x00\x00\x00\x00\x00\x00\x00!\\\xa6^W\xa6<\x00\x00\x00<\x00\x00\x00\x08\x00\x00\x00SKILL.md---\nname: cloud-demo\ndescription: Cloud fixture\n---\n# Cloud\nPK\x01\x02\x14\x03\x14\x00\x00\x00\x00\x00\x00\x00!\\\xa6^W\xa6<\x00\x00\x00<\x00\x00\x00\x08\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\xa4\x81\x00\x00\x00\x00SKILL.mdPK\x05\x06\x00\x00\x00\x00\x01\x00\x01\x006\x00\x00\x00b\x00\x00\x00\x00\x00";

struct Fixture {
    home: PathBuf,
    origin: String,
    stop: Arc<AtomicBool>,
    changed: Arc<AtomicBool>,
    redirect: Arc<AtomicBool>,
    renew_status: Arc<AtomicU16>,
    requests: Arc<Mutex<Vec<String>>>,
    library: Arc<Mutex<Option<Value>>>,
    worker: Option<thread::JoinHandle<()>>,
}
impl Fixture {
    fn new() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let origin = format!("http://{}/prefix", listener.local_addr().unwrap());
        let home = std::env::temp_dir().join(format!(
            "skillhub-cli-auth-{}-{}",
            std::process::id(),
            listener.local_addr().unwrap().port()
        ));
        std::fs::create_dir_all(&home).unwrap();
        // Windows resolves Local AppData within the child process's isolated
        // USERPROFILE only when the known folder exists.
        #[cfg(windows)]
        std::fs::create_dir_all(home.join("AppData").join("Local")).unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let changed = Arc::new(AtomicBool::new(false));
        let redirect = Arc::new(AtomicBool::new(false));
        let renew_status = Arc::new(AtomicU16::new(200));
        let requests = Arc::new(Mutex::new(Vec::new()));
        let library: Arc<Mutex<Option<Value>>> = Arc::new(Mutex::new(None));
        let library_worker = library.clone();
        let (stop_worker, changed_worker, redirect_worker, seen) = (
            stop.clone(),
            changed.clone(),
            redirect.clone(),
            requests.clone(),
        );
        let renew_worker = renew_status.clone();
        let worker = thread::spawn(move || {
            while !stop_worker.load(Ordering::SeqCst) {
                let (mut stream, _) = match listener.accept() {
                    Ok(value) => value,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(2));
                        continue;
                    }
                    Err(e) => panic!("mock listener: {e}"),
                };
                stream.set_nonblocking(false).unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut request = Vec::new();
                loop {
                    let mut buffer = [0; 4096];
                    let count = stream.read(&mut buffer).unwrap();
                    if count == 0 {
                        break;
                    }
                    request.extend_from_slice(&buffer[..count]);
                    if let Some(end) = request.windows(4).position(|v| v == b"\r\n\r\n") {
                        let header = String::from_utf8_lossy(&request[..end]);
                        let size = header
                            .lines()
                            .find_map(|line| {
                                line.to_ascii_lowercase()
                                    .strip_prefix("content-length:")
                                    .and_then(|v| v.trim().parse::<usize>().ok())
                            })
                            .unwrap_or(0);
                        if request.len() >= end + 4 + size {
                            break;
                        }
                    }
                }
                let request = String::from_utf8(request).unwrap();
                let path = request.split_whitespace().nth(1).unwrap_or("").to_string();
                seen.lock().unwrap().push(request);
                if path == format!("/prefix/api/cards/{CARD_SHA}") {
                    write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nX-Checksum-Sha256: {CARD_SHA}\r\nConnection: close\r\n\r\n", CARD_PACKAGE.len()).unwrap();
                    stream.write_all(CARD_PACKAGE).unwrap();
                    continue;
                }
                let user = json!({"id":USER,"email":"cli@example.test","displayName":"CLI","avatarUrl":null,"marketplaceRole":"user"});
                let (status, body, extra) = match path.as_str() {
                    "/prefix/health" => (
                        200,
                        json!({"profile":"selfhost","status":"ok","version":"0.36.0","auth":{"password":true,"yitanOidc":false,"registration":"closed"},
                        "features":{"marketplace":false,"ai":false,"avatars":false},"media":{"allowedImageHosts":[]},
                        "instance":{"id":if changed_worker.load(Ordering::SeqCst) { USER } else { INSTANCE },"publicKey":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"},"capabilities":if library_worker.lock().unwrap().is_some() { vec!["skills.library-sync.v1"] } else { vec![] }}),
                        "",
                    ),
                    "/prefix/api/setup/status" => (200, json!({"initialized":true}), ""),
                    "/prefix/api/auth/login" if redirect_worker.load(Ordering::SeqCst) => {
                        (302, json!({}), "Location: http://127.0.0.1:1/stolen\r\n")
                    }
                    "/prefix/api/auth/login" => (
                        200,
                        json!({"token":"fixture-business-bearer","tokenType":"Bearer","expiresIn":3600,"user":user}),
                        "",
                    ),
                    "/prefix/api/auth/me" => (
                        200,
                        json!({"user":user,"tokenIssuedAt":"2020-01-01T00:00:00Z","tokenExpiresAt":"2021-01-01T00:00:00Z"}),
                        "",
                    ),
                    "/prefix/api/auth/renew" => (
                        renew_worker.load(Ordering::SeqCst),
                        json!({"token":"fixture-renewed-bearer","tokenType":"Bearer","expiresIn":3600,"user":user}),
                        "",
                    ),
                    "/prefix/api/library" => (
                        200,
                        json!({"entries":library_worker.lock().unwrap().clone().unwrap_or(json!([]))}),
                        "",
                    ),
                    _ => (503, json!({"error":"fixture unavailable"}), ""),
                };
                let body = body.to_string();
                let response = format!("HTTP/1.1 {status} Mock\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{extra}Connection: close\r\n\r\n{body}", body.len());
                stream.write_all(response.as_bytes()).unwrap();
            }
        });
        Self {
            home,
            origin,
            stop,
            changed,
            redirect,
            renew_status,
            requests,
            library,
            worker: Some(worker),
        }
    }
    fn run(&self, args: &[&str], input: Option<&str>) -> Output {
        let mut child = Command::new(env!("CARGO_BIN_EXE_skillhub"))
            .args(args)
            .env("HOME", &self.home)
            .env("USERPROFILE", &self.home)
            .env_remove("SKILLHUB_AUTH_EPHEMERAL")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        if let Some(input) = input {
            child
                .stdin
                .take()
                .unwrap()
                .write_all(input.as_bytes())
                .unwrap();
        }
        let output = child.wait_with_output().unwrap();
        for secret in [
            "fixture-password",
            "fixture-business-bearer",
            "fixture-renewed-bearer",
        ] {
            assert!(!String::from_utf8_lossy(&output.stdout).contains(secret));
            assert!(!String::from_utf8_lossy(&output.stderr).contains(secret));
        }
        output
    }
    fn data(output: &Output) -> Value {
        serde_json::from_slice(&output.stdout).unwrap()
    }
    fn session(&self) -> Value {
        serde_json::from_slice(
            &std::fs::read(self.home.join(".skillhub/runtime/session.json")).unwrap(),
        )
        .unwrap()
    }
}

#[test]
fn empty_cli_host_lists_and_pulls_cloud_asset_with_verified_local_receipt() {
    let f = Fixture::new();
    let entry = "72800000-0000-4000-8000-000000000001";
    let document = "---\nname: cloud-demo\ndescription: Cloud fixture\n---\n# Cloud\n";
    *f.library.lock().unwrap() = Some(json!([{
        "id":entry,"name":"cloud-demo","revision":1,"deletedAt":null,"sourceKind":"local",
        "profile":{"displayName":"Cloud demo","description":"Cloud fixture","labels":[],"triggerScenarios":[],"compatibleAgents":[],"envDependencies":[]},
        "card":{"sha256":CARD_SHA,"size":CARD_PACKAGE.len(),"contentHash":skillhub_core::library_sync::content::content_hash(&[("SKILL.md",document.as_bytes())]),"executablePaths":[]}
    }]));
    assert!(f.run(&["server", "use", &f.origin], None).status.success());
    assert!(f
        .run(
            &[
                "auth",
                "login",
                "--email",
                "cli@example.test",
                "--password-stdin"
            ],
            Some("fixture-password\n")
        )
        .status
        .success());
    let list = f.run(&["skill", "cloud-list", "--json"], None);
    assert!(
        list.status.success(),
        "{}",
        String::from_utf8_lossy(&list.stdout)
    );
    assert_eq!(Fixture::data(&list)["data"]["entries"][0]["entryId"], entry);
    assert!(Fixture::data(&list)["data"]["entries"][0]["localSkillId"].is_null());
    let pulled = f.run(&["skill", "pull", "--entry-id", entry, "--json"], None);
    assert!(
        pulled.status.success(),
        "{}",
        String::from_utf8_lossy(&pulled.stdout)
    );
    assert_eq!(Fixture::data(&pulled)["data"]["downloaded"], 1);
    assert_eq!(
        Fixture::data(&pulled)["data"]["receipts"][0]["downloaded"],
        true
    );
    let list = Fixture::data(&f.run(&["skill", "cloud-list"], None));
    assert_eq!(list["data"]["entries"][0]["localSkillId"], "cloud-demo");
    let shown = Fixture::data(&f.run(&["skill", "show", "--skill-id", "cloud-demo"], None));
    let source = PathBuf::from(shown["data"]["skill"]["localPath"].as_str().unwrap());
    assert_eq!(
        std::fs::read_to_string(source.join("SKILL.md")).unwrap(),
        document
    );
    assert!(f.run(&["skill", "pull", "--all"], None).status.success());
    assert!(!f
        .requests
        .lock()
        .unwrap()
        .iter()
        .any(|r| r.starts_with("POST /prefix/api/cards")));
}
impl Drop for Fixture {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        self.worker.take().unwrap().join().unwrap();
        // Successful Manager bootstrap now leaves its protected assets in this
        // isolated CLI home. Unlock only those known fixture paths to clean up.
        let manager = self
            .home
            .join(".skillhub/system-skills/yitan-skillhub-manager");
        for path in skillhub_core::system_skill::files()
            .into_iter()
            .map(|(name, _)| manager.join(name))
            .chain([
                manager.join(".skillhub.json"),
                manager.join("references"),
                manager.clone(),
            ])
        {
            if let Ok(metadata) = std::fs::symlink_metadata(&path) {
                if metadata.file_type().is_symlink() {
                    continue;
                }
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700))
                        .unwrap();
                }
                #[cfg(windows)]
                {
                    let mut permissions = metadata.permissions();
                    // 仅 Windows 编译，需清除只读属性才能清理临时文件，Unix 使用 from_mode。
                    #[allow(clippy::permissions_set_readonly_false)]
                    permissions.set_readonly(false);
                    std::fs::set_permissions(&path, permissions).unwrap();
                }
            }
        }
        std::fs::remove_dir_all(&self.home).unwrap();
    }
}

#[test]
fn old_selfhost_refuses_cloud_inventory_pull_and_sync_without_library_requests() {
    let f = Fixture::new();
    assert!(f.run(&["server", "use", &f.origin], None).status.success());
    assert!(f
        .run(
            &[
                "auth",
                "login",
                "--email",
                "cli@example.test",
                "--password-stdin"
            ],
            Some("fixture-password\n")
        )
        .status
        .success());
    for args in [
        vec!["skill", "cloud-list", "--json"],
        vec!["skill", "pull", "--all", "--json"],
        vec!["sync", "--json"],
    ] {
        let output = f.run(&args, None);
        assert_eq!(
            output.status.code(),
            Some(5),
            "{}",
            String::from_utf8_lossy(&output.stdout)
        );
        assert_eq!(
            Fixture::data(&output)["error"]["code"],
            "SERVER_UPGRADE_REQUIRED"
        );
    }
    assert!(!f
        .requests
        .lock()
        .unwrap()
        .iter()
        .any(|request| request.starts_with("GET /prefix/api/library")
            || request.starts_with("POST /prefix/api/cards")));
}

fn local_handoff_fixture(f: &Fixture) -> PathBuf {
    let cli = f.home.join(if cfg!(windows) {
        ".local/bin/claude.cmd"
    } else {
        ".local/bin/claude"
    });
    std::fs::create_dir_all(cli.parent().unwrap()).unwrap();
    std::fs::write(&cli, "#!/bin/sh\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let agent = f.home.join(".claude/skills");
    std::fs::create_dir_all(&agent).unwrap();
    let source = f.home.join("source");
    std::fs::create_dir(&source).unwrap();
    std::fs::write(
        source.join("SKILL.md"),
        "---\nname: handoff-demo\ndescription: Test handoff\n---\n# Original\n",
    )
    .unwrap();
    let source = source.to_str().unwrap();
    let preview = Fixture::data(&f.run(
        &[
            "skill",
            "import",
            "preflight",
            "--path",
            source,
            "--skill-id",
            "handoff-demo",
        ],
        None,
    ));
    let digest = preview["data"]["planDigest"].as_str().unwrap();
    let applied = f.run(
        &[
            "skill",
            "import",
            "apply",
            "--path",
            source,
            "--skill-id",
            "handoff-demo",
            "--plan-digest",
            digest,
        ],
        None,
    );
    assert!(
        applied.status.success(),
        "{}",
        String::from_utf8_lossy(&applied.stdout)
    );
    agent.join("handoff-demo")
}

#[test]
fn cli_policy_reconcile_keeps_explicit_disable_and_unmanage_hands_back_local_files() {
    let f = Fixture::new();
    assert!(f.run(&["server", "use", &f.origin], None).status.success());
    assert!(f
        .run(
            &[
                "auth",
                "login",
                "--email",
                "cli@example.test",
                "--password-stdin"
            ],
            Some("fixture-password\n")
        )
        .status
        .success());
    let target = local_handoff_fixture(&f);
    let install = Fixture::data(&f.run(
        &[
            "skill",
            "install",
            "preflight",
            "--skill-id",
            "handoff-demo",
            "--agent",
            "claude",
        ],
        None,
    ));
    let installed = f.run(
        &[
            "skill",
            "install",
            "apply",
            "--skill-id",
            "handoff-demo",
            "--agent",
            "claude",
            "--plan-digest",
            install["data"]["planDigest"]
                .as_str()
                .unwrap_or_else(|| panic!("install preflight: {install}")),
        ],
        None,
    );
    assert!(
        installed.status.success(),
        "{}",
        String::from_utf8_lossy(&installed.stdout)
    );
    let preview = Fixture::data(&f.run(
        &[
            "skill",
            "disable",
            "preflight",
            "--skill-id",
            "handoff-demo",
            "--agent",
            "claude",
        ],
        None,
    ));
    let digest = preview["data"]["planDigest"].as_str().unwrap();
    let disabled = f.run(
        &[
            "skill",
            "disable",
            "apply",
            "--skill-id",
            "handoff-demo",
            "--agent",
            "claude",
            "--plan-digest",
            digest,
        ],
        None,
    );
    assert!(
        disabled.status.success(),
        "{}",
        String::from_utf8_lossy(&disabled.stdout)
    );
    assert!(f
        .run(
            &[
                "agent",
                "policy",
                "set",
                "--mode",
                "default-agents",
                "--agent",
                "claude",
                "--json"
            ],
            None
        )
        .status
        .success());
    assert_eq!(
        Fixture::data(&f.run(&["agent", "policy", "show"], None))["data"]["autoEnableMode"],
        "default_agents"
    );
    for _ in 0..2 {
        let output = f.run(&["agent", "reconcile", "--json"], None);
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stdout)
        );
        let data = Fixture::data(&output);
        assert!(data["data"]["rows"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["agentKey"] == "claude" && row["intent"] == "disabled"));
        assert!(!target.exists());
    }
    let preview = f.run(
        &[
            "skill",
            "unmanage",
            "preflight",
            "--skill-id",
            "handoff-demo",
            "--agent",
            "claude",
            "--json",
        ],
        None,
    );
    assert!(
        preview.status.success(),
        "{}",
        String::from_utf8_lossy(&preview.stdout)
    );
    let data = Fixture::data(&preview);
    let applied = f.run(
        &[
            "skill",
            "unmanage",
            "apply",
            "--skill-id",
            "handoff-demo",
            "--agent",
            "claude",
            "--plan-digest",
            data["data"]["planDigest"].as_str().unwrap(),
        ],
        None,
    );
    assert!(
        applied.status.success(),
        "{}",
        String::from_utf8_lossy(&applied.stdout)
    );
    assert_eq!(
        Fixture::data(&applied)["data"]["managedSourceRetained"],
        false
    );
    assert!(std::fs::symlink_metadata(&target).unwrap().is_dir());
    assert!(std::fs::read_to_string(target.join("SKILL.md"))
        .unwrap()
        .contains("# Original"));
    let journal = std::fs::read_dir(f.home.join(".skillhub/handoffs"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let record: Value = serde_json::from_slice(&std::fs::read(journal).unwrap()).unwrap();
    assert_eq!(record["status"], "completed");
}

#[test]
fn cli_unmanage_rejects_stale_plan_and_retains_synced_account_source() {
    let f = Fixture::new();
    assert!(f.run(&["server", "use", &f.origin], None).status.success());
    assert!(f
        .run(
            &[
                "auth",
                "login",
                "--email",
                "cli@example.test",
                "--password-stdin"
            ],
            Some("fixture-password\n")
        )
        .status
        .success());
    let target = local_handoff_fixture(&f);
    let shown = Fixture::data(&f.run(&["skill", "show", "--skill-id", "handoff-demo"], None));
    let source = PathBuf::from(shown["data"]["skill"]["localPath"].as_str().unwrap());
    let profile_path = source.join(".skillhub.json");
    let mut profile: Value =
        serde_json::from_slice(&std::fs::read(&profile_path).unwrap()).unwrap();
    profile["skillhub"]["libraryAccountId"] = json!(USER);
    profile["skillhub"]["libraryEntryId"] = json!("72800000-0000-4000-8000-000000000001");
    skillhub_core::runtime_env::write_private_json(&profile_path, &profile).unwrap();
    let args = [
        "skill",
        "unmanage",
        "preflight",
        "--skill-id",
        "handoff-demo",
        "--agent",
        "claude",
    ];
    let plan = Fixture::data(&f.run(&args, None));
    std::fs::write(
        source.join("SKILL.md"),
        "---\nname: handoff-demo\ndescription: Test handoff\n---\n# Changed\n",
    )
    .unwrap();
    let stale = f.run(
        &[
            "skill",
            "unmanage",
            "apply",
            "--skill-id",
            "handoff-demo",
            "--agent",
            "claude",
            "--plan-digest",
            plan["data"]["planDigest"].as_str().unwrap(),
        ],
        None,
    );
    assert_eq!(Fixture::data(&stale)["error"]["code"], "PLAN_STALE");
    assert!(!target.exists());
    let plan = Fixture::data(&f.run(&args, None));
    let applied = f.run(
        &[
            "skill",
            "unmanage",
            "apply",
            "--skill-id",
            "handoff-demo",
            "--agent",
            "claude",
            "--plan-digest",
            plan["data"]["planDigest"].as_str().unwrap(),
        ],
        None,
    );
    assert!(
        applied.status.success(),
        "{}",
        String::from_utf8_lossy(&applied.stdout)
    );
    assert_eq!(
        Fixture::data(&applied)["data"]["managedSourceRetained"],
        true
    );
    assert_eq!(Fixture::data(&applied)["data"]["recovery"], "");
    assert!(source.join("SKILL.md").exists());
    assert!(std::fs::symlink_metadata(&target).unwrap().is_dir());
    assert!(std::fs::read_to_string(target.join("SKILL.md"))
        .unwrap()
        .contains("# Changed"));
}

#[test]
fn standalone_password_login_renew_switch_ephemeral_and_local_logout_are_one_lifecycle() {
    let f = Fixture::new();
    assert!(f.run(&["server", "use", &f.origin], None).status.success());
    let login = f.run(
        &[
            "auth",
            "login",
            "--email",
            "cli@example.test",
            "--password-stdin",
        ],
        Some("fixture-password\n"),
    );
    assert!(
        login.status.success(),
        "{}",
        String::from_utf8_lossy(&login.stdout)
    );
    assert_eq!(Fixture::data(&login)["data"]["guestImported"], false);
    let accounts = Fixture::data(&f.run(&["auth", "accounts"], None));
    let selected = accounts["data"][0]["id"].as_str().unwrap();
    assert!(f.run(&["auth", "switch", selected], None).status.success());
    assert!(f
        .run(&["auth", "status", "--refresh"], None)
        .status
        .success());
    assert_eq!(f.session()["authToken"], "fixture-renewed-bearer");
    let session = f.session();
    f.renew_status.store(503, Ordering::SeqCst);
    assert!(f
        .run(&["auth", "status", "--refresh"], None)
        .status
        .success());
    assert_eq!(f.session(), session);
    let temporary = f.run(
        &[
            "auth",
            "login",
            "--email",
            "cli@example.test",
            "--password-stdin",
            "--ephemeral",
        ],
        Some("fixture-password\n"),
    );
    assert!(temporary.status.success());
    assert_eq!(Fixture::data(&temporary)["data"]["persisted"], false);
    assert_eq!(f.session(), session);
    let failed = f.run(&["auth", "logout", "--all-devices"], None);
    assert!(!failed.status.success());
    assert_eq!(f.session()["authToken"], "fixture-renewed-bearer");
    let before = f.requests.lock().unwrap().len();
    assert!(f.run(&["auth", "logout"], None).status.success());
    assert_eq!(f.requests.lock().unwrap().len(), before);
    assert!(f.session()["authToken"].is_null());
    assert_eq!(
        Fixture::data(&f.run(&["auth", "accounts"], None))["data"],
        json!([])
    );
}

#[test]
fn password_is_never_sent_to_a_changed_pin_or_redirect_and_plaintext_argv_is_refused() {
    let f = Fixture::new();
    assert!(f.run(&["server", "use", &f.origin], None).status.success());
    assert!(!f
        .run(&["auth", "login", "--password", "fixture-password"], None)
        .status
        .success());
    f.changed.store(true, Ordering::SeqCst);
    assert!(!f
        .run(
            &[
                "auth",
                "login",
                "--email",
                "cli@example.test",
                "--password-stdin"
            ],
            Some("fixture-password\n")
        )
        .status
        .success());
    assert!(f
        .requests
        .lock()
        .unwrap()
        .iter()
        .all(|r| !r.contains("fixture-password")));
    f.changed.store(false, Ordering::SeqCst);
    f.redirect.store(true, Ordering::SeqCst);
    assert!(!f
        .run(
            &[
                "auth",
                "login",
                "--email",
                "cli@example.test",
                "--password-stdin"
            ],
            Some("fixture-password\n")
        )
        .status
        .success());
    assert!(f.session()["authToken"].is_null());
    assert!(f
        .requests
        .lock()
        .unwrap()
        .iter()
        .all(|r| !r.contains("/stolen")));
}

#[test]
fn renewal_unauthorized_downgrades_only_the_current_session() {
    let f = Fixture::new();
    assert!(f.run(&["server", "use", &f.origin], None).status.success());
    assert!(f
        .run(
            &[
                "auth",
                "login",
                "--email",
                "cli@example.test",
                "--password-stdin"
            ],
            Some("fixture-password\n")
        )
        .status
        .success());
    f.renew_status.store(401, Ordering::SeqCst);
    assert!(!f
        .run(&["auth", "status", "--refresh"], None)
        .status
        .success());
    assert!(f.session()["authToken"].is_null());
}

#[test]
fn catalog_commands_are_dispatched_and_do_not_inherit_or_clear_private_space_auth() {
    let f = Fixture::new();
    assert!(f.run(&["server", "use", &f.origin], None).status.success());
    assert!(f
        .run(
            &[
                "auth",
                "login",
                "--email",
                "cli@example.test",
                "--password-stdin"
            ],
            Some("fixture-password\n")
        )
        .status
        .success());
    let before = f.session();
    for action in ["status", "logout", "status"] {
        let result = f.run(&["catalog", action, "--json"], None);
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stdout)
        );
        assert_eq!(Fixture::data(&result)["data"]["signedIn"], false);
        assert_eq!(
            f.session(),
            before,
            "Catalog must not replace the product identity"
        );
    }
    let result = f.run(
        &["catalog", "login", "--token", "fixture-business-bearer"],
        None,
    );
    assert_eq!(result.status.code(), Some(2));
    assert_eq!(Fixture::data(&result)["error"]["code"], "VALIDATION_FAILED");
    let verified = f.run(&["auth", "status", "--refresh"], None);
    assert!(verified.status.success());
    assert_eq!(Fixture::data(&verified)["account"]["verified"], true);
}
