// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn is_cli_entry(args: &[String], explicit_cli: bool) -> bool {
    explicit_cli
        || matches!(
            args.first().map(String::as_str),
            Some(
                "auth"
                    | "catalog"
                    | "server"
                    | "run"
                    | "skill"
                    | "status"
                    | "doctor"
                    | "agent"
                    | "app"
                    | "update"
                    | "marketplace"
                    | "team"
                    | "feedback"
                    | "env"
                    | "sync"
                    | "keys"
                    | "manager"
                    | "--help"
                    | "-h"
                    | "help"
                    | "--version"
                    | "-V"
            )
        )
}

fn main() {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    if is_cli_entry(&args, std::env::var("SKILLHUB_CLI").as_deref() == Ok("1")) {
        #[cfg(windows)]
        unsafe {
            use windows_sys::Win32::System::Console::{AttachConsole, ATTACH_PARENT_PROCESS};
            let _ = AttachConsole(ATTACH_PARENT_PROCESS);
        }
        std::process::exit(skillhub_lib::run_cli(&args));
    } else {
        // Finder/LaunchServices may append platform arguments such as -psn_*.
        // They belong to the GUI launch and must never be parsed as CLI input.
        skillhub_lib::run();
    }
}

#[cfg(test)]
mod tests {
    use super::is_cli_entry;

    #[test]
    fn direct_and_shim_entries_route_public_commands_to_cli() {
        for command in [
            "auth",
            "catalog",
            "server",
            "run",
            "skill",
            "status",
            "doctor",
            "agent",
            "app",
            "update",
            "marketplace",
            "team",
            "feedback",
            "env",
            "sync",
            "keys",
            "manager",
            "--help",
            "-h",
            "help",
            "--version",
            "-V",
        ] {
            let args = vec![command.to_string()];
            assert!(is_cli_entry(&args, false), "direct entry: {command}");
            assert!(is_cli_entry(&args, true), "shim entry: {command}");
        }
    }

    #[test]
    fn platform_launch_arguments_remain_gui_unless_shim_requests_cli() {
        for args in [
            vec![],
            vec!["-psn_0_123".to_string()],
            vec!["unknown".to_string()],
        ] {
            assert!(!is_cli_entry(&args, false));
            assert!(is_cli_entry(&args, true));
        }
    }
}
