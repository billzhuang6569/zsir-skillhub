use serde_json::Value;

fn find_key_index(root: &Path) -> Option<PathBuf> {
    for entry in std::fs::read_dir(root).ok()? {
        let path = entry.ok()?.path();
        if path.is_dir() {
            if let Some(index) = find_key_index(&path) {
                return Some(index);
            }
        } else if path.file_name().is_some_and(|name| name == "index.json")
            && path
                .parent()
                .is_some_and(|parent| parent.ends_with("unified"))
        {
            return Some(path);
        }
    }
    None
}

fn set_key_from_stdin(home: &Path, key: &str, note: &str, value: &str) -> Output {
    use std::io::Write as _;
    use std::process::Stdio;
    let mut child = terminal_cli_command()
        .args([
            "env",
            "set",
            "retry-probe",
            "--stdin",
            "--key",
            key,
            "--note",
            note,
            "--json",
        ])
        .env("HOME", home)
        .env("USERPROFILE", home)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(value.as_bytes())
        .unwrap();
    child.wait_with_output().unwrap()
}

#[cfg(unix)]
fn human_env_confirmation(home: &Path, args: &[&str], value: Option<&str>, cancel: bool) -> Output {
    use std::io::{Read as _, Write as _};
    use std::os::fd::{AsRawFd as _, FromRawFd as _};
    use std::process::Stdio;
    let (mut master, mut slave) = (-1, -1);
    assert_eq!(
        unsafe {
            libc::openpty(
                &mut master,
                &mut slave,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
            )
        },
        0
    );
    let mut master = unsafe { std::fs::File::from_raw_fd(master) };
    let slave = unsafe { std::fs::File::from_raw_fd(slave) };
    let mut child = terminal_cli_command()
        .args(args)
        .env("HOME", home)
        .env("USERPROFILE", home)
        .stdin(slave.try_clone().unwrap())
        .stderr(slave.try_clone().unwrap())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut transcript = String::new();
    let mut confirmed = false;
    let mut entered = false;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    while child.try_wait().unwrap().is_none() {
        let mut ready = libc::pollfd {
            fd: master.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        if unsafe { libc::poll(&mut ready, 1, 50) } > 0 {
            let mut bytes = [0; 4096];
            let count = master.read(&mut bytes).unwrap();
            transcript.push_str(&String::from_utf8_lossy(&bytes[..count]));
            if !confirmed && transcript.contains("Ctrl-C") {
                if cancel {
                    master.write_all(&[3]).unwrap();
                } else {
                    let challenge = transcript
                        .split("请输入 ")
                        .nth(1)
                        .unwrap()
                        .split_whitespace()
                        .next()
                        .unwrap();
                    master
                        .write_all(format!("{challenge}\n").as_bytes())
                        .unwrap();
                }
                confirmed = true;
            }
            if confirmed && !entered && transcript.contains("请输入钥匙值") {
                master
                    .write_all(format!("{}\n", value.expect("update value")).as_bytes())
                    .unwrap();
                entered = true;
            }
        }
        if std::time::Instant::now() > deadline {
            child.kill().unwrap();
            panic!("CLI human confirmation timed out: {transcript}");
        }
    }
    let output = child.wait_with_output().unwrap();
    if let Some(value) = value {
        assert!(!transcript.contains(value));
        assert!(!String::from_utf8_lossy(&output.stdout).contains(value));
    }
    output
}

#[cfg(unix)]
#[test]
fn human_cli_select_update_once_always_revoke_cancel_and_session_binding() {
    let home = TestHome::new();
    assert!(run_cli(home.path(), &["server", "use", "local"])
        .status
        .success());
    let source = home.path().join("human-source");
    std::fs::create_dir(&source).unwrap();
    std::fs::write(
        source.join("SKILL.md"),
        "---\nname: retry-probe\n---\n# Probe\n",
    )
    .unwrap();
    assert!(import_folder(home.path(), &source, "retry-probe")
        .status
        .success());
    let saved = set_key_from_stdin(home.path(), "API_KEY", "work", "fake-human-cli-original");
    assert!(
        saved.status.success(),
        "{}",
        String::from_utf8_lossy(&saved.stdout)
    );
    let saved = json_stdout(&saved);
    let key_id = saved["data"]["keyId"].as_str().unwrap();
    let select = [
        "env",
        "select",
        "--skill-id",
        "retry-probe",
        "--key",
        "API_KEY",
        "--key-id",
        key_id,
    ];
    assert!(human_env_confirmation(home.path(), &select, None, false)
        .status
        .success());
    let grant = |permission| {
        human_env_confirmation(
            home.path(),
            &[
                "env",
                "grant",
                "--skill-id",
                "retry-probe",
                "--key",
                "API_KEY",
                "--key-id",
                key_id,
                "--permission",
                permission,
            ],
            None,
            false,
        )
    };
    assert!(grant("once").status.success());
    let probe = home.path().join("probe.cjs");
    std::fs::write(
        &probe,
        "if(!process.env.API_KEY) process.exit(9); process.stdout.write('ALLOWED');",
    )
    .unwrap();
    let run = || {
        run_cli(
            home.path(),
            &["run", "retry-probe", "--", "node", probe.to_str().unwrap()],
        )
    };
    let first = run();
    assert!(
        first.status.success(),
        "{}",
        String::from_utf8_lossy(&first.stderr)
    );
    assert_eq!(first.stdout, b"ALLOWED");
    let second = run();
    assert!(!second.status.success());
    assert!(String::from_utf8_lossy(&second.stderr).contains("NEEDS_CONSENT"));
    assert!(grant("always").status.success());
    for _ in 0..2 {
        assert!(run().status.success());
    }
    let update = human_env_confirmation(
        home.path(),
        &[
            "env",
            "set",
            "retry-probe",
            "--key",
            "API_KEY",
            "--key-id",
            key_id,
        ],
        Some("fake-human-cli-updated"),
        false,
    );
    assert!(
        update.status.success(),
        "{}",
        String::from_utf8_lossy(&update.stdout)
    );
    assert_eq!(json_stdout(&update)["data"]["keyId"], key_id);
    let revoke = human_env_confirmation(
        home.path(),
        &[
            "env",
            "revoke",
            "--skill-id",
            "retry-probe",
            "--key",
            "API_KEY",
            "--key-id",
            key_id,
        ],
        None,
        false,
    );
    assert!(revoke.status.success());
    assert!(!run().status.success());
    let cancelled = human_env_confirmation(
        home.path(),
        &[
            "env",
            "grant",
            "--skill-id",
            "retry-probe",
            "--key",
            "API_KEY",
            "--key-id",
            key_id,
            "--permission",
            "always",
        ],
        None,
        true,
    );
    assert!(!cancelled.status.success());
    assert!(!run().status.success());
    assert!(grant("always").status.success());
    assert!(run_cli(home.path(), &["server", "use", "official"])
        .status
        .success());
    assert!(run_cli(home.path(), &["server", "use", "local"])
        .status
        .success());
    assert!(
        !run().status.success(),
        "returning to the same space must not replay consent"
    );
}

#[test]
fn env_set_lost_responses_accept_changed_note_corrected_value_and_one_conflict_retry() {
    for (note, value, conflict) in [
        ("updated note", "fake-first", false),
        ("first note", "fake-corrected", false),
        ("first note", "fake-first", true),
    ] {
        let home = TestHome::new();
        assert!(run_cli(home.path(), &["server", "use", "local"])
            .status
            .success());
        let source = home.path().join("retry-source");
        std::fs::create_dir(&source).unwrap();
        std::fs::write(source.join("SKILL.md"), "---\nname: retry-probe\nmetadata:\n  skillhub:\n    env:\n      - key: API_KEY\n---\n# test\n").unwrap();
        assert!(import_folder(home.path(), &source, "retry-probe")
            .status
            .success());
        let sidecar = workspace(home.path()).join("skills/retry-probe/.skillhub.json");
        let original = std::fs::read(&sidecar).unwrap();
        let mut profile: Value = serde_json::from_slice(&original).unwrap();
        profile["skillhub"]["isOwn"] = false.into();
        profile["skillhub"]["acquisitionSource"] = "marketplace".into();
        profile["skillhub"]["sourceVersionId"] = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa".into();
        std::fs::write(&sidecar, serde_json::to_vec(&profile).unwrap()).unwrap();
        let first = set_key_from_stdin(home.path(), "API_KEY", "first note", "fake-first");
        assert_eq!(
            json_stdout(&first)["error"]["code"],
            "SOURCE_BASELINE_UNVERIFIED"
        );
        let index_path = find_key_index(&home.path().join(".skillhub")).unwrap();
        let mut index: Value =
            serde_json::from_slice(&std::fs::read(&index_path).unwrap()).unwrap();
        let original_key = index["records"]
            .as_object()
            .unwrap()
            .keys()
            .next()
            .unwrap()
            .clone();
        let slot = index["envSetOperations"]
            .as_object()
            .unwrap()
            .keys()
            .next()
            .unwrap()
            .clone();
        // The server accepted creation, but the caller did not receive its identity.
        std::fs::write(&sidecar, original).unwrap();
        if conflict {
            let other = set_key_from_stdin(home.path(), "OTHER_KEY", "other note", "fake-other");
            assert!(
                other.status.success(),
                "{}",
                String::from_utf8_lossy(&other.stdout)
            );
            index = serde_json::from_slice(&std::fs::read(&index_path).unwrap()).unwrap();
            // An unconfirmed operation whose old ID now produces a server/local 409.
            index["envSetOperations"][&slot]["operationId"] =
                json_stdout(&other)["data"]["keyId"].clone();
        }
        index["envSetOperations"][&slot]["keyId"] = Value::Null;
        std::fs::write(&index_path, serde_json::to_vec(&index).unwrap()).unwrap();
        let retry = set_key_from_stdin(home.path(), "API_KEY", note, value);
        let response = json_stdout(&retry);
        assert!(retry.status.success(), "{response}");
        let id = response["data"]["keyId"].as_str().unwrap();
        assert_ne!(id, original_key);
        let index: Value = serde_json::from_slice(&std::fs::read(&index_path).unwrap()).unwrap();
        assert_eq!(
            index["records"].as_object().unwrap().len(),
            if conflict { 3 } else { 2 }
        );
        assert_eq!(index["records"][id]["metadata"]["note"], note);
        assert!(index["envSetOperations"].as_object().unwrap().is_empty());
        assert!(!index.to_string().contains(value));
        assert!(!String::from_utf8_lossy(&retry.stdout).contains(value));
        assert!(!String::from_utf8_lossy(&retry.stderr).contains(value));
        if Command::new("node")
            .arg("--version")
            .output()
            .is_ok_and(|o| o.status.success())
        {
            let probe = home.path().join("value-probe.cjs");
            std::fs::write(&probe, format!("if(process.env.API_KEY!=={value:?}) process.exit(7); process.stdout.write('RETRY_OK');")).unwrap();
            let run = run_cli(
                home.path(),
                &["run", "retry-probe", "--", "node", probe.to_str().unwrap()],
            );
            assert!(
                run.status.success(),
                "{}",
                String::from_utf8_lossy(&run.stderr)
            );
            assert_eq!(String::from_utf8_lossy(&run.stdout), "RETRY_OK");
        }
    }
}

#[cfg(unix)]
#[test]
fn env_set_tty_cancel_and_invalid_input_restore_and_flush_terminal() {
    use std::io::{BufRead as _, Read as _, Write as _};
    use std::os::fd::FromRawFd as _;
    use std::process::Stdio;
    for (control, code) in [(3, "INPUT_CANCELLED"), (27, "VALIDATION_FAILED")] {
        let home = TestHome::new();
        assert!(run_cli(home.path(), &["server", "use", "local"])
            .status
            .success());
        let mut master = -1;
        let mut slave = -1;
        assert_eq!(
            unsafe {
                libc::openpty(
                    &mut master,
                    &mut slave,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                )
            },
            0
        );
        let mut master = unsafe { std::fs::File::from_raw_fd(master) };
        let slave = unsafe { std::fs::File::from_raw_fd(slave) };
        use std::os::fd::AsRawFd as _;
        let attributes = || {
            let mut value = std::mem::MaybeUninit::uninit();
            assert_eq!(
                unsafe { libc::tcgetattr(slave.as_raw_fd(), value.as_mut_ptr()) },
                0
            );
            unsafe { value.assume_init() }
        };
        let original = attributes();
        let mut child = terminal_cli_command()
            .args([
                "env",
                "set",
                "unused",
                "--key",
                "API_KEY",
                "--current-workspace",
                "--json",
            ])
            .env("HOME", home.path())
            .env("USERPROFILE", home.path())
            .stdin(slave.try_clone().unwrap())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let mut stderr = std::io::BufReader::new(child.stderr.take().unwrap());
        let mut prompt = String::new();
        stderr.read_line(&mut prompt).unwrap();
        assert!(prompt.contains("Ctrl-C"));
        assert_eq!(attributes().c_lflag & libc::ECHO, 0);
        let mut input = b"fake-cancelled-value".to_vec();
        input.push(control);
        input.extend_from_slice(b"tail-not-for-shell\n");
        master.write_all(&input).unwrap();
        let output = child.wait_with_output().unwrap();
        assert_eq!(json_stdout(&output)["error"]["code"], code);
        let restored_flags = libc::ECHO | libc::ECHONL | libc::ICANON | libc::ISIG | libc::IEXTEN;
        assert_eq!(
            attributes().c_lflag & restored_flags,
            original.c_lflag & restored_flags
        );
        assert!(!String::from_utf8_lossy(&output.stdout).contains("fake-cancelled-value"));
        assert!(unsafe { libc::fcntl(slave.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) } >= 0);
        let mut remainder = [0; 128];
        let unread = (&slave).read(&mut remainder);
        assert!(
            matches!(unread, Err(error) if error.kind() == std::io::ErrorKind::WouldBlock),
            "unread paste must not reach the shell"
        );
    }
}

#[test]
fn env_set_retries_reuse_the_key_after_selection_fails() {
    use std::io::Write as _;
    use std::process::Stdio;
    let home = TestHome::new();
    assert!(run_cli(home.path(), &["server", "use", "local"])
        .status
        .success());
    let source = home.path().join("retry-source");
    std::fs::create_dir(&source).unwrap();
    std::fs::write(source.join("SKILL.md"), "---\nname: retry-probe\nmetadata:\n  skillhub:\n    env:\n      - key: API_KEY\n---\n# test\n").unwrap();
    assert!(import_folder(home.path(), &source, "retry-probe")
        .status
        .success());
    let sidecar = workspace(home.path()).join("skills/retry-probe/.skillhub.json");
    let mut profile: Value = serde_json::from_slice(&std::fs::read(&sidecar).unwrap()).unwrap();
    profile["skillhub"]["isOwn"] = false.into();
    profile["skillhub"]["acquisitionSource"] = "marketplace".into();
    profile["skillhub"]["sourceVersionId"] = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa".into();
    std::fs::write(sidecar, serde_json::to_vec(&profile).unwrap()).unwrap();
    let mut previous_index = None;
    for _ in 0..2 {
        let mut child = terminal_cli_command()
            .args([
                "env",
                "set",
                "retry-probe",
                "--stdin",
                "--key",
                "API_KEY",
                "--json",
            ])
            .env("HOME", home.path())
            .env("USERPROFILE", home.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(b"fake-retry-value\r\n")
            .unwrap();
        let output = child.wait_with_output().unwrap();
        assert!(!output.status.success());
        let response = json_stdout(&output);
        assert_eq!(
            response["error"]["code"], "SOURCE_BASELINE_UNVERIFIED",
            "{response}"
        );
        assert!(!String::from_utf8_lossy(&output.stdout).contains("fake-retry-value"));
        let index: Value = serde_json::from_slice(
            &std::fs::read(
                find_key_index(&home.path().join(".skillhub")).expect("created key index"),
            )
            .unwrap(),
        )
        .unwrap();
        assert_eq!(index["records"].as_object().unwrap().len(), 1);
        assert!(!index.to_string().contains("fake-retry-value"));
        if let Some(previous) = &previous_index {
            assert_eq!(&index["records"], previous)
        }
        previous_index = Some(index["records"].clone());
    }
}

#[test]
fn missing_declaration_never_blocks_spawn_or_inherits_a_parent_shell_key() {
    if !std::process::Command::new("node")
        .arg("--version")
        .output()
        .is_ok_and(|o| o.status.success())
    {
        eprintln!(
            "SKIP: optional injection probe requires node in PATH (including Windows native gates)"
        );
        return;
    }
    for required in [false, true] {
        let home = TestHome::new();
        assert!(run_cli(home.path(), &["server", "use", "local"])
            .status
            .success());
        let source = home.path().join("optional-source");
        std::fs::create_dir(&source).unwrap();
        std::fs::write(source.join("SKILL.md"),format!("---\nmetadata:\n  skillhub:\n    env:\n      - key: FAL_KEY\n        required: {required}\n---\n# optional\n")).unwrap();
        let path = source.to_str().unwrap();
        let preflight = json_stdout(&run_cli(
            home.path(),
            &[
                "skill",
                "import",
                "preflight",
                "--path",
                path,
                "--skill-id",
                "optional-probe",
                "--json",
            ],
        ));
        let digest = preflight["data"]["planDigest"].as_str().unwrap();
        let applied = run_cli(
            home.path(),
            &[
                "skill",
                "import",
                "apply",
                "--path",
                path,
                "--skill-id",
                "optional-probe",
                "--plan-digest",
                digest,
                "--json",
            ],
        );
        assert!(
            applied.status.success(),
            "{}",
            String::from_utf8_lossy(&applied.stdout)
        );
        let probe = home.path().join("probe.cjs");
        std::fs::write(
            &probe,
            "if(process.env.FAL_KEY) process.exit(9); process.stdout.write('OPTIONAL_SKIPPED_OK');",
        )
        .unwrap();
        let mut cmd = terminal_cli_command();
        let output = cmd
            .args([
                "run",
                "optional-probe",
                "--",
                "node",
                probe.to_str().unwrap(),
            ])
            .env("HOME", home.path())
            .env("USERPROFILE", home.path())
            .env("FAL_KEY", "fake-inherited-parent-key")
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(
            String::from_utf8_lossy(&output.stdout),
            "OPTIONAL_SKIPPED_OK"
        );
    }
}
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

#[test]
fn packaged_cli_lifecycle_runs_before_release() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let status = Command::new("node")
        .arg(root.join("scripts/verify-packaged-cli-lifecycle.mjs"))
        .arg("--binary")
        .arg(env!("CARGO_BIN_EXE_skillhub"))
        .arg("--expected-version")
        .arg(env!("CARGO_PKG_VERSION"))
        .arg("--fixture")
        .arg(root.join("qa-skills/skillhub-release-verifier"))
        .status()
        .expect("Node.js is required for the CLI lifecycle gate");
    assert!(status.success(), "CLI lifecycle gate failed: {status}");
}

struct TestHome(PathBuf);

fn workspace(home: &Path) -> PathBuf {
    let channel = home.join(".skillhub");
    let session: Value = std::fs::read(channel.join("runtime/session.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or(Value::Null);
    let storage = if session["deployment"]["profile"] == "local" {
        channel.join("spaces/local")
    } else {
        channel
    };
    let guest: Value = std::fs::read(storage.join("guest/guest-id.json"))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or(Value::Null);
    if guest["userId"] == session["userId"] || session["userId"].is_null() {
        storage.join("guest")
    } else {
        storage
            .join("accounts")
            .join(session["userId"].as_str().unwrap())
    }
}

impl TestHome {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "skillhub-cli-import-{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir(&path).expect("create isolated CLI home");
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TestHome {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn run_cli(home: &Path, args: &[&str]) -> Output {
    terminal_cli_command()
        .args(args)
        .env("HOME", home)
        .env("USERPROFILE", home)
        .output()
        .expect("run packaged CLI entrypoint")
}

fn terminal_cli_command() -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_skillhub"));
    // These cases model an explicit terminal caller, not cached Agent instructions.
    for (name, _) in std::env::vars_os() {
        let name_text = name.to_string_lossy();
        if name_text.starts_with("CODEX_")
            || matches!(
                name_text.as_ref(),
                "CLAUDECODE" | "CLAUDE_CODE_ENTRYPOINT" | "GEMINI_CLI"
            )
        {
            command.env_remove(name);
        }
    }
    command
}

#[test]
fn cached_agent_origin_cannot_inject_the_new_accounts_marker_value() {
    use sha2::{Digest, Sha256};
    #[derive(serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Scope {
        space_id: String,
        runtime_user_id: String,
    }
    let home = TestHome::new();
    assert!(run_cli(home.path(), &["server", "use", "local"])
        .status
        .success());
    let source = home.path().join("origin-source");
    std::fs::create_dir(&source).unwrap();
    std::fs::write(source.join("SKILL.md"), "---\nname: retry-probe\nmetadata:\n  skillhub:\n    env:\n      - key: API_KEY\n---\n# Origin fixture\n").unwrap();
    assert!(import_folder(home.path(), &source, "retry-probe")
        .status
        .success());
    let root = home.path().join(".skillhub");
    let session_path = root.join("runtime/session.json");
    let mut session: Value =
        serde_json::from_slice(&std::fs::read(&session_path).unwrap()).unwrap();
    let scope = Scope {
        space_id: session["spaceId"].as_str().unwrap().into(),
        runtime_user_id: session["userId"].as_str().unwrap().into(),
    };
    let old_scope = format!(
        "{:x}",
        Sha256::digest(
            serde_json::to_vec(&(skillhub_lib::official_channel::CHANNEL, scope)).unwrap()
        )
    );
    let asset = format!("{:x}", Sha256::digest(b"local:retry-probe"));
    // Simulate the committed target identity and a same-name, separately owned Skill.
    let original_skill = workspace(home.path()).join("skills/retry-probe");
    let other = uuid::Uuid::new_v4().to_string();
    session["userId"] = other.clone().into();
    session["generation"] = (session["generation"].as_u64().unwrap() + 1).into();
    std::fs::write(&session_path, serde_json::to_vec(&session).unwrap()).unwrap();
    let target_skill = workspace(home.path()).join("skills/retry-probe");
    std::fs::create_dir_all(&target_skill).unwrap();
    for name in ["SKILL.md", ".skillhub.json"] {
        std::fs::copy(original_skill.join(name), target_skill.join(name)).unwrap();
    }
    // Simulate a whole asset move, including private version history referenced
    // by the compact profile, before assigning the separately owned identity.
    let history = original_skill.join(".skillhub");
    if history.is_dir() {
        std::fs::create_dir(target_skill.join(".skillhub")).unwrap();
        for file in std::fs::read_dir(history).unwrap() {
            let file = file.unwrap();
            std::fs::copy(
                file.path(),
                target_skill.join(".skillhub").join(file.file_name()),
            )
            .unwrap();
        }
    }
    let sidecar_path = target_skill.join(".skillhub.json");
    let mut profile: Value =
        serde_json::from_slice(&std::fs::read(&sidecar_path).unwrap()).unwrap();
    profile["skillhub"]["scope"]["runtimeUserId"] = other.into();
    std::fs::write(&sidecar_path, serde_json::to_vec(&profile).unwrap()).unwrap();
    let marker = "B_MARKER_NOT_A_SECRET";
    let set = set_key_from_stdin(home.path(), "API_KEY", "Marker fixture", marker);
    assert!(
        set.status.success(),
        "{}",
        String::from_utf8_lossy(&set.stdout)
    );
    let output_path = home.path().join("child-was-started.txt");
    let probe = home.path().join("origin-probe.cjs");
    // The final path signals readiness only after its content is complete.
    std::fs::write(
        &probe,
        format!(
            "const fs = require('fs'); const output = {}; const temp = output + '.tmp'; fs.writeFileSync(temp, process.env.API_KEY || 'missing'); fs.renameSync(temp, output); setTimeout(() => {{}}, 3000)",
            serde_json::to_string(&output_path).unwrap()
        ),
    )
    .unwrap();
    let stale = run_cli(
        home.path(),
        &[
            "run",
            "retry-probe",
            "--workspace-scope",
            &old_scope,
            "--asset-id",
            &asset,
            "--",
            "node",
            probe.to_str().unwrap(),
        ],
    );
    assert!(!stale.status.success());
    assert!(String::from_utf8_lossy(&stale.stderr).contains("WORKSPACE_IDENTITY_MISMATCH"));
    assert!(
        !output_path.exists(),
        "stale Agent must not start any child with B's key"
    );
    assert!(!String::from_utf8_lossy(&stale.stdout).contains(marker));
    assert!(!String::from_utf8_lossy(&stale.stderr).contains(marker));
    let request = run_cli(
        home.path(),
        &[
            "env",
            "request",
            "--skill-id",
            "retry-probe",
            "--key",
            "OTHER_KEY",
            "--workspace-scope",
            &old_scope,
            "--asset-id",
            &asset,
            "--json",
        ],
    );
    assert!(!request.status.success());
    assert!(String::from_utf8_lossy(&request.stderr).contains("WORKSPACE_IDENTITY_MISMATCH"));
    let unbound = Command::new(env!("CARGO_BIN_EXE_skillhub"))
        .args(["run", "retry-probe", "--", "node", probe.to_str().unwrap()])
        .env("HOME", home.path())
        .env("USERPROFILE", home.path())
        .env("CLAUDECODE", "1")
        .output()
        .unwrap();
    assert!(!unbound.status.success());
    assert!(!output_path.exists());
    let current_scope = Scope {
        space_id: session["spaceId"].as_str().unwrap().into(),
        runtime_user_id: session["userId"].as_str().unwrap().into(),
    };
    let current_scope = format!(
        "{:x}",
        Sha256::digest(
            serde_json::to_vec(&(skillhub_lib::official_channel::CHANNEL, current_scope)).unwrap()
        )
    );
    let mut child = Command::new(env!("CARGO_BIN_EXE_skillhub"))
        .args([
            "run",
            "retry-probe",
            "--workspace-scope",
            &current_scope,
            "--asset-id",
            &asset,
            "--",
            "node",
            probe.to_str().unwrap(),
        ])
        .env("HOME", home.path())
        .env("USERPROFILE", home.path())
        .spawn()
        .unwrap();
    let until = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while !output_path.exists() && std::time::Instant::now() < until {
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    assert_eq!(std::fs::read_to_string(&output_path).unwrap(), marker);
    assert!(run_cli(home.path(), &["server", "use", "local"])
        .status
        .success());
    assert!(
        child.try_wait().unwrap().is_none(),
        "a started child must not retain the origin session lease"
    );
    assert!(child.wait().unwrap().success());
}

#[test]
fn agent_reconcile_dry_run_and_list_expose_desired_state_without_deploying() {
    let home = TestHome::new();
    assert!(run_cli(home.path(), &["server", "use", "local"])
        .status
        .success());
    let output = run_cli(home.path(), &["agent", "reconcile", "--dry-run", "--json"]);
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stdout)
    );
    assert!(json_stdout(&output)["data"]["rows"].is_array());
    let output = run_cli(home.path(), &["agent", "list", "--json"]);
    assert!(output.status.success());
    for agent in json_stdout(&output)["data"]["agents"].as_array().unwrap() {
        assert!(agent["desiredCount"].is_number());
        assert!(agent["activeCount"].is_number());
        assert!(agent["isDefaultAgent"].is_boolean());
    }
}

#[test]
fn undeclared_import_keeps_source_env_and_reports_why_no_key_was_created() {
    let home = TestHome::new();
    let source = home.path().join("source");
    std::fs::create_dir(&source).unwrap();
    std::fs::write(source.join("SKILL.md"), "# Undeclared fixture\n").unwrap();
    let original = "FAL_KEY=fake-source-secret\n";
    std::fs::write(source.join(".env"), original).unwrap();
    let path = source.to_str().unwrap();
    let preflight = run_cli(
        home.path(),
        &[
            "skill",
            "import",
            "preflight",
            "--path",
            path,
            "--skill-id",
            "undeclared-import",
            "--json",
        ],
    );
    let preflight = json_stdout(&preflight);
    let digest = preflight["data"]["planDigest"].as_str().unwrap();
    let applied = run_cli(
        home.path(),
        &[
            "skill",
            "import",
            "apply",
            "--path",
            path,
            "--skill-id",
            "undeclared-import",
            "--plan-digest",
            digest,
            "--json",
        ],
    );
    assert!(
        applied.status.success(),
        "{}",
        String::from_utf8_lossy(&applied.stderr)
    );
    let applied = json_stdout(&applied);
    assert_eq!(applied["ok"], true, "{applied}");
    let warnings = applied["warnings"].to_string();
    assert!(warnings.contains("未在 SKILL.md 声明"));
    assert!(warnings.contains("源文件夹的 .env 仍保留"));
    assert!(!warnings.contains("fake-source-secret"));
    assert_eq!(
        std::fs::read_to_string(source.join(".env")).unwrap(),
        original
    );
    let root = home
        .path()
        .join(if skillhub_lib::official_channel::CHANNEL == "dev" {
            ".skillhub-dev"
        } else {
            ".skillhub"
        })
        .join("keys");
    assert!(
        !root.exists(),
        "an undeclared import must not create a vault or platform key"
    );
}

#[test]
fn encrypted_vault_migration_survives_separate_cli_processes() {
    let home = TestHome::new();
    let root = home.path().join(".skillhub");
    let user = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let runtime = root.join("runtime");
    let skill = root.join("skills/encrypted-probe");
    let envs = root.join("envs").join(user);
    for dir in [&runtime, &skill, &envs] {
        std::fs::create_dir_all(dir).unwrap();
    }
    let session = runtime.join("session.json");
    let input = envs.join("encrypted-probe.env");
    std::fs::write(
        &session,
        format!(
            r#"{{"version":1,"userId":"{user}","authToken":null,"state":"stable","generation":0}}"#
        ),
    )
    .unwrap();
    std::fs::write(skill.join("SKILL.md"), "---\nmetadata:\n  skillhub:\n    env:\n      - key: FAL_KEY\n        required: true\n---\n# fixture\n").unwrap();
    std::fs::write(
        skill.join(".skillhub.json"),
        r#"{"version":"1","skillhub":{"id":"encrypted-probe","scope":{"spaceId":"official","runtimeUserId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"}}}"#,
    )
    .unwrap();
    std::fs::write(&input, "FAL_KEY=fake-cli-encrypted-value\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for dir in [&runtime, &envs] {
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        for file in [&session, &input] {
            std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o600)).unwrap();
        }
    }
    let probe = home.path().join("probe.mjs");
    std::fs::write(&probe, "if (process.env.FAL_KEY !== 'fake-cli-encrypted-value') process.exit(19); process.stdout.write('ENCRYPTED_CLI_OK\\n')\n").unwrap();
    for _ in 0..2 {
        let output = run_cli(
            home.path(),
            &[
                "run",
                "encrypted-probe",
                "--",
                "node",
                probe.to_str().unwrap(),
            ],
        );
        assert!(
            output.status.success(),
            "encrypted CLI failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(
            String::from_utf8_lossy(&output.stdout),
            "ENCRYPTED_CLI_OK\n"
        );
    }
    assert!(!input.exists());
    assert!(!root.join("keys").join(user).join("vault.env").exists());
    let dir = root.join("keys").join(user).join("unified");
    let before_status = std::fs::read(dir.join("index.json")).unwrap();
    let status = run_cli(
        home.path(),
        &["env", "status", "--skill-id", "encrypted-probe", "--json"],
    );
    assert!(
        status.status.success(),
        "{}",
        String::from_utf8_lossy(&status.stdout)
    );
    let status = json_stdout(&status);
    let dependency = &status["data"]["skills"][0]["dependencies"][0];
    assert_eq!(dependency["state"], "configured");
    assert_eq!(dependency["reasonCode"], "KEY_CONFIGURED");
    assert_eq!(dependency["appLocation"]["envName"], "FAL_KEY");
    assert!(!status.to_string().contains("fake-cli-encrypted-value"));
    assert_eq!(
        before_status,
        std::fs::read(dir.join("index.json")).unwrap(),
        "env status is read-only"
    );
    let index: Value =
        serde_json::from_slice(&std::fs::read(dir.join("index.json")).unwrap()).unwrap();
    let record = index["records"]
        .as_object()
        .unwrap()
        .values()
        .next()
        .unwrap();
    let bytes =
        std::fs::read_to_string(dir.join("values").join(record["blob"].as_str().unwrap())).unwrap();
    assert!(!bytes.contains("fake-cli-encrypted-value"));
}

