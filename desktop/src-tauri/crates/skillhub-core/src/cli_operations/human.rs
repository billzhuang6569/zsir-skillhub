//! Human terminal adapter: no value arguments or unattended consent switches.
use super::*;
use std::io::IsTerminal as _;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum ValueInput {
    #[default]
    Terminal,
    Stdin,
    Fd(u32),
}

pub(crate) fn read_value(input: ValueInput) -> Result<Zeroizing<String>, String> {
    match input {
        ValueInput::Terminal => {
            if !std::io::stdin().is_terminal() {
                return Err(
                    "HUMAN_TTY_REQUIRED: 非交互输入须显式使用凭据提供器 --stdin 或 --value-fd"
                        .into(),
                );
            }
            stdin_env_set_value()
        }
        ValueInput::Stdin => {
            if std::io::stdin().is_terminal() {
                return Err("HUMAN_TTY_REQUIRED: --stdin 仅用于外部凭据提供器".into());
            }
            read_env_set_value(&mut std::io::stdin().lock())
        }
        ValueInput::Fd(fd) => {
            #[cfg(unix)]
            {
                use std::os::fd::FromRawFd as _;
                let fd = i32::try_from(fd).map_err(|_| "INPUT_FD_INVALID")?;
                let copy = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 3) };
                if copy < 0 {
                    return Err("INPUT_FD_INVALID".into());
                }
                let mut file = unsafe { std::fs::File::from_raw_fd(copy) };
                if file.is_terminal() {
                    return Err("INPUT_FD_INVALID: TTY 请使用无回显输入".into());
                }
                read_env_set_value(&mut file)
            }
            #[cfg(not(unix))]
            {
                let _ = fd;
                Err("INPUT_FD_UNSUPPORTED: 当前平台请使用凭据提供器 --stdin".into())
            }
        }
    }
}

pub(crate) fn require_terminal() -> Result<(), String> {
    if !std::io::stdin().is_terminal() || !std::io::stderr().is_terminal() {
        return Err(
            "HUMAN_TTY_REQUIRED: 请由人在自己可控的 TTY 终端确认；不支持无人值守授权".into(),
        );
    }
    Ok(())
}
pub(crate) fn confirm(context: &serde_json::Value) -> Result<(), String> {
    require_terminal()?;
    let challenge = uuid::Uuid::new_v4().simple().to_string()[..8].to_string();
    // Serialize reviewed metadata to escape control sequences in untrusted notes/names.
    eprintln!("{context}");
    let _echo = InputEcho::hide()?;
    eprintln!("确认上述操作请输入 {challenge} 后回车（输入不显示，Ctrl-C 取消）：");
    let entered = read_tty_value(&mut std::io::stdin().lock());
    eprintln!();
    if entered?.as_str() != challenge {
        return Err("INPUT_CANCELLED: 未确认，未执行操作".into());
    }
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
struct Args {
    command: &'static str,
    local: String,
    env: String,
    id: Option<String>,
    permission: Option<String>,
}
fn command(args: &[String]) -> Option<&'static str> {
    if args.first().map(String::as_str) != Some("env") {
        return None;
    }
    match args.get(1).map(String::as_str)? {
        "sources" => Some("env sources"),
        "select" => Some("env select"),
        "consent" => Some("env consent"),
        "grant" => Some("env grant"),
        "revoke" => Some("env revoke"),
        _ => None,
    }
}
fn parse(args: &[String]) -> Result<Args, ()> {
    let command = command(args).ok_or(())?;
    let mut local = None;
    let mut env = None;
    let mut id = None;
    let mut permission = None;
    let mut json = false;
    let mut i = 2;
    while i < args.len() {
        if args[i] == "--json" && !json {
            json = true;
            i += 1;
            continue;
        }
        let value = args.get(i + 1).ok_or(())?;
        match args[i].as_str() {
            "--skill-id" if local.is_none() && valid_skill_id(value) => local = Some(value.clone()),
            "--key" if env.is_none() && valid_env_key(value) => env = Some(value.clone()),
            "--key-id"
                if id.is_none()
                    && (valid_skill_id(value)
                        || value.starts_with("legacy-team:")
                            && value.len() < 512
                            && !value.chars().any(char::is_control)) =>
            {
                id = Some(value.clone())
            }
            "--permission"
                if permission.is_none() && ["once", "always"].contains(&value.as_str()) =>
            {
                permission = Some(value.clone())
            }
            _ => return Err(()),
        }
        i += 2;
    }
    let mutation = matches!(command, "env select" | "env grant" | "env revoke");
    if mutation != id.is_some() || (command == "env grant") != permission.is_some() {
        return Err(());
    }
    Ok(Args {
        command,
        local: local.ok_or(())?,
        env: env.ok_or(())?,
        id,
        permission,
    })
}

