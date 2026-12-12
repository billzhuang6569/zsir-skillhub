use serde_json::Value;
use std::{
    io::Write as _,
    path::PathBuf,
    process::{Command, Output, Stdio},
};

struct Home(PathBuf);
impl Home {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!(
            "skillhub-human-cli-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&root).unwrap();
        Self(root)
    }
    fn run(&self, args: &[&str], input: Option<&str>) -> Output {
        let mut command = Command::new(env!("CARGO_BIN_EXE_skillhub"));
        for (name, _) in std::env::vars_os() {
            let text = name.to_string_lossy();
            if text.starts_with("CODEX_")
                || matches!(
                    text.as_ref(),
                    "CLAUDECODE" | "CLAUDE_CODE_ENTRYPOINT" | "GEMINI_CLI"
                )
            {
                command.env_remove(name);
            }
        }
        let mut child = command
            .args(args)
            .env("HOME", &self.0)
            .env("USERPROFILE", &self.0)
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
        child.wait_with_output().unwrap()
    }
}
impl Drop for Home {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}
fn data(output: &Output) -> Value {
    serde_json::from_slice(&output.stdout).unwrap()
}

#[test]
fn standalone_local_provider_input_metadata_and_safe_child_output() {
    let home = Home::new();
    assert!(home.run(&["server", "use", "local"], None).status.success());
    let source = home.0.join("source");
    std::fs::create_dir(&source).unwrap();
    std::fs::write(
        source.join("SKILL.md"),
        "---\nname: human-probe\ndescription: test\n---\n# Probe\n",
    )
    .unwrap();
    let preflight = home.run(
        &[
            "skill",
            "import",
            "preflight",
            "--path",
            source.to_str().unwrap(),
            "--skill-id",
            "human-probe",
        ],
        None,
    );
    assert!(preflight.status.success());
    let preflight = data(&preflight);
    let digest = preflight["data"]["planDigest"].as_str().unwrap();
    let imported = home.run(
        &[
            "skill",
            "import",
            "apply",
            "--path",
            source.to_str().unwrap(),
            "--skill-id",
            "human-probe",
            "--plan-digest",
            digest,
        ],
        None,
    );
    assert!(
        imported.status.success(),
        "{}",
        String::from_utf8_lossy(&imported.stdout)
    );
    let secret = "fake-provider-private-value";
    let saved = home.run(
        &["env", "set", "human-probe", "--key", "API_KEY", "--stdin"],
        Some(secret),
    );
    assert!(
        saved.status.success(),
        "{}",
        String::from_utf8_lossy(&saved.stdout)
    );
    let saved = data(&saved);
    assert_eq!(saved["data"]["valuesExposed"], false);
    let id = saved["data"]["keyId"].as_str().unwrap();
    for operation in ["sources", "consent"] {
        let result = home.run(
            &[
                "env",
                operation,
                "--skill-id",
                "human-probe",
                "--key",
                "API_KEY",
            ],
            None,
        );
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stdout)
        );
        let text = String::from_utf8_lossy(&result.stdout);
        assert!(text.contains(id));
        assert!(!text.contains(secret));
        assert_eq!(data(&result)["data"]["valuesExposed"], false);
    }
    let denied = home.run(
        &["env", "set", "human-probe", "--key", "API_KEY"],
        Some(secret),
    );
    assert!(!denied.status.success());
    assert!(!String::from_utf8_lossy(&denied.stdout).contains(secret));
    if Command::new("node")
        .arg("--version")
        .output()
        .is_ok_and(|o| o.status.success())
    {
        let probe = home.0.join("probe.cjs");
        std::fs::write(&probe,"const value = process.env.API_KEY; if (!value) process.exit(8); process.stdout.write('ok:'); process.stdout.write(value.slice(0, 7)); setTimeout(() => { process.stdout.write(value.slice(7)); process.stderr.write(value.slice(0, 11)); setTimeout(() => {process.stderr.write(value.slice(11)); process.exitCode=7;},10); },10);").unwrap();
        let result = home.run(
            &["run", "human-probe", "--", "node", probe.to_str().unwrap()],
            None,
        );
        assert_eq!(result.status.code(), Some(7));
        assert_eq!(String::from_utf8_lossy(&result.stdout), "ok:[REDACTED]");
        assert_eq!(String::from_utf8_lossy(&result.stderr), "[REDACTED]");
        let show = home.run(&["skill", "show", "--skill-id", "human-probe"], None);
        assert!(!String::from_utf8_lossy(&show.stdout).contains(secret));
    }
    for operation in ["select", "grant", "revoke"] {
        let mut args = vec![
            "env",
            operation,
            "--skill-id",
            "human-probe",
            "--key",
            "API_KEY",
            "--key-id",
            id,
        ];
        if operation == "grant" {
            args.extend(["--permission", "always"]);
        }
        let denied = home.run(&args, None);
        assert!(!denied.status.success());
        assert_eq!(data(&denied)["error"]["code"], "HUMAN_TTY_REQUIRED");
        args.push("--yes");
        let denied = home.run(&args, None);
        assert_eq!(denied.status.code(), Some(2));
    }
    let update = home.run(
        &[
            "env",
            "set",
            "human-probe",
            "--key",
            "API_KEY",
            "--key-id",
            id,
            "--stdin",
        ],
        Some("fake-new-value"),
    );
    assert!(!update.status.success());
    assert_eq!(data(&update)["error"]["code"], "HUMAN_TTY_REQUIRED");
}
