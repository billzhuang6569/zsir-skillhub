//! Stable busy classification across the String-based native/CLI boundary.
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

static CLI_PROCESS: AtomicBool = AtomicBool::new(false);

/// CLI mode belongs to the process, including standalone entries without a
/// shim environment variable and work dispatched onto other threads.
pub(crate) fn mark_cli_process() {
    CLI_PROCESS.store(true, Ordering::Relaxed);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkspaceBusy {
    Switch,
    Session,
    Deployments,
}

impl WorkspaceBusy {
    pub fn lock_name(self) -> &'static str {
        match self {
            Self::Switch => "switch.lock",
            Self::Session => "session.lock",
            Self::Deployments => "deployments.lock",
        }
    }

    pub fn message(self) -> String {
        format!("WORKSPACE_BUSY:{}: Workspace is busy", self.lock_name())
    }

    pub fn classify(message: &str) -> Option<Self> {
        let structured = serde_json::from_str::<serde_json::Value>(message)
            .ok()
            .is_some_and(|value| {
                ["code", "kind"].iter().any(|key| {
                    matches!(
                        value[*key].as_str(),
                        Some("WORKSPACE_BUSY" | "WorkspaceBusy")
                    )
                })
            });
        if structured || message.contains("WORKSPACE_BUSY:") {
            return Some(if message.contains("deployments.lock") {
                Self::Deployments
            } else if message.contains("switch.lock") {
                Self::Switch
            } else {
                Self::Session
            });
        }
        let lower = message.to_ascii_lowercase();
        if lower.contains("deployments busy") {
            Some(Self::Deployments)
        } else if lower.contains("workspace is busy") {
            Some(Self::Session)
        } else {
            None
        }
    }
}

pub const WAIT: Duration = Duration::from_secs(5);

/// Call only from the native blocking pool or a CLI worker. Never bypass the lease.
pub fn wait<T>(
    kind: WorkspaceBusy,
    budget: Duration,
    cancelled: impl Fn() -> bool,
    mut attempt: impl FnMut() -> Result<Option<T>, String>,
) -> Result<T, String> {
    let started = Instant::now();
    let mut delay = Duration::from_millis(25);
    loop {
        if cancelled() {
            return Err("Workspace operation canceled".into());
        }
        if let Some(value) = attempt()? {
            slow(kind.lock_name(), "wait", started.elapsed());
            return Ok(value);
        }
        let remaining = budget.saturating_sub(started.elapsed());
        if remaining.is_zero() {
            slow(kind.lock_name(), "wait_timeout", started.elapsed());
            return Err(kind.message());
        }
        std::thread::sleep(delay.min(remaining));
        delay = (delay * 2).min(Duration::from_millis(150));
    }
}

pub(crate) fn slow(lock_name: &str, op: &str, duration: Duration) {
    if duration > Duration::from_millis(150)
        && (!CLI_PROCESS.load(Ordering::Relaxed)
            || std::env::var_os("SKILLHUB_LOCK_DIAGNOSTICS").as_deref()
                == Some(std::ffi::OsStr::new("1")))
    {
        // The caller supplies fixed lock names only, never paths or identities.
        eprintln!(
            "lock_name={lock_name} op={op} {}_ms={}",
            if op == "hold" { "hold" } else { "wait" },
            duration.as_millis()
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cli_slow_logs_require_explicit_diagnostics() {
        const CHILD: &str = "SKILLHUB_LOCK_LOG_TEST_MODE";
        if let Ok(mode) = std::env::var(CHILD) {
            if mode == "cli" {
                // The standalone entry does not set SKILLHUB_CLI. Exercise
                // the actual entry before any storage or command dispatch.
                assert_eq!(crate::run_cli(&["--version".into()]), 0);
            }
            std::thread::spawn(|| {
                slow("session.lock", "hold", Duration::from_millis(200));
                slow("switch.lock", "wait", Duration::from_millis(201));
                slow(
                    "deployments.lock",
                    "wait_timeout",
                    Duration::from_millis(202),
                );
                slow("session.lock", "hold", Duration::from_millis(1));
            })
            .join()
            .unwrap();
            return;
        }
        let expected = concat!(
            "lock_name=session.lock op=hold hold_ms=200\n",
            "lock_name=switch.lock op=wait wait_ms=201\n",
            "lock_name=deployments.lock op=wait_timeout wait_ms=202\n",
        );
        for (mode, diagnostics, emits) in [
            ("cli", None, false),
            ("cli", Some("0"), false),
            ("cli", Some("true"), false),
            ("cli", Some("1"), true),
            ("gui", None, true),
        ] {
            let mut command = std::process::Command::new(std::env::current_exe().unwrap());
            command
                .args([
                    "--exact",
                    "workspace_busy::tests::cli_slow_logs_require_explicit_diagnostics",
                    "--nocapture",
                ])
                .env(CHILD, mode)
                .env_remove("SKILLHUB_CLI")
                .env_remove("SKILLHUB_LOCK_DIAGNOSTICS");
            if let Some(value) = diagnostics {
                command.env("SKILLHUB_LOCK_DIAGNOSTICS", value);
            }
            let output = command.output().unwrap();
            assert!(output.status.success());
            // Exact output also proves that paths, identities and values do
            // not leak when diagnostics are explicitly requested.
            assert_eq!(
                String::from_utf8(output.stderr).unwrap(),
                if emits { expected } else { "" }
            );
        }
    }

    #[test]
    fn tagged_structured_and_legacy_busy_share_one_classifier() {
        for kind in [
            WorkspaceBusy::Session,
            WorkspaceBusy::Switch,
            WorkspaceBusy::Deployments,
        ] {
            assert_eq!(WorkspaceBusy::classify(&kind.message()), Some(kind));
            assert_eq!(
                WorkspaceBusy::classify(
                    &serde_json::json!({"code":"WORKSPACE_BUSY", "lockName":kind.lock_name()})
                        .to_string()
                ),
                Some(kind)
            );
        }
        assert_eq!(
            WorkspaceBusy::classify(
                "Workspace is busy. Wait for current operations and retry switching."
            ),
            Some(WorkspaceBusy::Session)
        );
        assert_eq!(
            WorkspaceBusy::classify("Deployments busy; retry switching"),
            Some(WorkspaceBusy::Deployments)
        );
        for failure in [
            "Permission denied",
            "Not enough disk space",
            "Invalid workspace migration identity",
            "Migration rollback identity or retention window is invalid",
        ] {
            assert_eq!(WorkspaceBusy::classify(failure), None);
        }
    }
}