fn json_stdout(output: &Output) -> Value {
    serde_json::from_slice(&output.stdout).unwrap_or_else(|error| {
        panic!(
            "parse CLI JSON ({error}); stdout={} stderr={}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        )
    })
}

#[test]
fn env_declare_updates_actual_content_without_values_or_cli_copy_creation() {
    let home = TestHome::new();
    let runtime = home.path().join(".skillhub/runtime");
    std::fs::create_dir_all(&runtime).unwrap();
    let session = runtime.join("session.json");
    std::fs::write(&session, r#"{"version":1,"userId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","authToken":null,"state":"stable","generation":0}"#).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&runtime, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::fs::set_permissions(&session, std::fs::Permissions::from_mode(0o600)).unwrap();
    }
    let skill = workspace(home.path()).join("skills/writer");
    std::fs::create_dir_all(&skill).unwrap();
    let document = "---\nname: writer\nmetadata: {author: x}\n---\n# Content\n";
    std::fs::write(skill.join("SKILL.md"), document).unwrap();
    std::fs::write(skill.join(".skillhub.json"), r#"{"version":"1","skillhub":{"id":"writer","name":"writer","isOwn":false,"acquisitionSource":"local","envDependencies":[],"scope":{"spaceId":"official","runtimeUserId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"}}}"#).unwrap();
    let declared = run_cli(
        home.path(),
        &[
            "env",
            "declare",
            "writer",
            "--key",
            "FAL_KEY",
            "--optional",
            "--description",
            "Generate images",
        ],
    );
    assert!(
        declared.status.success(),
        "{}",
        String::from_utf8_lossy(&declared.stdout)
    );
    let output = json_stdout(&declared);
    assert_eq!(output["command"], "env declare");
    assert_eq!(output["data"]["valuesExposed"], false);
    assert_eq!(output["data"]["personalCopyCreated"], false);
    assert_eq!(output["data"]["declaration"]["state"], "declared");
    assert_eq!(
        output["data"]["declaration"]["entries"][0]["required"],
        false
    );
    assert_eq!(output["data"]["appLocation"]["tab"], "keys");
    assert!(
        !run_cli(home.path(), &["env", "declare", "writer", "--empty"])
            .status
            .success()
    );
    assert!(run_cli(
        home.path(),
        &["env", "declare", "writer", "--empty", "--replace"]
    )
    .status
    .success());
    std::fs::write(
        skill.join("SKILL.md"),
        "---\nmetadata:\n  skillhub:\n    env: invalid\n---\n",
    )
    .unwrap();
    let repaired = run_cli(home.path(), &["env", "declare", "writer", "--empty"]);
    assert!(repaired.status.success());
    assert_eq!(
        json_stdout(&repaired)["data"]["declaration"]["state"],
        "declared_empty"
    );
    assert_eq!(
        run_cli(
            home.path(),
            &[
                "env",
                "declare",
                "writer",
                "--empty",
                "--confirm-personal-copy"
            ]
        )
        .status
        .code(),
        Some(2)
    );
    assert_eq!(
        std::fs::read_dir(skill.parent().unwrap())
            .unwrap()
            .filter(|entry| entry.as_ref().unwrap().path().is_dir())
            .count(),
        1
    );
}

#[test]
fn local_space_rejects_account_commands_before_network_or_preflight() {
    let home = TestHome::new();
    assert!(run_cli(home.path(), &["server", "use", "local"])
        .status
        .success());
    let id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let digest = "a".repeat(64);
    let mut cases = vec![
        vec!["team", "list"],
        vec!["team", "skills", id],
        vec!["team", "show", id],
        vec!["team", "updates"],
        vec!["team", "install", id, "--preflight"],
        vec!["team", "install", id, "--apply", "--plan-digest", &digest],
        vec!["sync"],
        vec!["sync", "--retry"],
        vec!["sync", "status"],
        vec!["skill", "analyze", "example-skill", "--preflight"],
        vec![
            "skill",
            "analyze",
            "example-skill",
            "--apply",
            "--plan-digest",
            &digest,
        ],
        vec![
            "feedback",
            "submit",
            "preflight",
            "--type",
            "bug",
            "--content",
            "Example feedback",
        ],
        vec![
            "feedback",
            "submit",
            "apply",
            "--type",
            "bug",
            "--content",
            "Example feedback",
            "--operation-id",
            id,
            "--plan-digest",
            &digest,
        ],
    ];
    for action in ["share", "unshare"] {
        for phase in ["preflight", "apply", "status"] {
            if action == "unshare" && phase == "status" {
                continue;
            }
            let mut args = vec![
                "team",
                action,
                phase,
                "--local-skill-id",
                "example-skill",
                "--team-id",
                id,
            ];
            if phase == "apply" {
                args.extend(["--plan-digest", &digest]);
            }
            cases.push(args);
        }
    }
    for args in cases {
        let output = Command::new(env!("CARGO_BIN_EXE_skillhub"))
            .args(&args)
            .env("HOME", home.path())
            .env("USERPROFILE", home.path())
            .output()
            .unwrap();
        let value = json_stdout(&output);
        assert_eq!(output.status.code(), Some(2), "{args:?}: {value}");
        assert_eq!(value["schemaVersion"], 1);
        assert_eq!(value["ok"], false);
        assert_eq!(
            value["error"]["code"], "SPACE_UNSUPPORTED",
            "{args:?}: {value}"
        );
        assert!(value["error"]["message"]
            .as_str()
            .unwrap()
            .contains("仅本机空间"));
        assert!(value["nextActions"][0]
            .as_str()
            .unwrap()
            .contains("设置 → 服务与账号"));
        assert_eq!(value["data"], serde_json::json!({}));
        assert!(output.stderr.is_empty(), "{args:?}: {:?}", output.stderr);
    }
    for args in [vec!["auth", "status"], vec!["auth", "status", "--refresh"]] {
        let output = run_cli(home.path(), &args);
        assert!(output.status.success());
        let value = json_stdout(&output);
        assert_eq!(value["account"]["state"], "guest");
        assert_eq!(value["data"]["profile"], "local");
        assert_eq!(value["data"]["serverValidated"], false);
    }
}

#[test]
#[cfg(unix)]
fn local_build_script_contract_accepts_the_real_cli_without_building_or_launching_app() {
    let home = TestHome::new();
    assert!(run_cli(home.path(), &["server", "use", "local"])
        .status
        .success());
    let script = std::fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../script/build_and_run.sh"),
    )
    .unwrap();
    let expected_help = script
        .lines()
        .find(|line| line.starts_with("EXPECTED_CLI_HELP="))
        .unwrap();
    let start = script.find("verify_cli_contract() {").unwrap();
    let end = script.find("verify_manager_skill_is_current() {").unwrap();
    let probe = format!(
        "set -euo pipefail\n{expected_help}\n{}\nverify_cli_contract \"$1\" \"$2\"\n",
        &script[start..end]
    );
    let output = Command::new("bash")
        .args([
            "-c",
            &probe,
            "--",
            env!("CARGO_BIN_EXE_skillhub"),
            env!("CARGO_PKG_VERSION"),
        ])
        .env("HOME", home.path())
        .env("USERPROFILE", home.path())
        .env_remove("NODE_OPTIONS")
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "stdout={} stderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn startup_recovery_failures_preserve_run_streams_and_control_command_names() {
    let home = TestHome::new();
    let runtime = home
        .path()
        .join(if skillhub_lib::official_channel::CHANNEL == "dev" {
            ".skillhub-dev/runtime"
        } else {
            ".skillhub/runtime"
        });
    std::fs::create_dir_all(&runtime).unwrap();
    let session = runtime.join("session.json");
    std::fs::write(&session, "invalid fixture JSON").unwrap();

    let run = run_cli(home.path(), &["run", "sample", "--", "fixture-program"]);
    assert_eq!(run.status.code(), Some(4));
    assert!(run.stdout.is_empty());
    assert!(!run.stderr.is_empty());
    assert!(serde_json::from_slice::<Value>(&run.stderr).is_err());

    for (args, command) in [
        (vec!["status"], "status"),
        (vec!["doctor"], "doctor"),
        (vec!["auth", "status"], "auth"),
        (vec!["skill", "list"], "skill"),
        (vec!["agent", "list"], "agent"),
        (vec!["app", "open"], "app"),
        (vec!["update", "check"], "update"),
        (vec!["team", "list"], "team"),
        (vec!["marketplace", "updates"], "marketplace"),
        (vec!["feedback", "status"], "feedback"),
        (vec!["env", "status"], "env"),
        (vec!["sync", "status"], "sync"),
        (vec!["server", "show"], "server show"),
        (vec!["server", "use", "local"], "server use"),
    ] {
        let output = run_cli(home.path(), &args);
        assert_eq!(output.status.code(), Some(4), "{args:?}");
        assert!(output.stderr.is_empty(), "{args:?}");
        let envelope = json_stdout(&output);
        assert_eq!(envelope["command"], command);
        assert_eq!(envelope["error"]["code"], "CONFLICT");
    }
    assert_eq!(
        std::fs::read_to_string(session).unwrap(),
        "invalid fixture JSON"
    );
}

#[test]
fn control_commands_default_to_the_same_json_envelope() {
    let home = TestHome::new();
    for args in [
        vec!["status"],
        vec!["doctor"],
        vec!["auth", "status"],
        vec!["agent", "list"],
        vec!["skill", "list"],
        vec!["skill", "discover"],
        vec!["skill", "show", "--skill-id", "missing"],
        vec!["skill", "history", "--skill-id", "missing"],
        vec!["skill", "diff", "--skill-id", "missing", "--working"],
        vec!["skill", "trash", "list"],
        vec!["server", "show"],
        vec!["env", "status"],
        vec!["sync", "status"],
    ] {
        let default = run_cli(home.path(), &args);
        let mut explicit_args = args.clone();
        explicit_args.push("--json");
        let explicit = run_cli(home.path(), &explicit_args);
        assert_eq!(default.status.code(), explicit.status.code(), "{args:?}");
        assert_eq!(json_stdout(&default), json_stdout(&explicit), "{args:?}");
        assert!(default.stderr.is_empty(), "{args:?}");
        assert!(explicit.stderr.is_empty(), "{args:?}");
    }
}

#[test]
fn guest_cloud_commands_accept_optional_json() {
    let home = TestHome::new();
    let id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    for args in [
        vec!["team", "list"],
        vec!["team", "skills", id],
        vec!["team", "show", id],
        vec!["team", "updates"],
        vec!["marketplace", "updates"],
    ] {
        let default = run_cli(home.path(), &args);
        let mut explicit_args = args.clone();
        explicit_args.push("--json");
        let explicit = run_cli(home.path(), &explicit_args);
        let expected_exit = if args[0] == "marketplace" { 0 } else { 3 };
        assert_eq!(default.status.code(), Some(expected_exit), "{args:?}");
        assert_eq!(explicit.status.code(), Some(expected_exit), "{args:?}");
        assert_eq!(json_stdout(&default), json_stdout(&explicit), "{args:?}");
    }
}

#[test]
fn usage_errors_are_json_and_point_to_text_help() {
    let home = TestHome::new();
    for args in [
        vec!["status", "--invalid"],
        vec!["server", "use"],
        vec!["skill", "show"],
    ] {
        let output = run_cli(home.path(), &args);
        assert_eq!(output.status.code(), Some(2));
        assert!(output.stderr.is_empty());
        let envelope = json_stdout(&output);
        assert_eq!(envelope["error"]["code"], "VALIDATION_FAILED");
        let help = envelope["nextActions"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .find(|action| action.ends_with(" --help"))
            .unwrap();
        let help_args: Vec<_> = help.split_whitespace().skip(1).collect();
        let help_output = run_cli(home.path(), &help_args);
        assert!(help_output.status.success());
        assert!(String::from_utf8_lossy(&help_output.stdout).starts_with("用法："));
    }
}

#[test]
fn server_show_prints_compiled_base_without_creating_runtime_state() {
    let home = TestHome::new();
    let config: Value = serde_json::from_str(skillhub_lib::official_channel::CHANNEL_JSON).unwrap();
    let output = run_cli(home.path(), &["server", "show"]);
    assert!(output.status.success());
    assert_eq!(
        json_stdout(&output)["data"]["origin"],
        config["serverOrigin"]
    );
    assert!(output.stderr.is_empty());
    assert!(std::fs::read_dir(home.path()).unwrap().next().is_none());
    assert_eq!(
        run_cli(home.path(), &["server", "use"]).status.code(),
        Some(2)
    );
}

#[test]
fn server_use_is_guest_and_app_lock_refuses_the_cli_without_mutation() {
    let home = TestHome::new();
    let switched = run_cli(home.path(), &["server", "use", "local"]);
    assert!(switched.status.success());
    assert!(switched.stderr.is_empty());
    let envelope = json_stdout(&switched);
    assert_eq!(envelope["command"], "server use");
    assert_eq!(
        envelope["data"],
        serde_json::json!({"profile":"local", "origin":null, "spaceId":"local"})
    );
    let shown = json_stdout(&run_cli(home.path(), &["server", "show", "--json"]));
    assert_eq!(shown["data"]["profile"], "local");
    assert_eq!(shown["data"]["signedIn"], false);
    let root = home
        .path()
        .join(if skillhub_lib::official_channel::CHANNEL == "dev" {
            ".skillhub-dev"
        } else {
            ".skillhub"
        });
    let path = root.join("runtime/session.json");
    let before = std::fs::read(&path).unwrap();
    let lock = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(root.join("runtime/app.lock"))
        .unwrap();
    lock.lock().unwrap();
    let busy = run_cli(home.path(), &["server", "use", "local"]);
    assert_eq!(busy.status.code(), Some(4));
    assert!(busy.stderr.is_empty());
    let envelope = json_stdout(&busy);
    assert_eq!(envelope["error"]["code"], "CONFLICT");
    assert_eq!(envelope["command"], "server use");
    assert!(envelope["nextActions"]
        .to_string()
        .contains("请在 APP 设置页切换"));
    assert_eq!(std::fs::read(path).unwrap(), before);
    lock.unlock().unwrap();
}

#[test]
fn runtime_overrides_cannot_change_compiled_channel() {
    let home = TestHome::new();
    let output = Command::new(env!("CARGO_BIN_EXE_skillhub"))
        .args(["server", "show"])
        .env("HOME", home.path())
        .env("USERPROFILE", home.path())
        .env("SKILLHUB_CHANNEL", "dev")
        .env("VITE_SKILLHUB_SERVER_ORIGIN", "https://attacker.example")
        .env("SKILLHUB_SERVER_ORIGIN", "https://attacker.example")
        .env(
            "TAURI_CONFIG",
            r#"{"plugins":{"updater":{"pubkey":"attacker"}}}"#,
        )
        .current_dir(home.path())
        .output()
        .unwrap();
    assert!(output.status.success());
    assert_eq!(
        json_stdout(&output)["data"]["origin"],
        skillhub_lib::official_channel::COMPILED.server_origin
    );
    assert!(std::fs::read_dir(home.path()).unwrap().next().is_none());
}

#[test]
fn first_import_preflight_and_apply_work_from_an_empty_home() {
    let home = TestHome::new();
    let source = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join("qa-skills/skillhub-release-verifier")
        .canonicalize()
        .expect("resolve real Skill fixture");
    let source = source.to_str().expect("fixture path is UTF-8");
    let skill_id = "cli-packaged-e2e";

    let preflight = run_cli(
        home.path(),
        &[
            "skill",
            "import",
            "preflight",
            "--path",
            source,
            "--skill-id",
            skill_id,
            "--json",
        ],
    );
    assert!(
        preflight.status.success(),
        "preflight failed: {}",
        String::from_utf8_lossy(&preflight.stderr)
    );
    let preflight_json = json_stdout(&preflight);
    let digest = preflight_json["data"]["planDigest"]
        .as_str()
        .expect("preflight planDigest");

    let apply = run_cli(
        home.path(),
        &[
            "skill",
            "import",
            "apply",
            "--path",
            source,
            "--skill-id",
            skill_id,
            "--plan-digest",
            digest,
            "--json",
        ],
    );
    let apply_json = json_stdout(&apply);
    assert!(
        apply.status.success(),
        "apply failed: stdout={} stderr={}",
        String::from_utf8_lossy(&apply.stdout),
        String::from_utf8_lossy(&apply.stderr)
    );
    assert_eq!(apply_json["ok"], true);
    assert_eq!(apply_json["data"]["skill"]["id"], skill_id);
    assert_eq!(apply_json["data"]["ownership"], "guest");
    assert_eq!(apply_json["data"]["cloudUpload"], "notApplicable");
    assert_eq!(apply_json["data"]["syncCheckRequired"], false);
    assert!(apply_json["nextActions"]
        .to_string()
        .contains("不是完成任务的必需步骤"));
    assert!(
        workspace(home.path())
            .join("skills")
            .join(skill_id)
            .join("SKILL.md")
            .is_file(),
        "apply should create the managed Skill from a previously empty HOME"
    );
}

#[test]
fn installed_system_manager_source_is_rejected_without_trusting_skill_names() {
    let home = TestHome::new();
    let manager = home
        .path()
        .join(".skillhub/system-skills/yitan-skillhub-manager");
    std::fs::create_dir_all(&manager).expect("create installed Manager fixture");
    std::fs::write(
        manager.join("SKILL.md"),
        "---\nname: SkillHub Manager\n---\n\n# SkillHub Manager\n",
    )
    .expect("write installed Manager fixture");

    let manager_path = manager.to_str().expect("Manager path is UTF-8");
    let preflight = run_cli(
        home.path(),
        &[
            "skill",
            "import",
            "preflight",
            "--path",
            manager_path,
            "--skill-id",
            "manager-acceptance-installed-copy",
            "--json",
        ],
    );
    let preflight_json = json_stdout(&preflight);
    assert!(!preflight.status.success());
    assert_eq!(preflight_json["error"]["code"], "VALIDATION_FAILED");

    let digest = "0".repeat(64);
    let apply = run_cli(
        home.path(),
        &[
            "skill",
            "import",
            "apply",
            "--path",
            manager_path,
            "--skill-id",
            "manager-acceptance-installed-copy",
            "--plan-digest",
            &digest,
            "--json",
        ],
    );
    let apply_json = json_stdout(&apply);
    assert!(!apply.status.success());
    assert_eq!(apply_json["error"]["code"], "VALIDATION_FAILED");
    assert!(!workspace(home.path())
        .join("skills/manager-acceptance-installed-copy")
        .exists());

    let ordinary = home.path().join("ordinary-manager-name");
    std::fs::create_dir(&ordinary).expect("create ordinary Skill fixture");
    std::fs::write(
        ordinary.join("SKILL.md"),
        "---\nname: yitan-skillhub-manager\ndescription: ordinary user Skill\n---\n",
    )
    .expect("write ordinary Skill fixture");
    std::fs::write(
        ordinary.join(".skillhub.json"),
        r#"{"version":"1.0","skillhub":{"name":"yitan-skillhub-manager","isSystem":true}}"#,
    )
    .expect("write spoofed sidecar fixture");
    let ordinary_preflight = run_cli(
        home.path(),
        &[
            "skill",
            "import",
            "preflight",
            "--path",
            ordinary.to_str().expect("ordinary path is UTF-8"),
            "--skill-id",
            "ordinary-manager-name",
            "--json",
        ],
    );
    assert!(
        ordinary_preflight.status.success(),
        "a user-controlled name/profile must not establish system identity: {}",
        String::from_utf8_lossy(&ordinary_preflight.stdout)
    );
}

/// #250：CLI `skill import apply` 与桌面导入共用同一导入核心，导入后 sidecar
/// 自动写入 declared / high / medium 建议（SDK 隐式读取、`.env.example`、
/// `os.getenv`，medium 为非必填）；占位符、`node_modules` 噪声与 low 线索不会写入。
/// #287：`OUTPUT_DIR` 这类不像钥匙的名字是 Skill 自己的配置，同样不写入。
#[test]
fn import_apply_merges_non_low_env_suggestions() {
    let home = TestHome::new();
    let source = home.path().join("fal-imagegen");
    let write = |relative: &str, contents: &str| {
        let path = source.join(relative);
        std::fs::create_dir_all(path.parent().expect("fixture parent")).expect("fixture dir");
        std::fs::write(path, contents).expect("write fixture");
    };
    write(
        "SKILL.md",
        "---\nname: fal-imagegen\ndescription: env detection fixture\n---\n\n运行 `python ${CLAUDE_SKILL_DIR}/scripts/gen.py $ARGUMENTS`，可选 `EXTRA_HINT`。\n",
    );
    write(
        "scripts/gen.py",
        "import os\nimport fal_client\n\nout = os.getenv('OUTPUT_DIR', '.')\nmode = os.environ.get('NODE_ENV')\ntoken = os.getenv('HF_TOKEN')\n",
    );
    write(".env.example", "REPLICATE_API_TOKEN=put-your-token-here\n");
    write(
        "node_modules/openai/index.js",
        "process.env.OPENAI_API_KEY\n",
    );
    let source = source.to_str().expect("fixture path is UTF-8");
    let skill_id = "cli-env-detect";

    let preflight = run_cli(
        home.path(),
        &[
            "skill",
            "import",
            "preflight",
            "--path",
            source,
            "--skill-id",
            skill_id,
            "--json",
        ],
    );
    assert!(
        preflight.status.success(),
        "preflight failed: {}",
        String::from_utf8_lossy(&preflight.stdout)
    );
    let preflight_json = json_stdout(&preflight);
    let digest = preflight_json["data"]["planDigest"]
        .as_str()
        .expect("preflight planDigest")
        .to_string();
    let apply = run_cli(
        home.path(),
        &[
            "skill",
            "import",
            "apply",
            "--path",
            source,
            "--skill-id",
            skill_id,
            "--plan-digest",
            &digest,
            "--json",
        ],
    );
    assert!(
        apply.status.success(),
        "apply failed: {}",
        String::from_utf8_lossy(&apply.stdout)
    );

    let sidecar: Value = serde_json::from_str(
        &std::fs::read_to_string(
            workspace(home.path())
                .join("skills")
                .join(skill_id)
                .join(".skillhub.json"),
        )
        .expect("read imported sidecar"),
    )
    .expect("parse imported sidecar");
    let dependencies = sidecar["skillhub"]["envDependencies"]
        .as_array()
        .expect("envDependencies array");
    let keys: Vec<&str> = dependencies
        .iter()
        .map(|dependency| dependency["key"].as_str().expect("key"))
        .collect();
    assert_eq!(keys, ["FAL_KEY", "HF_TOKEN", "REPLICATE_API_TOKEN"]);
    let expected = [("high", true), ("medium", false), ("high", true)];
    for (dependency, (confidence, required)) in dependencies.iter().zip(expected) {
        assert_eq!(dependency["origin"], "detected");
        assert_eq!(dependency["confidence"], confidence);
        assert_eq!(dependency["required"], required);
    }
    assert!(!sidecar.to_string().contains("put-your-token-here"));
}

fn import_folder(home: &Path, source: &Path, skill_id: &str) -> Output {
    let source = source.to_str().expect("fixture path is UTF-8");
    let preflight = run_cli(
        home,
        &[
            "skill",
            "import",
            "preflight",
            "--path",
            source,
            "--skill-id",
            skill_id,
            "--json",
        ],
    );
    assert!(
        preflight.status.success(),
        "preflight failed: {}",
        String::from_utf8_lossy(&preflight.stdout)
    );
    let digest = json_stdout(&preflight)["data"]["planDigest"]
        .as_str()
        .expect("preflight planDigest")
        .to_string();
    run_cli(
        home,
        &[
            "skill",
            "import",
            "apply",
            "--path",
            source,
            "--skill-id",
            skill_id,
            "--plan-digest",
            &digest,
            "--json",
        ],
    )
}

#[test]
fn local_space_import_reports_no_cloud_upload() {
    let home = TestHome::new();
    assert!(run_cli(home.path(), &["server", "use", "local"])
        .status
        .success());
    let source = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../qa-skills/skillhub-release-verifier")
        .canonicalize()
        .unwrap();
    let apply = import_folder(home.path(), &source, "local-import");
    assert!(
        apply.status.success(),
        "{}",
        String::from_utf8_lossy(&apply.stdout)
    );
    let result = json_stdout(&apply);
    assert_eq!(result["data"]["ownership"], "local");
    assert_eq!(result["data"]["cloudUpload"], "notApplicable");
    assert_eq!(result["data"]["syncCheckRequired"], false);
    assert!(result["nextActions"].to_string().contains("不会自动上传"));
}

/// #251：frontmatter `metadata.skillhub.env` 声明优先于检测；导入目录自带
/// `.skillhub.json` 的 envDependencies 恢复读取（保留 origin），检测只补充新 key。
#[test]
fn import_apply_reads_frontmatter_declaration_and_source_sidecar() {
    let home = TestHome::new();
    let source = home.path().join("declared-imagegen");
    let write = |relative: &str, contents: &str| {
        let path = source.join(relative);
        std::fs::create_dir_all(path.parent().expect("fixture parent")).expect("fixture dir");
        std::fs::write(path, contents).expect("write fixture");
    };
    write(
        "SKILL.md",
        "---\nname: declared-imagegen\ndescription: declaration fixture\nmetadata:\n  author: demo\n  skillhub:\n    env:\n      - key: FAL_KEY\n        required: false\n        description: fal.ai API Key\n        obtain: https://fal.ai/dashboard/keys\n---\n\n# Declared\n",
    );
    write(
        "scripts/gen.py",
        "import fal_client\nimport os\nos.getenv('OPENAI_API_KEY')\n",
    );
    write(
        ".skillhub.json",
        r#"{"version":"1.0","skillhub":{"serverId":"spoofed","envDependencies":[{"key":"LEGACY_TOKEN","description":"旧 sidecar","required":true,"origin":"manual"},{"key":"bad key","required":true}]}}"#,
    );
    let skill_id = "cli-env-declared";
    let apply = import_folder(home.path(), &source, skill_id);
    assert!(
        apply.status.success(),
        "apply failed: {}",
        String::from_utf8_lossy(&apply.stdout)
    );
    let sidecar: Value = serde_json::from_str(
        &std::fs::read_to_string(
            workspace(home.path())
                .join("skills")
                .join(skill_id)
                .join(".skillhub.json"),
        )
        .expect("read imported sidecar"),
    )
    .expect("parse imported sidecar");
    assert!(sidecar["skillhub"]["serverId"].is_null());
    let dependencies = sidecar["skillhub"]["envDependencies"]
        .as_array()
        .expect("envDependencies array");
    let summary: Vec<(String, String, bool)> = dependencies
        .iter()
        .map(|dependency| {
            (
                dependency["key"].as_str().unwrap().to_string(),
                dependency["origin"].as_str().unwrap_or("").to_string(),
                dependency["required"].as_bool().unwrap(),
            )
        })
        .collect();
    assert_eq!(
        summary,
        [
            ("FAL_KEY".to_string(), "declared".to_string(), false),
            ("LEGACY_TOKEN".to_string(), "manual".to_string(), true),
            ("OPENAI_API_KEY".to_string(), "detected".to_string(), false),
        ]
    );
    assert_eq!(dependencies[0]["confidence"], "declared");
    assert_eq!(dependencies[0]["obtain"], "https://fal.ai/dashboard/keys");
    assert_eq!(dependencies[0]["description"], "fal.ai API Key");
}

#[test]
fn import_apply_rejects_an_invalid_declaration() {
    let home = TestHome::new();
    let source = home.path().join("invalid-declaration");
    std::fs::create_dir_all(&source).expect("fixture dir");
    std::fs::write(
        source.join("SKILL.md"),
        "---\nname: invalid-declaration\nmetadata:\n  skillhub:\n    env:\n      - key: FAL_KEY\n        obtain: http://insecure.example.com\n---\n",
    )
    .expect("write fixture");
    let preflight = run_cli(
        home.path(),
        &[
            "skill",
            "import",
            "preflight",
            "--path",
            source.to_str().expect("fixture path is UTF-8"),
            "--skill-id",
            "cli-env-invalid",
            "--json",
        ],
    );
    assert!(!preflight.status.success());
    let output = json_stdout(&preflight);
    assert_eq!(output["error"]["code"], "VALIDATION_FAILED");
    let message = output["error"]["message"].as_str().expect("error message");
    assert!(message.contains("metadata.skillhub.env"), "{message}");
    assert!(message.contains("https://"), "{message}");
    assert!(!workspace(home.path())
        .join("skills/cli-env-invalid")
        .exists());
}

#[test]
fn env_set_reads_stdin_declares_selects_and_never_echoes_the_value() {
    use std::io::Write as _;
    use std::process::Stdio;
    let home = TestHome::new();
    assert!(run_cli(home.path(), &["server", "use", "local"])
        .status
        .success());
    let source = home.path().join("set-source");
    std::fs::create_dir(&source).unwrap();
    std::fs::write(
        source.join("SKILL.md"),
        "---\nname: set-probe\ndescription: test\n---\n# test\n",
    )
    .unwrap();
    assert!(import_folder(home.path(), &source, "set-probe")
        .status
        .success());
    let secret = "fake-stdin-value-no-echo";
    let mut command = terminal_cli_command();
    let mut child = command
        .args([
            "env",
            "set",
            "set-probe",
            "--stdin",
            "--key",
            "API_KEY",
            "--note",
            "work",
            "--json",
        ])
        .env("HOME", home.path())
        .env("USERPROFILE", home.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(format!("{secret}\n").as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stdout)
    );
    assert!(!String::from_utf8_lossy(&output.stdout).contains(secret));
    assert!(!String::from_utf8_lossy(&output.stderr).contains(secret));
    let saved = json_stdout(&output);
    assert_eq!(saved["data"]["valuesExposed"], false);
    let status = json_stdout(&run_cli(
        home.path(),
        &["env", "status", "--skill-id", "set-probe", "--json"],
    ));
    let text = status.to_string();
    assert!(!text.contains(secret));
    assert!(text.contains("API_KEY"));
    let declaration =
        std::fs::read_to_string(workspace(home.path()).join("skills/set-probe/SKILL.md")).unwrap();
    assert!(declaration.contains("key: API_KEY"));
    assert!(!declaration.contains("required:"));
    assert!(!declaration.contains(secret));
    // The child must receive the saved value, with stdin's final newline removed.
    if Command::new("node")
        .arg("--version")
        .output()
        .is_ok_and(|o| o.status.success())
    {
        let probe = home.path().join("set-probe.cjs");
        std::fs::write(&probe, format!("if(process.env.API_KEY!=={secret:?}) process.exit(7); process.stdout.write('SET_OK');")).unwrap();
        let run = run_cli(
            home.path(),
            &["run", "set-probe", "--", "node", probe.to_str().unwrap()],
        );
        assert!(
            run.status.success(),
            "{}",
            String::from_utf8_lossy(&run.stderr)
        );
        assert_eq!(String::from_utf8_lossy(&run.stdout), "SET_OK");
        let sidecar = workspace(home.path()).join("skills/set-probe/.skillhub.json");
        let mut profile: Value = serde_json::from_slice(&std::fs::read(&sidecar).unwrap()).unwrap();
        profile["skillhub"]["isOwn"] = false.into();
        std::fs::write(sidecar, serde_json::to_vec(&profile).unwrap()).unwrap();
        std::fs::write(
            &probe,
            "if(process.env.API_KEY) process.exit(8); process.stdout.write('CONSENT_PENDING_OK');",
        )
        .unwrap();
        let pending = run_cli(
            home.path(),
            &["run", "set-probe", "--", "node", probe.to_str().unwrap()],
        );
        assert!(
            pending.status.success(),
            "{}",
            String::from_utf8_lossy(&pending.stderr)
        );
        assert_eq!(
            String::from_utf8_lossy(&pending.stdout),
            "CONSENT_PENDING_OK"
        );
        let stderr = String::from_utf8_lossy(&pending.stderr);
        assert!(
            stderr.contains("API_KEY 待允许，未注入；请在 APP 确认使用"),
            "{stderr}"
        );
        assert!(!stderr.contains("API_KEY 未配置"));
    }
    for value in ["", "\n"] {
        let mut child = terminal_cli_command()
            .args([
                "env",
                "set",
                "set-probe",
                "--stdin",
                "--key",
                "EMPTY_KEY",
                "--json",
            ])
            .env("HOME", home.path())
            .env("USERPROFILE", home.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(value.as_bytes())
            .unwrap();
        assert!(!child.wait_with_output().unwrap().status.success());
    }
    let rejected = run_cli(
        home.path(),
        &[
            "env",
            "set",
            "set-probe",
            "--key",
            "API_KEY",
            "--value",
            secret,
            "--json",
        ],
    );
    assert!(!rejected.status.success());
    assert!(!String::from_utf8_lossy(&rejected.stdout).contains(secret));
}