pub(super) async fn execute(args: &[String]) -> Option<CliCommandOutput> {
    let command = command(args)?;
    let parsed = match parse(args) {
        Ok(args) => args,
        Err(()) => return Some(usage_failure(command)),
    };
    let result = async {
        if parsed.id.is_some() { require_terminal()?; }
        let session = crate::runtime_env::runtime_session_snapshot()?;
        let review = crate::unified_keys::human::Review::capture(&skillhub_dir(), &skills_dir(), &session, &parsed.local).await?;
        let mut metadata = review.metadata(&parsed.env)?;
        if let Some(id) = &parsed.id {
            if command != "env revoke" { review.check_candidate(&parsed.env, id)?; }
            let mode = match command { "env select" => "select", "env revoke" => "revoke", _ => parsed.permission.as_deref().ok_or("INPUT_INVALID")? };
            metadata["action"] = json!(mode);
            metadata["keyId"] = json!(id);
            metadata["spaceId"] = json!(session.space_id());
            metadata["sessionGeneration"] = json!(session.generation());
            confirm(&metadata)?;
            review.apply(&parsed.env, id, mode)?;
            metadata = json!({"localSkillId":parsed.local,"key":parsed.env,"keyId":id,"permission":mode,"valuesExposed":false});
        }
        Ok::<_,String>(metadata)
    }.await;
    Some(match result {
        Ok(data) => CliCommandOutput::success(command, local_account(), data, vec![], vec![]),
        Err(error) => CliCommandOutput::failure(
            command,
            local_account(),
            CliErrorCode::KeyFailure(env_set_error_code(&error).unwrap_or("KEY_OPERATION_FAILED")),
            "操作未完成；请检查当前空间、Skill、钥匙与终端确认状态",
            EXIT_CONFLICT,
            vec![
                "由人在自己可控终端运行 skillhub env status，再重试；不向 Agent 提供实际值".into(),
            ],
        ),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn args(words: &[&str]) -> Vec<String> {
        words.iter().map(|s| (*s).into()).collect()
    }
    #[test]
    fn no_unattended_or_value_switches() {
        let base = args(&[
            "env",
            "grant",
            "--skill-id",
            "sample",
            "--key",
            "API_KEY",
            "--key-id",
            "key-1",
            "--permission",
            "once",
        ]);
        assert!(parse(&base).is_ok());
        for tail in [
            &["--yes"][..],
            &["--no-confirm"],
            &["--value", "fake-private"],
            &["--stdin"],
            &["--permission", "always"],
        ] {
            let mut rejected = base.clone();
            rejected.extend(args(tail));
            assert!(parse(&rejected).is_err());
        }
        assert!(require_terminal().is_err(), "tests have no human terminal");
    }

    #[cfg(unix)]
    #[test]
    fn explicit_provider_fd_is_bounded_and_does_not_echo_or_close_the_provider() {
        use std::io::{Seek as _, Write as _};
        use std::os::fd::AsRawFd as _;
        let path = std::env::temp_dir().join(format!("skillhub-provider-{}", uuid::Uuid::new_v4()));
        let mut file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .open(&path)
            .unwrap();
        file.write_all(b"fake-provider-private\n").unwrap();
        file.rewind().unwrap();
        assert_eq!(
            &**read_value(ValueInput::Fd(file.as_raw_fd() as u32)).unwrap(),
            "fake-provider-private"
        );
        assert!(file.metadata().is_ok());
        assert!(read_value(ValueInput::Fd(i32::MAX as u32)).is_err());
        std::fs::remove_file(path).unwrap();
    }
    #[tokio::test]
    async fn noninteractive_consent_mutations_fail_without_echoing_input() {
        for name in ["grant", "select", "revoke"] {
            let mut words = args(&[
                "env",
                name,
                "--skill-id",
                "sample",
                "--key",
                "API_KEY",
                "--key-id",
                "key-1",
            ]);
            if name == "grant" {
                words.extend(args(&["--permission", "always"]));
            }
            let result = execute(&words).await.unwrap();
            let text = result.json();
            assert!(text.contains("HUMAN_TTY_REQUIRED"), "{text}");
            words.extend(args(&["--value", "fake-private"]));
            assert!(!execute(&words)
                .await
                .unwrap()
                .json()
                .contains("fake-private"));
        }
    }

    #[test]
    fn terminal_probe() {
        let Ok(mode) = std::env::var("SKILLHUB_TEST_HUMAN_TERMINAL") else {
            return;
        };
        let result = if mode == "value" {
            read_value(ValueInput::Terminal).map(|_| ())
        } else {
            confirm(&json!({"action":"test","valuesExposed":false}))
        };
        match result {
            Ok(()) => println!("CONFIRMED"),
            Err(e) if e.starts_with("INPUT_CANCELLED") => println!("CANCELLED"),
            Err(_) => panic!("terminal probe failed"),
        }
    }

    #[cfg(unix)]
    #[test]
    fn pseudo_tty_confirmation_and_ctrl_c_always_restore_echo() {
        use std::io::{Read as _, Write as _};
        use std::os::fd::{AsRawFd as _, FromRawFd as _};
        use std::process::{Command, Stdio};
        for mode in ["value", "confirm", "cancel"] {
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
            let mut original = unsafe { std::mem::zeroed::<libc::termios>() };
            assert_eq!(
                unsafe { libc::tcgetattr(slave.as_raw_fd(), &mut original) },
                0
            );
            let mut child = Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "cli_operations::human::tests::terminal_probe",
                    "--nocapture",
                ])
                .env("SKILLHUB_TEST_HUMAN_TERMINAL", mode)
                .stdin(slave.try_clone().unwrap())
                .stderr(slave.try_clone().unwrap())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap();
            let mut transcript = String::new();
            let deadline = std::time::Instant::now() + Duration::from_secs(15);
            while !transcript.contains("Ctrl-C") {
                let mut ready = libc::pollfd {
                    fd: master.as_raw_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                };
                if unsafe { libc::poll(&mut ready, 1, 100) } > 0 {
                    let mut bytes = [0; 4096];
                    let count = master.read(&mut bytes).unwrap();
                    transcript.push_str(&String::from_utf8_lossy(&bytes[..count]));
                }
                if std::time::Instant::now() > deadline {
                    child.kill().unwrap();
                    panic!("TTY prompt timed out");
                }
            }
            let mut hidden = original;
            assert_eq!(
                unsafe { libc::tcgetattr(slave.as_raw_fd(), &mut hidden) },
                0
            );
            assert_eq!(hidden.c_lflag & libc::ECHO, 0);
            if mode == "confirm" {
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
            } else {
                master.write_all(b"fake-private-tty-value\x03").unwrap();
            }
            let deadline = std::time::Instant::now() + Duration::from_secs(15);
            loop {
                if child.try_wait().unwrap().is_some() {
                    break;
                }
                let mut ready = libc::pollfd {
                    fd: master.as_raw_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                };
                if unsafe { libc::poll(&mut ready, 1, 10) } > 0 {
                    let mut bytes = [0; 4096];
                    let count = master.read(&mut bytes).unwrap();
                    transcript.push_str(&String::from_utf8_lossy(&bytes[..count]));
                }
                if std::time::Instant::now() > deadline {
                    child.kill().unwrap();
                    panic!("TTY child timed out in {mode}: {transcript}");
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            let output = child.wait_with_output().unwrap();
            assert!(output.status.success());
            let mut restored = hidden;
            assert_eq!(
                unsafe { libc::tcgetattr(slave.as_raw_fd(), &mut restored) },
                0
            );
            assert_eq!(restored.c_lflag, original.c_lflag);
            assert_eq!(restored.c_cc, original.c_cc);
            assert!(!transcript.contains("fake-private-tty-value"));
            let stdout = String::from_utf8(output.stdout).unwrap();
            assert!(!stdout.contains("fake-private-tty-value"));
            assert!(stdout.contains(if mode == "confirm" {
                "CONFIRMED"
            } else {
                "CANCELLED"
            }));
        }
    }
}
