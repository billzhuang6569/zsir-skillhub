use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

fn read_pipe(mut pipe: impl std::io::Read) -> Vec<u8> {
    let mut bytes = Vec::new();
    pipe.read_to_end(&mut bytes).expect("read CLI pipe");
    bytes
}

fn help_output(args: &[&str], shim: bool, home: &std::path::Path) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_skillhub"));
    command
        .args(args)
        .env("HOME", home)
        .env("USERPROFILE", home)
        .env_remove("SKILLHUB_CLI")
        .current_dir(home)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if shim {
        command.env("SKILLHUB_CLI", "1");
    }
    let mut child = command.spawn().expect("start packaged CLI entry");
    // Drain both pipes while polling: long Skill help can fill the OS pipe
    // buffer before the child exits, which otherwise looks like a GUI hang.
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let stdout = std::thread::spawn(move || read_pipe(stdout));
    let stderr = std::thread::spawn(move || read_pipe(stderr));
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if child.try_wait().expect("poll CLI").is_some() {
            let mut output = child.wait_with_output().expect("wait for CLI");
            output.stdout = stdout.join().unwrap();
            output.stderr = stderr.join().unwrap();
            return output;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            let _ = stdout.join();
            let _ = stderr.join();
            panic!("CLI entry did not exit (possible GUI routing): {args:?}, shim={shim}");
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn direct_binary_and_shim_expose_identical_help_without_gui_or_storage() {
    let home = std::env::temp_dir().join(format!("skillhub-entry-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&home).unwrap();
    for family in [
        "auth",
        "server",
        "run",
        "skill",
        "status",
        "doctor",
        "agent",
        "manager",
        "app",
        "update",
        "marketplace",
        "team",
        "feedback",
        "env",
        "sync",
        "keys",
    ] {
        let direct = help_output(&[family, "--help"], false, &home);
        let shim = help_output(&[family, "--help"], true, &home);
        assert!(direct.status.success(), "direct {family}: {direct:?}");
        assert!(shim.status.success(), "shim {family}: {shim:?}");
        assert_eq!(direct.stdout, shim.stdout, "entry drift: {family}");
        assert!(String::from_utf8_lossy(&direct.stdout).contains("用法："));
        assert!(direct.stderr.is_empty(), "{family}: {direct:?}");
    }
    for alias in ["--help", "-h", "help", "--version", "-V"] {
        let direct = help_output(&[alias], false, &home);
        let shim = help_output(&[alias], true, &home);
        assert!(direct.status.success() && shim.status.success());
        assert_eq!(direct.stdout, shim.stdout);
    }
    assert_eq!(std::fs::read_dir(&home).unwrap().count(), 0);
    std::fs::remove_dir(home).unwrap();
}
